/**
 * KUKAN Bedrock AI Adapter
 * AWS Bedrock implementation (Phase 5)
 */

import {
  BedrockRuntimeClient,
  InvokeModelCommand,
  ConverseCommand,
  DocumentFormat,
  ImageFormat,
  type ContentBlock,
  type ConverseCommandInput,
} from '@aws-sdk/client-bedrock-runtime'
import { DEFAULT_BEDROCK_COMPLETION_MODEL } from '@kukan/shared/ai'
import {
  AIAdapter,
  AiInputRejectedError,
  AiOutputUnusableError,
  CompleteOptions,
  CompletionAttachment,
  CompletionInfo,
  DocumentInfo,
  EmbedOptions,
  EmbeddingInfo,
  resolveCompletionModels,
} from './adapter'

export interface BedrockConfig {
  region: string
  embeddingModel?: string
  embeddingDimensions?: number
  accessKeyId?: string
  secretAccessKey?: string
  /** IAM-granted completion models, offered as the picker options. Omit → default only */
  completionModels?: string[]
  /** Model ID → the application inference profile to call it through, which
   *  carries the deployment's cost allocation tags. Models keep their IDs
   *  everywhere else — in usage records and the picker. */
  inferenceProfiles?: Readonly<Record<string, string>>
}

const DEFAULT_EMBEDDING_MODEL = 'amazon.titan-embed-text-v2:0'
const DEFAULT_EMBEDDING_DIMENSIONS = 1024
const DEFAULT_COMPLETION_MAX_TOKENS = 2048
/** The effort JSON output is asked at, on the models that take it (ADR-040) */
const STRUCTURED_OUTPUT_EFFORT = 'low'
/** Added to the caller's cap when effort is sent: the cap is the answer's
 *  length, and thinking at low effort measured up to 1,700 tokens more */
const THINKING_HEADROOM_TOKENS = 2_000
/** Titan has no batch embedding API — cap concurrent InvokeModel calls instead */
const EMBED_CONCURRENCY = 8
/** Hard per-image limit the Converse API enforces, whatever the model */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
/** The Converse enums as plain strings, built once rather than per attachment */
const DOCUMENT_FORMATS: string[] = Object.values(DocumentFormat)
const IMAGE_FORMATS: string[] = Object.values(ImageFormat)
/** Bedrock caps the document name; ours is decorative, so it is cut short */
const MAX_DOCUMENT_NAME_CHARS = 60
/** InvokeModel reports the billed input here, for every embedding model */
const INPUT_TOKEN_COUNT_HEADER = 'x-amzn-bedrock-input-token-count'
/** Cohere embeds up to 96 texts per InvokeModel call */
const COHERE_BATCH_SIZE = 96
/** Golden-set-measured similarity floors (demo, 2026-07-07). Keyed on the measured
 *  model versions — an unmeasured model (e.g. cohere.embed-multilingual-v3) stays
 *  undefined so the consumer default applies. */
const MEASURED_MIN_SIMILARITY: ReadonlyArray<[prefix: string, floor: number]> = [
  ['cohere.embed-v4', 0.3],
  ['amazon.titan-embed-text-v2', 0.15],
]

export class BedrockAIAdapter implements AIAdapter {
  private client: BedrockRuntimeClient
  private embeddingModel: string
  private embeddingDimensions: number
  private completionModels: string[]
  private defaultCompletionModel: string
  private inferenceProfiles: Readonly<Record<string, string>>

  constructor(config: BedrockConfig) {
    this.client = new BedrockRuntimeClient({
      region: config.region,
      credentials:
        config.accessKeyId && config.secretAccessKey
          ? { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey }
          : undefined,
    })
    this.embeddingModel = config.embeddingModel ?? DEFAULT_EMBEDDING_MODEL
    this.embeddingDimensions = config.embeddingDimensions ?? DEFAULT_EMBEDDING_DIMENSIONS
    this.completionModels = resolveCompletionModels(
      config.completionModels,
      DEFAULT_BEDROCK_COMPLETION_MODEL
    )
    // First granted entry, so the default never lands outside the IAM grants
    this.defaultCompletionModel = this.completionModels[0]
    this.inferenceProfiles = config.inferenceProfiles ?? {}
  }

  /** What Bedrock is called with for `model`: its profile, if it has one. */
  private target(model: string): string {
    return this.inferenceProfiles[model] ?? model
  }

  async complete(prompt: string, options?: CompleteOptions): Promise<string> {
    const model = options?.model || this.defaultCompletionModel
    const thinks = !!options?.jsonSchema && takesEffort(model)
    const input: ConverseCommandInput = {
      modelId: this.target(model),
      // Originals first: the prompt reads as instructions about them, which is
      // the order Anthropic's models are trained on.
      messages: [
        { role: 'user', content: [...toContentBlocks(options?.attachments), { text: prompt }] },
      ],
      inferenceConfig: {
        maxTokens:
          (options?.maxTokens ?? DEFAULT_COMPLETION_MAX_TOKENS) +
          (thinks ? THINKING_HEADROOM_TOKENS : 0),
        temperature: options?.temperature,
      },
      ...(options?.system && { system: [{ text: options.system }] }),
      ...(options?.jsonSchema && {
        outputConfig: structuredOutput(options.jsonSchema, thinks),
      }),
    }
    const jsonSchema = options?.jsonSchema
    const response = await this.client
      .send(
        new ConverseCommand(input),
        options?.timeoutMs ? { abortSignal: AbortSignal.timeout(options.timeoutMs) } : {}
      )
      .catch((err: unknown) => {
        if (jsonSchema && isOutputConfigError(err)) {
          // A model without structured outputs (Nova 2 Lite) will never answer
          // in JSON, so asking again buys the same refusal. Any other refused
          // output config is the request's fault, never the input's (its
          // "format" is no document's), so it goes up raw.
          throw /support the outputConfig/i.test(err.message)
            ? new AiOutputUnusableError(`Bedrock model cannot write JSON output: ${err.message}`)
            : err
        }
        // A refusal of the input itself is the resource's answer, not this
        // attempt's; everything else (throttles, 5xx, timeouts) goes up as-is
        // for the caller to back off on.
        throw classifyInputRejection(err) ?? err
      })
    options?.onUsage?.({
      inputTokens: response.usage?.inputTokens,
      outputTokens: response.usage?.outputTokens,
      cacheReadTokens: response.usage?.cacheReadInputTokens,
      cacheWriteTokens: response.usage?.cacheWriteInputTokens,
    })
    const blocks = response.output?.message?.content ?? []
    const text = blocks.map((block) => block.text ?? '').join('')
    if (jsonSchema) {
      try {
        return JSON.stringify(JSON.parse(text))
      } catch {
        throw new AiOutputUnusableError(
          `Bedrock Converse returned no JSON for structured output (stopReason: ${response.stopReason})`
        )
      }
    }
    return text.trim()
  }

  getCompletionInfo(): CompletionInfo {
    // The allow-list = the IAM-granted models; the default is its first entry, so
    // both are always invokable
    return {
      provider: 'bedrock',
      defaultModel: this.defaultCompletionModel,
      allowlist: this.completionModels,
    }
  }

  getDocumentInfo(): DocumentInfo {
    return {
      documentFormats: DOCUMENT_FORMATS,
      imageFormats: IMAGE_FORMATS,
      maxImageBytes: MAX_IMAGE_BYTES,
    }
  }

  async listCompletionModels(): Promise<string[]> {
    // The IAM policy grants exactly these, so every option is invokable
    return this.completionModels
  }

  private get isCohere(): boolean {
    return this.embeddingModel.startsWith('cohere.embed')
  }

  /**
   * One InvokeModel call, with the input tokens it was billed for.
   *
   * The count is read off the response header rather than the body: Titan
   * puts it in both, Cohere only in the header. The SDK does not model the
   * header, so a middleware on this one command reads it.
   */
  private async invokeJson<T>(
    body: unknown,
    timeoutMs?: number
  ): Promise<{ payload: T; inputTokens?: number }> {
    const command = new InvokeModelCommand({
      modelId: this.target(this.embeddingModel),
      contentType: 'application/json',
      accept: 'application/json',
      body: JSON.stringify(body),
    })
    let inputTokens: number | undefined
    command.middlewareStack.add(
      (next) => async (args) => {
        const result = await next(args)
        const header = (result.response as { headers?: Record<string, string> }).headers?.[
          INPUT_TOKEN_COUNT_HEADER
        ]
        if (header !== undefined && Number.isFinite(Number(header))) inputTokens = Number(header)
        return result
      },
      { step: 'deserialize', name: 'readInputTokenCount' }
    )
    const response = await this.client
      .send(command, timeoutMs ? { abortSignal: AbortSignal.timeout(timeoutMs) } : {})
      .catch((err: unknown) => {
        throw classifyEmbedRejection(err) ?? err
      })
    return {
      payload: JSON.parse(new TextDecoder().decode(response.body)) as T,
      inputTokens,
    }
  }

  /** Cohere embed request (e.g. cohere.embed-v4) — real batch API, asymmetric input_type */
  private async invokeCohere(
    texts: string[],
    options?: EmbedOptions
  ): Promise<{ vectors: number[][]; inputTokens?: number }> {
    const { payload, inputTokens } = await this.invokeJson<{
      embeddings: number[][] | { float?: number[][] }
    }>(
      {
        texts,
        input_type: options?.type === 'query' ? 'search_query' : 'search_document',
        output_dimension: this.embeddingDimensions,
        truncate: 'RIGHT',
      },
      options?.timeoutMs
    )
    // Bedrock returns embeddings_by_type even without embedding_types (contrary
    // to its docs, which promise a flat array) — accept both shapes and fail
    // loudly otherwise instead of an opaque destructuring TypeError in callers.
    const embeddings = Array.isArray(payload.embeddings)
      ? payload.embeddings
      : payload.embeddings?.float
    if (!embeddings) {
      throw new Error(`Unexpected Cohere embed response shape: ${Object.keys(payload).join(', ')}`)
    }
    return { vectors: embeddings, inputTokens }
  }

  /** Titan embed request — one text per call */
  private async invokeTitan(
    text: string,
    options?: EmbedOptions
  ): Promise<{ vector: number[]; inputTokens?: number }> {
    const { payload, inputTokens } = await this.invokeJson<{ embedding: number[] }>(
      { inputText: text, dimensions: this.embeddingDimensions, normalize: true },
      options?.timeoutMs
    )
    return { vector: payload.embedding, inputTokens }
  }

  async embed(text: string, options?: EmbedOptions): Promise<number[]> {
    const [embedding] = await this.embedBatch([text], options)
    return embedding
  }

  /**
   * Usage is reported even when a later request fails: the ones before it were
   * billed, and a caller that falls back to one text at a time would otherwise
   * record only the retries.
   */
  async embedBatch(texts: string[], options?: EmbedOptions): Promise<number[][]> {
    const results: number[][] = new Array(texts.length)
    // A request that reported nothing leaves the total unknown rather than short.
    // Successes are counted apart from the sum: one that reported no count was
    // still billed, and must still be reported if a later request fails.
    let sum = 0
    let known = true
    let succeeded = 0
    const add = (tokens: number | undefined) => {
      succeeded++
      if (tokens === undefined) known = false
      else sum += tokens
    }
    let ok = false
    try {
      if (this.isCohere) {
        for (let i = 0; i < texts.length; i += COHERE_BATCH_SIZE) {
          const { vectors, inputTokens } = await this.invokeCohere(
            texts.slice(i, i + COHERE_BATCH_SIZE),
            options
          )
          vectors.forEach((vector, j) => (results[i + j] = vector))
          add(inputTokens)
        }
      } else {
        for (let i = 0; i < texts.length; i += EMBED_CONCURRENCY) {
          const chunk = texts.slice(i, i + EMBED_CONCURRENCY)
          // Settled rather than all: a sibling that succeeds after one fails is billed too
          const settled = await Promise.allSettled(
            chunk.map((text) => this.invokeTitan(text, options))
          )
          settled.forEach((outcome, j) => {
            if (outcome.status !== 'fulfilled') return
            results[i + j] = outcome.value.vector
            add(outcome.value.inputTokens)
          })
          const failed = settled.find((outcome) => outcome.status === 'rejected')
          if (failed) throw failed.reason
        }
      }
      ok = true
      return results
    } finally {
      if (ok || succeeded > 0) options?.onUsage?.({ inputTokens: known ? sum : undefined })
    }
  }

  getEmbeddingInfo(): EmbeddingInfo {
    return {
      model: this.embeddingModel,
      dimensions: this.embeddingDimensions,
      recommendedMinSimilarity: MEASURED_MIN_SIMILARITY.find(([prefix]) =>
        this.embeddingModel.startsWith(prefix)
      )?.[1],
    }
  }
}

/**
 * Attachments as Converse content blocks.
 *
 * Formats are checked here rather than at the call site: what the API takes is
 * this adapter's knowledge, and a caller that guessed wrong gets the permanent
 * answer now instead of a round trip and a bill.
 */
function toContentBlocks(attachments: CompletionAttachment[] | undefined): ContentBlock[] {
  if (!attachments?.length) return []
  return attachments.map((attachment, i) => {
    const format = attachment.format.toLowerCase()
    const bytes = attachment.bytes
    if (attachment.kind === 'image') {
      if (!IMAGE_FORMATS.includes(format)) {
        throw new AiInputRejectedError(
          `Bedrock Converse does not take ${format} as an image`,
          'unsupported-format'
        )
      }
      if (bytes.byteLength > MAX_IMAGE_BYTES) {
        throw new AiInputRejectedError(
          `Image exceeds the ${MAX_IMAGE_BYTES}-byte API limit`,
          'too-long'
        )
      }
      return { image: { format: format as ImageFormat, source: { bytes } } }
    }
    if (!DOCUMENT_FORMATS.includes(format)) {
      throw new AiInputRejectedError(
        `Bedrock Converse does not take ${format} as a document`,
        'unsupported-format'
      )
    }
    return {
      document: {
        format: format as DocumentFormat,
        name: documentName(attachment.name, i),
        source: { bytes },
      },
    }
  })
}

/**
 * A name the API will accept: alphanumerics, single spaces, hyphens,
 * parentheses and brackets only. Anything else — a Japanese filename, most of
 * ours — is dropped, and an index keeps the names distinct.
 *
 * Nothing is lost by that: the material's real name reaches the model in the
 * prompt, where it is quoted as data. AWS warns this field is read as part of
 * the context, so the neutral spelling is the safer one anyway.
 */
function documentName(raw: string, index: number): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9\s\-()[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DOCUMENT_NAME_CHARS)
  return `${cleaned || 'file'} ${index + 1}`
}

/**
 * The one refusal of an embedding input that is about the text and will happen
 * again: too many tokens. Titan says so (measured: "Too many input tokens. Max
 * input tokens: 8192, request input token count: 30001"); Cohere truncates
 * (`truncate: 'RIGHT'`) and takes 30,000 characters either way.
 *
 * Narrower than {@link classifyInputRejection}, on purpose: an embedding
 * request carries no file, and Titan's other refusal — "Malformed input
 * request" — also answers a request built wrong, a bad dimension say. Read as
 * the text's, it would drop every vector in the catalog.
 */
function classifyEmbedRejection(err: unknown): AiInputRejectedError | null {
  if (!(err instanceof Error) || err.name !== 'ValidationException') return null
  if (!/too many input tokens|too long/i.test(err.message)) return null
  const counted = /input token count:\s*(\d+)/i.exec(err.message)
  return new AiInputRejectedError(err.message, 'too-long', counted ? Number(counted[1]) : undefined)
}

/**
 * JSON output by structured outputs: the model's text is held to the schema.
 * Anthropic's models on Bedrock take it; the newer ones (Claude Sonnet 5.5,
 * Opus 5.5) refuse the forced tool it replaced. A model without it (Nova 2
 * Lite) cannot be used for JSON output.
 *
 * Effort is held low where the model takes it. A forced tool kept the models
 * from thinking; structured outputs does not, and Haiku 5.5 thinking at its
 * default effort took 2.4 times as long and ran past the output cap (ADR-040).
 */
function structuredOutput(
  jsonSchema: NonNullable<CompleteOptions['jsonSchema']>,
  withEffort: boolean
): ConverseCommandInput['outputConfig'] {
  return {
    textFormat: {
      type: 'json_schema',
      structure: {
        jsonSchema: { name: jsonSchema.name, schema: JSON.stringify(jsonSchema.schema) },
      },
    },
    ...(withEffort && { effort: STRUCTURED_OUTPUT_EFFORT }),
  }
}

/**
 * Whether a Claude model takes `effort` as is: everything from 4.6 on. Opus 4.5
 * wants a beta flag for it and does not think unless asked, so it, Haiku 4.5,
 * Sonnet 4.5 and older are sent none.
 */
function takesEffort(model: string): boolean {
  const match = /claude-(?:opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(model)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2] ?? 0)
  return major > 4 || (major === 4 && minor >= 6)
}

/**
 * A refusal of the output config — the schema or the field, never the input.
 * Nova 2 Lite's is "This model doesn't support the outputConfig field" (measured).
 */
function isOutputConfigError(err: unknown): err is Error {
  return (
    err instanceof Error &&
    err.name === 'ValidationException' &&
    /output_?config|text_?format|json_?schema/i.test(err.message)
  )
}

/**
 * The refusals that are about the input and will happen again (ADR-053 §3.4).
 * Everything else — including a ValidationException we do not recognize, which
 * is likelier a bug in the request we build than a fact about the file —
 * returns null and is retried.
 */
function classifyInputRejection(err: unknown): AiInputRejectedError | null {
  if (err instanceof AiInputRejectedError) return err
  if (!(err instanceof Error) || err.name !== 'ValidationException') return null
  // The over-limit refusal reports what the request actually came to, so the
  // failed attempt is also the measurement (ADR-053 §3.4)
  const counted = /too long:\s*(\d+)\s*tokens/i.exec(err.message)
  if (counted) return new AiInputRejectedError(err.message, 'too-long', Number(counted[1]))
  if (/too long|too large|maximum of \d+|exceeds \d+\s*MB/i.test(err.message)) {
    return new AiInputRejectedError(err.message, 'too-long')
  }
  if (/format/i.test(err.message)) {
    return new AiInputRejectedError(err.message, 'unsupported-format')
  }
  return null
}
