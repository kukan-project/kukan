/**
 * Where each file of a dataset goes in its ZIP (ADR-080): the section's headings
 * as folders, the uploaded file's own name, both made safe to extract.
 */
import { sectionPath } from '@kukan/shared'

/** The descriptor's place, which no file may take. */
export const DATAPACKAGE_FILENAME = 'datapackage.json'

/** Most file systems cap a name at 255 bytes; the rest is room for ` (2)`. */
const SEGMENT_MAX_BYTES = 200

/** The device names Windows refuses as a file, whatever the extension. */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(?=\.|$)/i

/** `name` split before its last extension; a leading dot starts no extension. */
function splitExtension(name: string): [stem: string, extension: string] {
  const dot = name.lastIndexOf('.')
  return dot > 0 && name.length - dot <= 16 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
}

/** Cut to `max` UTF-8 bytes on a character boundary. */
function cutBytes(text: string, max: number): string {
  let bytes = 0
  let out = ''
  for (const char of text) {
    bytes += Buffer.byteLength(char)
    if (bytes > max) break
    out += char
  }
  return out
}

/**
 * One name that Windows, macOS and Linux can all write, and that stays inside
 * the folder it is extracted to. Leading dots go too: Data Package forbids hidden
 * paths, and `..` is among them. Empty when nothing of the name is left.
 */
export function safeSegment(raw: string): string {
  const name = raw
    // A name uploaded from macOS is decomposed, and shows broken on Windows
    .normalize('NFC')
    // Control characters, those that reorder text, and what Windows forbids
    .replace(/[\p{Cc}\p{Cs}\u200e\u200f\u202a-\u202e\u2066-\u2069\\/:*?"<>|]/gu, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .replace(WINDOWS_RESERVED, '_$1')
  const [stem, extension] = splitExtension(name)
  return cutBytes(stem, SEGMENT_MAX_BYTES - Buffer.byteLength(extension)) + extension
}

/**
 * A distinct path for each file, in the files' order. Names are compared as
 * Windows and macOS compare them, without regard to case, and a folder's name is
 * taken as a file's is.
 */
export function zipPaths(
  files: readonly { id: string; filename: string | null; section: string | null }[]
): string[] {
  const folders = files.map((f) => sectionPath(f.section).map(safeSegment).filter(Boolean))
  const taken = new Set([DATAPACKAGE_FILENAME])
  for (const segments of folders) {
    segments.forEach((_, i) =>
      taken.add(
        segments
          .slice(0, i + 1)
          .join('/')
          .toLowerCase()
      )
    )
  }
  return files.map((file, i) => {
    const name = safeSegment(file.filename ?? '') || file.id
    const [stem, extension] = splitExtension(name)
    const at = (n: number) =>
      [...folders[i]!, n === 1 ? name : `${stem} (${n})${extension}`].join('/')
    let n = 1
    while (taken.has(at(n).toLowerCase())) n++
    taken.add(at(n).toLowerCase())
    return at(n)
  })
}
