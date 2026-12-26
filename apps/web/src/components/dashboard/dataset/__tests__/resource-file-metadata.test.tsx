import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { FileMetadataReading } from '@kukan/shared'
import { ResourceFileMetadata } from '../resource-file-metadata'

const clientFetch = vi.hoisted(() => vi.fn())
vi.mock('@/lib/client-api', () => ({ clientFetch }))

const show = (reading: FileMetadataReading | null, props = {}) => {
  clientFetch.mockResolvedValue({ ok: true, json: async () => ({ version: 1, reading }) })
  return render(
    <ResourceFileMetadata
      resourceId="r1"
      format="PDF"
      reloadKey={0}
      processing={false}
      {...props}
    />
  )
}

afterEach(() => clientFetch.mockReset())

describe('ResourceFileMetadata', () => {
  it('puts what to check first, and everything read under it', async () => {
    show({
      status: 'read',
      fields: [
        { group: 'PDF', name: 'Author', value: 'Someone' },
        { group: 'PDF', name: 'PageCount', value: '3' },
      ],
      truncated: false,
      warning: 'Invalid xref table',
    })
    expect((await screen.findByText('Author or photographer')).nextSibling).toHaveTextContent(
      'Someone'
    )
    expect(screen.getByText('PageCount').nextSibling).toHaveTextContent('3')
    expect(screen.getByText(/could not be read \(Invalid xref table\)/)).toBeInTheDocument()
  })

  it('tells nothing found, not read and could not be read apart', async () => {
    const { unmount } = show({ status: 'read', fields: [], truncated: false })
    expect(await screen.findByText(/Nothing that needs checking was found/)).toBeInTheDocument()
    unmount()
    const second = show(null)
    expect(await screen.findByText(/^Not read yet/)).toBeInTheDocument()
    second.unmount()
    show({ status: 'failed', reason: 'encrypted' })
    expect(await screen.findByText(/password-protected/)).toBeInTheDocument()
  })

  it('is not there for a format that carries none, and does not ask', () => {
    expect(show(null, { format: 'CSV' }).container).toBeEmptyDOMElement()
    expect(clientFetch).not.toHaveBeenCalled()
  })
})
