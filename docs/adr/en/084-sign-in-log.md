> **Note**: This is a machine-translated version of the original Japanese ADR for reference purposes. The authoritative version is [`jp/084-sign-in-log.md`](../jp/084-sign-in-log.md).

# ADR-084: Record Sign-Ins, Failed Sign-Ins and Sign-Outs per User

## Status

**Accepted** — 2026-12-26, implemented.

## Context

KUKAN cannot answer "who signed in, when and from where" or "whose account are the failed sign-ins aimed at". Three things remain today, and none is enough.

| What remains            | What it lacks                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| The log of each request | Only method, path, result and time: no user, no IP address. Gone after a month on AWS                         |
| The `session` table     | Successes only. A row goes at sign-out, and the hourly sweep deletes expired ones                             |
| `sso_link_refusal`      | Only the last time an SSO sign-in was refused its link to an existing user. Password failures are not covered |

Investigating an unauthorized sign-in needs this record, and so do the security questions asked before adoption.

## Decision

### 1. A table of its own, apart from the audit log

Add `sign_in_log`, append-only.

| Column       | Content                                                                            |
| ------------ | ---------------------------------------------------------------------------------- |
| `id`         | Serial                                                                             |
| `event`      | `sign-in`, `sign-in-failed`, `sign-out`                                            |
| `method`     | `password`, `sso`; empty for `sign-out`                                            |
| `reason`     | Why it failed (decision 3); failures only                                          |
| `user_id`    | The user. Empty for a failure that matches nobody; emptied when the user is purged |
| `ip_address` | Where it came from, read as the `session` table reads it (`CLIENT_IP_HEADER`)      |
| `user_agent` | The browser, cut at a maximum length                                               |
| `created_at` | When                                                                               |

It does not go in `audit_log` because the two differ in nature. The audit log records changes by privileged people, in the transaction that makes the change, and keeps them long (three years by default, ADR-085). Anyone can cause any number of failed sign-ins. In one table, an attack would bury the record of changes, and the sign-ins could not be deleted after a shorter term of their own.

### 2. What is recorded

- **Success**: written when the session is created. One place covers the three ways in: password, SSO, and the registration of the first user. The session re-created by a password change is not a sign-in and is not written
- **Failure**: when a password sign-in is refused, and when KUKAN refuses an SSO sign-in after the person was identified
- **Sign-out**: when the user signs out. A request without a valid session is not written

Not recorded:

- Requests stopped by the rate limit (10 per 10 seconds per IP) or the WAF. Processing ends there, and the WAF's are in its own log
- Failures on the IdP's side. They do not reach KUKAN, or do not say whose they are; look in the IdP's log
- Sessions that expire, and those an administrator's action revokes. The latter action is in the audit log
- Use of API tokens. Issuing and revoking them is in the audit log

### 3. The reason goes in the record, not in the response

The reasons are `unknown-user`, `wrong-password`, `password-not-allowed` (someone other than a sysadmin, on a site that allows password sign-in to sysadmins only), `inactive`, and the reasons an SSO link is refused (the values of `sso_link_refusal`).

Responses stay as they are. An unknown user, a wrong password and a password sign-in not allowed are all answered "wrong email address or password" (an inactive user is told so, and only with the right password). So that response time does not reveal which addresses exist, the same steps write the record whether or not the user exists.

**The address entered is not kept when it matches nobody.** Some people type their password into the email field, and it would stay in the record. The IP address and the count are enough to tell a brute-force run.

### 4. A failure to record does not stop the sign-in

If the write fails, log an error to the application log and go on. Being unable to sign in because of the record does more harm. The record has a gap for that time.

### 5. Kept for a year by default, deleted hourly by the worker

`SIGN_IN_LOG_RETENTION_DAYS` changes it (default 365, `0` never deletes); on AWS, the site setting `signInLogRetentionDays` passes it. A year lets a yearly review look back to the previous one. The deletion joins the hourly pass that deletes expired sessions.

The rate limit bounds how many rows one IP address can add. Trying passwords at the limit all day makes 86,400 failures (SSO is counted separately and can add its own). An attack from many addresses goes beyond that. With a term, none of it stays for good.

The number of days is an environment variable only. How long to keep a record holding IP addresses is the operator's to decide, so, as with the trash (ADR-082), a site's administrators cannot change it on screen.

### 6. Only sysadmins can see it

- API: `GET /api/v1/admin/sign-in-log`, filtered by user, event and period, newest first, in pages. It reads out IP addresses in bulk, so an API token cannot use it: only someone signed in on the screen can
- Screen: "Sign-in activity", under "Audit log" (ADR-085 §5; moved from under user management on 2026-12-27). A user's edit dialog opens it already filtered to them

There is no function to change or delete records, on screen or in the API.

### Order of implementation

1. The table, the recording and the deletion after the term. The security whitepaper and checklist are updated with it
2. The API and the screen

### Alternatives not taken

- **Writing to `audit_log`**: see decision 1
- **Only the application log**: it needs no table and can sit where a database administrator cannot delete it. But it is gone after a month on AWS, depends on the host under Docker Compose, and cannot be shown on screen
- **Locking an account after repeated failures**: others could lock the user out. The rate limit and SSO stay the protection
- **Not recording failures that match nobody**: fewer rows, but a run through a list of addresses would not show

## Consequences

- Successes and failures can be traced per user within the term. The known limitation "no sign-in record" goes away
- Personal data (user, IP address, browser) is kept longer than today. Operators need to set the term to their own rules
- Sign-ins before this is introduced cannot be recorded afterwards
- Alerting on suspicious sign-ins is not part of this ADR. With the record in place it can be added later
- A user changing their own password is not recorded here. That is a change, so its place is the audit log (added by ADR-085 as `change-password`)

## Related

- ADR-038: First-user bootstrap
- ADR-076: SSO sign-in by OIDC
- ADR-082: The trash and automatic purge (why the term is an environment variable only)
