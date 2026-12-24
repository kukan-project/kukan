import { describe, it, expect } from 'vitest'
import { GET as nextStatic } from '../%5Fnext/static/[...path]/route'
import { GET as ibisOffice } from '../vendor/ibis-office/[...path]/route'

describe('a static path that names no file', () => {
  it.each([
    ['/_next/static/', nextStatic],
    ['/vendor/ibis-office/', ibisOffice],
  ])('under %s answers an empty 404', async (_prefix, get) => {
    const response = get()
    expect(response.status).toBe(404)
    expect(await response.text()).toBe('')
    expect(response.headers.get('cache-control')).toBe('no-store')
  })
})
