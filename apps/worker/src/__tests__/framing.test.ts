import { describe, it, expect } from 'vitest'
import { mayBeFramed } from '../framing'

const page = (headers: Record<string, string> = {}, url = 'https://www.example.jp/a.html') =>
  mayBeFramed({ url, headers: new Headers({ 'content-type': 'text/html', ...headers }) })

describe('mayBeFramed', () => {
  it('takes a page whose site says nothing about frames', () => {
    expect(page()).toBe(true)
    expect(page({ 'content-type': 'Text/HTML; charset=Shift_JIS' })).toBe(true)
    expect(page({ 'content-security-policy': "default-src 'self'" })).toBe(true)
    expect(mayBeFramed({ url: 'https://www.example.jp/', headers: new Headers() })).toBe(true)
  })

  it.each([
    [{ 'x-frame-options': 'SAMEORIGIN' }],
    [{ 'x-frame-options': 'deny' }],
    [{ 'content-security-policy': "default-src *; Frame-Ancestors 'self'" }],
    [{ 'content-security-policy': 'frame-ancestors https://partner.example' }],
    // Two policies: the stricter one holds
    [{ 'content-security-policy': "frame-ancestors *, frame-ancestors 'none'" }],
    [{ 'content-disposition': 'attachment; filename="a.html"' }],
    [{ 'content-type': 'application/pdf' }],
  ])('leaves out %o', (headers) => {
    expect(page(headers)).toBe(false)
  })

  it('goes by frame-ancestors over X-Frame-Options, as browsers do', () => {
    expect(
      page({ 'content-security-policy': 'frame-ancestors *', 'x-frame-options': 'DENY' })
    ).toBe(true)
  })

  it('leaves out a page that ends up over http', () => {
    expect(page({}, 'http://www.example.jp/a.html')).toBe(false)
  })
})
