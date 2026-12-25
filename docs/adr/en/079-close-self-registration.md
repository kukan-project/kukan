> **Note**: This is a machine-translated version of the original Japanese ADR for reference purposes. The authoritative version is [`jp/079-close-self-registration.md`](../jp/079-close-self-registration.md).

# ADR-079: Self-Registration Is Only for the First Sysadmin

## Status

**Accepted** — 2026-12-25, implemented. Supersedes decision 2 of ADR-038 (registration as a runtime
setting). Decision 1 (the first-user bootstrap) stands.

## Context

ADR-038 let a site open self-registration after the first sysadmin with an admin setting,
`registration-enabled` (off by default).

A self-registered user can do little. They belong to no organization, so they cannot create datasets, and
public data can be read without an account. What is left is issuing API tokens.

Leaving it open does harm:

- The user list fills with accounts made for advertising and the like
- Once KUKAN has something users can write to, it is the way in
- KUKAN has no way to check who owns an email address, so a self-registered user is not marked "email
  verified". Matching users for SSO (ADR-076 §4) carries exceptions for them

## Decision

1. Remove `registration-enabled`. Self-registration is only for the first user, while there is none
2. Every later user is created by a sysadmin, in the admin screens or with the CLI, or at their first SSO
   sign-in
3. Keep `registrationEnabled` in `GET /api/v1/site/settings`, `true` only while there is no user. The
   sign-up page becomes the set-up page that creates the first sysadmin, and leads to sign-in after that
4. Stop revoking a user's existing access when they are linked for SSO (ADR-076 §4). It guarded against a
   self-registered user being someone else, which cannot happen without self-registration
5. Leave a saved row of the setting in place. Nothing reads it, and it does no harm

### Alternatives not taken

- **Keep self-registration and verify the email**: needs a way to send email, which a site on a closed
  network may not have. Not worth what it gains
- **Keep the setting, off by default**: as long as it can be opened, the exceptions in SSO matching and
  the explanation of the harm have to stay

## Consequences

- A site that had self-registration open takes no new registrations from this version on. Those already
  registered sign in as before. A site that wants many people to register uses SSO
- `PUT /api/v1/admin/settings/registration-enabled` answers 404
- Users who registered themselves earlier remain. A site that had it open and moves to SSO checks the users it
  does not recognize and resets their passwords before linking (administrator guide)
- The "email verified" mark and the "Email unverified" label stay. A first SSO sign-in can create a user whose
  address the IdP did not vouch for, and the mark keeps someone else from being matched to them

## Related

- ADR-036: Runtime system settings
- ADR-038: First-user bootstrap and runtime registration control (this ADR supersedes decision 2)
- ADR-076: SSO sign-in with OIDC
