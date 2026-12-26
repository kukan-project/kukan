import { createServer, type Server, type Socket } from 'node:net'
import type { AddressInfo } from 'node:net'
import { SESv2Client } from '@aws-sdk/client-sesv2'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTransport } from 'nodemailer'
import { createMailAdapter, type MailEnv } from '../factory'

// The real one, with what it was asked for on record
vi.mock('nodemailer', async (original) => {
  const actual = await original<typeof import('nodemailer')>()
  return { ...actual, createTransport: vi.fn(actual.createTransport) }
})

const NONE: MailEnv = {
  MAIL_TRANSPORT: 'none',
  MAIL_FROM: { name: '公開データ, 担当', address: 'noreply@example.jp' },
  MAIL_REPLY_TO: { name: '', address: 'help@example.jp' },
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: 25,
  SMTP_TLS: 'none',
  SMTP_USER: undefined,
  SMTP_PASSWORD: undefined,
  SES_REGION: 'ap-northeast-1',
}
const MESSAGE = { to: 'staff@example.jp', subject: '公開されました', text: '本文です' }

/** The text of a header nodemailer had to encode, as it does these: in base64 */
const encodedWords = (header: string) =>
  Buffer.concat(
    [...header.matchAll(/=\?UTF-8\?B\?([^?]*)\?=/g)].map(([, body]) => Buffer.from(body!, 'base64'))
  ).toString()

/** The header as one line, folds undone */
const header = (raw: string, name: string) =>
  raw.replace(/\r?\n[ \t]+/g, ' ').match(new RegExp(`^${name}: (.*)$`, 'mi'))?.[1] ?? ''

/** Enough of an SMTP server to be sent to: no TLS, no authentication */
function smtpServer(refuseRecipient: boolean, queued = '250 queued') {
  const commands: string[] = []
  const sockets = new Set<Socket>()
  let data = ''
  const server: Server = createServer((socket) => {
    sockets.add(socket)
    let inData = false
    let buffer = ''
    socket.write('220 test\r\n')
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let end: number
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        if (inData) {
          if (line === '.') {
            inData = false
            socket.write(`${queued}\r\n`)
          } else data += `${line}\r\n`
          continue
        }
        commands.push(line)
        if (line === 'DATA') {
          inData = true
          socket.write('354 go on\r\n')
        } else if (line.startsWith('RCPT') && refuseRecipient) {
          socket.write('550 no such user\r\n')
        } else if (line === 'STARTTLS') socket.write('502 not implemented\r\n')
        else if (line === 'QUIT') socket.end('221 bye\r\n')
        else socket.write('250 ok\r\n')
      }
    })
  })
  return {
    server,
    commands,
    data: () => data,
    close: () => {
      sockets.forEach((socket) => socket.destroy())
      server.close()
    },
  }
}

describe('MAIL_TRANSPORT=none', () => {
  it('is not enabled, and refuses to send rather than drop the message', async () => {
    const mail = createMailAdapter(NONE)
    expect(mail.enabled).toBe(false)
    await expect(mail.send(MESSAGE)).rejects.toThrow('MAIL_TRANSPORT=none')
  })
})

describe('MAIL_TRANSPORT=smtp', () => {
  let smtp: ReturnType<typeof smtpServer>
  const start = async (refuseRecipient = false, queued?: string) => {
    smtp = smtpServer(refuseRecipient, queued)
    await new Promise<void>((resolve) => smtp.server.listen(0, '127.0.0.1', resolve))
    return {
      ...NONE,
      MAIL_TRANSPORT: 'smtp',
      SMTP_PORT: (smtp.server.address() as AddressInfo).port,
    } as const
  }
  afterEach(() => {
    smtp?.close()
  })

  it('sends the message from the site, with the names encoded', async () => {
    const mail = createMailAdapter(await start())
    const { messageId } = await mail.send(MESSAGE)

    expect(mail.enabled).toBe(true)
    expect(messageId).toBeTruthy()
    expect(smtp.commands).toContain('MAIL FROM:<noreply@example.jp>')
    expect(smtp.commands.filter((c) => c.startsWith('RCPT'))).toEqual([
      'RCPT TO:<staff@example.jp>',
    ])
    expect(encodedWords(header(smtp.data(), 'From'))).toBe('公開データ, 担当')
    expect(header(smtp.data(), 'From')).toContain('<noreply@example.jp>')
    expect(header(smtp.data(), 'Reply-To')).toBe('help@example.jp')
    expect(encodedWords(header(smtp.data(), 'Subject'))).toBe('公開されました')
  })

  it('sends the HTML beside the text', async () => {
    await createMailAdapter(await start()).send({ ...MESSAGE, html: '<p>hello</p>' })
    expect(smtp.data()).toContain('multipart/alternative')
    expect(smtp.data()).toContain('<p>hello</p>')
  })

  it('gives the id the server put in place of its own', async () => {
    const mail = createMailAdapter(
      await start(false, '250 2.0.0 OK <SERVERID@TYAP01.prod.outlook.com> [Hostname=x]')
    )
    expect((await mail.send(MESSAGE)).messageId).toContain('SERVERID@TYAP01.prod.outlook.com')
  })

  it.each([
    ['starttls', { secure: false, requireTLS: true, ignoreTLS: false }],
    ['tls', { secure: true, requireTLS: false, ignoreTLS: false }],
    ['none', { secure: false, requireTLS: false, ignoreTLS: true }],
  ] as const)('asks for the encryption SMTP_TLS=%s names', (SMTP_TLS, expected) => {
    createMailAdapter({ ...NONE, MAIL_TRANSPORT: 'smtp', SMTP_TLS })
    expect(vi.mocked(createTransport)).toHaveBeenLastCalledWith(
      expect.objectContaining({ ...expected, auth: undefined })
    )
  })

  it('signs in with the credentials given, and does not wait for minutes', () => {
    createMailAdapter({
      ...NONE,
      MAIL_TRANSPORT: 'smtp',
      SMTP_TLS: 'starttls',
      SMTP_USER: 'u',
      SMTP_PASSWORD: 'p',
    })
    expect(vi.mocked(createTransport)).toHaveBeenLastCalledWith(
      expect.objectContaining({
        auth: { user: 'u', pass: 'p' },
        connectionTimeout: 30_000,
        greetingTimeout: 30_000,
        socketTimeout: 60_000,
      })
    )
  })

  it('does not let a subject add a header', async () => {
    const mail = createMailAdapter(await start())
    await mail.send({ ...MESSAGE, subject: 'a\r\nBcc: other@example.jp' })
    expect(smtp.data()).not.toMatch(/^Bcc:/im)
    expect(smtp.commands.filter((c) => c.startsWith('RCPT'))).toHaveLength(1)
  })

  it('does not let an address name more than one recipient', async () => {
    const mail = createMailAdapter(await start())
    await mail.send({ ...MESSAGE, to: 'a@example.jp, b@example.jp' }).catch(() => {})
    expect(smtp.commands.filter((c) => c.startsWith('RCPT')).length).toBeLessThanOrEqual(1)
    expect(smtp.commands).not.toContain('RCPT TO:<b@example.jp>')
  })

  it('throws when the server refuses the recipient', async () => {
    const mail = createMailAdapter(await start(true))
    await expect(mail.send(MESSAGE)).rejects.toThrow('550')
  })

  it('sends nothing to a server without STARTTLS unless told to', async () => {
    const mail = createMailAdapter({ ...(await start()), SMTP_TLS: 'starttls' })
    await expect(mail.send(MESSAGE)).rejects.toThrow('STARTTLS')
    expect(smtp.commands.some((c) => c.startsWith('MAIL'))).toBe(false)
  })

  it('takes no credentials for a connection in the clear', () => {
    const env = { ...NONE, MAIL_TRANSPORT: 'smtp', SMTP_USER: 'u', SMTP_PASSWORD: 'p' } as const
    expect(() => createMailAdapter({ ...env, SMTP_TLS: 'none' })).toThrow('encrypted')
  })
})

describe('MAIL_TRANSPORT=ses', () => {
  const send = vi.spyOn(SESv2Client.prototype, 'send')
  beforeEach(() => {
    send.mockReset()
  })

  it('sends through the API and gives the id SES knows the message by', async () => {
    send.mockImplementation(async () => ({ MessageId: '0106-abc' }))
    const mail = createMailAdapter({ ...NONE, MAIL_TRANSPORT: 'ses' })

    expect(await mail.send(MESSAGE)).toEqual({ messageId: '0106-abc' })
    const input = send.mock.calls[0]![0].input as {
      FromEmailAddress: string
      Destination: { ToAddresses: string[] }
      Content: { Raw: { Data: Buffer } }
    }
    expect(input.Destination.ToAddresses).toEqual(['staff@example.jp'])
    expect(input.FromEmailAddress).toMatch(/^[\x20-\x7e]+$/)
    expect(input.FromEmailAddress).toContain('<noreply@example.jp>')
    expect(encodedWords(header(input.Content.Raw.Data.toString(), 'Subject'))).toBe(
      '公開されました'
    )
  })

  it('uses the endpoint that answers over IPv6 as well', async () => {
    send.mockImplementation(async () => ({ MessageId: '0106-abc' }))
    await createMailAdapter({ ...NONE, MAIL_TRANSPORT: 'ses' }).send(MESSAGE)
    const client = send.mock.contexts[0] as SESv2Client
    expect(await client.config.useDualstackEndpoint()).toBe(true)
    expect(await client.config.region()).toBe('ap-northeast-1')
    // Resolved on the first request, which the spy never makes
    const handler = client.config.requestHandler as unknown as { configProvider: Promise<object> }
    expect(await handler.configProvider).toMatchObject({
      connectionTimeout: 5_000,
      socketTimeout: 30_000,
    })
  })

  it('throws when SES refuses', async () => {
    send.mockImplementation(async () => {
      throw new Error('Email address is not verified')
    })
    const mail = createMailAdapter({ ...NONE, MAIL_TRANSPORT: 'ses' })
    await expect(mail.send(MESSAGE)).rejects.toThrow('not verified')
  })
})
