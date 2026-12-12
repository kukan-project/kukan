import pg from 'pg'

process.env.SPIKE_DATABASE_URL ??= 'postgres://postgres:spike@127.0.0.1:5433/spike'

export function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  if (i < 0) return fallback
  const v = process.argv[i + 1]
  return typeof fallback === 'number' ? Number(v) : v
}

export function flag(name) {
  return process.argv.includes(`--${name}`)
}

export async function connect() {
  const c = new pg.Client({ connectionString: process.env.SPIKE_DATABASE_URL })
  await c.connect()
  return c
}

export async function timed(label, fn) {
  const t = performance.now()
  const r = await fn()
  console.log(`${label}: ${((performance.now() - t) / 1000).toFixed(1)} s`)
  return r
}

export function percentile(xs, p) {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]
}
