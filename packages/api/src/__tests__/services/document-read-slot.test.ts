import { describe, it, expect } from 'vitest'
import { RequestAbandonedError, TooManyRequestsError } from '@kukan/shared'
import { withDocumentRead, withDocumentReadSlot } from '../../services/document-read-slot'
import { DOCUMENT_READ_CALLER_MAX, DOCUMENT_READ_MAX_CONCURRENT } from '../../config'

/** A read that runs until `finish`, and whether it has begun. */
function heldRead() {
  let finish = () => {}
  const done = new Promise<void>((resolve) => (finish = resolve))
  const read = {
    began: false,
    finish,
    run: async () => {
      read.began = true
      await done
    },
  }
  return read
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('document read slots', () => {
  it('has passage searches and single reads take turns from one budget', async () => {
    const searches = Array.from({ length: DOCUMENT_READ_MAX_CONCURRENT }, heldRead)
    const running = searches.map((s) => withDocumentReadSlot(s.run))
    const outline = heldRead()
    const waiting = withDocumentRead(outline.run, { caller: { ip: '203.0.113.5' } })
    await settle()
    expect(outline.began).toBe(false)

    searches[0]!.finish()
    await settle()
    expect(outline.began).toBe(true)

    for (const read of [...searches, outline]) read.finish()
    await Promise.all([...running, waiting])
  })

  it("refuses a caller past its share, the wait counted, and leaves another's alone", async () => {
    const caller = { ip: '203.0.113.5' }
    const reads = Array.from({ length: DOCUMENT_READ_CALLER_MAX }, heldRead)
    const running = reads.map((r) => withDocumentRead(r.run, { caller }))
    const other = heldRead()

    await expect(withDocumentRead(other.run, { caller })).rejects.toThrow(TooManyRequestsError)
    const admitted = withDocumentRead(other.run, { caller: { ip: '198.51.100.7' } })

    for (const read of [...reads, other]) read.finish()
    await Promise.all([...running, admitted])
    expect(other.began).toBe(true)
    await withDocumentRead(async () => {}, { caller })
  })

  it('lets a caller that hangs up leave the queue, and gives its share back', async () => {
    const caller = { ip: '203.0.113.5' }
    const reads = Array.from({ length: DOCUMENT_READ_MAX_CONCURRENT }, heldRead)
    const running = reads.map((r) => withDocumentReadSlot(r.run))
    const hangUp = new AbortController()
    const left = heldRead()
    const waiting = Array.from({ length: DOCUMENT_READ_CALLER_MAX }, () =>
      withDocumentRead(left.run, { caller, signal: hangUp.signal })
    )
    const refused = Promise.all(
      waiting.map((w) => expect(w).rejects.toThrow(RequestAbandonedError))
    )
    hangUp.abort()
    await refused

    for (const read of reads) read.finish()
    await Promise.all(running)
    await withDocumentRead(async () => {}, { caller })
    expect(left.began).toBe(false)
  })
})
