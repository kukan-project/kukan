> **Note**: This is a machine-translated version of the original Japanese ADR for reference purposes. The authoritative version is [`jp/083-mail-delivery.md`](../jp/083-mail-delivery.md).

# ADR-083: Mail Delivery as an Adapter, and Publication Notices Sent from Jobs

## Status

**Proposed** — 2026-12-26. Only the adapter and the SES setup are implemented; no feature sends mail yet. Supplements ADR-005 (adds Mail to the adapters).
The publication notices (decisions 6–11) are replaced by [ADR-089](089-dataset-event-webhook.md), which tells the outside by webhook.

## Context

KUKAN has no way to send mail. It is needed for:

- Telling an organization's staff that a dataset has been published (the first use)
- Letting a user who forgot their password reset it themselves
- Operational notices, such as AI spending nearing its budget

How mail is sent differs by environment. AWS has Amazon SES, and on-premises sites have an existing SMTP
relay. Some closed networks cannot send anywhere.

## Decision

### The delivery layer

1. **Add `packages/adapters/mail` (`@kukan/mail-adapter`).** The implementation varies by environment, which
   is what ADR-005 asks of an adapter. The environment variable `MAIL_TRANSPORT` picks it

   | Value            | How it sends                                    | Typical environment                    |
   | ---------------- | ----------------------------------------------- | -------------------------------------- |
   | `none` (default) | Does not send                                   | Sites without mail, closed networks    |
   | `smtp`           | SMTP (nodemailer)                               | On-premises, third-party mail services |
   | `ses`            | The SES API (`@aws-sdk/client-sesv2`, IAM role) | AWS                                    |

2. **The interface sends one message and nothing more.** Queueing, wording and choosing recipients stay with
   the caller

   ```typescript
   interface MailAdapter {
     /** When false (none), callers hide their mail features and queue no jobs */
     readonly enabled: boolean
     send(message: MailMessage): Promise<{ messageId?: string }>
   }

   interface MailMessage {
     to: string
     subject: string
     text: string
     html?: string
   }
   ```

   It throws when it cannot send. Success means the receiving server accepted the message, not that it arrived

3. **The connection and the sender come from environment variables.** A site has one sender (`MAIL_FROM`) and
   one reply address (`MAIL_REPLY_TO`), not one per organization. `MAIL_FROM` is not derived from the site's
   URL, so that the sender can stay the same when the site's domain changes. With anything but `none`, a
   missing `MAIL_FROM` is refused at startup. When SMTP credentials are set, nothing is sent over a connection
   without TLS

4. **The SES sending domain belongs to the shared stack, not to a site.** SES holds one identity for a domain
   per account and Region, so sites sharing a domain would collide if each created it. A setting to use an
   identity that already exists is provided too (for several environments in one account, and for DNS not
   managed in Route 53). Only the role of the task that sends is allowed to, and only as that site's
   `MAIL_FROM`

5. **In development, Compose gains Mailpit, reached through `smtp`.** Mail takes the path it takes in
   production and does not leave the machine

### Publication notices

> Replaced by ADR-089. The same goes for the first use in
> the context, and the consequences about notices.

6. **A notice is sent when a dataset becomes visible to anonymous users**

   | Operation                                                      | Sent |
   | -------------------------------------------------------------- | ---- |
   | Publishing a draft, creating a dataset as public               | Yes  |
   | Changing a private dataset to public                           | Yes  |
   | Creating a private dataset, publishing a draft that is private | No   |
   | Editing a public dataset, adding or replacing its files        | No   |
   | Restoring from the trash                                       | No   |
   | Anything done with an API token                                | No   |

   API tokens are used for migrations and automated imports, which may publish a great many at once

7. **Notices go to addresses registered for the organization, never automatically to a user's.** A user's
   address is for signing in, and may be a personal one. An organization registers up to 10, which only its
   admins and sysadmins read and write, through a route of their own. They live in a separate table, not in a
   column or the `extras` of `organization`: the organization API is readable anonymously, and they must not
   appear there. Changes go to the audit log, without the addresses

8. **One job per recipient is queued in the transaction that publishes, and the worker sends**
   (`JobQueue.transaction()`, ADR-058). A publication cannot commit and lose its notice, and it succeeds even
   if sending fails. One job each, so that one failure does not send again to those already reached. Their
   priority is `high`

9. **Just before sending, the worker checks that the dataset is still public and the address still
   registered.** If either is not so, it ends without sending. The message holds only the dataset's name, the
   organization's name, the time of publication and the page's URL

10. **Failures are left to the job queue, with no table of sent mail.** A job that failed three times stays in
    the admin screen's job list for 30 days and can be retried there. A success leaves its message ID in the log

11. **Whether to send notices, and in which language (Japanese or English), is chosen in the admin screen.**
    Off by default. The language is set here because a site has no default language, and the worker has no
    viewer to take one from. A site with `MAIL_TRANSPORT=none` is told that notices are unavailable

### Not built now

12. **Bulk sending.** When it is needed, `sendBatch(messages[])` is added; existing calls do not change
    - It returns a result per message. `ses` uses `SendBulkEmail`, which reports per recipient; `smtp` sends one
      at a time over a reused connection
    - A job holds up to 50 recipients, and only those that failed are queued again, in a new job
    - Sending is paced to stay within the sending rate limit
13. **Password reset.** It uses the same delivery layer, but sends directly from the web rather than through a
    job, so that the reset token is not left in the `job` table. A site with `MAIL_TRANSPORT=none` does not
    show the way in

## Alternatives not taken

- **SMTP on AWS as well**: one implementation would do, but SES over SMTP needs long-lived credentials.
  Sending with the IAM role, as for S3 and Bedrock, is preferred
- **An implementation per service, such as SendGrid**: most accept SMTP, so `smtp` is enough. One can be added
  when an environment that can reach outside only over HTTPS needs it
- **Keep it inside `packages/api`**: the worker sends too, so it is a package from the start
- **Send within the publish request**: a slow or failing mail server would reach the act of publishing. Sent
  after the commit instead, a crash in between would lose the notice
- **An external queue such as SQS**: it cannot join the transaction that publishes, and would need another
  implementation outside AWS
- **Let the admin screen change the connection**: the delivery route is for the operator who runs the servers
  to decide, and the credentials would end up in the database
- **Confirm each address by mail before using it**: only an organization's admins can register one, and their
  number is capped. For a department's shared address, it is also unclear who would confirm

## Consequences

- The default is `none`, so upgrading alone changes nothing
- **The same notice may rarely arrive twice**: when the worker dies after sending and before deleting the job.
  SES's `SendEmail` has no way to ask for deduplication. The harm is small, so this is accepted
- A notice waits while heavy work fills the worker's slots
- An organization that publishes with API tokens gets no notices
- Mail that did not arrive (an unknown recipient, for instance) is not shown in KUKAN. With SES, the account's
  suppression list and metrics tell
- Until production access is granted, SES sends only to verified recipients. It is requested per Region, and
  AWS gives an initial response within 96 hours. It has to be done before a site starts using mail
- A site whose web runs on Lambda (ADR-068) reaches outside the VPC over IPv6 only. When the web sends directly
  (decision 13), `ses` uses the endpoint that supports IPv6 (`email.<region>.api.aws`, whose AAAA record was
  confirmed in Tokyo), and `smtp` needs a server reachable over IPv6

## References

- [SES: requesting production access](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html)
- [SES: creating and verifying identities](https://docs.aws.amazon.com/ses/latest/dg/creating-identities.html)
- [SES API v2: SendBulkEmail](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendBulkEmail.html)
- [SES: quotas](https://docs.aws.amazon.com/ses/latest/dg/quotas.html)
