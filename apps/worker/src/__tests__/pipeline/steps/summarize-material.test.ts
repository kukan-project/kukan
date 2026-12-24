import { Readable } from 'node:stream'
import { crc32, deflateSync } from 'node:zlib'
import { describe, it, expect, vi } from 'vitest'
import { PDFDocument, PDFString } from '@cantoo/pdf-lib'
import sharp from 'sharp'
import type { MeteredAI } from '@kukan/ai-adapter'
import type { StorageAdapter } from '@kukan/storage-adapter'
import { createLogger } from '@kukan/shared'
import type { MaterialArtifacts } from '@kukan/api/services/suggest/materials'
import {
  planMaterial,
  type MaterialPlan,
  type SummaryDeps,
  type SummaryInput,
} from '../../../pipeline/steps/summarize'
import { artifactOf } from '../../test-helpers/document-text'
import { pdfOfSharedNodes } from '../../test-helpers/pdf'
import { SUMMARY_MAX_PDF_PAGES } from '@kukan/shared'
import type { ResourceClaim } from '@kukan/api/services/pipeline/pipeline-claim'
import { ChildExitedError } from '@kukan/api/services/child/host'
import { HeavyTimedOutError, HeavyTooLargeError, runHeavy } from '@/heavy'
import { HeavyShortOfMemoryError, WorkerStoppingError } from '../../../heavy/process'
import { RunCancelledError } from '../../../pipeline/run/step-tracker'

// The real heavy process, unless a test says how the request ends
vi.mock('@/heavy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/heavy')>()
  return { ...actual, runHeavy: vi.fn(actual.runHeavy) }
})

/** A real PDF, because the routing reads its page count */
async function pdfOf(pages: number): Promise<Buffer> {
  const doc = await PDFDocument.create()
  for (let i = 0; i < pages; i++) doc.addPage([200, 200])
  return Buffer.from(await doc.save())
}

/**
 * A PDF that says it is protected: only the /Encrypt entry, written into the
 * trailer directly — which is all the reader consults, and all the cut has to
 * refuse on.
 */
async function encryptedPdfOf(pages: number): Promise<Buffer> {
  const doc = await PDFDocument.load(await pdfOf(pages), { ignoreEncryption: true })
  const { context } = doc
  context.trailerInfo.Encrypt = context.register(
    context.obj({
      Filter: 'Standard',
      V: 1,
      R: 2,
      O: PDFString.of('x'.repeat(32)),
      U: PDFString.of('y'.repeat(32)),
      P: -1,
    })
  )
  return Buffer.from(await doc.save())
}

/**
 * A PNG whose header claims the given size over one row of pixel data — what
 * a decompression bomb looks like before it is opened. Decoding it would fail
 * on the missing rows, so a clean refusal shows the header was read alone.
 */
function pngClaiming(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr.set([8, 2, 0, 0, 0], 8) // 8-bit RGB, no interlace
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.alloc(1 + width * 3))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * A JPEG that is only a header claiming the given size. Like the PNG above, it
 * cannot be decoded, so a clean refusal shows the header was read alone.
 */
function jpegClaiming(width: number, height: number, progressive = false): Buffer {
  const segment = (marker: number, data: number[]) =>
    Buffer.from([0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 0xff, ...data])
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xdb, [0, ...Array<number>(64).fill(1)]),
    segment(progressive ? 0xc2 : 0xc0, [
      8,
      height >> 8,
      height & 0xff,
      width >> 8,
      width & 0xff,
      1,
      1,
      0x11,
      0,
    ]),
    segment(0xda, [1, 1, 0, 0, 63, 0]),
    Buffer.from([0, 0, 0, 0, 0xff, 0xd9]),
  ])
}

const DOCUMENT_TEXT = 'previews/document-text'

function deps(opts: {
  bytes?: Buffer
  /**
   * What Interpret extracted: in the text artifact, or for an earlier run's
   * text head, served through downloadRange
   */
  textHead?: string
  documents?: boolean
  maxImageBytes?: number
}): SummaryDeps {
  const storage = {
    download: vi.fn(async (key: string) =>
      Readable.from([
        key === DOCUMENT_TEXT
          ? artifactOf([{ loc: { page: 1 }, text: opts.textHead ?? '' }])
          : (opts.bytes ?? Buffer.from('x')),
      ])
    ),
    readUrl: (key: string) => `s3://test/${key}`,
    downloadRange: vi.fn(async () => ({
      stream: Readable.from([Buffer.from(opts.textHead ?? '', 'utf-8')]),
    })),
  } as unknown as StorageAdapter
  const ai = {
    getCompletionInfo: () => ({ provider: 'bedrock', defaultModel: 'm', allowlist: ['m'] }),
    getDocumentInfo: () =>
      opts.documents === false
        ? null
        : {
            documentFormats: ['pdf', 'xlsx', 'docx'],
            imageFormats: ['jpeg', 'png'],
            maxImageBytes: opts.maxImageBytes ?? 5 * 1024 * 1024,
          },
  } as unknown as MeteredAI
  return {
    db: {} as SummaryDeps['db'],
    storage,
    ai,
    log: createLogger({ name: 'test' }),
    model: 'jp.anthropic.claude-sonnet-4-6',
    locale: async () => 'ja',
  }
}

/** A ZIP container's first bytes — what every office format actually starts with */
const XLSX_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00])

function input(over: Partial<SummaryInput> = {}): SummaryInput {
  return {
    resourceId: '11111111-1111-1111-1111-111111111111',
    packageId: '22222222-2222-2222-2222-222222222222',
    version: 3,
    storageKey: 'resources/pkg/res/v1',
    format: 'PDF',
    size: 1024,
    ...over,
  }
}

const withTextHead: MaterialArtifacts = {
  pipelineStatus: 'complete',
  previewKey: null,
  pipelineMetadata: { documentTextKey: DOCUMENT_TEXT, documentTextBytes: 1 },
  liveStorageKey: 'resources/pkg/res/v1',
}
/** The last run's interpretation wrote what it was meant to */
const INTERPRETED = true

const noArtifacts: MaterialArtifacts = {
  pipelineStatus: 'complete',
  previewKey: null,
  pipelineMetadata: {},
  liveStorageKey: 'resources/pkg/res/v1',
}

describe('choosing what to send (ADR-053 §3)', () => {
  describe('PDF', () => {
    it('uses the extracted text when the text layer is thick enough', async () => {
      // 2 pages, 600 characters — well past the 100-per-page floor
      const plan = await planMaterial(
        input(),
        withTextHead,
        INTERPRETED,
        deps({ bytes: await pdfOf(2), textHead: 'あ'.repeat(600) })
      )

      expect(plan).toMatchObject({ kind: 'text-head' })
      expect(plan).not.toHaveProperty('attachment')
    })

    it('reads the text head an earlier run kept apart, where there is no artifact', async () => {
      const storage = deps({ bytes: await pdfOf(2), textHead: 'あ'.repeat(600) })
      const plan = await planMaterial(
        input(),
        { ...withTextHead, pipelineMetadata: { textHeadKey: 'previews/text-head.txt' } },
        INTERPRETED,
        storage
      )

      expect(plan).toMatchObject({ kind: 'text-head', coverage: { read: 600 } })
      expect(storage.storage.downloadRange).toHaveBeenCalledWith(
        'previews/text-head.txt',
        0,
        expect.any(Number)
      )
    })

    it('sends the original when the text layer is too thin to describe the file', async () => {
      // 5 pages, 50 characters — 10 a page
      const plan = await planMaterial(
        input(),
        withTextHead,
        INTERPRETED,
        deps({ bytes: await pdfOf(5), textHead: 'あ'.repeat(50) })
      )

      expect(plan).toMatchObject({ kind: 'original' })
      expect(plan).toHaveProperty('attachment.format', 'pdf')
    })

    it('sends the original when nothing was extracted at all', async () => {
      const plan = await planMaterial(
        input(),
        noArtifacts,
        INTERPRETED,
        deps({ bytes: await pdfOf(3) })
      )

      expect(plan).toMatchObject({ kind: 'original' })
    })

    it('takes the extracted text when the file will not open for counting', async () => {
      // pdf-lib refuses some real PDFs ("Expected instance of PDFDict"). That
      // says our parser could not open the file, which is poor evidence the
      // provider will make more of the whole of it — and the text is already
      // extracted, so it is the surer path as well as the cheaper one.
      const plan = await planMaterial(
        input(),
        withTextHead,
        INTERPRETED,
        deps({ bytes: Buffer.from('%PDF-1.4\nnot really a pdf'), textHead: 'あ'.repeat(600) })
      )

      expect(plan).toMatchObject({ kind: 'text-head' })
    })

    it('does not send the original where its page tree bounds no number of pages', async () => {
      const bytes = await pdfOfSharedNodes(30)

      expect(await planMaterial(input(), noArtifacts, INTERPRETED, deps({ bytes }))).toEqual({
        reason: 'too-large',
      })
      expect(
        await planMaterial(
          input(),
          withTextHead,
          INTERPRETED,
          deps({ bytes, textHead: 'あ'.repeat(50) })
        )
      ).toMatchObject({ kind: 'text-head' })
    })

    it('refuses bytes that are not a PDF at all, and says which it is', async () => {
      // A publisher's dead link answered with its front page, stored as a
      // version: 44KB of「PDF」opening `<!doctype html>` (ADR-047). Nothing to
      // re-ask on a later run, so it stands rather than being quoted for again.
      const plan = await planMaterial(
        input(),
        noArtifacts,
        INTERPRETED,
        deps({ bytes: Buffer.from('<!doctype html>\n<html lang="ja"><title>東京消防庁</title>') })
      )

      expect(plan).toEqual({ reason: 'format-mismatch' })
    })

    it('sends the original when it will not open and nothing was extracted', async () => {
      // The signature is there; only pdf-lib gave up, which is not a mismatch
      const plan = await planMaterial(
        input(),
        noArtifacts,
        INTERPRETED,
        deps({ bytes: Buffer.from('%PDF-1.4\nnot really a pdf') })
      )

      expect(plan).toMatchObject({ kind: 'original' })
    })

    it('takes the text of a long document whose head filled the budget', async () => {
      // The head is read up to a byte cap, so dividing it by the page count of
      // a long document measures the cap: 16KB of Japanese over 467 pages
      // reads as 11 characters a page whatever the file holds. Treating that
      // as a thin layer sent the original for every PDF past about fifty
      // pages, and one such yearbook came back with the model reporting it
      // could extract nothing.
      const plan = await planMaterial(
        input(),
        withTextHead,
        INTERPRETED,
        // Japanese, three bytes a character: past the 16KB cap
        deps({ bytes: await pdfOf(467), textHead: '下'.repeat(6000) })
      )

      expect(plan).toMatchObject({ kind: 'text-head' })
    })

    it('still sends the original where the whole of a thin layer was read', async () => {
      // Short of the cap the head is all there was, so the ratio means what it
      // says: 300 characters over 60 pages is five a page.
      const plan = await planMaterial(
        input(),
        withTextHead,
        INTERPRETED,
        deps({ bytes: await pdfOf(60), textHead: 'あ'.repeat(300) })
      )

      expect(plan).toMatchObject({ kind: 'original' })
    })

    it('sends the front of a document past the page limit, and says so', async () => {
      // Tokens follow pages, so the limit is what one PDF can cost — and it is
      // the same ceiling whether the rest is cut off or the file is refused.
      // Refusing bought nothing and lost the abstract on exactly the files it
      // is worth most on.
      const plan = await planMaterial(
        input(),
        noArtifacts,
        INTERPRETED,
        deps({ bytes: await pdfOf(60) })
      )

      expect(plan).toMatchObject({
        kind: 'original',
        coverage: { read: SUMMARY_MAX_PDF_PAGES, total: 60 },
      })
      // Cut, not merely declared cut: what goes is what the coverage claims
      const sent = await PDFDocument.load((plan as MaterialPlan).attachment!.bytes)
      expect(sent.getPageCount()).toBe(SUMMARY_MAX_PDF_PAGES)
    })

    it('will not cut a protected document, whose pages would come out blank', async () => {
      // `ignoreEncryption` parses the structure without decrypting it, so the
      // content streams cross into a document with no key: 50 blank pages out
      // of a yearbook holding 575,761 characters. Counting is safe; copying is
      // not, and the text layer is the path left.
      const plan = await planMaterial(
        input(),
        withTextHead,
        INTERPRETED,
        deps({ bytes: await encryptedPdfOf(60), textHead: 'あ'.repeat(300) })
      )

      expect(plan).toMatchObject({ kind: 'text-head' })
    })

    it('leaves a document inside the limit whole, and claims nothing about pages', async () => {
      // "All of it" is what an absent coverage says, and saying it twice would
      // move every digest written before this.
      const plan = await planMaterial(
        input(),
        noArtifacts,
        INTERPRETED,
        deps({ bytes: await pdfOf(3) })
      )

      expect(plan).toMatchObject({ kind: 'original' })
      expect((plan as MaterialPlan).coverage).toBeUndefined()
    })

    it('falls back to the extracted text past the byte limit, where the original cannot go', async () => {
      const plan = await planMaterial(
        input({ size: 40 * 1024 * 1024 }),
        withTextHead,
        INTERPRETED,
        deps({ textHead: 'あ'.repeat(600) })
      )

      expect(plan).toMatchObject({ kind: 'text-head' })
    })

    it('gives up past the byte limit with nothing extracted', async () => {
      const plan = await planMaterial(
        input({ size: 40 * 1024 * 1024 }),
        noArtifacts,
        INTERPRETED,
        deps({})
      )

      expect(plan).toEqual({ reason: 'too-large' })
    })

    it('keeps a thin text layer when the provider takes no originals', async () => {
      const plan = await planMaterial(
        input(),
        withTextHead,
        INTERPRETED,
        deps({ bytes: await pdfOf(5), textHead: 'あ'.repeat(50), documents: false })
      )

      expect(plan).toMatchObject({ kind: 'text-head' })
    })
  })

  describe('Office', () => {
    it('sends the original within the byte limit', async () => {
      const plan = await planMaterial(
        input({ format: 'XLSX', size: 500 * 1024 }),
        noArtifacts,
        INTERPRETED,
        deps({ bytes: XLSX_BYTES })
      )

      expect(plan).toMatchObject({ kind: 'original' })
      expect(plan).toHaveProperty('attachment.format', 'xlsx')
    })

    it('refuses bytes that are not the container the format is', async () => {
      // An office file is a ZIP; a publisher's error page is not (ADR-047)
      const plan = await planMaterial(
        input({ format: 'XLSX', size: 500 * 1024 }),
        noArtifacts,
        INTERPRETED,
        deps({ bytes: Buffer.from('<!doctype html>') })
      )

      expect(plan).toEqual({ reason: 'format-mismatch' })
    })

    it('refuses past it — the tokens inside cannot be measured from here', async () => {
      const plan = await planMaterial(
        input({ format: 'XLSX', size: 2 * 1024 * 1024 }),
        noArtifacts,
        INTERPRETED,
        deps({})
      )

      expect(plan).toEqual({ reason: 'too-large' })
    })

    it('treats an unknown size as an unbounded one', async () => {
      const plan = await planMaterial(
        input({ format: 'XLSX', size: null }),
        noArtifacts,
        INTERPRETED,
        deps({})
      )

      expect(plan).toEqual({ reason: 'too-large' })
    })

    it('reads the extracted text for a format no provider takes as a document', async () => {
      // No provider lists PPT, so its original can never go — but Index has
      // already written text for it, and that is material (ADR-053 §3.6)
      const plan = await planMaterial(
        input({ format: 'PPTX', size: 100 * 1024 }),
        withTextHead,
        INTERPRETED,
        deps({ textHead: 'あ'.repeat(400) })
      )

      expect(plan).toMatchObject({ kind: 'text-head', coverage: { read: 400 } })
    })

    it('refuses it only when there is no extracted text either', async () => {
      const plan = await planMaterial(
        input({ format: 'PPTX', size: 100 * 1024 }),
        noArtifacts,
        INTERPRETED,
        deps({})
      )

      expect(plan).toEqual({ reason: 'unsupported-format' })
    })

    it('still sends the original for a format the provider does take', async () => {
      // Office originals are not swapped for extracted text: that comparison
      // has not been made (ADR-053 §3.6)
      const plan = await planMaterial(
        input({ format: 'XLSX', size: 500 * 1024 }),
        withTextHead,
        INTERPRETED,
        deps({ bytes: XLSX_BYTES, textHead: 'あ'.repeat(400) })
      )

      expect(plan).toMatchObject({ kind: 'original' })
    })
  })

  describe('images', () => {
    it('sends one that is already within the API limit unchanged', async () => {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('jpeg-bytes')])
      const plan = await planMaterial(
        input({ format: 'JPEG', size: 1024 }),
        noArtifacts,
        INTERPRETED,
        deps({ bytes })
      )

      expect(plan).toMatchObject({ kind: 'image' })
      expect(plan).toHaveProperty('attachment.bytes', bytes)
    })

    it('sends nothing for a page served in place of the image, and decodes nothing', async () => {
      const bytes = Buffer.from('<!doctype html><title>Not Found</title>')
      const plan = await planMaterial(
        input({ format: 'PNG', size: bytes.byteLength }),
        noArtifacts,
        INTERPRETED,
        deps({ bytes, maxImageBytes: 16 })
      )

      expect(plan).toEqual({ reason: 'format-mismatch' })
    })

    // 100M pixels: over the worker's limit, under sharp's own default
    it.each([
      ['a PNG', 'PNG', () => pngClaiming(10_000, 10_000)],
      ['a baseline JPEG', 'JPEG', () => jpegClaiming(10_000, 10_000)],
      ['a progressive JPEG', 'JPEG', () => jpegClaiming(10_000, 10_000, true)],
    ])(
      'refuses %s whose header claims more pixels than the limit, without decoding it',
      async (_, format, make) => {
        const bytes = make()
        const plan = await planMaterial(
          input({ format, size: bytes.byteLength }),
          noArtifacts,
          INTERPRETED,
          deps({ bytes, maxImageBytes: 16 })
        )

        expect(plan).toEqual({ reason: 'too-large' })
      }
    )

    it('still downscales one over the byte limit and within the pixel limit', async () => {
      const bytes = await sharp({
        create: { width: 3200, height: 100, channels: 3, background: '#808080' },
      })
        .png()
        .toBuffer()
      const plan = await planMaterial(
        input({ format: 'PNG', size: bytes.byteLength }),
        noArtifacts,
        INTERPRETED,
        deps({ bytes, maxImageBytes: 16 })
      )

      expect(plan).toMatchObject({ kind: 'image' })
      const sent = (plan as MaterialPlan).attachment?.bytes as Buffer
      expect((await sharp(sent).metadata()).width).toBe(1600)
    })

    it('is not offered where the provider takes no images', async () => {
      const plan = await planMaterial(
        input({ format: 'PNG', size: 1024 }),
        noArtifacts,
        INTERPRETED,
        deps({ documents: false })
      )

      expect(plan).toEqual({ reason: 'unsupported-format' })
    })
  })

  it('says so when there is no material at all', async () => {
    const plan = await planMaterial(
      input({ format: 'RDF', size: 1024 }),
      { ...noArtifacts, pipelineStatus: 'complete' },
      INTERPRETED,
      deps({})
    )

    expect(plan).toEqual({ reason: 'no-material' })
  })
})

describe('each kind is gated on the step that wrote what it reads', () => {
  it('refuses an ODT whose interpretation failed', async () => {
    // The extracted text of an ODT comes from Interpret. A run whose
    // interpretation failed would describe the file with the text of the
    // version before it — the artifact is still on the row.
    const plan = await planMaterial(
      input({ format: 'ODT' }),
      withTextHead,
      false,
      deps({ textHead: 'これは前の版から抽出されたテキストで、十分な長さがあります。'.repeat(4) })
    )

    expect(plan).toEqual({ reason: 'no-material' })
  })

  it('reads a text file even when the interpretation failed', async () => {
    // A text file is read from the object, which is settled (ADR-046). The
    // interpretation writes nothing it needs, so its failure costs nothing.
    const plan = await planMaterial(
      input({ format: 'TXT' }),
      { ...noArtifacts, liveStorageKey: 'resources/pkg/res/v1' },
      false,
      deps({ textHead: 'これは本体から読んだ十分な長さの日本語テキストです。'.repeat(4) })
    )

    expect(plan).toMatchObject({ kind: 'text' })
  })

  it('still refuses a table whose interpretation failed', async () => {
    const plan = await planMaterial(
      input({ format: 'CSV' }),
      { ...noArtifacts, previewKey: 'previews/p.parquet' },
      false,
      deps({})
    )

    expect(plan).toEqual({ reason: 'no-material' })
  })
})

describe('the parsing runs in the heavy process (ADR-059)', () => {
  /** An image over the byte limit, which has to be downscaled */
  async function oversizedPng(): Promise<Buffer> {
    return sharp({ create: { width: 3200, height: 100, channels: 3, background: '#808080' } })
      .png()
      .toBuffer()
  }

  const pngPlan = async () => {
    const bytes = await oversizedPng()
    return planMaterial(
      input({ format: 'PNG', size: bytes.byteLength }),
      noArtifacts,
      INTERPRETED,
      deps({ bytes, maxImageBytes: 16 })
    )
  }

  it('counts and cuts the PDF in one request, touching the claim the run holds', async () => {
    const claim = { id: 'c', resourceId: 'r', runId: 'run' } as unknown as ResourceClaim
    vi.mocked(runHeavy).mockClear()
    await planMaterial(input({ claim }), noArtifacts, INTERPRETED, deps({ bytes: await pdfOf(60) }))

    expect(vi.mocked(runHeavy).mock.calls.map(([request]) => request.kind)).toEqual(['read-pdf'])
    expect(vi.mocked(runHeavy).mock.calls[0][1]).toEqual(expect.any(Function))
  })

  // What the file did to the process: the answer for this run
  const fileDefeatedIt = [
    ['outgrew the process', () => new HeavyTooLargeError()],
    ['ran out of time', () => new HeavyTimedOutError()],
    ['crashed it', () => new ChildExitedError('SIGSEGV')],
  ] as const

  it.each(fileDefeatedIt)('takes the text of a PDF that %s', async (_, error) => {
    vi.mocked(runHeavy).mockRejectedValueOnce(error())
    const plan = await planMaterial(
      input(),
      withTextHead,
      INTERPRETED,
      deps({ bytes: await pdfOf(5), textHead: 'あ'.repeat(50) })
    )
    expect(plan).toMatchObject({ kind: 'text-head' })
  })

  it.each(fileDefeatedIt)(
    'never sends the original of a PDF that %s, whose pages nothing bounds',
    async (_, error) => {
      vi.mocked(runHeavy).mockRejectedValueOnce(error())
      const plan = await planMaterial(
        input(),
        noArtifacts,
        INTERPRETED,
        deps({ bytes: await pdfOf(60) })
      )
      expect(plan).toEqual({ reason: 'too-large' })
    }
  )

  it.each(fileDefeatedIt)('refuses an image whose downscale %s as too large', async (_, error) => {
    vi.mocked(runHeavy).mockRejectedValueOnce(error())
    expect(await pngPlan()).toEqual({ reason: 'too-large' })
  })

  // Nothing about the file: the run is cut short, or the step fails, and
  // nothing is recorded against it
  it.each([
    ['the worker stopping', () => new WorkerStoppingError()],
    ['the container short of memory', () => new HeavyShortOfMemoryError()],
    ['the claim lost', () => new RunCancelledError('r')],
    ['a process that exited of itself', () => new ChildExitedError(1)],
    // A Ctrl-C reaching the process group, or a stop from outside
    ['a process interrupted', () => new ChildExitedError('SIGINT')],
    ['a process terminated', () => new ChildExitedError('SIGTERM')],
    ['a failure the parser did not answer', () => new Error('Cannot find module')],
  ])('lets %s through', async (_, error) => {
    const err = error()
    vi.mocked(runHeavy).mockRejectedValueOnce(err)
    await expect(
      planMaterial(input(), noArtifacts, INTERPRETED, deps({ bytes: await pdfOf(3) }))
    ).rejects.toBe(err)

    vi.mocked(runHeavy).mockRejectedValueOnce(err)
    await expect(pngPlan()).rejects.toBe(err)
  })

  // Answers that need no page count are given without a turn there: every
  // interpretation on the worker waits behind it
  describe('is not asked where the PDF would not be sent', () => {
    it.each([
      ['a capped text head', { textHead: '下'.repeat(6000) }, true, 'text-head'],
      [
        'text, and a provider that takes no PDFs',
        { textHead: 'あ'.repeat(50) },
        false,
        'text-head',
      ],
    ] as const)('%s', async (_, opts, documents, kind) => {
      vi.mocked(runHeavy).mockClear()
      const plan = await planMaterial(
        input(),
        withTextHead,
        INTERPRETED,
        deps({ bytes: await pdfOf(60), textHead: opts.textHead, documents })
      )
      expect(plan).toMatchObject({ kind })
      expect(runHeavy).not.toHaveBeenCalled()
    })

    it.each([
      ['a PDF', () => pdfOf(3), { reason: 'unsupported-format' }],
      ['an error page', async () => Buffer.from('<!doctype html>'), { reason: 'format-mismatch' }],
    ])('nor for %s with no text and a provider that takes no PDFs', async (_, bytes, expected) => {
      vi.mocked(runHeavy).mockClear()
      const plan = await planMaterial(
        input(),
        noArtifacts,
        INTERPRETED,
        deps({ bytes: await bytes(), documents: false })
      )
      expect(plan).toEqual(expected)
      expect(runHeavy).not.toHaveBeenCalled()
    })

    it('counts, but does not cut, a long document whose text layer is thick', async () => {
      // 6,100 characters over 60 pages: about 100 a page, not thin, and short of the cap
      vi.mocked(runHeavy).mockClear()
      const plan = await planMaterial(
        input(),
        withTextHead,
        INTERPRETED,
        deps({ bytes: await pdfOf(60), textHead: 'a'.repeat(6100) })
      )
      expect(plan).toMatchObject({ kind: 'text-head' })
      const [request] = vi.mocked(runHeavy).mock.calls[0]
      expect(request).toMatchObject({ kind: 'read-pdf', cutPast: 61 })
      expect(await vi.mocked(runHeavy).mock.results[0].value).toMatchObject({
        pages: 60,
        cut: false,
      })
    })
  })
})
