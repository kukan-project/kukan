import { describe, expect, it } from 'vitest'
import { carriesFileMetadata } from '../file-metadata'

describe('carriesFileMetadata', () => {
  it('covers a format whether or not a page can show it', () => {
    for (const format of ['JPEG', 'HEIC', 'MOV', 'AVI', 'MP3', 'WMA', 'PDF', 'XLS', 'XLSM']) {
      expect(carriesFileMetadata(format), format).toBe(true)
    }
    for (const format of ['CSV', 'MD', 'ZIP', null]) {
      expect(carriesFileMetadata(format), String(format)).toBe(false)
    }
  })
})
