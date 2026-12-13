import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { clientFetch } from '@/lib/client-api'
import { SignInSummary } from '../sign-in-summary'

vi.mock('@/lib/client-api', () => ({
  clientFetch: vi.fn(),
}))

const mockClientFetch = vi.mocked(clientFetch)

function respond(data: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => data } as Response
}

describe('SignInSummary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('says how people sign in and whether they may register', async () => {
    mockClientFetch.mockResolvedValue(
      respond({
        registrationEnabled: false,
        ssoSignIn: { providerId: 'oidc-1', label: 'Corporate IdP' },
        passwordSignIn: 'sysadmins',
      })
    )
    render(<SignInSummary />)

    expect(
      await screen.findByText('Sign-in: Password (sysadmins only), SSO (Corporate IdP)')
    ).toBeInTheDocument()
    expect(screen.getByText('Self-registration: off')).toBeInTheDocument()
  })

  it('names only the password without an IdP', async () => {
    mockClientFetch.mockResolvedValue(
      respond({ registrationEnabled: true, ssoSignIn: null, passwordSignIn: 'everyone' })
    )
    render(<SignInSummary />)

    expect(await screen.findByText('Sign-in: Password')).toBeInTheDocument()
    expect(screen.getByText('Self-registration: allowed')).toBeInTheDocument()
  })

  it('still leads to the settings when they cannot be read', async () => {
    mockClientFetch.mockResolvedValue(respond({}, 500))
    render(<SignInSummary />)

    expect(screen.getByRole('link', { name: 'Change sign-in methods' })).toHaveAttribute(
      'href',
      '/dashboard/admin/users/sign-in'
    )
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.queryByText(/Self-registration/)).not.toBeInTheDocument()
  })
})
