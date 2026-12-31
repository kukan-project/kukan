/** Talking to ClamAV's daemon, clamd: the connection, its answers, and the definitions it has loaded */

import { connect, type Socket } from 'node:net'
import { ServiceUnavailableError, type MalwareDefinitions } from '@kukan/shared'

export interface ClamdServer {
  host: string
  port: number
}

/** For a command clamd answers at once: a page is waiting */
const COMMAND_TIMEOUT_MS = 5_000

export function openClamd(
  server: ClamdServer,
  timeouts: { connectMs: number; silentMs: number }
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    // Half open: clamd answers after we have finished writing
    const socket = connect({ ...server, allowHalfOpen: true })
    // Kept for the socket's life: one that fails while nobody else is listening
    // would take the process down
    socket.on('error', reject)
    socket.on('timeout', () => socket.destroy(new Error('clamd did not answer in time')))
    socket.setTimeout(timeouts.connectMs)
    socket.once('connect', () => {
      socket.setTimeout(timeouts.silentMs)
      resolve(socket)
    })
  })
}

/** The answer to a `z` command: up to its terminator */
export function readReply(socket: Socket): Promise<string> {
  let reply = ''
  return new Promise<string>((resolve, reject) => {
    socket.on('data', (chunk: Buffer) => {
      reply += chunk.toString('utf8')
      if (reply.endsWith('\0')) resolve(reply.slice(0, -1).trim())
    })
    socket.once('error', reject)
    const hungUp = () => reject(new Error('clamd closed the connection without an answer'))
    // Half open, the socket does not close by itself when clamd ends its side
    socket.once('end', hungUp)
    socket.once('close', hungUp)
  })
}

async function ask(server: ClamdServer, command: 'VERSION' | 'RELOAD'): Promise<string> {
  const socket = await openClamd(server, {
    connectMs: COMMAND_TIMEOUT_MS,
    silentMs: COMMAND_TIMEOUT_MS,
  })
  try {
    const reply = readReply(socket)
    socket.write(`z${command}\0`)
    return await reply
  } finally {
    socket.destroy()
  }
}

/** `ClamAV 1.5.5/28226/Wed Dec 30 06:25:04 2026`: the ones in memory, not those on disk */
export async function loadedDefinitions(server: ClamdServer): Promise<MalwareDefinitions> {
  let reply: string
  try {
    reply = await ask(server, 'VERSION')
  } catch {
    return { reachable: false, version: null, date: null }
  }
  const [, version, date] = reply.split('/')
  // In clamd's own time zone, which is UTC in its container
  const time = Date.parse(`${date} UTC`)
  return {
    reachable: true,
    version: version || null,
    date: Number.isNaN(time) ? null : new Date(time).toISOString(),
  }
}

/** Has clamd read the definitions on its disk again. It answers before it has, and scans on meanwhile. */
export async function reloadDefinitions(server: ClamdServer): Promise<void> {
  const reply = await ask(server, 'RELOAD').catch(() => null)
  if (reply !== 'RELOADING') {
    throw new ServiceUnavailableError('ClamAV could not be asked to reload its definitions')
  }
}
