/**
 * KUKAN No-Mail Adapter
 * For sites that send no mail (MAIL_TRANSPORT=none)
 */

import type { MailAdapter, MailMessage } from './adapter'

export class NoMailAdapter implements MailAdapter {
  readonly enabled = false

  async send(_message: MailMessage): Promise<never> {
    // Fail loud: callers must gate on `enabled` before calling
    throw new Error('Mail is not available (MAIL_TRANSPORT=none)')
  }
}
