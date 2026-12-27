import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import * as cdk from 'aws-cdk-lib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CONCURRENCY_ENV,
  planWebFunctionBuilds,
  takePlannedBuild,
} from '../constructs/web-function-builds.js'
import { runJobs } from '../run-jobs.js'

let dir: string
let saved: NodeJS.ProcessEnv
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'web-function-builds-'))
  saved = { ...process.env }
})
afterEach(() => {
  process.env = saved
  rmSync(dir, { recursive: true, force: true })
})

describe('runJobs', () => {
  const sh = (script: string) => ['sh', '-c', script]

  it('runs at most `concurrency` jobs at once, and each job in order', async () => {
    const log = path.join(dir, 'log')
    // Each job notes when it starts and ends; with two at once, the third
    // starts only after one of the first two has ended
    const job = (label: string) => ({
      label,
      commands: [sh(`echo start-${label} >> ${log}; sleep 0.2`), sh(`echo end-${label} >> ${log}`)],
    })
    expect(await runJobs([job('a'), job('b'), job('c')], 2)).toEqual([])
    const lines = readFileSync(log, 'utf8').trim().split('\n')
    expect(lines.indexOf('start-c')).toBeGreaterThan(
      Math.min(lines.indexOf('end-a'), lines.indexOf('end-b'))
    )
    for (const label of ['a', 'b', 'c']) {
      expect(lines.indexOf(`end-${label}`)).toBeGreaterThan(lines.indexOf(`start-${label}`))
    }
  })

  it('stops a job at its first failure and names it, the others running on', async () => {
    const log = path.join(dir, 'log')
    const failed = await runJobs(
      [
        { label: 'bad', commands: [sh('exit 3'), sh(`echo after-bad >> ${log}`)] },
        { label: 'missing', commands: [['no-such-command-for-run-jobs']] },
        { label: 'good', commands: [sh(`echo good >> ${log}`)] },
      ],
      1
    )
    expect(failed).toEqual(['bad', 'missing'])
    expect(readFileSync(log, 'utf8')).toBe('good\n')
  })
})

/**
 * A `docker` on PATH that notes each build and writes a file named after its
 * target into its `--output` directory.
 */
function fakeDocker(): string {
  const bin = path.join(dir, 'bin')
  const log = path.join(dir, 'docker.log')
  mkdirSync(bin)
  writeFileSync(
    path.join(bin, 'docker'),
    `#!/bin/sh
echo "$*" >> ${log}
target=; dest=
while [ $# -gt 0 ]; do
  case "$1" in
    --target) target=$2; shift ;;
    --output) dest=\${2#type=local,dest=}; shift ;;
  esac
  shift
done
[ -n "$dest" ] && mkdir -p "$dest" && echo "$target" > "$dest/$target"
exit 0
`
  )
  chmodSync(path.join(bin, 'docker'), 0o755)
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`
  return log
}

describe('planned Web Function builds', () => {
  const BRANDS: Record<string, string>[] = [
    {},
    { KUKAN_BRAND: 'a' },
    { KUKAN_BRAND: 'b' },
    { KUKAN_BRAND: 'a' },
  ]

  /** An asset's output directory in a cloud assembly, as CDK makes it. */
  const outputDir = (name: string) => {
    const out = path.join(dir, 'cdk.out', `asset.${name}-building`)
    mkdirSync(out, { recursive: true })
    return out
  }

  it('builds every brand once, the first time one is taken, and hands each its own', () => {
    const log = fakeDocker()
    process.env[CONCURRENCY_ENV] = '2'
    const stage = new cdk.Stage(new cdk.App(), 'Dev')
    planWebFunctionBuilds(stage, BRANDS)
    const scope = new cdk.Stack(stage, 'Site')
    expect(existsSync(log)).toBe(false)

    const zipA = outputDir('zip-a')
    expect(takePlannedBuild(scope, 'web-function', { KUKAN_BRAND: 'a' }, zipA)).toBe(true)
    expect(readdirSync(zipA)).toEqual(['web-function'])
    const builds = readFileSync(log, 'utf8').trim().split('\n')
    // The shared stages first, then every target of each distinct brand
    expect(builds[0]).toMatch(/^build --target web-function-deps /)
    expect(
      builds
        .slice(1)
        .map((b) => b.replace(/ --output .*/, ''))
        .sort()
    ).toEqual(
      [
        'build --target web-function --build-arg KUKAN_BRAND=a',
        'build --target web-function --build-arg KUKAN_BRAND=b',
        'build --target web-function',
        'build --target web-function-static --build-arg KUKAN_BRAND=a',
        'build --target web-function-static --build-arg KUKAN_BRAND=b',
        'build --target web-function-static',
        'build --target web-function-static-wasm --build-arg KUKAN_BRAND=a',
        'build --target web-function-static-wasm --build-arg KUKAN_BRAND=b',
        'build --target web-function-static-wasm',
      ].sort()
    )

    const staticDefault = outputDir('static-default')
    expect(takePlannedBuild(scope, 'web-function-static', {}, staticDefault)).toBe(true)
    expect(readdirSync(staticDefault)).toEqual(['web-function-static'])
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(builds.length)

    // Taken once; a brand not planned is built on its own by the caller
    expect(takePlannedBuild(scope, 'web-function', { KUKAN_BRAND: 'a' }, outputDir('again'))).toBe(
      false
    )
    expect(takePlannedBuild(scope, 'web-function', { KUKAN_BRAND: 'c' }, outputDir('c'))).toBe(
      false
    )
  })

  it('plans nothing at a concurrency of 1, or for a single brand', () => {
    const log = fakeDocker()
    for (const [concurrency, brands] of [
      [undefined, BRANDS],
      ['1', BRANDS],
      ['4', [{ KUKAN_BRAND: 'a' }, { KUKAN_BRAND: 'a' }]],
    ] as [string | undefined, Record<string, string>[]][]) {
      if (concurrency) process.env[CONCURRENCY_ENV] = concurrency
      else delete process.env[CONCURRENCY_ENV]
      const stage = new cdk.Stage(new cdk.App(), 'Dev')
      planWebFunctionBuilds(stage, [...brands])
      const scope = new cdk.Stack(stage, 'Site')
      expect(takePlannedBuild(scope, 'web-function', { KUKAN_BRAND: 'a' }, outputDir('x'))).toBe(
        false
      )
    }
    expect(existsSync(log)).toBe(false)
  })

  it('refuses a concurrency that is not a positive integer', () => {
    process.env[CONCURRENCY_ENV] = 'two'
    expect(() => planWebFunctionBuilds(new cdk.Stage(new cdk.App(), 'Dev'), BRANDS)).toThrow(
      /KUKAN_WEB_BUILD_CONCURRENCY must be an integer of 1 or more/
    )
  })
})
