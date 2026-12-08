import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { ResourceColumn, ResourceSchema } from '@kukan/shared'
import { TableMap, TABLE_MAP_CELL_LIMIT, TABLE_MAP_ROW_LIMIT, pointFeatures } from '../table-map'

const reads = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], columns: [] as string[] }))
vi.mock('hyparquet', () => ({
  asyncBufferFromUrl: async () => ({}),
  parquetMetadataAsync: async () => ({ schema: [] }),
  parquetReadObjects: async ({ columns }: { columns: string[] }) => {
    reads.columns = columns
    return reads.rows
  },
}))
vi.mock('@/lib/parquet-codecs', () => ({ compressors: {} }))
vi.mock('@/lib/parquet-decimals', () => ({
  withUnscaledDecimals: (metadata: unknown) => ({ metadata, scales: new Map() }),
  spellDecimals: (rows: unknown) => rows,
}))
// The map itself is Leaflet; stand in for it with what it was given
vi.mock('next/dynamic', () => ({
  default: () =>
    function GeoJsonMapStub({ data }: { data: GeoJSON.FeatureCollection }) {
      return <div data-testid="geojson-map">{data.features.length}</div>
    },
}))

const column = (name: string, type: ResourceColumn['type'], extra = {}): ResourceColumn =>
  ({ name, type, nullable: true, nullCount: 0, ...extra }) as ResourceColumn
const point = (lon: number, lat: number) => ({ type: 'Point', coordinates: [lon, lat] })

const schema: ResourceSchema = {
  columns: [
    column('名称', 'string'),
    column('緯度', 'float'),
    column('経度', 'float'),
    column('geometry', 'geometry', { fromLocation: true }),
  ],
  rowCount: 3,
}

beforeEach(() => {
  reads.rows = []
  reads.columns = []
})

describe('pointFeatures', () => {
  it('makes a feature of each row with a point, its other values the popup’s', () => {
    const others = schema.columns.slice(0, 3)
    const rows = [
      { 名称: '青森市役所', 緯度: 40.8244, 経度: 140.74, geometry: point(140.74, 40.8244) },
      { 名称: '未登録', 緯度: null, 経度: null, geometry: null },
    ]
    expect(pointFeatures(rows, 'geometry', others)).toEqual({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: point(140.74, 40.8244),
          properties: { 名称: '青森市役所', 緯度: '40.8244', 経度: '140.74' },
        },
      ],
    })
  })
})

describe('TableMap', () => {
  it('draws the points read from the table, with the columns the popups show', async () => {
    reads.rows = [
      { 名称: 'a', 緯度: 40.8, 経度: 140.7, geometry: point(140.7, 40.8) },
      { 名称: 'b', 緯度: null, 経度: null, geometry: null },
    ]
    render(<TableMap resourceId="r1" schema={schema} point="geometry" />)
    expect(await screen.findByTestId('geojson-map')).toHaveTextContent('1')
    expect(reads.columns).toEqual(['geometry', '名称', '緯度', '経度'])
  })

  it.each([
    ['long', { rowCount: TABLE_MAP_ROW_LIMIT + 1 }],
    [
      'wide',
      {
        rowCount: TABLE_MAP_ROW_LIMIT,
        columns: Array.from({ length: TABLE_MAP_CELL_LIMIT / TABLE_MAP_ROW_LIMIT + 1 }, (_, i) =>
          column(`c${i}`, 'string')
        ),
      },
    ],
  ])('says a table too %s to draw is for the table view', (_, size) => {
    render(<TableMap resourceId="r1" schema={{ ...schema, ...size }} point="geometry" />)
    expect(screen.getByText(/too large to draw on a map/)).toBeInTheDocument()
    expect(screen.queryByTestId('geojson-map')).not.toBeInTheDocument()
  })
})
