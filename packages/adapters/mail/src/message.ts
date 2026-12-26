import type { SendMailOptions } from 'nodemailer'
import type { MailMessage, MailSender } from './adapter'

/** A message as nodemailer takes it. */
export function toMailOptions(message: MailMessage, sender: MailSender): SendMailOptions {
  return {
    from: sender.from,
    replyTo: sender.replyTo,
    // As an object, so that a comma in it cannot add a recipient
    to: { name: '', address: message.to },
    subject: message.subject,
    text: message.text,
    html: message.html,
    // The content is text and never names a file or a URL to read
    disableFileAccess: true,
    disableUrlAccess: true,
  }
}
