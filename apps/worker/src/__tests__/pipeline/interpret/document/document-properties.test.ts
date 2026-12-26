import { describe, expect, it } from 'vitest'
import { FILE_METADATA_MAX_CHARS, FILE_METADATA_MAX_VALUE_CHARS } from '@/config'
import { readDocumentProperties } from '../../../../pipeline/interpret/document/legacy/document-properties'
import { compoundFile, u16, u32 } from '../../../test-helpers/legacy-office'
import {
  clipboard,
  codePage,
  dictionary,
  fileTime,
  propertySetStream,
  text,
} from '../../../test-helpers/property-set'

const SUMMARY = '\u0005SummaryInformation'
const DOCUMENT_SUMMARY = '\u0005DocumentSummaryInformation'
/** 髙① in code page 932: characters Shift_JIS proper does not have */
const EXTENDED = Buffer.from('fbfc8740', 'hex')

describe('readDocumentProperties', () => {
  it('reads Japanese names in code page 932, its extended characters among them', () => {
    const reading = readDocumentProperties(
      compoundFile({
        [SUMMARY]: propertySetStream({
          1: codePage(932),
          4: text(EXTENDED),
          // 2026-01-01T00:00:00Z
          12: fileTime(134_116_992_000_000_000n),
          17: clipboard(20),
        }),
        [DOCUMENT_SUMMARY]: propertySetStream({ 1: codePage(932), 15: text(EXTENDED) }),
      })
    )
    expect(reading).toEqual({
      status: 'read',
      truncated: false,
      fields: [
        { group: 'SummaryInformation', name: 'Author', value: '髙①' },
        { group: 'SummaryInformation', name: 'CreateDate', value: '2026-01-01T00:00:00.000Z' },
        { group: 'SummaryInformation', name: 'Thumbnail', value: '(binary, 20 bytes)' },
        { group: 'DocumentSummaryInformation', name: 'Company', value: '髙①' },
      ],
    })
  })

  it('reads the properties a person added, by the names they gave them', () => {
    const reading = readDocumentProperties(
      compoundFile({
        [DOCUMENT_SUMMARY]: propertySetStream(
          { 1: codePage(932) },
          { 0: dictionary({ 2: EXTENDED }), 1: codePage(932), 2: text(Buffer.from('secret')) }
        ),
      })
    )
    expect(reading).toMatchObject({
      fields: [{ group: 'UserDefined', name: '髙①', value: 'secret' }],
    })
  })

  it('leaves out what was never filled in', () => {
    const reading = readDocumentProperties(
      compoundFile({
        [SUMMARY]: propertySetStream({
          1: codePage(932),
          4: text(Buffer.from(' ')),
          11: fileTime(0n),
        }),
      })
    )
    expect(reading).toEqual({ status: 'read', truncated: false, fields: [] })
  })

  it('decodes no more of a long text than says it was cut', () => {
    const reading = readDocumentProperties(
      compoundFile({
        [SUMMARY]: propertySetStream({ 1: codePage(932), 6: text(Buffer.alloc(100_000, 'a')) }),
      })
    )
    const value = reading.status === 'read' ? reading.fields[0].value : ''
    expect(value.length).toBeGreaterThan(FILE_METADATA_MAX_VALUE_CHARS)
    expect(value.length).toBeLessThan(100_000)
  })

  it('stops decoding once the properties together come to more than is kept', () => {
    // Each named property a long text of its own, far past the total between them
    const ids = Array.from({ length: 300 }, (_, i) => i + 2)
    const long = text(Buffer.alloc(4_000, 'a'))
    const reading = readDocumentProperties(
      compoundFile({
        [DOCUMENT_SUMMARY]: propertySetStream(
          { 1: codePage(932) },
          {
            0: dictionary(Object.fromEntries(ids.map((id) => [id, Buffer.from(`p${id}`)]))),
            1: codePage(932),
            ...Object.fromEntries(ids.map((id) => [id, long])),
          }
        ),
      })
    )
    expect(reading).toMatchObject({ status: 'read', truncated: true })
    expect(JSON.stringify(reading).length).toBeLessThan(FILE_METADATA_MAX_CHARS * 1.2)
  })

  it('says a workbook under a password is encrypted, not that it holds nothing', () => {
    for (const stream of ['EncryptedPackage', 'encryption', 'EncryptedSummary']) {
      const file = compoundFile({ [stream]: Buffer.alloc(64), [DOCUMENT_SUMMARY]: Buffer.alloc(0) })
      expect(readDocumentProperties(file)).toEqual({ status: 'failed', reason: 'encrypted' })
    }
  })

  it("reads an embedded document's properties, after the file's own", () => {
    const author = (name: string) =>
      propertySetStream({ 1: codePage(932), 4: text(Buffer.from(name)) })
    expect(
      readDocumentProperties(
        compoundFile({ [`ObjectPool/_1/${SUMMARY}`]: author('inner'), [SUMMARY]: author('outer') })
      )
    ).toMatchObject({
      fields: [
        { group: 'SummaryInformation', name: 'Author', value: 'outer' },
        { group: 'ObjectPool/_1/SummaryInformation', name: 'Author', value: 'inner' },
      ],
    })
  })

  /** A Word document's streams whose save history is `strings`, a name and a path for each. */
  function savedDoc(strings: string[], storage = '') {
    const history = Buffer.concat([
      u16(0xffff, strings.length, 0),
      ...strings.flatMap((text) => [u16(text.length), Buffer.from(text, 'utf16le')]),
    ])
    const word = Buffer.alloc(154 + 93 * 8)
    u16(0xa5ec, 0x00c1).copy(word)
    u16(0x0200).copy(word, 0x0a)
    u16(14).copy(word, 32)
    u16(22).copy(word, 62)
    u16(93).copy(word, 152)
    u32(4, history.length).copy(word, 154 + 71 * 8)
    return {
      [`${storage}WordDocument`]: word,
      [`${storage}1Table`]: Buffer.concat([Buffer.alloc(4), history]),
    }
  }

  it('reads who saved a Word document, and to where', () => {
    const saved = ['山田', 'C:\\案\\a.doc', 'B', 'D:\\b.doc']
    expect(
      readDocumentProperties(
        compoundFile({ ...savedDoc(['C', 'E:\\c.doc'], 'ObjectPool/_1/'), ...savedDoc(saved) })
      )
    ).toMatchObject({
      fields: [
        { group: 'WordDocument', name: 'LastSavedBy', value: '山田 (C:\\案\\a.doc)' },
        { group: 'WordDocument', name: 'LastSavedBy', value: 'B (D:\\b.doc)' },
        { group: 'ObjectPool/_1/WordDocument', name: 'LastSavedBy', value: 'C (E:\\c.doc)' },
      ],
    })
    // One from before Word 97 keeps it elsewhere, which is not a failure
    const old = savedDoc(saved)
    u16(0x0065).copy(old.WordDocument, 2)
    expect(readDocumentProperties(compoundFile(old))).toEqual({
      status: 'read',
      truncated: false,
      fields: [],
    })
    const cut = savedDoc(saved)
    cut['1Table'] = cut['1Table'].subarray(0, 20)
    expect(readDocumentProperties(compoundFile(cut)).status).toBe('failed')
  })

  it('reads who saved a presentation', () => {
    const user = (ansi: string, unicode: string) => {
      const atom = Buffer.concat([
        u32(0x14, 0xe391c05f, 0),
        u16(ansi.length, 0, 0, 0),
        Buffer.from(ansi, 'latin1'),
        u32(8),
      ])
      // The record's length leaves out the name in UTF-16, which follows it
      const record = [u16(0, 0x0ff6), u32(atom.length), atom, Buffer.from(unicode, 'utf16le')]
      return compoundFile({ 'Current User': Buffer.concat(record) })
    }
    const by = (value: string) => ({
      fields: [{ group: 'CurrentUser', name: 'LastSavedBy', value }],
    })
    expect(readDocumentProperties(user('????', '山田太郎'))).toMatchObject(by('山田太郎'))
    expect(readDocumentProperties(user('Yamada', ''))).toMatchObject(by('Yamada'))
    expect(readDocumentProperties(user('Yamada', '\0'.repeat(6)))).toMatchObject(by('Yamada'))
  })

  it('reads the code page of an old Mac', () => {
    const file = compoundFile({
      [SUMMARY]: propertySetStream({ 1: codePage(10000), 4: text(Buffer.from('52656e8e', 'hex')) }),
    })
    expect(readDocumentProperties(file)).toMatchObject({ fields: [{ value: 'René' }] })
  })

  it('keeps what one set holds where the other is broken, and says so', () => {
    const broken = Buffer.alloc(40, 0xff)
    const good = propertySetStream({ 1: codePage(932), 15: text(EXTENDED) })
    expect(
      readDocumentProperties(compoundFile({ [SUMMARY]: broken, [DOCUMENT_SUMMARY]: good }))
    ).toMatchObject({ status: 'read', fields: [{ name: 'Company' }], warning: expect.any(String) })
    expect(readDocumentProperties(compoundFile({ [SUMMARY]: broken }))).toEqual({
      status: 'failed',
      reason: 'unreadable',
    })
    // Nor does what a person added hide the company
    const added = propertySetStream({ 1: codePage(932), 15: text(EXTENDED) }, { 0: broken })
    expect(readDocumentProperties(compoundFile({ [DOCUMENT_SUMMARY]: added }))).toMatchObject({
      fields: [{ name: 'Company' }],
      warning: 'Could not read UserDefined',
    })
    // Cut off before the properties it counts
    const cut = good.subarray(0, 56)
    expect(readDocumentProperties(compoundFile({ [SUMMARY]: cut }))).toEqual({
      status: 'failed',
      reason: 'unreadable',
    })
  })
})
