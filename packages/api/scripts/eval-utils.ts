/** Shared helpers for the golden-set eval harnesses (eval-search / eval-passages / eval-suggest). */

export function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length
}

/** Right-aligned percentage; null → placeholder (unmeasured metric). */
export function pct(value: number | null): string {
  return value === null ? '  — ' : (value * 100).toFixed(0).padStart(3) + '%'
}

/** First 200 chars of a response body, for warn/error detail. */
export function responseDetail(res: Response): Promise<string> {
  return res
    .text()
    .then((t) => t.slice(0, 200))
    .catch(() => '')
}

/**
 * GET `url` as JSON, retrying once on a 5xx — a transient dev-server/backend
 * blip should not abort a whole run. Throws with the response's detail otherwise,
 * and where the URL asks an `engine=` that is not the one the answer names.
 */
export async function getJson<T>(url: string, label = url, headers?: HeadersInit): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers })
    if (res.ok) {
      const body = (await res.json()) as T & { engine?: string }
      // An API that ignores engine= answers from its default: both runs would be one engine
      const asked = new URL(url).searchParams.get('engine')
      if (asked && body.engine !== asked)
        throw new Error(
          `${label}: asked ${asked}, answered by ${body.engine ?? 'an engine it does not name'}`
        )
      return body
    }
    const detail = await responseDetail(res)
    if (res.status >= 500 && attempt === 0) {
      console.warn(`  retrying ${label} after ${res.status}: ${detail}`)
      await new Promise((r) => setTimeout(r, 1000))
      continue
    }
    throw new Error(`${label} failed (${res.status}): ${detail}`)
  }
}

/** The p-th percentile (0–1) by nearest rank; null for none */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]
}

export const ENGINES = ['opensearch', 'postgres'] as const
export type Engine = (typeof ENGINES)[number]
export const MODES = ['keyword', 'hybrid'] as const
export type Mode = (typeof MODES)[number]

interface EngineOptions {
  engines: Engine[]
  headers: HeadersInit
}

/**
 * `--engine opensearch,postgres`: the engines to compare (ADR-061 stage 1,
 * docs/specs/jp/phase-search-postgresql.md §8.2), today's first so the others
 * are differed against it, with the sysadmin token `engine=` needs. Null
 * without the flag: the search as users get it.
 */
export function engineOptions(value: string | undefined): EngineOptions | null {
  if (value === undefined) return null
  const named = value.split(',').map((e) => e.trim())
  if (named.some((e) => !(ENGINES as readonly string[]).includes(e))) {
    console.error(`--engine takes ${ENGINES.join(', ')}; got ${value}`)
    process.exit(1)
  }
  const token = process.env.KUKAN_TOKEN
  if (!token) {
    console.error('--engine needs KUKAN_TOKEN (an API token of a sysadmin)')
    process.exit(1)
  }
  return {
    engines: ENGINES.filter((e) => named.includes(e)),
    headers: { Authorization: `Bearer ${token}` },
  }
}

/** The golden set's rows, once per engine named, or once as users search */
export async function runEngines<R>(
  options: EngineOptions | null,
  evaluate: (engine?: Engine, headers?: HeadersInit) => Promise<R[]>
): Promise<{ engine?: Engine; rows: R[] }[]> {
  const runs: { engine?: Engine; rows: R[] }[] = []
  for (const engine of options ? options.engines : [undefined])
    runs.push({ engine, rows: await evaluate(engine, options?.headers) })
  return runs
}

/**
 * Stop where the vector leg did not run on every query of a run.
 *
 * **The instrument has to know when it measured nothing.** A failed query
 * embedding degrades the search to keyword-only and logs it, which is right —
 * answering with keyword results beats erroring. But the run then reports
 * 38% → 38% as though it had measured hybrid search, and it is a believable
 * number. That happened twice in one afternoon on an expired SSO token, with
 * the logs sitting in the terminal the whole time (ADR-053 §8.1).
 *
 * Anything but `applied` counts. `off` is a legitimate answer for a
 * deployment with no embedding model, an administrator's kill switch, or a
 * query the fusion declines — and none of those are hybrid search.
 * `undefined` is an API too old to say, which is the same thing: unmeasured.
 */
export function requireVectorLeg<R>(
  runs: { engine?: Engine; rows: R[] }[],
  state: (row: R) => string | undefined,
  base: string
): void {
  for (const { engine, rows } of runs) {
    const states = rows.map(state).filter((s) => s !== 'applied')
    if (states.length === 0) continue
    console.error(
      `\n✗ the vector leg did not run on ${states.length} of ${rows.length} queries${engine ? ` on ${engine}` : ''} — ${[...new Set(states.map((s) => s ?? '(not reported)'))].join(', ')}.\n` +
        '  The numbers below would be a keyword-only run reported as hybrid, so none are printed.\n' +
        `  degraded: check ${base} for "degrading to keyword-only search" — an expired SSO token does this.\n` +
        '  off: no embedding model, the semantic-search setting is off, or the query declines fusion.'
    )
    process.exit(1)
  }
}

/** What `engine=` adds to a response */
export interface Timed {
  tookMs?: number
  route?: string | null
}

/** tookMs p50 / p95 per engine and mode, by the route each search took */
export function printTimings<R>(
  runs: { engine?: Engine; rows: R[] }[],
  pick: (row: R, mode: Mode) => Timed
): void {
  console.log('\ntookMs by route:')
  for (const { engine, rows } of runs) {
    for (const mode of MODES) {
      const byRoute = new Map<string, number[]>()
      for (const t of rows.map((row) => pick(row, mode))) {
        if (t.tookMs === undefined) continue
        const key = t.route ?? '-'
        byRoute.set(key, [...(byRoute.get(key) ?? []), t.tookMs])
      }
      for (const [route, ms] of byRoute)
        console.log(
          `  ${(engine ?? '').padEnd(10)} ${mode.padEnd(7)} ${route.padEnd(10)} ` +
            `p50 ${String(percentile(ms, 0.5)).padStart(5)}ms   p95 ${String(percentile(ms, 0.95)).padStart(5)}ms   (${ms.length})`
        )
    }
  }
}

/** A difference, signed: in points for a rate, as it is for a mean like MRR */
export function difference(from: number, to: number, unit: 'points' | 'plain' = 'points'): string {
  const d = unit === 'points' ? (to - from) * 100 : to - from
  return (d >= 0 ? '+' : '') + d.toFixed(unit === 'points' ? 1 : 2)
}
