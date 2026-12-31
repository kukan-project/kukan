import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { stubObservers } from '@/__tests__/stub-observers'
import { ResourcePreview, PreviewSkeleton } from '../resource-preview'

vi.mock('@/lib/client-api', () => ({
  clientFetch: vi.fn(),
}))

// Mock GeoJsonPreview to avoid Leaflet dependency in tests
vi.mock('../geojson-preview', () => ({
  GeoJsonPreview: ({ resourceId }: { resourceId: string }) => (
    <div data-testid="geojson-preview">GeoJSON preview for {resourceId}</div>
  ),
}))

// The map reads the table's Parquet; its own tests cover it
vi.mock('../table-map', async (original) => ({
  ...(await original<typeof import('../table-map')>()),
  TableMap: ({ resourceId }: { resourceId: string }) => (
    <div data-testid="table-map">Map for {resourceId}</div>
  ),
}))

// The one table (ADR-048); mocked to avoid hyparquet and DuckDB-WASM in tests
vi.mock('@/components/data-explorer/data-explorer', () => ({
  DataExplorer: ({ resourceId }: { resourceId: string }) => (
    <div data-testid="data-explorer">Explorer for {resourceId}</div>
  ),
}))

// ibisOffice runs in a sandboxed frame a browser draws; its own tests cover it
vi.mock('../ibis-office-preview', () => ({
  IbisOfficePreview: ({ resourceId, format }: { resourceId: string; format: string }) => (
    <div data-testid="ibis-office-preview">
      ibisOffice {format} {resourceId}
    </div>
  ),
}))

// Mock JsonPreview to avoid fetch dependency in tests
vi.mock('../json-preview', () => ({
  JsonPreview: ({ resourceId }: { resourceId: string }) => (
    <div data-testid="json-preview">JSON preview for {resourceId}</div>
  ),
  highlightJson: () => [],
}))

import { clientFetch } from '@/lib/client-api'

const mockClientFetch = vi.mocked(clientFetch)

beforeEach(() => {
  mockClientFetch.mockReset()
})
afterEach(() => vi.unstubAllGlobals())

/** What the owner's `GET /resources/:id/schema` read carried down as a prop. */
function schemaWith(droppedRows?: number, droppedLines?: number[]) {
  return { columns: [], rowCount: 2, droppedRows, droppedLines }
}

describe('audio', () => {
  it('plays an audio format in the browser player', () => {
    stubObservers()
    const { container } = render(<ResourcePreview resourceId="r1" format="MP3" />)
    expect(container.querySelector('audio')).not.toBeNull()
  })
})

describe('video', () => {
  it('plays a video format in the browser player', () => {
    stubObservers()
    const { container } = render(<ResourcePreview resourceId="r1" format="MP4" />)
    expect(container.querySelector('video')).not.toBeNull()
  })
})

describe('dropped rows note', () => {
  it('says how many lines the table does not hold, and where they are', async () => {
    // The reader refuses lines that do not split into these columns, which is
    // what stops one of them costing the file every column. Unsaid, a
    // reader comparing this against the download has nothing to explain it.
    render(<ResourcePreview resourceId="r1" format="CSV" schema={schemaWith(2, [3, 291])} />)

    await waitFor(() =>
      expect(screen.getByText(/not in the table: 2 \(at line 3, 291\)/)).toBeInTheDocument()
    )
  })

  it('says the list is partial when more lines were refused than it names', async () => {
    render(<ResourcePreview resourceId="r1" format="CSV" schema={schemaWith(40, [3, 4, 5])} />)

    await waitFor(() =>
      expect(screen.getByText(/: 40 \(at line 3, 4, 5 and more\)/)).toBeInTheDocument()
    )
  })

  it('shows the count alone when the schema carries no line numbers', async () => {
    // The two fields are separately optional, so a schema with the count and no
    // sample is valid — and rendering the list message with an empty list reads
    // "(at line  and more)".
    render(<ResourcePreview resourceId="r1" format="CSV" schema={schemaWith(2)} />)

    await waitFor(() => expect(screen.getByText(/not in the table: 2$/)).toBeInTheDocument())
  })

  it('says nothing where the table holds every line', async () => {
    render(<ResourcePreview resourceId="r1" format="CSV" schema={schemaWith(undefined)} />)

    expect(screen.queryByText(/not in the table/)).not.toBeInTheDocument()
  })

  it('still shows the preview when the schema could not be read', async () => {
    // A note about what is missing is not worth losing the preview over: the
    // owner passes null when its read failed, and the preview stands alone.
    render(<ResourcePreview resourceId="r1" format="CSV" schema={null} />)

    expect(await screen.findByTestId('data-explorer')).toBeInTheDocument()
    expect(screen.queryByText(/not in the table/)).not.toBeInTheDocument()
  })

  it('sits outside the table, wherever the rows are being counted', async () => {
    // The explorer queries the same Parquet, so a `count(*)` there returns the
    // short number — the note belongs to the table as a whole, not one view.
    render(<ResourcePreview resourceId="r1" format="CSV" schema={schemaWith(1, [291])} />)

    expect(await screen.findByTestId('data-explorer')).toBeInTheDocument()
    expect(screen.getByText(/291/)).toBeInTheDocument()
  })
})

describe('PreviewSkeleton', () => {
  it('announces the loading state as a status region', () => {
    render(<PreviewSkeleton />)
    expect(screen.getByRole('status')).toHaveTextContent('Loading...')
  })
})

describe('ResourcePreview', () => {
  describe('CSV preview', () => {
    it('should show the table explorer for CSV format', () => {
      render(<ResourcePreview resourceId="r1" format="CSV" />)
      expect(screen.getByTestId('data-explorer')).toBeInTheDocument()
    })

    it('should show the table explorer for TSV format', () => {
      render(<ResourcePreview resourceId="r1" format="TSV" />)
      expect(screen.getByTestId('data-explorer')).toBeInTheDocument()
    })

    it('gives the table’s size beside its view badges', () => {
      const schema = {
        columns: [
          { name: 'a', type: 'string' as const, nullable: false, nullCount: 0 },
          { name: 'b', type: 'integer' as const, nullable: false, nullCount: 0 },
        ],
        rowCount: 1234,
      }
      render(<ResourcePreview resourceId="r1" format="CSV" schema={schema} />)
      expect(screen.getByText('Table: 2 columns × 1,234 rows')).toBeInTheDocument()
    })

    it('offers a map between the original and the table where it has a location, opening on the table', () => {
      const schema = {
        columns: [
          { name: '緯度', type: 'float' as const, nullable: false, nullCount: 0 },
          { name: '経度', type: 'float' as const, nullable: false, nullCount: 0 },
          {
            name: 'geometry',
            type: 'geometry' as const,
            nullable: true,
            nullCount: 0,
            fromLocation: true as const,
          },
        ],
        rowCount: 2,
      }
      render(<ResourcePreview resourceId="r1" format="CSV" schema={schema} />)
      const badges = ['Original (CSV)', 'Map', 'Table'].map((label) => screen.getByText(label))
      expect(badges[0].compareDocumentPosition(badges[1])).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
      expect(badges[1].compareDocumentPosition(badges[2])).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
      expect(screen.getByTestId('data-explorer')).toBeVisible()
      expect(screen.queryByTestId('table-map')).not.toBeInTheDocument()
    })

    it('offers no map for a table with no location', () => {
      const schema = {
        columns: [{ name: 'a', type: 'string' as const, nullable: false, nullCount: 0 }],
        rowCount: 1,
      }
      render(<ResourcePreview resourceId="r1" format="CSV" schema={schema} />)
      expect(screen.queryByText('Map')).not.toBeInTheDocument()
    })

    it('gives no size where the schema holds no columns', () => {
      render(<ResourcePreview resourceId="r1" format="CSV" schema={schemaWith()} />)
      expect(screen.queryByText(/^Table:/)).not.toBeInTheDocument()
    })
  })

  describe('Text format preview', () => {
    it('shows a JSON whose records made a table as the table, the file a toggle away', () => {
      const schema = {
        columns: [{ name: 'id', type: 'string' as const, nullable: false, nullCount: 0 }],
        rowCount: 2,
      }
      render(<ResourcePreview resourceId="r-json" format="JSON" schema={schema} />)

      expect(screen.getByTestId('data-explorer')).toBeInTheDocument()
      expect(screen.getByText('Original (JSON)')).toBeInTheDocument()
      expect(screen.queryByTestId('json-preview')).not.toBeInTheDocument()
    })

    it('should route JSON to JsonPreview component', () => {
      render(<ResourcePreview resourceId="r1" format="JSON" />)
      expect(screen.getByTestId('json-preview')).toBeInTheDocument()
    })

    it('should show raw text preview for XML format', async () => {
      mockClientFetch.mockResolvedValueOnce({
        ok: true,
        headers: new Headers({
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Detected-Encoding': 'UTF8',
        }),
        arrayBuffer: async () => new TextEncoder().encode('<root/>').buffer,
      } as Response)

      render(<ResourcePreview resourceId="r1" format="XML" />)

      await waitFor(() => {
        expect(screen.getByText('<root/>')).toBeInTheDocument()
      })
    })

    it('should route GeoJSON to GeoJsonPreview component', () => {
      render(<ResourcePreview resourceId="r1" format="GeoJSON" />)
      expect(screen.getByTestId('geojson-preview')).toBeInTheDocument()
    })

    it('should show not-available for unsupported formats like RDF', () => {
      render(<ResourcePreview resourceId="r1" format="RDF" />)
      expect(screen.getByText('Preview is not available for this format')).toBeInTheDocument()
    })
  })

  describe('PDF preview', () => {
    it('should render iframe with /preview endpoint for PDF format', async () => {
      mockClientFetch.mockResolvedValueOnce({ ok: true } as Response)
      render(<ResourcePreview resourceId="r1" format="PDF" />)

      await waitFor(() => {
        const iframe = document.querySelector('iframe')
        expect(iframe).not.toBeNull()
        expect(iframe!.getAttribute('src')).toBe('/api/v1/resources/r1/preview')
      })
    })
  })

  describe('ibisOffice preview (the default, ADR-065)', () => {
    it('draws the original of each format ibisOffice reads, beside its extracted text', () => {
      for (const format of ['XLSX', 'XLS', 'DOCX', 'DOC', 'PPTX', 'PPT']) {
        const { unmount } = render(<ResourcePreview resourceId="r1" format={format} />)
        expect(screen.getByText(`Original (${format})`)).toBeInTheDocument()
        expect(screen.getByText('Extracted text')).toBeInTheDocument()
        expect(screen.getByTestId('ibis-office-preview')).toHaveTextContent(
          `ibisOffice ${format} r1`
        )
        unmount()
      }
    })

    it('draws a non-public dataset’s file too: it never leaves the visitor’s browser', () => {
      render(<ResourcePreview resourceId="r1" format="XLSX" notPublic />)
      expect(screen.getByTestId('ibis-office-preview')).toBeInTheDocument()
    })

    it('opens on the extracted text of a file that took a tab down, the original a tab away', async () => {
      mockClientFetch.mockResolvedValue(new Response(null, { status: 404 }))
      // What a tab that died drawing version 3 of the file left behind
      localStorage.setItem('kukan:original-draw:r1:3:gone', String(Date.now() - 60_000))
      render(<ResourcePreview resourceId="r1" format="XLSX" version={3} />)

      expect(screen.getByText('Original (XLSX)')).toBeInTheDocument()
      expect(screen.queryByTestId('ibis-office-preview')).not.toBeInTheDocument()
      await waitFor(() =>
        expect(mockClientFetch).toHaveBeenCalledWith('/api/v1/resources/r1/document-text')
      )

      screen.getByText('Original (XLSX)').click()
      expect(await screen.findByTestId('ibis-office-preview')).toBeInTheDocument()
      localStorage.clear()
    })

    it('draws a later version of a file that crashed a tab', () => {
      localStorage.setItem('kukan:original-draw:r1:3:gone', String(Date.now() - 60_000))
      render(<ResourcePreview resourceId="r1" format="XLSX" version={4} />)
      expect(screen.getByTestId('ibis-office-preview')).toBeInTheDocument()
      localStorage.clear()
    })

    it('puts a workbook read as a table behind one row: original, table, text, opening on the original (ADR-057)', async () => {
      render(<ResourcePreview resourceId="r1" format="XLSX" hasTable />)

      const labels = screen
        .getAllByText(/^(Original \(XLSX\)|Table|Extracted text)$/)
        .map((b) => b.textContent)
      expect(labels.map((l) => (/^Original/.test(l!) ? 0 : /^Table/.test(l!) ? 1 : 2))).toEqual([
        0, 1, 2,
      ])
      expect(await screen.findByTestId('ibis-office-preview')).toBeInTheDocument()
      expect(screen.queryByTestId('data-explorer')).not.toBeInTheDocument()
      screen.getByText('Table').click()
      expect(await screen.findByTestId('data-explorer')).toBeInTheDocument()
    })

    it('opens a workbook read as a table on the table where its original took a tab down', async () => {
      mockClientFetch.mockResolvedValue(new Response(null, { status: 404 }))
      localStorage.setItem('kukan:original-draw:r1:3:gone', String(Date.now() - 60_000))
      render(<ResourcePreview resourceId="r1" format="XLSX" version={3} hasTable />)

      expect(await screen.findByTestId('data-explorer')).toBeInTheDocument()
      expect(screen.queryByTestId('ibis-office-preview')).not.toBeInTheDocument()
      localStorage.clear()
    })

    it('opens a workbook read as a table on the table where asked, its original a badge away', async () => {
      render(<ResourcePreview resourceId="r1" format="XLSX" hasTable opensOnTable />)

      expect(screen.getByTestId('data-explorer')).toBeInTheDocument()
      expect(screen.queryByTestId('ibis-office-preview')).not.toBeInTheDocument()
      screen.getByText('Original (XLSX)').click()
      expect(await screen.findByTestId('ibis-office-preview')).toBeInTheDocument()
    })

    it('draws a workbook not read as a table as its original', () => {
      render(<ResourcePreview resourceId="r1" format="XLS" hasTable={false} />)
      expect(screen.queryByTestId('data-explorer')).not.toBeInTheDocument()
      expect(screen.getByTestId('ibis-office-preview')).toBeInTheDocument()
    })

    it('draws a workbook as its original at once where nothing says whether it is a table', () => {
      render(<ResourcePreview resourceId="r1" format="XLSX" />)
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
      expect(screen.getByTestId('ibis-office-preview')).toBeInTheDocument()
    })

    it('never hands a file to Microsoft’s viewer', () => {
      render(<ResourcePreview resourceId="r1" format="XLSX" url="https://example.com/data.xlsx" />)
      expect(document.querySelector('iframe')).toBeNull()
    })
  })

  describe('Office Online preview', () => {
    it('should show local-unavailable for uploaded XLSX on localhost', () => {
      render(<ResourcePreview resourceId="r1" format="XLSX" officePreviewViewer="office-online" />)
      expect(
        screen.getByText(
          'Office preview is not available in local environments. Download the file to view it.'
        )
      ).toBeInTheDocument()
    })

    it('should show local-unavailable for uploaded DOCX on localhost', () => {
      render(<ResourcePreview resourceId="r1" format="DOCX" officePreviewViewer="office-online" />)
      expect(
        screen.getByText(
          'Office preview is not available in local environments. Download the file to view it.'
        )
      ).toBeInTheDocument()
    })

    it('should render Office Online iframe when external URL is provided', () => {
      render(
        <ResourcePreview
          resourceId="r1"
          format="XLSX"
          url="https://example.com/data.xlsx"
          officePreviewViewer="office-online"
        />
      )
      const iframe = document.querySelector('iframe')
      expect(iframe).not.toBeNull()
      expect(iframe!.getAttribute('src')).toContain('view.officeapps.live.com')
      expect(iframe!.getAttribute('src')).toContain(
        encodeURIComponent('https://example.com/data.xlsx')
      )
    })

    it('should render Office Online iframe for DOC with external URL', () => {
      render(
        <ResourcePreview
          resourceId="r1"
          format="DOC"
          url="https://example.com/report.doc"
          officePreviewViewer="office-online"
        />
      )
      const iframe = document.querySelector('iframe')
      expect(iframe).not.toBeNull()
      expect(iframe!.getAttribute('src')).toContain('view.officeapps.live.com')
    })

    it('offers only the extracted text of a non-public dataset’s Office file, never the viewer', async () => {
      mockClientFetch.mockResolvedValue(new Response(null, { status: 404 }))
      render(
        <ResourcePreview
          resourceId="r1"
          format="XLSX"
          url="https://example.com/data.xlsx"
          notPublic
          officePreviewViewer="office-online"
        />
      )
      await waitFor(() =>
        expect(mockClientFetch).toHaveBeenCalledWith('/api/v1/resources/r1/document-text')
      )
      expect(document.querySelector('iframe')).toBeNull()
      expect(screen.queryByText(/^Original/)).not.toBeInTheDocument()
    })

    it('should route XLS to Office Online preview (not generic not-available)', () => {
      render(<ResourcePreview resourceId="r1" format="XLS" officePreviewViewer="office-online" />)
      expect(screen.queryByText('Preview is not available for this format')).not.toBeInTheDocument()
    })

    it('draws an Ichitaro original in ibisOffice, whichever viewer the site chose for Office', () => {
      for (const format of ['JTD', 'JTT']) {
        const { unmount } = render(
          <ResourcePreview resourceId="r1" format={format} officePreviewViewer="office-online" />
        )
        expect(screen.getByText(`Original (${format})`)).toBeInTheDocument()
        expect(screen.getByText('Extracted text')).toBeInTheDocument()
        expect(screen.getByTestId('ibis-office-preview')).toHaveTextContent(
          `ibisOffice ${format} r1`
        )
        unmount()
      }
    })

    it('offers the extracted text of the formats before 2007, as of the ones after', () => {
      for (const format of ['XLS', 'DOC', 'PPT']) {
        const { unmount } = render(
          <ResourcePreview resourceId="r1" format={format} officePreviewViewer="office-online" />
        )
        expect(screen.getByText(`Original (${format})`)).toBeInTheDocument()
        expect(screen.getByText('Extracted text')).toBeInTheDocument()
        unmount()
      }
    })
  })
})

describe('a file its malware scan keeps from being served', () => {
  const columns = [{ name: 'a', type: 'string' as const, nullable: true }]
  const notice = () => screen.queryByText(/being scanned for malware/)

  it.each(['PNG', 'MP4', 'TXT', 'HTML', 'JSON'])('says so in place of a %s', (format) => {
    render(<ResourcePreview resourceId="r1" format={format} fileScan="pending" />)
    expect(notice()).toBeInTheDocument()
    expect(mockClientFetch).not.toHaveBeenCalled()
  })

  it('still shows the table made of it', () => {
    render(
      <ResourcePreview
        resourceId="r1"
        format="CSV"
        fileScan="pending"
        schema={{ columns, rowCount: 1 } as never}
      />
    )
    expect(screen.getByTestId('data-explorer')).toBeInTheDocument()
    screen.getByRole('button', { name: /CSV/ }).click()
    expect(mockClientFetch).not.toHaveBeenCalled()
  })

  it.each(['CSV', 'JSON'])(
    'keeps the table of a %s being worked with as the scan ends',
    (format) => {
      const preview = (fileScan: 'pending' | null) => (
        <ResourcePreview
          resourceId="r1"
          format={format}
          fileScan={fileScan}
          schema={{ columns, rowCount: 1 } as never}
        />
      )
      const { rerender } = render(preview('pending'))
      const table = screen.getByTestId('data-explorer')
      rerender(preview(null))
      expect(screen.getByTestId('data-explorer')).toBe(table)
    }
  )

  it('opens a GeoJSON on the notice, its map being drawn from the file', () => {
    render(
      <ResourcePreview
        resourceId="r1"
        format="GEOJSON"
        fileScan="infected"
        schema={{ columns, rowCount: 1 } as never}
      />
    )
    expect(screen.getByText(/found a problem/)).toBeInTheDocument()
    expect(screen.queryByTestId('geojson-preview')).toBeNull()
    expect(screen.getByRole('button', { name: 'Table' })).toBeInTheDocument()
  })

  it('offers the extracted text of a document', () => {
    render(<ResourcePreview resourceId="r1" format="PDF" fileScan="pending" />)
    expect(notice()).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /text/i })).toBeInTheDocument()
  })
})
