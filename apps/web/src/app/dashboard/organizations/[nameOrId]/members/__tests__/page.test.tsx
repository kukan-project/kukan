import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { clientFetch } from '@/lib/client-api'

vi.mock('@/lib/client-api', () => ({
  clientFetch: vi.fn(),
}))

const mockClientFetch = vi.mocked(clientFetch)

function jsonResponse(data: unknown, ok = true) {
  return { ok, json: async () => data } as Response
}

const members = [
  {
    id: 'm1',
    userId: 'u1',
    role: 'admin',
    userName: 'admin-user',
    email: 'admin@test.com',
    emailVerified: true,
    created: '2026-01-01',
  },
]

/** Routes the member list and the viewer's memberships, which decide whether
 *  the add/remove controls are offered */
function mockFetch(items: unknown[] = [], role: string | null = null) {
  mockClientFetch.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/v1/users/me/organizations')) {
      return jsonResponse({ items: role ? [{ id: 'o1', name: 'test-entity', role }] : [] })
    }
    if (url.endsWith('/members')) return jsonResponse({ items })
    // The page's own entity, whose ID the address does not carry
    return jsonResponse({ id: 'o1', name: 'test-entity', title: 'Test Entity' })
  })
}

import OrgMembersPage from '../page'

describe('OrgMembersPage', () => {
  beforeEach(() => {
    mockClientFetch.mockReset()
    mockFetch()
  })

  it('should render page heading', async () => {
    render(<OrgMembersPage />)
    // The display name, not what the address carries
    await waitFor(() => {
      expect(screen.getByText('Organization Members: Test Entity')).toBeInTheDocument()
    })
  })

  it('should display the members table with the admin controls', async () => {
    mockFetch(members, 'admin')
    render(<OrgMembersPage />)

    await waitFor(() => {
      expect(screen.getByText('admin-user')).toBeInTheDocument()
    })
    expect(screen.getByText('Add Member')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument()
  })

  it('should show empty state when no members', async () => {
    render(<OrgMembersPage />)
    await waitFor(() => {
      expect(screen.getByText('No members')).toBeInTheDocument()
    })
  })

  it('should show a non-admin member the list without the add and remove controls', async () => {
    // Reading the list needs any role, changing it needs admin
    mockFetch(members, 'editor')
    render(<OrgMembersPage />)

    await waitFor(() => {
      expect(screen.getByText('admin-user')).toBeInTheDocument()
    })
    expect(screen.queryByText('Add Member')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
  })

  it('should mark the candidates and members whose email is unverified, and no others', async () => {
    const unverified = { ...members[0], id: 'm2', userId: 'u2', userName: 'member-unverified' }
    mockFetch([...members, { ...unverified, emailVerified: false }], 'admin')
    const listed = mockClientFetch.getMockImplementation()!
    mockClientFetch.mockImplementation(async (url, init) =>
      String(url).startsWith('/api/v1/users?')
        ? jsonResponse({
            items: [
              { id: 'u3', name: 'found-verified', email: 'a@test.com', emailVerified: true },
              { id: 'u4', name: 'found-unverified', email: 'b@test.com', emailVerified: false },
            ],
          })
        : listed(url, init)
    )
    render(<OrgMembersPage />)

    const memberRow = (await screen.findByText('member-unverified')).closest('tr')
    expect(memberRow).toHaveTextContent('Email unverified')
    expect(screen.getByText('admin-user').closest('tr')).not.toHaveTextContent('Email unverified')

    fireEvent.change(screen.getByPlaceholderText('Search by username or email...'), {
      target: { value: 'found' },
    })
    const candidate = (await screen.findByText('found-unverified')).closest('button')
    expect(candidate).toHaveTextContent('Email unverified')
    expect(screen.getByText('found-verified').closest('button')).not.toHaveTextContent(
      'Email unverified'
    )
  })

  it('should add and remove members by the ID of what the heading names', async () => {
    mockFetch(members, 'admin')
    const route = mockClientFetch.getMockImplementation()!
    mockClientFetch.mockImplementation(async (url, init) =>
      url.startsWith('/api/v1/users?q=')
        ? jsonResponse({ items: [{ id: 'u2', name: 'new-user', email: 'new@test.com' }] })
        : route(url, init)
    )
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true)
    )
    render(<OrgMembersPage />)

    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'new-user' } })
    fireEvent.click(await screen.findByRole('button', { name: /new@test.com/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() =>
      expect(mockClientFetch).toHaveBeenCalledWith(
        '/api/v1/organizations/o1/members',
        expect.objectContaining({ method: 'POST' })
      )
    )

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() =>
      expect(mockClientFetch).toHaveBeenCalledWith('/api/v1/organizations/o1/members/u1', {
        method: 'DELETE',
      })
    )
    vi.unstubAllGlobals()
  })

  it('should say so when the address names nothing', async () => {
    mockClientFetch.mockImplementation(async (url) =>
      jsonResponse({ items: [] }, url.startsWith('/api/v1/users/me/'))
    )
    render(<OrgMembersPage />)

    expect(await screen.findByText('Not found')).toBeInTheDocument()
  })
})
