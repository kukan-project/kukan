import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Readable } from 'stream'
import { S3StorageAdapter } from '../s3'

// Mock @aws-sdk/client-s3
const mockSend = vi.fn()
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: vi.fn().mockImplementation(function () {
    return { send: mockSend }
  }),
  PutObjectCommand: vi.fn().mockImplementation(function (input: unknown) {
    return { input, _type: 'PutObject' }
  }),
  GetObjectCommand: vi.fn().mockImplementation(function (input: unknown) {
    return { input, _type: 'GetObject' }
  }),
  GetObjectTaggingCommand: vi.fn().mockImplementation(function (input: unknown) {
    return { input, _type: 'GetObjectTagging' }
  }),
  PutObjectTaggingCommand: vi.fn().mockImplementation(function (input: unknown) {
    return { input, _type: 'PutObjectTagging' }
  }),
  DeleteObjectCommand: vi.fn().mockImplementation(function (input: unknown) {
    return { input, _type: 'DeleteObject' }
  }),
  CopyObjectCommand: vi.fn().mockImplementation(function (input: unknown) {
    return { input, _type: 'CopyObject' }
  }),
  ListObjectsV2Command: vi.fn().mockImplementation(function (input: unknown) {
    return { input, _type: 'ListObjectsV2' }
  }),
  DeleteObjectsCommand: vi.fn().mockImplementation(function (input: unknown) {
    return { input, _type: 'DeleteObjects' }
  }),
}))

// Mock @aws-sdk/lib-storage
const mockUploadDone = vi.fn()
vi.mock('@aws-sdk/lib-storage', () => ({
  Upload: vi.fn().mockImplementation(function () {
    return { done: mockUploadDone }
  }),
}))

// Mock @aws-sdk/s3-request-presigner
const mockGetSignedUrl = vi.fn()
vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: (...args: unknown[]) => mockGetSignedUrl(...args),
}))

describe('S3StorageAdapter', () => {
  let storage: S3StorageAdapter

  beforeEach(() => {
    mockSend.mockReset()
    mockUploadDone.mockReset()
    mockGetSignedUrl.mockReset()
    storage = new S3StorageAdapter({
      bucket: 'test-bucket',
      region: 'ap-northeast-1',
      endpoint: 'http://localhost:9000',
      accessKeyId: 'minioadmin',
      secretAccessKey: 'minioadmin',
    })
  })

  it('reads the tags of an object as a record', async () => {
    mockSend.mockResolvedValue({ TagSet: [{ Key: 'a', Value: '1' }] })

    expect(await storage.tags('test/key.txt')).toEqual({ a: '1' })
    expect(mockSend.mock.calls[0][0]).toEqual({
      input: { Bucket: 'test-bucket', Key: 'test/key.txt' },
      _type: 'GetObjectTagging',
    })
  })

  it('takes one tag off an object, writing the others back', async () => {
    mockSend.mockResolvedValue({
      TagSet: [
        { Key: 'a', Value: '1' },
        { Key: 'b', Value: '2' },
      ],
    })
    await storage.removeTag('test/key.txt', 'a')
    expect(mockSend.mock.calls[1][0]).toEqual({
      input: {
        Bucket: 'test-bucket',
        Key: 'test/key.txt',
        Tagging: { TagSet: [{ Key: 'b', Value: '2' }] },
      },
      _type: 'PutObjectTagging',
    })

    mockSend.mockClear()
    await storage.removeTag('test/key.txt', 'none')
    expect(mockSend).toHaveBeenCalledOnce()
  })

  describe('upload', () => {
    it('should upload Buffer with PutObjectCommand', async () => {
      mockSend.mockResolvedValue({})
      const body = Buffer.from('hello')

      await storage.upload('test/key.txt', body, { contentType: 'text/plain' })

      expect(mockSend).toHaveBeenCalledTimes(1)
      const cmd = mockSend.mock.calls[0][0]
      expect(cmd._type).toBe('PutObject')
      expect(cmd.input.Bucket).toBe('test-bucket')
      expect(cmd.input.Key).toBe('test/key.txt')
      expect(cmd.input.Body).toBe(body)
      expect(cmd.input.ContentType).toBe('text/plain')
      expect(cmd.input.ContentLength).toBe(5)
    })

    it('should upload Readable stream with multipart Upload', async () => {
      mockUploadDone.mockResolvedValue({})
      const stream = Readable.from(['stream data'])

      await storage.upload('test/stream.txt', stream)

      expect(mockUploadDone).toHaveBeenCalledTimes(1)
      expect(mockSend).not.toHaveBeenCalled()
    })

    it('should include metadata when originalFilename is provided', async () => {
      mockSend.mockResolvedValue({})
      const body = Buffer.from('data')

      await storage.upload('key', body, { originalFilename: 'data file (1).csv' })

      const cmd = mockSend.mock.calls[0][0]
      expect(cmd.input.Metadata).toEqual({ 'original-filename': 'data file (1).csv' })
    })

    it('writes a filename that is not ASCII as an RFC 2047 encoded-word', async () => {
      mockSend.mockResolvedValue({})

      await storage.upload('key', Buffer.from('data'), { originalFilename: '人口統計.csv' })

      const cmd = mockSend.mock.calls[0][0]
      expect(cmd.input.Metadata).toEqual({
        'original-filename': '=?UTF-8?B?5Lq65Y+j57Wx6KiILmNzdg==?=',
      })
    })

    it('should not include Metadata field when no meta is provided', async () => {
      mockSend.mockResolvedValue({})

      await storage.upload('key', Buffer.from('data'))

      const cmd = mockSend.mock.calls[0][0]
      expect(cmd.input.Metadata).toBeUndefined()
    })
  })

  describe('download', () => {
    it('should return response Body as Readable', async () => {
      const mockBody = Readable.from(['file content'])
      mockSend.mockResolvedValue({ Body: mockBody })

      const result = await storage.download('test/key.txt')

      expect(result).toBe(mockBody)
      const cmd = mockSend.mock.calls[0][0]
      expect(cmd._type).toBe('GetObject')
      expect(cmd.input.Bucket).toBe('test-bucket')
      expect(cmd.input.Key).toBe('test/key.txt')
    })
  })

  describe('delete', () => {
    it('should send DeleteObjectCommand', async () => {
      mockSend.mockResolvedValue({})

      await storage.delete('test/key.txt')

      expect(mockSend).toHaveBeenCalledTimes(1)
      const cmd = mockSend.mock.calls[0][0]
      expect(cmd._type).toBe('DeleteObject')
      expect(cmd.input.Bucket).toBe('test-bucket')
      expect(cmd.input.Key).toBe('test/key.txt')
    })
  })

  describe('copy', () => {
    it('should send CopyObjectCommand with URL-encoded source', async () => {
      mockSend.mockResolvedValue({})

      await storage.copy('resources/pkg 1/res 1', 'resources/pkg 1/res 1.v1')

      expect(mockSend).toHaveBeenCalledTimes(1)
      const cmd = mockSend.mock.calls[0][0]
      expect(cmd._type).toBe('CopyObject')
      expect(cmd.input.Bucket).toBe('test-bucket')
      expect(cmd.input.Key).toBe('resources/pkg 1/res 1.v1')
      // CopySource must be URL-encoded so keys with spaces resolve.
      expect(cmd.input.CopySource).toBe('test-bucket/resources/pkg%201/res%201')
    })
  })

  describe('downloadRange', () => {
    it('should send GetObjectCommand with Range header', async () => {
      const mockBody = Readable.from(['partial'])
      mockSend.mockResolvedValue({
        Body: mockBody,
        ContentRange: 'bytes 0-99/1000',
        ContentLength: 100,
      })

      const result = await storage.downloadRange('key', 0, 99)

      const cmd = mockSend.mock.calls[0][0]
      expect(cmd.input.Range).toBe('bytes=0-99')
      expect(result.stream).toBe(mockBody)
      expect(result.totalSize).toBe(1000)
      expect(result.start).toBe(0)
      expect(result.end).toBe(99)
      expect(result.partial).toBe(true)
    })

    it('should report the clamped end the backend served for an over-long range', async () => {
      // S3 clamps the range itself and says so in Content-Range.
      mockSend.mockResolvedValue({
        Body: Readable.from(['']),
        ContentRange: 'bytes 0-199/200',
      })

      const result = await storage.downloadRange('key', 0, 499)

      expect(result.end).toBe(199)
      expect(result.totalSize).toBe(200)
    })

    it('should send an open-ended Range when end is omitted', async () => {
      mockSend.mockResolvedValue({
        Body: Readable.from(['']),
        ContentRange: 'bytes 100-999/1000',
      })

      const result = await storage.downloadRange('key', 100)

      const cmd = mockSend.mock.calls[0][0]
      expect(cmd.input.Range).toBe('bytes=100-')
      expect(result.start).toBe(100)
      expect(result.end).toBe(999)
      expect(result.totalSize).toBe(1000)
    })

    it('should describe the full body when ContentRange is absent (Range ignored)', async () => {
      mockSend.mockResolvedValue({
        Body: Readable.from(['']),
        ContentLength: 500,
      })

      const result = await storage.downloadRange('key', 0, 99)

      // A missing Content-Range means the backend sent the whole object; the
      // reported offsets must match the stream, not echo the request.
      expect(result.totalSize).toBe(500)
      expect(result.start).toBe(0)
      expect(result.end).toBe(499)
      expect(result.partial).toBe(false)
    })
  })

  describe('getSignedUrl', () => {
    it('should generate presigned URL with default expiry', async () => {
      mockGetSignedUrl.mockResolvedValue('https://signed-url')

      const url = await storage.getSignedUrl('test/key.txt')

      expect(url).toBe('https://signed-url')
      expect(mockGetSignedUrl).toHaveBeenCalledTimes(1)

      const [, cmd, opts] = mockGetSignedUrl.mock.calls[0]
      expect(cmd._type).toBe('GetObject')
      expect(cmd.input.Key).toBe('test/key.txt')
      expect(opts.expiresIn).toBe(3600)
    })

    it('should set inline Content-Disposition', async () => {
      mockGetSignedUrl.mockResolvedValue('https://signed-url')

      await storage.getSignedUrl('key', { inline: true })

      const [, cmd] = mockGetSignedUrl.mock.calls[0]
      expect(cmd.input.ResponseContentDisposition).toBe('inline')
    })

    it('should set attachment Content-Disposition with filename', async () => {
      mockGetSignedUrl.mockResolvedValue('https://signed-url')

      await storage.getSignedUrl('key', { filename: 'データ.csv' })

      const [, cmd] = mockGetSignedUrl.mock.calls[0]
      expect(cmd.input.ResponseContentDisposition).toContain('attachment')
      expect(cmd.input.ResponseContentDisposition).toContain(encodeURIComponent('データ.csv'))
    })

    it('should set ResponseContentType when contentType is provided', async () => {
      mockGetSignedUrl.mockResolvedValue('https://signed-url')

      await storage.getSignedUrl('key', { contentType: 'text/csv' })

      const [, cmd] = mockGetSignedUrl.mock.calls[0]
      expect(cmd.input.ResponseContentType).toBe('text/csv')
    })

    it('should use custom expiresIn', async () => {
      mockGetSignedUrl.mockResolvedValue('https://signed-url')

      await storage.getSignedUrl('key', { expiresIn: 600 })

      const [, , opts] = mockGetSignedUrl.mock.calls[0]
      expect(opts.expiresIn).toBe(600)
    })
  })

  describe('getSignedUploadUrl', () => {
    it('should generate presigned PUT URL', async () => {
      mockGetSignedUrl.mockResolvedValue('https://upload-url')

      const url = await storage.getSignedUploadUrl('uploads/file.csv', 'text/csv')

      expect(url).toBe('https://upload-url')
      const [, cmd, opts] = mockGetSignedUrl.mock.calls[0]
      expect(cmd._type).toBe('PutObject')
      expect(cmd.input.Key).toBe('uploads/file.csv')
      expect(cmd.input.ContentType).toBe('text/csv')
      expect(opts.expiresIn).toBe(3600)
    })

    it('should include metadata when originalFilename is provided', async () => {
      mockGetSignedUrl.mockResolvedValue('https://upload-url')

      await storage.getSignedUploadUrl('key', 'text/csv', 3600, {
        originalFilename: 'report.csv',
      })

      const [, cmd] = mockGetSignedUrl.mock.calls[0]
      expect(cmd.input.Metadata).toEqual({ 'original-filename': 'report.csv' })
    })

    it('should use custom expiresIn', async () => {
      mockGetSignedUrl.mockResolvedValue('https://upload-url')

      await storage.getSignedUploadUrl('key', 'text/csv', 900)

      const [, , opts] = mockGetSignedUrl.mock.calls[0]
      expect(opts.expiresIn).toBe(900)
    })
  })

  describe('list', () => {
    it('should return one page and the token for the next', async () => {
      const at = new Date('2026-01-02T03:04:05Z')
      mockSend.mockResolvedValueOnce({
        Contents: [
          { Key: 'previews/a.parquet', LastModified: at },
          { Key: 'previews/b.parquet', LastModified: at },
        ],
        IsTruncated: true,
        NextContinuationToken: 'tok-2',
      })

      const page = await storage.list('previews/')

      expect(page).toEqual({
        objects: [
          { key: 'previews/a.parquet', lastModified: at },
          { key: 'previews/b.parquet', lastModified: at },
        ],
        nextToken: 'tok-2',
      })
      expect(mockSend.mock.calls[0][0].input).toMatchObject({
        Bucket: 'test-bucket',
        Prefix: 'previews/',
        ContinuationToken: undefined,
      })
    })

    it('should report no token on the last page', async () => {
      mockSend.mockResolvedValueOnce({ Contents: [], IsTruncated: false })

      expect(await storage.list('previews/', 'tok-2')).toEqual({
        objects: [],
        nextToken: undefined,
      })
      expect(mockSend.mock.calls[0][0].input).toMatchObject({ ContinuationToken: 'tok-2' })
    })

    it('should drop an entry it cannot date', async () => {
      // The caller decides what to delete from this. An object with no
      // timestamp cannot be told from a write still in flight, so it is left
      // out rather than guessed at.
      mockSend.mockResolvedValueOnce({
        Contents: [{ Key: 'previews/undated.parquet' }, { LastModified: new Date() }],
        IsTruncated: false,
      })

      expect(await storage.list('previews/')).toEqual({ objects: [], nextToken: undefined })
    })
  })

  describe('deleteByPrefix', () => {
    it('should list and batch-delete objects matching prefix', async () => {
      mockSend
        .mockResolvedValueOnce({
          Contents: [{ Key: 'prefix/a.txt' }, { Key: 'prefix/b.txt' }],
          IsTruncated: false,
        })
        .mockResolvedValueOnce({ Errors: undefined })

      const deleted = await storage.deleteByPrefix('prefix/')

      expect(deleted).toBe(2)
      expect(mockSend).toHaveBeenCalledTimes(2)

      const listCmd = mockSend.mock.calls[0][0]
      expect(listCmd._type).toBe('ListObjectsV2')
      expect(listCmd.input.Bucket).toBe('test-bucket')
      expect(listCmd.input.Prefix).toBe('prefix/')

      const deleteCmd = mockSend.mock.calls[1][0]
      expect(deleteCmd._type).toBe('DeleteObjects')
      expect(deleteCmd.input.Bucket).toBe('test-bucket')
      expect(deleteCmd.input.Delete.Objects).toEqual([
        { Key: 'prefix/a.txt' },
        { Key: 'prefix/b.txt' },
      ])
    })

    it('should return 0 when no objects match prefix', async () => {
      mockSend.mockResolvedValueOnce({
        Contents: undefined,
        IsTruncated: false,
      })

      const deleted = await storage.deleteByPrefix('empty/')

      expect(deleted).toBe(0)
      expect(mockSend).toHaveBeenCalledTimes(1)
    })

    it('should handle pagination with continuation tokens', async () => {
      mockSend
        // First page
        .mockResolvedValueOnce({
          Contents: [{ Key: 'prefix/a.txt' }],
          IsTruncated: true,
          NextContinuationToken: 'token-1',
        })
        .mockResolvedValueOnce({ Errors: undefined }) // delete first batch
        // Second page
        .mockResolvedValueOnce({
          Contents: [{ Key: 'prefix/b.txt' }],
          IsTruncated: false,
        })
        .mockResolvedValueOnce({ Errors: undefined }) // delete second batch

      const deleted = await storage.deleteByPrefix('prefix/')

      expect(deleted).toBe(2)
      expect(mockSend).toHaveBeenCalledTimes(4)

      // Second list call should include ContinuationToken
      const secondListCmd = mockSend.mock.calls[2][0]
      expect(secondListCmd._type).toBe('ListObjectsV2')
      expect(secondListCmd.input.ContinuationToken).toBe('token-1')
    })

    it('should throw when DeleteObjects returns errors', async () => {
      mockSend
        .mockResolvedValueOnce({
          Contents: [{ Key: 'prefix/a.txt' }],
          IsTruncated: false,
        })
        .mockResolvedValueOnce({
          Errors: [{ Key: 'prefix/a.txt', Code: 'AccessDenied' }],
        })

      await expect(storage.deleteByPrefix('prefix/')).rejects.toThrow('Failed to delete 1 objects')
    })

    describe('with deletes in flight', () => {
      /** Pages of one key each; deletes hang until released */
      function stubPages(pageCount: number) {
        const releases: Array<(value: unknown) => void> = []
        let listed = 0
        let inFlight = 0
        let maxInFlight = 0
        mockSend.mockImplementation((cmd: { _type: string }) => {
          if (cmd._type === 'ListObjectsV2') {
            listed++
            return Promise.resolve({
              Contents: [{ Key: `prefix/${listed}.txt` }],
              IsTruncated: listed < pageCount,
              NextContinuationToken: `token-${listed}`,
            })
          }
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          return new Promise((resolve) => {
            releases.push((value) => {
              inFlight--
              resolve(value)
            })
          })
        })
        return {
          releases,
          listed: () => listed,
          maxInFlight: () => maxInFlight,
        }
      }

      const settle = () => new Promise((r) => setTimeout(r, 0))

      it('lists the next page while a delete is still running, up to three at once', async () => {
        const stub = stubPages(5)
        const run = storage.deleteByPrefix('prefix/')

        // The fourth page is listed, but its delete waits for a free slot
        await settle()
        expect(stub.listed()).toBe(4)
        expect(stub.releases).toHaveLength(3)

        stub.releases[0]({})
        await settle()
        expect(stub.releases).toHaveLength(4)

        for (const release of stub.releases.slice(1)) release({})
        await settle()
        for (const release of stub.releases.slice(4)) release({})

        await expect(run).resolves.toBe(5)
        expect(stub.maxInFlight()).toBe(3)
      })

      it('stops listing on a failed batch, and throws only after the others finish', async () => {
        const stub = stubPages(10)
        let settled = false
        const run = storage.deleteByPrefix('prefix/').finally(() => {
          settled = true
        })
        run.catch(() => {})

        await settle()
        stub.releases[0]({ Errors: [{ Key: 'prefix/1.txt', Code: 'AccessDenied' }] })
        await settle()
        expect(settled).toBe(false)
        expect(stub.releases).toHaveLength(3)

        stub.releases[1]({})
        stub.releases[2]({})
        await expect(run).rejects.toThrow('Failed to delete 1 objects')
        expect(stub.listed()).toBeLessThan(10)
      })

      it('waits for running deletes when a list call fails', async () => {
        const releases: Array<(value: unknown) => void> = []
        mockSend
          .mockResolvedValueOnce({
            Contents: [{ Key: 'prefix/a.txt' }],
            IsTruncated: true,
            NextContinuationToken: 'token-1',
          })
          .mockImplementationOnce(() => new Promise((resolve) => releases.push(resolve)))
          .mockRejectedValueOnce(new Error('list failed'))
        let settled = false
        const run = storage.deleteByPrefix('prefix/').finally(() => {
          settled = true
        })
        run.catch(() => {})

        await settle()
        expect(settled).toBe(false)

        releases[0]({})
        await expect(run).rejects.toThrow('list failed')
      })
    })
  })

  describe('downloadRange', () => {
    it('should send GetObjectCommand with Range header', async () => {
      const { Readable } = await import('stream')
      const mockStream = new Readable({
        read() {
          this.push(null)
        },
      })
      mockSend.mockResolvedValue({
        Body: mockStream,
        ContentRange: 'bytes 0-99/500',
        ContentLength: 100,
      })

      const result = await storage.downloadRange('files/doc.pdf', 0, 99)

      const cmd = mockSend.mock.calls[0][0]
      expect(cmd.input.Bucket).toBe('test-bucket')
      expect(cmd.input.Key).toBe('files/doc.pdf')
      expect(cmd.input.Range).toBe('bytes=0-99')
      expect(result.totalSize).toBe(500)
      expect(result.start).toBe(0)
      expect(result.end).toBe(99)
    })

    it('should fall back to ContentLength when ContentRange is absent', async () => {
      const { Readable } = await import('stream')
      const mockStream = new Readable({
        read() {
          this.push(null)
        },
      })
      mockSend.mockResolvedValue({
        Body: mockStream,
        ContentLength: 200,
      })

      const result = await storage.downloadRange('files/small.txt', 0, 199)

      expect(result.totalSize).toBe(200)
    })
  })
})
