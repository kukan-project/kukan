/**
 * Layer 3 made again for many terms by reading layer 2 once (ADR-061 §決定 4;
 * docs/specs/jp/phase-search-postgresql.md §6.2). In SQL each batch of common
 * terms reads nearly all of layer 2 and sorts its section-term pairs again:
 * after a rebuild, a day for 150,000 resources. Here the sections stream by in
 * resource order and each term keeps its best in a heap over typed arrays.
 */

import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { PoolClient } from 'pg'
import { from as copyFrom, to as copyTo } from 'pg-copy-streams'
import type { Database } from '@kukan/db'
import { CONTENT_UNIT_STATS_FIELD, UNIT_TOP_PER_RESOURCE } from '@kukan/shared'
import { bm25TfPart } from './pg/keyword'

/** A term to make again, and the rows it is to have */
export interface RefillTerm {
  termId: number
  target: number
}

/**
 * Heap slots held at once, 8 bytes each: 128 MB. Past it the terms are split
 * into groups, a read of layer 2 each, so a small worker holds them beside an
 * idle heavy process
 */
export const REFILL_PASS_SLOTS = 16 * 1024 * 1024

/**
 * The widest span of section IDs this reads: the heaps hold an ID as a
 * `uint32` offset and the write tests a bit of `seen` by an int4 index
 */
const MAX_ID_SPAN = 2 ** 30

/** Resources a COPY reads: their sections come back in order without sorting the table */
const RESOURCE_BATCH = 200

/** Rows sent to the database in one write of the COPY into the temporary table */
const WRITE_CHUNK = 10_000

/**
 * Make the terms' rows again, a group of terms to a read of layer 2. `lock`
 * takes the statistics' lock in the transaction that writes them. False,
 * having written nothing, where the section IDs span too far to hold: as on
 * a site whose IDs have run far ahead of its oldest section.
 */
export async function refillReadingOnce(
  db: Database,
  terms: RefillTerm[],
  lock: (client: PoolClient) => Promise<void>,
  passSlots = REFILL_PASS_SLOTS
): Promise<boolean> {
  const { rows } = await db.$client.query<{ span: string | null }>(
    'SELECT max(id) - min(id) AS span FROM content_unit'
  )
  if (Number(rows[0].span ?? 0) >= MAX_ID_SPAN) return false
  const groups: RefillTerm[][] = []
  for (let start = 0; start < terms.length;) {
    let end = start
    let slots = 0
    // A term over the cap alone is still a group: its rows are what it needs
    while (end < terms.length && (end === start || slots + terms[end].target <= passSlots)) {
      slots += terms[end].target
      end++
    }
    groups.push(terms.slice(start, end))
    start = end
  }
  // Allocated once for the largest group: a group's arrays left to the
  // collector would still be held while the next group's fill
  const heaps = new TermHeaps(terms, groups)
  for (const group of groups) {
    heaps.reset(group)
    const read = await inTransaction(db, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', (c) =>
      scoreGroup(c, heaps)
    )
    await inTransaction(db, 'BEGIN', async (c) => {
      await lock(c)
      await writeGroup(c, group, heaps, read)
    })
  }
  return true
}

/**
 * `fn` in a transaction on a connection of its own. On a failure the
 * connection is closed rather than rolled back: a COPY left mid-stream holds
 * it, and a ROLLBACK queued behind would never answer. The server ends the
 * transaction as the connection goes.
 */
async function inTransaction<T>(
  db: Database,
  begin: string,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await db.$client.connect()
  try {
    await client.query(begin)
    const result = await fn(client)
    await client.query('COMMIT')
    client.release()
    return result
  } catch (err) {
    client.release(err instanceof Error ? err : new Error(String(err)))
    throw err
  }
}

interface Read {
  /** The smallest section ID read: the heaps and `seen` hold IDs as offsets from it */
  minId: number
  /** A bit per section ID read, from `minId` */
  seen: Buffer
}

/** One read of layer 2 in the transaction's snapshot, into the heaps */
async function scoreGroup(client: PoolClient, heaps: TermHeaps): Promise<Read> {
  const { rows: stats } = await client.query<{ avgdl: number }>(
    'SELECT avgdl FROM search_field_stats WHERE field = $1',
    [CONTENT_UNIT_STATS_FIELD]
  )
  const { rows: span } = await client.query<{ min: string | null; max: string | null }>(
    'SELECT min(id) AS min, max(id) AS max FROM content_unit'
  )
  const minId = Number(span[0].min ?? 0)
  const seen = Buffer.alloc(((Number(span[0].max ?? minId) - minId) >> 3) + 1)
  if (!stats[0] || span[0].max === null) return { minId, seen }
  const reader = new SectionReader(heaps, Number(stats[0].avgdl), minId, seen)
  // A batch of resources at a time, from the last one read: the list is never held whole
  let after: string | null = null
  for (;;) {
    const { rows }: { rows: { resource_id: string }[] } = await client.query(
      after === null
        ? `SELECT DISTINCT resource_id FROM content_unit ORDER BY 1 LIMIT ${RESOURCE_BATCH}`
        : `SELECT DISTINCT resource_id FROM content_unit WHERE resource_id > $1
            ORDER BY 1 LIMIT ${RESOURCE_BATCH}`,
      after === null ? [] : [after]
    )
    if (rows.length === 0) break
    const last: string = rows[rows.length - 1].resource_id
    // UUIDs read from the table itself: nothing to escape
    const from = after === null ? '' : `resource_id > '${after}' AND `
    await reader.read(
      client.query(
        copyTo(`COPY (SELECT id, resource_id, dl, terms, tfs FROM content_unit
          WHERE ${from}resource_id <= '${last}' ORDER BY resource_id) TO STDOUT (FORMAT binary)`)
      )
    )
    after = last
  }
  heaps.endResource()
  return { minId, seen }
}

/**
 * Replace the group's rows of the sections read, keeping those of sections it
 * did not: written since, or by a run still open when it began (an ID is
 * taken before its run commits, so a smaller ID is no proof). A section
 * deleted since falls out at the join that gives each row its resource.
 */
async function writeGroup(
  client: PoolClient,
  group: RefillTerm[],
  heaps: TermHeaps,
  read: Read
): Promise<void> {
  await client.query(`CREATE TEMPORARY TABLE refill_rows (
    term_id int NOT NULL, unit_id bigint NOT NULL, impact real NOT NULL) ON COMMIT DROP`)
  await pipeline(
    Readable.from(heaps.lines(group, read.minId)),
    client.query(copyFrom('COPY refill_rows FROM STDIN'))
  )
  // Its size known, the join to layer 2 is hashed rather than looked up row by row
  await client.query('ANALYZE refill_rows')
  // get_bit numbers a byte's bits from its least significant, as `seen` sets them
  await client.query(
    `DELETE FROM unit_term_top WHERE term_id = ANY($1::int[])
      AND unit_id BETWEEN $2 AND $2 + length($3::bytea)::bigint * 8 - 1
      AND get_bit($3::bytea, (unit_id - $2)::int) = 1`,
    [group.map((t) => t.termId), read.minId, read.seen]
  )
  await client.query(`INSERT INTO unit_term_top (term_id, unit_id, resource_id, impact)
    SELECT r.term_id, r.unit_id, cu.resource_id, r.impact
    FROM refill_rows r JOIN content_unit cu ON cu.id = r.unit_id`)
}

/**
 * Each term's best sections: a resource's best few per term in small arrays,
 * moved into the term's min-heap of its target when the resource is done.
 * Sized for the largest group and reset for each.
 */
class TermHeaps {
  /** Term ID to its slot in the group, or -1: a lookup per section term, so an array */
  readonly lookup: Int32Array
  private readonly offsets: Float64Array
  private readonly lengths: Int32Array
  private readonly impacts: Float32Array
  private readonly units: Uint32Array
  private readonly resImpacts: Float32Array
  private readonly resUnits: Uint32Array
  private readonly resCounts: Uint8Array
  private readonly touched: Int32Array
  private nTouched = 0
  private group: RefillTerm[] = []

  constructor(terms: RefillTerm[], groups: RefillTerm[][]) {
    // Folded, not spread: a spread of tens of thousands of terms passes the engine's argument limit
    const largest = (xs: number[]) => xs.reduce((max, x) => Math.max(max, x), 0)
    const n = largest(groups.map((g) => g.length))
    const slots = largest(groups.map((g) => g.reduce((sum, t) => sum + t.target, 0)))
    this.lookup = new Int32Array(largest(terms.map((t) => t.termId)) + 1).fill(-1)
    this.offsets = new Float64Array(n + 1)
    this.lengths = new Int32Array(n)
    this.impacts = new Float32Array(slots)
    this.units = new Uint32Array(slots)
    this.resImpacts = new Float32Array(n * UNIT_TOP_PER_RESOURCE)
    this.resUnits = new Uint32Array(n * UNIT_TOP_PER_RESOURCE)
    this.resCounts = new Uint8Array(n)
    this.touched = new Int32Array(n)
  }

  reset(group: RefillTerm[]): void {
    for (const t of this.group) this.lookup[t.termId] = -1
    this.group = group
    for (let s = 0; s < group.length; s++) {
      this.lookup[group[s].termId] = s
      this.offsets[s + 1] = this.offsets[s] + group[s].target
    }
    this.lengths.fill(0)
  }

  /** Keep the section if it is among the resource's best few for the term */
  add(slot: number, impact: number, unit: number): void {
    const k = UNIT_TOP_PER_RESOURCE
    const base = slot * k
    let n = this.resCounts[slot]
    if (n === 0) this.touched[this.nTouched++] = slot
    if (n < k) this.resCounts[slot] = ++n
    else if (impact <= this.resImpacts[base + k - 1]) return
    // Inserted into a descending list of at most k
    let i = n - 1
    while (i > 0 && this.resImpacts[base + i - 1] < impact) {
      this.resImpacts[base + i] = this.resImpacts[base + i - 1]
      this.resUnits[base + i] = this.resUnits[base + i - 1]
      i--
    }
    this.resImpacts[base + i] = impact
    this.resUnits[base + i] = unit
  }

  /** The resource is done: its best few go to each term's heap */
  endResource(): void {
    const k = UNIT_TOP_PER_RESOURCE
    for (let t = 0; t < this.nTouched; t++) {
      const slot = this.touched[t]
      for (let j = 0; j < this.resCounts[slot]; j++)
        this.push(slot, this.resImpacts[slot * k + j], this.resUnits[slot * k + j])
      this.resCounts[slot] = 0
    }
    this.nTouched = 0
  }

  private push(slot: number, impact: number, unit: number): void {
    const base = this.offsets[slot]
    const n = this.lengths[slot]
    const { impacts, units } = this
    if (n < this.offsets[slot + 1] - base) {
      let i = n
      this.lengths[slot] = n + 1
      while (i > 0) {
        const parent = (i - 1) >> 1
        if (impacts[base + parent] <= impact) break
        impacts[base + i] = impacts[base + parent]
        units[base + i] = units[base + parent]
        i = parent
      }
      impacts[base + i] = impact
      units[base + i] = unit
      return
    }
    if (impact <= impacts[base]) return
    // Replace the least and sift it down
    let i = 0
    for (;;) {
      const left = 2 * i + 1
      if (left >= n) break
      const right = left + 1
      const child = right < n && impacts[base + right] < impacts[base + left] ? right : left
      if (impacts[base + child] >= impact) break
      impacts[base + i] = impacts[base + child]
      units[base + i] = units[base + child]
      i = child
    }
    impacts[base + i] = impact
    units[base + i] = unit
  }

  /** The heaps as COPY's text rows, a chunk at a time */
  *lines(group: RefillTerm[], minId: number): Generator<string> {
    let lines: string[] = []
    for (let s = 0; s < group.length; s++) {
      const base = this.offsets[s]
      for (let j = 0; j < this.lengths[s]; j++) {
        // A float32 printed as its float64 reads back as the same real
        lines.push(
          `${group[s].termId}\t${this.units[base + j] + minId}\t${this.impacts[base + j]}\n`
        )
        if (lines.length === WRITE_CHUNK) {
          yield lines.join('')
          lines = []
        }
      }
    }
    if (lines.length > 0) yield lines.join('')
  }
}

/**
 * COPY's binary format, parsed as it streams: a 19-byte signature and flags,
 * a header extension of its stated length, then per row a field count and a
 * (length, bytes) per field, and -1 at the end. Arrays are as `array_send`
 * writes them: dimensions, a null flag, the element type, (size, lower bound)
 * per dimension, then (length, value) per element.
 */
class SectionReader {
  /** Zeroed: the first section's resource differs, and ending no resource does nothing */
  private readonly lastResource = Buffer.alloc(16)

  constructor(
    private readonly heaps: TermHeaps,
    private readonly avgdl: number,
    private readonly minId: number,
    private readonly seen: Buffer
  ) {}

  async read(stream: AsyncIterable<Buffer>): Promise<void> {
    let pending: Buffer | null = null
    let header = true
    for await (const chunk of stream) {
      const buf: Buffer = pending ? Buffer.concat([pending, chunk]) : chunk
      let p = 0
      if (header) {
        if (buf.length < 19 || buf.length < 19 + buf.readInt32BE(15)) {
          pending = buf
          continue
        }
        p = 19 + buf.readInt32BE(15)
        header = false
      }
      for (;;) {
        if (buf.length - p < 2) break
        if (buf.readInt16BE(p) === -1) {
          p += 2
          break
        }
        // id (8 bytes), resource_id (16), dl (2), then the two arrays
        const idAt = p + 2 + 4
        const resourceAt = idAt + 8 + 4
        const dlAt = resourceAt + 16 + 4
        const termsLenAt = dlAt + 2
        if (buf.length < termsLenAt + 4) break
        const termsAt = termsLenAt + 4
        const tfsLenAt = termsAt + buf.readInt32BE(termsLenAt)
        if (buf.length < tfsLenAt + 4) break
        const tfsAt = tfsLenAt + 4
        const end = tfsAt + buf.readInt32BE(tfsLenAt)
        if (buf.length < end) break
        this.section(buf, idAt, resourceAt, buf.readInt16BE(dlAt), termsAt, tfsAt)
        p = end
      }
      pending = p < buf.length ? buf.subarray(p) : null
    }
  }

  private section(
    buf: Buffer,
    idAt: number,
    resourceAt: number,
    dl: number,
    termsAt: number,
    tfsAt: number
  ): void {
    if (buf.compare(this.lastResource, 0, 16, resourceAt, resourceAt + 16) !== 0) {
      this.heaps.endResource()
      buf.copy(this.lastResource, 0, resourceAt, resourceAt + 16)
    }
    // An int8 read as two halves: no BigInt per section
    const unit = buf.readInt32BE(idAt) * 2 ** 32 + buf.readUInt32BE(idAt + 4) - this.minId
    this.seen[unit >> 3] |= 1 << (unit & 7)
    // An empty array has no dimensions
    if (buf.readInt32BE(termsAt) === 0) return
    const { lookup } = this.heaps
    const count = buf.readInt32BE(termsAt + 12)
    let pt = termsAt + 20
    let pf = tfsAt + 20
    for (let e = 0; e < count; e++, pt += 8, pf += 6) {
      const term = buf.readInt32BE(pt + 4)
      if (term >= lookup.length) continue
      const slot = lookup[term]
      if (slot < 0) continue
      this.heaps.add(slot, Math.fround(bm25TfPart(buf.readInt16BE(pf + 4), dl, this.avgdl)), unit)
    }
  }
}
