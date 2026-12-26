/**
 * KUKAN SES Mail Adapter
 * The Amazon SES API, as the task's IAM role
 */

import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2'
import { createTransport } from 'nodemailer'
import type { MailAdapter, MailMessage, MailSender } from './adapter'
import { toMailOptions } from './message'

export interface SesConfig {
  region: string
}

export class SesMailAdapter implements MailAdapter {
  readonly enabled = true
  private readonly transport

  constructor(
    { region }: SesConfig,
    private readonly sender: MailSender
  ) {
    // The dual-stack endpoint: a Lambda web reaches out over IPv6 only (ADR-068)
    const sesClient = new SESv2Client({
      region,
      useDualstackEndpoint: true,
      // The SDK sets no limit of its own, and a sender holds a worker's slot
      requestHandler: { connectionTimeout: 5_000, socketTimeout: 30_000 },
    })
    // nodemailer writes the message, as for SMTP: SES leaves encoding a
    // non-ASCII sender name to the caller
    this.transport = createTransport({ SES: { sesClient, SendEmailCommand } })
  }

  async send(message: MailMessage): Promise<{ messageId?: string }> {
    const { response } = await this.transport.sendMail(toMailOptions(message, this.sender))
    // SES's own id, as its events and metrics name the message
    return { messageId: response }
  }
}
