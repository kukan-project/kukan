import { buffer } from 'node:stream/consumers'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import yauzl from 'yauzl'
import { openPackageZip } from '../../../services/download/package-download'

describe('openPackageZip', () => {
  it('writes the CRC-32 of a file that arrives in pieces', async () => {
    const stream = openPackageZip(
      { download: async () => Readable.from([Buffer.from('1234'), Buffer.from('56789')]) },
      {
        descriptor: { resources: [] },
        entries: [
          {
            path: 'digits.txt',
            storageKey: 'key',
            size: 9,
            compress: true,
            modified: new Date(2026, 0, 1),
          },
        ],
      } as unknown as Parameters<typeof openPackageZip>[1]
    )
    const body = await buffer(stream)

    const crc: Record<string, number> = {}
    for await (const entry of (await yauzl.fromBufferPromise(body)).eachEntry()) {
      crc[entry.fileName] = entry.crc32
    }
    // The check value every CRC-32 is published with
    expect(crc['digits.txt']).toBe(0xcbf43926)
  })
})
