/**
 * KUKAN SMTP Mail Adapter
 * An on-premises relay, or any mail service that accepts SMTP
 */

import type { Env } from '@kukan/shared'
import { createTransport } from 'nodemailer'
import type { MailAdapter, MailMessage, MailSender } from './adapter'
import { toMailOptions } from './message'

export interface SmtpConfig {
  host: string
  port: number
  /** `starttls` refuses a server that does not offer it; `none` never encrypts */
  tls: Env['SMTP_TLS']
  auth?: { user: string; pass: string }
}

/**
 * Well under nodemailer's own (2 and 10 minutes): a sender holds a worker's
 * slot. The first covers all up to the greeting, which a relay may hold back
 * while it looks up who is calling.
 */
const CONNECT_TIMEOUT_MS = 30_000
const IDLE_TIMEOUT_MS = 60_000

export class SmtpMailAdapter implements MailAdapter {
  readonly enabled = true
  private readonly transport

  constructor(
    { host, port, tls, auth }: SmtpConfig,
    private readonly sender: MailSender
  ) {
    // Refused by `loadEnv` too; here for whoever builds the adapter without it
    if (auth && tls === 'none') throw new Error('SMTP credentials need an encrypted connection')
    this.transport = createTransport({
      host,
      port,
      secure: tls === 'tls',
      requireTLS: tls === 'starttls',
      ignoreTLS: tls === 'none',
      auth,
      connectionTimeout: CONNECT_TIMEOUT_MS,
      greetingTimeout: CONNECT_TIMEOUT_MS,
      socketTimeout: IDLE_TIMEOUT_MS,
    })
  }

  async send(message: MailMessage): Promise<{ messageId?: string }> {
    const info = await this.transport.sendMail(toMailOptions(message, this.sender))
    // Microsoft 365 and SES replace the id the message was given
    return { messageId: info.serverMessageId ?? info.messageId }
  }
}
