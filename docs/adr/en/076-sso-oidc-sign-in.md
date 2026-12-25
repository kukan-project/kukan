> **Note**: This is a machine-translated version of the original Japanese ADR for reference purposes. The authoritative version is [`jp/076-sso-oidc-sign-in.md`](../jp/076-sso-oidc-sign-in.md).

# ADR-076: SSO Sign-In with OIDC

## Status

**Accepted** — 2026-12-13 (proposed 2026-12-12), partly implemented (syncing attributes to roles and the
session settings are not yet). Supplements ADR-003: it decides how to implement the OIDC integration with an
external IdP that ADR-003 planned. Adds a rule to ADR-038's first-user bootstrap: sign-in through SSO
never promotes.

## Context

ADR-003 named "OIDC integration with an external IdP such as Keycloak is required in closed on-premises
networks" among its reasons for adopting Better Auth, but nothing implements it yet. Today,
`packages/api/src/auth/auth.ts` offers email-and-password sign-in only. Organization and group memberships
(`user_org_membership` / `user_group_membership`) are assigned by hand in the admin screens.

Sites run by an organization want people's arrivals and departures managed on the IdP. When someone
transfers or leaves, the site should not need to create or delete a KUKAN user separately. This ADR decides
sign-in through OIDC and how memberships are built from IdP attributes. SAML, SCIM and authorization by
organizational hierarchy are out of scope; this ADR only keeps the shape open to adding SAML later.

### What was checked (2026-12-12, develop `ab1fa451`, Better Auth 1.7.29)

Confirmed by reading the type definitions and implementation of `@better-auth/sso` 1.7.29.

- **`resolveUser`.** Called on every SSO sign-in, after identity is verified at the IdP. It receives the
  verified ID token's claims and returns `continue` (proceed as is), `link` (attach to an existing user) or
  `reject`. It runs inside the same transaction that settles the user and creates the session.
- **Transactions are required.** With `resolveUser`, the plugin checks that the database adapter can open
  real transactions, and stops with `SSO_USER_RESOLUTION_REQUIRES_NATIVE_TRANSACTIONS` if it cannot. The
  Drizzle adapter's `transaction` defaults to `false`, and KUKAN does not set it. The node-postgres
  connection pool can open transactions, so setting it is enough.
- **`provisionUser`.** Called after the session is created, outside the transaction.
  `provisionUserOnEveryLogin: true` calls it on every sign-in. If it fails, the user and session remain.
- **The identity key is fixed to `sub`.** Stored accounts are looked up in Better Auth's `account` table by
  (provider ID, `accountId`), and for OIDC the `accountId` is `sub`. There is no issuer column. No setting
  switches it to another claim.
- **No email claim means no sign-in.** The claim's name can be changed with `mapping.email`.
- **IdPs on private addresses.** Fetches from discovery, token, UserInfo and JWKS endpoints at a non-public
  address are refused unless the origin is in `trustedOrigins`.
- **The callback URI.** By default it is `/sso/callback/{provider ID}`, so it changes with the provider ID.
  Setting the `redirectURI` option makes it a shared `/sso/callback` for every IdP, and the provider ID is
  read from the OAuth state.
- **The plugin's own organization assignment.** After sign-in it calls an assignment meant for Better
  Auth's organization plugin. KUKAN does not use that plugin.
- **IdPs registered in the database.** The plugin keeps IdPs in the `ssoProvider` table and looks one up by
  provider ID at every sign-in. The configuration is a JSON string, with the client secret in plain text;
  there is no hook for encrypting it.
  - Only the user who registered a provider (the row's `userId`) can call the register, update and delete
    APIs. Another sysadmin cannot change it, and deleting the registering user deletes the row (foreign key
    cascade).
  - While linked accounts exist, it refuses changes to identity fields such as the issuer (`CONFLICT`).
  - The delete API (`/sso/delete-provider`) also deletes the accounts under its provider ID. The account's
    provider ID has no foreign key, so deleting the row directly leaves the links behind.
  - Its discovery function (`discoverOIDCConfig`) is exported and takes the trust check as an argument; a
    fetch from a URL that fails the check is refused.
- **`trustedOrigins` can be a function**, returning the trusted origins for each request. The same list
  also decides redirect targets and the browser's Origin check.

## Options Considered

### A) Better Auth's Generic OAuth plugin — rejected

Enough for OIDC sign-in alone. But it has nothing like `resolveUser` to insert identification decisions.
It also lacks SAML, so adding SAML would mean rebuilding the entry point.

### B) `@better-auth/sso` — adopted

Carries OIDC and SAML in one plugin, and lets KUKAN put its decisions in `resolveUser` and `provisionUser`.
Its API keeps changing between versions, so each point under "What was checked" is re-verified on upgrade.

### C) Authentication in front (ALB OIDC authentication, oauth2-proxy, etc.) — rejected

Authenticating in front of KUKAN leaves KUKAN only receiving who arrived, in a header. User creation,
membership sync and the relation to API tokens would have to be built again on KUKAN's side, and the setup
would differ between AWS and on-premises.

## Decision

### 1. One IdP per site, configured in the admin screens

- A sysadmin configures the IdP in the admin screens. It can be set and changed without a deploy, and a
  client secret with an expiry (up to two years on Entra ID) can be replaced there. In a multi-site setup
  (ADR-041) each site has its own database, so each site has its own IdP.
  - Holds: issuer, client ID, client secret, scopes, the button label, the names of the email, group and
    other claims, the email domains allowed for matching (4 below), and endpoints for closed networks
    (2 below)
- One IdP per site. If several are ever needed, this widens then.
- **The configuration carries an on/off switch**, saved with the other fields and off by default. The screen
  hides the settings while it is off and shows them, the redirect URI included, once it is switched on.
  - While it is off, the sign-in screen shows no button, and the server refuses `/sign-in/sso` and the
    callback too, since hiding the button alone would let a direct request through.
  - Turning it off keeps the configuration and the links. Deleting the configuration deletes the links.
  - Switching is part of saving, so it asks for the password again and is audited.
- **KUKAN writes the `ssoProvider` row itself.** The plugin's register, update and delete APIs can be called
  only by the registering user, so they are not used. KUKAN's admin API (a service) checks the endpoints by
  discovery (the plugin's `discoverOIDCConfig`) when saving, and writes a row in the plugin's shape. The
  row's `userId` is left empty, tying it to no particular sysadmin.
  - Discovery at save time does not rely on `trustedOrigins`, since an IdP not yet saved is not in it
    (2 below). The discovery document comes from the issuer the sysadmin entered, so the endpoints it
    names are written to the row, on other origins too (Entra ID's UserInfo is `graph.microsoft.com`).
    There is no approval step before saving: an issuer that has been tampered with can forge ID tokens
    anyway. A misconfiguration is undone by setting it again, with the secret replaced at the IdP if it was
    sent somewhere wrong (below).
    - The token endpoint receives the client secret, but approving only a token endpoint on another origin
      would not stop a leak. The plugin checks that the document's issuer matches the one entered, so a
      wrong issuer yields a document from that issuer's owner, who need only put the token endpoint on the
      same origin. What guards it is entering the issuer (sysadmins only, the password again, the audit
      log), and a leaked secret can be revoked and replaced at the IdP.
  - Origins that only discovery named are not trusted, though (2 below). They face the plugin's default
    check: a public address passes, an internal one is refused. A wrong or tampered document cannot make
    KUKAN connect to an internal service.
  - After saving, the admin screen shows the endpoints fetched from, for the sysadmin to check.
  - The row's shape is close to the plugin's internals, so an integration test pins that sign-in works with
    a row KUKAN wrote, to notice when an upgrade changes it.
- The plugin's endpoints that register, update or delete an IdP at runtime (`/sso/register`,
  `/sso/update-provider`, `/sso/delete-provider`, `/sso/providers`, `/sso/get-provider`, domain
  verification) are blocked.
  - `authSurface` blocks them, and the route-surface test classifies them. Only `/sign-in/sso` and
    `/sso/callback` open. SAML endpoints stay blocked until SAML arrives.
- **The callback URI is fixed to the shared `/api/auth/sso/callback`** (the plugin's `redirectURI`). The URI
  registered at the IdP does not change when the provider ID does. The admin screen shows it. The
  per-provider `/sso/callback/:providerId` is blocked.
- **Whoever can change the IdP configuration can in effect take over accounts**, by pointing it at their own
  IdP and matching into existing users. So changes are limited to sysadmins, saving asks for the password
  again, and changes are audited (7 below).
  - Only the IdP configuration asks for it again: not creating users, changing a role or email, resetting a
    password, or reserving a link. A sysadmin's session is treated as full control of the site; these
    operations show in the audit log and the user list. A user made that way is deleted, a raised role is
    lowered, and a changed email, password or link is set again. Asked
    for everywhere, it would leave a sysadmin with no password (SSO only) unable to manage users.
- **The client secret is stored in plain text in the database**, since the plugin has no hook for encrypting
  it. The database already holds session tokens in plain text, so a database leak is no worse. The guide
  notes that backups and dumps carry the client secret. The screen never shows a saved secret; it only
  accepts a replacement.
  - It is not shown so that nobody sees or copies it by accident, not to keep it from sysadmins. A sysadmin
    is who enters it, and there is little point in hiding it from someone with full control of the site. So
    while the issuer and client ID stay the same, entering other endpoints does not ask for the secret again.
    The change takes the password again and is in the audit log, and a leaked secret is replaced at the IdP,
    as above.
- **One provider ID per IdP app registration.** When the issuer or client ID changes, KUKAN writes a row
  under a new provider ID and deletes the old one. Client secret, scopes, label and the like update the same
  row.
  - Accounts are looked up by (provider ID, `sub`), so changing only the issuer under the same provider ID
    would treat a person as an old user whenever the old and new IdPs issue the same `sub`. The plugin
    itself refuses to change the issuer while linked accounts exist.
  - The admin service creates the new row, deletes the accounts (links) under the old provider ID and
    deletes the old row in one transaction. Deleting the row alone would leave the links behind, so they are
    deleted explicitly. No old link can match a sign-in at the new IdP.
  - The first sign-in under the new provider ID links to the original user through matching or a
    reservation (4 below).
- Keeping the configuration in environment variables is not adopted: changes would need a deploy, and on
  AWS the client secret would need wiring from Secrets Manager. Keeping it in both places is not adopted
  either, since it leaves doubt about which one is in effect.

### 2. Closed networks can do without discovery

- When the endpoints (authorization, token, JWKS, and optionally UserInfo) are entered in the screen,
  discovery is skipped.
- The IdP origins the sysadmin entered (the issuer and any endpoints entered in the screen) are added to
  `trustedOrigins`, so fetches from an IdP on a private address are not refused. Origins only discovery
  named are not added; when discovery names another internal host on a closed network, the endpoints are
  entered in the screen. `trustedOrigins` becomes a function that derives them from the database configuration
  (through the shared cache, ADR-026).
  - They are added only for requests that start a sign-in (`/api/auth/sign-in/sso`) and to the SSO callback
    (`/api/auth/sso/callback`). Since `trustedOrigins` also decides redirect targets and Origin checks, no
    other route trusts the IdP's origins. The plugin checks the token, JWKS and UserInfo URLs when a
    sign-in starts, and fetches them in the callback. Starting a sign-in can then name the IdP's origin as
    a redirect target, but only the IdP a sysadmin registered, which is accepted.
  - An IdP on a public address can be fetched without being trusted.
- Claims are read from the verified ID token by default. When a UserInfo endpoint is set, the plugin reads
  UserInfo alone, so the UserInfo endpoint discovery names is written to the row only when "read from
  UserInfo" is chosen in the screen. Entra ID's `upn`, `groups` and `xms_edov` are in the ID token alone
  (§4, §6). With entered endpoints, whether UserInfo was entered decides.
- The only outbound traffic from KUKAN is to the IdP.

### 3. Turn on database adapter transactions

- Use `drizzleAdapter(db, { provider: 'pg', transaction: true })`. `resolveUser` requires it.
- Existing sign-up also starts running inside a real transaction.
- **KUKAN's hooks and `resolveUser`, running inside the transaction, query through that same transaction.**
  The transaction holds a connection while it calls the hooks, so a hook that takes another connection
  makes one sign-in use two. With as many sign-ins at once as the web pool has connections (five by
  default), all of them wait on each other and fail, as a morning rush of sign-ins can.
  - The database handed to the adapter is wrapped, and the transaction Better Auth opens is recorded in
    AsyncLocalStorage. Hooks and services query through it when one is recorded.
  - `claimBootstrapPromotion` writes its claim in the same transaction, so a rolled-back creation takes the
    claim with it. A concurrent sign-up waits on the claim's unique key and decides once the first settles.
  - The audit log write after user creation (ADR-038) runs after commit, so writing from another connection
    does not wait on the foreign key.
  - What `resolveUser` writes (the consumed reservation, the revocation, the audit row) commits or rolls back
    with the sign-in.
- The PR that turns it on runs the full authentication test suite.

### 4. Identify by (provider, `sub`); match by email only under conditions

- Identification follows the plugin: (provider ID, `sub`).
- Linking to an existing local user is decided by `resolveUser` at the first sign-in, while no account
  exists yet. A link keeps KUKAN's `name` and `displayName` (`profile: 'preserve'`).
- **Matching by email happens only when conditions hold.** An IdP can claim any email, and Entra ID's
  `email` is not even a verified value; claiming someone else's email from another tenant is a known attack.
  A match is made only when all of the following hold.
  - The site lists, in the IdP configuration, the email domains it allows matching on, and the claim's
    email domain is among them. With no list, no matching. It is needed even with the issuer fixed: the
    IdP's word that it verified an address is worth trusting only for domains the IdP answers for. On
    Keycloak an IdP administrator can mark any address `email_verified`, and identities brought in from
    external IdPs mix in. The list keeps a KUKAN sysadmin registered with a personal address from being
    linked to whoever the IdP creates with that address. On Entra ID, `xms_edov` already holds to the
    tenant's verified domains, so the two overlap, but the list is also the switch that decides when
    matching starts.
  - The IdP vouches for the email: `email_verified` is true, or, on Entra ID, the marker that the domain's
    ownership was verified (`xms_edov`) is true. `preferred_username` is not a basis: the person or an
    administrator can change it, it is not guaranteed to hold the UPN, and Microsoft advises against using
    it for authorization decisions. The `upn` of a user with no `email` counts as vouched for on Entra ID
    alone, as described below.
  - The matching local user is active (`state` is `active`) and has no SSO account under the current
    provider ID yet. Links under old provider IDs do not count.
  - The matching local user's email is verified (`emailVerified` is true). KUKAN's self-registration does
    not verify email ownership, so someone else may have registered first with the person's email. Linked
    as is, the registrant could use the person's synced permissions with the original password. A user
    without the mark is not linked automatically, only by a sysadmin's reservation (below). So matching by
    email never revokes anything.
- **The "email verified" mark is set on users who did not choose their own email.** Only
  self-registration, where people choose their own, lets someone register first with another person's
  email.
  - Users a sysadmin created in the admin screens or with the CLI. The sysadmin chose the address and the
    first password and gave the account to the person, so nobody else can have registered it first.
  - A sysadmin changing the email does not change the mark: users marked when created stay marked, and
    self-registered users stay unmarked. Whoever set the address, the password and API tokens of the person
    who registered are still there. With the mark, they would keep working after the right person is linked,
    if the registrant was someone else.
  - The first sysadmin from bootstrap. ADR-038 trusts the first registrant, so their email is trusted too.
  - Users created at their first SSO sign-in, if the IdP vouched for the email in that sign-in. The IdP gave
    the address, not a self-registrant. When their link is removed, or the app registration is recreated
    and the links go, matching by email links them again. Users whose email the IdP did not vouch for do
    not get it: someone else whose email the IdP later vouches for would be matched to them, and the first
    person's sessions and API tokens would remain.
  - Self-registered users do not get it: KUKAN has no way yet to send email and have the person confirm
    it. Self-registration is closed by default after bootstrap, and few sites open it.
  - Users who were there before the mark was set this way were almost all created by a sysadmin, so the
    migration that brings this in marks them all. How they were created cannot be told apart: the audit
    log before v0.43.0 does not record it. On a site that had self-registration open, the self-registered
    users up to then get the mark too.
- **People outside those conditions are linked by a sysadmin's reservation.**
  - In the admin screens, a sysadmin reserves "at the next SSO sign-in, link this local user to the person
    for whom the IdP returns this email". A reservation has an expiry. KUKAN sends no email.
  - `resolveUser` returns `link` when no account exists yet and a valid reservation matches the claim's
    email, and then deletes the reservation. As with matching, the email must be one the IdP vouches for.
    The reserved user must not have an SSO account under the current provider ID yet.
  - **If the reserved user is not "email verified", existing access is revoked as the link is made.** Even
    when a sysadmin confirms the person and their IdP email, they cannot tell whether that person created
    the KUKAN account. If someone else self-registered it first, the registrant's password and API tokens
    would remain. So the password (the credential account), sessions and API tokens are removed. If the
    account was the person's own, they issue tokens again. "Email verified" users keep theirs as before.
    Once revoked, no earlier access is left, so the user becomes "email verified" if their KUKAN email is the
    one the IdP vouched for. When the reservation named a different email, the KUKAN email has not been
    verified, and the user stays unmarked.
  - **Sysadmins are exempt from this revocation.** A self-registered user later raised to sysadmin has no
    mark, so would be linked by reservation and lose their password. On a site with a single sysadmin,
    nobody could get in while the IdP is down (losing the emergency path in 8 below). The sysadmin role
    comes only from bootstrap or from another sysadmin, so it cannot be someone else's self-registered
    account. The migration guide says to
    keep at least one sysadmin who can sign in with a password.
- When a local user has the same email and neither the matching conditions nor a reservation apply, that
  sign-in is rejected (`reject` from `resolveUser`). The screen tells the person to ask a sysadmin for a
  link.
- There is no path, for now, for a person signed in with a password to link themselves. It would need the
  sign-in state carried across the round trip to the IdP.
- Linking an "email verified" user does not remove their password. On a site where password sign-in is
  "everyone", a linked person can sign in with SSO or with the password (8 below).
- **A sysadmin can remove the SSO link of one person linked by mistake, in the admin screens.** The user ID
  and memberships stay; at the next sign-in, matching or a reservation links them again. Sessions and API
  tokens belong to the user ID and survive the removal, so to keep tokens issued by the wrongly linked
  person from working, the user's sessions and API tokens are revoked at the same time (the same handling
  as a password reset).
- Entra ID's `sub` differs per app registration. Recreating the registration changes the client ID, so as
  in 1 above it gets a new provider ID and the old links are deleted. Deleting them does not revoke
  sessions or API tokens, since the people linked were the right ones.
- Identifying by `oid`, which is stable within a tenant, is not adopted: the plugin's key is fixed to `sub`,
  and recreating the registration is rare.
- Entra ID does not emit an email claim by default. Add `email`, `xms_edov` and `upn` as optional claims in the app
  registration. The admin guide says so.
- **On Entra ID, a user with no `email` gets their `upn` as the email address.** The "Mail" attribute behind
  `email` is optional and often empty in organizations without Exchange. The UPN is required and never empty.
  - It is Entra ID when the `iss` of the signature-checked ID token is
    `https://login.microsoftonline.com/<tenant ID>/v2.0`. Another IdP's `upn` is not used: nothing is promised
    of its content, and Keycloak can be set to put the user name there.
  - Entra ID's `upn` counts as an address the IdP vouches for. Its domain is one the tenant has verified or the
    tenant's `onmicrosoft.com`, as strong an assurance as `xms_edov`; it is unique in the tenant, and ordinary
    users cannot change their own. Matching still needs the domain to be listed.
  - It does not identify anyone: a UPN changes, for example with a surname. When `email` appears later, `sub`
    still tells it is the same person, and the address in KUKAN stays.
  - A guest's UPN (`…#EXT#@…`) is not an email address and is not used.
  - A UPN may not receive mail. KUKAN sends none, so nothing breaks.
  - `@better-auth/sso` fails before calling `resolveUser` when the email claim is missing, and takes no
    substitute. A pnpm patch adds `fallbackEmail`; it has to be remade when the plugin is upgraded.

### 5. Create the user at first sign-in

- With no account and no link reservation, the user is created at first sign-in (JIT).
  - Anyone the IdP lets through gets in. Who may enter is narrowed on the IdP (for example Entra ID's
    "assignment required"); KUKAN keeps no narrowing of its own. A user with no membership can do little
    more than read public data.
  - A user created at first sign-in has no password and can sign in only with SSO.
  - Self-registration with a password is only for the first user (ADR-079); a first sign-in with SSO is not
    bound by that.
- `user.name` is KUKAN's unique user name (a `userNameSchema` slug). The IdP's `name` is a display name, so
  it is not stored there as is.
  - The before-user-create hook builds a conforming slug from `preferred_username` or the email's local
    part. Characters not allowed are dropped.
  - If the name is taken, `-2`, `-3` … are appended. If two creations race into the unique constraint, that
    sign-in fails and the person tries again.
  - The IdP's `name` goes into `displayName`.
  - `enforceSignUpName` applies only to `/sign-up/email`, so this naming applies on the SSO path instead.
- **Sign-in through SSO never promotes to sysadmin.**
  - During bootstrap (zero users, ADR-038), creation through SSO is rejected.
  - If SSO created the first user, bootstrap would end with no sysadmin. Besides, the first person in the
    tenant to sign in should not become sysadmin.
  - The first sysadmin is created as before, by password registration or the CLI. That sysadmin also serves
    as the emergency path in 8 below.
- Users that are not active (`state` other than `active`) are rejected in `resolveUser`. `inactiveUser()`
  also refuses their sessions, but this returns a clearer reason first.

### 6. Build memberships from IdP attributes

- **A mapping table.**
  - Each row is "attribute name + value → organization or group + role (`admin` / `editor` / `member`)".
  - The provider ID is not part of the key. A site has one IdP, so the table applies to that IdP, and it
    keeps applying when the provider ID is renewed (1 above). If several IdPs are ever needed, a provider
    column is added then.
  - When the attribute values themselves change, the table is updated: for example when moving to another
    IdP, or when an Entra ID app is registered again without recreating its app role values (group GUIDs do
    not change within a tenant). People who sign in before the update lose their SSO-sync memberships, and
    get them back at their next sign-in after it.
  - When moving to another IdP, also check whom the new IdP assigns the same values to before switching
    (the guide says so). The same value assigned to different people would grant them the old mapping's
    permissions. Once noticed, fixing the table or the IdP's assignment removes them at the next sign-in's
    sync.
  - Sysadmins edit it in the admin screens, and changes are audited. It points at organization and group
    IDs, so it lives in the database, not in environment variables.
- **The mapping layer does not depend on OIDC.**
  - Its input is "attribute name → list of values". For OIDC this is built from claims.
    Group claims arrive only when mapped through `mapping.extraFields`.
  - Adding SAML means building the same shape from assertion attributes.
  - For Entra ID, both groups (delivered as GUIDs) and app roles (`roles`, readable names) can be used.
- **Memberships record their source.** `user_org_membership` / `user_group_membership` get a source column
  (manual / SSO sync). Existing rows are manual.
- **Sync on every sign-in** (`provisionUserOnEveryLogin: true`), by these rules:
  - Derive the SSO memberships the user should have from the mapping table. When several roles hit the same
    organization or group, take the stronger.
  - Add, re-role or remove SSO-sync rows to match.
  - **Manual rows are never touched.** If a manual row exists for the same organization or group, sync
    leaves it as is and does not add a second row. A membership an administrator set explicitly should not
    be silently rewritten at every sign-in. To hand it to sync, remove the manual row.
  - Changing the role of an SSO-sync row in the admin screens makes that row manual.
  - **A missing claim means no values.** Entra ID leaves `roles` out of the token of a person with no app
    role assigned. Skipping that as "did not arrive" would keep the memberships of a person whose last role
    was removed. So a missing claim syncs as empty, and the SSO-sync memberships from that attribute are
    removed.
  - **Sync on an attribute is skipped only when the IdP says it could not include all values.** When a
    user's groups exceed the limit (200), Entra ID leaves them out of the token and adds only a marker
    (`groups` in `_claim_names`, or `hasgroups`). Syncing that as empty would remove every membership, so
    with the marker present the current memberships are kept and logged. For Entra ID, app roles are
    recommended.
  - If the claim is not configured on the IdP, SSO-sync memberships are removed. Fixing the configuration
    restores them at the next sign-in, so this is accepted.
  - Written to give the same result however many times it runs. `provisionUser` runs after the session is
    created, so a failure leaves the person signed in with stale memberships until the next sign-in fixes
    them.
- Better Auth's organization plugin is not used. The plugin's own organization assignment is stopped with
  `organizationProvisioning.disabled: true`.
- A membership removed on the IdP reaches KUKAN at that person's next sign-in.

### 7. Audit log

`audit_log` records:

- users created through SSO (including the provider)
- links made from reservations
- memberships added, changed or removed by sync (whose sync it was, and that the source is SSO sync)
- changes to the IdP configuration (for the client secret, only that it changed, not its value), to the
  mapping table, and to the password sign-in setting (8 below)

For a sign-in refused because neither matching nor a reservation applied, the reason (the IdP did not mark
the address as verified, the domain is not listed, KUKAN has not verified the user's email, and so on) is kept in a table of its own
(`sso_link_refusal`), only the last one for each user the sign-in was meant for. The user's link screen in
the admin screens shows it, so a gap in the IdP configuration comes to light. It is not kept in
`audit_log`: the one refused is someone other than that user, and no one fits the log's actor column. A
link clears it.

### 8. A setting to limit password sign-in to sysadmins

- Add a field to the SSO configuration (1 above) choosing password sign-in for "everyone" or "sysadmins
  only". It is saved with the SSO configuration, asking for the password again and audited. "Sysadmins
  only" can be chosen only on a site with SSO turned on. When SSO is turned off or its configuration
  deleted, the setting counts as "everyone" whatever was chosen, so that no one is left unable to sign in.
- With "sysadmins only":
  - `/sign-in/email` refuses anyone but a sysadmin, in a before hook. The refusal is the same answer as wrong
    credentials, so it does not reveal whether a user with that email exists.
  - `/sign-up/email` is refused except during bootstrap.
  - The sign-in screen hides the password form behind a link for administrators. The server refuses as
    well; hiding it on screen is not enough.
- The emergency path is a sysadmin's password sign-in, with no dedicated flag. When the IdP is down, the
  people who need to get in are sysadmins, who can fix the configuration.
- When password reset is added, on a "sysadmins only" site it works only for sysadmins.
- On an "everyone" site, a person disabled on the IdP can still sign in with a password if they have one.
  The guide recommends switching to "sysadmins only" once the move to SSO is done. No per-user flag makes
  a linked person SSO-only.

### 9. Sessions and API tokens

- Make the session lifetime (7 days today) and whether sessions are extended configurable per site
  through environment variables.
  - Signing out or being disabled on the IdP does not end a KUKAN session before it expires.
  - Today a session is extended with use (every `updateAge`, one day). As long as it is used it never
    expires and no re-authentication at the IdP happens. Shortening the lifetime alone does not shut out a
    person disabled on the IdP.
  - Not extending is Better Auth's `session.disableSessionRefresh`; the lifetime then becomes an absolute
    limit until re-authentication. Sites using SSO are recommended to disable extension and use a short
    lifetime.
  - The setting applies to the whole site, password users included. A separate setting for SSO sessions
    only is not adopted, since it would mean replacing the extension as well.
- API token validation already checks `state` and `banned`. REST, MCP, OData and the CKAN-compatible API all
  go through it, so tokens of a user disabled in KUKAN stop working. Tests pin the refusal on each API.
- A user whose memberships are all removed by sync is not deactivated. Permissions come from memberships,
  so with none left, access is close to reading public data.
- Disabling a person on the IdP alone reaches KUKAN only at their next sign-in. Without signing in, they can
  keep using API tokens.
  - A mechanism to deliver it (SCIM, etc.) is out of scope.
  - The guide recommends that sites using SSO set token expiry and deactivate departed users in KUKAN too.

## Consequences

- Add `@better-auth/sso` as a dependency, at the same version as Better Auth.
- Database:
  - Better Auth's `ssoProvider` table (KUKAN writes a single row)
  - a table for link reservations
  - a table for the mapping
  - a source column on the two membership tables
- The user list gains actions to reserve an SSO link, withdraw the reservation, and remove a link.
- An IdP configuration screen in the admin screens (saving asks for the password again).
- `authSurface` and the route-surface test classify the SSO endpoints.
- A "Sign in with SSO" button on the sign-in screen (`authClient.signIn.sso()`).
- An optional Keycloak setup for development and E2E. Entra ID has MFA and does not suit CI, so it is
  checked by hand.
- An admin guide (Entra ID, Keycloak).

## Trade-offs

- KUKAN writes the `ssoProvider` row, so it depends on the plugin's internal shape. Upgrades are checked by
  the integration test.
- The client secret is stored in plain text in the database, accepted for the reasons in 1 above.
- Matching and reservations link by email, so if the IdP reassigns the same email to someone else, that
  person gets linked.
  - It can happen only while the original owner's local user is active and not yet linked.
  - Matching uses only emails the IdP verified, within domains the site lists. Reservations expire, and a
    wrong link can be removed. Accepted on these grounds.
- A self-registered user is not matched by email and needs a sysadmin's reservation. Linked by one, they
  lose their password, sessions and API tokens, even if it was they who had been using the password. If
  someone else self-registered first with the person's email, the person's SSO sign-in is refused until a
  sysadmin acts. Few sites open self-registration; accepted as the cost of not trusting self-registered
  emails unverified.
- A user created at a first SSO sign-in whose email the IdP did not vouch for also needs a reservation once
  their link is removed, or the app registration is recreated and the links go. It does not happen when
  the IdP is set up to send that it verified the email.
- The migration that brings this in marks existing self-registered users "email verified" too. On a site
  that had self-registration open, if someone else registered first with the person's email, that password
  remains after the link. Few sites open self-registration, and a sysadmin who sets that user a new password ends the old one,
  so this is accepted.
- Manual rows take precedence over sync, so a membership assigned by hand remains after the IdP removes it.
  The admin screens make the source distinguishable.
- The emergency path is a sysadmin's password, so it relies on the strength of that password. Multi-factor
  authentication on KUKAN's side is outside this ADR.

## Future Extensions

- **Granting sysadmin from IdP attributes.** Add "site (sysadmin)" as a mapping target, so that, for
  example, people with an Entra ID app role become sysadmins. The IdP's administrators would then decide
  KUKAN's sysadmins, so this comes with a rule that sync never removes a sysadmin who signs in with a
  password. Linking a password-created sysadmin to their IdP identity is already possible through 4 above.
- **Provisioning through SCIM.** SCIM (RFC 7643 / 7644) is the standard API through which an IdP sends user
  and group creation, updates and deactivation to an application. Deactivations and group changes, which
  OIDC delivers only at the person's next sign-in, arrive without waiting for one (closing the gap in 9
  above). Groups can also create KUKAN organizations. KUKAN must be reachable from the IdP. Mapping the
  delivered groups to organizations and roles reuses the mapping layer in 6 above.

## Related

- ADR-003 (Better Auth + OIDC)
- ADR-036 (runtime settings)
- ADR-038 (first-user bootstrap)
- ADR-041 (multi-site)
