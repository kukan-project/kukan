import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { clientFetch } from '@/lib/client-api'
import { usePaginatedFetch } from '@/hooks/use-paginated-fetch'
import AdminUsersPage from '../page'

vi.mock('@/lib/client-api', () => ({
  clientFetch: vi.fn(),
}))

vi.mock('@/components/dashboard/user-provider', () => ({
  useUser: () => ({ id: 'u1', name: 'admin', email: 'admin@test.com', sysadmin: true }),
}))

vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))

const mockPaginatedFetch = {
  items: [] as unknown[],
  loading: false,
  error: null as Error | null,
  fetchPage: vi.fn(),
  refresh: vi.fn(),
  offset: 0,
  attemptedOffset: 0,
  total: 0,
  pageSize: 20,
  totalPages: 0,
  currentPage: 1,
}
// The summary has tests of its own, and its fetch would take the stats' answer
vi.mock('@/components/dashboard/users/sign-in-summary', () => ({
  SignInSummary: () => <p>sign-in summary</p>,
}))
vi.mock('@/hooks/use-paginated-fetch', () => ({
  usePaginatedFetch: vi.fn(() => mockPaginatedFetch),
}))

const mockClientFetch = vi.mocked(clientFetch)
const mockUsePaginatedFetch = vi.mocked(usePaginatedFetch)

function mockFetchResponse(data: unknown) {
  return { ok: true, json: async () => data } as Response
}

describe('AdminUsersPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockPaginatedFetch.items = []
    mockPaginatedFetch.loading = false
    mockPaginatedFetch.error = null
    mockPaginatedFetch.total = 0
    mockClientFetch.mockResolvedValue(
      mockFetchResponse({ all: 15, sysadmin: 2, user: 13, deleted: 3 })
    )
    mockUsePaginatedFetch.mockReturnValue(
      mockPaginatedFetch as ReturnType<typeof usePaginatedFetch>
    )
  })

  it('renders the page title', () => {
    render(<AdminUsersPage />)
    expect(screen.getByText('User Management')).toBeInTheDocument()
  })

  it('counts each view on its tab, and the deleted by the checkbox', async () => {
    render(<AdminUsersPage />)

    const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(`^${name}`) })
    await waitFor(() => expect(tab('All')).toHaveTextContent('15'))
    expect(tab('Sysadmins')).toHaveTextContent('2')
    expect(tab('Regular users')).toHaveTextContent('13')
    expect(screen.getByText('Include deleted (3)')).toBeInTheDocument()
  })

  it('lists the view of the tab chosen', async () => {
    render(<AdminUsersPage />)
    const listUrl = () => mockUsePaginatedFetch.mock.lastCall?.[0]

    expect(listUrl()).toBe('/api/v1/admin/users?sortOrder=desc')
    fireEvent.mouseDown(screen.getByRole('tab', { name: /^Sysadmins/ }))
    await waitFor(() => expect(listUrl()).toContain('role=sysadmin'))
    fireEvent.mouseDown(screen.getByRole('tab', { name: /^Regular users/ }))
    await waitFor(() => expect(listUrl()).toContain('role=user'))
    fireEvent.mouseDown(screen.getByRole('tab', { name: /^All/ }))
    await waitFor(() => expect(listUrl()).not.toContain('role='))
  })

  it('takes in deleted users, in the list and in the counts, when asked', async () => {
    render(<AdminUsersPage />)

    fireEvent.click(screen.getByRole('checkbox'))

    await waitFor(() =>
      expect(mockUsePaginatedFetch.mock.lastCall?.[0]).toContain('includeDeleted=true')
    )
    expect(mockClientFetch).toHaveBeenLastCalledWith(
      '/api/v1/admin/users/stats?includeDeleted=true'
    )
  })

  it('sorts by the column clicked, turning it round on a second click', async () => {
    // The headers show only over a list with someone in it
    mockPaginatedFetch.items = [{ id: 'u2', name: 'john-doe', email: 'j@example.com' }] as never
    mockPaginatedFetch.total = 1
    render(<AdminUsersPage />)
    const listUrl = () => mockUsePaginatedFetch.mock.lastCall?.[0]

    fireEvent.click(screen.getByRole('button', { name: 'User' }))
    await waitFor(() => expect(listUrl()).toContain('orderBy=name&sortOrder=asc'))
    fireEvent.click(screen.getByRole('button', { name: 'User' }))
    await waitFor(() => expect(listUrl()).toContain('orderBy=name&sortOrder=desc'))
  })

  it('opens the editor from the row, but not from the memberships cell', () => {
    mockPaginatedFetch.items = [
      {
        id: 'u5',
        name: 'saburo',
        email: 'saburo@example.com',
        displayName: null,
        role: 'user',
        state: 'active',
        createdAt: '2026-12-01',
        organizationCount: 0,
        groupCount: 0,
      },
    ] as never
    mockPaginatedFetch.total = 1
    render(<AdminUsersPage />)

    fireEvent.click(screen.getByText('None'))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'saburo' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    // And from there to what the log has of them alone
    expect(
      within(screen.getByRole('dialog')).getByRole('link', { name: /sign-in audit log/ })
    ).toHaveAttribute('href', expect.stringMatching(/\/audit-log\/sign-in\?user=.+/))
  })

  it('marks a user whose email is unverified, in the list and where the role is changed', () => {
    const base = {
      displayName: null,
      role: 'user',
      state: 'active',
      createdAt: '2026-12-01T00:00:00Z',
      hasPassword: true,
      ssoLinked: false,
    }
    mockPaginatedFetch.items = [
      { ...base, id: 'u10', name: 'hachiro', email: 'hachiro@example.com', emailVerified: false },
      { ...base, id: 'u11', name: 'kuro', email: 'kuro@example.com', emailVerified: true },
    ] as never
    mockPaginatedFetch.total = 2
    render(<AdminUsersPage />)

    const unverified = screen.getByText('hachiro').closest('tr')!
    const verified = screen.getByText('kuro').closest('tr')!
    expect(within(unverified).getByText('Email unverified')).toBeInTheDocument()
    expect(within(verified).queryByText('Email unverified')).not.toBeInTheDocument()

    fireEvent.click(screen.getByText('hachiro'))
    expect(within(screen.getByRole('dialog')).getByText(/^Email unverified:/)).toBeInTheDocument()
  })

  it('says how each user signs in', () => {
    mockPaginatedFetch.items = [
      {
        id: 'u3',
        name: 'hanako',
        email: 'hanako@example.com',
        displayName: null,
        role: 'user',
        state: 'active',
        createdAt: '2026-12-01T00:00:00Z',
        hasPassword: true,
        ssoLinked: true,
      },
    ] as never
    mockPaginatedFetch.total = 1
    render(<AdminUsersPage />)

    const row = screen.getByText('hanako').closest('tr')!
    expect(within(row).getByText('Password')).toBeInTheDocument()
    expect(within(row).getByText('SSO')).toBeInTheDocument()
  })

  it('filters by SSO only while the site signs in through an IdP', async () => {
    const withSso = async (ssoSignIn: unknown) => {
      mockClientFetch.mockImplementation(async (url) =>
        mockFetchResponse(
          String(url).startsWith('/api/v1/site/settings')
            ? { passwordSignIn: 'everyone', ssoSignIn }
            : { all: 0, sysadmin: 0, user: 0, deleted: 0 }
        )
      )
      const view = render(<AdminUsersPage />)
      await waitFor(() =>
        expect(screen.getByRole('radiogroup', { name: 'Password sign-in' })).toBeInTheDocument()
      )
      return view
    }

    mockPaginatedFetch.items = [
      {
        id: 'u8',
        name: 'rokuro',
        email: 'rokuro@example.com',
        displayName: null,
        role: 'user',
        state: 'active',
        createdAt: '2026-12-01',
        hasPassword: false,
        ssoLinked: true,
      },
    ] as never
    mockPaginatedFetch.total = 1
    const off = await withSso(null)
    // Once the settings are in, as the struck-out link shows
    await waitFor(() => expect(screen.getByText('SSO')).toHaveClass('line-through'))
    expect(screen.queryByRole('radiogroup', { name: 'SSO link' })).not.toBeInTheDocument()
    off.unmount()

    await withSso({ providerId: 'entra', label: 'Entra ID' })
    expect(await screen.findByRole('radiogroup', { name: 'SSO link' })).toBeInTheDocument()
  })

  it('offers to link SSO only while an IdP is saved, on or off', async () => {
    const withIdp = async (provider: unknown) => {
      mockClientFetch.mockImplementation(async (url) =>
        mockFetchResponse(
          String(url).startsWith('/api/v1/admin/sso')
            ? { provider }
            : { all: 1, sysadmin: 0, user: 1, deleted: 0 }
        )
      )
      return render(<AdminUsersPage />)
    }
    mockPaginatedFetch.items = [
      {
        id: 'u9',
        name: 'shichiro',
        email: 'shichiro@example.com',
        displayName: null,
        role: 'user',
        state: 'active',
        createdAt: '2026-12-01',
        hasPassword: true,
        ssoLinked: false,
      },
    ] as never
    mockPaginatedFetch.total = 1

    const none = await withIdp(null)
    await waitFor(() =>
      expect(mockClientFetch.mock.calls.some(([url]) => url === '/api/v1/admin/sso')).toBe(true)
    )
    expect(screen.queryByTitle('SSO link')).not.toBeInTheDocument()
    none.unmount()

    await withIdp({ enabled: false })
    expect(await screen.findByTitle('SSO link')).toBeInTheDocument()
  })

  it('strikes out a credential the site does not take now', async () => {
    mockClientFetch.mockImplementation(async (url) =>
      mockFetchResponse(
        String(url).startsWith('/api/v1/site/settings')
          ? { passwordSignIn: 'sysadmins', ssoSignIn: null }
          : { all: 1, sysadmin: 0, user: 1, deleted: 0 }
      )
    )
    mockPaginatedFetch.items = [
      {
        id: 'u6',
        name: 'shiro',
        email: 'shiro@example.com',
        displayName: null,
        role: 'user',
        state: 'active',
        createdAt: '2026-12-01',
        hasPassword: true,
        ssoLinked: true,
      },
    ] as never
    mockPaginatedFetch.total = 1
    render(<AdminUsersPage />)

    const row = screen.getByText('shiro').closest('tr')!
    await waitFor(() => expect(within(row).getByText('Password')).toHaveClass('line-through'))
    expect(within(row).getByText('SSO')).toHaveClass('line-through')
  })

  it('strikes out the credentials of a deleted user', () => {
    mockPaginatedFetch.items = [
      {
        id: 'u7',
        name: 'goro',
        email: 'goro@example.com',
        displayName: null,
        role: 'user',
        state: 'deleted',
        createdAt: '2026-12-01',
        hasPassword: true,
        ssoLinked: true,
      },
    ] as never
    mockPaginatedFetch.total = 1
    render(<AdminUsersPage />)

    const row = screen.getByText('goro').closest('tr')!
    expect(within(row).getByText('Password')).toHaveClass('line-through')
    expect(within(row).getByText('SSO')).toHaveClass('line-through')
  })

  it('shows who has a reservation waiting', () => {
    mockPaginatedFetch.items = [
      {
        id: 'u4',
        name: 'jiro',
        email: 'jiro@example.org',
        displayName: null,
        role: 'user',
        state: 'active',
        createdAt: '2026-12-01',
        ssoReservedEmail: 'jiro@corp.example.org',
      },
    ] as never
    mockPaginatedFetch.total = 1
    render(<AdminUsersPage />)

    expect(
      within(screen.getByText('jiro').closest('tr')!).getByText('Reserved')
    ).toBeInTheDocument()
  })

  it('displays table items when data loads', () => {
    mockPaginatedFetch.items = [
      {
        id: 'u2',
        name: 'john-doe',
        email: 'john@example.com',
        displayName: 'John Doe',
        role: 'user',
        state: 'active',
        createdAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'u3',
        name: 'jane-admin',
        email: 'jane@example.com',
        displayName: null,
        role: 'sysadmin',
        state: 'active',
        createdAt: '2026-01-02T00:00:00Z',
      },
    ]
    mockPaginatedFetch.total = 2

    render(<AdminUsersPage />)

    expect(screen.getByText('john-doe')).toBeInTheDocument()
    expect(screen.getByText('john@example.com')).toBeInTheDocument()
    expect(screen.getByText('John Doe')).toBeInTheDocument()
    expect(screen.getByText('jane-admin')).toBeInTheDocument()
    expect(screen.getByText('jane@example.com')).toBeInTheDocument()
  })

  it('shows loading state', () => {
    mockPaginatedFetch.loading = true
    mockPaginatedFetch.items = []

    render(<AdminUsersPage />)

    expect(screen.getByText('Loading...')).toBeInTheDocument()
  })

  it('shows error state with retry button', () => {
    mockPaginatedFetch.error = new Error('fail')

    render(<AdminUsersPage />)

    expect(screen.getByText('Failed to load data')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('shows create user button', () => {
    render(<AdminUsersPage />)
    expect(screen.getByText('Create User')).toBeInTheDocument()
  })

  it('resets the password of another active user, but offers no reset for oneself', async () => {
    mockPaginatedFetch.items = [
      {
        id: 'u1',
        name: 'admin',
        email: 'admin@test.com',
        displayName: null,
        role: 'sysadmin',
        state: 'active',
        createdAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'u2',
        name: 'john-doe',
        email: 'john@example.com',
        displayName: null,
        role: 'user',
        state: 'active',
        createdAt: '2026-01-02T00:00:00Z',
      },
    ]
    mockPaginatedFetch.total = 2
    render(<AdminUsersPage />)

    const resetButtons = screen.getAllByTitle('Reset password')
    expect(resetButtons).toHaveLength(1)
    fireEvent.click(resetButtons[0])
    fireEvent.change(await screen.findByLabelText('New password'), {
      target: { value: 'harbor-lantern-quiet-42' },
    })
    mockClientFetch.mockResolvedValueOnce(mockFetchResponse({ success: true }))
    fireEvent.click(screen.getByRole('button', { name: 'Reset password' }))

    await waitFor(() =>
      expect(mockClientFetch).toHaveBeenCalledWith('/api/v1/admin/users/u2/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ newPassword: 'harbor-lantern-quiet-42' }),
      })
    )
  })
})
