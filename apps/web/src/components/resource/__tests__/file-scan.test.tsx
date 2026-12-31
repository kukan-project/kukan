/** What a page shows of a file its malware scan holds back or stopped (ADR-088) */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import type { FileScanResult, FileScanView, VersionView } from '@kukan/shared'
import { clientFetch } from '@/lib/client-api'
import { UserProvider } from '@/components/dashboard/user-provider'
import { FileScanAlert } from '@/components/dashboard/dataset/file-scan-alert'
import { FileScanResultLine } from '@/components/dashboard/dataset/file-scan-result'
import { useFileScan } from '@/hooks/use-file-scan'
import { ResourceExplorer, type Resource } from '../resource-explorer'
import { VersionHistory } from '../version-history'

vi.mock('@/lib/client-api', () => ({ clientFetch: vi.fn() }))
// Reads the site's settings, which is not a request counted here
vi.mock('../resource-abstract', () => ({ ResourceAbstract: () => null }))
vi.mock('../resource-pipeline-preview', () => ({ ResourcePipelinePreview: () => null }))
const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))

const mockFetch = vi.mocked(clientFetch)
const answers = (...views: FileScanView[]) => {
  for (const view of views)
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => view } as Response)
}

beforeEach(() => {
  mockFetch.mockReset()
  refresh.mockReset()
})
afterEach(() => vi.useRealTimers())

const file = (id: string, fields: Partial<Resource> = {}): Resource => ({
  id,
  name: `${id}.csv`,
  url: `${id}.csv`,
  urlType: 'upload',
  format: 'CSV',
  size: 1024,
  created: '2026-01-01T00:00:00Z',
  updated: '2026-01-02T00:00:00Z',
  ...fields,
})
const show = (...resources: Resource[]) =>
  render(<ResourceExplorer resources={resources} packageName="monthly" />)
const download = () => screen.queryByRole('link', { name: /^Download/ })

describe('a resource page', () => {
  it('follows a scan, and reads the page again once it ends', async () => {
    vi.useFakeTimers()
    answers({ block: 'pending' }, { block: 'pending' }, { block: null })
    show(file('a', { fileScan: 'pending' }))
    expect(screen.getByText('Scanning for malware')).toBeInTheDocument()
    expect(download()).toBeNull()

    await act(() => vi.advanceTimersByTimeAsync(0)) // the first answer
    await act(() => vi.advanceTimersByTimeAsync(3_000))
    expect(mockFetch).toHaveBeenCalledTimes(2)
    // The second gap is twice the first
    await act(() => vi.advanceTimersByTimeAsync(5_000))
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(refresh).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(1_000))
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(refresh).toHaveBeenCalledOnce()
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(mockFetch).toHaveBeenCalledTimes(3)
  })

  it('asks again where the first answer did not come', async () => {
    vi.useFakeTimers()
    mockFetch.mockResolvedValueOnce({ ok: false } as Response)
    answers({ block: null })
    show(file('a', { fileScan: 'pending' }))
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(refresh).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(3_000))
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('follows the scan of a file that is not the selected one, which the ZIP waits for', async () => {
    answers({ block: null })
    show(file('a'), file('b', { fileScan: 'pending' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce())
    expect(mockFetch.mock.calls[0][0]).toBe('/api/v1/resources/b/file-scan')
  })

  it('offers neither the download nor the source of a file malware was found in', () => {
    show(file('a', { fileScan: 'infected', urlType: null, url: 'https://example.com/a.csv' }))
    expect(screen.getByText('Not served')).toBeInTheDocument()
    expect(download()).toBeNull()
    expect(screen.queryByRole('link', { name: /example\.com/ })).toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('the ZIP menu', () => {
  const open = () =>
    fireEvent.keyDown(screen.getByRole('button', { name: 'Download files as a ZIP' }), {
      key: 'Enter',
    })

  it('waits for the files being scanned', () => {
    show(file('a'), file('b', { fileScan: 'pending' }))
    open()
    expect(screen.getByRole('menuitem', { name: /Download as a ZIP \(2\)/ })).toHaveAttribute(
      'aria-disabled',
      'true'
    )
    expect(screen.getByText(/still being scanned/)).toBeInTheDocument()
    // The others can be had at once
    fireEvent.click(screen.getByRole('menuitem', { name: 'Choose files' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /a\.csv/ }))
    expect(screen.getByRole('link', { name: /\(1\)/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: /b\.csv/ }))
    expect(screen.getByRole('button', { name: /\(2\)/ })).toBeDisabled()
  })

  it('leaves out the files malware was found in', () => {
    show(file('a'), file('b', { fileScan: 'infected' }))
    open()
    expect(screen.getByRole('menuitem', { name: /Download as a ZIP \(1\)/ })).not.toHaveAttribute(
      'aria-disabled'
    )
  })
})

describe('the version history', () => {
  it('says which versions are not served, and reads them again as the scan ends', async () => {
    const version = (v: number, fileScan: VersionView['fileScan']) =>
      ({
        version: v,
        state: 'active',
        created: '2026-08-01T00:00:00Z',
        size: 1,
        fileScan,
      }) as VersionView
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        versions: [version(3, 'pending'), version(2, 'infected'), version(1, null)],
      }),
    } as Response)
    const { container, rerender } = render(<VersionHistory resourceId="a" fileScan="pending" />)
    expect(mockFetch).not.toHaveBeenCalled()
    const details = container.querySelector('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))
    expect(await screen.findByText('Scanning for malware')).toBeInTheDocument()
    expect(screen.getByText('Not served')).toBeInTheDocument()
    expect(screen.getAllByRole('link', { name: 'Download' })).toHaveLength(1)

    rerender(<VersionHistory resourceId="a" fileScan={null} />)
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2))
  })
})

const RESULT: FileScanResult = {
  hash: 'h',
  status: 'infected',
  threat: 'Eicar-Test-Signature',
  reason: null,
  scannedAt: '2026-01-01T00:00:00Z',
  released: false,
}

describe('the editor', () => {
  const infected: FileScanView = {
    block: 'infected',
    result: RESULT,
  }
  const showAlert = (sysadmin: boolean, onReleased = vi.fn()) => {
    render(
      <UserProvider user={{ id: 'u', name: 'u', email: 'u@example.com', sysadmin } as never}>
        <FileScanAlert resourceId="a" scan={infected} onReleased={onReleased} />
      </UserProvider>
    )
    return onReleased
  }

  it('names what was found, and leaves releasing it to a sysadmin', () => {
    showAlert(false)
    expect(screen.getByRole('alert')).toHaveTextContent('Eicar-Test-Signature')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('asks again where another file was found infected before the answer', () => {
    const alert = (hash: string) => (
      <UserProvider user={{ id: 'u', name: 'u', email: 'u@example.com', sysadmin: true } as never}>
        <FileScanAlert
          resourceId="a"
          scan={{ ...infected, result: { ...RESULT, hash } }}
          onReleased={vi.fn()}
        />
      </UserProvider>
    )
    const { rerender } = render(alert('h'))
    fireEvent.click(screen.getByRole('button', { name: 'Serve again' }))
    rerender(alert('other'))
    expect(screen.queryByRole('button', { name: 'Confirmed, serve it' })).toBeNull()
  })

  it('serves the file again once a sysadmin confirms', async () => {
    const onReleased = showAlert(true)
    fireEvent.click(screen.getByRole('button', { name: 'Serve again' }))
    expect(mockFetch).not.toHaveBeenCalled()

    mockFetch.mockResolvedValueOnce({ ok: false } as Response)
    fireEvent.click(screen.getByRole('button', { name: 'Confirmed, serve it' }))
    expect(await screen.findByText(/could not be served again/)).toBeInTheDocument()
    expect(onReleased).not.toHaveBeenCalled()

    answers({ block: null })
    fireEvent.click(screen.getByRole('button', { name: 'Serve again' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirmed, serve it' }))
    await waitFor(() => expect(onReleased).toHaveBeenCalledOnce())
    expect(mockFetch).toHaveBeenLastCalledWith(
      '/api/v1/resources/a/file-scan/release',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ hash: 'h' }) })
    )
  })
})

describe('the result of the scan', () => {
  const line = (scan: FileScanView | null) =>
    render(<FileScanResultLine scan={scan} />).container.textContent

  it.each<[string, Partial<FileScanResult>]>([
    ['No problem found', { status: 'clean', threat: null }],
    ['A problem was found', {}],
    ['confirmed it was a false detection', { released: true }],
    ['password-protected', { status: 'unscannable', reason: 'encrypted' }],
    ['over the scan limits', { status: 'unscannable', reason: 'limits-exceeded' }],
    ['Could not be scanned', { status: 'unscannable', reason: null }],
    ['Reprocess to scan it again', { status: 'unscannable', reason: 'timed-out' }],
  ])('reads "%s", with when it was', (text, fields) => {
    const shown = line({ block: null, result: { ...RESULT, ...fields } })
    expect(shown).toContain(text)
    expect(shown).toContain('2026')
  })

  it('tells a scan under way from none, and is silent where nothing is known', () => {
    expect(line({ block: 'pending' })).toBe('Malware scan: In progress')
    expect(line({ block: null, result: null })).toMatch(/^Malware scan: Not scanned yet/)
    expect(line({ block: null })).toBe('')
    expect(line(null)).toBe('')
  })

  it.each<[string, FileScanView, number]>([
    ['there is no result', { block: null, result: null }, 7],
    ['an earlier one may be replaced', { block: null, result: RESULT }, 7],
    ['the site scans nothing', { block: null }, 1],
  ])('is asked for after a run where %s, but not for ever', async (_, view, times) => {
    vi.useFakeTimers()
    mockFetch.mockResolvedValue({ ok: true, json: async () => view } as Response)
    const wait = async () => {
      for (let i = 0; i < 20; i++) await act(() => vi.advanceTimersByTimeAsync(30_000))
    }
    const { rerender } = renderHook((run: number) => useFileScan('a', run, run > 0), {
      initialProps: 0,
    })
    await wait()
    expect(mockFetch).toHaveBeenCalledTimes(1)
    rerender(1)
    await wait()
    expect(mockFetch).toHaveBeenCalledTimes(1 + times)
  })
})
