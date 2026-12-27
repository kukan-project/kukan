import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { clientFetch } from '@/lib/client-api'
import { AiSuggestCard, type AiSuggestSettings } from '../ai-suggest-card'

vi.mock('@/lib/client-api', () => ({ clientFetch: vi.fn() }))
const mockClientFetch = vi.mocked(clientFetch)

const settings = (availableModels: string[], provider = 'ollama'): AiSuggestSettings => ({
  enabled: true,
  provider,
  defaultModel: 'gemma4:e4b',
  model: '',
  effectiveModel: 'gemma4:e4b',
  suggestEnabled: true,
  availableModels,
})

describe('AiSuggestCard', () => {
  beforeEach(() => mockClientFetch.mockReset())

  it('renders a model select when the provider lists available models', async () => {
    render(<AiSuggestCard initial={settings(['gemma4:e4b', 'qwen3:8b'])} />)

    expect(screen.getByRole('combobox')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('falls back to a free-text input when no models are listed', async () => {
    render(<AiSuggestCard initial={settings([])} />)

    expect(screen.getByRole('textbox')).toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
  })

  it('shows a quality caveat for the ollama provider as a note, not a live region', async () => {
    render(<AiSuggestCard initial={settings([])} />)

    expect(screen.getByRole('note')).toHaveTextContent(/Bedrock or OpenAI is recommended/)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('hides the ollama quality caveat for cloud providers', async () => {
    render(<AiSuggestCard initial={settings([], 'bedrock')} />)

    expect(screen.getByRole('textbox')).toBeInTheDocument()
    expect(screen.queryByRole('note')).not.toBeInTheDocument()
  })

  it('announces a successful connection test as a polite status, not an alert', async () => {
    mockClientFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, model: 'gemma4:e4b', latencyMs: 123 }),
    } as Response)
    render(<AiSuggestCard initial={settings([])} />)

    expect(screen.getByRole('button', { name: 'Test connection' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('Connected: gemma4:e4b (123ms)')
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
