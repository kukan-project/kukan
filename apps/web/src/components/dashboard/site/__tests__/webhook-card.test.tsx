import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, fireEvent, within } from '@testing-library/react'
import { VALIDATION_MESSAGES } from '@kukan/shared'
import { clientFetch } from '@/lib/client-api'
import { WebhookCard } from '../webhook-card'

vi.mock('@/lib/client-api', () => ({
  clientFetch: vi.fn(),
  readProblem: vi.fn(async (res: Response) => res.json()),
}))

const mockClientFetch = vi.mocked(clientFetch)

function respond(data: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => data } as Response
}
const answer = (data: unknown, status?: number) =>
  mockClientFetch.mockResolvedValueOnce(respond(data, status))

const CHAT = {
  id: 'chat',
  label: null as string | null,
  url: 'https://chat.example.com/',
  events: ['dataset.published'],
  enabled: true,
  lastSentAt: null as string | null,
  lastResult: null as string | null,
}
const MAIL = {
  ...CHAT,
  id: 'mail',
  url: 'https://mail.example.com/',
  events: ['dataset.unpublished'],
  enabled: false,
}

async function renderLoaded(...items: unknown[]) {
  answer({ items })
  render(<WebhookCard />)
  await screen.findByText('Webhook')
}

const button = (name: string) => screen.getByRole('button', { name })
const row = (url: string) => within(screen.getByRole('listitem', { name: url }))
const typeUrl = (value: string) =>
  fireEvent.change(screen.getByLabelText('Endpoint URL'), { target: { value } })
/** The request sent `n`th, the first being the load */
function request(n: number) {
  const [url, init] = mockClientFetch.mock.calls[n]!
  return [init?.method, url, init?.body ? JSON.parse(init.body as string) : undefined]
}

describe('WebhookCard', () => {
  beforeEach(() => {
    mockClientFetch.mockReset()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('adds an endpoint with both events, and shows its secret', async () => {
    await renderLoaded()
    expect(screen.getByText('No endpoint yet. Nothing is sent.')).toBeInTheDocument()
    fireEvent.click(button('Add an endpoint'))
    expect(screen.getByText(/Saving makes a signing secret/)).toBeInTheDocument()
    expect(button('Save')).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Name (optional)'), { target: { value: 'Chat' } })
    typeUrl(CHAT.url)
    answer({ endpoint: { ...CHAT, label: 'Chat' }, secret: 'whsec_new' }, 201)
    fireEvent.click(button('Save'))

    expect(await screen.findByText('whsec_new')).toBeInTheDocument()
    expect(await screen.findByRole('listitem', { name: 'Chat' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(row('Chat').getByText(CHAT.url)).toBeInTheDocument()
    const events = ['dataset.published', 'dataset.unpublished']
    expect(request(1)).toEqual([
      'POST',
      '/api/v1/admin/webhooks',
      { label: 'Chat', url: CHAT.url, events, enabled: true },
    ])
  })

  it('lists each endpoint with its events, and changes the one asked for', async () => {
    await renderLoaded(CHAT, MAIL)
    expect(row(CHAT.url).getByText('dataset.published')).toBeInTheDocument()
    expect(row(CHAT.url).getByText('On')).toBeInTheDocument()
    expect(row(MAIL.url).getByText('dataset.unpublished')).toBeInTheDocument()
    expect(row(MAIL.url).getByText('Off')).toBeInTheDocument()

    fireEvent.click(row(MAIL.url).getByRole('button', { name: 'Edit' }))
    expect(screen.getByLabelText('Endpoint URL')).toHaveValue(MAIL.url)
    fireEvent.click(screen.getByLabelText(/A dataset stopped being public/))
    expect(button('Save')).toBeDisabled()
    fireEvent.click(screen.getByLabelText(/A dataset became public/))
    answer({ endpoint: { ...MAIL, events: ['dataset.published'] } })
    await act(async () => fireEvent.click(button('Save')))

    expect(request(1)).toEqual([
      'PUT',
      '/api/v1/admin/webhooks/mail',
      { label: '', url: MAIL.url, events: ['dataset.published'], enabled: false },
    ])
    expect(row(MAIL.url).getByText('dataset.published')).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
  })

  it('warns that http is not encrypted', async () => {
    await renderLoaded()
    fireEvent.click(button('Add an endpoint'))
    expect(screen.queryByText(/is encrypted/)).not.toBeInTheDocument()
    typeUrl('http://hooks.example.com/')
    expect(screen.getByText(/is encrypted/)).toBeInTheDocument()
  })

  it('shows how a test went once the worker has sent it', async () => {
    await renderLoaded(CHAT, MAIL)
    vi.useFakeTimers()
    // An event sent since the page was opened: its result is not the test's
    const earlier = { ...CHAT, lastSentAt: '2027-01-15T01:00:00.000Z', lastResult: '204' }
    answer({ items: [earlier, MAIL] })
    answer(null, 202)
    await act(async () =>
      fireEvent.click(row(CHAT.url).getByRole('button', { name: 'Send a test' }))
    )
    expect(request(2).slice(0, 2)).toEqual(['POST', '/api/v1/admin/webhooks/chat/test'])
    expect(row(CHAT.url).getByText('Sending the test…')).toBeInTheDocument()
    expect(row(MAIL.url).getByText('Nothing sent yet')).toBeInTheDocument()

    // Another endpoint's delivery is not it either
    const lastSentAt = '2027-01-15T01:23:45.000Z'
    answer({ items: [earlier, { ...MAIL, lastSentAt, lastResult: '204' }] })
    await act(async () => vi.advanceTimersByTimeAsync(2_000))
    expect(row(CHAT.url).getByText('Sending the test…')).toBeInTheDocument()

    answer({ items: [{ ...CHAT, lastSentAt, lastResult: 'no-response' }, MAIL] })
    await act(async () => vi.advanceTimersByTimeAsync(2_000))
    expect(row(CHAT.url).getByText(/failed \(no response/)).toBeInTheDocument()
    expect(row(CHAT.url).getByRole('button', { name: 'Send a test' })).toBeEnabled()
  })

  it('makes a new secret only after asking', async () => {
    await renderLoaded(CHAT, MAIL)
    fireEvent.click(row(MAIL.url).getByRole('button', { name: 'Make a new secret' }))
    expect(mockClientFetch).toHaveBeenCalledOnce()

    answer({ secret: 'whsec_again' })
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'Make a new secret' }))
    await screen.findByText('whsec_again')
    // In the row it is for, not as one for them all
    expect(row(MAIL.url).getByText('whsec_again')).toBeInTheDocument()
    expect(request(1).slice(0, 2)).toEqual(['POST', '/api/v1/admin/webhooks/mail/secret'])
  })

  it('deletes the one asked for, only after asking', async () => {
    await renderLoaded(CHAT, MAIL)
    fireEvent.click(row(MAIL.url).getByRole('button', { name: 'Delete' }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText(MAIL.url)).toBeInTheDocument()

    answer(null, 204)
    await act(async () => fireEvent.click(dialog.getByRole('button', { name: 'Delete' })))
    expect(request(1).slice(0, 2)).toEqual(['DELETE', '/api/v1/admin/webhooks/mail'])
    expect(screen.queryByRole('listitem', { name: MAIL.url })).not.toBeInTheDocument()
  })

  it('names the label and the URL when asking, as two can share a label', async () => {
    await renderLoaded({ ...CHAT, label: 'Chat' })
    fireEvent.click(row('Chat').getByRole('button', { name: 'Delete' }))
    expect(screen.getByText(`Chat (${CHAT.url})`)).toBeInTheDocument()
  })

  it('says why a save was refused, and keeps what was typed', async () => {
    await renderLoaded()
    fireEvent.click(button('Add an endpoint'))
    typeUrl('http://localhost/')
    const issues = [{ path: ['url'], message: VALIDATION_MESSAGES.privateAddress }]
    answer({ detail: 'x', details: { issues } }, 400)
    fireEvent.click(button('Save'))
    expect(await screen.findByText(/reserved address are not allowed/)).toBeInTheDocument()
    expect(screen.getByLabelText('Endpoint URL')).toHaveValue('http://localhost/')
  })
})
