import { useRef, useState } from 'react'
import { useFetch } from '@/hooks/use-fetch'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { clientFetch } from '@/lib/client-api'
import { DatasetEditorProvider } from '@/components/dashboard/dataset/dataset-editor-context'

vi.mock('@/lib/client-api', () => ({
  clientFetch: vi.fn(),
}))

// Override the setup.ts navigation mock: these tests need to control the
// ?state= query and observe router.push
const nav = vi.hoisted(() => ({
  router: { push: vi.fn(), back: vi.fn() },
  search: '',
}))
vi.mock('next/navigation', () => ({
  useRouter: () => nav.router,
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(nav.search),
  useParams: () => ({ nameOrId: 'test-entity' }),
}))

// The viewer the dashboard layout hands down; an editor in the package's org
// unless a test says otherwise
const viewer = vi.hoisted(() => ({ id: 'user-1', sysadmin: false }))
vi.mock('@/components/dashboard/user-provider', () => ({
  useUser: () => viewer,
}))

vi.mock('@/components/dashboard/dataset/dataset-form', () => ({
  // Publishing now happens inside the form ("Save & Publish") — surface the
  // onPublished callback so the page-level flow can be exercised, the target
  // the form sends to, and the suggest.processing flag for the AI-suggest gating tests
  DatasetForm: ({
    nameOrId,
    defaultValues,
    onSaved,
    onPublished,
    suggest,
  }: {
    nameOrId?: string
    defaultValues?: { title?: string; private?: boolean }
    onSaved?: () => void
    onPublished?: (saved: { title: string; private: boolean }) => void
    suggest?: { processing?: boolean }
  }) => (
    <div data-testid="dataset-form" data-target={nameOrId}>
      DatasetForm
      <span data-testid="form-defaults">
        {defaultValues?.title} {String(defaultValues?.private)}
      </span>
      {suggest && <span data-testid="suggest-processing">{String(suggest.processing)}</span>}
      {onSaved && (
        <button type="button" onClick={onSaved}>
          MockSaved
        </button>
      )}
      {onPublished && (
        <button type="button" onClick={() => onPublished({ title: 'As published', private: true })}>
          MockPublish
        </button>
      )}
    </div>
  ),
}))

// Reads the trash by itself; its own test covers it
vi.mock('@/components/dashboard/dataset/resource-trash-card', () => ({
  ResourceTrashCard: () => null,
}))

// Every `resources` array the list is handed, in order, so a test can ask
// whether the page kept handing down the same one
vi.mock('@/components/dashboard/delete-confirm-dialog', () => ({
  DeleteConfirmDialog: ({ onConfirm }: { onConfirm: () => void }) => (
    <div data-testid="delete-confirm-dialog">
      DeleteConfirmDialog
      <button type="button" onClick={onConfirm}>
        MockConfirmDelete
      </button>
    </div>
  ),
}))

const mockClientFetch = vi.mocked(clientFetch)

function jsonResponse(data: unknown, ok = true) {
  return { ok, json: async () => data } as Response
}

const samplePackage = {
  id: 'pkg-1',
  name: 'test-dataset',
  title: 'Test Dataset',
  notes: 'A test dataset',
  private: false,
  state: 'active',
  ownerOrg: 'org-1',
  licenseId: 'cc-by',
  resources: [{ id: 'r1', name: 'Resource 1', format: 'csv' }],
  tags: [{ id: 't1', name: 'tag1' }],
}

const sampleDraft = {
  ...samplePackage,
  state: 'draft',
}

const sampleOrgs = {
  items: [
    { id: 'org-1', name: 'org-one', title: 'Org One', role: 'editor' },
    { id: 'org-2', name: 'org-two', title: 'Org Two', role: 'editor' },
  ],
}

import EditDatasetPage from '../page'

/**
 * The editor around the page. The resource list lives in its left column now;
 * these buttons stand in for what the page hears from it — the list read the
 * dataset back, or an upload started or ended.
 */
function EditorHarness({ children }: { children: React.ReactNode }) {
  const [uploading, setUploading] = useState(false)
  const reloader = useRef<(() => Promise<boolean>) | null>(null)
  // The editor reads the memberships; the page takes them from it
  const { data: orgs } = useFetch<{ items: { id: string; name: string; role?: string }[] }>(
    '/api/v1/users/me/organizations'
  )
  return (
    <DatasetEditorProvider
      value={{
        pkg: null,
        mark: () => 0,
        publish: () => {},
        reload: () => {},
        canEdit: true,
        readOnly: false,
        organizations: orgs?.items ?? null,
        setPageReloader: (fn) => {
          reloader.current = fn
        },
        uploading,
        setPageUnsaved: () => {},
      }}
    >
      <button type="button" onClick={() => reloader.current?.()}>
        MockSettle
      </button>
      <button type="button" onClick={() => setUploading(true)}>
        MockUploadStart
      </button>
      <button type="button" onClick={() => setUploading(false)}>
        MockUploadEnd
      </button>
      {children}
    </DatasetEditorProvider>
  )
}

/** Open the page by name with this query: the hook mock and the address bar
 *  (which the page rewrites with history.replaceState) both see it */
function openWith(search: string) {
  nav.search = search
  window.history.replaceState(null, '', `/dashboard/datasets/test-entity?${search}`)
}

function addressBar() {
  return window.location.pathname + window.location.search
}

describe('EditDatasetPage', () => {
  beforeEach(() => {
    mockClientFetch.mockReset()
    nav.router.push.mockReset()
    openWith('')
    viewer.sysadmin = false
  })

  it('should render page title', () => {
    mockClientFetch.mockResolvedValue(jsonResponse({}))
    render(<EditDatasetPage />, { wrapper: EditorHarness })
    expect(screen.getByText('Edit Dataset')).toBeInTheDocument()
  })

  it('should show loading state initially', () => {
    mockClientFetch.mockReturnValue(new Promise(() => {}))
    render(<EditDatasetPage />, { wrapper: EditorHarness })
    expect(screen.getByText('Loading...')).toBeInTheDocument()
  })

  it('should fetch dataset and organizations on mount', async () => {
    mockClientFetch.mockImplementation(async (path: string) =>
      jsonResponse(path.includes('/users/me/organizations') ? sampleOrgs : samplePackage)
    )
    render(<EditDatasetPage />, { wrapper: EditorHarness })

    await waitFor(() => {
      expect(mockClientFetch).toHaveBeenCalledWith('/api/v1/packages/test-entity')
      // Org options come through useFetch, which passes an abort signal
      expect(mockClientFetch).toHaveBeenCalledWith(
        '/api/v1/users/me/organizations',
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      )
    })
  })

  it('should render DatasetForm after data loads, leaving the resources to the left list', async () => {
    mockClientFetch.mockImplementation(async (path: string) =>
      jsonResponse(path.includes('/users/me/organizations') ? sampleOrgs : samplePackage)
    )
    render(<EditDatasetPage />, { wrapper: EditorHarness })

    await waitFor(() => {
      expect(screen.getByTestId('dataset-form')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('resource-list')).not.toBeInTheDocument()
  })

  it('should link to the public page in a new tab', async () => {
    mockClientFetch.mockImplementation(async (path: string) =>
      jsonResponse(path.includes('/users/me/organizations') ? sampleOrgs : samplePackage)
    )
    render(<EditDatasetPage />, { wrapper: EditorHarness })

    const view = await screen.findByRole('link', { name: 'View' })
    expect(view).toHaveAttribute('href', '/dataset/test-dataset')
    expect(view).toHaveAttribute('target', '_blank')
  })

  it('should offer no public page for a draft', async () => {
    mockClientFetch.mockImplementation(async (path: string) =>
      jsonResponse(path.includes('/users/me/organizations') ? sampleOrgs : sampleDraft)
    )
    render(<EditDatasetPage />, { wrapper: EditorHarness })

    await waitFor(() => expect(screen.getByTestId('dataset-form')).toBeInTheDocument())
    expect(screen.queryByRole('link', { name: 'View' })).not.toBeInTheDocument()
  })

  it('should have delete button', async () => {
    mockClientFetch.mockImplementation(async (path: string) =>
      jsonResponse(path.includes('/users/me/organizations') ? sampleOrgs : samplePackage)
    )
    render(<EditDatasetPage />, { wrapper: EditorHarness })

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Delete This Dataset' })).toBeInTheDocument()
    })
  })

  it('should show not found when dataset fetch fails', async () => {
    mockClientFetch.mockImplementation(async (path: string) => {
      if (path.includes('/users/me/organizations')) return jsonResponse(sampleOrgs)
      return jsonResponse(null, false)
    })
    render(<EditDatasetPage />, { wrapper: EditorHarness })

    await waitFor(() => {
      expect(screen.getByText('Dataset not found')).toBeInTheDocument()
    })
  })

  describe('who may edit', () => {
    const memberOnly = {
      items: [{ id: 'org-1', name: 'org-one', title: 'Org One', role: 'member' }],
    }

    it('should refuse a member of the organization, who can read but not write', async () => {
      mockClientFetch.mockImplementation(async (path: string) =>
        jsonResponse(path.includes('/users/me/organizations') ? memberOnly : samplePackage)
      )
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(
          screen.getByText(/You do not have permission to edit this dataset/)
        ).toBeInTheDocument()
      })
      expect(screen.queryByTestId('dataset-form')).not.toBeInTheDocument()
      expect(screen.queryByTestId('resource-list')).not.toBeInTheDocument()
    })

    it('should let the creator edit their draft without a role in the organization', async () => {
      mockClientFetch.mockImplementation(async (path: string) =>
        jsonResponse(
          path.includes('/users/me/organizations')
            ? memberOnly
            : { ...sampleDraft, creatorUserId: 'user-1' }
        )
      )
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => expect(screen.getByTestId('dataset-form')).toBeInTheDocument())
    })

    it('should let a sysadmin edit without belonging to the organization', async () => {
      viewer.sysadmin = true
      mockClientFetch.mockImplementation(async (path: string) =>
        jsonResponse(path.includes('/users/me/organizations') ? { items: [] } : samplePackage)
      )
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => expect(screen.getByTestId('dataset-form')).toBeInTheDocument())
    })
  })

  it('should retry as draft when the active fetch fails', async () => {
    mockClientFetch.mockImplementation(async (path: string) => {
      if (path.includes('/users/me/organizations')) return jsonResponse(sampleOrgs)
      if (path.includes('state=draft')) return jsonResponse(sampleDraft)
      return jsonResponse(null, false)
    })
    render(<EditDatasetPage />, { wrapper: EditorHarness })

    await waitFor(() => {
      expect(screen.getByTestId('dataset-form')).toBeInTheDocument()
    })
    expect(mockClientFetch).toHaveBeenCalledWith('/api/v1/packages/test-entity?state=draft')
  })

  describe('deleted package', () => {
    function mockDeletedFetch(pkg = { ...samplePackage, state: 'deleted' }) {
      openWith('state=deleted')
      mockClientFetch.mockImplementation(async (path: string) => {
        if (path.includes('/users/me/organizations')) return jsonResponse(sampleOrgs)
        return jsonResponse(pkg)
      })
    }

    it('should open for an admin whose organization was deleted along with it', async () => {
      // /users/me/organizations lists active organizations only, so the deleted
      // one is missing — the view must not depend on finding it there
      openWith('state=deleted')
      mockClientFetch.mockImplementation(async (path: string) =>
        jsonResponse(
          path.includes('/users/me/organizations')
            ? { items: [] }
            : { ...samplePackage, state: 'deleted' }
        )
      )
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Restore Dataset' })).toBeInTheDocument()
      })
    })

    it('should offer the purge to an admin and not to an editor, who may still restore', async () => {
      mockDeletedFetch()
      const { unmount } = render(<EditDatasetPage />, { wrapper: EditorHarness })
      expect(await screen.findByRole('button', { name: 'Restore Dataset' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Purge Dataset' })).not.toBeInTheDocument()
      unmount()

      mockClientFetch.mockImplementation(async (path: string) =>
        jsonResponse(
          path.includes('/users/me/organizations')
            ? { items: [{ ...sampleOrgs.items[0], role: 'admin' }] }
            : { ...samplePackage, state: 'deleted' }
        )
      )
      render(<EditDatasetPage />, { wrapper: EditorHarness })
      expect(await screen.findByRole('button', { name: 'Purge Dataset' })).toBeInTheDocument()
    })

    it('should restore with the visibility it was deleted with by default', async () => {
      mockDeletedFetch()
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Restore Dataset' })).toBeInTheDocument()
      })
      fireEvent.click(screen.getByRole('button', { name: 'Restore Dataset' }))

      await waitFor(() => {
        expect(mockClientFetch).toHaveBeenCalledWith('/api/v1/packages/pkg-1/restore', {
          method: 'POST',
        })
      })
    })

    it('should restore off the site when asked to', async () => {
      mockDeletedFetch()
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(screen.getByLabelText(/Restore as private/)).toBeInTheDocument()
      })
      fireEvent.click(screen.getByLabelText(/Restore as private/))
      fireEvent.click(screen.getByRole('button', { name: 'Restore Dataset' }))

      await waitFor(() => {
        expect(mockClientFetch).toHaveBeenCalledWith('/api/v1/packages/pkg-1/restore', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ private: true }),
        })
      })
    })

    it('should not offer the choice for a dataset that was already private', async () => {
      mockDeletedFetch({ ...samplePackage, state: 'deleted', private: true })
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Restore Dataset' })).toBeInTheDocument()
      })
      expect(screen.queryByLabelText(/Restore as private/)).not.toBeInTheDocument()
    })
  })

  describe('draft package', () => {
    function mockDraftFetch(draft: typeof sampleDraft) {
      mockClientFetch.mockImplementation(async (path: string, init?: RequestInit) => {
        if (path.includes('/users/me/organizations')) return jsonResponse(sampleOrgs)
        if (init?.method === 'POST') return jsonResponse({ ...draft, state: 'active' })
        return jsonResponse(draft)
      })
    }

    it('should show the draft badge and hand the publish callback to the form', async () => {
      mockDraftFetch(sampleDraft)
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(screen.getByText('Draft')).toBeInTheDocument()
      })
      expect(screen.getByRole('button', { name: 'MockPublish' })).toBeInTheDocument()
    })

    it('should not hand the publish callback to the form for an active package', async () => {
      mockClientFetch.mockImplementation(async (path: string) => {
        if (path.includes('/users/me/organizations')) return jsonResponse(sampleOrgs)
        return jsonResponse(samplePackage)
      })
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(screen.getByTestId('dataset-form')).toBeInTheDocument()
      })
      expect(screen.queryByRole('button', { name: 'MockPublish' })).not.toBeInTheDocument()
    })

    it('should show the success link and drop ?state=draft when the form publishes', async () => {
      openWith('state=draft')
      mockDraftFetch(sampleDraft)
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'MockPublish' })).toBeInTheDocument()
      })
      fireEvent.click(screen.getByRole('button', { name: 'MockPublish' }))

      await waitFor(() => {
        expect(screen.getByRole('status')).toHaveTextContent('Dataset published.')
      })
      expect(screen.getByRole('link', { name: 'View public page' })).toHaveAttribute(
        'href',
        '/dataset/test-dataset'
      )
      expect(addressBar()).toBe('/dashboard/datasets/pkg-1')
    })

    it('starts the active form from what was published, not from what was loaded', async () => {
      openWith('state=draft')
      mockDraftFetch(sampleDraft)
      render(<EditDatasetPage />, { wrapper: EditorHarness })
      const publish = await screen.findByRole('button', { name: 'MockPublish' })
      // The read back has yet to answer when the form remounts
      mockClientFetch.mockImplementation(() => new Promise(() => {}))
      fireEvent.click(publish)

      await waitFor(() =>
        expect(screen.getByTestId('form-defaults')).toHaveTextContent('As published true')
      )
    })

    it('should fall back to active when ?state=draft 404s and offer a resync', async () => {
      // Publish committed on the server, but the page was reloaded with the
      // stale ?state=draft URL (e.g. after a publish-time search-sync failure)
      openWith('state=draft')
      mockClientFetch.mockImplementation(async (path: string) => {
        if (path.includes('/users/me/organizations')) return jsonResponse(sampleOrgs)
        if (path.includes('state=draft')) return jsonResponse(null, false)
        return jsonResponse(samplePackage)
      })
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(
          screen.getByText('Publishing has completed. Syncing to search may have failed.')
        ).toBeInTheDocument()
      })
      expect(mockClientFetch).toHaveBeenCalledWith('/api/v1/packages/test-entity')
      expect(addressBar()).toBe('/dashboard/datasets/pkg-1')
      // The package is active: no publish entry in the form, but the resync banner
      expect(screen.queryByRole('button', { name: 'MockPublish' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Retry sync' })).toBeEnabled()
    })

    it('should re-run publish from the resync banner and clear it on success', async () => {
      openWith('state=draft')
      mockClientFetch.mockImplementation(async (path: string, init?: RequestInit) => {
        if (path.includes('/users/me/organizations')) return jsonResponse(sampleOrgs)
        if (init?.method === 'POST') return jsonResponse(samplePackage)
        if (path.includes('state=draft')) return jsonResponse(null, false)
        return jsonResponse(samplePackage)
      })
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Retry sync' })).toBeEnabled()
      })
      fireEvent.click(screen.getByRole('button', { name: 'Retry sync' }))

      await waitFor(() => {
        expect(mockClientFetch).toHaveBeenCalledWith('/api/v1/packages/pkg-1/publish', {
          method: 'POST',
        })
      })
      await waitFor(() => {
        expect(screen.getByRole('status')).toHaveTextContent('Dataset published.')
      })
      expect(
        screen.queryByText('Publishing has completed. Syncing to search may have failed.')
      ).not.toBeInTheDocument()
    })

    it('should not resurrect the sync warning from a stale draft refetch after publish', async () => {
      openWith('state=draft')
      let publishedNow = false
      mockClientFetch.mockImplementation(async (path: string, init?: RequestInit) => {
        if (path.includes('/users/me/organizations')) return jsonResponse(sampleOrgs)
        if (init?.method === 'POST') {
          publishedNow = true
          return jsonResponse({ ...sampleDraft, state: 'active' })
        }
        if (path.includes('state=draft'))
          return publishedNow ? jsonResponse(null, false) : jsonResponse(sampleDraft)
        return jsonResponse(samplePackage)
      })
      render(<EditDatasetPage />, { wrapper: EditorHarness })
      fireEvent.click(await screen.findByRole('button', { name: 'MockPublish' }))
      await waitFor(() => {
        expect(screen.getByRole('status')).toHaveTextContent('Dataset published.')
      })

      // A refetch scheduled before publish fires with the stale ?state=draft
      // closure (the test router never updates the search params)
      fireEvent.click(screen.getByText('MockSettle'))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(
        screen.queryByText('Publishing has completed. Syncing to search may have failed.')
      ).not.toBeInTheDocument()
    })

    it('should show draft delete wording', async () => {
      mockDraftFetch(sampleDraft)
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Delete Draft' })).toBeInTheDocument()
      })
      expect(
        screen.getByText(
          'This draft and all its resources will be permanently deleted. This cannot be undone.'
        )
      ).toBeInTheDocument()
    })
  })

  describe('opened by a name that a save then changes', () => {
    // The URL's `test-entity` stops resolving once the rename lands. Only a
    // draft's name is editable here; an active package must not depend on it either
    function mockRenamableFetch(pkg: typeof samplePackage) {
      const server = { renamed: false }
      mockClientFetch.mockImplementation(async (path: string) => {
        if (path.includes('/users/me/organizations')) return jsonResponse(sampleOrgs)
        if (path.startsWith('/api/v1/packages/test-entity'))
          return server.renamed ? jsonResponse(null, false) : jsonResponse(pkg)
        if (path.startsWith('/api/v1/packages/pkg-1'))
          return jsonResponse(server.renamed ? { ...pkg, name: 'renamed', title: 'Renamed' } : pkg)
        return jsonResponse(null, false)
      })
      return server
    }

    const kinds = [
      ['a draft', sampleDraft],
      ['an active package', samplePackage],
    ] as const

    it.each(kinds)('should have the form send to the id for %s', async (_label, pkg) => {
      mockRenamableFetch(pkg)
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(screen.getByTestId('dataset-form')).toHaveAttribute('data-target', 'pkg-1')
      })
    })

    it('should refetch a draft by its id', async () => {
      const server = mockRenamableFetch(sampleDraft)
      render(<EditDatasetPage />, { wrapper: EditorHarness })
      await screen.findByRole('button', { name: 'MockSaved' })
      server.renamed = true
      mockClientFetch.mockClear()
      fireEvent.click(screen.getByRole('button', { name: 'MockSaved' }))

      await waitFor(() => {
        expect(mockClientFetch).toHaveBeenCalledWith('/api/v1/packages/pkg-1')
      })
      expect(mockClientFetch).not.toHaveBeenCalledWith(
        expect.stringContaining('/api/v1/packages/test-entity')
      )
      expect(screen.getByTestId('dataset-form')).toBeInTheDocument()
    })

    it.each(kinds)('should delete %s by its id', async (_label, pkg) => {
      const server = mockRenamableFetch(pkg)
      render(<EditDatasetPage />, { wrapper: EditorHarness })
      await screen.findByTestId('dataset-form')
      server.renamed = true

      fireEvent.click(screen.getByRole('button', { name: 'MockConfirmDelete' }))

      await waitFor(() => {
        expect(mockClientFetch).toHaveBeenCalledWith('/api/v1/packages/pkg-1', {
          method: 'DELETE',
        })
      })
      await waitFor(() => expect(nav.router.push).toHaveBeenCalledWith('/dashboard/datasets'))
    })
  })

  describe('AI-suggest nudge gating (ADR-040)', () => {
    const nudgeText = /Resource processing finished/

    // Path-keyed mock: the package response is re-evaluated on every refetch
    function mockPackageFetch(pkg: () => unknown) {
      const counter = { pkg: 0 }
      mockClientFetch.mockImplementation(async (path: string) => {
        if (path.includes('/users/me/organizations')) return jsonResponse(sampleOrgs)
        if (path.includes('/site/settings')) return jsonResponse({ metadataSuggestEnabled: true })
        counter.pkg++
        return jsonResponse(pkg())
      })
      return counter
    }

    it('should not nudge when the page loads with everything already settled', async () => {
      mockPackageFetch(() => ({
        ...samplePackage,
        resources: [{ id: 'r1', name: 'r1', pipelineStatus: 'complete' }],
      }))
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(screen.getByTestId('suggest-processing')).toHaveTextContent('false')
      })
      expect(screen.queryByText(nudgeText)).not.toBeInTheDocument()
    })

    it('should nudge only after every pipeline settled', async () => {
      let resources = [
        { id: 'r1', name: 'r1', pipelineStatus: 'complete' },
        { id: 'r2', name: 'r2', pipelineStatus: 'processing' },
      ]
      const counter = mockPackageFetch(() => ({ ...samplePackage, resources }))
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(screen.getByTestId('suggest-processing')).toHaveTextContent('true')
      })

      // First pipeline settles while the second is still running — no nudge
      fireEvent.click(screen.getByText('MockSettle'))
      await waitFor(() => {
        expect(counter.pkg).toBe(2)
      })
      expect(screen.queryByText(nudgeText)).not.toBeInTheDocument()

      resources = [
        { id: 'r1', name: 'r1', pipelineStatus: 'complete' },
        { id: 'r2', name: 'r2', pipelineStatus: 'complete' },
      ]
      fireEvent.click(screen.getByText('MockSettle'))
      await waitFor(() => {
        expect(screen.getByText(nudgeText)).toBeInTheDocument()
      })
      expect(screen.getByTestId('suggest-processing')).toHaveTextContent('false')
    })

    it('should nudge when a settle ended in error but another resource completed', async () => {
      let resources = [
        { id: 'r1', name: 'r1', pipelineStatus: 'complete' },
        { id: 'r2', name: 'r2', pipelineStatus: 'processing' },
      ]
      mockPackageFetch(() => ({ ...samplePackage, resources }))
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(screen.getByTestId('suggest-processing')).toHaveTextContent('true')
      })

      resources = [
        { id: 'r1', name: 'r1', pipelineStatus: 'complete' },
        { id: 'r2', name: 'r2', pipelineStatus: 'error' },
      ]
      fireEvent.click(screen.getByText('MockSettle'))
      await waitFor(() => {
        expect(screen.getByText(nudgeText)).toBeInTheDocument()
      })
    })

    it('should not nudge when processing settled with errors only', async () => {
      // Without a complete resource the manual button stays disabled too, so
      // an invitation would have no working entry point
      let resources = [{ id: 'r1', name: 'r1', pipelineStatus: 'processing' }]
      mockPackageFetch(() => ({ ...samplePackage, resources }))
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(screen.getByTestId('suggest-processing')).toHaveTextContent('true')
      })

      resources = [{ id: 'r1', name: 'r1', pipelineStatus: 'error' }]
      fireEvent.click(screen.getByText('MockSettle'))
      await waitFor(() => {
        expect(screen.getByTestId('suggest-processing')).toHaveTextContent('false')
      })
      expect(screen.queryByText(nudgeText)).not.toBeInTheDocument()
    })

    it('should ignore a stale refetch that resolves after a newer one', async () => {
      const pkgWith = (status: string) => ({
        ...samplePackage,
        resources: [{ id: 'r1', name: 'r1', pipelineStatus: status }],
      })
      const pending: Array<(data: unknown) => void> = []
      mockClientFetch.mockImplementation(async (path: string) => {
        if (path.includes('/users/me/organizations')) return jsonResponse(sampleOrgs)
        if (path.includes('/site/settings')) return jsonResponse({ metadataSuggestEnabled: true })
        return new Promise<Response>((resolve) => {
          pending.push((data) => resolve(jsonResponse(data)))
        })
      })
      render(<EditDatasetPage />, { wrapper: EditorHarness })
      await waitFor(() => expect(pending).toHaveLength(1))
      pending[0](pkgWith('processing'))
      await waitFor(() => {
        expect(screen.getByTestId('suggest-processing')).toHaveTextContent('true')
      })

      // Two overlapping refetches; the newer resolves first with a running
      // pipeline, then the older tries to roll it back to complete
      fireEvent.click(screen.getByText('MockSettle'))
      fireEvent.click(screen.getByText('MockSettle'))
      await waitFor(() => expect(pending).toHaveLength(3))
      pending[2](pkgWith('queued'))
      pending[1](pkgWith('complete'))

      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(screen.getByTestId('suggest-processing')).toHaveTextContent('true')
      expect(screen.queryByText(nudgeText)).not.toBeInTheDocument()
    })

    it('should close the gate after publish until the re-run pipelines settle', async () => {
      // Publish re-enqueues every url resource's pipeline before responding
      mockPackageFetch(() => ({
        ...samplePackage,
        state: 'draft',
        resources: [
          { id: 'r1', name: 'r1', url: 'https://example.com/a.csv', pipelineStatus: 'complete' },
        ],
      }))
      render(<EditDatasetPage />, { wrapper: EditorHarness })
      await waitFor(() => {
        expect(screen.getByTestId('suggest-processing')).toHaveTextContent('false')
      })

      fireEvent.click(screen.getByRole('button', { name: 'MockPublish' }))
      await waitFor(() => {
        expect(screen.getByTestId('suggest-processing')).toHaveTextContent('true')
      })
    })

    it('should retract a shown nudge when new work starts', async () => {
      // A lingering invitation could otherwise open the dialog (via the
      // open signal) and suggest without the resources still processing
      mockPackageFetch(() => ({
        ...samplePackage,
        resources: [{ id: 'r1', name: 'r1', pipelineStatus: 'complete' }],
      }))
      render(<EditDatasetPage />, { wrapper: EditorHarness })
      await waitFor(() => {
        expect(screen.getByTestId('dataset-form')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByText('MockUploadStart'))
      fireEvent.click(screen.getByText('MockUploadEnd'))
      await waitFor(() => {
        expect(screen.getByText(nudgeText)).toBeInTheDocument()
      })

      fireEvent.click(screen.getByText('MockUploadStart'))
      await waitFor(() => {
        expect(screen.queryByText(nudgeText)).not.toBeInTheDocument()
      })

      fireEvent.click(screen.getByText('MockUploadEnd'))
      await waitFor(() => {
        expect(screen.getByText(nudgeText)).toBeInTheDocument()
      })
    })

    it('should hold the nudge while an upload is still in flight', async () => {
      mockPackageFetch(() => ({
        ...samplePackage,
        resources: [{ id: 'r1', name: 'r1', pipelineStatus: 'complete' }],
      }))
      render(<EditDatasetPage />, { wrapper: EditorHarness })

      await waitFor(() => {
        expect(screen.getByTestId('suggest-processing')).toHaveTextContent('false')
      })

      fireEvent.click(screen.getByText('MockUploadStart'))
      await waitFor(() => {
        expect(screen.getByTestId('suggest-processing')).toHaveTextContent('true')
      })
      expect(screen.queryByText(nudgeText)).not.toBeInTheDocument()

      fireEvent.click(screen.getByText('MockUploadEnd'))
      await waitFor(() => {
        expect(screen.getByText(nudgeText)).toBeInTheDocument()
      })
    })
  })
})
