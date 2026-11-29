import { describe, it, expect } from 'vitest'
import { isShapeSummary, shapeSummaryOf } from '../shape-summary'

describe('shapeSummaryOf', () => {
  it('keeps a point its position', () => {
    expect(shapeSummaryOf({ type: 'Point', coordinates: [139.75, 35.65] })).toEqual({
      type: 'Point',
      points: 1,
      parts: null,
      coordinates: [139.75, 35.65],
    })
  })

  it('counts every position of a polygon, its holes included', () => {
    const ring = (n: number) => [
      [n, n],
      [n + 1, n],
      [n + 1, n + 1],
      [n, n],
    ]
    expect(shapeSummaryOf({ type: 'Polygon', coordinates: [ring(0), ring(10)] })).toEqual({
      type: 'Polygon',
      points: 8,
      parts: null,
      coordinates: null,
    })
  })

  it('counts the parts of a Multi- kind and of a collection', () => {
    expect(
      shapeSummaryOf({
        type: 'MultiPoint',
        coordinates: [
          [0, 0],
          [1, 1],
          [2, 2],
        ],
      })
    ).toMatchObject({ points: 3, parts: 3 })
    expect(
      shapeSummaryOf({
        type: 'GeometryCollection',
        geometries: [
          { type: 'Point', coordinates: [1, 2, 3] },
          {
            type: 'LineString',
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
        ],
      })
    ).toEqual({ type: 'GeometryCollection', points: 3, parts: 2, coordinates: null })
  })

  it('takes no value as no shape', () => {
    expect(shapeSummaryOf(null)).toBeNull()
    expect(shapeSummaryOf('{"type":"Point"}')).toBeNull()
    expect(shapeSummaryOf({ coordinates: [1, 2] })).toBeNull()
  })
})

describe('isShapeSummary', () => {
  it('tells a summary from the values a cell otherwise holds', () => {
    expect(isShapeSummary({ type: 'Point', points: 1, parts: null, coordinates: [1, 2] })).toBe(
      true
    )
    expect(isShapeSummary('Point')).toBe(false)
    expect(isShapeSummary(null)).toBe(false)
    expect(isShapeSummary({ type: 'Point', coordinates: [1, 2] })).toBe(false)
  })
})
