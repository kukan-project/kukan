import { describe, it, expect } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useKeptWhileHidden, useNoneKept } from '../use-kept-while-hidden'

/**
 * A viewer whose visibility the test sets: shown is scrolled to while selected,
 * displayed is selected, scrolled to or not.
 */
function viewer(keep = true) {
  const hook = renderHook(({ shown, displayed }) => useKeptWhileHidden(shown, displayed, keep), {
    initialProps: { shown: false, displayed: true },
  })
  return {
    kept: () => hook.result.current,
    show: () => act(() => hook.rerender({ shown: true, displayed: true })),
    hide: () => act(() => hook.rerender({ shown: false, displayed: false })),
    /** Selected again, out of sight below the fold */
    select: () => act(() => hook.rerender({ shown: false, displayed: true })),
    unmount: hook.unmount,
  }
}

describe('useKeptWhileHidden', () => {
  it('keeps nothing never shown', () => {
    const a = viewer()
    expect(a.kept()).toBe(false)
    a.hide()
    expect(a.kept()).toBe(false)
  })

  it('keeps a viewer hidden after it was shown, until shown again', () => {
    const a = viewer()
    a.show()
    expect(a.kept()).toBe(false)
    a.hide()
    expect(a.kept()).toBe(true)
    a.show()
    expect(a.kept()).toBe(false)
  })

  it('keeps only the one hidden last', () => {
    const a = viewer()
    const b = viewer()
    a.show()
    a.hide()
    b.show()
    expect(a.kept()).toBe(true)

    b.hide()
    expect(b.kept()).toBe(true)
    expect(a.kept()).toBe(false)
  })

  it('keeps one selected again but not yet scrolled to, when the one left is hidden', () => {
    const a = viewer()
    const b = viewer()
    a.show()
    a.hide()
    b.show()
    a.select()
    b.hide()
    expect(a.kept()).toBe(true)
    expect(b.kept()).toBe(true)

    // Left again unseen, it is the one hidden last
    a.hide()
    expect(a.kept()).toBe(true)
    expect(b.kept()).toBe(false)
  })

  it('frees its place when shown again or gone', () => {
    const a = viewer()
    const b = viewer()
    a.show()
    a.hide()
    a.show()
    b.show()
    b.hide()
    a.hide()
    expect(a.kept()).toBe(true)
    expect(b.kept()).toBe(false)

    a.unmount()
    const c = viewer()
    c.show()
    c.hide()
    expect(c.kept()).toBe(true)
  })

  it('keeps nothing it is told not to', () => {
    const a = viewer(false)
    a.show()
    a.hide()
    expect(a.kept()).toBe(false)
  })
})

describe('useNoneKept', () => {
  const alone = () =>
    renderHook(({ active }) => useNoneKept(active), { initialProps: { active: true } })

  it('ends the viewer kept, and lets none be kept until it is over', () => {
    const a = viewer()
    a.show()
    a.hide()
    const page = alone()
    expect(a.kept()).toBe(false)

    // Hidden as the page came up
    a.show()
    a.hide()
    expect(a.kept()).toBe(false)

    page.rerender({ active: false })
    a.show()
    a.hide()
    expect(a.kept()).toBe(true)
    a.unmount()
  })
})
