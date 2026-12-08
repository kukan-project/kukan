/**
 * Ingest against a real DuckLake catalog, for the claim the ii-a diff rests on.
 *
 * When a version's columns differ from the table's, `ingestParquetVersion`
 * replaces the table outright, and the comment there asserts that older
 * snapshots keep their shape so time travel still works. Nothing exercised
 * that. If it does not hold, what breaks is not an edge case — it is **every
 * diff that spans a schema change**, and it breaks quietly: `diffVersions`
 * resolves both sides with `AT (VERSION => …)`, so a lost snapshot surfaces as
 * an error or an empty answer rather than a wrong one.
 *
 * The catalog is a local DuckDB file and the data path a temp directory, so this
 * needs neither PostgreSQL nor S3 (the arrangement `maintenance.ducklake.test.ts`
 * uses).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LakeRow, LakeSession } from '../connection'
import { LAKE_LEFT_OUT_KEY, ingestParquetVersion, keyFault } from '../ingest'
import { diffVersions } from '../diff'
import { describeColumns } from '../columns'
import { rowObjectsJson } from '../json-rows'

let dir: string
let conn: DuckDBConnection
let session: LakeSession

const TABLE = 'res_x'

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kukan-lake-ingest-'))
  conn = await (await DuckDBInstance.create(':memory:')).connect()
  await conn.run(`INSTALL ducklake`)
  await conn.run(`LOAD ducklake`)
  await conn.run(`ATTACH 'ducklake:${dir}/catalog.ducklake' AS lake (DATA_PATH '${dir}/data/')`)
  // As production does (ADR-043 §6-1): inlined rows would keep the versions'
  // bytes in the catalog instead of the files this is about.
  await conn.run(`CALL lake.set_option('data_inlining_row_limit', 0)`)
  session = {
    catalog: 'lake',
    run: async (sql) => void (await conn.run(sql)),
    rows: async (sql) => (await rowObjectsJson(await conn.runAndReadAll(sql))) as LakeRow[],
    interrupt: () => conn.interrupt(),
    close: async () => conn.disconnectSync(),
  }
})

afterEach(() => {
  conn?.disconnectSync()
  rmSync(dir, { recursive: true, force: true })
})

/**
 * One version's interpreted table, written to Parquet the way Interpret hands
 * it over (ADR-046) — a local file the ingest reads with `read_parquet`.
 */
async function version(name: string, select: string): Promise<string> {
  const path = join(dir, `${name}.parquet`)
  await conn.run(`COPY (${select}) TO '${path}' (FORMAT PARQUET)`)
  return path
}

const ingest = (parquetUrl: string) => ingestParquetVersion(session, { table: TABLE, parquetUrl })

describe('ingestParquetVersion — a version whose columns moved', () => {
  it('keeps earlier snapshots readable at their own shape', async () => {
    const v1 = await ingest(await version('v1', `SELECT 1 AS id, 'a' AS name`))
    // A column appears, so the ingest replaces the table rather than refilling it.
    const v2 = await ingest(
      await version('v2', `SELECT 1 AS id, 'a' AS name, 'x' AS note UNION ALL SELECT 2, 'b', 'y'`)
    )

    const at = (snapshot: number) => `lake.${TABLE} AT (VERSION => ${snapshot})`

    // The table as it stands is v2's.
    expect((await describeColumns(session, at(v2.snapshotId))).map((c) => c.name)).toEqual([
      'id',
      'name',
      'note',
    ])
    // And v1's snapshot still answers with v1's columns and v1's row — the
    // claim the replace branch makes.
    expect((await describeColumns(session, at(v1.snapshotId))).map((c) => c.name)).toEqual([
      'id',
      'name',
    ])
    expect(await session.rows(`SELECT * FROM ${at(v1.snapshotId)} ORDER BY id`)).toEqual([
      { id: 1, name: 'a' },
    ])
  })

  it('is reported as a schema change rather than as rows moving', async () => {
    const v1 = await ingest(await version('v1', `SELECT 1 AS id, 'a' AS name`))
    const v2 = await ingest(await version('v2', `SELECT 1 AS id, 'a' AS name, 'x' AS note`))

    const diff = await diffVersions(session, {
      table: TABLE,
      fromSnapshot: v1.snapshotId,
      toSnapshot: v2.snapshotId,
    })

    expect(diff.schemaChanged).toBe(true)
    if (!diff.schemaChanged) return
    expect(diff.schemaDiff.added.map((c) => c.name)).toEqual(['note'])
    expect(diff.schemaDiff.removed).toEqual([])
  })

  it('still diffs rows across a version that only replaced the contents', async () => {
    // The shapes match, so this takes the DELETE + INSERT branch. Kept next to
    // the replace cases because the two have to stay distinguishable: a replace
    // that silently became a refill would make the case above pass for the
    // wrong reason.
    const v1 = await ingest(await version('v1', `SELECT 1 AS id, 'a' AS name`))
    const v2 = await ingest(
      await version('v2', `SELECT 1 AS id, 'a' AS name UNION ALL SELECT 2, 'b'`)
    )

    const diff = await diffVersions(session, {
      table: TABLE,
      fromSnapshot: v1.snapshotId,
      toSnapshot: v2.snapshotId,
    })

    expect(diff).toMatchObject({ schemaChanged: false, addedRows: 1, removedRows: 0 })
  })
})

describe('a keyed version load', () => {
  /** `key` is what both ends share, which the caller resolves (spec §7.2). */
  const keyed = (parquetUrl: string, key: string[] | null) =>
    ingestParquetVersion(session, { table: TABLE, parquetUrl, key })

  it('writes the rows that moved and leaves the rest alone', async () => {
    // What ii-b buys over replacing the contents: the version's own rows are
    // what the diff reads, and the files the load writes are the delta rather
    // than the table (spec §11-2.4).
    const v1 = await keyed(
      await version('v1', `SELECT * FROM (VALUES (1,'a'),(2,'b')) v(id, name)`),
      null
    )
    const v2 = await keyed(
      await version('v2', `SELECT * FROM (VALUES (1,'A'),(3,'c')) v(id, name)`),
      ['id']
    )

    expect(await session.rows(`SELECT * FROM lake.${TABLE} ORDER BY id`)).toEqual([
      { id: 1, name: 'A' },
      { id: 3, name: 'c' },
    ])
    // One version, one snapshot: two statements inside one transaction, which
    // is what every version-to-version diff resolves through.
    expect(v2.snapshotId).toBe(v1.snapshotId + 1)
    // And the version it stepped over still reads as itself.
    expect(
      await session.rows(`SELECT * FROM lake.${TABLE} AT (VERSION => ${v1.snapshotId}) ORDER BY id`)
    ).toEqual([
      { id: 1, name: 'a' },
      { id: 2, name: 'b' },
    ])
  })

  it('replaces the contents when the base was loaded under another key', async () => {
    // The uniqueness of a key is checked on the incoming version alone, so
    // under any other key the contents may hold duplicates of it — where
    // `MERGE` drops a row without saying so (spec §6.6, §7.2).
    await keyed(await version('v1', `SELECT * FROM (VALUES (1,'a'),(2,'a')) v(id, name)`), null)

    // The caller resolved "no shared key" — the base is identified by `id` and
    // the version by `name`.
    await keyed(await version('v2', `SELECT * FROM (VALUES (9,'a')) v(id, name)`), null)

    // Replaced, not merged onto the two rows that share `name`.
    expect(await session.rows(`SELECT * FROM lake.${TABLE} ORDER BY id`)).toEqual([
      { id: 9, name: 'a' },
    ])
  })

  it('replaces the contents when the columns moved under it', async () => {
    await keyed(await version('v1', `SELECT 1 AS id, 'a' AS name`), null)

    await keyed(await version('v2', `SELECT 1 AS id, 'a' AS name, 'x' AS note`), ['id'])

    expect(await session.rows(`SELECT * FROM lake.${TABLE}`)).toEqual([
      { id: 1, name: 'a', note: 'x' },
    ])
  })
})

describe('keyFault', () => {
  const refusal = async (select: string, keys: string[]) =>
    keyFault(session, { parquetUrl: await version('v', select), keys })

  it('takes a key that identifies every row', async () => {
    expect(await refusal(`SELECT * FROM (VALUES (1,'a'),(2,'b')) v(id, name)`, ['id'])).toBeNull()
  })

  it('names a column the version does not have', async () => {
    // The publisher dropped or renamed it after the key was settled. Issuing the
    // `MERGE` anyway is a binder error, with no reason recorded and the sweep
    // handing the version out again every hour (spec §6.6).
    expect(await refusal(`SELECT 1 AS id`, ['order_no'])).toBe('key-missing')
  })

  it('refuses a key column holding a null', async () => {
    // `=` never matches a null, so those rows would be re-inserted every version
    // and the key would stop being one inside the table (spec §6.4).
    expect(await refusal(`SELECT * FROM (VALUES (1),(NULL)) v(id)`, ['id'])).toBe('key-null')
  })

  it('refuses a key that repeats', async () => {
    expect(await refusal(`SELECT * FROM (VALUES (1,'a'),(1,'b')) v(id, name)`, ['id'])).toBe(
      'key-not-unique'
    )
  })

  it('asks about nulls before uniqueness', async () => {
    // `count(DISTINCT)` does not count nulls, so a key of nothing but nulls
    // reads as perfectly unique — the two questions are not independent.
    expect(await refusal(`SELECT * FROM (VALUES (NULL),(NULL)) v(id)`, ['id'])).toBe('key-null')
  })

  it('takes a composite key, and reads the pair rather than each column', async () => {
    const rows = `SELECT * FROM (VALUES (1,'x'),(1,'y')) v(a, b)`

    expect(await refusal(rows, ['a', 'b'])).toBeNull()
    expect(await refusal(rows, ['a'])).toBe('key-not-unique')
  })
})

describe('a keyed diff', () => {
  /**
   * Two versions of one table: the first creates it (no base to share a key
   * with), the second is applied under `key`.
   */
  async function twoVersions(v1: string, v2: string, key: string[] = ['id']) {
    const from = await ingestParquetVersion(session, {
      table: TABLE,
      parquetUrl: await version('d1', v1),
      key: null,
    })
    const to = await ingestParquetVersion(session, {
      table: TABLE,
      parquetUrl: await version('d2', v2),
      key,
    })
    return { from: from.snapshotId, to: to.snapshotId }
  }

  it('reads an edit as one changed row, not an add and a remove', async () => {
    // The whole of what the key buys: keyless, this is `added 1 / removed 1`,
    // which says the same rows moved and nothing about what happened (spec §7).
    const { from, to } = await twoVersions(
      `SELECT * FROM (VALUES (1,'a'),(2,'b')) v(id, name)`,
      `SELECT * FROM (VALUES (1,'A'),(2,'b')) v(id, name)`
    )

    const diff = await diffVersions(session, {
      table: TABLE,
      fromSnapshot: from,
      toSnapshot: to,
      key: ['id'],
    })

    expect(diff).toMatchObject({
      schemaChanged: false,
      keyed: true,
      addedRows: 0,
      removedRows: 0,
      changedRows: 1,
    })
    if (diff.schemaChanged || !diff.keyed) return
    // Shown as `to` holds it: what the row became.
    expect(diff.sampleChangedAfter).toEqual([{ id: 1, name: 'A' }])
  })

  it('tells the three apart in one pass', async () => {
    const { from, to } = await twoVersions(
      `SELECT * FROM (VALUES (1,'a'),(2,'b'),(3,'c')) v(id, name)`,
      `SELECT * FROM (VALUES (1,'A'),(3,'c'),(4,'d')) v(id, name)`
    )

    const diff = await diffVersions(session, {
      table: TABLE,
      fromSnapshot: from,
      toSnapshot: to,
      key: ['id'],
    })

    expect(diff).toMatchObject({ keyed: true, addedRows: 1, removedRows: 1, changedRows: 1 })
    if (diff.schemaChanged || !diff.keyed) return
    expect(diff.sampleAdded).toEqual([{ id: 4, name: 'd' }])
    expect(diff.sampleRemoved).toEqual([{ id: 2, name: 'b' }])
  })

  it('counts a value that became null as a change', async () => {
    // `IS DISTINCT FROM`, not `<>`: an unknown is not a reason to report
    // nothing happened.
    const { from, to } = await twoVersions(
      `SELECT * FROM (VALUES (1,'a')) v(id, name)`,
      // Typed, or DuckDB reads a bare NULL as INTEGER and the columns stop
      // lining up — which is the schema-change branch, not this one.
      `SELECT 1 AS id, NULL::VARCHAR AS name`
    )

    const diff = await diffVersions(session, {
      table: TABLE,
      fromSnapshot: from,
      toSnapshot: to,
      key: ['id'],
    })

    expect(diff).toMatchObject({ keyed: true, changedRows: 1, addedRows: 0, removedRows: 0 })
  })

  it('says the same edit two ways, depending on whether it can match rows', async () => {
    // The pair the fallback rests on: with no key to match by, the edit is an
    // addition and a removal and there is no count of edits to give (spec §7).
    // *Which* of the two a request gets is the service's decision, tested there.
    const { from, to } = await twoVersions(
      `SELECT * FROM (VALUES (1,'a')) v(id, name)`,
      `SELECT * FROM (VALUES (1,'A')) v(id, name)`
    )
    const diff = (key: string[] | null) =>
      diffVersions(session, { table: TABLE, fromSnapshot: from, toSnapshot: to, key })

    expect(await diff(['id'])).toMatchObject({ keyed: true, changedRows: 1, addedRows: 0 })
    expect(await diff(null)).toMatchObject({ keyed: false, addedRows: 1, removedRows: 1 })
  })

  it('takes a table whose every column is part of the key', async () => {
    // Nothing an edit could carry, so a row can only be added or removed —
    // and the `MERGE` builder leaves out the update branch for the same reason.
    const { from, to } = await twoVersions(
      `SELECT * FROM (VALUES (1),(2)) v(id)`,
      `SELECT * FROM (VALUES (1),(3)) v(id)`
    )

    const diff = await diffVersions(session, {
      table: TABLE,
      fromSnapshot: from,
      toSnapshot: to,
      key: ['id'],
    })

    expect(diff).toMatchObject({ keyed: true, addedRows: 1, removedRows: 1, changedRows: 0 })
  })
})

describe('a version whose file names columns to leave out', () => {
  /** A table with a point made from its pair, as the interpretation writes it (ADR-073 §10). */
  const located = (name: string, rows: string) =>
    version(
      name,
      `SELECT *, ST_GeomFromGeoJSON(json_object('type', 'Point', 'coordinates', [lon, lat])) ` +
        `AS geometry FROM (${rows})`
    ).then(async (path) => {
      await conn.run(
        `COPY (SELECT * FROM read_parquet('${path}')) TO '${path}.kv' ` +
          `(FORMAT PARQUET, KV_METADATA {${LAKE_LEFT_OUT_KEY}: '["geometry"]'})`
      )
      return `${path}.kv`
    })

  it('loads the table without them, by every branch', async () => {
    const first = `SELECT 1 AS id, 40.8::DOUBLE AS lat, 140.7::DOUBLE AS lon`
    await ingest(await located('v1', first))
    expect((await describeColumns(session, `lake.${TABLE}`)).map((c) => c.name)).toEqual([
      'id',
      'lat',
      'lon',
    ])
    // The refill and the keyed load read the same relation
    await ingest(await located('v2', `${first} UNION ALL SELECT 2, 40.6, 140.4`))
    await ingestParquetVersion(session, {
      table: TABLE,
      parquetUrl: await located('v3', `SELECT 2 AS id, 40.6::DOUBLE AS lat, 140.5::DOUBLE AS lon`),
      key: ['id'],
    })
    expect(await session.rows(`SELECT * FROM lake.${TABLE} ORDER BY id`)).toEqual([
      { id: 2, lat: 40.6, lon: 140.5 },
    ])
  })
})
