import { useEffect, useState } from 'react'

/** Ends the one viewer left running while hidden, if there is one */
let dropKept: (() => void) | null = null

/**
 * Whether a viewer hidden after it was shown keeps running (ADR-065 decision 3).
 * One such viewer is kept on the page, the one hidden last, so going back to the
 * resource or tab just left shows it as it was. Hiding another ends it. Decided
 * while rendering, so the viewer is never stopped in between.
 *
 * Selected again (`displayed`), it gives up its place but keeps running, though
 * not yet scrolled back to: hiding the one left meanwhile does not end it.
 */
export function useKeptWhileHidden(shown: boolean, displayed: boolean, keep = true): boolean {
  const [was, setWas] = useState(shown)
  const [kept, setKept] = useState(false)
  if (shown !== was) {
    setWas(shown)
    setKept(!shown && keep)
  }
  const holds = kept && !displayed

  useEffect(() => {
    if (!holds) return
    const drop = () => setKept(false)
    dropKept?.()
    dropKept = drop
    return () => {
      if (dropKept === drop) dropKept = null
    }
  }, [holds])

  return kept && keep
}
