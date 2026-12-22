import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { clientFetch } from '@/lib/client-api'
import { SsoCard } from '../sso-card'

vi.mock('@/lib/client-api', () => ({
  clientFetch: vi.fn(),
  readProblem: vi.fn(async (res: Response) => res.json()),
}))

const mockClientFetch = vi.mocked(clientFetch)

function respond(data: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => data } as Response
}

const CALLBACK = 'https://catalog.example.org/api/auth/sso/callback'
const SAVED = {
  providerId: 'oidc-1',
  issuer: 'https://login.example.com/tenant/v2.0',
  clientId: 'kukan',
  label: 'Example',
  enabled: true,
  passwordSysadminOnly: false,
  linkDomains: ['example.org'],
  scopes: ['openid', 'email', 'profile'],
  emailClaim: 'email',
  claimsFromUserInfo: true,
  endpoints: {
    authorization: 'https://login.example.com/authorize',
    token: 'https://login.example.com/token',
    jwks: 'https://login.example.com/keys',
    userInfo: 'https://graph.example.com/oidc/userinfo',
  },
  endpointsEntered: false,
}

async function renderLoaded(provider: unknown = null) {
  mockClientFetch.mockResolvedValueOnce(respond({ provider, callbackUrl: CALLBACK }))
  render(<SsoCard />)
  await screen.findByText('Single sign-on (OIDC)')
}

function sentBody(method: string) {
  const call = mockClientFetch.mock.calls.find(([, init]) => init?.method === method)
  return JSON.parse(call![1]!.body as string)
}

function type(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

describe('SsoCard', () => {
  beforeEach(() => {
    mockClientFetch.mockReset()
  })

  it('shows the settings only once SSO is switched on', async () => {
    await renderLoaded()
    expect(screen.queryByLabelText('Issuer')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('switch', { name: /Turn SSO on/ }))

    expect(screen.getByLabelText('Issuer')).toBeInTheDocument()
    expect(screen.getByText(CALLBACK)).toBeInTheDocument()
  })

  it('copies the redirect URI', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await renderLoaded()
    fireEvent.click(screen.getByRole('switch', { name: /Turn SSO on/ }))

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))

    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument()
    expect(writeText).toHaveBeenCalledWith(CALLBACK)
  })

  it('needs a secret and the password before saving a new IdP', async () => {
    await renderLoaded()
    fireEvent.click(screen.getByRole('switch', { name: /Turn SSO on/ }))
    type('Issuer', 'https://login.example.com/tenant/v2.0')
    type('Client ID', 'kukan')
    type('Button label', 'Example')
    type('Your password (to confirm)', 'pw')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    type('Client secret', 's3cret')
    mockClientFetch.mockResolvedValueOnce(respond(SAVED))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await screen.findByText('Endpoints found by discovery')
    expect(sentBody('PUT')).toMatchObject({
      issuer: 'https://login.example.com/tenant/v2.0',
      clientSecret: 's3cret',
      scopes: ['openid', 'email', 'profile'],
      claimsFromUserInfo: false,
      linkDomains: [],
      endpoints: null,
      enabled: true,
      currentPassword: 'pw',
    })
    // The discovered endpoints, for the sysadmin to check
    expect(screen.getByText('https://graph.example.com/oidc/userinfo')).toBeInTheDocument()
  })

  it('keeps the saved secret when the field is left empty', async () => {
    await renderLoaded(SAVED)
    type('Button label', 'Renamed')
    type('Your password (to confirm)', 'pw')
    mockClientFetch.mockResolvedValueOnce(respond({ ...SAVED, label: 'Renamed' }))

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await screen.findByText('Saved')
    expect(sentBody('PUT')).not.toHaveProperty('clientSecret')
  })

  it('warns that a new client ID drops the links', async () => {
    await renderLoaded(SAVED)
    type('Client ID', 'kukan-2')
    expect(screen.getByText(/All links to the current IdP are removed/)).toBeInTheDocument()
  })

  it('turns SSO off with a save that keeps the settings', async () => {
    await renderLoaded(SAVED)
    fireEvent.click(screen.getByRole('switch', { name: /Turn SSO on/ }))
    expect(screen.queryByLabelText('Issuer')).not.toBeInTheDocument()
    type('Your password (to confirm)', 'pw')
    mockClientFetch.mockResolvedValueOnce(respond({ ...SAVED, enabled: false }))

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText(/Status: off/)).toBeInTheDocument()
    expect(sentBody('PUT')).toMatchObject({
      enabled: false,
      issuer: SAVED.issuer,
      clientId: 'kukan',
      currentPassword: 'pw',
    })
  })

  it('shows why the server refused', async () => {
    await renderLoaded(SAVED)
    type('Your password (to confirm)', 'wrong')
    mockClientFetch.mockResolvedValueOnce(respond({ detail: 'Invalid password' }, 400))

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Could not save (Invalid password)')).toBeInTheDocument()
  })
})
