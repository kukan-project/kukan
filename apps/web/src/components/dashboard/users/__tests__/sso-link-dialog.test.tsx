import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { clientFetch } from '@/lib/client-api'
import { SsoLinkDialog, type SsoLinkTarget } from '../sso-link-dialog'

vi.mock('@/lib/client-api', () => ({
  clientFetch: vi.fn(),
  readProblem: vi.fn(async (res: Response) => res.json()),
}))

const mockClientFetch = vi.mocked(clientFetch)

const TARO: SsoLinkTarget = {
  id: 'u2',
  name: 'taro',
  email: 'taro@example.net',
  ssoLinked: false,
  ssoReservedEmail: null,
  ssoReservationExpires: null,
}

function respond(data: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => data } as Response
}

function renderDialog(target: SsoLinkTarget, idpOff = false) {
  const onClose = vi.fn()
  const onChanged = vi.fn()
  render(<SsoLinkDialog target={target} idpOff={idpOff} onClose={onClose} onChanged={onChanged} />)
  return { onClose, onChanged }
}

describe('SsoLinkDialog', () => {
  let status: object
  let answer: Response

  beforeEach(() => {
    status = { autoLinkRefusal: 'domain-not-listed', revokesAccess: true, lastRefusal: null }
    answer = respond({})
    mockClientFetch.mockReset()
    // The status the dialog asks for on opening, then whatever the test acts on
    mockClientFetch.mockImplementation(async (_url, init) =>
      init?.method ? answer : respond(status)
    )
  })

  function sent(method: string) {
    return mockClientFetch.mock.calls.find(([, init]) => init?.method === method)!
  }

  it('says while SSO is off that what is set here waits for it', async () => {
    renderDialog(TARO, true)
    expect(await screen.findByText(/SSO is off now/)).toHaveTextContent(/the reservation/)
  })

  it('says while SSO is off that a link waits for it too', async () => {
    renderDialog({ ...TARO, ssoLinked: true }, true)
    expect(await screen.findByText(/SSO is off now/)).toHaveTextContent(/through this link/)
  })

  it('says nothing of it while SSO is on', async () => {
    renderDialog(TARO)
    await screen.findByText(/Not linked automatically/)
    expect(screen.queryByText(/SSO is off now/)).not.toBeInTheDocument()
  })

  it('says whether the next sign-in links by itself, and why the last was refused', async () => {
    status = {
      autoLinkRefusal: null,
      revokesAccess: false,
      lastRefusal: { at: '2026-12-12T06:30:00Z', reason: 'idp-unverified' },
    }
    renderDialog(TARO)

    expect(
      await screen.findByText(/Linked automatically at the next SSO sign-in/)
    ).toBeInTheDocument()
    expect(screen.getByText(/the IdP did not mark the address as verified/)).toBeInTheDocument()
  })

  it.each([
    ['the domain is not listed', 'domain-not-listed', /domain is not among those to link by/],
    ['the address is not verified in KUKAN', 'local-unverified', /not verified in KUKAN/],
  ])('asks for a reservation where %s', async (_, reason, why) => {
    status = { ...status, autoLinkRefusal: reason }
    renderDialog(TARO)
    expect(await screen.findByText(/Not linked automatically/)).toHaveTextContent(why)
  })

  it('reserves the link for the address the IdP returns, warning what it ends', async () => {
    const { onChanged } = renderDialog(TARO)
    expect(
      await screen.findByText(/ends this user's password, sessions and API tokens/)
    ).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Email address the IdP returns'), {
      target: { value: 'taro@example.org' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Reserve the link' }))

    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    const [url, init] = sent('PUT')
    expect(url).toBe('/api/v1/admin/sso/reservations/u2')
    expect(init?.method).toBe('PUT')
    expect(JSON.parse(init!.body as string)).toEqual({ email: 'taro@example.org' })
  })

  it('does not warn where the server says the access stays', async () => {
    status = { autoLinkRefusal: 'domain-not-listed', revokesAccess: false, lastRefusal: null }
    renderDialog(TARO)
    expect(await screen.findByText(/Not linked automatically/)).toBeInTheDocument()
    expect(screen.queryByText(/ends this user's password/)).not.toBeInTheDocument()
  })

  it('unlinks a linked user', async () => {
    renderDialog({ ...TARO, ssoLinked: true })
    answer = respond(null, 204)

    fireEvent.click(screen.getByRole('button', { name: 'Unlink' }))

    await waitFor(() =>
      expect(mockClientFetch).toHaveBeenCalledWith(
        '/api/v1/admin/sso/links/u2',
        expect.objectContaining({ method: 'DELETE' })
      )
    )
  })

  it('withdraws a reservation and says why the server refused', async () => {
    renderDialog({
      ...TARO,
      ssoReservedEmail: 'taro@example.org',
      ssoReservationExpires: '2026-12-26T00:00:00Z',
    })
    expect(screen.getByLabelText('Email address the IdP returns')).toHaveValue('taro@example.org')
    answer = respond({ detail: 'Reservation not found' }, 404)

    fireEvent.click(screen.getByRole('button', { name: 'Withdraw the reservation' }))

    expect(await screen.findByText('Reservation not found')).toBeInTheDocument()
  })
})
