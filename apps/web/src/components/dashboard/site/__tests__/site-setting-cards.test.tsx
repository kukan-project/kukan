import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { clientFetch } from '@/lib/client-api'
import { SiteSettingCards } from '../site-setting-cards'

vi.mock('@/lib/client-api', () => ({ clientFetch: vi.fn() }))
const mockClientFetch = vi.mocked(clientFetch)

describe('SiteSettingCards', () => {
  beforeEach(() => {
    mockClientFetch.mockReset()
  })

  it('reads the settings once and gives each card its own', async () => {
    mockClientFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        'site-metadata': [{ key: 'population', type: 'number', value: 123456 }],
        'vocabulary-packs': ['JP'],
        'search-example-queries': ['shelters'],
      }),
    } as Response)
    render(<SiteSettingCards />)

    expect(await screen.findByDisplayValue('123456')).toBeInTheDocument()
    expect(screen.getByLabelText('Japan (standard area codes for statistics)')).toBeChecked()
    expect(screen.getByLabelText('Example query 1')).toHaveValue('shelters')
    expect(mockClientFetch).toHaveBeenCalledTimes(1)
  })

  it('offers nothing to edit when the settings cannot be read', async () => {
    mockClientFetch.mockResolvedValue({ ok: false } as Response)
    const { container } = render(<SiteSettingCards />)

    await waitFor(() => expect(container).toBeEmptyDOMElement())
  })
})
