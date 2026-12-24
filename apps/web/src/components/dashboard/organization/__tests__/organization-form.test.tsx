import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { OrganizationForm } from '../organization-form'
import { clientFetch } from '@/lib/client-api'

vi.mock('@/lib/client-api', () => ({
  clientFetch: vi.fn(),
}))

vi.mock('@kukan/shared', async (importOriginal) => {
  const { z } = await import('zod')
  return {
    ...(await importOriginal<typeof import('@kukan/shared')>()),
    createOrganizationSchema: z.object({
      name: z
        .string()
        .min(2, 'Name must be at least 2 characters')
        .regex(/^[a-z0-9_-]+$/, 'Invalid characters'),
      extras: z
        .record(z.string(), z.unknown())
        .refine((e) => JSON.stringify(e).length < 50_000)
        .optional(),
      title: z.string().optional(),
      description: z.string().optional(),
      imageUrl: z.string().url('Invalid URL').optional().or(z.literal('')),
    }),
  }
})

describe('OrganizationForm', () => {
  it('should render name field', () => {
    render(<OrganizationForm />)
    expect(screen.getByLabelText('URL Identifier (required)')).toBeInTheDocument()
  })

  it('should render title field', () => {
    render(<OrganizationForm />)
    expect(screen.getByLabelText('Title')).toBeInTheDocument()
  })

  it('should render description field', () => {
    render(<OrganizationForm />)
    expect(screen.getByLabelText('Description')).toBeInTheDocument()
  })

  it('should render image URL field', () => {
    render(<OrganizationForm />)
    expect(screen.getByLabelText('Image URL')).toBeInTheDocument()
  })

  it('should render submit button', () => {
    render(<OrganizationForm />)
    expect(screen.getByRole('button', { name: 'Create' })).toBeInTheDocument()
  })

  it('should show validation error when name is empty on submit', async () => {
    render(<OrganizationForm />)
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => {
      expect(screen.getByText(/must be at least 2 characters/i)).toBeInTheDocument()
    })
    // aria-describedby carries both the always-on help text and the error
    expect(screen.getByLabelText(/URL Identifier/)).toHaveAccessibleDescription(
      /must be at least 2 characters/i
    )
  })

  // What the help says is pinned in `messages.test.ts`, against the pattern it
  // describes. What this form owes is that it reaches the field at all.
  it('should render name help text', () => {
    render(<OrganizationForm />)
    expect(screen.getByLabelText(/URL Identifier/)).toHaveAccessibleDescription(/Used in URLs/)
  })

  it('should show Update button in edit mode', () => {
    render(
      <OrganizationForm mode="edit" nameOrId="test-org" defaultValues={{ name: 'test-org' }} />
    )
    expect(screen.getByRole('button', { name: 'Update' })).toBeInTheDocument()
  })

  it('should disable name field in edit mode', () => {
    render(
      <OrganizationForm mode="edit" nameOrId="test-org" defaultValues={{ name: 'test-org' }} />
    )
    expect(screen.getByLabelText('URL Identifier (required)')).toBeDisabled()
  })

  it('should populate default values in edit mode', () => {
    render(
      <OrganizationForm
        mode="edit"
        nameOrId="test-org"
        defaultValues={{ name: 'test-org', title: 'Test Organization', description: 'A desc' }}
      />
    )
    expect(screen.getByLabelText('Title')).toHaveValue('Test Organization')
    expect(screen.getByLabelText('Description')).toHaveValue('A desc')
  })

  it('should send a loaded value it has no field for, for the API to judge', async () => {
    vi.mocked(clientFetch).mockResolvedValue({ ok: true } as Response)
    const extras = { note: 'x'.repeat(60_000) }
    render(
      <OrganizationForm
        mode="edit"
        nameOrId="test-one"
        defaultValues={{ name: 'test-one', extras }}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => expect(clientFetch).toHaveBeenCalled())
    expect(JSON.parse(String(vi.mocked(clientFetch).mock.calls[0]![1]!.body)).extras).toEqual(
      extras
    )
  })
})
