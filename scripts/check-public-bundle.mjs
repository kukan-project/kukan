#!/usr/bin/env node
/**
 * Fails when a page anyone can open sends the browser Zod, about 28 kB gzipped.
 *
 * No public page validates a form, so none has a use for it. It arrives by
 * accident: a schema is built when its module loads, which a bundler has to
 * keep, so a constant or function imported from a file that also declares a
 * schema brings all of Zod with it. The fix is to move one of the two into a
 * file of its own, as `pipeline-types.ts` and `pipeline-schemas.ts` in
 * `@kukan/shared` are.
 *
 * Reads what `next build` left in `apps/web/.next`, so it runs after a build
 * and builds nothing. It covers the JavaScript a page loads at the start, not
 * what it imports later on demand. Where it fails, esbuild follows the page's
 * imports to name the files that brought Zod in.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import console from 'node:console'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = fileURLToPath(import.meta.resolve('../'))
const web = join(root, 'apps/web')
const next = join(web, '.next')

/** Routes with forms, which validate with Zod. Any other page is held to the rule, a new one too. */
const WITH_FORMS = /^\/(auth|dashboard)\//
/**
 * In the code of any object schema, minified or not: Zod names its classes in
 * strings. `zod/v4/core`'s config alone, which every page loads (see
 * `instrumentation-client.ts`), does not have it.
 */
const ZOD_MARKER = 'ZodObject'
const MANIFEST = 'page_client-reference-manifest.js'

if (!existsSync(join(next, 'BUILD_ID'))) {
  console.error('public bundle check: no build in apps/web/.next; run `pnpm build` first')
  process.exit(1)
}

const chunks = new Map()
function hasZod(file) {
  const path = decodeURIComponent(file.replace(/^\/?_next\/|\?.*$/g, ''))
  if (!chunks.has(path))
    chunks.set(path, readFileSync(join(next, path), 'utf8').includes(ZOD_MARKER))
  return chunks.get(path)
}
const isScript = (file) => /\.js(\?|$)/.test(file)

/** Every page with the client modules on it whose chunks hold Zod. */
const pages = []
for (const file of readdirSync(join(next, 'server/app'), { recursive: true })) {
  if (!file.endsWith(MANIFEST)) continue
  const context = vm.createContext({})
  vm.runInContext(readFileSync(join(next, 'server/app', file), 'utf8'), context)
  for (const [route, { clientModules }] of Object.entries(context.__RSC_MANIFEST)) {
    const modules = Object.entries(clientModules)
      .filter(([, { chunks }]) => chunks.some((chunk) => isScript(chunk) && hasZod(chunk)))
      .map(([module]) => module)
    pages.push({ route, modules })
  }
}

// What every page loads before its own code
const { rootMainFiles } = JSON.parse(readFileSync(join(next, 'build-manifest.json'), 'utf8'))
const everyPage = rootMainFiles.filter((file) => isScript(file) && hasZod(file))

// A Next or Zod that writes these differently would leave nothing to find and
// the check passing for good; the forms have Zod, so not finding it there is that
const publicPages = pages.filter(({ route }) => !WITH_FORMS.test(route))
if (
  publicPages.length === 0 ||
  !pages.some(({ route, modules }) => WITH_FORMS.test(route) && modules.length > 0)
) {
  console.error(
    'public bundle check: did not find Zod on the pages with forms, so this check no longer reads the build right; update scripts/check-public-bundle.mjs'
  )
  process.exit(1)
}

const failed = publicPages.filter(({ modules }) => modules.length > 0)
if (failed.length === 0 && everyPage.length === 0) {
  console.log(`public bundle check: no Zod on ${publicPages.length} public pages`)
  process.exit(0)
}

console.error('public bundle check: Zod is in the JavaScript of')
if (everyPage.length > 0) console.error('  every page (apps/web/src/instrumentation-client.ts)')
for (const { route } of failed) console.error(`  ${route}`)

/** The source files among the modules: `[project]/apps/web/src/x.tsx <module evaluation>`. */
const sources = new Set()
if (everyPage.length > 0) sources.add(join(web, 'src/instrumentation-client.ts'))
for (const { modules } of failed) {
  for (const module of modules) {
    const path = module.match(/\[project\]\/((?:apps|packages)\/\S+?\.tsx?)/)?.[1]
    if (path && existsSync(join(root, path))) sources.add(join(root, path))
  }
}

const isZod = (path) => /\/node_modules\/zod\//.test(path)

/**
 * The files that import Zod, each with those that import something of it by
 * name. The path between them goes through `@kukan/shared`'s index, which says
 * nothing of who asked for what.
 */
async function zodImporters() {
  const { build } = await import('esbuild')
  const { metafile } = await build({
    entryPoints: [...sources],
    absWorkingDir: root,
    tsconfig: join(web, 'tsconfig.json'),
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'browser',
    outdir: join(next, 'check-public-bundle'),
    write: false,
    metafile: true,
    logLevel: 'silent',
    external: ['node:*', 'next', 'next/*', 'react', 'react-dom'],
    loader: { '.wasm': 'empty', '.css': 'empty', '.svg': 'empty', '.node': 'empty' },
  })
  const kept = new Set()
  for (const { inputs } of Object.values(metafile.outputs))
    for (const [path, { bytesInOutput }] of Object.entries(inputs))
      if (bytesInOutput > 0) kept.add(path)

  // What loads at the start: followed through a barrel, whose own code is
  // nothing, but only to files whose code is kept
  const reached = new Set([...sources].map((path) => relative(root, path)))
  const importers = new Set()
  for (const path of reached) {
    for (const { path: to, kind, external } of metafile.inputs[path]?.imports ?? []) {
      if (external || kind === 'dynamic-import') continue
      if (isZod(to)) {
        if (kept.has(path)) importers.add(path)
      } else if (kept.has(to) || /\/index\.tsx?$/.test(to)) reached.add(to)
    }
  }

  const code = new Map()
  for (const path of reached)
    if (kept.has(path) && /^(apps|packages)\/.*\.tsx?$/.test(path))
      code.set(path, readFileSync(join(root, path), 'utf8'))
  return [...importers].map((file) => {
    const exported = new Set(
      [
        ...(code.get(file) ?? '').matchAll(
          /^export (?:async )?(?:const|let|function\*?|class) (\w+)/gm
        ),
      ].map(([, name]) => name)
    )
    const users = []
    for (const [path, text] of code) {
      if (path === file) continue
      const names = [...text.matchAll(/^import (?!type\b)[^'"]*?\{([^}]*)\}/gm)]
        .flatMap(([, list]) => list.split(','))
        .map((item) => item.trim().split(/\s+as\s+/)[0])
        .filter((name) => exported.has(name))
      if (names.length > 0) users.push(`${path} (${names.join(', ')})`)
    }
    return { file, users }
  })
}

let importers = []
try {
  importers = await zodImporters()
} catch (error) {
  console.error(`\n(could not follow the imports: ${error.message.split('\n')[0]})`)
}

if (importers.length === 0) {
  console.error('\nCould not tell which import brought it. The client modules it came with:')
  for (const path of sources) console.error(`  ${relative(root, path)}`)
}
for (const { file, users } of importers) {
  console.error(`\n${file} imports Zod${users.length > 0 ? ', and is imported by' : ''}`)
  for (const user of users) console.error(`  ${user}`)
}
console.error(
  '\nMove the schemas, or what the page uses, into a file of its own (see packages/shared/src/pipeline-schemas.ts).'
)
process.exit(1)
