import { describe, it, expect } from 'vitest'
import { enforceSignUpName } from '../../auth/sign-up'

describe('enforceSignUpName', () => {
  it('accepts a slug name at sign-up', () => {
    expect(() => enforceSignUpName({ name: 'taro-yamada' })).not.toThrow()
  })

  it.each([
    ['spaces', 'Evil User'],
    ['capitals', 'Sysadmin'],
    ['over 100 characters', 'a'.repeat(101)],
    ['one character', 'a'],
    ['no name', undefined],
    ['a non-string', 42],
  ])('refuses %s with a 400', (_label, name) => {
    let thrown: unknown
    try {
      enforceSignUpName({ name })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toMatchObject({ statusCode: 400, body: { code: 'INVALID_USER_NAME' } })
  })
})
