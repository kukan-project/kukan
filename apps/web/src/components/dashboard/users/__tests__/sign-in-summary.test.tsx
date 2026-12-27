import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { clientFetch } from '@/lib/client-api'
import { useSiteSettings } from '@/hooks/use-site-settings'
import { SignInSummary } from '../sign-in-summary'

vi.mock('@/lib/client-api', () => ({
  clientFetch: vi.fn(),
}))

const mockClientFetch = vi.mocked(clientFetch)

function respond(data: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => data } as Response
}

/** The users page, as far as this line goes: it reads the settings and hands them on */
function Page() {
  return <SignInSummary site={useSiteSettings()} />
}

describe('SignInSummary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('says how people sign in', async () => {
    mockClientFetch.mockResolvedValue(
      respond({
        ssoSignIn: { providerId: 'oidc-1', label: 'Corporate IdP' },
        passwordSignIn: 'sysadmins',
      })
    )
    render(<Page />)

    expect(
      await screen.findByText('Sign-in: Password (sysadmins only), SSO (Corporate IdP)')
    ).toBeInTheDocument()
  })

  it('names only the password without an IdP', async () => {
    mockClientFetch.mockResolvedValue(respond({ ssoSignIn: null, passwordSignIn: 'everyone' }))
    render(<Page />)

    expect(await screen.findByText('Sign-in: Password')).toBeInTheDocument()
  })

  it('still leads to the settings when they cannot be read', async () => {
    mockClientFetch.mockResolvedValue(respond({}, 500))
    render(<Page />)

    expect(screen.getByRole('link', { name: 'Sign-in methods' })).toHaveAttribute(
      'href',
      '/dashboard/admin/users/sign-in'
    )
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.queryByText(/Sign-in:/)).not.toBeInTheDocument()
  })
})
