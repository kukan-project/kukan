/**
 * The custom properties of a DOCX, XLSX or PPTX that ExifTool leaves out: it
 * names a property by the ASCII letters and digits of its name, and drops one
 * that has none (`部署名`). The others are ExifTool's.
 */

import type yauzl from 'yauzl'
import { binaryValue, type FileMetadataField } from '@kukan/shared'
import { FILE_METADATA_MAX_PART_BYTES, XLSX_MAX_ENTRIES } from '@/config'
import { LimitError, openZip, readPart, TextParts, type PartParser } from './xlsx-package'

const CUSTOM_PROPERTIES = /^docProps\/custom\.xml$/i

/** The types of a value written in Base64. */
const BINARY_TYPE = /^(o?blob|[ov]?stream|o?storage|cf)$/

/** A character ExifTool keeps of a property's name. */
const KEPT_BY_EXIFTOOL = /[-_a-zA-Z0-9]/

/** Reads `path`, a ZIP file; none where it holds no custom properties. */
export async function readUnnamedCustomProperties(path: string): Promise<FileMetadataField[]> {
  const zip = await openZip(path)
  try {
    const entry = await findEntry(zip, CUSTOM_PROPERTIES)
    if (!entry) return []
    // yauzl holds an entry to the size it states
    if (entry.uncompressedSize > FILE_METADATA_MAX_PART_BYTES) {
      throw new LimitError(`${entry.fileName} is over ${FILE_METADATA_MAX_PART_BYTES} bytes`)
    }
    const budget = { bytes: FILE_METADATA_MAX_PART_BYTES }
    const fields: FileMetadataField[] = []
    for await (const field of readPart(zip, entry, budget, customPropertyParser)) fields.push(field)
    return fields
  } finally {
    zip.close()
  }
}

/** Stops at the entry, so that it holds none of a package's others. */
function findEntry(zip: yauzl.ZipFile, name: RegExp): Promise<yauzl.Entry | null> {
  return new Promise((resolve, reject) => {
    if (zip.entryCount > XLSX_MAX_ENTRIES) {
      reject(new LimitError(`The package has over ${XLSX_MAX_ENTRIES} entries`))
      return
    }
    zip.on('entry', (entry: yauzl.Entry) => {
      if (name.test(entry.fileName)) resolve(entry)
      else zip.readEntry()
    })
    zip.on('end', () => resolve(null))
    zip.on('error', reject)
    zip.readEntry()
  })
}

function customPropertyParser(emit: (field: FileMetadataField) => void): PartParser {
  const text = new TextParts()
  let name: string | null = null
  let values: string[] = []
  return {
    open(tag) {
      const element = localName(tag.name)
      // Of the value, or of the next in a vector or an array of them
      text.clear()
      if (element !== 'property') return
      values = []
      const said = unescapeOoxml(tag.attributes.name ?? '').trim()
      name = said && !KEPT_BY_EXIFTOOL.test(said) ? said : null
    },
    close(tag) {
      if (name === null) return
      const element = localName(tag.name)
      if (element !== 'property') {
        const written = text.text().trim()
        text.clear()
        if (written)
          values.push(BINARY_TYPE.test(element) ? sizeOf(written) : unescapeOoxml(written))
        return
      }
      // In the group ExifTool puts the others in
      if (values.length > 0) {
        emit({ group: 'XML', name, value: values.length === 1 ? values[0]! : values })
      }
      name = null
    },
    text(part) {
      if (name !== null) text.add(part)
    },
  }
}

function sizeOf(base64: string): string {
  return binaryValue(Buffer.byteLength(base64.replace(/\s/g, ''), 'base64'))
}

function localName(name: string): string {
  return name.slice(name.indexOf(':') + 1)
}

/** `_x000d_` is how these files write a character XML does not allow. */
function unescapeOoxml(text: string): string {
  return text.replace(/_x([0-9a-f]{4})_/gi, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16))
  )
}
