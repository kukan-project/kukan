import { JA_REQUEST_WORDS } from '@kukan/shared'
import { LUCENE_JA_STOPTAGS, LUCENE_JA_STOPWORDS } from './lucene-ja'

/**
 * Which of today's OpenSearch analyzers a call stands for (ADR-061 §決定 1):
 * `index` is `kuromoji_analyzer`, `metadata-query` is `kuromoji_query_analyzer`
 * (adds `ja_stop` and `ja_request_words`), `content-query` is
 * `kuromoji_content_query_analyzer` (adds `ja_request_words` only).
 */
export type AnalyzerRole = 'index' | 'metadata-query' | 'content-query'

export interface Analysis {
  /** The terms, a multiset: decompose's, plus those only normal emits */
  terms: string[]
  /**
   * The length BM25 normalises by: decompose's terms only. Lucene does not
   * count the compounds search mode overlays on their parts (`discountOverlaps`).
   */
  length: number
}

export type Analyze = (text: string, role: AnalyzerRole) => Analysis

/**
 * Raised whenever the rules or the dictionary change what a text analyses
 * to. Rows record the version that made their terms; a query is analysed with
 * this one.
 */
export const ANALYZER_VERSION = 1

/** `ja_prefix`: honorific prefixes (「お」「ご」) are not terms on either side */
const PREFIX_TAG = '接頭詞-名詞接続'
const REQUEST_WORDS: ReadonlySet<string> = new Set(JA_REQUEST_WORDS)
/** `discard_punctuation`: a token of nothing but spaces, punctuation and symbols */
const PUNCTUATION = /^[\s\p{P}\p{S}]*$/u

interface Morpheme {
  surface: string
  /** IPADIC's part of speech, its levels joined by `-`, as Lucene's stoptags name them */
  pos: string
  /** The base form, or null where the dictionary holds none */
  base: string | null
}

interface Token {
  surface: string
  details: string[]
  free(): void
}
interface Tokenizer {
  tokenize(text: string): Token[]
}
interface TokenizerBuilder {
  setDictionary(uri: string): void
  setMode(mode: string): void
  build(): Tokenizer
}

function morphemes(tokenizer: Tokenizer, text: string): Morpheme[] {
  return tokenizer.tokenize(text).map((t) => {
    const d = t.details
    const m: Morpheme =
      // An unknown word carries no IPADIC fields; Lucene tags it by character class
      d.length < 7
        ? { surface: t.surface, pos: '名詞', base: null }
        : {
            surface: t.surface,
            pos: d
              .slice(0, 4)
              .filter((p) => p && p !== '*')
              .join('-'),
            base: d[6] && d[6] !== '*' ? d[6] : null,
          }
    t.free()
    return m
  })
}

/** kuromoji_baseform, kuromoji_part_of_speech, ja_prefix, lowercase */
function indexTerms(ms: Morpheme[]): string[] {
  const out: string[] = []
  for (const m of ms) {
    if (LUCENE_JA_STOPTAGS.has(m.pos) || m.pos === PREFIX_TAG) continue
    if (PUNCTUATION.test(m.surface)) continue
    out.push((m.base ?? m.surface).toLowerCase())
  }
  return out
}

function queryFilter(role: AnalyzerRole): ((term: string) => boolean) | null {
  if (role === 'metadata-query') return (t) => !LUCENE_JA_STOPWORDS.has(t) && !REQUEST_WORDS.has(t)
  if (role === 'content-query') return (t) => !REQUEST_WORDS.has(t)
  return null
}

/**
 * Builds the analyser: one per process, reused. Building the dictionary takes
 * 0.3–1.2 s of one CPU and holds about 140MB.
 *
 * Search mode is rebuilt as decompose ∪ normal: Lindera's decompose splits
 * compounds as search mode does, and normal adds the compounds search mode
 * also keeps whole.
 */
export async function createAnalyzer(): Promise<Analyze> {
  const lindera = (await import('lindera-wasm-ipadic-nodejs')) as unknown as {
    TokenizerBuilder: new () => TokenizerBuilder
  }
  const build = (mode: 'decompose' | 'normal') => {
    const b = new lindera.TokenizerBuilder()
    b.setDictionary('embedded://ipadic')
    b.setMode(mode)
    return b.build()
  }
  const decompose = build('decompose')
  const normal = build('normal')

  return (text, role) => {
    const parts = indexTerms(morphemes(decompose, text))
    // What normal emits beyond decompose, counted as a multiset
    const extra = new Map<string, number>()
    for (const t of indexTerms(morphemes(normal, text))) extra.set(t, (extra.get(t) ?? 0) + 1)
    for (const t of parts) {
      const n = extra.get(t)
      if (n !== undefined) extra.set(t, n - 1)
    }
    const terms = [...parts]
    for (const [t, n] of extra) for (let i = 0; i < n; i++) terms.push(t)

    const keep = queryFilter(role)
    if (!keep) return { terms, length: parts.length }
    return { terms: terms.filter(keep), length: parts.filter(keep).length }
  }
}
