/**
 * The Web Function's assets, built for every brand at once (ADR-068 §決定 7).
 *
 * Each site's zip and static files are an asset of their own, bundled by a
 * Docker build of the Next.js app with the site's brand, about 100 s a brand.
 * CDK bundles the assets one by one as the constructs are built. So the first
 * of them it has to bundle builds them all, a few brands at a time, and every
 * bundling, that one's included, takes its output from there.
 *
 * All of them, because they share their sources: an asset is bundled when its
 * hash, of the sources and its build args, has no output staged (an earlier
 * synth's, from the synth's cache), and a change to the sources changes every
 * brand's hash. A brand added to an unchanged tree builds the others for
 * nothing, once.
 *
 * Off unless KUKAN_WEB_BUILD_CONCURRENCY is over 1: a Next.js build takes a
 * few GB, and only the pipeline's synth is sized for several (pipeline-stack.ts).
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as cdk from 'aws-cdk-lib'
import type { IConstruct } from 'constructs'
import { positiveInt } from '../config/load.js'
import type { Job } from '../run-jobs.js'

export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

/** The Dockerfile's targets an asset is built from: the static files, their .wasm files and the zip. */
export const WEB_FUNCTION_TARGETS = [
  'web-function-static',
  'web-function-static-wasm',
  'web-function',
] as const
export type WebFunctionTarget = (typeof WEB_FUNCTION_TARGETS)[number]

/** How many brands are built at once; read when the builds are planned. */
export const CONCURRENCY_ENV = 'KUKAN_WEB_BUILD_CONCURRENCY'

const RUN_JOBS = fileURLToPath(new URL('../run-jobs.ts', import.meta.url))

/** `docker build` of one target, with the brand's build args, into `dest` if given. */
export function dockerBuild(
  target: string,
  buildArgs: Record<string, string>,
  dest?: string
): string[] {
  return [
    'docker',
    'build',
    '--target',
    target,
    ...Object.entries(buildArgs).flatMap(([key, value]) => ['--build-arg', `${key}=${value}`]),
    ...(dest ? ['--output', `type=local,dest=${dest}`] : []),
    '--file',
    path.join(REPO_ROOT, 'Dockerfile'),
    REPO_ROOT,
  ]
}

const dockerEnv = () => ({ ...process.env, DOCKER_BUILDKIT: '1' })

/** The key of a brand: its build args, in a stable order. */
const brandKey = (buildArgs: Record<string, string>) =>
  JSON.stringify(Object.entries(buildArgs).sort(([a], [b]) => a.localeCompare(b)))

class Builds {
  /** Where the outputs wait to be taken, once built: `<dir>/<brand>/<target>`. */
  private dir: string | undefined
  /** Each distinct brand, by key, with the directory its outputs go to. */
  readonly brands = new Map<string, { buildArgs: Record<string, string>; subdir: string }>()

  constructor(
    brands: Record<string, string>[],
    private readonly concurrency: number
  ) {
    for (const buildArgs of brands) {
      const key = brandKey(buildArgs)
      if (!this.brands.has(key))
        this.brands.set(key, { buildArgs, subdir: String(this.brands.size) })
    }
  }

  /**
   * The built output of `target` for the brand, moved into `outputDir`; false
   * if it is not one of the planned builds. Builds them all the first time.
   */
  take(target: WebFunctionTarget, buildArgs: Record<string, string>, outputDir: string): boolean {
    const brand = this.brands.get(brandKey(buildArgs))
    if (!brand) return false
    // Beside the asset's own output, in cdk.out: on the same file system, so
    // a rename moves it, and not an `asset.*` entry the cache would keep
    this.dir ??= this.buildAll(path.join(path.dirname(outputDir), 'web-function-builds'))
    const built = path.join(this.dir, brand.subdir, target)
    if (!existsSync(built)) return false
    for (const entry of readdirSync(built)) {
      renameSync(path.join(built, entry), path.join(outputDir, entry))
    }
    rmSync(built, { recursive: true })
    return true
  }

  private buildAll(dir: string): string {
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    // Whatever is not taken (an asset already staged) goes with the process
    process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

    // The stages every brand shares first, alone, so the parallel builds find
    // them in Docker's cache instead of each installing the dependencies
    const [docker, ...deps] = dockerBuild('web-function-deps', {})
    execFileSync(docker, deps, { stdio: 'inherit', env: dockerEnv() })
    const jobs: Job[] = [...this.brands.values()].map(({ buildArgs, subdir }) => ({
      label: buildArgs.KUKAN_BRAND ?? 'default',
      // One target after the other: the later ones take the app's build from the cache
      commands: WEB_FUNCTION_TARGETS.map((target) =>
        dockerBuild(target, buildArgs, path.join(dir, subdir, target))
      ),
    }))
    execFileSync(process.execPath, [RUN_JOBS], {
      input: JSON.stringify({ concurrency: this.concurrency, jobs }),
      stdio: ['pipe', 'inherit', 'inherit'],
      env: dockerEnv(),
    })
    return dir
  }
}

const planned = new WeakMap<cdk.Stage, Builds>()

/**
 * Plan the builds of a stage's Web Function sites, before the sites are built:
 * one per distinct set of build args. Does nothing unless KUKAN_WEB_BUILD_CONCURRENCY
 * is over 1, or with a single brand.
 */
export function planWebFunctionBuilds(stage: cdk.Stage, brands: Record<string, string>[]) {
  const concurrency = positiveInt(CONCURRENCY_ENV, Number(process.env[CONCURRENCY_ENV] || 1))
  if (concurrency === 1) return
  const builds = new Builds(brands, concurrency)
  if (builds.brands.size > 1) planned.set(stage, builds)
}

/**
 * Move the planned build of `target` for the brand into `outputDir`, building
 * every planned one first if none is yet; false if there is no plan for it.
 */
export function takePlannedBuild(
  scope: IConstruct,
  target: WebFunctionTarget,
  buildArgs: Record<string, string>,
  outputDir: string
): boolean {
  const stage = cdk.Stage.of(scope)
  return (stage && planned.get(stage)?.take(target, buildArgs, outputDir)) ?? false
}

/** Build one target into `outputDir`, alone. */
export function buildOne(
  target: WebFunctionTarget,
  buildArgs: Record<string, string>,
  outputDir: string
) {
  const [file, ...args] = dockerBuild(target, buildArgs, outputDir)
  execFileSync(file, args, { stdio: 'inherit', env: dockerEnv() })
}
