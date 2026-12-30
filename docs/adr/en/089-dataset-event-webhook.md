> **Note**: This is a machine-translated version of the original Japanese ADR for reference purposes. The authoritative version is [`jp/089-dataset-event-webhook.md`](../jp/089-dataset-event-webhook.md).

# ADR-089: Telling the Outside of Published and Withdrawn Datasets by Webhook

## Status

**Accepted** — 2026-12-30. Implemented. Replaces the publication notices of ADR-083 (decisions 6–11). Its mail delivery layer (decisions 1–5) and decisions 12 and 13 stay. The first use of that layer becomes the password reset.

## Context

Sites want people and systems outside them to be told when a dataset is published. ADR-083 had each
organization register addresses and KUKAN send them mail. Reviewed before being built, that has these problems:

- Who is told, when, and in what words differ by site. Held in the product, each request adds a setting
- The product takes on the contacts: a table kept out of the public API, permissions of its own, and an update
  at every change of staff
- Notices can only be mail. Reaching a chat or an internal system would mean building the same thing again

## Decision

### 1. The product sends what happened; the receiver decides whom to tell and how

KUKAN raises the event, sends it signed, and retries. The recipients, the conditions, the wording and the
delivery by mail or otherwise belong to a receiver outside the site. Mail to users themselves, such as a
password reset, remains the product's.

### 2. Start with two events, `dataset.published` and `dataset.unpublished`

Whether the dataset is public is compared before and after each operation, and one event is sent when it
changed. Public means that `state` is `active` and the dataset is not private. Becoming public is `published`,
and ceasing to be is `unpublished`. One function decides; no operation has conditions of its own. The table is
what the rule gives for today's operations.

| Operation                                | Event                 | `trigger` |
| ---------------------------------------- | --------------------- | --------- |
| Creating a dataset as public             | `dataset.published`   | `create`  |
| Publishing a draft that is not private   | `dataset.published`   | `publish` |
| Restoring from the trash, not as private | `dataset.published`   | `restore` |
| Changing a private dataset to public     | `dataset.published`   | `update`  |
| Changing a public dataset to private     | `dataset.unpublished` | `update`  |
| Deleting a public dataset (to the trash) | `dataset.unpublished` | `delete`  |

- `trigger` is the audit log's name for the operation (ADR-085)
- Publishing or restoring a dataset that is already public (a retry), editing a title or description, adding or
  replacing files, and purging from the trash do not change whether it is public, so send nothing
- The one exception is deleting the whole catalog (`DELETE /admin/data`), which sends nothing. It empties the
  site, and there is no point in telling of each dataset

### 3. The format and the signature follow Standard Webhooks

```json
{
  "type": "dataset.published",
  "timestamp": "2027-01-15T01:23:45.000Z",
  "data": {
    "trigger": "publish",
    "via": "session",
    "dataset": {
      "id": "3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90",
      "name": "population-2026",
      "title": "Population Statistics 2026",
      "url": "https://catalog.example.jp/dataset/3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90"
    },
    "organization": { "id": "…", "name": "statistics", "title": "Statistics Division" }
  }
}
```

- `timestamp` is when the operation happened. `via` is `session` for the screens and `token` for an API
  token (the values of `authMethod`). Nothing is said of who did it
- `url` is made from the ID, not the name. A name can change after publication and be taken by another dataset, and
  the link in a notice already delivered must not lead there
- A missing `title` is sent as `null`
- `webhook-id` is the job's ID. A retry carries the same one, so the receiver can tell a duplicate. There is a job per
  endpoint, so two endpoints told of the same thing get different IDs
- `webhook-timestamp` is the time of each attempt. `webhook-signature` is the HMAC-SHA256 of the ID, that time
  and the body (`v1`)

### 4. A job is queued in the operation's transaction, and the worker sends

- The job is `deliver-webhook`. Queued with `JobQueue.transaction()` (ADR-058), an operation cannot commit and
  lose its event, and it succeeds even if sending fails
- **One job is queued for each endpoint that is on and chose the event.** One endpoint's failures and retries do not
  affect the others. Nothing is queued when there is no such endpoint
- **The body is made when the job is queued, and kept in it.** `published` uses the values after the operation,
  and `unpublished` those before it. Whatever was changed along with the withdrawal was never visible to
  anonymous users, and does not leave the site. A retry sends the same body
- **Just before sending, the worker checks that the dataset's state still matches the event, and ends without
  sending if not**, so that `published` does not arrive after a withdrawal, nor `unpublished` after the dataset
  is public again
- **The endpoint's settings are those of just before sending.** If it was turned off or removed, or no longer
  chooses the event, the job ends without sending. If its URL or secret changed, the events still waiting go to
  the new URL with the new secret, so that a mistyped URL can be corrected and the jobs retried
- Its priority is the default, `normal`

### 5. Sending refuses internal addresses by the rules for fetching resources

- `safe-fetch.ts` is used, with an option added not to follow redirects. On AWS every private address is refused.
  On-premises, private addresses are allowed so that a receiver on the intranet can be reached, while KUKAN's own
  services, loopback and the like are refused. The URL is also checked with `checkUrlSafety()` when saved
- Where private addresses are refused (AWS), the receiver is always across the internet, so only `https` URLs are
  sent to. On-premises, `http` is allowed too, since a receiver on the intranet may have no certificate, and the
  settings screen warns that the contents and the URL are not encrypted
- A 2xx within 10 seconds is a success. A redirect is a failure
- The response body is neither read nor kept. The screens say only the status code or that there was no response,
  and the cause goes to the worker's log, as when fetching resources, so that this is no way for a sysadmin to
  look into the internal network

### 6. Retries are left to the job queue, with no table of deliveries

An event is sent up to three times in all, five minutes apart. A job that still failed stays in the admin
screen's job list for 30 days and can be retried there. The settings screen shows when one was last sent,
and the result.

### 7. A site can have several endpoints, which a sysadmin sets in the admin screen

- Each row of a new table, `webhook_endpoint`, is one endpoint, with its own optional name to tell it apart,
  URL, signing secret, events chosen, whether it is on, and last result, since those told can differ in the events they want and in who runs them. The general
  settings (`system_setting`) put changed values in the audit log, so a secret cannot live there
- KUKAN generates the secret and shows it once, when it is created or regenerated. It is stored in plain text,
  like the client secret of ADR-076. Regenerating it ends the old one at once
- It can be seen and changed only from a signed-in session, not with an API token. Changes go to the audit log,
  with the name, without the secret, and with the URL only as far as its host. Some receivers carry credentials in the path or
  the query, and the log is kept for years
- A test event (`webhook.test`) can be sent, also while the endpoint is off and whatever events it chose. The
  worker sends it once, and the settings screen shows the result
- By default there is no endpoint, and nothing is sent

### 8. Filtering starts with the kind of event alone

Filtering by organization, `via` or `trigger` is done by the receiver, from the values in the body.

## Alternatives Considered

- **The product sends mail, as in ADR-083**: works without a receiver, but has the problems in the context
- **Sending straight to SNS or EventBridge**: works only on AWS. A receiver can connect to them where needed
- **The receiver polls the API**: needs no change to the product, but does not tell how a dataset came to be
  published, or that one was withdrawn
- **One endpoint per site**: simpler to set, but telling different parties needs something at the receiver that sorts the
  events, and more of it with each kind of event added
- **Conditions such as the organization from the start**: how they would be used is not known. A receiver can sort by the
  values in the body
- **Retrying for days at growing intervals**: would reach a receiver that was down for long, but needs a second
  retry mechanism in the queue. The admin screen can retry
- **Asymmetric signatures**: the receiver would hold no secret, but keys and verification become more complex.
  Each endpoint has its own secret, so one that leaks does not affect the others

## Consequences

- There is no endpoint by default, so upgrading alone changes nothing
- A site that wants mail has to provide a receiver
- **The same event may, rarely, arrive twice**: when the worker dies after sending and before deleting the job.
  The receiver tells by `webhook-id`
- Order is not guaranteed. When a dataset is published and withdrawn in quick succession, the events in between
  may not be sent. The receiver takes the newer `timestamp`
- Automatic retries end once a receiver has been down for about ten minutes. Failed jobs are retried one by one
- Publishing in bulk while the receiver does not answer holds one of the worker's slots for up to 10 seconds per
  event. Turning the endpoint off meanwhile ends the remaining jobs without sending
- **When `published` arrives, the files may not be there yet, or not be processed.** One case is creating a
  dataset through the API and adding its resources afterwards. Previews and the search index are not waited for
- Publishing in bulk sends as many events, to each endpoint. The receiver leaves them out by `via`, or the endpoint is turned off
  meanwhile
- Events that happen while it is off are not sent later

## Candidates for Later

- Filtering in the product by organization, `via` or `trigger`: matching fixed fields only, and changing nothing
  for an endpoint without conditions
- `resource.updated`: a public resource has a new version
- `resource.link_broken`, `resource.processing_failed`: fetching an external link, or processing a file, failed.
  To be added once it is decided how many failures in a row are worth telling, so that a passing fault does not
  send one again and again

## References

- [The Standard Webhooks specification](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md)
