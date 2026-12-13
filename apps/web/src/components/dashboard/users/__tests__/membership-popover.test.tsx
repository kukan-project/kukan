import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { clientFetch } from '@/lib/client-api'
import { MembershipPopover } from '../membership-popover'

vi.mock('@/lib/client-api', () => ({
  clientFetch: vi.fn(),
}))

const mockClientFetch = vi.mocked(clientFetch)

function respond(data: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => data } as Response
}

describe('MembershipPopover', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('says so, with nothing to open, for a user in nothing', () => {
    render(<MembershipPopover userId="u1" organizationCount={0} groupCount={0} />)

    expect(screen.getByText('None')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('fetches the memberships on opening and lists them with the role in each', async () => {
    mockClientFetch.mockResolvedValue(
      respond({
        organizations: [
          { id: 'o1', name: 'city-hall', title: 'City Hall', role: 'admin' },
          { id: 'o2', name: 'library', title: null, role: 'editor' },
        ],
        groups: [{ id: 'g1', name: 'transport', title: 'Transport', role: 'member' }],
      })
    )
    render(<MembershipPopover userId="u1" organizationCount={2} groupCount={1} />)

    expect(mockClientFetch).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Orgs (2) Categories (1)' }))

    expect(mockClientFetch).toHaveBeenCalledWith(
      '/api/v1/admin/users/u1/memberships',
      expect.anything()
    )
    const cityHall = await screen.findByRole('link', { name: 'City Hall' })
    expect(cityHall).toHaveAttribute('href', '/dashboard/organizations/city-hall/members')
    expect(cityHall.closest('li')).toHaveTextContent('Admin')
    // An organization without a title goes by its name
    expect(screen.getByRole('link', { name: 'library' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Transport' })).toHaveAttribute(
      'href',
      '/dashboard/groups/transport/members'
    )
  })

  it('says it could not fetch them', async () => {
    mockClientFetch.mockResolvedValue(respond({}, 500))
    render(<MembershipPopover userId="u1" organizationCount={1} groupCount={0} />)

    fireEvent.click(screen.getByRole('button'))

    expect(await screen.findByText(/failed/i)).toBeInTheDocument()
  })
})
