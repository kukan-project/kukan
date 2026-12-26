/**
 * The property sets of a compound file (MS-OLEPS): the author, company and the
 * rest that DOC, XLS, PPT and Ichitaro files are saved with. Read here rather
 * than by ExifTool, which leaves Japanese text (code page 932) undecoded
 * (ADR-081 decision 1).
 */

import {
  binaryValue,
  cutText,
  type FileMetadataField,
  type FileMetadataReading,
} from '@kukan/shared'
import {
  FILE_METADATA_MAX_CHARS,
  FILE_METADATA_MAX_FIELDS,
  FILE_METADATA_MAX_VALUE_CHARS,
} from '@/config'
import { decoderFor } from './code-page'
import { readCompoundFile } from './compound-file'
import { docSavedBy } from './doc'
import { pptCurrentUser } from './ppt'

/**
 * Streams of a file under a password, whose properties are encrypted: an OOXML
 * package's, and what DOC and XLS, then PPT, move them to (MS-OFFCRYPTO).
 */
const ENCRYPTED_STREAMS = ['encryptedpackage', 'encryption', 'encryptedsummary']

const SUMMARY_NAMES: Record<number, string> = {
  2: 'Title',
  3: 'Subject',
  4: 'Author',
  5: 'Keywords',
  6: 'Comments',
  7: 'Template',
  8: 'LastModifiedBy',
  9: 'RevisionNumber',
  10: 'TotalEditTime',
  11: 'LastPrinted',
  12: 'CreateDate',
  13: 'ModifyDate',
  14: 'Pages',
  15: 'Words',
  16: 'Characters',
  17: 'Thumbnail',
  18: 'Software',
}

const DOCUMENT_SUMMARY_NAMES: Record<number, string> = {
  2: 'Category',
  3: 'PresentationTarget',
  5: 'Lines',
  6: 'Paragraphs',
  7: 'Slides',
  8: 'Notes',
  9: 'HiddenSlides',
  13: 'TitlesOfParts',
  14: 'Manager',
  15: 'Company',
  26: 'ContentType',
  27: 'ContentStatus',
  28: 'Language',
}

/** `TotalEditTime` is a length of time in a FILETIME's units, not a date. */
const EDIT_TIME = 10

const DICTIONARY = 0
const CODE_PAGE = 1

const VT_I2 = 2
const VT_I4 = 3
const VT_R4 = 4
const VT_R8 = 5
const VT_BOOL = 11
const VT_UI2 = 18
const VT_UI4 = 19
const VT_LPSTR = 30
const VT_LPWSTR = 31
const VT_FILETIME = 64
const VT_CLIPBOARD = 71
const VT_VECTOR = 0x1000

const UTF16_CODE_PAGE = 1200

/** One character more than is kept, so that what is cut says so. */
const MAX_TEXT_CHARS = FILE_METADATA_MAX_VALUE_CHARS + 1
/** Bytes of a text decoded: enough for that in any encoding, as many properties may name one long text. */
const MAX_TEXT_BYTES = MAX_TEXT_CHARS * 4
/** One more than is kept, for the same reason. */
const MAX_ENTRIES = FILE_METADATA_MAX_FIELDS + 1

/**
 * Characters still to be decoded of the file: many properties, and many
 * strings of each, may name the same bytes. Once spent, texts come out empty.
 */
interface Budget {
  left: number
}

/** Seconds from FILETIME's epoch (1601) to Unix's. */
const FILETIME_EPOCH_SECONDS = 11_644_473_600

/** What is read of a stream, by its name in lower case. */
const PROPERTY_SETS: Record<string, Record<number, string>> = {
  '\u0005summaryinformation': SUMMARY_NAMES,
  '\u0005documentsummaryinformation': DOCUMENT_SUMMARY_NAMES,
}
const WORD_STREAM = 'worddocument'
const CURRENT_USER_STREAM = 'current user'

/**
 * The properties of the compound file `bytes` is, and of the documents embedded
 * in it, each in a storage of its own; with them who saved it last, which Word
 * and PowerPoint keep apart from the properties. Throws where the file is broken.
 */
export function readDocumentProperties(bytes: Buffer): FileMetadataReading {
  const file = readCompoundFile(bytes)
  const streams = file.paths().map((path) => {
    const at = path.lastIndexOf('/') + 1
    return { path, storage: path.slice(0, at), name: path.slice(at).toLowerCase() }
  })
  if (streams.some(({ path }) => ENCRYPTED_STREAMS.includes(path.toLowerCase()))) {
    return { status: 'failed', reason: 'encrypted' }
  }

  const budget: Budget = { left: FILE_METADATA_MAX_CHARS }
  const fields: FileMetadataField[] = []
  const unread: string[] = []
  // One part broken does not hide what the others hold
  const read = (group: string, readFields: () => FileMetadataField[]) => {
    if (fields.length >= MAX_ENTRIES) return
    try {
      fields.push(...readFields())
    } catch {
      unread.push(group)
    }
  }
  const people = (group: string, name: string, values: () => string[]) =>
    read(group, () =>
      values()
        .filter((value) => value.trim())
        .map((value) => ({ group, name, value: cutText(value, MAX_TEXT_CHARS) }))
    )

  // The file's own before those of what it embeds
  const depth = (storage: string) => storage.split('/').length
  const known = streams.filter(
    ({ name }) => name in PROPERTY_SETS || name === WORD_STREAM || name === CURRENT_USER_STREAM
  )
  for (const { path, storage, name } of known.sort((a, b) => depth(a.storage) - depth(b.storage))) {
    if (name === WORD_STREAM) {
      people(`${storage}WordDocument`, 'LastSavedBy', () => docSavedBy(file, storage))
      continue
    }
    if (name === CURRENT_USER_STREAM) {
      people(`${storage}CurrentUser`, 'LastSavedBy', () => [pptCurrentUser(file, storage)])
      continue
    }
    const group = path.replace('\u0005', '')
    const names = PROPERTY_SETS[name]
    read(group, () => readSet(propertySet(file.stream(path), 0), budget, group, names))
    // The properties a person added, named by the set's own dictionary
    if (names === DOCUMENT_SUMMARY_NAMES) {
      const added = `${storage}UserDefined`
      read(added, () => readSet(propertySet(file.stream(path), 1), budget, added))
    }
  }
  if (unread.length > 0 && fields.length === 0) return { status: 'failed', reason: 'unreadable' }
  return {
    status: 'read',
    fields,
    truncated: budget.left <= 0,
    ...(unread.length > 0 && { warning: `Could not read ${unread.join(', ')}` }),
  }
}

/** The stream's `i`th property set, where it has that many. */
function propertySet(data: Buffer | undefined, i: number): Buffer | undefined {
  if (!data?.length || i >= data.readUInt32LE(24)) return undefined
  return data.subarray(data.readUInt32LE(28 + i * 20 + 16))
}

/** One set's properties, under `names` or, without them, its own dictionary's. */
function readSet(
  set: Buffer | undefined,
  budget: Budget,
  group: string,
  names?: Record<number, string>
): FileMetadataField[] {
  if (!set) return []
  const count = set.readUInt32LE(4)
  // Each property takes 8 bytes of the table
  if (8 + count * 8 > set.length) throw new Error('Property set counts more than it holds')
  const offsets = new Map<number, number>()
  for (let i = 0; i < count; i++) {
    offsets.set(set.readUInt32LE(8 + i * 8), set.readUInt32LE(12 + i * 8))
  }

  const codePageAt = offsets.get(CODE_PAGE)
  // Signed on disk: 65001 is written as -535
  const codePage = codePageAt === undefined ? 1252 : set.readUInt16LE(codePageAt + 4)
  const dictionaryAt = offsets.get(DICTIONARY)
  const known =
    names ?? (dictionaryAt === undefined ? {} : readDictionary(set, dictionaryAt, codePage, budget))

  const fields: FileMetadataField[] = []
  for (const [id, offset] of offsets) {
    if (fields.length >= MAX_ENTRIES) break
    const name = known[id]
    if (!name) continue
    const value =
      names === SUMMARY_NAMES && id === EDIT_TIME
        ? editTime(set, offset)
        : readValue(set, offset, codePage, budget)
    // Blank is how a property nobody filled in is saved
    if (value === undefined || (typeof value === 'string' && !value.trim())) continue
    fields.push({ group, name, value })
  }
  return fields
}

/** The names a person gave the properties they added, by id. */
function readDictionary(
  set: Buffer,
  at: number,
  codePage: number,
  budget: Budget
): Record<number, string> {
  const names: Record<number, string> = {}
  let offset = at + 4
  for (let left = set.readUInt32LE(at); left > 0; left--) {
    const id = set.readUInt32LE(offset)
    const name = readString(set, offset + 4, codePage === UTF16_CODE_PAGE, codePage, budget)
    names[id] = name.text
    offset = name.end
  }
  return names
}

function readValue(
  set: Buffer,
  offset: number,
  codePage: number,
  budget: Budget
): string | string[] | undefined {
  const type = set.readUInt16LE(offset)
  const at = offset + 4
  switch (type) {
    case VT_I2:
      return String(set.readInt16LE(at))
    case VT_UI2:
      return String(set.readUInt16LE(at))
    case VT_I4:
      return String(set.readInt32LE(at))
    case VT_UI4:
      return String(set.readUInt32LE(at))
    case VT_R4:
      return String(set.readFloatLE(at))
    case VT_R8:
      return String(set.readDoubleLE(at))
    case VT_BOOL:
      return set.readUInt16LE(at) === 0 ? 'false' : 'true'
    case VT_LPSTR:
      return readString(set, at, false, codePage, budget).text
    case VT_LPWSTR:
      return readString(set, at, true, codePage, budget).text
    case VT_FILETIME:
      return dateOf(set.readBigUInt64LE(at))
    case VT_CLIPBOARD:
      return binaryValue(set.readUInt32LE(at))
    case VT_VECTOR | VT_LPSTR:
    case VT_VECTOR | VT_LPWSTR:
      return readStrings(set, at, type === (VT_VECTOR | VT_LPWSTR), codePage, budget)
    default:
      return undefined
  }
}

function readStrings(
  set: Buffer,
  at: number,
  wide: boolean,
  codePage: number,
  budget: Budget
): string[] {
  const values: string[] = []
  let offset = at + 4
  for (let left = Math.min(MAX_ENTRIES, set.readUInt32LE(at)); left > 0; left--) {
    const value = readString(set, offset, wide, codePage, budget)
    values.push(value.text)
    offset = value.end
  }
  return values
}

/**
 * A string after its length, up to its terminator, and where it ends. One in
 * UTF-16 (`wide`) counts characters, and is padded to 4 bytes.
 */
function readString(
  set: Buffer,
  at: number,
  wide: boolean,
  codePage: number,
  budget: Budget
): { text: string; end: number } {
  const length = set.readUInt32LE(at)
  const size = wide ? length * 2 : length
  const start = at + 4
  if (start + size > set.length) throw new Error('Property set value is past its end')
  const end = start + (wide ? Math.ceil(size / 4) * 4 : size)
  if (budget.left <= 0) return { text: '', end }

  const bytes = set.subarray(start, start + Math.min(size, MAX_TEXT_BYTES))
  const text = decoderFor(wide ? UTF16_CODE_PAGE : codePage).decode(bytes)
  budget.left -= text.length
  const terminator = text.indexOf('\0')
  return { text: terminator === -1 ? text : text.slice(0, terminator), end }
}

/** ISO 8601, or undefined for 0, which is how a date never set is saved. */
function dateOf(filetime: bigint): string | undefined {
  if (filetime === 0n) return undefined
  const date = new Date(Number(filetime / 10_000n) - FILETIME_EPOCH_SECONDS * 1000)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function editTime(set: Buffer, offset: number): string | undefined {
  if (set.readUInt16LE(offset) !== VT_FILETIME) return undefined
  const minutes = Number(set.readBigUInt64LE(offset + 4) / 600_000_000n)
  return minutes === 0 ? undefined : `${minutes} minutes`
}
