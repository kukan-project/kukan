/**
 * The metadata embedded in a version's file (ADR-081): by ExifTool, and by a
 * reader of our own for the compound files (DOC, XLS, PPT, Ichitaro) whose
 * Japanese ExifTool leaves garbled. Office's custom properties under a Japanese
 * name, which ExifTool leaves out, are added to what it read.
 *
 * ExifTool is a Perl command, installed in the worker's image and on a
 * development host by hand. It reads what users upload, so it runs with a
 * temporary directory for its working directory, none of the worker's secrets
 * in its environment, no configuration file, and limits on its time, memory
 * and output.
 */

import { execFile } from 'node:child_process'
import { dirname } from 'node:path'
import { childEnvironment } from '@kukan/api/services/child/host'
import {
  binaryValue,
  COMPOUND_FILE_SIGNATURE,
  createLogger,
  cutText,
  FORMAT_SIGNATURE_BYTES,
  hasSignature,
  type FileMetadataField,
  type FileMetadataReading,
  ZIP_SIGNATURE,
} from '@kukan/shared'
import {
  EXIFTOOL_MAX_MEMORY_KB,
  EXIFTOOL_MAX_OUTPUT_BYTES,
  EXIFTOOL_TIMEOUT_MS,
  FILE_METADATA_MAX_CHARS,
  FILE_METADATA_MAX_FIELDS,
  FILE_METADATA_MAX_VALUE_CHARS,
} from '@/config'
import { runHeavy, HeavyTimedOutError, HeavyTooLargeError } from '@/heavy'
import { heavySection } from '@/heavy-section'
import { abandonsRun } from '../run/abandons-run'
import { readHead } from '../node-utils'

const log = createLogger({ name: 'worker' }).child({ component: 'file-metadata' })

/**
 * Read the metadata of the file at `path`, a temporary file under a name of
 * ours. Null where it could not be tried: ExifTool or the Perl module it opens
 * Office files with is not installed, which says nothing of the file.
 */
export async function readFileMetadata(
  path: string,
  keepHeld?: () => Promise<void>
): Promise<FileMetadataReading | null> {
  // By its bytes, not its format: an XLSX published as `.xls` is ExifTool's
  const head = await readHead(path, FORMAT_SIGNATURE_BYTES)
  const reading = hasSignature(head, COMPOUND_FILE_SIGNATURE)
    ? await readCompoundProperties(path, keepHeld)
    : await readWithExifTool(path)
  if (!reading) return null
  const whole =
    reading.status === 'read' && hasSignature(head, ZIP_SIGNATURE)
      ? await withUnnamedProperties(path, reading, keepHeld)
      : reading
  return withinLimits(whole)
}

async function readCompoundProperties(
  path: string,
  keepHeld?: () => Promise<void>
): Promise<FileMetadataReading> {
  try {
    return await runHeavy({ kind: 'read-properties', documentPath: path }, keepHeld)
  } catch (err) {
    if (abandonsRun(err)) throw err
    if (err instanceof HeavyTimedOutError) return { status: 'failed', reason: 'timed-out' }
    if (err instanceof HeavyTooLargeError) return { status: 'failed', reason: 'too-large' }
    return { status: 'failed', reason: 'unreadable' }
  }
}

const EXIFTOOL_ARGS = [
  // Must come first: no configuration file, which is Perl code it would run
  '-config',
  '',
  '-json',
  // Every value quoted, so a long serial number is not rounded as a number
  '-api',
  'StructFormat=JSONQ',
  // Named by where each is from, and the same tag met twice kept twice
  '-G1:4',
  '-a',
  // Decimal degrees, as maps take them
  '-coordFormat',
  '%.6f',
] as const

/** A shell that caps its own memory, then becomes ExifTool: a kill reaches it. */
const LIMITED_EXIFTOOL =
  `ulimit -v ${EXIFTOOL_MAX_MEMORY_KB} 2>/dev/null; ` + 'exec exiftool "$@" </dev/null 2>/dev/null'

/** The shell's exit code for a command it could not find. */
const COMMAND_NOT_FOUND = 127

/**
 * A PDF saved over again holds an author for each time, and ExifTool stops at
 * one, saying so, unless told to go on past its minor errors (`-m`). Only then:
 * that also has it decrypt a protected PDF's images' colour profiles, for
 * longer than it is given, and silences the warnings of what was left unread.
 */
async function readWithExifTool(path: string): Promise<FileMetadataReading | null> {
  const reading = await runExifTool(path)
  if (reading?.status !== 'read' || !reading.warning?.includes('Ignored duplicate Info')) {
    return reading
  }
  const whole = await runExifTool(path, ['-m'])
  return whole?.status === 'read' ? whole : reading
}

async function withUnnamedProperties(
  path: string,
  reading: Extract<FileMetadataReading, { status: 'read' }>,
  keepHeld?: () => Promise<void>
): Promise<FileMetadataReading> {
  try {
    const request = { kind: 'read-custom-properties', documentPath: path } as const
    const fields = await runHeavy(request, keepHeld)
    return { ...reading, fields: [...reading.fields, ...fields] }
  } catch (err) {
    if (abandonsRun(err)) throw err
    // What ExifTool read stands, said to be a part
    log.info({ err }, 'Custom properties of an Office file could not be read')
    const warning = [reading.warning, 'Custom properties could not be read'].filter(Boolean)
    return { ...reading, warning: warning.join('; ') }
  }
}

/** In the heavy work's turn: its memory comes out of the same container. */
function runExifTool(
  path: string,
  extraArgs: readonly string[] = []
): Promise<FileMetadataReading | null> {
  const cwd = dirname(path)
  const args = ['-c', LIMITED_EXIFTOOL, 'exiftool', ...EXIFTOOL_ARGS, ...extraArgs, path]
  const options = {
    cwd,
    env: childEnvironment(process.env, cwd, []) as NodeJS.ProcessEnv,
    timeout: EXIFTOOL_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: EXIFTOOL_MAX_OUTPUT_BYTES,
  } as const
  return heavySection(
    () =>
      new Promise((resolve, reject) => {
        execFile('/bin/sh', args, options, (err, stdout) => {
          if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            resolve({ status: 'failed', reason: 'too-large' })
          } else if (err?.killed) {
            resolve({ status: 'failed', reason: 'timed-out' })
          } else if (err?.code === COMMAND_NOT_FOUND) {
            log.warn('ExifTool is not installed: embedded file metadata is not read')
            resolve(null)
          } else if (typeof err?.code === 'string') {
            // The shell itself did not start
            reject(err)
          } else {
            // Whatever it exited with: its output says what it could not read
            resolve(parseExifTool(stdout))
          }
        })
      })
  )
}

/** Groups that say nothing of the file: our copy of it, an archive's entries. */
const LEFT_OUT_GROUPS = new Set(['System', 'ZIP'])

const BINARY_VALUE = /^\(Binary data (\d+) bytes/

/**
 * What ExifTool's JSON says. Null where the Perl module that opens Office files
 * is missing.
 */
export function parseExifTool(output: string): FileMetadataReading | null {
  let tags: Record<string, unknown>
  try {
    tags = (JSON.parse(output) as Record<string, unknown>[])[0] ?? {}
  } catch {
    // Died on the way, out of memory say
    return { status: 'failed', reason: 'unreadable' }
  }
  const fields: FileMetadataField[] = []
  const warnings: string[] = []
  let error = false
  for (const [key, raw] of Object.entries(tags)) {
    // `group:name`, or `group:CopyN:name` for the same tag met again
    const parts = key.split(':')
    const group = parts[0]
    const name = parts.at(-1)!
    if (group === 'ExifTool') {
      if (name === 'Error') error = true
      if (name === 'Warning') warnings.push(String(raw))
      continue
    }
    if (parts.length < 2 || LEFT_OUT_GROUPS.has(group)) continue
    const value = Array.isArray(raw) ? raw.map(textOf) : textOf(raw)
    if (typeof value === 'string' ? !value.trim() : value.length === 0) continue
    fields.push({ group, name, value })
  }
  if (warnings.some((w) => w.includes('Archive::Zip'))) {
    log.warn('Perl module Archive::Zip is not installed: embedded file metadata is not read')
    return null
  }
  if (error) return { status: 'failed', reason: 'unreadable' }
  if (warnings.some((w) => /password/i.test(w))) return { status: 'failed', reason: 'encrypted' }
  const warning = warnings.filter(tellsOfUnread).join('; ')
  return { status: 'read', fields, truncated: false, ...(warning && { warning }) }
}

/**
 * Whether a warning is of something left unread. ExifTool marks one about the
 * file's form alone `[minor]`, and one that affected the reading `[Minor]`; but
 * also `[minor]` are a camera's own block it could not read, where owners and
 * serial numbers are, and a video's track of locations it takes an option for.
 */
function tellsOfUnread(warning: string): boolean {
  return (
    !warning.startsWith('[minor]') ||
    /^\[minor\] (Unrecognized|Bad|Invalid) |ExtractEmbedded/.test(warning)
  )
}

function textOf(raw: unknown): string {
  const text = typeof raw === 'object' ? JSON.stringify(raw) : String(raw)
  const binary = BINARY_VALUE.exec(text)
  return binary ? binaryValue(Number(binary[1])) : text
}

/**
 * The reading as it is kept: cut to the limits, and without what PostgreSQL's
 * `jsonb` refuses (NUL, half a surrogate pair), which a file may hold anywhere.
 */
export function withinLimits(reading: FileMetadataReading): FileMetadataReading {
  if (reading.status !== 'read') return reading
  let truncated = reading.truncated
  let left = FILE_METADATA_MAX_CHARS
  const keep = (text: string, max: number): string => {
    const clean = text.replaceAll('\0', '')
    if (clean.length > max) truncated = true
    // Through UTF-8, which turns half a pair into U+FFFD
    return Buffer.from(cutText(clean, max)).toString()
  }
  const keepValue = (text: string): string => {
    const kept = keep(text, Math.min(left, FILE_METADATA_MAX_VALUE_CHARS))
    left -= kept.length
    return kept
  }

  const fields: FileMetadataField[] = []
  for (const field of reading.fields) {
    if (fields.length >= FILE_METADATA_MAX_FIELDS || left <= 0) {
      truncated = true
      break
    }
    const name = keepValue(field.name)
    const group = keepValue(field.group)
    if (typeof field.value === 'string') {
      fields.push({ group, name, value: keepValue(field.value) })
      continue
    }
    const value: string[] = []
    for (const item of field.value) {
      if (value.length >= FILE_METADATA_MAX_FIELDS || left <= 0) {
        truncated = true
        break
      }
      value.push(keepValue(item))
    }
    fields.push({ group, name, value })
  }
  return {
    status: 'read',
    fields,
    truncated,
    ...(reading.warning && { warning: keep(reading.warning, FILE_METADATA_MAX_VALUE_CHARS) }),
  }
}
