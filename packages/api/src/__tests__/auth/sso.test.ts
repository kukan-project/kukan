import { describe, it, expect } from 'vitest'
import { userNameSchema } from '@kukan/shared'
import { userNameBase } from '../../auth/sso'

describe('userNameBase', () => {
  it.each([
    ['taro.yamada@example.org', 'taro.yamada'],
    ['Taro_Yamada@example.org', 'taro_yamada'],
    ['taro+catalog@example.org', 'taro-catalog'],
    ['.taro.@example.org', 'taro'],
    ['t@example.org', 'user-t'],
    ['山田@example.org', 'user'],
  ])('makes %s into %s', (email, name) => {
    expect(userNameBase(email)).toBe(name)
    expect(userNameSchema.safeParse(name).success).toBe(true)
  })
})
