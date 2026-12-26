import { describe, it, expect } from 'vitest'
import {
  normalizeFormat,
  detectFormat,
  getMimeType,
  detectContentType,
  versionedFilename,
  isCsvFormat,
  isTextFormat,
  isMarkdownFormat,
  contentTypeOf,
  isOfficeFormat,
  isPdfFormat,
  isDocumentFormat,
  isGeoJsonFormat,
  isZipFormat,
  isImageFormat,
  isAudioFormat,
  isVideoFormat,
  toCharset,
  getStorageKey,
  getPreviewKey,
  declaredFormatMismatch,
  contentFormat,
  isIchitaroFormat,
  isTableSourceFormat,
  isExcelFormat,
  mayHoldTable,
  showsAsTable,
  TABLE_SOURCE_FORMATS,
} from '../formats'

describe('normalizeFormat', () => {
  it('should normalize known lowercase extensions', () => {
    expect(normalizeFormat('csv')).toBe('CSV')
    expect(normalizeFormat('json')).toBe('JSON')
    expect(normalizeFormat('pdf')).toBe('PDF')
  })

  it('should normalize case-insensitive input', () => {
    expect(normalizeFormat('CSV')).toBe('CSV')
    expect(normalizeFormat('Csv')).toBe('CSV')
    expect(normalizeFormat('Json')).toBe('JSON')
  })

  it('should preserve special casing for GeoJSON', () => {
    expect(normalizeFormat('geojson')).toBe('GeoJSON')
    expect(normalizeFormat('GEOJSON')).toBe('GeoJSON')
  })

  it('should map htm to HTML', () => {
    expect(normalizeFormat('htm')).toBe('HTML')
  })

  it('should uppercase unknown formats', () => {
    expect(normalizeFormat('parquet')).toBe('PARQUET')
    expect(normalizeFormat('yaml')).toBe('YAML')
  })
})

describe('detectFormat', () => {
  it('should detect format from filename extension', () => {
    expect(detectFormat('data.csv')).toBe('CSV')
    expect(detectFormat('report.pdf')).toBe('PDF')
    expect(detectFormat('map.geojson')).toBe('GeoJSON')
  })

  it('should handle uppercase extensions', () => {
    expect(detectFormat('DATA.CSV')).toBe('CSV')
    expect(detectFormat('file.JSON')).toBe('JSON')
  })

  it('should use last extension for multiple dots', () => {
    expect(detectFormat('data.backup.csv')).toBe('CSV')
    expect(detectFormat('archive.tar.zip')).toBe('ZIP')
  })

  it('should return undefined for no extension', () => {
    expect(detectFormat('README')).toBeUndefined()
  })

  it('should return undefined for dot-only filename', () => {
    expect(detectFormat('.gitignore')).toBeUndefined()
  })

  it('should return undefined for empty string', () => {
    expect(detectFormat('')).toBeUndefined()
  })

  it('should uppercase unknown extensions', () => {
    expect(detectFormat('file.parquet')).toBe('PARQUET')
  })
})

describe('Ichitaro', () => {
  it('is named and typed, its compressed forms too', () => {
    for (const ext of ['jtd', 'jtt', 'jtdc', 'jttc']) {
      expect(detectFormat(`様式.${ext}`)).toBe(ext.toUpperCase())
      expect(getMimeType(ext)).toBe('application/x-js-taro')
    }
  })

  it('is read as Ichitaro, not its compressed forms', () => {
    expect(isIchitaroFormat('JTD')).toBe(true)
    expect(isIchitaroFormat('jtt')).toBe(true)
    expect(isIchitaroFormat('jtdc')).toBe(false)
    expect(isIchitaroFormat(null)).toBe(false)
  })

  it('is known by the compound file it is', () => {
    const compound = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
    expect(declaredFormatMismatch('JTD', compound)).toBe(false)
    expect(declaredFormatMismatch('JTD', new TextEncoder().encode('<html>'))).toBe(true)
  })
})

describe('getMimeType', () => {
  it('should return MIME type for known formats', () => {
    expect(getMimeType('csv')).toBe('text/csv')
    expect(getMimeType('json')).toBe('application/json')
    expect(getMimeType('pdf')).toBe('application/pdf')
    expect(getMimeType('geojson')).toBe('application/geo+json')
    expect(getMimeType('xlsx')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    )
  })

  it('should be case-insensitive', () => {
    expect(getMimeType('CSV')).toBe('text/csv')
    expect(getMimeType('Pdf')).toBe('application/pdf')
  })

  it('should return undefined for unknown formats', () => {
    expect(getMimeType('parquet')).toBeUndefined()
    expect(getMimeType('yaml')).toBeUndefined()
  })
})

describe('detectContentType', () => {
  it('should detect content type from filename', () => {
    expect(detectContentType('data.csv')).toBe('text/csv')
    expect(detectContentType('doc.pdf')).toBe('application/pdf')
    expect(detectContentType('page.html')).toBe('text/html')
    expect(detectContentType('page.htm')).toBe('text/html')
  })

  it('should default to application/octet-stream for unknown extension', () => {
    expect(detectContentType('file.unknown')).toBe('application/octet-stream')
  })

  it('should default to application/octet-stream for no extension', () => {
    expect(detectContentType('README')).toBe('application/octet-stream')
  })
})

describe('isCsvFormat', () => {
  it('should return true for csv format', () => {
    expect(isCsvFormat('csv')).toBe(true)
    expect(isCsvFormat('CSV')).toBe(true)
  })

  it('should return true for tsv format', () => {
    expect(isCsvFormat('tsv')).toBe(true)
    expect(isCsvFormat('TSV')).toBe(true)
  })

  it('should return true for csv MIME types', () => {
    expect(isCsvFormat(undefined, 'text/csv')).toBe(true)
    expect(isCsvFormat(undefined, 'application/csv')).toBe(true)
    expect(isCsvFormat(undefined, 'text/tab-separated-values')).toBe(true)
  })

  it('should be case-insensitive for MIME types', () => {
    expect(isCsvFormat(undefined, 'Text/CSV')).toBe(true)
  })

  it('should return false for non-csv formats', () => {
    expect(isCsvFormat('json')).toBe(false)
    expect(isCsvFormat('pdf')).toBe(false)
    expect(isCsvFormat(undefined, 'application/json')).toBe(false)
  })

  it('should return false for null/undefined', () => {
    expect(isCsvFormat()).toBe(false)
    expect(isCsvFormat(null, null)).toBe(false)
    expect(isCsvFormat(undefined, undefined)).toBe(false)
  })
})

describe('isTableSourceFormat', () => {
  it('holds every format in TABLE_SOURCE_FORMATS, case-insensitively', () => {
    for (const f of TABLE_SOURCE_FORMATS) {
      expect(isTableSourceFormat(f)).toBe(true)
      expect(isTableSourceFormat(f.toUpperCase())).toBe(true)
    }
  })

  it('takes a CSV/TSV MIME type when the format says nothing', () => {
    expect(isTableSourceFormat(null, 'text/csv')).toBe(true)
    expect(isTableSourceFormat(undefined, 'text/tab-separated-values')).toBe(true)
    expect(isTableSourceFormat(null, 'application/json')).toBe(false)
  })

  it('leaves Excel out until the layer-2 sweep is ready for it', () => {
    expect(isTableSourceFormat('xlsx')).toBe(false)
    expect(isTableSourceFormat('XLS')).toBe(false)
    expect(isTableSourceFormat('pdf')).toBe(false)
    expect(isTableSourceFormat()).toBe(false)
  })
})

describe('isExcelFormat / mayHoldTable', () => {
  it('names XLSX and XLS only', () => {
    expect(isExcelFormat('xlsx')).toBe(true)
    expect(isExcelFormat('XLS')).toBe(true)
    expect(isExcelFormat('ods')).toBe(false)
    expect(isExcelFormat('csv')).toBe(false)
    expect(isExcelFormat(null)).toBe(false)
  })

  it('is a table source or Excel', () => {
    expect(mayHoldTable('csv')).toBe(true)
    expect(mayHoldTable('GeoJSON')).toBe(true)
    expect(mayHoldTable(null, 'text/csv')).toBe(true)
    expect(mayHoldTable('xlsx')).toBe(true)
    expect(mayHoldTable('xls')).toBe(true)
    expect(mayHoldTable('docx')).toBe(false)
    expect(mayHoldTable(null)).toBe(false)
  })
})

describe('showsAsTable', () => {
  const columns = { columns: [{ name: 'a' }] }
  const none = { columns: [] }

  it('holds a table source whatever its schema says', () => {
    expect(showsAsTable('csv')).toBe(true)
    expect(showsAsTable('json', null, none)).toBe(true)
    expect(showsAsTable(null, 'text/csv')).toBe(true)
  })

  it('holds a workbook only where its schema has columns (ADR-057 decision 9)', () => {
    expect(showsAsTable('xlsx', null, columns)).toBe(true)
    expect(showsAsTable('XLS', null, none)).toBe(false)
    expect(showsAsTable('xlsx')).toBe(false)
  })

  it('holds no other format, schema or not', () => {
    expect(showsAsTable('pdf', null, columns)).toBe(false)
    expect(showsAsTable(null, null, columns)).toBe(false)
  })
})

describe('contentTypeOf', () => {
  it('indexes each format from what its interpretation made of it', () => {
    expect(contentTypeOf('csv')).toBe('tabular')
    expect(contentTypeOf('zip')).toBe('manifest')
    expect(contentTypeOf('txt')).toBe('text')
    expect(contentTypeOf('pdf')).toBe('document')
    expect(contentTypeOf('rdf')).toBeNull()
  })

  it('indexes Markdown as a document, from its text artifact, though it is text too', () => {
    expect(contentTypeOf('md')).toBe('document')
  })
})

describe('isMarkdownFormat', () => {
  it('should return true for md and markdown, case-insensitively', () => {
    expect(isMarkdownFormat('md')).toBe(true)
    expect(isMarkdownFormat('MD')).toBe(true)
    expect(isMarkdownFormat('markdown')).toBe(true)
  })

  it('should return false for other text formats and null', () => {
    expect(isMarkdownFormat('txt')).toBe(false)
    expect(isMarkdownFormat('html')).toBe(false)
    expect(isMarkdownFormat(null)).toBe(false)
  })
})

describe('isTextFormat', () => {
  it('should return true for CSV/TSV (via isCsvFormat)', () => {
    expect(isTextFormat('csv')).toBe(true)
    expect(isTextFormat('tsv')).toBe(true)
  })

  it('should return true for text-based formats', () => {
    expect(isTextFormat('txt')).toBe(true)
    expect(isTextFormat('json')).toBe(true)
    expect(isTextFormat('geojson')).toBe(true)
    expect(isTextFormat('xml')).toBe(true)
    expect(isTextFormat('html')).toBe(true)
    expect(isTextFormat('htm')).toBe(true)
    expect(isTextFormat('md')).toBe(true)
  })

  it('should be case-insensitive', () => {
    expect(isTextFormat('JSON')).toBe(true)
    expect(isTextFormat('TXT')).toBe(true)
  })

  it('should return false for binary formats', () => {
    expect(isTextFormat('pdf')).toBe(false)
    expect(isTextFormat('xlsx')).toBe(false)
    expect(isTextFormat('zip')).toBe(false)
    expect(isTextFormat('doc')).toBe(false)
  })

  it('should return false for null', () => {
    expect(isTextFormat(null)).toBe(false)
  })
})

describe('toCharset', () => {
  it('should map encoding-japanese names to WHATWG charset labels', () => {
    expect(toCharset('UTF8')).toBe('utf-8')
    expect(toCharset('ASCII')).toBe('utf-8')
    expect(toCharset('SJIS')).toBe('shift_jis')
    expect(toCharset('EUCJP')).toBe('euc-jp')
    expect(toCharset('JIS')).toBe('iso-2022-jp')
    expect(toCharset('UNICODE')).toBe('utf-8')
  })

  it('should pass through valid IANA names from chardet', () => {
    expect(toCharset('Shift_JIS')).toBe('shift_jis')
    expect(toCharset('EUC-JP')).toBe('euc-jp')
    expect(toCharset('ISO-8859-1')).toBe('iso-8859-1')
    expect(toCharset('windows-1252')).toBe('windows-1252')
    expect(toCharset('Big5')).toBe('big5')
    expect(toCharset('EUC-KR')).toBe('euc-kr')
  })

  it('should default to utf-8 for unknown or invalid encodings', () => {
    expect(toCharset('UNKNOWN')).toBe('utf-8')
    expect(toCharset('')).toBe('utf-8')
    expect(toCharset('foo')).toBe('utf-8')
    expect(toCharset('not-a-real-encoding')).toBe('utf-8')
  })
})

describe('getStorageKey', () => {
  it("carries a run token, so a run never overwrites another run's object", () => {
    expect(getStorageKey('pkg-123', 'res-456', 'tok')).toBe('resources/pkg-123/res-456.tok')
  })
})

describe('getPreviewKey', () => {
  it("carries a run token, so a run never overwrites another run's object", () => {
    expect(getPreviewKey('pkg-123', 'res-456', 'parquet', 'tok')).toBe(
      'previews/pkg-123/res-456.tok.parquet'
    )
  })

  it('should compute preview key with specified extension', () => {
    expect(getPreviewKey('pkg-123', 'res-456', 'json', 'tok')).toBe(
      'previews/pkg-123/res-456.tok.json'
    )
  })
})

describe('isOfficeFormat', () => {
  it('should return true for Office formats', () => {
    expect(isOfficeFormat('xlsx')).toBe(true)
    expect(isOfficeFormat('xls')).toBe(true)
    expect(isOfficeFormat('doc')).toBe(true)
    expect(isOfficeFormat('docx')).toBe(true)
    expect(isOfficeFormat('ppt')).toBe(true)
    expect(isOfficeFormat('pptx')).toBe(true)
    expect(isOfficeFormat('DOCX')).toBe(true)
    expect(isOfficeFormat('PPTX')).toBe(true)
  })

  it('should return false for non-Office formats', () => {
    expect(isOfficeFormat('pdf')).toBe(false)
    expect(isOfficeFormat('csv')).toBe(false)
    expect(isOfficeFormat('txt')).toBe(false)
  })

  it('should return false for null', () => {
    expect(isOfficeFormat(null)).toBe(false)
  })
})

describe('isPdfFormat', () => {
  it('should return true for PDF format', () => {
    expect(isPdfFormat('pdf')).toBe(true)
    expect(isPdfFormat('PDF')).toBe(true)
    expect(isPdfFormat('Pdf')).toBe(true)
  })

  it('should return false for non-PDF formats', () => {
    expect(isPdfFormat('docx')).toBe(false)
    expect(isPdfFormat('csv')).toBe(false)
  })

  it('should return false for null', () => {
    expect(isPdfFormat(null)).toBe(false)
  })
})

describe('isDocumentFormat', () => {
  it('should return true for all officeparser-supported formats', () => {
    expect(isDocumentFormat('pdf')).toBe(true)
    expect(isDocumentFormat('docx')).toBe(true)
    expect(isDocumentFormat('xlsx')).toBe(true)
    expect(isDocumentFormat('pptx')).toBe(true)
    expect(isDocumentFormat('odt')).toBe(true)
    expect(isDocumentFormat('odp')).toBe(true)
    expect(isDocumentFormat('ods')).toBe(true)
    expect(isDocumentFormat('rtf')).toBe(true)
  })

  it('should return true for Markdown, which is read as a document for its headings', () => {
    expect(isDocumentFormat('md')).toBe(true)
    expect(isDocumentFormat('markdown')).toBe(true)
  })

  it('should be case-insensitive', () => {
    expect(isDocumentFormat('DOCX')).toBe(true)
    expect(isDocumentFormat('PDF')).toBe(true)
  })

  it('should return true for legacy Office formats', () => {
    expect(isDocumentFormat('doc')).toBe(true)
    expect(isDocumentFormat('xls')).toBe(true)
    expect(isDocumentFormat('ppt')).toBe(true)
  })

  it('reads Ichitaro, but not its compressed forms', () => {
    expect(isDocumentFormat('JTD')).toBe(true)
    expect(isDocumentFormat('jtt')).toBe(true)
    expect(isDocumentFormat('jtdc')).toBe(false)
    expect(isDocumentFormat('jttc')).toBe(false)
  })

  it('should return false for non-document formats', () => {
    expect(isDocumentFormat('csv')).toBe(false)
    expect(isDocumentFormat('txt')).toBe(false)
    expect(isDocumentFormat('zip')).toBe(false)
  })

  it('should return false for null', () => {
    expect(isDocumentFormat(null)).toBe(false)
  })
})

describe('isGeoJsonFormat', () => {
  it('should return true for GeoJSON format', () => {
    expect(isGeoJsonFormat('geojson')).toBe(true)
    expect(isGeoJsonFormat('GeoJSON')).toBe(true)
    expect(isGeoJsonFormat('GEOJSON')).toBe(true)
  })

  it('should return false for non-GeoJSON formats', () => {
    expect(isGeoJsonFormat('json')).toBe(false)
    expect(isGeoJsonFormat('csv')).toBe(false)
  })

  it('should return false for null', () => {
    expect(isGeoJsonFormat(null)).toBe(false)
  })
})

describe('isZipFormat', () => {
  it('should return true for zip format', () => {
    expect(isZipFormat('zip')).toBe(true)
    expect(isZipFormat('ZIP')).toBe(true)
    expect(isZipFormat('Zip')).toBe(true)
  })

  it('should return false for non-zip formats', () => {
    expect(isZipFormat('pdf')).toBe(false)
    expect(isZipFormat('csv')).toBe(false)
    expect(isZipFormat('tar')).toBe(false)
  })

  it('should return false for null', () => {
    expect(isZipFormat(null)).toBe(false)
  })
})

describe('isImageFormat', () => {
  it('should return true for all supported image formats', () => {
    expect(isImageFormat('png')).toBe(true)
    expect(isImageFormat('jpg')).toBe(true)
    expect(isImageFormat('jpeg')).toBe(true)
    expect(isImageFormat('gif')).toBe(true)
    expect(isImageFormat('webp')).toBe(true)
    expect(isImageFormat('svg')).toBe(true)
    expect(isImageFormat('bmp')).toBe(true)
    expect(isImageFormat('tif')).toBe(true)
    expect(isImageFormat('tiff')).toBe(true)
  })

  it('should be case-insensitive', () => {
    expect(isImageFormat('PNG')).toBe(true)
    expect(isImageFormat('JPEG')).toBe(true)
    expect(isImageFormat('Svg')).toBe(true)
    expect(isImageFormat('TIFF')).toBe(true)
  })

  it('should return false for non-image formats', () => {
    expect(isImageFormat('pdf')).toBe(false)
    expect(isImageFormat('csv')).toBe(false)
    expect(isImageFormat('html')).toBe(false)
    expect(isImageFormat('zip')).toBe(false)
  })

  it('should return false for null', () => {
    expect(isImageFormat(null)).toBe(false)
  })
})

describe('isAudioFormat', () => {
  it('should return true for the formats every browser plays', () => {
    for (const f of ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'oga', 'opus']) {
      expect(isAudioFormat(f)).toBe(true)
    }
  })

  it('should be case-insensitive', () => {
    expect(isAudioFormat('MP3')).toBe(true)
    expect(isAudioFormat('Flac')).toBe(true)
  })

  it('should leave out what some browsers cannot play', () => {
    expect(isAudioFormat('aiff')).toBe(false)
    expect(isAudioFormat('wma')).toBe(false)
    expect(isAudioFormat('mid')).toBe(false)
    expect(isAudioFormat(null)).toBe(false)
  })

  it('should have a format name and an audio MIME type for each', () => {
    expect(detectFormat('track.mp3')).toBe('MP3')
    expect(detectFormat('voice.oga')).toBe('OGG')
    expect(getMimeType('MP3')).toBe('audio/mpeg')
    expect(getMimeType('M4A')).toBe('audio/mp4')
    expect(getMimeType('OPUS')).toBe('audio/ogg')
  })
})

describe('isVideoFormat', () => {
  it('should return true for the formats browsers play, in any case', () => {
    for (const f of ['mp4', 'm4v', 'mov', 'webm', 'MP4', 'WebM']) {
      expect(isVideoFormat(f)).toBe(true)
    }
  })

  it('should leave out what browsers cannot play', () => {
    for (const f of ['avi', 'wmv', 'mpg', 'flv', 'ogv', 'm4a', null]) {
      expect(isVideoFormat(f)).toBe(false)
    }
  })

  it('should have a format name and a video MIME type for each', () => {
    expect(detectFormat('clip.mp4')).toBe('MP4')
    expect(detectFormat('clip.webm')).toBe('WebM')
    expect(getMimeType('MP4')).toBe('video/mp4')
    expect(getMimeType('M4V')).toBe('video/mp4')
    expect(getMimeType('MOV')).toBe('video/quicktime')
    expect(getMimeType('WebM')).toBe('video/webm')
  })
})

describe('versionedFilename', () => {
  it('inserts the version before the extension so the file type survives', () => {
    expect(versionedFilename('data.csv', 2)).toBe('data.v2.csv')
    expect(versionedFilename('report.xlsx', 10)).toBe('report.v10.xlsx')
  })

  it('appends when there is no extension', () => {
    expect(versionedFilename('data', 1)).toBe('data.v1')
  })

  it('appends for leading-dot names rather than renaming them', () => {
    expect(versionedFilename('.gitignore', 1)).toBe('.gitignore.v1')
  })

  it('uses the last extension for multi-dot names', () => {
    expect(versionedFilename('archive.tar.gz', 3)).toBe('archive.tar.v3.gz')
    expect(versionedFilename('2026.census.csv', 2)).toBe('2026.census.v2.csv')
  })
})

describe('declaredFormatMismatch', () => {
  const bytes = (s: string) => new TextEncoder().encode(s)

  it('catches a dead link the publisher answered with a page', () => {
    // The shape ADR-047 describes: 44KB registered as PDF, holding a front page
    expect(declaredFormatMismatch('PDF', bytes('<!doctype html>\n<html lang="ja">'))).toBe(true)
    expect(declaredFormatMismatch('XLSX', bytes('<!doctype html>'))).toBe(true)
  })

  it("passes bytes that carry their format's signature", () => {
    expect(declaredFormatMismatch('PDF', bytes('%PDF-1.4'))).toBe(false)
    expect(
      declaredFormatMismatch('XLSX', new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]))
    ).toBe(false)
    expect(declaredFormatMismatch('GIF', bytes('GIF89a__'))).toBe(false)
    expect(declaredFormatMismatch('GIF', bytes('GIF87a__'))).toBe(false)
    expect(
      declaredFormatMismatch('PNG', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0, 0]))
    ).toBe(false)
  })

  it('knows the legacy Office formats by the compound file they are, or the package that followed', () => {
    const compound = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4])
    for (const format of ['XLS', 'DOC', 'PPT']) {
      expect(declaredFormatMismatch(format, compound)).toBe(false)
      expect(declaredFormatMismatch(format, zip)).toBe(false)
      expect(declaredFormatMismatch(format, bytes('<html><table>'))).toBe(true)
    }
  })

  it('knows WebP by its FourCC, not only the RIFF container it shares with WAV and AVI', () => {
    const riff = (fourcc: string) =>
      new Uint8Array([...bytes('RIFF'), 0x24, 0x08, 0x00, 0x00, ...bytes(fourcc)])
    expect(declaredFormatMismatch('WEBP', riff('WEBP'))).toBe(false)
    expect(declaredFormatMismatch('webp', riff('WAVE'))).toBe(true)
    expect(declaredFormatMismatch('WEBP', riff('AVI '))).toBe(true)
  })

  it('answers false where it cannot know, so acting on true stays safe', () => {
    // A format whose first bytes no specification fixes, and nothing to read
    expect(declaredFormatMismatch('CSV', bytes('<!doctype html>'))).toBe(false)
    expect(declaredFormatMismatch(null, bytes('<!doctype html>'))).toBe(false)
    expect(declaredFormatMismatch('PDF', new Uint8Array())).toBe(false)
  })

  it('reads the format as the catalogue spells it', () => {
    expect(declaredFormatMismatch('pdf', bytes('<!doctype html>'))).toBe(true)
    expect(declaredFormatMismatch('  PDF  '.trim(), bytes('%PDF-'))).toBe(false)
  })
})

describe('contentFormat', () => {
  const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4])
  const compound = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])

  it('reads a legacy Office format whose bytes are a ZIP package as the format that followed', () => {
    expect(contentFormat('XLS', zip)).toBe('xlsx')
    expect(contentFormat('doc', zip)).toBe('docx')
    expect(contentFormat('PPT', zip)).toBe('pptx')
  })

  it('gives back any other format, lower-cased, whatever its bytes', () => {
    expect(contentFormat('XLS', compound)).toBe('xls')
    expect(contentFormat('PDF', zip)).toBe('pdf')
    expect(contentFormat('xlsx', compound)).toBe('xlsx')
  })
})
