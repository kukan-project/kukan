import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { TableProfileLine } from '@kukan/shared'
import { DuckDBInstance } from '@duckdb/node-api'
import {
  flatten,
  interpretJson,
  jsonNestsDeeperThan,
  jsonStartsWithObject,
  leafNameBytes,
  retype,
  settledReason,
  structFields,
} from '@/pipeline/interpret/table/json'

const MAX_OBJECT = 16 * 1024 * 1024

/** JSON records as DuckDB reads them (ADR-063 extension), over a real interpretation. */
describe('interpretJson', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kukan-json-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  async function interpret(json: string, withProfile = true) {
    const jsonPath = join(dir, 'in.json')
    writeFileSync(jsonPath, json)
    const parquetPath = join(dir, 'out.parquet')
    const profilePath = withProfile ? join(dir, 'profile.ndjson.zst') : undefined
    const result = await interpretJson(
      jsonPath,
      parquetPath,
      profilePath === undefined ? undefined : { path: profilePath, vocabularyPacks: [] },
      undefined,
      MAX_OBJECT
    )
    return { ...result, parquetPath, profilePath }
  }

  const profileLines = (path: string): TableProfileLine[] =>
    zstdDecompressSync(readFileSync(path))
      .toString('utf-8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as TableProfileLine)

  it('reads a top-level array of objects as a table, nested objects as path-named columns', async () => {
    const records = Array.from({ length: 12 }, (_, i) => ({
      name: `施設${i}`,
      kind: i % 2 ? '公園' : '広場',
      contact: { phone: `03-0000-${String(i).padStart(4, '0')}`, address: { city: '港区' } },
      links: [{ uri: `https://example.jp/${i}` }],
      note: i % 3 ? null : '駐車場は、正面にあります。',
    }))
    const { schema, reason, parquetPath, profile } = await interpret(JSON.stringify(records))

    expect(reason).toBeUndefined()
    expect(schema.rowCount).toBe(12)
    expect(schema.columns.map((c) => c.name)).toEqual([
      'name',
      'kind',
      'contact_phone',
      'contact_address_city',
      'links',
      'note',
    ])
    expect(schema.geometryTypes).toBeUndefined()
    expect(existsSync(parquetPath)).toBe(true)
    // The array is JSON text in its column, not a column per element
    expect(schema.columns.find((c) => c.name === 'links')).toMatchObject({
      type: 'string',
      distinctCount: 12,
    })
    // Roles by the same rules as a CSV's (ADR-063 §決定 1), one per column
    const roles = profile?.columns.map((c) => c.role)
    expect(roles).toHaveLength(6)
    expect(roles?.[5]).toBe('free-text')
    expect(roles?.[1]).toBe('category')
  })

  it('reads the one array under a key, and leaves what sits beside it', async () => {
    const file = {
      title: '施設一覧',
      meta: { updated: '2026-10-01' },
      dataset: [
        { id: 'A1', name: '東公園', visitors: 120 },
        { id: 'A2', name: '西公園', visitors: 80 },
      ],
    }
    const { schema, reason } = await interpret(JSON.stringify(file))

    expect(reason).toBeUndefined()
    expect(schema.rowCount).toBe(2)
    expect(schema.columns.map((c) => [c.name, c.type])).toEqual([
      ['id', 'string'],
      ['name', 'string'],
      ['visitors', 'integer'],
    ])
  })

  it('reads a FeatureCollection by its properties, its shapes as one column and their kinds', async () => {
    const features = [
      {
        type: 'Feature',
        properties: { 名称: '区役所', 所在地: '芝公園一丁目' },
        geometry: { type: 'Point', coordinates: [139.75, 35.65] },
      },
      {
        type: 'Feature',
        properties: { 名称: '公園', 所在地: '芝公園四丁目' },
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [139.74, 35.65],
              [139.75, 35.65],
              [139.75, 35.66],
              [139.74, 35.65],
            ],
          ],
        },
      },
    ]
    const { schema, reason, profilePath } = await interpret(
      JSON.stringify({ type: 'FeatureCollection', name: 'facilities', features })
    )

    expect(reason).toBeUndefined()
    expect(schema.rowCount).toBe(2)
    expect(schema.columns.map((c) => c.name)).toEqual([
      '名称',
      '所在地',
      'geometry',
      'geometry_lon',
      'geometry_lat',
    ])
    expect(schema.geometryTypes).toEqual(['Point', 'Polygon'])
    // The Point's place is two numbers, taken out of its shape; the Polygon's row has none
    expect(schema.columns[3]).toMatchObject({
      type: 'float',
      fromShape: true,
      nullCount: 1,
      stats: { min: 139.75, max: 139.75 },
    })
    expect(schema.columns[4]).toMatchObject({
      type: 'float',
      fromShape: true,
      stats: { min: 35.65, max: 35.65 },
    })
    // Every shape, counted for missing values and nothing else: no key, no bounds
    expect(schema.columns[2]).toEqual({
      name: 'geometry',
      type: 'geometry',
      nullable: false,
      nullCount: 0,
    })
    // No coordinate reaches the index
    const texts = profileLines(profilePath!).map((l) => l.text)
    expect(texts).toContain('区役所')
    expect(texts.some((t) => t.includes('139.7'))).toBe(false)
  })

  it('reads every Point of a FeatureCollection as its longitude and latitude', async () => {
    const features = [139.7, 139.8].map((lon, i) => ({
      type: 'Feature',
      properties: { id: `P${i}` },
      geometry: { type: 'Point', coordinates: [lon, 35.6 + i] },
    }))
    const { schema } = await interpret(JSON.stringify({ type: 'FeatureCollection', features }))
    expect(schema.columns.map((c) => c.name)).toEqual([
      'id',
      'geometry',
      'geometry_lon',
      'geometry_lat',
    ])
    expect(schema.columns[2]).toMatchObject({ nullCount: 0, stats: { min: 139.7, max: 139.8 } })
    expect(schema.columns[3]).toMatchObject({ nullCount: 0, stats: { min: 35.6, max: 36.6 } })
  })

  it("keeps a feature's id where the file gives one, beside a property of the same name", async () => {
    const features = [1, 2].map((n) => ({
      type: 'Feature',
      id: n,
      properties: { id: `P${n}`, name: `校区${n}` },
      geometry: null,
    }))
    const { schema } = await interpret(JSON.stringify({ type: 'FeatureCollection', features }))
    expect(schema.columns.map((c) => c.name)).toEqual(['id', 'name', 'id_2', 'geometry'])
    // Every feature has one, all different: a key candidate
    expect(schema.columns[2]).toMatchObject({ type: 'integer', unique: true })
  })

  it('makes no id column where no feature has one', async () => {
    const features = [{ type: 'Feature', properties: { name: 'a' }, geometry: null }]
    const { schema } = await interpret(JSON.stringify({ type: 'FeatureCollection', features }))
    expect(schema.columns.map((c) => c.name)).toEqual(['name', 'geometry'])
  })

  it('keeps the shape column where every shape is null, for a later version to fill', async () => {
    const features = [
      { type: 'Feature', properties: { name: 'a' }, geometry: null },
      { type: 'Feature', properties: { name: 'b' }, geometry: null },
    ]
    const { schema } = await interpret(JSON.stringify({ type: 'FeatureCollection', features }))
    expect(schema.columns.map((c) => c.name)).toEqual(['name', 'geometry'])
    expect(schema.columns[1]).toMatchObject({ type: 'geometry', nullCount: 2 })
  })

  it('gives a FeatureCollection of lines their shapes and no place columns', async () => {
    const features = [
      {
        type: 'Feature',
        properties: { name: '道路' },
        geometry: {
          type: 'LineString',
          coordinates: [
            [139.7, 35.6],
            [139.8, 35.7],
          ],
        },
      },
    ]
    const { schema } = await interpret(JSON.stringify({ type: 'FeatureCollection', features }))
    expect(schema.columns.map((c) => c.name)).toEqual(['name', 'geometry'])
    expect(schema.geometryTypes).toEqual(['LineString'])
  })

  it('makes no point of the latitude and longitude a feature names, its shape being its own', async () => {
    const features = [139.7, 139.8].map((lon) => ({
      type: 'Feature',
      properties: { 緯度: 35.6, 経度: lon },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [lon, 35.6],
            [lon + 0.1, 35.6],
            [lon + 0.1, 35.7],
            [lon, 35.6],
          ],
        ],
      },
    }))
    const { schema } = await interpret(JSON.stringify({ type: 'FeatureCollection', features }))
    expect(schema.columns.map((c) => c.name)).toEqual(['緯度', '経度', 'geometry'])
    expect(schema.columns.some((c) => c.fromLocation)).toBe(false)
  })

  it('makes a point of a list of records naming latitude and longitude', async () => {
    const records = [139.7, 139.8].map((lon) => ({ 名称: 'a', 緯度: 35.6, 経度: lon }))
    const { schema } = await interpret(JSON.stringify(records))
    expect(schema.columns.at(-1)).toMatchObject({ name: 'geometry', fromLocation: true })
  })

  it('writes the shapes as GeoParquet that reads back as the GeoJSON it came from', async () => {
    const shapes = [
      { type: 'Point', coordinates: [139.75, 35.65] },
      {
        type: 'Polygon',
        coordinates: [
          [
            [139.74, 35.65],
            [139.75, 35.65],
            [139.75, 35.66],
            [139.74, 35.65],
          ],
        ],
      },
      { type: 'GeometryCollection', geometries: [{ type: 'Point', coordinates: [1, 2, 3] }] },
      null,
      // Too few coordinates: refused by the conversion
      { type: 'Point', coordinates: [1] },
    ]
    const features = shapes.map((geometry, i) => ({
      type: 'Feature',
      properties: { n: i, geometry: `property ${i}` },
      geometry,
    }))
    const { schema, parquetPath } = await interpret(
      JSON.stringify({ type: 'FeatureCollection', features })
    )
    // A property of the same name keeps it; the shape takes a suffix
    expect(schema.columns.map((c) => c.name)).toEqual([
      'n',
      'geometry',
      'geometry_2',
      'geometry_lon',
      'geometry_lat',
    ])
    expect(schema.columns[2]).toMatchObject({ type: 'geometry', nullCount: 2 })

    const instance = await DuckDBInstance.create(':memory:')
    const conn = await instance.connect()
    try {
      const [meta] = (
        await conn.runAndReadAll(
          `SELECT decode(value) AS geo FROM parquet_kv_metadata('${parquetPath}') WHERE decode(key) = 'geo'`
        )
      ).getRowObjectsJson() as { geo: string }[]
      expect(JSON.parse(meta.geo)).toMatchObject({
        primary_column: 'geometry_2',
        columns: { geometry_2: { encoding: 'WKB' } },
      })
      const rows = (
        await conn.runAndReadAll(
          `SELECT ST_AsGeoJSON(geometry_2)::VARCHAR AS g FROM '${parquetPath}' ORDER BY n`
        )
      ).getRowObjectsJson() as { g: string | null }[]
      expect(rows.map((r) => (r.g === null ? null : JSON.parse(r.g)))).toEqual([
        shapes[0],
        shapes[1],
        shapes[2],
        null,
        null,
      ])
    } finally {
      conn.closeSync()
      instance.closeSync()
    }
  })

  it('reads a shape whose coordinates are written as text, as published files often do', async () => {
    const shapes = [
      { type: 'Point', coordinates: ['139.75163', '35.658203', 0] },
      {
        type: 'LineString',
        coordinates: [
          ['1e2', '-3.5'],
          ['101', '-3'],
        ],
      },
      // Padded as a fixed-width export writes it
      { type: 'Point', coordinates: [' +0139.7 ', '035.60', '-00.5'] },
    ]
    const features = shapes.map((geometry, i) => ({
      type: 'Feature',
      properties: { n: i },
      geometry,
    }))
    const { schema, parquetPath } = await interpret(
      JSON.stringify({ type: 'FeatureCollection', features })
    )
    expect(schema.columns.find((c) => c.name === 'geometry')).toMatchObject({ nullCount: 0 })

    const instance = await DuckDBInstance.create(':memory:')
    const conn = await instance.connect()
    try {
      const rows = (
        await conn.runAndReadAll(
          `SELECT ST_AsGeoJSON(geometry)::VARCHAR AS g FROM '${parquetPath}' ORDER BY n`
        )
      ).getRowObjectsJson() as { g: string }[]
      expect(rows.map((r) => JSON.parse(r.g))).toEqual([
        { type: 'Point', coordinates: [139.75163, 35.658203, 0] },
        {
          type: 'LineString',
          coordinates: [
            [100, -3.5],
            [101, -3],
          ],
        },
        { type: 'Point', coordinates: [139.7, 35.6, -0.5] },
      ])
    } finally {
      conn.closeSync()
      instance.closeSync()
    }
  })

  it('gives points whose coordinates are all text their place columns too', async () => {
    const features = [
      ['139.75163', '35.658203'],
      ['139.7', 'not a number'],
    ].map((coordinates, i) => ({
      type: 'Feature',
      properties: { n: i },
      geometry: { type: 'Point', coordinates },
    }))
    const { schema, parquetPath } = await interpret(
      JSON.stringify({ type: 'FeatureCollection', features })
    )
    expect(schema.columns.map((c) => c.name)).toEqual([
      'n',
      'geometry',
      'geometry_lon',
      'geometry_lat',
    ])

    const instance = await DuckDBInstance.create(':memory:')
    const conn = await instance.connect()
    try {
      const rows = (
        await conn.runAndReadAll(
          `SELECT geometry_lon::DOUBLE AS lon, geometry_lat::DOUBLE AS lat FROM '${parquetPath}' ORDER BY n`
        )
      ).getRowObjectsJson()
      // Text that spells no number is no place, and the file still loads
      expect(rows).toEqual([
        { lon: 139.75163, lat: 35.658203 },
        { lon: 139.7, lat: null },
      ])
    } finally {
      conn.closeSync()
      instance.closeSync()
    }
  })

  it('refuses a FeatureCollection whose features carry no properties', async () => {
    const { reason } = await interpret(
      JSON.stringify({
        type: 'FeatureCollection',
        features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] } }],
      })
    )
    expect(reason).toBe('not-records')
  })

  it('reads objects one per line as the records they are', async () => {
    const lines = [
      { id: 1, tags: [{ k: 'a' }, { k: 'b' }] },
      { id: 2, tags: [{ k: 'c' }] },
    ]
    const { schema, reason } = await interpret(lines.map((l) => JSON.stringify(l)).join('\n'))

    expect(reason).toBeUndefined()
    expect(schema.rowCount).toBe(2)
    expect(schema.columns.map((c) => c.name)).toEqual(['id', 'tags'])
  })

  it('makes no table where a key repeated in the names under it makes them too long', async () => {
    const nested = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`k${i}`, i]))
    const { schema, reason } = await interpret(JSON.stringify([{ ['p'.repeat(900)]: nested }]))
    expect(schema.columns).toEqual([])
    expect(reason).toBe('column-names-too-long')
  })

  it('refuses a file that is one object past the size one value may have as too large, not as no record', async () => {
    // The reader buffers a value at least 16MB whatever it is told, so only a
    // file past that reaches the refusal
    const jsonPath = join(dir, 'big.json')
    writeFileSync(jsonPath, JSON.stringify({ dataset: [{ id: 1, text: 'x'.repeat(17_000_000) }] }))
    const { reason } = await interpretJson(
      jsonPath,
      join(dir, 'big.parquet'),
      undefined,
      undefined,
      16 * 1024 * 1024
    )
    expect(reason).toBe('too-large')
  })

  it('reads the geometry type as text where one feature typed it otherwise', async () => {
    const features = [
      {
        type: 'Feature',
        properties: { id: 'a' },
        geometry: { type: 'Point', coordinates: [139.7, 35.6] },
      },
      { type: 'Feature', properties: { id: 'b' }, geometry: { type: 1, coordinates: [] } },
    ]
    const { schema } = await interpret(JSON.stringify({ type: 'FeatureCollection', features }))
    // `1` is no shape GeoJSON has
    expect(schema.geometryTypes).toEqual(['Point'])
    expect(schema.columns.map((c) => c.name)).toEqual([
      'id',
      'geometry',
      'geometry_lon',
      'geometry_lat',
    ])
    expect(schema.columns[2]).toMatchObject({ nullCount: 1 })
    // A shape the conversion refuses is no shape, and its row still loads
    expect(schema.columns[1]).toMatchObject({ nullCount: 1 })
  })

  it('keeps every field of a record that has a key named like the table it is read into', async () => {
    const { schema, reason } = await interpret(JSON.stringify([{ src: { x: 1 }, id: 10 }]))
    expect(reason).toBeUndefined()
    expect(schema.columns.map((c) => c.name)).toEqual(['src_x', 'id'])
  })

  it("reads a key or a type that first appears past the reader's default sample", async () => {
    const records = Array.from({ length: 21_000 }, (_, i) =>
      i < 20_500 ? { id: i } : { id: i, extra: `x${i}` }
    )
    const { schema, reason } = await interpret(JSON.stringify(records), false)
    expect(reason).toBeUndefined()
    expect(schema.columns.map((c) => c.name)).toEqual(['id', 'extra'])
    expect(schema.columns[1]).toMatchObject({ nullCount: 20_500 })
  })

  it('reads a record of more keys than the reader would make a map of', async () => {
    const record = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`f${i}`, i]))
    const { schema, reason } = await interpret(JSON.stringify([record]), false)
    expect(reason).toBeUndefined()
    expect(schema.columns).toHaveLength(201)
  })

  it('reads records whose one key is json, and refuses an array of bare values', async () => {
    const records = await interpret(JSON.stringify([{ json: 'hello' }, { json: 'world' }]))
    expect(records.reason).toBeUndefined()
    expect(records.schema.columns.map((c) => c.name)).toEqual(['json'])
    expect((await interpret(JSON.stringify(['hello', 'world']))).reason).toBe('not-records')
  })

  it('types a value only as deep as the caller lets through, and gives what is past it as JSON text', async () => {
    // Deeper than MAX_JSON_DEPTH, which the caller refuses first; this is what is left behind it.
    // Not past 128, where DuckDB 2.0's reader refuses the file (the case below).
    const chain = (n: number) => '{"a":'.repeat(n) + '1' + '}'.repeat(n)
    const deep = await interpret(`[{"x":${chain(100)},"y":2}]`, false)
    expect(deep.reason).toBeUndefined()
    expect(deep.schema.columns.map((c) => c.type)).toEqual(['string', 'integer'])
    // As deep as the caller lets through (64, the array and the record among them): typed as ever
    const kept = await interpret(`[{"x":${chain(62)},"y":2}]`, false)
    expect(kept.schema.columns.map((c) => c.type)).toEqual(['integer', 'integer'])
  }, 20_000)

  it('settles a file nested thousands deep in seconds', async () => {
    let inner = '1'
    for (let i = 0; i < 3_000; i++) inner = `{"s":1,"c":${inner}}`
    const started = performance.now()
    expect((await interpret(`[${inner}]`, false)).reason).toBeDefined()
    expect(performance.now() - started).toBeLessThan(10_000)
  }, 20_000)

  it('settles an empty array as no columns, and a file of null as no records, without throwing', async () => {
    expect((await interpret('[]')).reason).toBe('no-columns')
    expect((await interpret('null')).reason).toBe('not-records')
  })

  it('reads objects one per line whose one key is json', async () => {
    const { schema, reason } = await interpret('{"json":"hello"}\n{"json":"world"}')
    expect(reason).toBeUndefined()
    expect(schema.rowCount).toBe(2)
  })

  it('finds the object behind more whitespace than any head would hold', async () => {
    const { schema, reason } = await interpret(
      ' '.repeat(1025) + JSON.stringify({ records: [{ id: 1 }, { id: 2 }] })
    )
    expect(reason).toBeUndefined()
    expect(schema.rowCount).toBe(2)
    expect(schema.columns.map((c) => c.name)).toEqual(['id'])
  })

  it('keeps every digit of an integer too large for a double, so two IDs stay two', async () => {
    const big =
      '[{"id":123456789012345678901,"n":{"k":123456789012345678902}},' +
      '{"id":123456789012345678902,"n":{"k":1}}]'
    const { schema, reason, parquetPath } = await interpret(big, false)
    expect(reason).toBeUndefined()
    expect(schema.columns.find((c) => c.name === 'id')).toMatchObject({
      type: 'string',
      distinctCount: 2,
      unique: true,
    })
    const conn = await (await DuckDBInstance.create(':memory:')).connect()
    const rows = (
      await conn.runAndReadAll(`SELECT id, n_k FROM read_parquet('${parquetPath}') ORDER BY id`)
    ).getRows()
    expect(rows).toEqual([
      ['123456789012345678901', '123456789012345678902'],
      ['123456789012345678902', '1'],
    ])
  })

  it('keeps every digit under a key and in a FeatureCollection too', async () => {
    const underKey = await interpret(
      '{"dataset":[{"id":123456789012345678901},{"id":123456789012345678902}]}',
      false
    )
    expect(underKey.schema.columns[0]).toMatchObject({ type: 'string', distinctCount: 2 })
    const features = await interpret(
      '{"type":"FeatureCollection","features":[' +
        '{"type":"Feature","id":123456789012345678901,"properties":{"p":123456789012345678901},"geometry":null},' +
        '{"type":"Feature","id":123456789012345678902,"properties":{"p":123456789012345678902},"geometry":null}]}',
      false
    )
    expect(features.schema.columns.map((c) => [c.name, c.type, c.distinctCount])).toEqual([
      ['p', 'string', 2],
      ['id', 'string', 2],
      ['geometry', 'geometry', undefined],
    ])
  })

  it('refuses keys that differ only in case, nested or at the top, and keeps a key that only looks renamed', async () => {
    expect((await interpret('[{"properties":{"id":1,"ID":2}}]')).reason).toBe('not-records')
    expect((await interpret('[{"id":1,"ID":2}]')).reason).toBe('not-records')
    // Where re-reading a large integer would have lost the renamed key's values
    expect((await interpret('[{"id":1,"ID":2,"big":123456789012345678901}]')).reason).toBe(
      'not-records'
    )
    // A name DuckDB tells apart by more than ASCII case has several spellings
    const accented = await interpret('[{"ä":1,"Ä":2,"Ä_1":3}]', false)
    expect(accented.reason).toBe('not-records')
    const legit = await interpret('[{"id":1,"id_1":2}]', false)
    expect(legit.reason).toBeUndefined()
    expect(legit.schema.columns.map((c) => c.name)).toEqual(['id', 'id_1'])
    // Named like a renaming, but the file's own keys
    const ownKey = await interpret('[{"ID":1,"id_1":2}]', false)
    expect(ownKey.reason).toBeUndefined()
    expect(ownKey.schema.columns.map((c) => c.name)).toEqual(['ID', 'id_1'])
  })

  it('refuses an object that is not a list of records', async () => {
    expect((await interpret(JSON.stringify({ a: 1, b: { c: 'x' } }))).reason).toBe('not-records')
    expect((await interpret(JSON.stringify({ x: [{ a: 1 }], y: [{ b: 2 }] }))).reason).toBe(
      'not-records'
    )
  })

  it('refuses an array of anything but objects, and a file that is not JSON', async () => {
    expect((await interpret('[1, 2, 3]')).reason).toBe('not-records')
    expect((await interpret('["a", "b"]')).reason).toBe('not-records')
    expect((await interpret('{"a": [1, 2')).reason).toBe('not-records')
  })

  it('keeps a value the reader could give no one type as its text', async () => {
    const records = [
      { id: 1, extra: 'plain' },
      { id: 2, extra: 42 },
      { id: 3, extra: { nested: true } },
    ]
    const { schema, reason, parquetPath } = await interpret(JSON.stringify(records), false)

    expect(reason).toBeUndefined()
    expect(schema.columns.find((c) => c.name === 'extra')).toMatchObject({ type: 'string' })
    // A bare string comes out as itself, not as the quoted JSON of it
    const conn = await (await DuckDBInstance.create(':memory:')).connect()
    const values = (
      await conn.runAndReadAll(`SELECT extra FROM read_parquet('${parquetPath}') ORDER BY id`)
    )
      .getRows()
      .map((r) => r[0])
    expect(values).toEqual(['plain', '42', '{"nested":true}'])
  })

  it('tells a file that is one object from an array by its first byte', async () => {
    const head = (text: string) => jsonStartsWithObject(Readable.from([Buffer.from(text)]))
    expect(await head('\uFEFF \n {"a": []}')).toBe(true)
    expect(await head('\n[{"a": 1}]')).toBe(false)
    // Past any one chunk of whitespace
    expect(await jsonStartsWithObject(Readable.from([' '.repeat(2048), '\t\n', '{"a": 1}']))).toBe(
      true
    )
    expect(await head('   ')).toBe(false)
  })
})

describe('jsonNestsDeeperThan', () => {
  const deeper = (text: string | string[], max: number) =>
    jsonNestsDeeperThan(Readable.from([text].flat().map((t) => Buffer.from(t))), max)

  it('counts arrays, objects and the two mixed', async () => {
    expect(await deeper('[[[1]]]', 2)).toBe(true)
    expect(await deeper('[[[1]]]', 3)).toBe(false)
    expect(await deeper('{"a":{"b":{"c":1}}}', 2)).toBe(true)
    expect(await deeper('{"a":{"b":{"c":1}}}', 3)).toBe(false)
    expect(await deeper('[{"a":[{"b":1}]}]', 3)).toBe(true)
    expect(await deeper('[{"a":[{"b":1}]}]', 4)).toBe(false)
    // Siblings are not nesting
    expect(await deeper('[[1],[2],{"a":3},[4]]', 2)).toBe(false)
  })

  it('passes nesting exactly at the limit and refuses one level past it', async () => {
    const nested = (n: number) => '['.repeat(n) + ']'.repeat(n)
    expect(await deeper(nested(64), 64)).toBe(false)
    expect(await deeper(nested(65), 64)).toBe(true)
    // Stray closing brackets first do not lower the count below zero
    expect(await deeper(']]]' + nested(65), 64)).toBe(true)
  })

  it('ignores brackets inside strings, escaped quotes included', async () => {
    expect(await deeper('["[[[[{{{{"]', 1)).toBe(false)
    expect(await deeper('[{"k\\"[[[": "\\"{{{\\\\"}]', 2)).toBe(false)
    // An escaped backslash ends before the quote, which then closes the string
    expect(await deeper('["\\\\", [[1]]]', 2)).toBe(true)
    // UTF-8 text around the brackets
    expect(await deeper('[{"名前":"「施設」[1]"}]', 2)).toBe(false)
  })

  it('keeps its place in a string across chunks', async () => {
    expect(await deeper(['["abc\\', '"[[[[', '"]'], 1)).toBe(false)
    expect(await deeper(['[[', '[1]]]'], 2)).toBe(true)
  })

  it('stops at the first bracket past the limit without reading the rest', async () => {
    let pulled = 0
    const chunks = function* () {
      for (let i = 0; i < 100_000; i++) {
        pulled++
        yield Buffer.from('['.repeat(1024))
      }
    }
    expect(await jsonNestsDeeperThan(Readable.from(chunks()), 64)).toBe(true)
    expect(pulled).toBeLessThan(5)
  })
})

describe('settledReason', () => {
  it("settles DuckDB's own out-of-memory and expression depth, and nothing else", () => {
    expect(
      settledReason(new Error('Out of Memory Error: failed to allocate data of size 64.0 MiB'))
    ).toBe('out-of-memory')
    expect(
      settledReason(new Error('Binder Error: Max expression depth limit of 1000 exceeded.'))
    ).toBe('not-records')
    // The spill cap is the instance's own, so reaching it is the file's
    expect(
      settledReason(
        new Error(
          "Out of Memory Error: failed to offload data block of size 256.0 KiB (3.9 GiB/4.0 GiB used). This limit was set by the 'max_temp_directory_size' setting."
        )
      )
    ).toBe('out-of-memory')
    expect(settledReason(new Error('IO Error: No files found'))).toBeNull()
    expect(settledReason('Out of Memory Error')).toBeNull()
  })
})

describe('structFields', () => {
  it('splits a nested struct type, unquoting the names the reader quoted', () => {
    expect(
      structFields('STRUCT("type" VARCHAR, properties STRUCT(a BIGINT, "b, c" STRUCT(d VARCHAR)))')
    ).toEqual([
      { name: 'type', type: 'VARCHAR' },
      { name: 'properties', type: 'STRUCT(a BIGINT, "b, c" STRUCT(d VARCHAR))' },
    ])
    expect(structFields('VARCHAR')).toBeNull()
    expect(structFields('STRUCT(a VARCHAR)[]')).toBeNull()
  })
})

describe('leafNameBytes', () => {
  it('measures the names flatten gives, without joining them', () => {
    const fields = [
      { name: '名称', type: 'VARCHAR' },
      { name: '連絡先', type: 'STRUCT(tel VARCHAR, "住所" STRUCT(city VARCHAR), links VARCHAR[])' },
    ]
    expect(leafNameBytes(fields)).toEqual(flatten(fields).map((l) => Buffer.byteLength(l.name)))
  })
})

describe('flatten', () => {
  it('names a column by its path joined with _, so the name stays an OData identifier', () => {
    const leaves = flatten([
      { name: 'a.b', type: 'VARCHAR' },
      { name: 'a', type: 'STRUCT(b BIGINT)' },
      { name: 'tags', type: 'VARCHAR[]' },
    ])
    expect(leaves.map((l) => l.name)).toEqual(['a.b', 'a_b', 'tags'])
    expect(leaves[1].sql).toBe('r."a"."b"')
    expect(leaves[2].sql).toContain('to_json(')
  })

  it('suffixes a path that spells another, moving on past a name a field already spells', () => {
    const leaves = flatten([
      { name: 'a_b', type: 'VARCHAR' },
      { name: 'a', type: 'STRUCT(b BIGINT)' },
      { name: 'a_b_2', type: 'VARCHAR' },
    ])
    expect(leaves.map((l) => l.name)).toEqual(['a_b', 'a_b_3', 'a_b_2'])
  })

  it('gives each repeat of a name the next suffix free, whatever its case', () => {
    const leaves = flatten(
      ['a', 'a_3', 'a', 'A', 'a', 'b', 'b'].map((name) => ({ name, type: 'VARCHAR' }))
    )
    expect(leaves.map((l) => l.name)).toEqual(['a', 'a_3', 'a_2', 'A_4', 'a_5', 'b', 'b_2'])
  })

  it('names thousands of leaves of one name in a time their count bounds', () => {
    const name = 'a'.repeat(200)
    const started = performance.now()
    const leaves = flatten(Array.from({ length: 8_000 }, () => ({ name, type: 'VARCHAR' })))
    expect(performance.now() - started).toBeLessThan(2_000)
    expect(leaves.at(-1)!.name).toBe(`${name}_8000`)
  })
})

describe('retype', () => {
  const type =
    'STRUCT(id BIGINT, "big one" DOUBLE, items STRUCT(a DOUBLE, "b""c" DOUBLE, d VARCHAR[])[])'

  it('makes every path text at once, through structs and lists', () => {
    expect(retype(type, [['big one'], ['items', 'b"c'], ['items', 'a']])).toBe(
      'STRUCT("id" BIGINT, "big one" VARCHAR, "items" STRUCT("a" VARCHAR, "b""c" VARCHAR, "d" VARCHAR[])[])'
    )
  })

  it('leaves a type no path goes into as it is', () => {
    expect(retype(type, [])).toBe(type)
    expect(retype('DOUBLE', [[]])).toBe('VARCHAR')
  })
})
