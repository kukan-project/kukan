import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { PACKAGE_DOWNLOAD_MAX_BYTES } from '@kukan/shared'
import { ResourceExplorer, type Resource } from '../resource-explorer'

vi.mock('../resource-pipeline-preview', () => ({ ResourcePipelinePreview: () => null }))
vi.mock('../version-history', () => ({ VersionHistory: () => null }))

const file = (id: string, fields: Partial<Resource> = {}): Resource => ({
  id,
  name: `${id}.csv`,
  url: `${id}.csv`,
  urlType: 'upload',
  format: 'CSV',
  size: 1024,
  created: '2026-01-01T00:00:00Z',
  updated: '2026-01-02T00:00:00Z',
  ...fields,
})

const show = (resources: Resource[]) =>
  render(<ResourceExplorer resources={resources} packageName="monthly" />)

const BASE = '/api/v1/packages/monthly/download'
const WHOLE = 'Download files as a ZIP'
const openMenu = (name = WHOLE) =>
  fireEvent.keyDown(screen.getByRole('button', { name }), { key: 'Enter' })
const choose = (name = WHOLE) => {
  openMenu(name)
  fireEvent.click(screen.getByRole('menuitem', { name: 'Choose files' }))
}
const zipLinks = () =>
  Array.from(document.querySelectorAll('a'))
    .map((a) => a.getAttribute('href')!)
    .filter((href) => href.startsWith(BASE))

afterEach(() => {
  delete window.gtag
})

describe('ZIP downloads on the resource list', () => {
  it('offers every resource, and says which it has as a URL', () => {
    show([file('a'), file('b'), file('c', { url: 'https://example.com/c.csv', urlType: null })])
    openMenu()
    const link = screen.getByRole('menuitem', { name: /Download as a ZIP \(3\)/ })
    expect(link).toHaveAttribute('href', BASE)
    expect(link).toHaveTextContent('2.0 KB')
    expect(screen.getByText(/external sites \(1\)/)).toBeInTheDocument()
  })

  it('offers a lone file, with nothing to choose', () => {
    show([file('a')])
    openMenu()
    expect(screen.getByRole('menuitem', { name: /Download as a ZIP \(1\)/ })).toHaveAttribute(
      'href',
      BASE
    )
    expect(screen.queryByRole('menuitem', { name: 'Choose files' })).not.toBeInTheDocument()
  })

  it('offers the list of URLs where every file is on another site', () => {
    show([file('c', { url: 'https://example.com/c.csv', urlType: null })])
    openMenu()
    const link = screen.getByRole('menuitem', { name: 'Download as a ZIP (1)' })
    expect(link).toHaveAttribute('href', BASE)
    expect(screen.queryByRole('menuitem', { name: 'Choose files' })).not.toBeInTheDocument()
    expect(screen.getByText(/their URLs in datapackage\.json/)).toBeInTheDocument()
  })

  it('offers nothing where there is neither a file nor a URL', () => {
    show([file('a', { size: null }), file('c', { url: '', urlType: null })])
    expect(zipLinks()).toEqual([])
    expect(
      screen.queryByRole('button', { name: 'Download files as a ZIP' })
    ).not.toBeInTheDocument()
  })

  it('leaves out an upload that never finished, and does not call it external', () => {
    show([file('a'), file('b'), file('c', { size: null })])
    openMenu()
    expect(screen.getByRole('menuitem', { name: /Download as a ZIP \(2\)/ })).toBeInTheDocument()
    expect(screen.queryByText(/external sites/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Choose files' }))
    expect(screen.queryByRole('checkbox', { name: /c\.csv/ })).not.toBeInTheDocument()
  })

  it("gives each heading its files, by the heading's whole path", () => {
    show([
      file('a', { section: 'y2026/spring' }),
      file('b', { section: 'y2026/spring' }),
      file('c', { section: 'y2026/summer' }),
    ])
    // The menu is not part of what the outline reads as the heading
    expect(screen.getByRole('heading', { name: 'spring' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Download “summer” as a ZIP' })).toBeInTheDocument()
    openMenu('Download “y2026” as a ZIP')
    expect(screen.getByRole('menuitem', { name: /Download as a ZIP \(3\)/ })).toHaveAttribute(
      'href',
      `${BASE}?section=y2026`
    )
  })

  it('chooses among the files of one section', () => {
    show([file('a', { section: 'x' }), file('b', { section: 'x' }), file('c')])
    choose('Download “x” as a ZIP')
    expect(screen.queryByRole('checkbox', { name: /c\.csv/ })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: /a\.csv/ }))
    expect(zipLinks()).toEqual([`${BASE}?resource_id=a`])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all' }))
    expect(zipLinks()).toEqual([`${BASE}?section=x`])
  })

  it('downloads the chosen files, without opening them', () => {
    show([file('a'), file('b'), file('c')])
    choose()
    expect(screen.getByRole('button', { name: /Download selected \(0\)/ })).toBeDisabled()

    fireEvent.click(screen.getByRole('checkbox', { name: /b\.csv/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /c\.csv/ }))
    expect(zipLinks()).toEqual([`${BASE}?resource_id=b&resource_id=c`])
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('a.csv')

    // All of them is the plain address, however many there are
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all' }))
    expect(zipLinks()).toEqual([BASE])
    fireEvent.click(screen.getByRole('button', { name: 'Stop choosing' }))
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('chooses a resource on another site too, and says it comes as a URL', () => {
    show([file('a'), file('c', { url: 'https://example.com/c.csv', urlType: null })])
    expect(screen.queryByRole('img', { name: 'External site' })).not.toBeInTheDocument()
    choose()
    // One mark, on the one that is elsewhere
    expect(screen.getByRole('img', { name: 'External site' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: /c\.csv.* \(external site\)/ }))
    expect(zipLinks()).toEqual([`${BASE}?resource_id=c`])
    expect(screen.getByRole('status')).toHaveTextContent(/external sites \(1\)/)
    fireEvent.click(screen.getByRole('checkbox', { name: /a\.csv/ }))
    expect(zipLinks()).toEqual([BASE])
  })

  it('asks for fewer files over the size limit, and takes them', () => {
    const half = PACKAGE_DOWNLOAD_MAX_BYTES / 2 + 1
    show([file('a', { size: half }), file('b', { size: half })])
    openMenu()
    expect(zipLinks()).toEqual([])
    expect(screen.getByText(/more than 500 MB/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Choose files' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /a\.csv/ }))
    expect(zipLinks()).toEqual([`${BASE}?resource_id=a`])
  })

  it('refuses to name more files than a request takes', () => {
    show(Array.from({ length: 102 }, (_, i) => file(`f${i}`)))
    choose()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /“f0\.csv/ }))
    expect(screen.getByText(/up to 40 files/)).toBeInTheDocument()
    expect(zipLinks()).toEqual([])
  })

  it('counts one download, marked as a ZIP', () => {
    const gtag = vi.fn()
    window.gtag = gtag
    // The one on another site is in it as a URL, not as a file
    show([file('a'), file('b'), file('c', { url: 'https://example.com/c.csv', urlType: null })])
    openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: /Download as a ZIP/ }))
    expect(gtag).toHaveBeenCalledExactlyOnceWith(
      'event',
      'file_download',
      expect.objectContaining({
        dataset_name: 'monthly',
        resource_id: 'bulk',
        format: 'zip',
        file_count: 2,
      })
    )
  })
})
