/**
 * KUKAN Mail Adapter
 * Sends one message, however the site sends mail (ADR-083). Queueing, wording
 * and choosing who to write to belong to the caller.
 */

export interface MailMessage {
  /** One bare address: never a list, nor a name with an address */
  to: string
  subject: string
  text: string
  html?: string
}

export interface MailAdapter {
  /** When false, callers hide their mail features and queue no jobs */
  readonly enabled: boolean
  /**
   * Resolves once the server has accepted the message, which is not yet its
   * arrival; throws when it was not accepted. The id is the one the server's
   * own records go by, where it gives one.
   */
  send(message: MailMessage): Promise<{ messageId?: string }>
}

export interface MailAddress {
  name: string
  address: string
}

/** Who a site's mail is from: one for the whole site */
export interface MailSender {
  from: MailAddress
  replyTo?: MailAddress
}
