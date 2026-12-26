import type { Env } from '@kukan/shared'
import type { MailAdapter } from './adapter'
import { NoMailAdapter } from './none'
import { SesMailAdapter } from './ses'
import { SmtpMailAdapter } from './smtp'

export type MailEnv = Pick<
  Env,
  | 'MAIL_TRANSPORT'
  | 'MAIL_FROM'
  | 'MAIL_REPLY_TO'
  | 'SMTP_HOST'
  | 'SMTP_PORT'
  | 'SMTP_TLS'
  | 'SMTP_USER'
  | 'SMTP_PASSWORD'
  | 'SES_REGION'
>

/** The site's mail adapter. `loadEnv` has already refused an incomplete setting. */
export function createMailAdapter(env: MailEnv): MailAdapter {
  if (env.MAIL_TRANSPORT === 'none') return new NoMailAdapter()
  if (!env.MAIL_FROM) throw new Error('MAIL_FROM is required to send mail')
  const sender = { from: env.MAIL_FROM, replyTo: env.MAIL_REPLY_TO }
  if (env.MAIL_TRANSPORT === 'ses') return new SesMailAdapter({ region: env.SES_REGION }, sender)
  if (!env.SMTP_HOST) throw new Error('SMTP_HOST is required when MAIL_TRANSPORT=smtp')
  return new SmtpMailAdapter(
    {
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      tls: env.SMTP_TLS,
      auth:
        env.SMTP_USER && env.SMTP_PASSWORD
          ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD }
          : undefined,
    },
    sender
  )
}
