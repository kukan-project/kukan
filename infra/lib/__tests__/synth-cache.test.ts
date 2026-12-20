import {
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
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets'
import * as s3assets from 'aws-cdk-lib/aws-s3-assets'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cacheFile, pruneAssets, restore, save } from '../synth-cache.js'

let root: string
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'synth-cache-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** Write `files` (relative path → content) under `dir`. */
function write(dir: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    writeFileSync(path.join(dir, file), content)
  }
}

/** A bundled asset whose bundling writes `files`; counts its bundlings in `bundled`. */
function bundledAsset(
  scope: cdk.Stack,
  id: string,
  source: string,
  files: Record<string, string>,
  bundled: string[] = []
) {
  new s3assets.Asset(scope, id, {
    path: source,
    bundling: {
      image: cdk.DockerImage.fromRegistry('never-pulled'),
      environment: { ID: id },
      local: {
        tryBundle(output) {
          bundled.push(id)
          write(output, files)
          return true
        },
      },
    },
  })
}

/**
 * Synthesize, as a new process would (CDK's in-process caches empty), an app
 * like the pipeline's: a top-level stack, and a Stage whose site has the Web
 * Function's two assets, a copied asset and a Docker image's build context.
 * Returns cdk.out and the assets it bundled.
 */
function synth(source = 'a'): { outdir: string; bundled: string[] } {
  cdk.AssetStaging.clearAssetHashCache()
  const src = path.join(root, 'src')
  write(src, { 'a.txt': source, Dockerfile: 'FROM scratch' })
  const outdir = path.join(root, 'cdk.out')
  const bundled: string[] = []
  const app = new cdk.App({ outdir })
  new s3assets.Asset(new cdk.Stack(app, 'Pipeline'), 'Handler', { path: src })
  const site = new cdk.Stack(new cdk.Stage(app, 'Dev'), 'Site')
  bundledAsset(site, 'Zip', src, { 'web-function.zip': 'zip' }, bundled)
  bundledAsset(
    site,
    'Static',
    src,
    { '_next/static/app.js': 'js', 'vendor/.version': '1' },
    bundled
  )
  new ecrAssets.DockerImageAsset(site, 'Worker', { directory: src })
  app.synth()
  return { outdir, bundled }
}

/** The `asset.*` entries of cdk.out. */
const assets = (outdir: string) => readdirSync(outdir).filter((e) => e.startsWith('asset.'))

describe('pruneAssets', () => {
  it('removes the staged assets no manifest names, and nothing else', () => {
    const { outdir } = synth()
    const staged = assets(outdir)
    expect(staged).toHaveLength(4)
    write(outdir, { 'asset.old-static/x': 'x', 'asset.old.zip': 'x' })
    expect(pruneAssets(outdir).sort()).toEqual(['asset.old-static', 'asset.old.zip'])
    expect(assets(outdir).sort()).toEqual(staged.sort())
    expect(pruneAssets(outdir)).toEqual([])
  })
})

describe('save and restore', () => {
  it("carry the Web Function's assets in use, whole, and nothing else", () => {
    const first = synth()
    expect(first.bundled).toEqual(['Zip', 'Static'])
    const { saved } = save(first.outdir)
    expect(saved).toHaveLength(2)

    // The next synth's host: a fresh cdk.out, the cache beside it
    rmSync(first.outdir, { recursive: true })
    restore(first.outdir)
    expect(assets(first.outdir).sort()).toEqual([...saved].sort())
    const statics = saved.find((s) => existsSync(path.join(first.outdir, s, '_next')))!
    expect(readFileSync(path.join(first.outdir, statics, 'vendor/.version'), 'utf8')).toBe('1')
    // Found staged, so not bundled again
    expect(synth().bundled).toEqual([])
  })

  it('drop what a changed source no longer uses', () => {
    const { outdir } = synth()
    save(outdir)
    rmSync(outdir, { recursive: true })
    restore(outdir)
    const old = assets(outdir)

    expect(synth('b').bundled).toEqual(['Zip', 'Static'])
    const { pruned, saved } = save(outdir)
    expect(pruned.sort()).toEqual(old.sort())
    expect(saved.some((s) => old.includes(s))).toBe(false)
  })

  it('restore nothing before a cache was ever saved', () => {
    const outdir = path.join(root, 'cdk.out')
    restore(outdir)
    expect(existsSync(outdir)).toBe(false)
    expect(existsSync(cacheFile(outdir))).toBe(false)
  })
})
