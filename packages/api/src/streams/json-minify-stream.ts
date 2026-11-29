import { Transform, type TransformCallback } from 'stream'

/** Strips insignificant whitespace from a JSON byte stream without buffering. */
export class JsonMinifyStream extends Transform {
  private inString = false
  private escape = false

  _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
    // All JSON structural characters (" \ space tab CR LF) are single-byte ASCII,
    // so byte-level processing is safe even with multi-byte UTF-8 sequences.
    // One push per chunk: a push per run between spaces turns `[ 1, 2 ]`
    // coordinates into tens of thousands of chunks downstream, and a
    // compressing response flushes each one, past any gain from the gzip
    const out = Buffer.allocUnsafe(chunk.length)
    let written = 0
    let runStart = 0

    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i]

      if (this.inString) {
        if (this.escape) {
          this.escape = false
        } else if (b === 0x5c /* \ */) {
          this.escape = true
        } else if (b === 0x22 /* " */) {
          this.inString = false
        }
      } else if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
        // Outside string — skip insignificant whitespace
        written += chunk.copy(out, written, runStart, i)
        runStart = i + 1
      } else if (b === 0x22 /* " */) {
        this.inString = true
      }
    }
    written += chunk.copy(out, written, runStart, chunk.length)

    if (written > 0) this.push(out.subarray(0, written))
    callback()
  }
}
