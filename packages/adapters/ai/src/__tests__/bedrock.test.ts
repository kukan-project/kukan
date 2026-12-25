import { describe, it, expect, vi, beforeEach } from 'vitest'
import { BedrockAIAdapter } from '../bedrock'
import { AiInputRejectedError, AiOutputUnusableError } from '../adapter'

type Handler = (args?: unknown) => Promise<{ response: unknown; output: unknown }>
type Middleware = (next: Handler) => Handler

// Mock @aws-sdk/client-bedrock-runtime. A response may carry `$headers`, which
// the command's own middleware sees on the raw response, as it would the HTTP one.
const mockSend = vi.fn()
vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: vi.fn().mockImplementation(function () {
    return {
      send: async (command: { middleware?: Middleware[] }, options: unknown) => {
        const raw: Handler = async () => {
          const output = (await mockSend(command, options)) as { $headers?: unknown }
          return { response: { headers: output?.$headers ?? {} }, output }
        }
        const handler = (command.middleware ?? []).reduceRight<Handler>(
          (next, middleware) => middleware(next),
          raw
        )
        return (await handler()).output
      },
    }
  }),
  InvokeModelCommand: vi.fn().mockImplementation(function (input: unknown) {
    const middleware: Middleware[] = []
    return {
      input,
      _type: 'InvokeModel',
      middleware,
      middlewareStack: { add: (m: Middleware) => middleware.push(m) },
    }
  }),
  ConverseCommand: vi.fn().mockImplementation(function (input: unknown) {
    return { input, _type: 'Converse' }
  }),
  // Value imports, not types — the adapter reads them to answer what it takes
  DocumentFormat: {
    CSV: 'csv',
    DOC: 'doc',
    DOCX: 'docx',
    HTML: 'html',
    MD: 'md',
    PDF: 'pdf',
    TXT: 'txt',
    XLS: 'xls',
    XLSX: 'xlsx',
  },
  ImageFormat: { GIF: 'gif', JPEG: 'jpeg', PNG: 'png', WEBP: 'webp' },
}))

function converseResponse(text: string) {
  return {
    output: { message: { content: [{ text }] } },
    stopReason: 'end_turn',
  }
}

/** The shape the SDK throws: a plain Error whose name is the API error code */
function apiError(name: string, message: string) {
  const err = new Error(message)
  err.name = name
  return err
}

function invokeResponse(embedding: number[], inputTokens?: number) {
  return {
    body: new TextEncoder().encode(JSON.stringify({ embedding })),
    ...tokenHeader(inputTokens),
  }
}

/** Bedrock's Cohere v4 returns embeddings_by_type even without embedding_types (measured) */
function cohereResponse(embeddings: number[][], inputTokens?: number) {
  return {
    body: new TextEncoder().encode(
      JSON.stringify({ embeddings: { float: embeddings }, response_type: 'embeddings_by_type' })
    ),
    ...tokenHeader(inputTokens),
  }
}

/** The header InvokeModel bills by — Cohere's body carries no count (measured) */
function tokenHeader(inputTokens?: number) {
  return inputTokens === undefined
    ? {}
    : { $headers: { 'x-amzn-bedrock-input-token-count': String(inputTokens) } }
}

const TITAN = 'amazon.titan-embed-text-v2:0'

describe('BedrockAIAdapter', () => {
  beforeEach(() => {
    mockSend.mockReset()
  })

  it('embeds a single text via Titan v2 when chosen', async () => {
    mockSend.mockResolvedValueOnce(invokeResponse([0.1, 0.2]))
    const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1', embeddingModel: TITAN })

    const result = await adapter.embed('こんにちは')

    expect(result).toEqual([0.1, 0.2])
    const command = mockSend.mock.calls[0][0]
    expect(command.input.modelId).toBe(TITAN)
    const body = JSON.parse(command.input.body)
    expect(body).toEqual({ inputText: 'こんにちは', dimensions: 1024, normalize: true })
  })

  it('respects embeddingModel and embeddingDimensions overrides', async () => {
    mockSend.mockResolvedValueOnce(cohereResponse([[1]]))
    const adapter = new BedrockAIAdapter({
      region: 'ap-northeast-1',
      embeddingModel: 'cohere.embed-v4:0',
      embeddingDimensions: 512,
    })

    await adapter.embed('test')

    const command = mockSend.mock.calls[0][0]
    expect(command.input.modelId).toBe('cohere.embed-v4:0')
    expect(JSON.parse(command.input.body).output_dimension).toBe(512)
    expect(adapter.getEmbeddingInfo()).toEqual({
      model: 'cohere.embed-v4:0',
      dimensions: 512,
      recommendedMinSimilarity: 0.3,
    })
  })

  it('uses the Cohere request shape with asymmetric input_type', async () => {
    mockSend.mockResolvedValue(cohereResponse([[0.5]]))
    const adapter = new BedrockAIAdapter({
      region: 'ap-northeast-1',
      embeddingModel: 'cohere.embed-v4:0',
    })

    const result = await adapter.embed('図書館はどこ?', { type: 'query' })
    await adapter.embed('市立図書館の一覧', { type: 'document' })

    expect(result).toEqual([0.5])
    const queryBody = JSON.parse(mockSend.mock.calls[0][0].input.body)
    expect(queryBody).toEqual({
      texts: ['図書館はどこ?'],
      input_type: 'search_query',
      output_dimension: 1024,
      truncate: 'RIGHT',
    })
    expect(JSON.parse(mockSend.mock.calls[1][0].input.body).input_type).toBe('search_document')
  })

  it('accepts the documented flat-array Cohere response too', async () => {
    mockSend.mockResolvedValueOnce({
      body: new TextEncoder().encode(JSON.stringify({ embeddings: [[0.7]] })),
    })
    const adapter = new BedrockAIAdapter({
      region: 'ap-northeast-1',
      embeddingModel: 'cohere.embed-v4:0',
    })

    expect(await adapter.embed('test')).toEqual([0.7])
  })

  it('embedBatch sends one Cohere call per 96 texts and preserves order', async () => {
    mockSend.mockImplementation((command: { input: { body: string } }) => {
      const { texts } = JSON.parse(command.input.body) as { texts: string[] }
      return Promise.resolve(cohereResponse(texts.map((t) => [Number(t)])))
    })
    const adapter = new BedrockAIAdapter({
      region: 'ap-northeast-1',
      embeddingModel: 'cohere.embed-v4:0',
    })

    const texts = Array.from({ length: 100 }, (_, i) => String(i))
    const results = await adapter.embedBatch(texts)

    expect(mockSend).toHaveBeenCalledTimes(2)
    expect(results).toHaveLength(100)
    results.forEach((embedding, i) => expect(embedding).toEqual([i]))
  })

  it('embedBatch preserves input order', async () => {
    mockSend.mockImplementation((command: { input: { body: string } }) => {
      const { inputText } = JSON.parse(command.input.body)
      return Promise.resolve(invokeResponse([Number(inputText)]))
    })
    const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1', embeddingModel: TITAN })

    const texts = Array.from({ length: 20 }, (_, i) => String(i))
    const results = await adapter.embedBatch(texts)

    expect(results).toHaveLength(20)
    results.forEach((embedding, i) => expect(embedding).toEqual([i]))
  })

  it("reports Titan's refusal of too many input tokens as the text's, with the count", async () => {
    // The message as Bedrock returns it, measured against Titan v2
    mockSend.mockRejectedValueOnce(
      Object.assign(
        new Error(
          '400 Bad Request: Too many input tokens. Max input tokens: 8192, request input token count: 30001 '
        ),
        { name: 'ValidationException' }
      )
    )
    const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1', embeddingModel: TITAN })

    const err = await adapter.embedBatch(['long']).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AiInputRejectedError)
    expect(err).toMatchObject({ reason: 'too-long', actualTokens: 30001 })
  })

  it.each([
    // A request built wrong, not a fact about the text: both measured
    'Malformed input request: expected minLength: 1, actual: 0, please reformat your input and try again.',
    'The provided model identifier is invalid.',
  ])('passes any other refusal of an embed request through: %s', async (message) => {
    const err = Object.assign(new Error(message), { name: 'ValidationException' })
    mockSend.mockRejectedValueOnce(err)
    const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })

    await expect(adapter.embedBatch(['x'])).rejects.toBe(err)
  })

  it('exposes embedding info as capability', () => {
    const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })
    expect(adapter.getEmbeddingInfo()).toEqual({
      model: 'cohere.embed-v4:0',
      dimensions: 1024,
      recommendedMinSimilarity: 0.3,
    })
  })

  it('lists the built-in completion model by default', async () => {
    const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })
    expect(await adapter.listCompletionModels()).toEqual(['jp.anthropic.claude-haiku-5-5'])
  })

  it('lists the configured completion models (the IAM-granted allow-list)', async () => {
    const adapter = new BedrockAIAdapter({
      region: 'ap-northeast-1',
      completionModels: ['us.amazon.nova-lite-v1:0', 'jp.anthropic.claude-haiku-4-5-20251001-v1:0'],
    })
    expect(await adapter.listCompletionModels()).toEqual([
      'us.amazon.nova-lite-v1:0',
      'jp.anthropic.claude-haiku-4-5-20251001-v1:0',
    ])
  })

  describe('inference profiles', () => {
    const HAIKU = 'jp.anthropic.claude-haiku-5-5'
    const HAIKU_PROFILE =
      'arn:aws:bedrock:ap-northeast-1:123456789012:application-inference-profile/haiku'
    const TITAN_PROFILE =
      'arn:aws:bedrock:ap-northeast-1:123456789012:application-inference-profile/titan'
    const adapter = () =>
      new BedrockAIAdapter({
        region: 'ap-northeast-1',
        embeddingModel: TITAN,
        completionModels: [HAIKU, 'jp.amazon.nova-2-lite-v1:0'],
        inferenceProfiles: {
          [HAIKU]: HAIKU_PROFILE,
          [TITAN]: TITAN_PROFILE,
        },
      })

    it('calls a model through its profile, for completions and embeddings', async () => {
      mockSend.mockResolvedValueOnce(converseResponse('ok'))
      mockSend.mockResolvedValueOnce(invokeResponse([0.1]))
      const ai = adapter()

      await ai.complete('x')
      await ai.embed('x')

      expect(mockSend.mock.calls[0][0].input.modelId).toBe(HAIKU_PROFILE)
      expect(mockSend.mock.calls[1][0].input.modelId).toBe(TITAN_PROFILE)
    })

    it('calls a model without a profile by its ID', async () => {
      mockSend.mockResolvedValueOnce(converseResponse('ok'))

      await adapter().complete('x', { model: 'jp.amazon.nova-2-lite-v1:0' })

      expect(mockSend.mock.calls[0][0].input.modelId).toBe('jp.amazon.nova-2-lite-v1:0')
    })

    it('still names the models by ID everywhere else', async () => {
      const ai = adapter()
      expect(ai.getCompletionInfo().defaultModel).toBe(HAIKU)
      expect(await ai.listCompletionModels()).toEqual([HAIKU, 'jp.amazon.nova-2-lite-v1:0'])
      expect(ai.getEmbeddingInfo().model).toBe(TITAN)
    })
  })

  describe('complete', () => {
    it('completes via Converse with the jp. Haiku 5.5 profile by default', async () => {
      mockSend.mockResolvedValueOnce(converseResponse('こんにちは'))
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })

      const result = await adapter.complete('挨拶して', { system: 'あなたは司書です' })

      expect(result).toBe('こんにちは')
      const command = mockSend.mock.calls[0][0]
      expect(command._type).toBe('Converse')
      expect(command.input.modelId).toBe('jp.anthropic.claude-haiku-5-5')
      expect(command.input.messages).toEqual([{ role: 'user', content: [{ text: '挨拶して' }] }])
      expect(command.input.system).toEqual([{ text: 'あなたは司書です' }])
      expect(command.input.inferenceConfig.maxTokens).toBe(2048)
    })

    it('respects options.model and maxTokens overrides, omitting system', async () => {
      mockSend.mockResolvedValueOnce(converseResponse('ok'))
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })

      await adapter.complete('x', { model: 'apac.amazon.nova-lite-v1:0', maxTokens: 500 })

      const command = mockSend.mock.calls[0][0]
      expect(command.input.modelId).toBe('apac.amazon.nova-lite-v1:0')
      expect(command.input.inferenceConfig.maxTokens).toBe(500)
      expect(command.input.system).toBeUndefined()
    })

    it('passes an abort signal when timeoutMs is given', async () => {
      mockSend.mockResolvedValueOnce(converseResponse('ok'))
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })

      await adapter.complete('x', { timeoutMs: 60_000 })

      const sendOptions = mockSend.mock.calls[0][1]
      expect(sendOptions.abortSignal).toBeInstanceOf(AbortSignal)
    })

    it('asks for JSON by structured outputs when jsonSchema is set', async () => {
      mockSend.mockResolvedValueOnce(converseResponse('{"title": "テスト"}'))
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })
      const schema = { type: 'object', properties: { title: { type: 'string' } } }

      const result = await adapter.complete('生成して', {
        jsonSchema: { name: 'suggest', schema },
      })

      expect(JSON.parse(result)).toEqual({ title: 'テスト' })
      const command = mockSend.mock.calls[0][0]
      expect(command.input.outputConfig).toEqual({
        textFormat: {
          type: 'json_schema',
          structure: { jsonSchema: { name: 'suggest', schema: JSON.stringify(schema) } },
        },
        effort: 'low',
      })
      expect(command.input.toolConfig).toBeUndefined()
    })

    it('throws when structured output is not JSON (cut short by maxTokens)', async () => {
      mockSend.mockResolvedValueOnce({
        output: { message: { content: [{ text: '{"title": "テ' }] } },
        stopReason: 'max_tokens',
      })
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })

      const failed = adapter.complete('x', { jsonSchema: { name: 'suggest', schema: {} } })
      await expect(failed).rejects.toThrow('no JSON for structured output (stopReason: max_tokens)')
      await expect(failed).rejects.toBeInstanceOf(AiOutputUnusableError)
    })

    it.each([
      ['jp.anthropic.claude-haiku-5-5', true],
      ['jp.anthropic.claude-sonnet-5-5', true],
      ['jp.anthropic.claude-opus-5-5', true],
      ['jp.anthropic.claude-sonnet-4-6', true],
      ['global.anthropic.claude-opus-4-5-20251101-v1:0', false],
      ['jp.anthropic.claude-haiku-4-5-20251001-v1:0', false],
      ['jp.anthropic.claude-sonnet-4-5-20250929-v1:0', false],
      ['anthropic.claude-sonnet-4-20250514-v1:0', false],
      ['jp.amazon.nova-2-lite-v1:0', false],
    ])('asks %s for JSON at low effort: %s', async (model, low) => {
      mockSend.mockResolvedValueOnce(converseResponse('{}'))
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1', completionModels: [model] })

      await adapter.complete('x', { jsonSchema: { name: 'suggest', schema: {} } })

      const input = mockSend.mock.calls[0][0].input
      expect(input.outputConfig.effort).toBe(low ? 'low' : undefined)
      // The caller's cap is the answer's length; thinking gets room on top
      expect(input.inferenceConfig.maxTokens).toBe(low ? 2048 + 2_000 : 2048)
    })

    it('reads the effort off the model, not its inference profile', async () => {
      mockSend.mockResolvedValueOnce(converseResponse('{}'))
      const model = 'jp.anthropic.claude-haiku-5-5'
      const adapter = new BedrockAIAdapter({
        region: 'ap-northeast-1',
        completionModels: [model],
        inferenceProfiles: {
          [model]: 'arn:aws:bedrock:ap-northeast-1:123456789012:application-inference-profile/x',
        },
      })

      await adapter.complete('x', { jsonSchema: { name: 'suggest', schema: {} } })

      expect(mockSend.mock.calls[0][0].input.outputConfig.effort).toBe('low')
    })

    it('sends no effort for plain text', async () => {
      mockSend.mockResolvedValueOnce(converseResponse('hello'))
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })

      await adapter.complete('x')

      expect(mockSend.mock.calls[0][0].input.outputConfig).toBeUndefined()
    })

    it('takes a model without structured outputs as unusable output, not a retry', async () => {
      mockSend.mockRejectedValueOnce(
        apiError(
          'ValidationException',
          "This model doesn't support the outputConfig field. Remove outputConfig and try again."
        )
      )
      const nova = 'jp.amazon.nova-2-lite-v1:0'
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1', completionModels: [nova] })

      const failed = adapter.complete('x', { jsonSchema: { name: 'suggest', schema: {} } })
      await expect(failed).rejects.toBeInstanceOf(AiOutputUnusableError)
      expect(mockSend).toHaveBeenCalledTimes(1)
    })

    it("passes up a refused schema as ours, not as the input's unsupported format", async () => {
      const refused = apiError('ValidationException', 'output_config.format.schema: invalid')
      mockSend.mockRejectedValueOnce(refused)
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })

      const failed = adapter.complete('x', { jsonSchema: { name: 'suggest', schema: {} } })
      await expect(failed).rejects.toBe(refused)
      expect(mockSend).toHaveBeenCalledTimes(1)
    })
  })

  it('exposes completion info as capability', () => {
    const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })
    expect(adapter.getCompletionInfo()).toEqual({
      provider: 'bedrock',
      defaultModel: 'jp.anthropic.claude-haiku-5-5',
      allowlist: ['jp.anthropic.claude-haiku-5-5'],
    })
  })

  describe('attachments (ADR-053)', () => {
    const pdf = {
      kind: 'document' as const,
      format: 'pdf',
      name: '令和6年 統計.pdf',
      bytes: new Uint8Array([1, 2]),
    }

    beforeEach(() => {
      mockSend.mockResolvedValue(converseResponse('ok'))
    })

    it('sends originals before the prompt, under a name the API accepts', async () => {
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })

      await adapter.complete('describe it', { attachments: [pdf] })

      const content = mockSend.mock.calls[0][0].input.messages[0].content
      expect(content).toHaveLength(2)
      expect(content[0].document).toMatchObject({ format: 'pdf', source: { bytes: pdf.bytes } })
      expect(content[1]).toEqual({ text: 'describe it' })
      // Whatever the resource was called, the name reaching the API is inside
      // what it accepts — the real one is quoted as data in the prompt
      expect(content[0].document.name).toMatch(/^[a-zA-Z0-9 \-()[\]]+$/)
    })

    it('sends images as image blocks', async () => {
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })

      await adapter.complete('describe it', {
        attachments: [{ kind: 'image', format: 'JPEG', name: 'photo', bytes: new Uint8Array([9]) }],
      })

      const content = mockSend.mock.calls[0][0].input.messages[0].content
      expect(content[0]).toEqual({
        image: { format: 'jpeg', source: { bytes: new Uint8Array([9]) } },
      })
    })

    it('refuses a format the API does not take, without spending a call', async () => {
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })

      await expect(
        adapter.complete('x', { attachments: [{ ...pdf, format: 'pptx' }] })
      ).rejects.toMatchObject({ name: 'AiInputRejectedError', reason: 'unsupported-format' })
      expect(mockSend).not.toHaveBeenCalled()
    })

    it('refuses an image past the API limit, without spending a call', async () => {
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })

      await expect(
        adapter.complete('x', {
          attachments: [
            {
              kind: 'image',
              format: 'png',
              name: 'big',
              bytes: new Uint8Array(5 * 1024 * 1024 + 1),
            },
          ],
        })
      ).rejects.toMatchObject({ name: 'AiInputRejectedError', reason: 'too-long' })
      expect(mockSend).not.toHaveBeenCalled()
    })
  })

  describe('classifying refusals', () => {
    it('reads the token count out of an over-limit refusal', async () => {
      mockSend.mockRejectedValueOnce(
        apiError('ValidationException', 'prompt is too long: 919286 tokens > 200000 maximum')
      )
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })

      const err = await adapter.complete('x').catch((e: unknown) => e)

      expect(err).toBeInstanceOf(AiInputRejectedError)
      expect(err).toMatchObject({ reason: 'too-long', actualTokens: 919286 })
    })

    it('treats an unsupported document format as permanent', async () => {
      mockSend.mockRejectedValueOnce(
        apiError('ValidationException', 'document.format: unsupported value')
      )
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })

      await expect(adapter.complete('x')).rejects.toMatchObject({ reason: 'unsupported-format' })
    })

    it('leaves a throttle alone, so the caller backs off instead of recording a verdict', async () => {
      const throttle = apiError('ThrottlingException', 'Too many requests')
      mockSend.mockRejectedValueOnce(throttle)
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })

      await expect(adapter.complete('x')).rejects.toBe(throttle)
    })

    it('leaves an unrecognized validation error alone — likelier our bug than the file', async () => {
      const odd = apiError('ValidationException', 'inferenceConfig.maxTokens is malformed')
      mockSend.mockRejectedValueOnce(odd)
      const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })

      await expect(adapter.complete('x')).rejects.toBe(odd)
    })
  })

  it('hands back what the completion consumed', async () => {
    // The adapter knows the numbers and nothing about what they were spent on,
    // so it reports rather than logs — a bill is only answerable with both
    mockSend.mockResolvedValueOnce({
      ...converseResponse('ok'),
      usage: { inputTokens: 2048, outputTokens: 240 },
    })
    const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })
    const seen: unknown[] = []

    await adapter.complete('x', { onUsage: (u) => seen.push(u) })

    expect(seen).toEqual([{ inputTokens: 2048, outputTokens: 240 }])
  })

  it('reports the cached input apart from the rest', async () => {
    mockSend.mockResolvedValueOnce({
      ...converseResponse('ok'),
      usage: {
        inputTokens: 9,
        outputTokens: 4,
        cacheReadInputTokens: 300,
        cacheWriteInputTokens: 50,
      },
    })
    const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })
    const seen: unknown[] = []

    await adapter.complete('x', { onUsage: (u) => seen.push(u) })

    expect(seen).toEqual([
      { inputTokens: 9, outputTokens: 4, cacheReadTokens: 300, cacheWriteTokens: 50 },
    ])
  })

  it('reports one embedBatch as one usage, summed over the Titan calls it made', async () => {
    mockSend.mockImplementation((command: { input: { body: string } }) => {
      const { inputText } = JSON.parse(command.input.body) as { inputText: string }
      return Promise.resolve(invokeResponse([0], inputText.length))
    })
    const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1', embeddingModel: TITAN })
    const seen: unknown[] = []

    await adapter.embedBatch(['a', 'bb', 'ccc'], { onUsage: (u) => seen.push(u) })

    expect(seen).toEqual([{ inputTokens: 6 }])
  })

  it('reads Cohere usage off the header, its body having no count', async () => {
    mockSend.mockImplementation((command: { input: { body: string } }) => {
      const { texts } = JSON.parse(command.input.body) as { texts: string[] }
      return Promise.resolve(
        cohereResponse(
          texts.map(() => [0]),
          texts.length * 10
        )
      )
    })
    const adapter = new BedrockAIAdapter({
      region: 'ap-northeast-1',
      embeddingModel: 'cohere.embed-v4:0',
    })
    const seen: unknown[] = []

    // 100 texts: two calls of 96 and 4
    await adapter.embedBatch(
      Array.from({ length: 100 }, () => 'x'),
      { onUsage: (u) => seen.push(u) }
    )

    expect(seen).toEqual([{ inputTokens: 1000 }])
  })

  it('still reports what the calls before a failure were billed for', async () => {
    const refused = Object.assign(new Error('Too many input tokens'), {
      name: 'ValidationException',
    })
    mockSend.mockImplementation((command: { input: { body: string } }) => {
      const { inputText } = JSON.parse(command.input.body) as { inputText: string }
      return inputText === 'bad' ? Promise.reject(refused) : Promise.resolve(invokeResponse([0], 4))
    })
    const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1', embeddingModel: TITAN })
    const seen: unknown[] = []

    // Nine texts: the first chunk of eight succeeds, and its sibling of the
    // bad one in the next chunk is billed too
    const texts = [...Array.from({ length: 8 }, () => 'ok'), 'bad', 'ok']
    await expect(adapter.embedBatch(texts, { onUsage: (u) => seen.push(u) })).rejects.toThrow()

    expect(seen).toEqual([{ inputTokens: 36 }])
  })

  it('reports a billed call before a failure even when it gave no count', async () => {
    const refused = Object.assign(new Error('Too many input tokens'), {
      name: 'ValidationException',
    })
    mockSend.mockResolvedValueOnce(invokeResponse([0])).mockRejectedValueOnce(refused)
    const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1', embeddingModel: TITAN })
    const seen: unknown[] = []

    await expect(
      adapter.embedBatch(['ok', 'bad'], { onUsage: (u) => seen.push(u) })
    ).rejects.toThrow()

    // Reported, and unknown — recorded as unpriced rather than not at all
    expect(seen).toEqual([{ inputTokens: undefined }])
    expect(seen).toHaveLength(1)
  })

  it('leaves the embedding total unknown when one call reported nothing', async () => {
    mockSend
      .mockResolvedValueOnce(invokeResponse([0], 5))
      .mockResolvedValueOnce(invokeResponse([0]))
    const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1', embeddingModel: TITAN })
    const seen: unknown[] = []

    await adapter.embedBatch(['a', 'b'], { onUsage: (u) => seen.push(u) })

    expect(seen).toEqual([{ inputTokens: undefined }])
  })

  it('still reports when the provider says nothing, so a silent provider is visible', async () => {
    mockSend.mockResolvedValueOnce(converseResponse('ok'))
    const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })
    const seen: unknown[] = []

    await adapter.complete('x', { onUsage: (u) => seen.push(u) })

    expect(seen).toEqual([{ inputTokens: undefined, outputTokens: undefined }])
  })

  it('exposes what it takes as originals', () => {
    const adapter = new BedrockAIAdapter({ region: 'ap-northeast-1' })
    const info = adapter.getDocumentInfo()
    expect(info.documentFormats).toContain('pdf')
    expect(info.documentFormats).toContain('xlsx')
    expect(info.documentFormats).not.toContain('pptx')
    expect(info.imageFormats).toEqual(['gif', 'jpeg', 'png', 'webp'])
    expect(info.maxImageBytes).toBe(5 * 1024 * 1024)
  })
})
