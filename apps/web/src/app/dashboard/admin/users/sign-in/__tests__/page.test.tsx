import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import AdminSignInPage from '../page'

// The cards have tests of their own
vi.mock('@/components/dashboard/users/registration-card', () => ({
  RegistrationCard: () => <section>registration</section>,
}))
vi.mock('@/components/dashboard/users/sso-card', () => ({
  SsoCard: () => <section>sso</section>,
}))

describe('AdminSignInPage', () => {
  it('holds the registration and SSO settings, under the users, linking back to them', () => {
    render(<AdminSignInPage />)

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
      'User ManagementSign-in methods'
    )
    expect(screen.getByText('registration')).toBeInTheDocument()
    expect(screen.getByText('sso')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'User Management' })).toHaveAttribute(
      'href',
      '/dashboard/admin/users'
    )
  })
})
