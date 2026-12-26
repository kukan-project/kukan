import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import JSZip from 'jszip'
import { FILE_METADATA_MAX_FIELDS, FILE_METADATA_MAX_VALUE_CHARS } from '@/config'
import {
  parseExifTool,
  readFileMetadata,
  withinLimits,
} from '../../../pipeline/interpret/file-metadata'
import { compoundFile } from '../../test-helpers/legacy-office'
import { codePage, propertySetStream, text } from '../../test-helpers/property-set'

vi.mock('@/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/config')>()),
  EXIFTOOL_TIMEOUT_MS: 1_500,
  EXIFTOOL_MAX_OUTPUT_BYTES: 10_000,
}))

const json = (tags: Record<string, unknown>) => JSON.stringify([{ SourceFile: '/tmp/x', ...tags }])

describe('parseExifTool', () => {
  it('names a field by where it is from, and leaves out what is not of the file', () => {
    expect(
      parseExifTool(
        json({
          'ExifTool:ExifToolVersion': '13.68',
          'System:FileName': 'data.jpg',
          'ZIP:Copy1:ZipFileName': '_rels/.rels',
          'IFD0:Artist': 'A',
          'IFD0:Copy1:Artist': 'B',
          'XMP-dc:Creator': ['C', 'D'],
          'XMP-dc:Title': ' ',
          'IFD1:ThumbnailImage': '(Binary data 5448 bytes, use -b option to extract)',
        })
      )
    ).toEqual({
      status: 'read',
      truncated: false,
      fields: [
        { group: 'IFD0', name: 'Artist', value: 'A' },
        { group: 'IFD0', name: 'Artist', value: 'B' },
        { group: 'XMP-dc', name: 'Creator', value: ['C', 'D'] },
        { group: 'IFD1', name: 'ThumbnailImage', value: '(binary, 5448 bytes)' },
      ],
    })
  })

  it('tells a file it could not read from one with nothing found', () => {
    expect(parseExifTool(json({ 'ExifTool:Error': 'File format error' }))).toEqual({
      status: 'failed',
      reason: 'unreadable',
    })
    expect(parseExifTool('')).toEqual({ status: 'failed', reason: 'unreadable' })
    expect(
      parseExifTool(
        json({ 'ExifTool:Warning': 'Document is password protected (use Password option)' })
      )
    ).toEqual({ status: 'failed', reason: 'encrypted' })
  })

  it('keeps a warning that something was not read, and not a minor one', () => {
    expect(
      parseExifTool(
        json({
          'ExifTool:Warning': '[minor] Decryption is very slow',
          'ExifTool:Copy1:Warning': 'Invalid xref table',
        })
      )
    ).toMatchObject({ status: 'read', warning: 'Invalid xref table' })
    for (const warning of [
      '[Minor] Ignored duplicate Info dictionary',
      '[minor] Unrecognized MakerNotes',
      '[minor] The ExtractEmbedded option may find more tags in the media data',
    ]) {
      expect(parseExifTool(json({ 'ExifTool:Warning': warning }))).toMatchObject({ warning })
    }
  })

  it('does not blame the file for a module that is not installed', () => {
    expect(
      parseExifTool(
        json({ 'ExifTool:Warning': 'Install Archive::Zip to decode compressed ZIP information' })
      )
    ).toBeNull()
  })
})

describe('withinLimits', () => {
  const read = (value: string | string[], count = 1) =>
    withinLimits({
      status: 'read',
      truncated: false,
      fields: Array.from({ length: count }, () => ({ group: 'g', name: 'n', value })),
    })

  it('says when it cut a value or left fields out', () => {
    expect(read('short')).toMatchObject({ truncated: false })
    const long = read('a'.repeat(FILE_METADATA_MAX_VALUE_CHARS + 1))
    expect(long).toMatchObject({ truncated: true })
    const many = read('a', FILE_METADATA_MAX_FIELDS + 1)
    expect(many).toMatchObject({ truncated: true })
    expect(many.status === 'read' && many.fields).toHaveLength(FILE_METADATA_MAX_FIELDS)
  })

  it('drops what jsonb refuses', () => {
    expect(read('a\0b\ud800')).toMatchObject({ fields: [{ value: 'ab\ufffd' }] })
  })
})

describe('readFileMetadata', () => {
  let dir: string
  let file: string
  const env = { ...process.env }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'file-metadata-test-'))
    file = join(dir, 'data.jpg')
    await writeFile(file, 'not a compound file')
  })
  afterEach(async () => {
    process.env = { ...env }
    await rm(dir, { recursive: true, force: true })
  })

  /** An `exiftool` that runs `script`, ahead of any the host has. */
  async function exiftool(script: string) {
    await writeFile(join(dir, 'exiftool'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    process.env.PATH = `${dir}:${env.PATH}`
  }

  it('hands ExifTool the file with no configuration, and none of our secrets', async () => {
    process.env.DATABASE_PASSWORD = 'hunter2'
    await exiftool(
      `printf '[{"T:Args":"%s|%s|%s","T:Secret":"[%s]"}]' "$1" "$2" "$3" "$DATABASE_PASSWORD"`
    )
    expect(await readFileMetadata(file)).toMatchObject({
      status: 'read',
      fields: [
        { name: 'Args', value: '-config||-json' },
        { name: 'Secret', value: '[]' },
      ],
    })
  })

  it('has ExifTool read on past minor errors where it stopped at one author of a PDF', async () => {
    const first =
      '{"PDF:Author":"A","ExifTool:Warning":"[Minor] Ignored duplicate Info dictionary"}'
    const both = '{"PDF:Author":"A","PDF:Copy1:Author":"B"}'
    const authors = async () => {
      const reading = await readFileMetadata(file)
      return reading?.status === 'read' && reading.fields.map((f) => f.value)
    }
    await exiftool(`case "$*" in *" -m "*) echo '[${both}]';; *) echo '[${first}]';; esac`)
    expect(await authors()).toEqual(['A', 'B'])
    // What was read at first stands where reading on takes too long
    await exiftool(`case "$*" in *" -m "*) exec sleep 60;; *) echo '[${first}]';; esac`)
    expect(await authors()).toEqual(['A'])
    // Not otherwise: in a protected PDF it takes far longer
    await exiftool(
      `case "$*" in *" -m "*) echo '[${both}]';; *) echo '[{"PDF:Author":"A"}]';; esac`
    )
    expect(await authors()).toEqual(['A'])
  })

  it('stops one that takes too long, or says too much', async () => {
    await exiftool('exec sleep 60')
    expect(await readFileMetadata(file)).toEqual({ status: 'failed', reason: 'timed-out' })
    await exiftool('exec yes')
    expect(await readFileMetadata(file)).toEqual({ status: 'failed', reason: 'too-large' })
  })

  it('answers with no reading where ExifTool is not installed', async () => {
    process.env.PATH = dir
    expect(await readFileMetadata(file)).toBeNull()
  })

  describe('of an Office file with custom properties', () => {
    async function office(properties: string) {
      const zip = new JSZip()
      zip.file('[Content_Types].xml', '<Types/>')
      zip.file('docProps/custom.xml', `<Properties xmlns:vt="urn:vt">${properties}</Properties>`)
      await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }))
      await exiftool(`echo '[{"XML:Creator":"A"}]'`)
    }

    it('adds those ExifTool leaves out for their names, and only those', async () => {
      await office(
        '<property name="部署名"><vt:lpwstr>情報_x000d_ &amp; 統計</vt:lpwstr></property>' +
          '<property name="担当 Name"><vt:lpwstr>ExifTool reads it</vt:lpwstr></property>' +
          '<property name="空"><vt:lpwstr/></property>' +
          '<property name="添付"><vt:blob>AAEC\nAwQ=</vt:blob></property>' +
          '<property name="支所"><vt:vector size="2"><vt:lpwstr>東京</vt:lpwstr>' +
          '<vt:lpwstr>大阪</vt:lpwstr></vt:vector></property>' +
          '<property name="電話番号"><vt:i4>1234</vt:i4></property>'
      )
      expect(await readFileMetadata(file)).toEqual({
        status: 'read',
        truncated: false,
        fields: [
          { group: 'XML', name: 'Creator', value: 'A' },
          { group: 'XML', name: '部署名', value: '情報\r & 統計' },
          { group: 'XML', name: '添付', value: '(binary, 5 bytes)' },
          { group: 'XML', name: '支所', value: ['東京', '大阪'] },
          { group: 'XML', name: '電話番号', value: '1234' },
        ],
      })
    })

    it('says that a part was left unread where they are broken or too large', async () => {
      const partly = {
        status: 'read',
        fields: [{ name: 'Creator' }],
        warning: 'Custom properties could not be read',
      }
      await office('<property name="部署名">')
      expect(await readFileMetadata(file)).toMatchObject(partly)
      await office(`<property name="部署名">${'a'.repeat(1024 * 1024)}</property>`)
      expect(await readFileMetadata(file)).toMatchObject(partly)
    })
  })

  it('reads a compound file itself, whatever its format says', async () => {
    // Even where ExifTool is not installed
    process.env.PATH = dir
    await writeFile(
      file,
      compoundFile({
        '\u0005SummaryInformation': propertySetStream({
          1: codePage(932),
          4: text(Buffer.from('fbfc', 'hex')),
        }),
      })
    )
    expect(await readFileMetadata(file)).toMatchObject({
      status: 'read',
      fields: [{ name: 'Author', value: '髙' }],
    })
    await writeFile(file, Buffer.concat([compoundFile({}).subarray(0, 8), Buffer.alloc(100)]))
    expect(await readFileMetadata(file)).toEqual({ status: 'failed', reason: 'unreadable' })
  })
})
