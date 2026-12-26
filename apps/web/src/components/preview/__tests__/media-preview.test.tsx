import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, render, cleanup, fireEvent, screen } from '@testing-library/react'
import { stubObservers as view } from '@/__tests__/stub-observers'
import { MediaPreview } from '../media-preview'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe.each(['audio', 'video'] as const)('MediaPreview (%s)', (kind) => {
  it('plays the original over the preview route', () => {
    view()
    const { container } = render(<MediaPreview resourceId="r 1" kind={kind} />)
    expect(container.querySelector(kind)?.getAttribute('src')).toBe(
      '/api/v1/resources/r%201/preview'
    )
  })

  it('pauses when another resource or tab hides it', () => {
    const { hide } = view()
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    render(<MediaPreview resourceId="r1" kind={kind} />)
    pause.mockClear()

    act(() => hide())
    expect(pause).toHaveBeenCalledOnce()
  })

  it('plays on when scrolled to again', () => {
    const { show } = view()
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    render(<MediaPreview resourceId="r1" kind={kind} />)
    pause.mockClear()

    act(() => show())
    expect(pause).not.toHaveBeenCalled()
  })

  function failWith(media: HTMLMediaElement, readyState: number) {
    Object.defineProperty(media, 'error', { value: { code: 4 }, configurable: true })
    Object.defineProperty(media, 'readyState', { value: readyState, configurable: true })
    fireEvent.error(media)
  }

  it('shows the error when nothing could be read', () => {
    view()
    const { container } = render(<MediaPreview resourceId="r1" kind={kind} />)
    failWith(container.querySelector<HTMLMediaElement>(kind)!, 0 /* HAVE_NOTHING */)
    expect(container.querySelector(kind)).toBeNull()
    expect(screen.getByText(/preview/i)).toBeInTheDocument()
  })

  it('keeps the player for an error after it has started', () => {
    view()
    const { container } = render(<MediaPreview resourceId="r1" kind={kind} />)
    failWith(container.querySelector<HTMLMediaElement>(kind)!, 4 /* HAVE_ENOUGH_DATA */)
    expect(container.querySelector(kind)).not.toBeNull()
  })
})
