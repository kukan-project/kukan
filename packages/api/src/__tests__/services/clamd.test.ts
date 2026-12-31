import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:net'
import { loadedDefinitions, reloadDefinitions } from '../../services/clamd'

let server: Server | undefined
afterEach(async () => {
  await new Promise((resolve) => (server?.listening ? server.close(resolve) : resolve(null)))
  server = undefined
})

/** A clamd that gives one answer, and what it was asked */
async function clamd(answer: string) {
  const asked: string[] = []
  server = createServer((socket) => {
    socket.on('error', () => {})
    socket.once('data', (command) => {
      asked.push(command.toString())
      socket.end(answer)
    })
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return { host: '127.0.0.1', port: (server.address() as { port: number }).port, asked }
}

/** A port nothing listens on */
async function nobody() {
  const { host, port } = await clamd('')
  await new Promise((resolve) => server!.close(resolve))
  return { host, port }
}

describe('loadedDefinitions', () => {
  it('reads their number and date, which clamd gives in UTC', async () => {
    const at = await clamd('ClamAV 1.5.5/28226/Wed Dec 30 06:25:04 2026\0')
    expect(await loadedDefinitions(at)).toEqual({
      reachable: true,
      version: '28226',
      date: '2026-12-30T06:25:04.000Z',
    })
    expect(at.asked).toEqual(['zVERSION\0'])
  })

  it('reads a day of one digit, which clamd pads with a space', async () => {
    const at = await clamd('ClamAV 1.5.5/28228/Fri Jan  1 06:25:04 2027\0')
    expect((await loadedDefinitions(at)).date).toBe('2027-01-01T06:25:04.000Z')
  })

  it('has none where clamd has loaded none', async () => {
    expect(await loadedDefinitions(await clamd('ClamAV 1.5.5\0'))).toEqual({
      reachable: true,
      version: null,
      date: null,
    })
  })

  it('says so where clamd is down', async () => {
    expect(await loadedDefinitions(await nobody())).toEqual({
      reachable: false,
      version: null,
      date: null,
    })
  })
})

describe('reloadDefinitions', () => {
  it('has clamd reload', async () => {
    const at = await clamd('RELOADING\0')
    await reloadDefinitions(at)
    expect(at.asked).toEqual(['zRELOAD\0'])
  })

  it('fails where clamd is down, or answers something else', async () => {
    await expect(reloadDefinitions(await nobody())).rejects.toMatchObject({ status: 503 })
    await expect(reloadDefinitions(await clamd('COMMAND UNAVAILABLE\0'))).rejects.toMatchObject({
      status: 503,
    })
  })
})
