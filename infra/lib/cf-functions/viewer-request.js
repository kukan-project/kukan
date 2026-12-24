/* eslint-disable */
// CloudFront Function — Viewer Request
// 1. Access control: pass when source IP is in ALLOWED *or* Basic auth matches.
// 2. Cache bypass: inject a unique header when the request carries credentials.
// 3. Locale: resolve the UI locale into one header the HTML cache key varies on.
// 4. Client IP: state the viewer's address for the origin's sign-in rate limits.
//
// ALLOWED (IP ranges) and BASIC_AUTH (the full expected `Basic <base64>` header) are
// injected by CDK at synth time (see constructs/cdn.ts). Both empty → access control skipped.
// LOCALES / DEFAULT_LOCALE / LOCALE_HEADER / CLIENT_IP_HEADER are always injected
// from @kukan/shared.
var ALLOWED = []
var BASIC_AUTH = ''
var LOCALES = []
var DEFAULT_LOCALE = ''
var LOCALE_HEADER = ''
var CLIENT_IP_HEADER = ''

function handler(event) {
  // The cache key's bypass is this function's to set (below), never the viewer's
  delete event.request.headers['x-cache-bypass']
  // Next.js answers a page request carrying this with `{}`, which the HTML cache
  // would store for everyone. Only its Pages Router sends it, and KUKAN has none
  delete event.request.headers['x-middleware-prefetch']

  // --- Access control: IP allowlist OR Basic auth ---
  if ((ALLOWED.length || BASIC_AUTH) && !isIbisOffice(event.request.uri)) {
    var passIp = false
    if (ALLOWED.length) {
      var ip = event.viewer.ip
      for (var i = 0; i < ALLOWED.length; i++) {
        if (cidr(ip, ALLOWED[i])) {
          passIp = true
          break
        }
      }
    }
    var passAuth = false
    if (BASIC_AUTH) {
      var h = event.request.headers.authorization
      if (h && h.value === BASIC_AUTH) passAuth = true
    }
    if (!passIp && !passAuth) {
      // 401 (not 403) when Basic auth is configured so the browser prompts for credentials.
      if (BASIC_AUTH) {
        return {
          statusCode: 401,
          statusDescription: 'Unauthorized',
          headers: { 'www-authenticate': { value: 'Basic realm="KUKAN"' } },
        }
      }
      return { statusCode: 403, statusDescription: 'Forbidden' }
    }
  }

  // --- Cache bypass for credentialed requests ---
  // Any authenticated request must bypass the edge cache so personalized or
  // access-controlled responses are never stored and served to other users.
  // The value is CloudFront's per-request ID, not a timestamp: requests in the
  // same millisecond would get the same key and share one cache entry.
  var req = event.request
  if (hasSessionCookie(req) || hasApiToken(req)) {
    req.headers['x-cache-bypass'] = { value: event.context.requestId }
  }

  // --- Locale ---
  // Set unconditionally so a viewer-sent value never reaches the origin unchecked.
  // Keying on the resolved locale rather than the raw cookie and Accept-Language
  // keeps the key to one entry per locale instead of one per browser's header.
  req.headers[LOCALE_HEADER] = { value: resolveLocale(req) }

  // --- Client IP ---
  // Also unconditional: X-Forwarded-For ends in CloudFront's own address, and a
  // viewer-sent value here would let a client pick its own rate-limit bucket.
  req.headers[CLIENT_IP_HEADER] = { value: event.viewer.ip }
  return req
}

// Match the Better Auth session cookie by the `.session_token` suffix (covers
// `better-auth.session_token`, `__Secure-better-auth.session_token`, and any
// configured `<prefix>.session_token`) rather than a substring — a substring
// match would let any client inject the bypass with a cookie like
// `xsession_tokenx` and force cache misses.
// `slice` (not `endsWith`) for CloudFront Functions runtime compatibility.
function hasSessionCookie(req) {
  var SUFFIX = '.session_token'
  for (var name in req.cookies) {
    if (name === 'session_token' || name.slice(-SUFFIX.length) === SUFFIX) return true
  }
  return false
}

// The API accepts tokens too, and a page outside `/api/*` (the download
// permalink) hands the request's headers on to it. The site's Basic auth value
// is the same for every viewer, so it alone does not count.
function hasApiToken(req) {
  var h = req.headers
  if (h['x-kukan-api-key'] || h['x-ckan-api-key']) return true
  return !!(h.authorization && h.authorization.value !== BASIC_AUTH)
}

// Same order as the web app's request config: NEXT_LOCALE cookie, then
// Accept-Language by q, then the default.
function resolveLocale(req) {
  var c = req.cookies.NEXT_LOCALE
  if (c && LOCALES.indexOf(c.value) >= 0) return c.value
  var h = req.headers['accept-language']
  if (h) {
    var tags = h.value.split(',').map(function (part, i) {
      var p = part.trim().split(';q=')
      return { lang: p[0].trim().toLowerCase(), q: p[1] ? parseFloat(p[1]) : 1, i: i }
    })
    tags.sort(function (a, b) {
      return b.q - a.q || a.i - b.i
    })
    for (var j = 0; j < tags.length; j++) {
      var lang = tags[j].lang
      if (LOCALES.indexOf(lang) >= 0) return lang
      var prefix = lang.split('-')[0]
      if (LOCALES.indexOf(prefix) >= 0) return prefix
    }
  }
  return DEFAULT_LOCALE
}

// The ibisOffice app (ADR-065): a sandboxed frame, whose origin is opaque,
// loads it without the Basic auth credentials, and the files are upstream's
// published build and a static page, the same for every site. No dot segment
// or escape, which the origin could resolve to a path outside it.
function isIbisOffice(uri) {
  return uri.indexOf('/vendor/ibis-office/') === 0 && !/\.\.|%|\\/.test(uri)
}

// --- CIDR matching (IPv4 + IPv6) ---

function cidr(ip, range) {
  var s = range.indexOf('/')
  var base = s < 0 ? range : range.substring(0, s)
  var isV6 = ip.indexOf(':') >= 0
  if (isV6 !== base.indexOf(':') >= 0) return false
  if (!isV6) {
    var bits = s < 0 ? 32 : parseInt(range.substring(s + 1), 10)
    var a = ip.split('.'),
      b = base.split('.')
    var ipN = ((+a[0] << 24) | (+a[1] << 16) | (+a[2] << 8) | +a[3]) >>> 0
    var bN = ((+b[0] << 24) | (+b[1] << 16) | (+b[2] << 8) | +b[3]) >>> 0
    var m = bits ? (~0 << (32 - bits)) >>> 0 : 0
    return (ipN & m) === (bN & m)
  }
  var bits6 = s < 0 ? 128 : parseInt(range.substring(s + 1), 10)
  var ab = expandV6(ip),
    bb = expandV6(base)
  var full = bits6 >> 3
  for (var j = 0; j < full; j++) if (ab[j] !== bb[j]) return false
  var rem = bits6 & 7
  if (rem) {
    var mk = (0xff << (8 - rem)) & 0xff
    if ((ab[full] & mk) !== (bb[full] & mk)) return false
  }
  return true
}

function expandV6(addr) {
  var halves = addr.split('::')
  var groups
  if (halves.length === 2) {
    var left = halves[0] ? halves[0].split(':') : []
    var right = halves[1] ? halves[1].split(':') : []
    groups = left.slice()
    for (var i = 0; i < 8 - left.length - right.length; i++) groups.push('0')
    groups = groups.concat(right)
  } else {
    groups = addr.split(':')
  }
  var bytes = []
  for (var k = 0; k < groups.length; k++) {
    var n = parseInt(groups[k], 16) || 0
    bytes.push((n >> 8) & 0xff, n & 0xff)
  }
  return bytes
}
