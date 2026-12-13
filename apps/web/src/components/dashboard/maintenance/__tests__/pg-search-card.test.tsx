import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { clientFetch } from '@/lib/client-api'
import { PgSearchCard, type PgSearchStatus } from '../pg-search-card'

vi.mock('@/lib/client-api', () => ({
  clientFetch: vi.fn(),
}))

const status: PgSearchStatus = {
  enabled: true,
  datasets: { written: 8, target: 10 },
  resources: { withSections: 30, withContent: 32 },
  staleRows: 0,
  waitingJobs: 4,
  statsCounted: null,
  terms: { count: 1200, maxId: 1500 },
  rebuild: {
    created: '2026-12-14T00:00:00.000Z',
    finished: null,
    total: 40,
    done: 35,
    failed: 1,
    failures: [{ resourceId: 'r1', resource: '年報', dataset: '観光統計', reason: 'reprocess it' }],
  },
}

describe('PgSearchCard', () => {
  beforeEach(() => {
    vi.mocked(clientFetch).mockReset()
  })

  it('shows nothing where the site does not write the tables', () => {
    const { container } = render(<PgSearchCard data={{ enabled: false }} reload={vi.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows how full the tables are, the rebuild on its way and what it could not write', () => {
    render(<PgSearchCard data={status} reload={vi.fn()} />)

    expect(screen.getByText(/8 \(10 published\)/)).toBeInTheDocument()
    expect(screen.getByText(/35 done, 1 failed, 4 to go \(40 in all\)/)).toBeInTheDocument()
    expect(screen.getByText(/観光統計 \/ 年報 — reprocess it/)).toBeInTheDocument()
    expect(screen.queryByText(/Finished/)).not.toBeInTheDocument()
  })

  it('queues a rebuild and reads the status again', async () => {
    vi.mocked(clientFetch).mockResolvedValue({ ok: true, json: async () => ({}) } as Response)
    const reload = vi.fn().mockResolvedValue(undefined)
    render(<PgSearchCard data={{ ...status, rebuild: null }} reload={reload} />)

    fireEvent.click(screen.getByRole('button', { name: /Rebuild/ }))

    await waitFor(() => expect(reload).toHaveBeenCalled())
    expect(clientFetch).toHaveBeenCalledWith('/api/v1/admin/search/pg-rebuild', {
      method: 'POST',
    })
    expect(await screen.findByRole('status')).toHaveTextContent(/Rebuild queued/)
  })
})
