import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, render, cleanup, fireEvent, screen } from '@testing-library/react'
import { stubObservers as view } from '@/__tests__/stub-observers'
import { AudioPreview } from '../audio-preview'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('AudioPreview', () => {
  it('plays the original over the preview route', () => {
    view()
    const { container } = render(<AudioPreview resourceId="r 1" />)
    expect(container.querySelector('audio')?.getAttribute('src')).toBe(
      '/api/v1/resources/r%201/preview'
    )
  })

  it('pauses when another resource or tab hides it', () => {
    const { hide } = view()
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    render(<AudioPreview resourceId="r1" />)
    pause.mockClear()

    act(() => hide())
    expect(pause).toHaveBeenCalledOnce()
  })

  it('plays on when scrolled to again', () => {
    const { show } = view()
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    render(<AudioPreview resourceId="r1" />)
    pause.mockClear()

    act(() => show())
    expect(pause).not.toHaveBeenCalled()
  })

  function failWith(audio: HTMLAudioElement, readyState: number) {
    Object.defineProperty(audio, 'error', { value: { code: 4 }, configurable: true })
    Object.defineProperty(audio, 'readyState', { value: readyState, configurable: true })
    fireEvent.error(audio)
  }

  it('shows the error when nothing could be read', () => {
    view()
    const { container } = render(<AudioPreview resourceId="r1" />)
    failWith(container.querySelector('audio')!, 0 /* HAVE_NOTHING */)
    expect(container.querySelector('audio')).toBeNull()
    expect(screen.getByText(/preview/i)).toBeInTheDocument()
  })

  it('keeps the player for an error after it has started', () => {
    view()
    const { container } = render(<AudioPreview resourceId="r1" />)
    failWith(container.querySelector('audio')!, 4 /* HAVE_ENOUGH_DATA */)
    expect(container.querySelector('audio')).not.toBeNull()
  })
})
