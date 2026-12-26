/**
 * The metadata embedded in a file (ADR-081): what the people and software that
 * made it left inside, read so an editor can check it before publishing.
 */

import {
  isAudioFormat,
  isDocumentFormat,
  isImageFormat,
  isMarkdownFormat,
  isPdfFormat,
  isVideoFormat,
} from './formats'

/** One property as the file holds it. */
export interface FileMetadataField {
  /** Where in the file it is from, as the reader names it (`XMP-dc`, `GPS`, `SummaryInformation`). */
  group: string
  name: string
  /** A list where the file holds one. */
  value: string | string[]
}

/** What is kept of a value that is not text: that it is there, and its size. */
export function binaryValue(bytes: number): string {
  return `(binary, ${bytes} bytes)`
}

/** Why a file's metadata could not be read. */
export type FileMetadataFailure =
  | 'encrypted'
  | 'timed-out'
  /** What it holds, or reading it, went past a limit. */
  | 'too-large'
  /** Not the file its format says, or broken. */
  | 'unreadable'

/**
 * What reading a file's metadata came to. `fields` may be empty: nothing was
 * found, which is not to say that the file holds nothing.
 */
export type FileMetadataReading =
  | {
      status: 'read'
      fields: FileMetadataField[]
      /** Fields or parts of values were left out, over the limits on what is kept. */
      truncated: boolean
      /** What the reader said it could not read of it. */
      warning?: string
    }
  | { status: 'failed'; reason: FileMetadataFailure }

/**
 * Read though no page shows them: photos as phones and cameras save them,
 * video and audio browsers do not play, and Office files with macros.
 */
const UNSHOWN_IMAGES = new Set(['heic', 'heif', 'avif', 'dng', 'cr2', 'cr3', 'nef', 'arw'])
const UNSHOWN_MEDIA = new Set([
  ...['avi', 'mkv', 'wmv', 'mpg', 'mpeg', '3gp', 'mts', 'm2ts'],
  ...['wma', 'aif', 'aiff'],
])
const UNSHOWN_OFFICE = new Set(['docm', 'xlsm', 'pptm'])

/** What a file of this format is, of those read for embedded metadata; null for one that is not. */
export function fileMetadataSource(
  format: string | null
): 'pdf' | 'office' | 'image' | 'media' | null {
  if (!format) return null
  const f = format.toLowerCase()
  if (isPdfFormat(f)) return 'pdf'
  if (isImageFormat(f) || UNSHOWN_IMAGES.has(f)) return 'image'
  if (isAudioFormat(f) || isVideoFormat(f) || UNSHOWN_MEDIA.has(f)) return 'media'
  if ((isDocumentFormat(f) && !isMarkdownFormat(f)) || UNSHOWN_OFFICE.has(f)) return 'office'
  return null
}

/**
 * Whether files of this format are read for embedded metadata. One that is
 * not has no reading recorded; one that is and has none has not been read yet.
 */
export function carriesFileMetadata(format: string | null): boolean {
  return fileMetadataSource(format) !== null
}
