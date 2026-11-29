import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { ExplorerTable } from '../explorer-table'

// Leaflet draws nothing in jsdom: what the small map is handed is the test
vi.mock('@/components/preview/geojson-map', () => ({
  default: ({ data, height }: { data: unknown; height: number }) => (
    <div data-testid="shape-map" data-height={height}>
      {JSON.stringify(data)}
    </div>
  ),
}))

function renderRows(rows: Record<string, string | null>[]) {
  return render(
    <table>
      <ExplorerTable
        columns={['name']}
        rows={rows}
        sort={null}
        filters={[]}
        onSortChange={vi.fn()}
        onFilterApply={vi.fn()}
        onFilterClear={vi.fn()}
      />
    </table>
  )
}

describe('ExplorerTable', () => {
  it('tells a cell with no value from an empty string and from a value spelling the label', () => {
    renderRows([{ name: null }, { name: '' }, { name: '(no value)' }])
    const cells = screen.getAllByRole('cell')

    // Drawn from an attribute, so copying the cell copies nothing
    const none = cells[0].querySelector('[data-label]')!
    expect(none).toHaveAttribute('data-label', '(no value)')
    expect(none).toHaveAttribute('title', 'No value (NULL)')
    expect(cells[0]).toHaveTextContent(/^$/)

    expect(cells[1].querySelector('[data-label]')).toBeNull()
    expect(cells[1]).toHaveTextContent(/^$/)

    expect(cells[2].querySelector('[data-label]')).toBeNull()
    expect(cells[2]).toHaveTextContent('(no value)')
  })

  it('shows a shape by its summary, and its own map when pressed (ADR-066)', async () => {
    const polygon = {
      type: 'Polygon',
      coordinates: [
        [
          [139.7, 35.6],
          [139.8, 35.6],
          [139.8, 35.7],
          [139.7, 35.6],
        ],
      ],
    }
    render(
      <table>
        <ExplorerTable
          columns={['name', 'geometry']}
          rows={[{ name: 'a', geometry: JSON.stringify(polygon) }]}
          sort={null}
          filters={[]}
          schemaColumns={[
            { name: 'name', type: 'string', nullable: false, nullCount: 0 },
            { name: 'geometry', type: 'geometry', nullable: true, nullCount: 0 },
          ]}
          onSortChange={vi.fn()}
          onFilterApply={vi.fn()}
          onFilterClear={vi.fn()}
        />
      </table>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Polygon (4 points)' }))
    const map = await screen.findByTestId('shape-map')
    expect(JSON.parse(map.textContent!)).toEqual(polygon)
  })
})
