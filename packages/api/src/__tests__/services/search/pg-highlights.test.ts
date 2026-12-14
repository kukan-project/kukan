import { describe, expect, it } from 'vitest'
import type { TermSpan } from '@kukan/text-analysis'
import { markedSnippet } from '../../../services/search/pg-highlights'

/** Spans of each of `terms` wherever it is in `text`, as the analyser would give them */
function spansOf(text: string, terms: string[]): TermSpan[] {
  const out: TermSpan[] = []
  for (const term of terms)
    for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + 1))
      out.push({ term, start: at, end: at + term.length })
  return out.sort((a, b) => a.start - b.start || b.end - a.end)
}

describe('markedSnippet', () => {
  it('marks the wanted terms, escaping the rest, and nothing where none is held', () => {
    const text = '<b>宿泊</b> & 観光'
    expect(markedSnippet(text, spansOf(text, ['宿泊', '観光']), new Set(['宿泊']))).toBe(
      '&lt;b&gt;<mark>宿泊</mark>&lt;/b&gt; &amp; 観光'
    )
    expect(markedSnippet(text, spansOf(text, ['観光']), new Set(['宿泊']))).toBeNull()
  })

  it('marks a compound and its parts once, and parts alone where only they are asked', () => {
    const text = '関西国際空港の旅客'
    const spans = spansOf(text, ['関西国際空港', '関西', '国際', '空港'])
    expect(markedSnippet(text, spans, new Set(['関西国際空港', '関西', '国際', '空港']))).toBe(
      '<mark>関西国際空港</mark>の旅客'
    )
    expect(markedSnippet(text, spans, new Set(['関西', '空港']))).toBe(
      '<mark>関西</mark>国際<mark>空港</mark>の旅客'
    )
  })

  it('starts where most of the different terms are, a little ahead of them', () => {
    const text = `宿泊${'あ'.repeat(400)}\n観光と宿泊${'い'.repeat(400)}`
    const snippet = markedSnippet(text, spansOf(text, ['宿泊', '観光']), new Set(['宿泊', '観光']))!
    // From the start of the line both are on, cut to the snippet's length
    expect(snippet.startsWith('…<mark>観光</mark>と<mark>宿泊</mark>い')).toBe(true)
    expect(snippet.endsWith('い…')).toBe(true)
  })
})
