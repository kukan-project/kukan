import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
import { LAKE_LEFT_OUT_KEY } from '@kukan/lake'
import { LOCATION_RULES_VERSION } from '@kukan/vocabulary'
import { interpretCsv } from '@/pipeline/interpret/table/csv'

/**
 * A table's location (ADR-073 §10): a pair of latitude and longitude columns,
 * judged over a real interpretation, and the point column it adds.
 */
describe('interpretCsv — location', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kukan-location-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  async function interpret(rows: string[][], { profile = true } = {}) {
    const csvPath = join(dir, 'in.csv')
    const parquetPath = join(dir, 'out.parquet')
    writeFileSync(csvPath, rows.map((r) => r.join(',')).join('\n') + '\n')
    const result = await interpretCsv(csvPath, parquetPath, {
      ...(profile && {
        profile: { path: join(dir, 'profile.ndjson.zst'), vocabularyPacks: [] },
      }),
    })
    return { ...result, parquetPath }
  }

  /** The Parquet's rows, the point as text, and its key-value metadata. */
  async function parquet(path: string, point: string) {
    const instance = await DuckDBInstance.create(':memory:')
    const conn = await instance.connect()
    try {
      const rows = (
        await conn.runAndReadAll(
          `SELECT ST_AsText("${point}") AS point FROM read_parquet('${path}', file_row_number = true) ` +
            'ORDER BY file_row_number'
        )
      ).getRowObjectsJson()
      const kv = (
        await conn.runAndReadAll(
          `SELECT decode(key) AS k, decode(value) AS v FROM parquet_kv_metadata('${path}')`
        )
      ).getRowObjectsJson()
      return {
        points: rows.map((r) => r.point),
        kv: Object.fromEntries(kv.map((r) => [r.k, r.v])),
      }
    } finally {
      conn.closeSync()
      instance.closeSync()
    }
  }

  const places = [
    ['名称', '緯度', '経度'],
    ['青森市役所', '40.8244', '140.74'],
    ['弘前市役所', '40.6031', '140.4642'],
    ['八戸市役所', '40.5123', '141.4883'],
    ['未登録', '', ''],
    ['未測量', '0', '0'],
  ]

  it('adds the points of a pair, marked as one layer 2 leaves out', async () => {
    const { schema, profile, parquetPath } = await interpret(places)
    expect(schema.columns.map((c) => c.name)).toEqual(['名称', '緯度', '経度', 'geometry'])
    expect(schema.columns[3]).toMatchObject({ type: 'geometry', fromLocation: true })

    const { points, kv } = await parquet(parquetPath, 'geometry')
    expect(points).toEqual([
      'POINT (140.74 40.8244)',
      'POINT (140.4642 40.6031)',
      'POINT (141.4883 40.5123)',
      null,
      null,
    ])
    expect(JSON.parse(String(kv[LAKE_LEFT_OUT_KEY]))).toEqual(['geometry'])

    expect(profile!.location).toEqual({
      rules: LOCATION_RULES_VERSION,
      pair: { lat: '緯度', lon: '経度', geometry: 'geometry' },
      points: 3,
      extent: [140.4642, 40.5123, 141.4883, 40.8244],
    })
    expect(profile!.columns[1].vocabulary).toMatchObject({
      concept: 'location',
      scheme: 'world-geodetic',
      representation: 'decimal-degrees',
      axis: 'lat',
      pair: '経度',
      share: 1,
    })
    expect(profile!.columns[2].vocabulary).toMatchObject({ axis: 'lon', pair: '緯度' })
    // On a site with no pack: a location is the core's
    expect(profile!.search?.vocab_meanings).toEqual(['location:point'])
  })

  it('takes no point from a row out of range', async () => {
    // Few enough among the rows for the pair to stand
    const many = Array.from({ length: 20 }, (_, i) => [`地点${i}`, `40.${i + 10}`, `140.${i + 10}`])
    const rows = [places[0], ...many, ['誤記', '140.5', '40.5']]
    const { parquetPath } = await interpret(rows)
    expect((await parquet(parquetPath, 'geometry')).points.at(-1)).toBeNull()
  })

  it('names the point column past one the table has', async () => {
    const rows = places.map((r, i) => [...r, i === 0 ? 'Geometry' : 'x'])
    const { schema } = await interpret(rows)
    expect(schema.columns.at(-1)).toMatchObject({ name: 'geometry_2', fromLocation: true })
  })

  it('makes the point column for a caller that wants the table alone', async () => {
    // A lake retry or rebuild: the same columns whichever path wrote them
    const { schema } = await interpret(places, { profile: false })
    expect(schema.columns.at(-1)).toMatchObject({ name: 'geometry', fromLocation: true })
  })

  it('leaves two pairs for a person, with no point column', async () => {
    const rows = [
      ['施設_緯度', '施設_経度', '入口_緯度', '入口_経度'],
      ['40.8244', '140.74', '40.8245', '140.7401'],
      ['40.6031', '140.4642', '40.6032', '140.4643'],
    ]
    const { schema, profile } = await interpret(rows)
    expect(schema.columns.some((c) => c.type === 'geometry')).toBe(false)
    expect(profile!.location).toEqual({ rules: LOCATION_RULES_VERSION })
    expect(profile!.columns.map((c) => c.vocabulary)).toEqual(
      Array.from({ length: 4 }, () => expect.objectContaining({ undecided: 'several-pairs' }))
    )
    expect(profile!.search?.vocab_meanings).toBeUndefined()
  })

  it('records the rules a table with no pair was read under', async () => {
    const { schema, profile } = await interpret([
      ['名称', '定員'],
      ['a', '10'],
    ])
    expect(schema.columns).toHaveLength(2)
    expect(profile!.location).toEqual({ rules: LOCATION_RULES_VERSION })
  })
})
