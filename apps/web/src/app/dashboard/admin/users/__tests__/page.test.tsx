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
// The sign-in settings have tests of their own; here they only take up room
vi.mock('@/components/dashboard/users/registration-card', () => ({
  RegistrationCard: () => <section>registration</section>,
}))
vi.mock('@/components/dashboard/users/sso-card', () => ({
  SsoCard: () => <section>sso</section>,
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
      mockFetchResponse({ total: 15, active: 12, sysadmin: 2, deleted: 3 })
    )
    mockUsePaginatedFetch.mockReturnValue(
      mockPaginatedFetch as ReturnType<typeof usePaginatedFetch>
    )
  })

  it('renders the page title', () => {
    render(<AdminUsersPage />)
    expect(screen.getByText('User Management')).toBeInTheDocument()
  })

  it('displays stats cards when data loads', async () => {
    render(<AdminUsersPage />)

    await waitFor(() => {
      expect(screen.getByText('2')).toBeInTheDocument() // sysadmin
    })
    // Regular users = active - sysadmin = 12 - 2 = 10
    expect(screen.getByText('10')).toBeInTheDocument()
    expect(screen.getByText('3')).toBeInTheDocument() // deleted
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
