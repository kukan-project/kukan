// Cold start of the Lindera wasm analyzer in a fresh process: time and RSS for
// require, dictionary build and the first tokenize (ADR-061 stage 0).
//   node spike/adr-061/coldstart.mjs
// Run it under the limits to check, e.g. ECS small (0.25 vCPU, 512MB):
//   docker run --rm --cpus=0.25 --memory=512m -v "$PWD:/w" -w /w node:24-alpine node coldstart.mjs
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const mb = () => Math.round(process.memoryUsage().rss / 2 ** 20)
const t0 = performance.now()
const rss0 = mb()
const { TokenizerBuilder } = require('lindera-wasm-ipadic-nodejs')
const t1 = performance.now()
const rss1 = mb()
const b = new TokenizerBuilder()
b.setDictionary('embedded://ipadic')
b.setMode('normal')
const tok = b.build()
const t2 = performance.now()
const rss2 = mb()
tok.tokenize('東京都の人口統計を調べた')
const t3 = performance.now()
const text =
  '令和5年度の東京都における人口動態統計の概要について、出生数と死亡数の推移を示す。'.repeat(20)
const t4 = performance.now()
tok.tokenize(text)
const t5 = performance.now()
console.log(
  JSON.stringify({
    requireMs: Math.round(t1 - t0),
    buildMs: Math.round(t2 - t1),
    firstTokenizeMs: Math.round(t3 - t2),
    tokenize800charsMs: Math.round(t5 - t4),
    totalMs: Math.round(t3 - t0),
    rssMB: { start: rss0, afterRequire: rss1, afterBuild: rss2, end: mb() },
  })
)
