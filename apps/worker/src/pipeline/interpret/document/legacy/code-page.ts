/** Text in the code pages the legacy Office formats name. */

/** Encoding names; a code page not listed is `windows-<n>`. */
const CODE_PAGES: Record<number, string> = {
  932: 'shift_jis',
  936: 'gbk',
  949: 'euc-kr',
  950: 'big5',
  1200: 'utf-16le',
  10000: 'macintosh',
  10001: 'shift_jis',
  32768: 'macintosh',
  65001: 'utf-8',
}

/** A decoder for a code page; Windows Western for one it does not know. */
export function decoderFor(codePage: number): TextDecoder {
  try {
    return new TextDecoder(CODE_PAGES[codePage] ?? `windows-${codePage}`)
  } catch {
    return new TextDecoder('windows-1252')
  }
}
