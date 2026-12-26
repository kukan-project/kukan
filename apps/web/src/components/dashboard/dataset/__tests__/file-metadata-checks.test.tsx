import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { FileMetadataCheck } from '@kukan/shared'
import { DatasetEditorProvider, type EditorResource } from '../dataset-editor-context'
import { FileMetadataChecks } from '../file-metadata-checks'

const clientFetch = vi.hoisted(() => vi.fn())
vi.mock('@/lib/client-api', () => ({ clientFetch }))

const answer = (items: FileMetadataCheck[]) =>
  clientFetch.mockResolvedValue({ ok: true, json: async () => ({ items }) })
const editor = (resources: EditorResource[]) =>
  ({
    pkg: { id: 'p1', name: 'd', state: 'draft', resources },
  }) as unknown as ComponentProps<typeof DatasetEditorProvider>['value']
const shown = (resources: EditorResource[]) => (
  <DatasetEditorProvider value={editor(resources)}>
    <FileMetadataChecks packageId="p1" />
  </DatasetEditorProvider>
)
const pdf = (props: Partial<EditorResource> = {}): EditorResource => ({
  id: 'a',
  format: 'PDF',
  pipelineStatus: 'complete',
  latestVersion: 1,
  ...props,
})
const show = (resources = [pdf()]) => render(shown(resources))

afterEach(() => clientFetch.mockReset())

describe('FileMetadataChecks', () => {
  it('names each file once, under what is to be done about it', async () => {
    answer([
      { resourceId: 'a', status: 'read', kinds: ['location', 'author'] },
      { resourceId: 'b', status: 'partial', kinds: ['title'] },
      { resourceId: 'c', status: 'partial', kinds: [] },
      { resourceId: 'd', status: 'failed', kinds: [] },
      { resourceId: 'e', status: 'unread', kinds: [] },
    ])
    show([
      pdf({ name: 'a.jpg', format: 'JPEG' }),
      ...['b', 'c', 'd'].map((id) => pdf({ id, name: `${id}.pdf` })),
      pdf({ id: 'e' }),
    ])
    await screen.findByText(/information to check/)
    const under = (title: RegExp) =>
      [...screen.getByText(title).parentElement!.querySelectorAll('a')].map((l) => l.textContent)
    expect(under(/information to check/)).toEqual(['a.jpg', 'b.pdf'])
    expect(screen.getByRole('link', { name: 'b.pdf' }).parentElement).toHaveTextContent(
      /some of it could not be read/
    )
    expect(under(/in whole or in part/)).toEqual(['c.pdf', 'd.pdf'])
    expect(under(/has not been read yet/)).toEqual(['Untitled'])
    expect(screen.getByRole('link', { name: 'a.jpg' })).toHaveAttribute(
      'href',
      '/dashboard/datasets/p1/resources/a?state=draft'
    )
    expect(screen.getByText(/Location, Author or photographer/)).toBeInTheDocument()
  })

  it('says that nothing was found, and where it could not ask', async () => {
    answer([])
    const { unmount } = show()
    expect(screen.getByText(/^Checking the information/)).toBeInTheDocument()
    expect(await screen.findByText(/Nothing that needs checking/)).toBeInTheDocument()
    unmount()
    clientFetch.mockResolvedValue({ ok: false })
    show()
    expect(await screen.findByText(/Could not check/)).toBeInTheDocument()
  })

  it('does not ask for a dataset with no file that is read', () => {
    expect(show([pdf({ format: 'CSV' })]).container).toBeEmptyDOMElement()
    expect(clientFetch).not.toHaveBeenCalled()
  })

  it('says nothing of the files before while one is processed, and asks when all have settled', async () => {
    answer([])
    const both = (a: EditorResource['pipelineStatus'], b: EditorResource['pipelineStatus']) =>
      shown([pdf({ pipelineStatus: a }), pdf({ id: 'b', pipelineStatus: b })])
    const { rerender } = render(both('complete', 'complete'))
    await screen.findByText(/Nothing that needs checking/)
    clientFetch.mockResolvedValue({ ok: false })
    for (const [a, b] of [
      ['processing', 'queued'],
      ['complete', 'processing'],
    ] as const) {
      rerender(both(a, b))
      expect(screen.getByText(/Files are being processed/)).toBeInTheDocument()
      expect(screen.queryByText(/Nothing that needs checking/)).toBeNull()
    }
    expect(clientFetch).toHaveBeenCalledTimes(1)
    rerender(both('complete', 'complete'))
    expect(await screen.findByText(/Could not check/)).toBeInTheDocument()
    expect(screen.queryByText(/Nothing that needs checking/)).toBeNull()
    expect(clientFetch).toHaveBeenCalledTimes(2)
  })
})
