/**
 * Request boilerplate in question-form queries (「〜が欲しい」「〜を教えて」),
 * listed as base forms. Dropped on the query side only, so these words never
 * become required matches under AND, while indexed text keeps them. Shared by
 * OpenSearch's `ja_request_words` filter and `@kukan/text-analysis` (ADR-061),
 * so the two engines drop the same words while they run side by side.
 */
export const JA_REQUEST_WORDS: readonly string[] = [
  '欲しい',
  'ほしい',
  '教える',
  'くださる',
  'ください',
  '下さい',
  '知る',
  '分かる',
  'わかる',
  '調べる',
  '探す',
  '見る',
  'お願い',
  '願う',
  'もらう',
  'いただく',
  '頂く',
]
