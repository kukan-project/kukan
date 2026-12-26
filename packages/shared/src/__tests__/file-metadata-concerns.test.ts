import { describe, expect, it } from 'vitest'
import { fileMetadataConcerns } from '../file-metadata-concerns'

/** Fields written as `group:name`, as the reader names them. */
const fields = (values: Record<string, string | string[]>) =>
  Object.entries(values).map(([key, value]) => {
    const at = key.lastIndexOf(':')
    return { group: key.slice(0, at), name: key.slice(at + 1), value }
  })
const concerns = (format: string, values: Record<string, string | string[]>) =>
  Object.fromEntries(fileMetadataConcerns(format, fields(values)).map((c) => [c.kind, c.values]))

describe('fileMetadataConcerns', () => {
  it('says where a photo was taken once, by whom, and with which camera', () => {
    expect(
      concerns('JPEG', {
        'GPS:GPSLatitude': '35.681236',
        'GPS:GPSLongitude': '139.767125',
        'Composite:GPSPosition': '35.681236 N, 139.767125 E',
        'GPS:GPSDestLatitude': '35.7',
        'IFD0:Artist': 'A',
        'XMP-dc:Creator': ['A', 'B'],
        'ExifIFD:SerialNumber': '0123',
        'ExifIFD:LensSerialNumber': '0000000000',
        'IFD0:Model': 'Camera',
        'IFD0:Copyright': '(c)',
      })
    ).toEqual({
      location: ['35.681236 N, 139.767125 E', '35.7'],
      author: ['A', 'B'],
      serialNumber: ['0123'],
    })
  })

  it('keeps the halves of a position that is not there whole', () => {
    expect(concerns('JPEG', { 'GPS:GPSLatitude': '35.6' })).toEqual({ location: ['35.6'] })
    expect(concerns('HEIC', { 'XMP-iptcExt:LocationShownCity': 'C' })).toEqual({ location: ['C'] })
  })

  it('takes the author of a PDF, not the software that made it', () => {
    expect(
      concerns('PDF', { 'PDF:Creator': 'Word', 'PDF:Author': 'A', 'PDF:Title': 'draft.docx' })
    ).toEqual({ author: ['A'], title: ['draft.docx'] })
  })

  it('tells custom properties from what Office writes on its own', () => {
    expect(
      concerns('DOCX', {
        'XML:Company': 'C',
        'XML:Manager': 'M',
        'XML:LastModifiedBy': 'L',
        'XML:Pages': '3',
        'XML:CreateDate': '2026:12:01 00:00:00Z',
        'XML:ContentTypeId': '0x01',
        'XML:ReviewerName': 'R',
        'XMP-dc:Title': 'T',
      })
    ).toEqual({
      lastModifiedBy: ['L'],
      manager: ['M'],
      company: ['C'],
      custom: ['ReviewerName: R'],
    })
  })

  it('reads the older Office files, and the documents inside them', () => {
    expect(
      concerns('PPT', {
        'CurrentUser:LastSavedBy': 'Current User',
        'ObjectPool/_1/SummaryInformation:Author': 'A',
        'ObjectPool/_1/UserDefined:Reviewer': 'R',
        'UserDefined:Slides': '3',
        'UserDefined:Category': 'C',
      })
    ).toEqual({ author: ['A'], custom: ['Reviewer: R', 'Category: C'] })
  })

  it('takes audio comments in any language, but not what iTunes keeps there', () => {
    expect(
      concerns('MP3', {
        'ID3v2_3:Comment-jpn': 'メモ',
        'ID3v2_2:Comment': '(iTunSMPB) 00000000 00000210',
        'ID3v1:Comment': ' 00000A25 00000966 00002A78',
      })
    ).toEqual({ comment: ['メモ'] })
    expect(concerns('MP3', { 'ID3v2_3:Comment': '12345678' })).toEqual({ comment: ['12345678'] })
    expect(concerns('FLAC', { 'Vorbis:Description': 'd' })).toEqual({ comment: ['d'] })
    expect(concerns('WAV', { 'RIFF:Comments': 'c' })).toEqual({ comment: ['c'] })
    // A video that names the place without its coordinates
    expect(concerns('MOV', { 'Keys:LocationName': 'L', 'Keys:LocationNote': 'N' })).toEqual({
      location: ['L', 'N'],
    })
    // Read though no browser plays it
    expect(concerns('AVI', { 'RIFF:Comment': 'c' })).toEqual({ comment: ['c'] })
  })
})
