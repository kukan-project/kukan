import { StrictMode } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, act, within } from '@testing-library/react'
import { clientFetch } from '@/lib/client-api'
import DatasetsManagePage from '../page'

vi.mock('@/hooks/use-site-settings', () => ({
  useSiteSettings: () => ({ trashRetentionDays: 30 }),
}))

vi.mock('@/lib/client-api', () => ({
  clientFetch: vi.fn(),
}))

const mockPush = vi.fn()
const nav = vi.hoisted(() => ({ search: '', replace: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: nav.replace }),
  usePathname: () => '/dashboard/datasets',
  useSearchParams: () => new URLSearchParams(nav.search),
}))

function mockFetchResponse(data: unknown) {
  return { ok: true, json: async () => data } as Response
}

const sampleItems = [
  {
    id: '1',
    name: 'population-data',
    title: 'Population Data',
    private: false,
    formats: 'CSV',
    ownerOrg: 'o1',
    orgName: 'tokyo',
    orgTitle: 'Tokyo',
    tags: 'statistics,population',
    groups: 'demographics:Demographics',
  },
  {
    id: '2',
    name: 'budget-report',
    title: 'Budget Report',
    private: true,
    formats: 'PDF,XLSX',
    ownerOrg: 'o2',
    orgName: 'osaka',
    orgTitle: 'Osaka',
  },
]

// The memberships carry the role the org filter is built from: the listing is
// scoped with my_org, which covers the orgs the viewer may write in.
// The same roles gate purging, which needs admin in the owning org
const myOrgs = [
  { id: 'o1', name: 'tokyo', title: 'Tokyo', role: 'admin' },
  { id: 'o2', name: 'osaka', title: 'Osaka', role: 'member' },
]

// Default mock: org/group options fetch + packages fetch
function setupDefaultMocks(items = sampleItems, total = items.length) {
  vi.mocked(clientFetch).mockImplementation(async (path: string) => {
    if (path.includes('/users/me/organizations')) return mockFetchResponse({ items: myOrgs })
    if (path.includes('/api/v1/groups')) {
      return mockFetchResponse({ items: [{ id: 'g1', name: 'demo', title: 'Demographics' }] })
    }
    return mockFetchResponse({ items, total })
  })
}

describe('DatasetsManagePage', () => {
  beforeEach(() => {
    vi.mocked(clientFetch).mockReset()
    mockPush.mockClear()
    nav.search = ''
    nav.replace.mockClear()
    sessionStorage.clear()
  })

  describe('the list as its address names it (ADR-072)', () => {
    it('opens on the view and page the address names', async () => {
      // Back from the editor, or the browser's Back, lands where the list was left
      nav.search = 'visibility=private&page=3'
      setupDefaultMocks()
      render(<DatasetsManagePage />)
      await waitFor(() =>
        expect(clientFetch).toHaveBeenCalledWith(
          expect.stringMatching(/private=true.*offset=40|offset=40.*private=true/)
        )
      )
    })

    it('keeps the page it was asked for through a failed first read, and retries it', async () => {
      nav.search = 'visibility=private&page=3'
      vi.mocked(clientFetch).mockImplementation(async (path: string) =>
        path.includes('/api/v1/packages?') &&
        path.includes('private=true') &&
        path.includes('offset=40')
          ? ({ ok: false, json: async () => ({}) } as Response)
          : mockFetchResponse({ items: [], total: 0 })
      )
      render(<DatasetsManagePage />)
      const retry = await screen.findByRole('button', { name: 'Retry' })
      for (const [href] of nav.replace.mock.calls)
        expect(href).not.toBe('/dashboard/datasets?visibility=private')

      setupDefaultMocks()
      vi.mocked(clientFetch).mockClear()
      fireEvent.click(retry)
      await waitFor(() =>
        expect(clientFetch).toHaveBeenCalledWith(
          expect.stringMatching(/private=true.*offset=40|offset=40.*private=true/)
        )
      )
    })

    it('retries the first page of a new view, not the page the old view was on', async () => {
      nav.search = 'page=3'
      setupDefaultMocks(sampleItems, 100)
      render(<DatasetsManagePage />)
      await waitFor(() => expect(screen.getByText('population-data')).toBeInTheDocument())

      // The new view's first page fails
      vi.mocked(clientFetch).mockImplementation(async (path: string) =>
        path.includes('state=draft')
          ? ({ ok: false, json: async () => ({}) } as Response)
          : mockFetchResponse({ items: sampleItems, total: 100 })
      )
      fireEvent.mouseDown(screen.getByRole('tab', { name: /^Drafts/ }))
      const retry = await screen.findByRole('button', { name: 'Retry' })
      // Remembered at the page asked for, not the old view's
      expect(sessionStorage.getItem('kukan:dashboard-dataset-list')).toBe(
        '/dashboard/datasets?category=drafts'
      )

      setupDefaultMocks(sampleItems, 100)
      vi.mocked(clientFetch).mockClear()
      fireEvent.click(retry)
      await waitFor(() =>
        expect(clientFetch).toHaveBeenCalledWith(
          expect.stringMatching(/state=draft.*offset=0|offset=0.*state=draft/)
        )
      )
    })

    it('keeps the page it opened on when effects run twice, as in development', async () => {
      // React runs each effect twice for one mount in development; the second
      // run used to start the list over at the first page and drop `page`
      nav.search = 'visibility=private&page=3'
      setupDefaultMocks()
      render(
        <StrictMode>
          <DatasetsManagePage />
        </StrictMode>
      )
      await waitFor(() => expect(screen.getByText('population-data')).toBeInTheDocument())
      const offsets = vi
        .mocked(clientFetch)
        .mock.calls.map(([url]) => String(url))
        .filter((url) => url.includes('private=true') && url.includes('offset='))
        .map((url) => new URL(url, 'http://x').searchParams.get('offset'))
      expect(offsets).not.toContain('0')
      // Nothing is written to the address while the asked-for page is loading
      for (const [href] of nav.replace.mock.calls)
        expect(href).not.toBe('/dashboard/datasets?visibility=private')
    })

    it('follows a link to the plain list rather than writing its own view back', async () => {
      // The sidebar's "Datasets" while the list is open: the address changes,
      // the page stays mounted
      nav.search = 'category=deleted'
      setupDefaultMocks()
      const { rerender } = render(<DatasetsManagePage />)
      await waitFor(() =>
        expect(sessionStorage.getItem('kukan:dashboard-dataset-list')).toBe(
          '/dashboard/datasets?category=deleted'
        )
      )
      nav.replace.mockClear()
      vi.mocked(clientFetch).mockClear()

      nav.search = ''
      rerender(<DatasetsManagePage />)
      await waitFor(() =>
        expect(clientFetch).toHaveBeenCalledWith(
          expect.stringMatching(/^(?!.*state=).*my_org=true.*offset=/)
        )
      )
      expect(nav.replace).not.toHaveBeenCalledWith('/dashboard/datasets?category=deleted', {
        scroll: false,
      })
    })

    it('takes a view and a page from outside together, on the page they name', async () => {
      // Applied one after the other, the view's change sent the list back to
      // its first page after the page had been asked for
      setupDefaultMocks(sampleItems, 100)
      const { rerender } = render(<DatasetsManagePage />)
      await waitFor(() =>
        expect(sessionStorage.getItem('kukan:dashboard-dataset-list')).toBe('/dashboard/datasets')
      )
      vi.mocked(clientFetch).mockClear()

      nav.search = 'visibility=private&page=3'
      rerender(<DatasetsManagePage />)
      await waitFor(() =>
        expect(sessionStorage.getItem('kukan:dashboard-dataset-list')).toBe(
          '/dashboard/datasets?visibility=private&page=3'
        )
      )
      const listed = vi
        .mocked(clientFetch)
        .mock.calls.map(([url]) => String(url))
        .filter((url) => url.includes('private=true') && url.includes('offset='))
      expect(listed.at(-1)).toContain('offset=40')
    })

    it('puts a change of view in the address, without adding history', async () => {
      setupDefaultMocks()
      render(<DatasetsManagePage />)
      await waitFor(() => expect(screen.getByText('Drafts')).toBeInTheDocument())
      fireEvent.mouseDown(screen.getByRole('tab', { name: /^Drafts/ }))
      await waitFor(() =>
        expect(nav.replace).toHaveBeenCalledWith('/dashboard/datasets?category=drafts', {
          scroll: false,
        })
      )
      expect(mockPush).not.toHaveBeenCalled()
    })

    it('keeps the address it was last seen at, for the editor’s way back', async () => {
      nav.search = 'category=deleted'
      setupDefaultMocks()
      render(<DatasetsManagePage />)
      await waitFor(() =>
        expect(sessionStorage.getItem('kukan:dashboard-dataset-list')).toBe(
          '/dashboard/datasets?category=deleted'
        )
      )
    })
  })

  it('should display datasets in table', async () => {
    setupDefaultMocks()
    render(<DatasetsManagePage />)

    await waitFor(() => {
      expect(screen.getByText('population-data')).toBeInTheDocument()
    })
    expect(screen.getByText('Population Data')).toBeInTheDocument()
    expect(screen.getByText('budget-report')).toBeInTheDocument()
    expect(screen.getByText('Budget Report')).toBeInTheDocument()
  })

  it('should show visibility badges', async () => {
    setupDefaultMocks()
    render(<DatasetsManagePage />)

    await waitFor(() => {
      expect(screen.getByText('population-data')).toBeInTheDocument()
    })
    const row = (name: string) => within(screen.getByText(name).closest('tr')!)
    expect(row('population-data').getByText('Public')).toBeInTheDocument()
    expect(row('budget-report').getByText('Private')).toBeInTheDocument()
  })

  describe('the visibility filter', () => {
    const listed = () =>
      vi
        .mocked(clientFetch)
        .mock.calls.map(([url]) => String(url))
        .filter((url) => url.includes('/api/v1/packages?') && url.includes('offset='))

    it('lists public and private datasets together until one is chosen', async () => {
      setupDefaultMocks()
      render(<DatasetsManagePage />)
      await waitFor(() => expect(screen.getByText('population-data')).toBeInTheDocument())
      expect(listed().at(-1)).not.toContain('private=')

      fireEvent.click(screen.getByRole('combobox', { name: 'Visibility' }))
      fireEvent.click(await screen.findByRole('option', { name: /^Private/ }))
      await waitFor(() => expect(listed().at(-1)).toContain('private=true'))
      await waitFor(() =>
        expect(nav.replace).toHaveBeenCalledWith('/dashboard/datasets?visibility=private', {
          scroll: false,
        })
      )
    })

    it('counts each choice under the other filters', async () => {
      nav.search = 'org=tokyo'
      setupDefaultMocks()
      const base = vi.mocked(clientFetch).getMockImplementation()!
      vi.mocked(clientFetch).mockImplementation(async (path, init) => {
        const { searchParams } = new URL(String(path), 'http://x')
        if (searchParams.get('organization') !== 'tokyo' || !searchParams.has('private'))
          return base(path, init)
        return mockFetchResponse({
          items: [],
          total: searchParams.get('private') === 'true' ? 3 : 7,
        })
      })
      render(<DatasetsManagePage />)
      await waitFor(() => expect(screen.getByText('population-data')).toBeInTheDocument())
      fireEvent.click(screen.getByRole('combobox', { name: 'Visibility' }))
      expect(await screen.findByRole('option', { name: 'Public (7)' })).toBeInTheDocument()
      expect(await screen.findByRole('option', { name: 'Private (3)' })).toBeInTheDocument()
    })

    it('drops a count that arrives after the filters it was asked under have changed', async () => {
      nav.search = 'org=tokyo'
      setupDefaultMocks()
      const base = vi.mocked(clientFetch).getMockImplementation()!
      let answerLate = () => {}
      vi.mocked(clientFetch).mockImplementation(async (path, init) => {
        const { searchParams } = new URL(String(path), 'http://x')
        if (searchParams.get('private') !== 'true') return base(path, init)
        if (!searchParams.has('organization')) return mockFetchResponse({ items: [], total: 5 })
        return new Promise((resolve) => {
          answerLate = () => resolve(mockFetchResponse({ items: [], total: 3 }))
        })
      })
      render(<DatasetsManagePage />)
      await waitFor(() => expect(screen.getByText('population-data')).toBeInTheDocument())
      fireEvent.click(screen.getByRole('combobox', { name: 'Organizations' }))
      fireEvent.click(await screen.findByRole('option', { name: 'Show all' }))
      await waitFor(() => expect(listed().at(-1)).not.toContain('organization='))
      await act(async () => answerLate())

      fireEvent.click(screen.getByRole('combobox', { name: 'Visibility' }))
      expect(await screen.findByRole('option', { name: 'Private (5)' })).toBeInTheDocument()
    })

    it('applies to the registered datasets alone', async () => {
      nav.search = 'visibility=private'
      setupDefaultMocks()
      render(<DatasetsManagePage />)
      await waitFor(() => expect(screen.getByText('population-data')).toBeInTheDocument())

      fireEvent.mouseDown(screen.getByRole('tab', { name: /^Deleted/ }))
      await waitFor(() => expect(listed().at(-1)).toContain('state=deleted'))
      expect(listed().at(-1)).not.toContain('private=')
      expect(screen.queryByRole('combobox', { name: 'Visibility' })).not.toBeInTheDocument()
      await waitFor(() =>
        expect(nav.replace).toHaveBeenLastCalledWith('/dashboard/datasets?category=deleted', {
          scroll: false,
        })
      )
    })

    it('opens an address kept from when private was a view of its own', async () => {
      nav.search = 'category=private&page=3'
      setupDefaultMocks(sampleItems, 100)
      render(<DatasetsManagePage />)
      await waitFor(() =>
        expect(nav.replace).toHaveBeenCalledWith('/dashboard/datasets?visibility=private&page=3', {
          scroll: false,
        })
      )
      expect(listed().at(-1)).toMatch(/private=true.*offset=40/)
    })
  })

  it('should show organization and tags in metadata row', async () => {
    setupDefaultMocks()
    render(<DatasetsManagePage />)

    await waitFor(() => {
      expect(screen.getByText('Tokyo')).toBeInTheDocument()
    })
    expect(screen.getByText('statistics, population')).toBeInTheDocument()
    expect(screen.getByText('Demographics')).toBeInTheDocument()
  })

  it('should show empty state when no datasets', async () => {
    setupDefaultMocks([], 0)
    render(<DatasetsManagePage />)

    await waitFor(() => {
      expect(screen.getByText('No datasets')).toBeInTheDocument()
    })
  })

  it('should show pagination when total > pageSize', async () => {
    setupDefaultMocks(sampleItems, 50)
    render(<DatasetsManagePage />)

    await waitFor(() => {
      expect(screen.getByText('1 / 3')).toBeInTheDocument()
    })
    expect(screen.getByText('Next')).toBeInTheDocument()
  })

  it('should not show pagination when total <= pageSize', async () => {
    setupDefaultMocks(sampleItems, 2)
    render(<DatasetsManagePage />)

    await waitFor(() => {
      expect(screen.getByText('population-data')).toBeInTheDocument()
    })
    expect(screen.queryByText('Next')).not.toBeInTheDocument()
  })

  it('should render filter bar with labels', async () => {
    setupDefaultMocks()
    render(<DatasetsManagePage />)

    await waitFor(() => {
      expect(screen.getByText('population-data')).toBeInTheDocument()
    })

    // Filter text inputs + select triggers
    const textboxes = screen.getAllByRole('textbox')
    expect(textboxes.length).toBe(2)
    const comboboxes = screen.getAllByRole('combobox')
    expect(comboboxes.length).toBe(3)
  })

  it('navigates to the edit page on row click', async () => {
    setupDefaultMocks()
    render(<DatasetsManagePage />)

    await waitFor(() => expect(screen.getByText('population-data')).toBeInTheDocument())
    fireEvent.click(screen.getByText('population-data'))
    expect(mockPush).toHaveBeenCalledWith('/dashboard/datasets/1')
  })

  it('opens the public page in a new tab without opening the editor', async () => {
    setupDefaultMocks()
    render(<DatasetsManagePage />)

    await waitFor(() => expect(screen.getByText('population-data')).toBeInTheDocument())
    const view = screen.getAllByRole('link', { name: 'View' })[0]
    expect(view).toHaveAttribute('href', '/dataset/population-data')
    expect(view).toHaveAttribute('target', '_blank')

    fireEvent.click(view)
    expect(mockPush).not.toHaveBeenCalled()
  })

  it('offers no public page for a deleted dataset', async () => {
    setupDefaultMocks()
    render(<DatasetsManagePage />)

    await waitFor(() => expect(screen.getByText('Deleted')).toBeInTheDocument())
    fireEvent.mouseDown(screen.getByRole('tab', { name: /^Deleted/ }))

    await waitFor(() => expect(screen.getByText('population-data')).toBeInTheDocument())
    expect(screen.queryByRole('link', { name: 'View' })).not.toBeInTheDocument()
    // Purged on its own page, or by the date shown here
    expect(screen.queryByRole('button', { name: /^Purge/ })).not.toBeInTheDocument()
    expect(screen.getByText('Automatic Purge')).toBeInTheDocument()
  })

  it('should offer only the organizations the viewer may write in as filters', async () => {
    setupDefaultMocks()
    render(<DatasetsManagePage />)

    await waitFor(() => {
      expect(screen.getByText('population-data')).toBeInTheDocument()
    })

    fireEvent.click(screen.getAllByRole('combobox')[0])

    // Tokyo is the viewer's as editor; Osaka is member-only, so filtering by it
    // could only ever come back empty
    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Tokyo' })).toBeInTheDocument()
    })
    expect(screen.queryByRole('option', { name: 'Osaka' })).not.toBeInTheDocument()
  })

  it('should show error state with retry button on fetch failure', async () => {
    vi.mocked(clientFetch).mockImplementation(async (path: string) => {
      if (path.includes('/users/me/organizations')) return mockFetchResponse({ items: [] })
      if (path.includes('/api/v1/groups')) {
        return mockFetchResponse({ items: [] })
      }
      return { ok: false, status: 500, json: async () => ({}) } as Response
    })
    render(<DatasetsManagePage />)

    await waitFor(() => {
      expect(screen.getByText('Failed to load data')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  describe('drafts tab', () => {
    const draftItems = [
      {
        id: 'd1',
        name: 'untitled-0123abcd',
        title: null,
        private: false,
        updated: '2026-07-01T00:00:00Z',
      },
      {
        id: 'd2',
        name: 'my-draft',
        title: 'My Draft',
        private: true,
        updated: '2026-07-02T00:00:00Z',
        formats: 'CSV,PDF',
      },
      // A draft whose deletion crashed mid-flight (ADR-039)
      {
        id: 'd3',
        name: 'stuck-draft',
        title: 'Stuck Draft',
        private: false,
        updated: '2026-07-03T00:00:00Z',
        state: 'purging',
      },
    ]

    function setupDraftMocks() {
      vi.mocked(clientFetch).mockImplementation(async (path: string, init?: RequestInit) => {
        if (path.includes('/users/me/organizations')) return mockFetchResponse({ items: [] })
        if (path.includes('/api/v1/groups')) return mockFetchResponse({ items: [] })
        if (init?.method === 'DELETE') return mockFetchResponse({})
        if (path.includes('state=draft'))
          return mockFetchResponse({ items: draftItems, total: draftItems.length })
        return mockFetchResponse({ items: sampleItems, total: sampleItems.length })
      })
    }

    async function openDraftsTab() {
      render(<DatasetsManagePage />)
      await waitFor(() => {
        expect(screen.getByText('Drafts')).toBeInTheDocument()
      })
      fireEvent.mouseDown(screen.getByRole('tab', { name: /^Drafts/ }))
      await waitFor(() => {
        expect(screen.getByText('My Draft')).toBeInTheDocument()
      })
    }

    it('should list drafts with untitled fallback and hidden placeholder name', async () => {
      setupDraftMocks()
      await openDraftsTab()

      expect(screen.getByText('Untitled')).toBeInTheDocument()
      expect(screen.queryByText('untitled-0123abcd')).not.toBeInTheDocument()
      expect(screen.getByText('my-draft')).toBeInTheDocument()
    })

    it('should carry the same columns as the other tabs, with draft for the visibility', async () => {
      setupDraftMocks()
      await openDraftsTab()

      const row = screen.getByText('my-draft').closest('tr')!
      expect(within(row).getByText('Draft')).toBeInTheDocument()
      expect(within(row).getByText('CSV')).toBeInTheDocument()
      expect(within(row).getByText('PDF')).toBeInTheDocument()
    })

    it('should not send unsupported filters to the draft listing', async () => {
      setupDraftMocks()
      await openDraftsTab()

      const draftCalls = vi
        .mocked(clientFetch)
        .mock.calls.map((c) => c[0] as string)
        .filter((u) => u.includes('state=draft'))
      expect(draftCalls.length).toBeGreaterThan(0)
      for (const url of draftCalls) {
        expect(url).not.toContain('my_org')
      }
    })

    it('keeps the category filter on the drafts', async () => {
      nav.search = 'category=drafts&group=demo'
      setupDraftMocks()
      render(<DatasetsManagePage />)
      await waitFor(() => expect(screen.getByText('My Draft')).toBeInTheDocument())
      expect(clientFetch).toHaveBeenCalledWith(
        expect.stringMatching(/state=draft&groups=demo.*offset=0/)
      )
      await waitFor(() =>
        expect(sessionStorage.getItem('kukan:dashboard-dataset-list')).toBe(
          '/dashboard/datasets?category=drafts&group=demo'
        )
      )
    })

    it('navigates to the draft edit page on row click', async () => {
      setupDraftMocks()
      await openDraftsTab()

      fireEvent.click(screen.getByText('My Draft'))
      expect(mockPush).toHaveBeenCalledWith('/dashboard/datasets/d2?state=draft')
    })

    it('flags purging drafts and does not make their row clickable', async () => {
      setupDraftMocks()
      await openDraftsTab()

      expect(screen.getByText('Deletion incomplete')).toBeInTheDocument()
      expect(screen.getByText('Retry Delete')).toBeInTheDocument()
      // A purging draft's row is not clickable — clicking it must not navigate
      fireEvent.click(screen.getByText('Stuck Draft'))
      expect(mockPush).not.toHaveBeenCalled()
      // An intact draft still navigates on row click
      fireEvent.click(screen.getByText('My Draft'))
      expect(mockPush).toHaveBeenCalledWith('/dashboard/datasets/d2?state=draft')
    })

    it('should retry deletion of a purging draft with a dedicated confirmation', async () => {
      setupDraftMocks()
      await openDraftsTab()

      fireEvent.click(screen.getByText('Retry Delete'))
      await waitFor(() => {
        expect(
          screen.getByText(
            'The previous deletion did not complete. Retrying will permanently delete this draft and all its resources.'
          )
        ).toBeInTheDocument()
      })
      fireEvent.click(screen.getByRole('button', { name: 'Purge Dataset' }))

      await waitFor(() => {
        expect(vi.mocked(clientFetch)).toHaveBeenCalledWith('/api/v1/packages/d3', {
          method: 'DELETE',
        })
      })
    })

    it('should delete a draft after confirmation', async () => {
      setupDraftMocks()
      await openDraftsTab()

      fireEvent.click(screen.getAllByText('Purge')[1])
      await waitFor(() => {
        expect(
          screen.getByText(
            'This draft and all its resources will be permanently deleted. This cannot be undone.'
          )
        ).toBeInTheDocument()
      })
      fireEvent.click(screen.getByRole('button', { name: 'Purge Dataset' }))

      await waitFor(() => {
        expect(vi.mocked(clientFetch)).toHaveBeenCalledWith('/api/v1/packages/d2', {
          method: 'DELETE',
        })
      })
    })
  })

  describe('filter debounce', () => {
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('should filter by name after debounce', async () => {
      setupDefaultMocks()
      render(<DatasetsManagePage />)

      await waitFor(() => {
        expect(screen.getByText('population-data')).toBeInTheDocument()
      })

      // Clear call history after initial load
      vi.mocked(clientFetch).mockClear()
      setupDefaultMocks()

      const nameInput = screen.getAllByRole('textbox')[0]
      fireEvent.change(nameInput, { target: { value: 'pop' } })

      // Before debounce — no new packages call
      const callsBefore = vi
        .mocked(clientFetch)
        .mock.calls.filter((c) => (c[0] as string).includes('/api/v1/packages'))
      expect(callsBefore).toHaveLength(0)

      // After debounce
      await act(async () => {
        vi.advanceTimersByTime(300)
      })

      await waitFor(() => {
        const packagesCall = vi
          .mocked(clientFetch)
          .mock.calls.find((c) => (c[0] as string).includes('/api/v1/packages'))
        expect(packagesCall).toBeDefined()
        expect(packagesCall![0]).toContain('name=pop')
      })
    })

    it('should filter by keyword after debounce', async () => {
      setupDefaultMocks()
      render(<DatasetsManagePage />)

      await waitFor(() => {
        expect(screen.getByText('population-data')).toBeInTheDocument()
      })

      vi.mocked(clientFetch).mockClear()
      setupDefaultMocks()

      const keywordInput = screen.getAllByRole('textbox')[1]
      fireEvent.change(keywordInput, { target: { value: 'budget' } })

      await act(async () => {
        vi.advanceTimersByTime(300)
      })

      await waitFor(() => {
        const packagesCall = vi
          .mocked(clientFetch)
          .mock.calls.find((c) => (c[0] as string).includes('/api/v1/packages'))
        expect(packagesCall).toBeDefined()
        expect(packagesCall![0]).toContain('q=budget')
      })
    })
  })
})
