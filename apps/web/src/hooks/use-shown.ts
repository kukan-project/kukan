import { useEffect, useState, type RefObject } from 'react'

/**
 * Whether to run: from when the element is first scrolled to, until a `hidden`
 * ancestor takes its size away. Scrolling away keeps it running, to keep the
 * place in the document.
 */
export function useShown(ref: RefObject<HTMLElement | null>): boolean {
  return useSight(ref).shown
}

/**
 * {@link useShown}, with whether the element has its size: `displayed` is true
 * once a `hidden` ancestor gives it back, scrolled to or not.
 */
export function useSight(ref: RefObject<HTMLElement | null>): {
  shown: boolean
  displayed: boolean
} {
  const [shown, setShown] = useState(false)
  const [displayed, setDisplayed] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const scrolledTo = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) setShown(true)
    })
    const hidden = new ResizeObserver(([entry]) => {
      const sized = Boolean(entry?.contentRect.width)
      setDisplayed(sized)
      if (!sized) setShown(false)
    })
    scrolledTo.observe(el)
    hidden.observe(el)
    return () => {
      scrolledTo.disconnect()
      hidden.disconnect()
    }
  }, [ref])
  return { shown, displayed }
}
