import { describe, it, expect } from 'vitest'
import { CREDENTIAL_HEADERS } from '../../constructs/waf'
import { loadViewerRequestCode } from '../inject'

/**
 * The CF Function is plain JS injected with config at synth time. We exercise the
 * *real* injected source (via loadViewerRequestCode) by evaluating it and calling
 * handler(), so both the injection (cdn glue) and the runtime logic are covered.
 */

interface CfResult {
  statusCode?: number
  statusDescription?: string
  headers?: Record<string, { value: string }>
  cookies?: Record<string, { value?: string }>
}
type Handler = (event: unknown) => CfResult

function makeHandler(
  allowedIpRanges?: string[],
  basicAuth?: { username: string; password: string }
): Handler {
  // new Function is safe here: `src` is our own repo file + test-literal config, never user input.
  const src = loadViewerRequestCode(allowedIpRanges, basicAuth)
  return new Function('event', `${src}\nreturn handler(event)`) as Handler
}

function event(
  ip: string,
  opts: {
    auth?: string
    cookies?: Record<string, unknown>
    headers?: Record<string, string>
    uri?: string
  } = {}
): unknown {
  const headers: Record<string, { value: string }> = {}
  for (const [k, v] of Object.entries(opts.headers ?? {})) headers[k] = { value: v }
  if (opts.auth) headers.authorization = { value: opts.auth }
  return {
    context: { requestId: 'req-id' },
    viewer: { ip },
    request: { uri: opts.uri ?? '/', cookies: opts.cookies ?? {}, headers },
  }
}

const basicHeader = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`

/** A forwarded request has no statusCode (the function returns event.request). */
const forwarded = (r: CfResult) => r.statusCode === undefined

describe('viewer-request access control', () => {
  describe('open (neither gate configured)', () => {
    it('forwards any request', () => {
      const h = makeHandler()
      expect(forwarded(h(event('8.8.8.8')))).toBe(true)
    })
  })

  describe('IP allowlist only', () => {
    const h = makeHandler(['203.0.113.0/24', '2001:db8::/32'])

    it('forwards an allowed IPv4', () => {
      expect(forwarded(h(event('203.0.113.5')))).toBe(true)
    })
    it('rejects a denied IPv4 with 403', () => {
      expect(h(event('8.8.8.8')).statusCode).toBe(403)
    })
    it('forwards an allowed IPv6 (CIDR + :: expansion)', () => {
      expect(forwarded(h(event('2001:db8::1')))).toBe(true)
    })
    it('rejects a denied IPv6 with 403', () => {
      expect(h(event('2002::1')).statusCode).toBe(403)
    })
  })

  describe('Basic auth only', () => {
    const h = makeHandler(undefined, { username: 'preview', password: 'secret' })
    const good = basicHeader('preview', 'secret')

    it('forwards with valid credentials', () => {
      expect(forwarded(h(event('8.8.8.8', { auth: good })))).toBe(true)
    })
    it('rejects missing credentials with 401 + WWW-Authenticate', () => {
      const r = h(event('8.8.8.8'))
      expect(r.statusCode).toBe(401)
      expect(r.headers?.['www-authenticate'].value).toContain('Basic')
    })
    it('rejects wrong credentials with 401', () => {
      expect(h(event('8.8.8.8', { auth: basicHeader('preview', 'wrong') })).statusCode).toBe(401)
    })
  })

  describe('IP allowlist OR Basic auth (both configured)', () => {
    const h = makeHandler(['203.0.113.0/24'], { username: 'preview', password: 'secret' })
    const good = basicHeader('preview', 'secret')

    it('forwards an allowed IP without credentials', () => {
      expect(forwarded(h(event('203.0.113.5')))).toBe(true)
    })
    it('forwards a denied IP with valid credentials', () => {
      expect(forwarded(h(event('8.8.8.8', { auth: good })))).toBe(true)
    })
    it('forwards an allowed IP even with wrong credentials (IP wins)', () => {
      expect(forwarded(h(event('203.0.113.5', { auth: 'Basic nope' })))).toBe(true)
    })
    it('returns 401 (not 403) for a denied IP without credentials', () => {
      expect(h(event('8.8.8.8')).statusCode).toBe(401)
    })
  })

  describe('the ibisOffice app (ADR-065)', () => {
    const h = makeHandler(['203.0.113.0/24'], { username: 'preview', password: 'secret' })
    const app = '/vendor/ibis-office/1.2.3/pkg/ibis_office_app.js'

    it('forwards it without credentials, as a sandboxed frame asks for it', () => {
      expect(forwarded(h(event('8.8.8.8', { uri: app })))).toBe(true)
    })
    it.each([
      '/vendor/ibis-office/../../api/v1/users',
      '/vendor/ibis-office/%2e%2e/%2e%2e/api/v1/users',
      '/vendor/ibis-office/..%2f..%2fapi/v1/users',
      '/vendor/ibis-office/..\\..\\api/v1/users',
    ])('gates %s, which the origin could resolve outside it', (uri) => {
      expect(h(event('8.8.8.8', { uri })).statusCode).toBe(401)
    })
    it('gates the rest of the vendored files', () => {
      expect(
        h(event('8.8.8.8', { uri: '/vendor/duckdb-extensions/spatial.wasm' })).statusCode
      ).toBe(401)
    })
  })

  describe('cookie-based cache bypass', () => {
    const h = makeHandler() // open, so the request is forwarded and we can inspect headers

    it('injects x-cache-bypass for a session cookie', () => {
      const r = h(event('8.8.8.8', { cookies: { 'better-auth.session_token': { value: 'x' } } }))
      expect(r.headers?.['x-cache-bypass']).toBeDefined()
    })
    it('matches the bare session_token cookie name', () => {
      const r = h(event('8.8.8.8', { cookies: { session_token: { value: 'x' } } }))
      expect(r.headers?.['x-cache-bypass']).toBeDefined()
    })
    it('does NOT match a substring-injection cookie (xsession_tokenx)', () => {
      const r = h(event('8.8.8.8', { cookies: { xsession_tokenx: { value: 'x' } } }))
      expect(r.headers?.['x-cache-bypass']).toBeUndefined()
    })
    it('leaves requests without a session cookie untouched', () => {
      const r = h(event('8.8.8.8', { cookies: { other: { value: 'x' } } }))
      expect(r.headers?.['x-cache-bypass']).toBeUndefined()
    })
    it('drops a viewer-sent x-cache-bypass from a request without a session', () => {
      const r = h(event('8.8.8.8', { headers: { 'x-cache-bypass': 'mine' } }))
      expect(r.headers?.['x-cache-bypass']).toBeUndefined()
    })
    it('replaces a viewer-sent x-cache-bypass with its own for a session', () => {
      const r = h(
        event('8.8.8.8', {
          cookies: { 'better-auth.session_token': { value: 'x' } },
          headers: { 'x-cache-bypass': 'mine' },
        })
      )
      expect(r.headers?.['x-cache-bypass']?.value).toBe('req-id')
    })
    it('drops x-middleware-prefetch, which would have an empty page cached', () => {
      const r = h(event('8.8.8.8', { headers: { 'x-middleware-prefetch': '1' } }))
      expect(forwarded(r)).toBe(true)
      expect(r.headers?.['x-middleware-prefetch']).toBeUndefined()
    })
  })

  describe('token-based cache bypass', () => {
    const open = makeHandler()

    it.each([
      ['authorization', 'Bearer kukan_abc'],
      ['authorization', 'kukan_abc'],
      ['x-kukan-api-key', 'kukan_abc'],
      ['x-ckan-api-key', 'kukan_abc'],
    ])('injects x-cache-bypass for a %s header', (name, value) => {
      const r = open(event('8.8.8.8', { headers: { [name]: value } }))
      expect(r.headers?.['x-cache-bypass']).toBeDefined()
    })
    // The WAF's list of credential headers and this function's must not drift apart
    it.each(CREDENTIAL_HEADERS.filter((name) => name !== 'cookie'))(
      'covers %s from the WAF credential headers',
      (name) => {
        const r = open(event('8.8.8.8', { headers: { [name]: 'Bearer kukan_abc' } }))
        expect(r.headers?.['x-cache-bypass']).toBeDefined()
      }
    )

    describe('behind the site Basic auth', () => {
      const gated = makeHandler(undefined, { username: 'preview', password: 'secret' })
      const good = basicHeader('preview', 'secret')

      it('does not count the site credentials, which every viewer sends', () => {
        const r = gated(event('8.8.8.8', { auth: good }))
        expect(forwarded(r)).toBe(true)
        expect(r.headers?.['x-cache-bypass']).toBeUndefined()
      })
      it('injects x-cache-bypass for a token header sent alongside them', () => {
        const r = gated(event('8.8.8.8', { auth: good, headers: { 'x-kukan-api-key': 'k' } }))
        expect(r.headers?.['x-cache-bypass']).toBeDefined()
      })
    })
  })

  describe('locale header', () => {
    const h = makeHandler()
    const locale = (opts: Parameters<typeof event>[1]) =>
      h(event('8.8.8.8', opts)).headers?.['x-kukan-locale']?.value

    it('takes the NEXT_LOCALE cookie first', () => {
      expect(
        locale({ cookies: { NEXT_LOCALE: { value: 'ja' } }, headers: { 'accept-language': 'en' } })
      ).toBe('ja')
    })
    it('ignores an unsupported cookie value and falls through to Accept-Language', () => {
      expect(
        locale({ cookies: { NEXT_LOCALE: { value: 'fr' } }, headers: { 'accept-language': 'ja' } })
      ).toBe('ja')
    })
    it('picks the highest-q supported tag, matching on the primary subtag', () => {
      expect(locale({ headers: { 'accept-language': 'fr;q=0.9, en-US;q=0.5, ja-JP;q=0.8' } })).toBe(
        'ja'
      )
    })
    it('keeps header order between equal q values', () => {
      expect(locale({ headers: { 'accept-language': 'ja, en' } })).toBe('ja')
    })
    it('falls back to the default locale', () => {
      expect(locale({ headers: { 'accept-language': 'fr, de' } })).toBe('en')
      expect(locale({})).toBe('en')
    })
    it('overwrites a viewer-sent value', () => {
      expect(locale({ headers: { 'x-kukan-locale': 'fr', 'accept-language': 'ja' } })).toBe('ja')
    })
  })

  describe('client IP header', () => {
    const h = makeHandler()

    it('states the viewer address, IPv6 included', () => {
      expect(h(event('8.8.8.8')).headers?.['x-kukan-client-ip']?.value).toBe('8.8.8.8')
      expect(h(event('2001:db8::1')).headers?.['x-kukan-client-ip']?.value).toBe('2001:db8::1')
    })
    it('overwrites a viewer-sent value', () => {
      const r = h(event('8.8.8.8', { headers: { 'x-kukan-client-ip': '203.0.113.9' } }))
      expect(r.headers?.['x-kukan-client-ip']?.value).toBe('8.8.8.8')
    })
  })
})
