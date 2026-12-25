import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const { mockSignInEmail, mockSignInSso, siteSettings } = vi.hoisted(() => ({
  mockSignInEmail: vi.fn(),
  mockSignInSso: vi.fn(),
  siteSettings: {
    registrationEnabled: true,
    loading: false,
    ssoSignIn: null as { providerId: string; label: string } | null,
    passwordSignIn: 'everyone' as 'everyone' | 'sysadmins',
  },
}))

vi.mock('@/lib/auth-client', () => ({
  signIn: { email: mockSignInEmail, sso: mockSignInSso },
}))

vi.mock('@/hooks/use-site-settings', () => ({
  useSiteSettings: () => siteSettings,
}))

import SignInPage from '../sign-in/page'

describe('SignInPage', () => {
  beforeEach(() => {
    mockSignInEmail.mockReset()
    mockSignInSso.mockReset()
    siteSettings.ssoSignIn = null
    siteSettings.passwordSignIn = 'everyone'
    window.history.replaceState(null, '', '/auth/sign-in')
  })

  it('keeps the password form behind a link when only sysadmins use it', () => {
    siteSettings.ssoSignIn = { providerId: 'oidc', label: 'Contoso' }
    siteSettings.passwordSignIn = 'sysadmins'
    render(<SignInPage />)
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /as an administrator/ }))

    expect(screen.getByLabelText('Password')).toBeInTheDocument()
  })

  it('offers no SSO button on a site without an IdP', () => {
    render(<SignInPage />)
    expect(screen.queryByRole('button', { name: /Sign in with/ })).not.toBeInTheDocument()
  })

  it('starts SSO with the site provider, returning to the dashboard', async () => {
    siteSettings.ssoSignIn = { providerId: 'oidc', label: 'Contoso' }
    mockSignInSso.mockResolvedValue({ error: null })

    render(<SignInPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Contoso' }))

    await waitFor(() => {
      expect(mockSignInSso).toHaveBeenCalledWith({
        providerId: 'oidc',
        callbackURL: `${window.location.origin}/dashboard`,
        errorCallbackURL: `${window.location.origin}/auth/sign-in`,
      })
    })
  })

  it('says why when the SSO callback came back refusing an existing email', async () => {
    window.history.replaceState(null, '', '/auth/sign-in?error=SSO_LINK_REQUIRED')

    render(<SignInPage />)

    expect(
      await screen.findByText(
        'An account with this email already exists. Ask an administrator to link it to SSO.'
      )
    ).toBeInTheDocument()
  })

  it('should render sign-in form', () => {
    render(<SignInPage />)
    expect(screen.getAllByText('Sign In').length).toBeGreaterThan(0)
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.getByLabelText('Password')).toBeInTheDocument()
  })

  it('keeps the password out of the URL when submitted before the scripts run', () => {
    render(<SignInPage />)
    expect(screen.getByLabelText('Password').closest('form')).toHaveAttribute('method', 'post')
  })

  it('should link to creating the first user while there is none', () => {
    render(<SignInPage />)
    expect(screen.getByText('Create the first administrator')).toBeInTheDocument()
  })

  it('should show validation errors for empty submission', async () => {
    render(<SignInPage />)

    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))

    await waitFor(() => {
      expect(screen.getByText('Please enter a valid email address')).toBeInTheDocument()
    })
    // The error message is wired to the input via aria-describedby
    expect(screen.getByLabelText('Email')).toHaveAccessibleDescription(
      'Please enter a valid email address'
    )
  })

  it('should call signIn.email on valid submission', async () => {
    mockSignInEmail.mockResolvedValue({ error: null })

    render(<SignInPage />)

    fireEvent.change(screen.getByLabelText('Email'), {
      target: { value: 'user@example.com' },
    })
    fireEvent.change(screen.getByLabelText('Password'), {
      target: { value: 'password123' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))

    await waitFor(() => {
      expect(mockSignInEmail).toHaveBeenCalledWith({
        email: 'user@example.com',
        password: 'password123',
      })
    })
  })

  it('should show error message on failed sign-in', async () => {
    mockSignInEmail.mockResolvedValue({ error: { message: 'Invalid' } })

    render(<SignInPage />)

    fireEvent.change(screen.getByLabelText('Email'), {
      target: { value: 'user@example.com' },
    })
    fireEvent.change(screen.getByLabelText('Password'), {
      target: { value: 'password123' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))

    await waitFor(() => {
      expect(screen.getByText('Invalid email or password')).toBeInTheDocument()
    })
  })
})
