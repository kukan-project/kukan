> **Note**: This is a machine-translated version of the original Japanese ADR for reference purposes. The authoritative version is [`jp/085-audit-log-of-catalog-changes.md`](../jp/085-audit-log-of-catalog-changes.md).

# ADR-085: Record Who Changed Datasets and the Rest of the Catalog in the Audit Log

## Status

**Accepted** — 2026-12-27. The recording, the API and the screen are all implemented.

## Context

KUKAN cannot answer "who published (deleted, rewrote) this dataset, and when". The audit log (`audit_log`) holds changes to permissions and settings, purges and the like, but not the daily work on the catalog. All that can be told is who created a dataset. The version table has a column for who made a version (`created_by`), but nothing writes it.

Security reviews before adoption tend to ask for this, and the security documents list it as a known limitation.

## Decision

### 1. One row for each operation that changes the catalog

| What                      | `action`                                                           |
| ------------------------- | ------------------------------------------------------------------ |
| Dataset                   | `create`, `update`, `publish`, `delete`, `restore`, `purge`        |
| Resource                  | `create`, `update`, `revert`, `delete`, `restore`, `purge`         |
| Organization              | `create`, `update`, `delete`, `restore`, `purge_request`, `purge`  |
| Category                  | `create`, `update`, `delete`, `restore`, `purge`                   |
| Announcement              | `create`, `update`, `delete`                                       |
| A user's own new password | `change-password` (one an administrator sets stays `set-password`) |

- Written in the transaction that makes the change, so a change never stands without its record. The exception is a user's own password change, written after Better Auth has made it. If that write fails, the change stands and the application log says so
- A save that changes nothing is not written, nor is a publish or restore sent again to retry the search sync
- Replacing a file, and the table settings such as the primary key and column types, are an `update` of the resource. Going back to an earlier version is a `revert`, with the version it came from and the number of the version it made. Reordering and relabelling sections is an `update` of the dataset
- Resources registered together with a dataset are listed by ID in the dataset's `create` row, with no row each
- The worker purges an organization later. Who asked goes in `purge_request`; what was erased goes in a `purge` row for the organization and for each dataset, with no user

### 2. For an edit, only the names of the fields that changed

`changes.fields` lists names such as `title` and `tags`, without values. A value would stay in the audit log after the dataset is purged, which would then not have been erased.

Only these values are kept. None is content, and all are needed to tell later who could see something.

- The ID of the owning organization and whether the dataset is private, with the previous value when an edit changed it
- When an announcement is published, with the previous value when an edit changed it

The name of a purged dataset, resource, organization or category is kept too (`purgedName`; for a resource with no name, its URL without credentials or query), in the row of the purge alone. An ID by itself cannot explain later what was erased. The name stays until the retention period ends, and only system administrators can read it. To erase the name itself, change it before deleting: the row of an edit does not keep the old name.

### 3. In the existing `audit_log`, kept for three years by default

The rows go in the same table as permission changes, so there is one place to look.

The worker's hourly pass deletes rows older than `AUDIT_LOG_RETENTION_DAYS` (default 1095, `0` never deletes), permission changes included. On AWS, the site setting `auditLogRetentionDays` passes it. The first decision was to keep them for good; it was changed the same day. Keeping a record of what individuals did without limit is not common practice, and an organization with retention rules can lengthen it to match. It is longer than the sign-in log's 365 days because who published or deleted something is asked about across years.

The sign-in log got its own table (ADR-084) because anyone can cause any number of rows. Only people with permission can change the catalog. Volume is held down by not writing updates that change nothing and by writing one row per registration.

### 4. Of what nobody asked for, only purges

Fetching, interpreting, summarizing and link checking by the worker are not written; versions and the pipeline's state show them. Purges are written because nothing else is left to show them.

Asking for reprocessing or stopping a run is not written either: it does not decide what the catalog holds.

### 5. Only system administrators can read it

The dashboard gets an "Audit log" with two pages under it, "Sign-in activity" (ADR-084) and "Changes". There is one way in, but the lists stay apart: their columns and filters differ, and a run of failed sign-ins would bury the changes. Changes are filtered by user, target and period. Neither the screen nor the API can change or delete a record.

Targets are recorded by ID, so their current names are looked up for display; for something purged, the row of its purge shows its name and the others its ID. Narrowing to a dataset includes what was done to its resources and their versions. API tokens cannot read the log, because it holds the email addresses of purged users.

### Order of implementation

1. The recording, with the security documents and checklist updated
2. The API and the screen

### Rejected options

- **Keep the values before and after**: shows exactly what was rewritten, but keeps content that was purged
- **A separate table with a retention period**: splits it from permission changes, leaving two places to look. The same table can have a retention period
- **Show the history on the dataset's edit page, to organization administrators too**: useful at times, but needs a design of who sees what, for example when a dataset moves between organizations. It can be added later on top of the records
- **Use the `activity` table**: it was made for CKAN's activity stream and nothing writes to it. "Recent activity" shown to users and the audit record an administrator checks differ in content and audience. Whether to keep the table is to be decided together with whether to build the activity stream

## Consequences

- Who created, published or deleted a dataset can be checked afterwards
- Operations before this was introduced cannot be recorded retroactively
- Who did something past the retention period can no longer be told. Why a version was purged leaves the screen too, though the version's row keeps it
- For an edit, only the field names are known, not what changed into what
- A bulk registration adds as many rows as it registers
- Purging a user removes their ID from their rows, as before

## Related

- ADR-028: Purging an organization
- ADR-043: Keeping and purging versions
- ADR-082: Trash and automatic purge
- ADR-084: Sign-in log
