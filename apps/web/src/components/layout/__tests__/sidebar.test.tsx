import { afterEach, describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Sidebar } from '../sidebar'

const mockUseUser = vi.fn()
const nav = vi.hoisted(() => ({ pathname: '/' }))

vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
}))

vi.mock('@/components/dashboard/user-provider', () => ({
  useUser: () => mockUseUser(),
}))

describe('Sidebar', () => {
  it('should render standard nav items', () => {
    mockUseUser.mockReturnValue({ sysadmin: false })
    render(<Sidebar />)
    expect(screen.getByText('Dashboard')).toBeInTheDocument()
    expect(screen.getByText('Dataset Management')).toBeInTheDocument()
    expect(screen.getByText('Organization Management')).toBeInTheDocument()
    expect(screen.getByText('Category Management')).toBeInTheDocument()
  })

  it('should show admin section for sysadmin', () => {
    mockUseUser.mockReturnValue({ sysadmin: true })
    render(<Sidebar />)
    expect(screen.getByText('System Admin')).toBeInTheDocument()
    expect(screen.getByText('Users')).toBeInTheDocument()
    expect(screen.getByText('Resource Processing')).toBeInTheDocument()
    expect(screen.getByText('Background Job Status')).toBeInTheDocument()
    expect(screen.getByText('Audit log')).toBeInTheDocument()
    expect(screen.getByText('Health Check')).toBeInTheDocument()
    expect(screen.getByText('Index Management')).toBeInTheDocument()
    expect(screen.getByText('AI Management')).toBeInTheDocument()
    expect(screen.getByText('Access Analytics')).toBeInTheDocument()
    expect(screen.getByText('Site Management')).toBeInTheDocument()
  })

  it('should hide admin section for non-sysadmin', () => {
    mockUseUser.mockReturnValue({ sysadmin: false })
    render(<Sidebar />)
    expect(screen.queryByText('System Admin')).not.toBeInTheDocument()
    expect(screen.queryByText('Users')).not.toBeInTheDocument()
  })

  it('should render nav links with correct hrefs', () => {
    mockUseUser.mockReturnValue({ sysadmin: false })
    render(<Sidebar />)
    expect(screen.getByText('Dashboard').closest('a')).toHaveAttribute('href', '/dashboard')
    expect(screen.getByText('Dataset Management').closest('a')).toHaveAttribute(
      'href',
      '/dashboard/datasets'
    )
  })

  it('should render admin links with correct hrefs', () => {
    mockUseUser.mockReturnValue({ sysadmin: true })
    render(<Sidebar />)
    expect(screen.getByText('Users').closest('a')).toHaveAttribute('href', '/dashboard/admin/users')
    expect(screen.getByText('Resource Processing').closest('a')).toHaveAttribute(
      'href',
      '/dashboard/admin/jobs'
    )
    expect(screen.getByText('Background Job Status').closest('a')).toHaveAttribute(
      'href',
      '/dashboard/admin/queue'
    )
    expect(screen.getByText('AI Management').closest('a')).toHaveAttribute(
      'href',
      '/dashboard/admin/ai'
    )
  })

  it('gives every link an icon, hidden from screen readers', () => {
    mockUseUser.mockReturnValue({ sysadmin: true })
    render(<Sidebar />)
    const links = screen.getAllByRole('link')
    expect(links).toHaveLength(14)
    for (const link of links) {
      expect(link.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    }
  })

  it('lists the admin pages by what they are for: people, status, rebuilding, then settings', () => {
    mockUseUser.mockReturnValue({ sysadmin: true })
    render(<Sidebar />)
    const admin = screen
      .getAllByRole('link')
      .map((link) => link.getAttribute('href'))
      .filter((href) => href?.startsWith('/dashboard/admin/'))
    expect(admin).toEqual([
      '/dashboard/admin/users',
      '/dashboard/admin/announcements',
      '/dashboard/admin/audit-log',
      '/dashboard/admin/health',
      '/dashboard/admin/jobs',
      '/dashboard/admin/queue',
      '/dashboard/admin/analytics',
      '/dashboard/admin/search',
      '/dashboard/admin/ai',
      '/dashboard/admin/site',
    ])
  })

  it('marks a page under another as the current one, not the page above it', () => {
    mockUseUser.mockReturnValue({ sysadmin: true })
    nav.pathname = '/dashboard/admin/users/sign-in'
    render(<Sidebar />)

    expect(screen.getByRole('link', { name: 'Sign-in methods' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    expect(screen.getByRole('link', { name: 'Users' })).not.toHaveAttribute('aria-current')
    nav.pathname = '/'
  })

  it('lists what the audit log is made of, marking the one open', () => {
    mockUseUser.mockReturnValue({ sysadmin: true })
    nav.pathname = '/dashboard/admin/audit-log/sign-in'
    render(<Sidebar />)

    expect(screen.getByRole('link', { name: 'Sign-in activity' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    expect(screen.getByRole('link', { name: 'Changes' })).not.toHaveAttribute('aria-current')
    expect(screen.getByRole('link', { name: 'Audit log' })).not.toHaveAttribute('aria-current')
    nav.pathname = '/'
  })

  it('lists what the health check is made of, marking the one open', () => {
    mockUseUser.mockReturnValue({ sysadmin: true })
    nav.pathname = '/dashboard/admin/health/malware'
    render(<Sidebar />)

    expect(screen.getByRole('link', { name: 'Malware scan' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    expect(screen.getByRole('link', { name: 'Broken links' })).toHaveAttribute(
      'href',
      '/dashboard/admin/health/urls'
    )
    expect(screen.getByRole('link', { name: 'Health Check' })).not.toHaveAttribute('aria-current')
    nav.pathname = '/'
  })

  it('lists the pages under one only while it is open', () => {
    mockUseUser.mockReturnValue({ sysadmin: true })
    nav.pathname = '/dashboard/admin/health'
    const { unmount } = render(<Sidebar />)
    expect(screen.queryByRole('link', { name: 'Sign-in methods' })).not.toBeInTheDocument()
    unmount()

    nav.pathname = '/dashboard/admin/users'
    render(<Sidebar />)
    expect(screen.getByRole('link', { name: 'Sign-in methods' })).toHaveAttribute(
      'href',
      '/dashboard/admin/users/sign-in'
    )
    nav.pathname = '/'
  })

  it('marks the page above when it is the one open', () => {
    mockUseUser.mockReturnValue({ sysadmin: true })
    nav.pathname = '/dashboard/admin/users'
    render(<Sidebar />)

    expect(screen.getByRole('link', { name: 'Users' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: 'Sign-in methods' })).not.toHaveAttribute(
      'aria-current'
    )
    nav.pathname = '/'
  })

  describe('inside the dataset editor', () => {
    afterEach(() => {
      nav.pathname = '/'
    })

    it.each(['/dashboard/datasets/pkg-1', '/dashboard/datasets/pkg-1/resources/r1'])(
      'gives way to the dataset contents at %s',
      (pathname) => {
        // The editor puts the dataset's own list where this sidebar would be (ADR-072)
        nav.pathname = pathname
        mockUseUser.mockReturnValue({ sysadmin: false })
        const { container } = render(<Sidebar />)
        expect(container).toBeEmptyDOMElement()
      }
    )

    it.each(['/dashboard/datasets', '/dashboard/datasets/new'])('stays at %s', (pathname) => {
      nav.pathname = pathname
      mockUseUser.mockReturnValue({ sysadmin: false })
      render(<Sidebar />)
      expect(screen.getByText('Dataset Management')).toBeInTheDocument()
    })
  })
})
