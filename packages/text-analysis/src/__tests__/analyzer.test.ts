import { beforeAll, describe, expect, it } from 'vitest'
import { createAnalyzer, type Analyze } from '../analyzer'
import { AGREE, DIFFER } from './analyzer-cases'

let analyze: Analyze
beforeAll(async () => {
  analyze = await createAnalyzer()
})

const sorted = (xs: string[]) => [...xs].sort()

describe('createAnalyzer', () => {
  it.each(AGREE)('%s: %s matches kuromoji', (role, text, terms) => {
    expect(sorted(analyze(text, role).terms)).toEqual(terms)
  })

  it.each(DIFFER)('%s: %s keeps its known divergence', (role, text, _kuromoji, terms) => {
    expect(sorted(analyze(text, role).terms)).toEqual(terms)
  })

  it('counts only decompose terms toward length', () => {
    // 関西 国際 空港 旅客 数, with the whole compound overlaid by normal
    expect(analyze('関西国際空港の旅客数', 'index')).toMatchObject({ length: 5 })
    expect(analyze('関西国際空港の旅客数', 'index').terms).toHaveLength(6)
  })

  it('drops request words on both query sides and stop words on the metadata side only', () => {
    expect(analyze('人口を調べる', 'index').terms).toContain('調べる')
    expect(analyze('人口を調べる', 'metadata-query').terms).not.toContain('調べる')
    expect(analyze('人口を調べる', 'content-query').terms).not.toContain('調べる')
    expect(analyze('ため', 'metadata-query').terms).toEqual([])
    expect(analyze('ため', 'content-query').terms).toEqual(['ため'])
  })

  it('drops honorific prefixes on the index side', () => {
    expect(analyze('ご案内', 'index').terms).toEqual(['案内'])
  })

  it('returns nothing for punctuation and empty text', () => {
    expect(analyze('', 'index')).toEqual({ terms: [], length: 0 })
    expect(analyze('、。・（）', 'index')).toEqual({ terms: [], length: 0 })
  })

  it('locates each term in the text, the compound and its parts, past text outside the BMP', () => {
    const text = '𠮷野の関西国際空港で証明書を発行した'
    const at = analyze.locate!(text).map((s) => [s.term, text.slice(s.start, s.end)])
    expect(at).toEqual(
      expect.arrayContaining([
        ['関西', '関西'],
        ['関西国際空港', '関西国際空港'],
        ['証明', '証明'],
        ['書', '書'],
        ['発行', '発行'],
      ])
    )
    // Base forms where the text is inflected; particles are not terms
    expect(at).toContainEqual(['する', 'し'])
    expect(at.map(([term]) => term)).not.toContain('の')
  })
})
