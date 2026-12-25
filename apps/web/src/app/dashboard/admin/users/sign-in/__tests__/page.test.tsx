import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import AdminSignInPage from '../page'

// The card has tests of its own
vi.mock('@/components/dashboard/users/sso-card', () => ({
  SsoCard: () => <section>sso</section>,
}))

describe('AdminSignInPage', () => {
  it('holds the SSO settings, under the users, linking back to them', () => {
    render(<AdminSignInPage />)

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
      'User ManagementSign-in methods'
    )
    expect(screen.getByText('sso')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'User Management' })).toHaveAttribute(
      'href',
      '/dashboard/admin/users'
    )
  })
})
