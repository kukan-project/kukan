/**
 * Every message a page's client components use has to reach the browser.
 *
 * `setup.ts` mocks next-intl with all of `en.json`, so a component's own test
 * passes whether its messages are sent or not. This follows the imports of the
 * public and auth pages and compares the namespaces their client components
 * name with those the layouts send. The dashboard needs no such list: it is
 * sent all the rest.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { basename, join, sep } from 'node:path'
import { build } from 'esbuild'
import { describe, it, expect, beforeAll } from 'vitest'
import en from '../../../messages/en.json'
import ja from '../../../messages/ja.json'
import {
  AUTH_NAMESPACES,
  DASHBOARD_ONLY_RESOURCE_KEY,
  PUBLIC_NAMESPACES,
  authMessages,
  dashboardMessages,
  publicMessages,
} from '../client-messages'
import { deepMerge, type Messages } from '../deep-merge'

const WEB_DIR = join(__dirname, '../../..')
const APP_DIR = 'src/app'

/**
 * Calls the text of the file cannot place in a namespace, with what they use.
 * A new one fails the test until it is read through and listed here.
 */
const NOT_TRACEABLE: Record<string, { namespaces: string[]; because: string }> = {
  'src/components/search/dataset-list.tsx': {
    namespaces: ['dataset', 'common'],
    because: 'useTranslations() without a namespace; every key it asks for is a literal',
  },
}

const ROUTE_FILE =
  /^(page|layout|template|default|loading|error|global-error|not-found|forbidden|unauthorized)\.tsx$/

/** What each file imports, dynamic imports included, by path from `apps/web`. */
let imports: Map<string, string[]>
let routeFiles: string[]

const code = new Map<string, string>()
function read(file: string): string {
  if (!code.has(file)) {
    // Comments may name a call or a key that the code does not use
    const text = readFileSync(join(WEB_DIR, file), 'utf8')
    code.set(file, text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, ''))
  }
  return code.get(file)!
}

beforeAll(async () => {
  routeFiles = readdirSync(join(WEB_DIR, APP_DIR), { recursive: true, encoding: 'utf8' })
    .filter((file) => ROUTE_FILE.test(basename(file)))
    // With `/`, as esbuild names files on any system
    .map((file) => [APP_DIR, ...file.split(sep)].join('/'))
  const { metafile } = await build({
    entryPoints: routeFiles,
    absWorkingDir: WEB_DIR,
    tsconfig: join(WEB_DIR, 'tsconfig.json'),
    bundle: true,
    write: false,
    metafile: true,
    outdir: 'unused',
    format: 'esm',
    splitting: true,
    logLevel: 'silent',
    loader: { '.css': 'empty' },
    plugins: [
      {
        // The app's own files are `./` and `@/`; packages do not read messages
        name: 'app-only',
        setup({ onResolve }) {
          onResolve({ filter: /^([^.@/]|@[^/])/ }, ({ kind, path }) =>
            kind === 'entry-point' ? undefined : { path, external: true }
          )
        },
      },
    ],
  })
  imports = new Map(
    Object.entries(metafile.inputs).map(([file, input]) => [
      file,
      input.imports.filter((i) => !i.external && /\.tsx?$/.test(i.path)).map((i) => i.path),
    ])
  )
})

/** The files that run in the browser on these routes: from each `'use client'` file down. */
function clientFiles(entries: string[]): string[] {
  const visited = { server: new Set<string>(), client: new Set<string>() }
  const visit = (file: string, fromClient: boolean) => {
    const isClient = fromClient || /^\s*['"]use client['"]/.test(read(file))
    const seen = isClient ? visited.client : visited.server
    if (seen.has(file)) return
    seen.add(file)
    for (const imported of imports.get(file) ?? []) visit(imported, isClient)
  }
  for (const entry of entries) visit(entry, false)
  return [...visited.client]
}

/** `file: problem` for each use of a message that is not among `sent`. */
function missing(files: string[], sent: readonly string[]): string[] {
  return files.flatMap((file) => {
    const text = read(file)
    const problems: string[] = []
    const needs = (namespace: string) => {
      const [top, sub] = namespace.split('.')
      if (!sent.includes(top) || (top === 'resource' && sub === DASHBOARD_ONLY_RESOURCE_KEY))
        problems.push(`${file}: ${namespace}`)
    }
    for (const [, argument] of text.matchAll(/\buseTranslations\(([^)]*)\)/g)) {
      const literal = argument.match(/^\s*(['"])([^'"]+)\1\s*,?\s*$/)?.[2]
      if (literal) needs(literal)
      else if (NOT_TRACEABLE[file]) NOT_TRACEABLE[file].namespaces.forEach(needs)
      else problems.push(`${file}: useTranslations(${argument}) not in NOT_TRACEABLE`)
    }
    // `t('columnSettings.…')` under `resource`
    if (new RegExp(`['"\`](resource\\.)?${DASHBOARD_ONLY_RESOURCE_KEY}\\.`).test(text))
      problems.push(`${file}: resource.${DASHBOARD_ONLY_RESOURCE_KEY}`)
    return problems
  })
}

const within = (area: string) => (file: string) => file.startsWith(`${APP_DIR}/${area}/`)
const publicFiles = () =>
  clientFiles(routeFiles.filter((file) => !within('auth')(file) && !within('dashboard')(file)))
const authFiles = () => clientFiles(routeFiles.filter(within('auth')))

describe('messages sent to the browser', () => {
  it('cover what the public pages use', () => {
    expect(missing(publicFiles(), PUBLIC_NAMESPACES)).toEqual([])
  })

  it('cover what the auth pages use', () => {
    expect(missing(authFiles(), [...PUBLIC_NAMESPACES, ...AUTH_NAMESPACES])).toEqual([])
  })

  // Shows that the two above can fail, and that nothing is sent for no reason
  it.each(PUBLIC_NAMESPACES)('would be missed without %s', (namespace) => {
    const others = PUBLIC_NAMESPACES.filter((name) => name !== namespace)
    expect(missing(publicFiles(), others)).not.toEqual([])
  })

  it.each(AUTH_NAMESPACES)('would be missed on the auth pages without %s', (namespace) => {
    const others = AUTH_NAMESPACES.filter((name) => name !== namespace)
    expect(missing(authFiles(), [...PUBLIC_NAMESPACES, ...others])).not.toEqual([])
  })

  it('finds the dashboard-only part of resource where it is used', () => {
    const files = clientFiles(routeFiles.filter(within('dashboard')))
    expect(missing(files, Object.keys(en))).toContain(
      `src/components/dashboard/dataset/table-settings.tsx: resource.${DASHBOARD_ONLY_RESOURCE_KEY}`
    )
  })

  it('lists only calls that are still there', () => {
    for (const [file, { namespaces }] of Object.entries(NOT_TRACEABLE)) {
      expect(publicFiles()).toContain(file)
      expect(read(file)).toMatch(/useTranslations\(\s*\)/)
      // The keys it asks for, all literals as the entry says
      const keys = [...read(file).matchAll(/\bt\(\s*(['"`]?)([^'"`),]*)/g)]
      expect(keys.length).toBeGreaterThan(0)
      for (const [, quote, key] of keys) {
        expect(quote).toBe("'")
        expect(namespaces).toContain(key.split('.')[0])
      }
    }
  })
})

describe.each([
  ['en', en],
  ['ja', ja],
])('split of %s.json', (_, all: Messages) => {
  it('gives the dashboard every message once', () => {
    expect(deepMerge(publicMessages(all), dashboardMessages(all))).toEqual(all)
    expect(publicMessages(all)).not.toHaveProperty(`resource.${DASHBOARD_ONLY_RESOURCE_KEY}`)
    expect(dashboardMessages(all).resource).toEqual({
      [DASHBOARD_ONLY_RESOURCE_KEY]: (all.resource as Messages)[DASHBOARD_ONLY_RESOURCE_KEY],
    })
  })

  it('names namespaces that exist', () => {
    expect(Object.keys(publicMessages(all)).sort()).toEqual([...PUBLIC_NAMESPACES].sort())
    expect(authMessages(all).auth).toBe(all.auth)
  })
})
