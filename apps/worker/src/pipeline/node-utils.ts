/**
 * Node.js-specific stream and temp-file utilities (Buffer, Readable).
 */

import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { Readable, pipeline } from 'node:stream'
import { promisify } from 'node:util'
import { createZstdDecompress } from 'node:zlib'

import { toCharset } from '@kukan/shared'
import { removeStaleTempDirs, spillDirPrefix } from '@kukan/lake'
import { ENCODING_SAMPLE_SIZE, ENCODING_SCAN_LIMIT } from '@/config'

const pipelineAsync = promisify(pipeline)

/** Collect a Readable stream into a single Buffer, optionally capped at maxBytes.
 *  When capped, the chunk that crosses the cap IS included, so the returned
 *  buffer is >= maxBytes exactly when the source was truncated — callers can
 *  detect truncation by length. (Bounded overshoot of one chunk; never the
 *  whole oversize object.) */
export async function streamToBuffer(stream: Readable, maxBytes?: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let totalSize = 0
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    chunks.push(buf)
    totalSize += buf.length
    if (maxBytes && totalSize >= maxBytes) {
      stream.destroy()
      break
    }
  }
  return Buffer.concat(chunks)
}

/**
 * Read as much of a stream as encoding detection needs, and no more.
 *
 * A fixed head is not enough. Detection learns only from the **non-ASCII**
 * bytes, and a file whose first megabyte is ids, dates and numbers holds none —
 * so a 64KB sample answers from nothing, and the Japanese further down comes
 * back as mojibake. Measured on a 104KB Shift_JIS text whose first 102KB were
 * ASCII: the sample said UTF-8, the whole file said Shift_JIS.
 *
 * So this reads until a non-ASCII byte turns up, then takes `window` bytes from
 * there. Everything before it is dropped as it goes: it is not evidence
 * ({@link detectEncoding} discards it anyway), and keeping it would mean
 * concatenating up to `limit` to return 64KB.
 *
 * A file that is ASCII to `limit` has nothing to find, and the head is returned
 * — chardet is synchronous and takes ~1s over 8MB where 64KB takes ~16ms, for
 * the same answer.
 */
export async function readEncodingSample(
  stream: Readable,
  window = ENCODING_SAMPLE_SIZE,
  limit = ENCODING_SCAN_LIMIT
): Promise<Buffer> {
  const kept: Buffer[] = []
  let keptBytes = 0
  let scanned = 0
  let found = false

  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    scanned += buf.length

    if (found) {
      kept.push(buf)
      keptBytes += buf.length
    } else {
      const at = firstNonAscii(buf)
      if (at === -1) {
        // Still nothing. Hold the head in case the whole file is ASCII, and let
        // the rest go by — it would only be scanned again as filler.
        if (keptBytes < window) {
          kept.push(buf)
          keptBytes += buf.length
        }
      } else {
        found = true
        kept.length = 0
        kept.push(buf.subarray(at))
        keptBytes = buf.length - at
      }
    }

    if (scanned >= limit || keptBytes >= window) {
      stream.destroy()
      break
    }
  }
  // One chunk is the common case for a small file; concatenating it would copy
  // for nothing.
  return kept.length === 1 ? kept[0] : Buffer.concat(kept)
}

/**
 * Offset of the first byte the candidate encodings could disagree about.
 *
 * A plain loop rather than `findIndex`, whose per-byte JS callback costs ~7x
 * over the megabytes this scans before giving up on an ASCII file.
 */
function firstNonAscii(buf: Buffer): number {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] & 0x80) return i
  }
  return -1
}

/**
 * The lines of a zstd-compressed UTF-8 stream — the NDJSON artifacts the
 * pipeline writes beside a preview. Through `pipeline`, not `pipe`: a read
 * that fails midway has to fail the lines.
 */
export function zstdLines(stream: Readable): AsyncGenerator<string> {
  return streamLines(pipeline(stream, createZstdDecompress(), () => {}))
}

/**
 * Yield lines from a text stream in `encoding` without loading the entire file into memory.
 *
 * A line is held whole, so `maxLineChars` is what bounds the memory where the
 * file decides the line's length: past it the rest of the line is read and
 * dropped, and `onCut` is told.
 */
export async function* streamLines(
  stream: Readable,
  encoding = 'utf-8',
  maxLineChars = Infinity,
  onCut?: () => void
): AsyncGenerator<string> {
  // Streaming decode carries a multi-byte character, or a stateful encoding's
  // shift, across chunk boundaries — so a Shift_JIS file need not be held whole
  const decoder = new TextDecoder(toCharset(encoding))
  // The line being read, in pieces: joining it to each chunk as it came would
  // copy it once a chunk, and a file with no line breaks is all one line
  let pieces: string[] = []
  let held = 0
  const hold = (piece: string) => {
    const room = Math.max(maxLineChars - held, 0)
    if (piece.length <= room) {
      pieces.push(piece)
      held += piece.length
      return
    }
    onCut?.()
    if (room > 0) pieces.push(piece.slice(0, room))
    held = maxLineChars
  }
  for await (const chunk of stream) {
    const text = decoder.decode(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), {
      stream: true,
    })
    const parts = text.split('\n')
    hold(parts[0]!)
    if (parts.length === 1) continue
    yield pieces.join('')
    // Every line this chunk starts, the last of them still being read
    for (let i = 1; i < parts.length; i++) {
      pieces = []
      held = 0
      hold(parts[i]!)
      if (i < parts.length - 1) yield pieces.join('')
    }
  }
  hold(decoder.decode())
  const tail = pieces.join('')
  if (tail) yield tail
}

/** The worker's files being read, each in a directory of its own */
const FILE_TEMP_PREFIX = 'kukan-worker-'
/** The heavy process's own temporary directory (ADR-059) */
export const HEAVY_TEMP_PREFIX = 'kukan-heavy-'

/**
 * The worker's own temporary directories: ones only it makes, so a start can
 * remove what a killed one left without reaching anything the web beside it on
 * a development host has open — the lake's spill, which both make, among them.
 */
const WORKER_TEMP_PREFIXES = [FILE_TEMP_PREFIX, HEAVY_TEMP_PREFIX, spillDirPrefix('interpret')]

/**
 * Remove the worker's temporary directories a killed process left behind — a
 * file being read, a heavy process's — untouched for `olderThanMs`. Each removes
 * its own however it ends, short of the process dying; a long-running Compose
 * host would otherwise keep every one.
 *
 * @returns how many were removed.
 */
export function removeStaleWorkerTemp(olderThanMs: number): Promise<number> {
  return removeStaleTempDirs(tmpdir(), WORKER_TEMP_PREFIXES, olderThanMs)
}

/** The values of an NDJSON file, its blank lines skipped */
export async function* ndjsonValues<T>(path: string): AsyncGenerator<T> {
  for await (const line of streamLines(createReadStream(path))) {
    if (line) yield JSON.parse(line) as T
  }
}

/** A new temporary directory of the worker's, for its caller to remove */
export function workerTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), FILE_TEMP_PREFIX))
}

/** Write a Readable stream to a temp file and return its path */
export async function streamToTempFile(stream: Readable, ext?: string): Promise<string> {
  const dir = await workerTempDir()
  const safeExt = ext?.replace(/[^a-zA-Z0-9]/g, '')
  const filePath = join(dir, safeExt ? `data.${safeExt}` : 'data')
  try {
    await pipelineAsync(stream, createWriteStream(filePath))
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    throw err
  }
  return filePath
}

/**
 * Rewrite a file as UTF-8 beside itself, returning the new path.
 *
 * Decoded a chunk at a time so a large file never becomes a single JS string —
 * the allocation ADR-046 set out to remove. `TextDecoderStream` carries the
 * decoder across chunk boundaries, which matters for every multi-byte encoding
 * and is the whole reason this cannot be a per-chunk `toString`.
 */
export async function transcodeToUtf8(filePath: string, charset: string): Promise<string> {
  const outPath = `${filePath}.utf8`
  await pipelineAsync(
    Readable.toWeb(createReadStream(filePath)) as unknown as NodeJS.ReadableStream,
    new TextDecoderStream(charset) as unknown as NodeJS.ReadWriteStream,
    createWriteStream(outPath)
  )
  return outPath
}

/** First `maxBytes` of a file. Allocates that much, so callers bound it. */
export async function readHead(filePath: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(filePath, 'r')
  try {
    const buf = Buffer.alloc(maxBytes)
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

/** A file beside `filePath` from `streamToTempFile`, gone with it at `cleanupTempFile` */
export function siblingTempPath(filePath: string, name: string): string {
  return join(dirname(filePath), name)
}

/** Remove the temp file and its parent directory */
export async function cleanupTempFile(filePath: string): Promise<void> {
  await rm(dirname(filePath), { recursive: true, force: true })
}
