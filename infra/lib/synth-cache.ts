/**
 * The Web Function's assets, carried from one pipeline synth to the next
 * (ADR-068 §決定 7). CDK skips the bundling of an asset whose output is
 * already staged in cdk.out under its hash; the synth's CodeBuild host is new
 * every time, so the outputs are put back from the project's cache.
 *
 * Only the Web Function's: each brand's zip and static files, a Docker build
 * of about 100 s a brand. As one tar, saved only after a synth that passed,
 * so it holds a brand's zip and static files from the same build (the pages
 * in the zip name the static files by its build ID) and everything in them,
 * where the cache's own globs would drop what they do not match.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import * as path from 'node:path'
import * as cxapi from 'aws-cdk-lib/cx-api'

/** The tar, beside cdk.out: outside the synth output, and in the project's cache. */
export const cacheFile = (outdir: string) =>
  path.join(path.dirname(path.resolve(outdir)), '.synth-cache', 'web-function-assets.tar')

/** What the Web Function's targets put in an asset (Dockerfile): the zip, or the static files. */
const WEB_FUNCTION_OUTPUTS = ['web-function.zip', '_next']

/** Put the last saved assets back into cdk.out, if there are any. */
export function restore(outdir: string): void {
  const file = cacheFile(outdir)
  if (!existsSync(file)) return
  mkdirSync(outdir, { recursive: true })
  execFileSync('tar', ['-xf', file, '-C', outdir], { stdio: 'inherit' })
}

/**
 * Drop the `asset.*` entries no manifest names — `cdk synth` adds to cdk.out
 * and never takes away, so those put back and not used would ride along in
 * the synth output — then save the Web Function's assets that are left.
 */
export function save(outdir: string): { pruned: string[]; saved: string[] } {
  const pruned = pruneAssets(outdir)
  const saved = readdirSync(outdir).filter(
    (entry) =>
      entry.startsWith('asset.') &&
      WEB_FUNCTION_OUTPUTS.some((output) => existsSync(path.join(outdir, entry, output)))
  )
  const file = cacheFile(outdir)
  rmSync(file, { force: true })
  if (saved.length) {
    mkdirSync(path.dirname(file), { recursive: true })
    execFileSync('tar', ['-cf', file, '-C', outdir, ...saved], { stdio: 'inherit' })
  }
  return { pruned, saved }
}

/** Remove the `asset.*` entries of `outdir` that no asset manifest names; returns their names. */
export function pruneAssets(outdir: string): string[] {
  const root = path.resolve(outdir)
  const named = new Set<string>()
  for (const manifest of assetManifests(new cxapi.CloudAssembly(root))) {
    const { files = {}, dockerImages = {} } = manifest.contents
    const sources = [
      ...Object.values(files).map((asset) => asset.source.path),
      ...Object.values(dockerImages).map((asset) => asset.source.directory),
    ]
    for (const source of sources) {
      if (!source) continue
      // Relative to the manifest's directory: a nested assembly's are `../asset.*`
      const [top] = path
        .relative(root, path.resolve(path.dirname(manifest.file), source))
        .split(path.sep)
      if (top?.startsWith('asset.')) named.add(top)
    }
  }
  const pruned = readdirSync(root).filter(
    (entry) => entry.startsWith('asset.') && !named.has(entry)
  )
  for (const entry of pruned) rmSync(path.join(root, entry), { recursive: true, force: true })
  return pruned
}

/** The assembly's asset manifests, its nested assemblies' included. */
function assetManifests(assembly: cxapi.CloudAssembly): cxapi.AssetManifestArtifact[] {
  return assembly.artifacts.flatMap((artifact) => {
    if (artifact instanceof cxapi.AssetManifestArtifact) return [artifact]
    if (artifact instanceof cxapi.NestedCloudAssemblyArtifact) {
      return assetManifests(artifact.nestedAssembly)
    }
    return []
  })
}
