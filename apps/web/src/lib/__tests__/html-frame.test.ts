// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { HTML_FRAME_SANDBOX, htmlFrameSource } from '../html-frame'

const drawn = (html: string) =>
  new DOMParser().parseFromString(htmlFrameSource(html).source, 'text/html')

describe('htmlFrameSource', () => {
  it('grants the frame neither scripts, forms nor an origin', () => {
    expect(HTML_FRAME_SANDBOX).not.toMatch(/scripts|same-origin|forms|top-navigation/)
  })

  it('puts its policy before anything the file loads', () => {
    const doc = drawn('<head><style>p{color:red}</style></head><p>x</p>')
    const first = doc.head.firstElementChild as HTMLMetaElement
    expect(first.httpEquiv).toBe('Content-Security-Policy')
    expect(first.content).toContain("default-src 'none'")
    expect(first.content).not.toMatch(/script-src|https?:/)
    expect(doc.querySelector('style')?.textContent).toBe('p{color:red}')
  })

  it.each(['head', 'documentElement', 'querySelector', 'querySelectorAll'])(
    'keeps its policy first for a file that names an element %s',
    (name) => {
      const { source } = htmlFrameSource(`<form name="${name}"><p>x</p></form><img name="${name}">`)
      expect(source).toMatch(/^<!doctype html><meta http-equiv="Content-Security-Policy"/)
      expect(source).toContain('<p>x</p>')
    }
  )

  it('drops what reaches a host the policy does not cover', () => {
    const doc = drawn(
      '<head><link rel="preconnect" href="https://out.example"><base href="https://out.example/">' +
        '<meta http-equiv="refresh" content="0;url=https://out.example"></head>' +
        '<iframe srcdoc="<link rel=preconnect href=https://out.example>"></iframe>' +
        '<div><template shadowrootmode="open"><link rel="preconnect" href="https://out.example"></template></div>'
    )
    expect(
      doc.querySelectorAll('link, iframe, base, template, meta[http-equiv=refresh]')
    ).toHaveLength(0)
  })

  it('opens an absolute link in a new tab and moves within the file for a fragment', () => {
    const doc = drawn(
      '<a href="https://example.com/a" target="_self">out</a><a href="#s1" target="_blank">in</a>'
    )
    const [out, within] = doc.querySelectorAll('a')
    expect(out.getAttribute('href')).toBe('https://example.com/a')
    expect(out.getAttribute('target')).toBe('_blank')
    expect(out.getAttribute('rel')).toBe('noopener noreferrer')
    expect(within.getAttribute('href')).toBe('about:srcdoc#s1')
    expect(within.hasAttribute('target')).toBe(false)
  })

  it.each([
    [
      'a chart library from a CDN',
      '<script src="https://cdn.example/chart.js"></script><canvas></canvas>',
    ],
    ['a script of its own', '<script>draw()</script>'],
    ['a stylesheet', '<link rel="stylesheet" href="https://fonts.example/css2">'],
    ['an image in a style attribute', '<div style="background-image:url(chart.png)"></div>'],
    ['an image given by srcset alone', '<picture><source srcset="a.webp"></picture>'],
    ['an image in an SVG', '<svg><image href="chart.png"/></svg>'],
    ['the pages of a frameset', '<frameset><frame src="menu.html"></frameset>'],
    ['a relative image', '<img src="img/a.png">'],
    ['a font in its CSS', "<style>@font-face{src:url('https://fonts.example/a.woff2')}</style>"],
  ])('says the page is partial for %s', (_, html) => {
    expect(htmlFrameSource(html).partial).toBe(true)
  })

  it('does not say so for a file that carries all it draws', () => {
    const html =
      '<script type="application/ld+json">{}</script><link rel="canonical" href="https://example.com/">' +
      '<style>p{background:url("data:image/png;base64,AA")} svg{fill:url(#g)} b{background:url("data:image/svg+xml,%3Csvg filter=\'url(%23n)\'/%3E")}</style>' +
      '<img src="data:image/png;base64,AA"><svg><rect width="4" height="4"/><image href="data:image/png;base64,AA"/><image xlink:href="data:image/png;base64,AA"/></svg>'
    expect(htmlFrameSource(html).partial).toBe(false)
  })

  it('leaves a relative link, or one off the allowlist, no link', () => {
    const doc = drawn(
      '<a href="./b.html">b</a><a href="javascript:alert(1)">js</a>' +
        '<svg><a xlink:href="javascript:alert(1)"><text>s</text></a></svg>' +
        '<map><area href="/top"></map>'
    )
    for (const el of doc.querySelectorAll('a, area')) {
      expect(el.getAttributeNames().filter((n) => n.includes('href'))).toEqual([])
    }
  })
})
