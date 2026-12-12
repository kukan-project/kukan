// The filter chain of OpenSearch's kuromoji_analyzer, rebuilt over Node analyzers.
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)

// Lucene's default ja/stoptags.txt (what kuromoji_part_of_speech drops with no stoptags given).
export const STOPTAGS = new Set([
  '接続詞',
  '助詞',
  '助詞-格助詞',
  '助詞-格助詞-一般',
  '助詞-格助詞-引用',
  '助詞-格助詞-連語',
  '助詞-接続助詞',
  '助詞-係助詞',
  '助詞-副助詞',
  '助詞-間投助詞',
  '助詞-並立助詞',
  '助詞-終助詞',
  '助詞-副助詞／並立助詞／終助詞',
  '助詞-連体化',
  '助詞-副詞化',
  '助詞-特殊',
  '助動詞',
  '記号',
  '記号-一般',
  '記号-読点',
  '記号-句点',
  '記号-空白',
  '記号-括弧開',
  '記号-括弧閉',
  'その他-間投',
  'フィラー',
  '非言語音',
  '接頭詞-名詞接続', // ja_prefix
])

const pos = (parts) => parts.filter((p) => p && p !== '*').join('-')

/** The shared filter chain over (surface, pos parts, base form). */
export function filterTerms(tokens) {
  const out = []
  for (const t of tokens) {
    if (STOPTAGS.has(pos(t.pos))) continue
    if (/^[\s\p{P}\p{S}]*$/u.test(t.surface)) continue // discard_punctuation
    const term = t.base && t.base !== '*' ? t.base : t.surface
    out.push(term.toLowerCase())
  }
  return out
}

export async function loadKuromoji() {
  const kuromoji = require('kuromoji')
  const dicPath = join(dirname(require.resolve('kuromoji/package.json')), 'dict')
  const tokenizer = await new Promise((resolve, reject) =>
    kuromoji.builder({ dicPath }).build((err, t) => (err ? reject(err) : resolve(t)))
  )
  return (text) =>
    tokenizer.tokenize(text).map((t) => ({
      surface: t.surface_form,
      pos: [t.pos, t.pos_detail_1, t.pos_detail_2, t.pos_detail_3],
      base: t.basic_form,
    }))
}

export function loadLindera(mode) {
  const { TokenizerBuilder } = require('lindera-wasm-ipadic-nodejs')
  const b = new TokenizerBuilder()
  b.setDictionary('embedded://ipadic')
  b.setMode(mode)
  const tokenizer = b.build()
  return (text) =>
    tokenizer.tokenize(text).map((t) => {
      const d = t.details
      // Unknown words carry no IPADIC fields; Lucene tags them by character class.
      if (d.length < 7) return { surface: t.surface, pos: ['名詞'], base: null }
      return { surface: t.surface, pos: d.slice(0, 4), base: d[6] }
    })
}
