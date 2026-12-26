import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { clientFetch } from '@/lib/client-api'
import { ResourceTrashCard } from '../resource-trash-card'

vi.mock('@/lib/client-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-api')>()),
  clientFetch: vi.fn(),
}))

const mockClientFetch = vi.mocked(clientFetch)
const LIST = '/api/v1/packages/p1/deleted-resources'
const item = { id: 'r1', name: 'data.csv', format: 'CSV', deletedAt: '2026-12-01T00:00:00Z' }

/** The list, then what the write answers; the list is empty once it succeeded */
function serve(canPurge: boolean, write: Partial<Response> = { ok: true }) {
  let items = [item]
  mockClientFetch.mockImplementation(async (url) => {
    if (url === LIST) return { ok: true, json: async () => ({ items, canPurge }) } as Response
    if (write.ok) items = []
    return write as Response
  })
}

describe('ResourceTrashCard', () => {
  beforeEach(() => {
    mockClientFetch.mockReset()
  })

  it('shows nothing while the trash is empty', async () => {
    mockClientFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ items: [], canPurge: true }),
    } as Response)
    const { container } = render(
      <ResourceTrashCard packageId="p1" retentionDays={30} onRestored={vi.fn()} />
    )
    await waitFor(() => expect(mockClientFetch).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it('restores, and offers no purge to an editor', async () => {
    serve(false)
    const onRestored = vi.fn()
    render(<ResourceTrashCard packageId="p1" retentionDays={30} onRestored={onRestored} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }))
    expect(screen.queryByRole('button', { name: 'Purge Now' })).not.toBeInTheDocument()
    await waitFor(() => expect(onRestored).toHaveBeenCalled())
    expect(mockClientFetch).toHaveBeenCalledWith('/api/v1/resources/r1/restore', { method: 'POST' })
    await waitFor(() => expect(screen.queryByText('data.csv')).not.toBeInTheDocument())
  })

  it('purges only after a confirmation', async () => {
    serve(true)
    render(<ResourceTrashCard packageId="p1" retentionDays={30} onRestored={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Purge Now' }))
    expect(mockClientFetch).toHaveBeenCalledTimes(1)
    expect(screen.getByText(/cannot be undone/)).toBeInTheDocument()
    expect(screen.getByText('data.csv (ID: r1)')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Purge Now' }))
    await waitFor(() =>
      expect(mockClientFetch).toHaveBeenCalledWith('/api/v1/resources/r1/purge', { method: 'POST' })
    )
  })

  it('says why when refused', async () => {
    serve(false, {
      ok: false,
      json: async () => ({ title: 'CONFLICT', status: 409, detail: 'Not now' }),
    })
    const onRestored = vi.fn()
    render(<ResourceTrashCard packageId="p1" retentionDays={30} onRestored={onRestored} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }))
    expect(await screen.findByText('Not now')).toBeInTheDocument()
    // The restore may stand all the same, so the dataset is read again
    expect(onRestored).toHaveBeenCalled()
  })
})
