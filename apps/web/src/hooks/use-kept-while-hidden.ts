import { useEffect, useState } from 'react'

/** Ends the one viewer left running while hidden, if there is one */
let dropKept: (() => void) | null = null
/** How many views on the page want none left running */
let alone = 0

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
    if (alone > 0) return drop()
    dropKept?.()
    dropKept = drop
    return () => {
      if (dropKept === drop) dropKept = null
    }
  }, [holds])

  return kept && keep
}

/**
 * Leaves no hidden viewer running while `active`: for a view that lets another
 * site's page in, which a document's frame could otherwise post to (ADR-086
 * decision 2).
 */
export function useNoneKept(active: boolean): void {
  useEffect(() => {
    if (!active) return
    alone++
    dropKept?.()
    return () => {
      alone--
    }
  }, [active])
}
