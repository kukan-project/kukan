import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { SIGN_IN_FAILURE_REASONS } from '@kukan/shared'
import { usePaginatedFetch } from '@/hooks/use-paginated-fetch'
import enMessages from '../../../../../../../messages/en.json'
import jaMessages from '../../../../../../../messages/ja.json'
import AdminSignInLogPage from '../page'

const nav = vi.hoisted(() => ({ search: '' }))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.search),
}))
vi.mock('@/hooks/use-debounced-value', () => ({ useDebouncedValue: (v: unknown) => v }))
vi.mock('@/hooks/use-paginated-fetch', () => ({ usePaginatedFetch: vi.fn() }))

const mockUsePaginatedFetch = vi.mocked(usePaginatedFetch)
const lastUrl = () => new URL(mockUsePaginatedFetch.mock.calls.at(-1)![0], 'http://x')

const entry = {
  id: 1,
  event: 'sign-in-failed',
  method: 'password',
  reason: 'wrong-password',
  userId: 'u1',
  userName: 'taro',
  userEmail: 'taro@example.com',
  ipAddress: '198.51.100.7',
  userAgent: 'TestBrowser/1.0',
  createdAt: '2026-12-26T00:00:00Z',
}

function show(items: unknown[]) {
  mockUsePaginatedFetch.mockReturnValue({
    items,
    loading: false,
    error: null,
    fetchPage: vi.fn(),
    refresh: vi.fn(),
    offset: 0,
    attemptedOffset: 0,
    total: items.length,
    pageSize: 20,
    totalPages: 1,
    currentPage: 1,
  } as ReturnType<typeof usePaginatedFetch>)
  return render(<AdminSignInLogPage />)
}

describe('AdminSignInLogPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    nav.search = ''
  })

  it('shows who, how, why and from where, the name leading to that user alone', () => {
    show([entry])

    expect(lastUrl().search).toBe('')
    expect(screen.getByRole('link', { name: 'taro' })).toHaveAttribute(
      'href',
      '/dashboard/admin/users/sign-in-log?user=taro'
    )
    expect(screen.getByText('Failed sign-in')).toBeInTheDocument()
    expect(screen.getByText('Wrong password, or none is set')).toBeInTheDocument()
    expect(screen.getByText('198.51.100.7')).toBeInTheDocument()
  })

  it('tells an address that is nobody’s from a purged user', () => {
    const nobody = { ...entry, userId: null, userName: null, userEmail: null }
    show([
      { ...nobody, reason: 'unknown-user' },
      { ...nobody, id: 2, event: 'sign-in', reason: null },
    ])

    expect(screen.getByText('No such user')).toBeInTheDocument()
    expect(screen.getByText('Purged user')).toBeInTheDocument()
  })

  it('opens on the user the address names, in place of the search', () => {
    nav.search = 'user=taro'
    show([entry])

    expect(lastUrl().searchParams.get('user')).toBe('taro')
    expect(screen.getByText('User: taro')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Clear the user filter' })).toHaveAttribute(
      'href',
      '/dashboard/admin/users/sign-in-log'
    )
    expect(screen.queryByPlaceholderText(/Search by/)).not.toBeInTheDocument()
  })

  it('asks for whole days of the viewer, the last one included', () => {
    show([])
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-12-01' } })
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-12-31' } })
    fireEvent.change(screen.getByPlaceholderText(/Search by/), { target: { value: 'ta' } })

    const { searchParams } = lastUrl()
    expect(searchParams.get('from')).toBe(new Date(2026, 11, 1).toISOString())
    expect(searchParams.get('to')).toBe(new Date(2027, 0, 1).toISOString())
    expect(searchParams.get('q')).toBe('ta')
  })

  it('has words for every reason, in both languages', () => {
    for (const messages of [enMessages, jaMessages]) {
      expect(Object.keys(messages.dashboard.signInLog.reason).sort()).toEqual(
        [...SIGN_IN_FAILURE_REASONS].sort()
      )
    }
  })
})
