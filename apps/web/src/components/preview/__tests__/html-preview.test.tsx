// @vitest-environment jsdom
// The default environment does not read a selector that names any namespace
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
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

  it('leaves an external link as text', async () => {
    textResponse('<h1>Report</h1>')
    render(<ResourcePreview resourceId="r1" format="HTML" url="https://example.com/a.html" />)

    await waitFor(() => expect(screen.getByText(/<h1>Report<\/h1>/)).toBeInTheDocument())
    expect(screen.queryByTitle('Preview')).not.toBeInTheDocument()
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
