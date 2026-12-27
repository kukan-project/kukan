import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(join(import.meta.dirname, '../globals.css'), 'utf8')

type Rgb = [number, number, number]

/** A token's `H S% L%` as RGB, each 0–1 */
function token(name: string): Rgb {
  const match = css.match(new RegExp(`--${name}: ([\\d.]+) ([\\d.]+)% ([\\d.]+)%;`))
  if (!match) throw new Error(`no --${name} in globals.css`)
  const [h, s, l] = [Number(match[1]), Number(match[2]) / 100, Number(match[3]) / 100]
  const channel = (n: number) => {
    const k = (n + h / 30) % 12
    return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))
  }
  return [channel(0), channel(8), channel(4)]
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: Rgb, b: Rgb): number {
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y)
  return (light + 0.05) / (dark + 0.05)
}

describe('theme contrast', () => {
  it.each([
    ['primary-foreground', 'primary'],
    ['destructive-foreground', 'destructive'],
    ['primary', 'background'],
    ['primary', 'muted'],
    ['destructive', 'background'],
    ['destructive', 'muted'],
    ['muted-foreground', 'background'],
    ['muted-foreground', 'muted'],
  ])('%s on %s is at least 4.5:1', (text, surface) => {
    expect(contrast(token(text), token(surface))).toBeGreaterThanOrEqual(4.5)
  })
})
