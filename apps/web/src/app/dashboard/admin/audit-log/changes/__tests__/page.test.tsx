import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { AUDIT_ACTIONS, AUDIT_ENTITY_TYPES } from '@kukan/shared'
import { formatDateTime } from '@/components/date-time'
import { usePaginatedFetch } from '@/hooks/use-paginated-fetch'
import type { AuditLogItem } from '@/lib/audit-log'
import enMessages from '../../../../../../../messages/en.json'
import jaMessages from '../../../../../../../messages/ja.json'
import AdminAuditChangesPage from '../page'

const nav = vi.hoisted(() => ({ search: '' }))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.search),
}))
vi.mock('@/hooks/use-debounced-value', () => ({ useDebouncedValue: (v: unknown) => v }))
vi.mock('@/hooks/use-paginated-fetch', () => ({ usePaginatedFetch: vi.fn() }))

const mockUsePaginatedFetch = vi.mocked(usePaginatedFetch)
const lastUrl = () => new URL(mockUsePaginatedFetch.mock.calls.at(-1)![0], 'http://x')

const entry: AuditLogItem = {
  id: 1,
  entityType: 'package',
  entityId: 'p1',
  action: 'update',
  userId: 'u1',
  userName: 'taro',
  userEmail: 'taro@example.com',
  changes: {
    fields: ['title', 'ownerOrg', 'someNewField'],
    previousOwnerOrg: 'o1',
    ownerOrg: 'o2',
    authMethod: 'token',
  },
  names: { p1: 'Population', o1: 'City', o2: 'Ward' },
  createdAt: '2026-12-26T00:00:00Z',
}

function show(...items: AuditLogItem[]) {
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
  return render(<AdminAuditChangesPage />)
}
const row = () => within(screen.getAllByRole('row')[1])

describe('AdminAuditChangesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    nav.search = ''
  })

  it('shows who, how, what and which fields, names leading to those alone', () => {
    show(entry)

    expect(lastUrl().search).toBe('')
    expect(row().getByRole('link', { name: 'taro' })).toHaveAttribute(
      'href',
      '/dashboard/admin/audit-log/changes?user=taro'
    )
    expect(row().getByRole('link', { name: 'Population' })).toHaveAttribute(
      'href',
      '/dashboard/admin/audit-log/changes?target=p1'
    )
    expect(row().getByText('API token')).toBeInTheDocument()
    expect(row().getByText('Title, Organization, someNewField')).toBeInTheDocument()
    expect(row().getByText('City → Ward')).toBeInTheDocument()
  })

  it('names the target of a user entry', () => {
    show({ ...entry, entityType: 'user', changes: { userId: 'u2' }, names: { u2: 'jiro' } })
    expect(row().getByRole('link', { name: 'jiro' })).toHaveAttribute(
      'href',
      '/dashboard/admin/audit-log/changes?target=u2'
    )
  })

  it('gives a time kept in the entry in the zone of the viewer, not of the site', () => {
    // The mocked site is in Asia/Tokyo, so this tells the two apart on a host elsewhere, as CI is
    const publishedAt = '2026-12-26T00:00:00Z'
    show({ ...entry, entityType: 'announcement', changes: { publishedAt } })
    expect(row().getByText(formatDateTime(publishedAt, 'en'))).toBeInTheDocument()
  })

  it('shows a reason as it was written, whatever it says', () => {
    show(
      { ...entry, entityType: 'resource_version', changes: { reason: 'o1' } },
      { ...entry, id: 2, entityType: 'resource_version', changes: { reason: '__proto__' } }
    )
    expect(screen.getByText('o1')).toBeInTheDocument()
    expect(screen.getByText('__proto__')).toBeInTheDocument()
  })

  it('puts roles in words, before and after', () => {
    const changes = { userId: 'u2', previousRole: 'user', role: 'sysadmin' }
    show({ ...entry, entityType: 'user', changes })
    expect(row().getByText('Regular user → System administrator')).toBeInTheDocument()
  })

  it('shows the id of what has no name any more', () => {
    show({ ...entry, names: {} })
    expect(row().getByRole('link', { name: 'p1' })).toBeInTheDocument()
  })

  it('names what was purged by what its row kept, once', () => {
    show({ ...entry, action: 'purge', changes: { purgedName: 'Old survey' }, names: {} })
    expect(row().getByRole('link', { name: 'Old survey' })).toHaveAttribute(
      'href',
      '/dashboard/admin/audit-log/changes?target=p1'
    )
    expect(row().getAllByText(/Old survey|purgedName/)).toHaveLength(1)
  })

  it("shows a named webhook endpoint's host too, as only that says where it sends", () => {
    const changes = { label: 'Chat', host: 'hooks.example.com', urlChanged: true }
    show({ ...entry, entityType: 'webhook_endpoint', changes, names: {} })
    expect(row().getByText('hooks.example.com')).toBeInTheDocument()
    expect(row().getByText('Chat')).toBeInTheDocument()
  })

  it('names a purged target in its filter too', () => {
    nav.search = 'target=p1'
    const purged = { ...entry, action: 'purge' as const, changes: { purgedName: 'Old survey' } }
    show({ ...entry, id: 2, names: {} }, { ...purged, names: {} })
    expect(screen.getByText('Target: Old survey')).toBeInTheDocument()
  })

  it('tells what the site did itself from a purged user', () => {
    const nobody = { ...entry, userId: null, userName: null, userEmail: null }
    show({ ...nobody, changes: { authMethod: 'system' } }, { ...nobody, id: 2, changes: null })

    expect(screen.getByText('Automatic')).toBeInTheDocument()
    expect(screen.getByText('Purged user')).toBeInTheDocument()
  })

  it('keeps one filter of the address when the other is cleared', () => {
    nav.search = 'user=taro&target=p1'
    show(entry)

    expect(lastUrl().searchParams.get('user')).toBe('taro')
    expect(lastUrl().searchParams.get('target')).toBe('p1')
    expect(screen.getByText('Target: Population')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Clear the filter by person' })).toHaveAttribute(
      'href',
      '/dashboard/admin/audit-log/changes?target=p1'
    )
    expect(screen.getByRole('link', { name: 'Clear the target filter' })).toHaveAttribute(
      'href',
      '/dashboard/admin/audit-log/changes?user=taro'
    )
  })

  it('asks for what is typed, and whole days with the last one included', () => {
    show()
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-12-01' } })
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-12-31' } })
    fireEvent.change(screen.getByPlaceholderText(/Search by/), { target: { value: 'ta' } })
    fireEvent.change(screen.getByPlaceholderText(/Target ID/), { target: { value: ' pkg ' } })

    const { searchParams } = lastUrl()
    expect(searchParams.get('from')).toBe(new Date(2026, 11, 1).toISOString())
    expect(searchParams.get('to')).toBe(new Date(2027, 0, 1).toISOString())
    expect(searchParams.get('q')).toBe('ta')
    expect(searchParams.get('target')).toBe('pkg')
  })

  it('has words for every type and action, in both languages', () => {
    for (const { dashboard } of [enMessages, jaMessages]) {
      expect(Object.keys(dashboard.auditLog.entity).sort()).toEqual([...AUDIT_ENTITY_TYPES].sort())
      expect(Object.keys(dashboard.auditLog.action).sort()).toEqual([...AUDIT_ACTIONS].sort())
    }
  })
})
