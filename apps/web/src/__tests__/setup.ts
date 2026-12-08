import '@testing-library/jest-dom/vitest'
import { createContext, createElement, useContext } from 'react'
import { vi } from 'vitest'
import messages from '../../messages/en.json'

// jsdom lacks ResizeObserver, required by Radix primitives (e.g. Switch)
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = globalThis.ResizeObserver ?? ResizeObserverStub

// jsdom has no layout, so Radix Select throws when it scrolls the open item
// into view — a no-op keeps tests able to open a Select
Element.prototype.scrollIntoView ??= vi.fn()

// Mock next/link
vi.mock('next/link', () => ({
  default: ({
    children,
    href,
    ...props
  }: {
    children: React.ReactNode
    href: string
    [key: string]: unknown
  }) => createElement('a', { href, ...props }, children),
  useLinkStatus: () => ({ pending: false }),
}))

// Mock next/navigation — notFound() throws to mimic Next.js render interruption
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({ nameOrId: 'test-entity' }),
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND')
  }),
  redirect: vi.fn(() => {
    throw new Error('NEXT_REDIRECT')
  }),
}))

// Mock next-intl
type Messages = Record<string, unknown>

/** Dotted lookup, as real next-intl does — `t('group.key')` inside a namespace. */
function resolve(obj: Messages, key: string): string | undefined {
  let current: unknown = obj
  for (const part of key.split('.')) {
    if (!current || typeof current !== 'object') return undefined
    current = (current as Messages)[part]
  }
  return typeof current === 'string' ? current : undefined
}

function resolveNamespace(obj: Messages, path: string): Messages | null {
  const parts = path.split('.')
  let current: unknown = obj
  for (const part of parts) {
    if (current && typeof current === 'object' && part in (current as Messages)) {
      current = (current as Messages)[part]
    } else {
      return null
    }
  }
  return typeof current === 'object' && current !== null ? (current as Messages) : null
}

function makeTranslator(namespace?: string) {
  const ns = namespace ? resolveNamespace(messages as Messages, namespace) : null
  const t = (key: string, params?: Record<string, unknown>) => {
    let msg: string | undefined
    if (ns) {
      // Namespaced: resolve key within namespace
      msg = resolve(ns, key)
    } else {
      // Root: resolve dot-notation like "dataset.title"
      const [first, ...rest] = key.split('.')
      const sub = (messages as Messages)[first] as Messages | undefined
      if (sub && rest.length > 0) msg = resolve(sub, rest.join('.'))
    }
    msg = msg ?? (namespace ? `${namespace}.${key}` : key)
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        // `{n, number}` too, so a count assertion does not meet a raw placeholder
        const name = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        msg = msg.replace(new RegExp(`\\{${name}(, *number)?\\}`, 'g'), (_m, numeric) =>
          numeric && typeof v === 'number' ? new Intl.NumberFormat('en').format(v) : String(v)
        )
      }
    }
    return msg
  }
  t.has = (key: string) => {
    if (ns) return resolve(ns, key) !== undefined
    const [first, ...rest] = key.split('.')
    const sub = (messages as Messages)[first] as Messages | undefined
    return sub !== undefined && rest.length > 0 && resolve(sub, rest.join('.')) !== undefined
  }
  return t
}

// Locale defaults to 'en'; tests wrap in NextIntlClientProvider to switch it
const LocaleContext = createContext('en')

vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => makeTranslator(ns),
  useLocale: () => useContext(LocaleContext),
  useTimeZone: () => 'Asia/Tokyo',
  NextIntlClientProvider: ({ locale, children }: { locale?: string; children: React.ReactNode }) =>
    createElement(LocaleContext.Provider, { value: locale ?? 'en' }, children),
}))

// Mock next-intl/server (for async server components)
vi.mock('next-intl/server', () => ({
  getTranslations: async (ns: string) => makeTranslator(ns),
  getLocale: async () => 'en',
}))

// Mock server-only (no-op in test environment)
vi.mock('server-only', () => ({}))
