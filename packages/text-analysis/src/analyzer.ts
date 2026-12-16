import { JA_REQUEST_WORDS } from '@kukan/shared'
import { LUCENE_JA_STOPTAGS, LUCENE_JA_STOPWORDS } from './lucene-ja'

/**
 * Which of today's OpenSearch analyzers a call stands for (ADR-061 §決定 1):
 * `index` is `kuromoji_analyzer`, `metadata-query` is `kuromoji_query_analyzer`
 * (adds `ja_pronoun`, `ja_stop` and `ja_request_words`), `content-query` is
 * `kuromoji_content_query_analyzer` (adds `ja_pronoun` and `ja_request_words`).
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

/** An index term and where its morpheme is in the text, in UTF-16 code units, end exclusive */
export interface TermSpan {
  term: string
  start: number
  end: number
}

export interface Analyze {
  (text: string, role: AnalyzerRole): Analysis
  /**
   * The index terms of `text` where they are in it, decompose's and normal's
   * both, in order: what the search result's highlight marks (ADR-061 §決定 4)
   */
  locate?(text: string): TermSpan[]
}

/**
 * Raised whenever the rules or the dictionary change what a text analyses
 * to. Rows record the version that made their terms; a query is analysed with
 * this one. A rule of the query side alone leaves every row's terms as they
 * were, and so this as it was.
 */
export const ANALYZER_VERSION = 1

/** `ja_prefix`: honorific prefixes (「お」「ご」) are not terms on either side */
const PREFIX_TAG = '接頭詞-名詞接続'
/**
 * `ja_pronoun`, query side only: a question's「どれ」「どこ」「これ」 is a word the
 * text need not hold. By part of speech rather than a list, so every pronoun goes
 */
const PRONOUN_TAG = '名詞-代名詞'
const REQUEST_WORDS: ReadonlySet<string> = new Set(JA_REQUEST_WORDS)
/** `discard_punctuation`: a token of nothing but spaces, punctuation and symbols */
const PUNCTUATION = /^[\s\p{P}\p{S}]*$/u

interface Morpheme {
  surface: string
  /** UTF-8 offsets in the text, as Lindera gives them */
  byteStart: number
  byteEnd: number
  /** IPADIC's part of speech, its levels joined by `-`, as Lucene's stoptags name them */
  pos: string
  /** The base form, or null where the dictionary holds none */
  base: string | null
}

interface Token {
  surface: string
  byte_start: number
  byte_end: number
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
    const at = { byteStart: t.byte_start, byteEnd: t.byte_end }
    const m: Morpheme =
      // An unknown word carries no IPADIC fields; Lucene tags it by character class
      d.length < 7
        ? { surface: t.surface, ...at, pos: '名詞', base: null }
        : {
            surface: t.surface,
            ...at,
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

/** Whether a morpheme is an index term: kuromoji_part_of_speech, ja_prefix, discard_punctuation */
function isTerm(m: Morpheme): boolean {
  return !LUCENE_JA_STOPTAGS.has(m.pos) && m.pos !== PREFIX_TAG && !PUNCTUATION.test(m.surface)
}

/** kuromoji_baseform and lowercase */
function termOf(m: Morpheme): string {
  return (m.base ?? m.surface).toLowerCase()
}

function indexTerms(ms: Morpheme[], query: boolean): string[] {
  return ms.filter((m) => isTerm(m) && !(query && m.pos.startsWith(PRONOUN_TAG))).map(termOf)
}

/** UTF-8 offset → UTF-16 index, for offsets that only grow */
function utf16Index(text: string): (byte: number) => number {
  let byte = 0
  let i = 0
  return (target) => {
    while (byte < target && i < text.length) {
      const c = text.codePointAt(i)!
      byte += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4
      i += c < 0x10000 ? 1 : 2
    }
    return i
  }
}

function spans(ms: Morpheme[], text: string): TermSpan[] {
  const at = utf16Index(text)
  return ms.flatMap((m) => {
    if (!isTerm(m)) return []
    const start = at(m.byteStart)
    return [{ term: termOf(m), start, end: at(m.byteEnd) }]
  })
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

  const analyze: Analyze = (text, role) => {
    const query = role !== 'index'
    const parts = indexTerms(morphemes(decompose, text), query)
    // What normal emits beyond decompose, counted as a multiset
    const extra = new Map<string, number>()
    for (const t of indexTerms(morphemes(normal, text), query))
      extra.set(t, (extra.get(t) ?? 0) + 1)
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
  analyze.locate = (text) =>
    [...spans(morphemes(decompose, text), text), ...spans(morphemes(normal, text), text)].sort(
      (a, b) => a.start - b.start || b.end - a.end
    )
  return analyze
}
