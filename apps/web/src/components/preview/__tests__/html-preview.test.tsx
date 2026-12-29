// @vitest-environment jsdom
// The default environment does not read a selector that names any namespace
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react'
import { stubObservers } from '@/__tests__/stub-observers'
import { ResourcePreview } from '../resource-preview'

vi.mock('@/lib/client-api', () => ({
  clientFetch: vi.fn(),
}))

// Not reached here; mocked so Leaflet, hyparquet and DuckDB-WASM stay out of the test
vi.mock('../geojson-preview', () => ({ GeoJsonPreview: () => null }))
vi.mock('@/components/data-explorer/data-explorer', () => ({ DataExplorer: () => null }))

import { clientFetch } from '@/lib/client-api'

const mockClientFetch = vi.mocked(clientFetch)

beforeEach(() => {
  mockClientFetch.mockReset()
})

/** What `GET /resources/:id/text` answers for an HTML file. */
function textResponse(body: BodyInit, { truncated = false, charset = 'utf-8' } = {}) {
  mockClientFetch.mockResolvedValueOnce(
    new Response(body, {
      headers: {
        'Content-Type': `text/plain; charset=${charset}`,
        'X-Detected-Encoding': charset.toUpperCase(),
        'X-Truncated': String(truncated),
      },
    })
  )
}

const frame = () => screen.getByTitle<HTMLIFrameElement>('Preview')

describe('HTML preview', () => {
  it('draws an upload in a frame that runs no script, its original a toggle away', async () => {
    textResponse('<h1>Report</h1><script>alert(1)</script>')
    render(<ResourcePreview resourceId="r1" format="HTML" />)

    await waitFor(() => expect(frame()).toBeInTheDocument())
    expect(frame().getAttribute('sandbox')).toBe('allow-popups allow-popups-to-escape-sandbox')
    expect(frame().getAttribute('srcdoc')).toContain('<h1>Report</h1>')

    fireEvent.click(screen.getByText('Original (HTML)'))
    expect(screen.getByText(/<h1>Report<\/h1>/)).toBeVisible()
    expect(frame()).not.toBeVisible()
    expect(mockClientFetch).toHaveBeenCalledTimes(1)
  })

  it('leaves an external link as text where its site refuses a frame, and says so', async () => {
    textResponse('<h1>Report</h1>')
    const linked = { resourceId: 'r1', format: 'HTML', url: 'https://example.com/a.html' }
    const { rerender } = render(<ResourcePreview {...linked} />)
    // Not before the server has answered
    expect(screen.queryByText(/cannot be shown here/)).not.toBeInTheDocument()
    rerender(<ResourcePreview {...linked} hasOriginalPage={false} />)
    expect(screen.getByText(/cannot be shown here/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Open the original page/ })).toHaveAttribute(
      'href',
      linked.url
    )

    await waitFor(() => expect(screen.getByText(/<h1>Report<\/h1>/)).toBeInTheDocument())
    expect(screen.queryByText('Web view')).not.toBeInTheDocument()
    expect(document.querySelector('iframe')).toBeNull()
  })

  it('opens an external link on the page from its own site, once scrolled to', async () => {
    const view = stubObservers({ scrolledTo: false })
    textResponse('<h1>Report</h1>')
    render(
      <ResourcePreview
        resourceId="r1"
        format="HTML"
        url="https://example.com/a.html"
        hasOriginalPage
      />
    )

    expect(screen.getByRole('button', { name: 'Web view', pressed: true })).toBeVisible()
    expect(document.querySelector('iframe')).toBeNull()

    act(() => view.show())
    expect(document.querySelector('iframe')?.getAttribute('src')).toBe(
      '/api/v1/resources/r1/original-page'
    )
    expect(screen.getByText(/external site \(example\.com\)/)).toBeVisible()
    expect(
      screen.getByRole('link', { name: 'Open the original page in a new tab' })
    ).toHaveAttribute('href', 'https://example.com/a.html')

    fireEvent.click(screen.getByText('Original (HTML)'))
    await waitFor(() => expect(screen.getByText(/<h1>Report<\/h1>/)).toBeVisible())

    // Not left loaded under another resource, whose document could post to it
    act(() => view.hide())
    expect(document.querySelector('iframe')).toBeNull()
    vi.unstubAllGlobals()
  })

  it('draws a file past the text cut from the whole of it, decoded the same', async () => {
    textResponse('<style>', { truncated: true, charset: 'shift_jis' })
    // "表" in Shift_JIS
    mockClientFetch.mockResolvedValueOnce(
      new Response(new Uint8Array([...'<p>'].map((c) => c.charCodeAt(0)).concat(0x95, 0x5c)))
    )
    render(<ResourcePreview resourceId="r1" format="HTM" />)

    await waitFor(() => expect(frame().getAttribute('srcdoc')).toContain('<p>表</p>'))
    expect(mockClientFetch.mock.calls[1]![0]).toBe('/api/v1/resources/r1/download')
  })

  it('says so when the file is too large to draw', async () => {
    textResponse('<p>', { truncated: true })
    mockClientFetch.mockResolvedValueOnce(
      new Response('<p>', { headers: { 'Content-Length': String(17 * 1024 * 1024) } })
    )
    render(<ResourcePreview resourceId="r1" format="HTML" />)

    await waitFor(() => expect(screen.getByText(/over the limit/)).toBeInTheDocument())
    expect(screen.queryByTitle('Preview')).not.toBeInTheDocument()
  })
})
