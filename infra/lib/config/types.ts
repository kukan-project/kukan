import type { CspMode, OfficePreviewViewer } from '@kukan/shared/env'

/**
 * The shapes of an environment entry (config/environments.ts, ADR-031), a site
 * entry (ADR-041), and the fully resolved configuration the stacks consume.
 */

export type Scale = 'small' | 'medium' | 'large'

export type DbEngine = 'rds' | 'aurora'

/** PostgreSQL major versions the database may run, oldest first. */
export const POSTGRES_VERSIONS = ['16', '18'] as const
export type PostgresVersion = (typeof POSTGRES_VERSIONS)[number]

/** CPU architecture the web and worker run on (Fargate) and their images are built for. */
export type CpuArchitecture = 'x86_64' | 'arm64'

/** What the web runs on (ADR-068). The worker is on ECS Fargate either way. */
export const WEB_COMPUTES = ['fargate', 'web-function'] as const
export type WebCompute = (typeof WEB_COMPUTES)[number]

/** RDS certificate authorities that can sign the database's server certificate. */
export const RDS_CA_CERTIFICATES = [
  'rds-ca-rsa2048-g1',
  'rds-ca-rsa4096-g1',
  'rds-ca-ecc384-g1',
] as const
export type RdsCaCertificate = (typeof RDS_CA_CERTIFICATES)[number]

/** Bedrock embedding for semantic search (ADR-034). Presence enables it. */
export interface BedrockConfig {
  /** Bedrock API region. Omit → the deployment region. */
  region?: string
  /** Embedding model ID. Omit → Cohere Embed v4, which the AWS
   *  account subscribes to by an admin invoking it once (system admin guide). */
  embeddingModel?: string
  /** Embedding dimensions. Omit → adapter default (1024). */
  embeddingDimensions?: number
  /** Cosine similarity floor override. Omit → the model's golden-set-measured
   *  recommendation, held by the AI adapter (Titan 0.15 / Cohere 0.3). */
  vectorMinSimilarity?: number
  /** Completion models the task role may invoke (ADR-040); also the admin
   *  model-picker options. Omit → the default Haiku 5.5 profile. Changing needs redeploy. */
  completionModels?: string[]
  /** Model that writes the AI resource abstracts (ADR-053), and by its absence
   *  the switch that leaves them off. Must be one of `completionModels` — the
   *  allow-list is the IAM grant, so anything else is refused at synth rather
   *  than leaving the worker to log abstracts off after the deploy. */
  summaryModel?: string
}

/** What a WAF rate-based rule does to the requests over its limit. */
export type WafRateLimitMode = 'count' | 'block'

/** What synth does when the multi-site connection budget is exceeded. */
export type ConnectionBudgetMode = 'error' | 'warn'

/**
 * The environment's WAF WebACL beyond the managed rule groups (ADR-027
 * supplement): two rate-based rules and the log of what the rules matched.
 * Environment-level, never per site — the sites share one WebACL.
 */
export interface WafConfig {
  rateLimit?: {
    /** `block` (omit) answers the IPs over the limit 429; `count` only
     *  records them, as CloudWatch metrics and in the log. A shared exit (an
     *  office NAT, an isolated-browsing gateway) puts many people behind one
     *  address: put it in `exemptIpRanges`, or count first where one is
     *  expected and read the counts before blocking. */
    mode?: WafRateLimitMode
    /** Requests per 5 minutes from one IP, static assets not counted. Omit →
     *  2000. A table preview is many small GETs (Range reads of the Parquet,
     *  the DuckDB-WASM reads behind an interactive preview), all counted as
     *  they reach the origin: before `block`, see in the count period whether
     *  one person's heavy preview use comes near, and raise this rather than
     *  widen the exclusions. */
    limit?: number
    /** Requests per 5 minutes from one IP to the sign-in API. Omit → 100. */
    authLimit?: number
    /** CIDRs the rate rules never count (IPv4 and IPv6, e.g. an office exit). */
    exemptIpRanges?: string[]
  }
  /** The log of counted and blocked requests, in an S3 bucket beside the
   *  WebACL (us-east-1). `false` turns it off. Omit → on, kept
   *  `cdnLogRetentionDays`. The bucket has a fixed name and is RETAINed, so
   *  once `false` was deployed (or the global stack deleted), turning the log
   *  back on collides with the leftover bucket: delete or rename it first. */
  logging?: false | { retentionDays?: number }
}

/** Who a site's mail is from; presence turns mail on, through SES (ADR-083). */
export interface MailConfig {
  /** MAIL_FROM: `a@example.jp` or `Name <a@example.jp>`, at one of `mailDomains` */
  from: string
  /** MAIL_REPLY_TO, in either form */
  replyTo?: string
}

/** A domain the sites send mail from: one identity in SES per account and Region. */
export interface MailDomain {
  name: string
  /**
   * The Route 53 zone to put its DKIM records in. Omit → the records are stack
   * outputs, to be entered in the domain's DNS by hand.
   */
  hostedZoneId?: string
  /**
   * The identity exists already, made by hand or by another environment of the
   * account, and is left alone.
   */
  existing?: boolean
}

/** Sections computed from `scale`. These are overridable per environment via `overrides`. */
export interface ScaleComputed {
  web: {
    cpu: number // vCPU units (1024 = 1 vCPU)
    memory: number // MB
    minSize: number
    maxSize: number
  }
  /** The web on Lambda Web Functions (`webCompute: 'web-function'`, ADR-068). */
  webFunction: {
    /**
     * The most instances of the web running at once — what AWS calls the
     * endpoint's execution environments (`MaxEnvironments`). Each takes many
     * requests at once and holds its own DB pool of `dbPoolMax` (below). Not
     * small: a fresh instance takes two requests at once and climbs from
     * there, so a tight cap refuses ordinary bursts with 429 (ADR-068 §決定 8).
     */
    maxInstances: number
    /**
     * DB connections each instance may hold: the web's WEB_DB_POOL_MAX here,
     * in place of `dbPool.webMax`. Smaller than on Fargate, because requests
     * spread over instances where a task would queue them on its pool — and
     * `maxInstances` times it is what the shared database must allow.
     */
    dbPoolMax: number
  }
  worker: {
    cpu: number
    memory: number
    minTasks: number
    maxTasks: number
    healthPort: number
  }
  db: {
    engine: DbEngine
    // RDS
    instanceClass?: string
    // Aurora Serverless v2
    minAcu?: number
    maxAcu?: number
    // Common
    multiAz: boolean
    /** Refuses deletion until set false and deployed: `cdk destroy` fails, a replacement orphans the old one */
    deletionProtection: boolean
  }
  opensearch: {
    instanceType: string
    instanceCount: number
    volumeSize: number // GB
    multiAz: boolean
    /** Number of index replicas. Must be < instanceCount. */
    indexReplicas: number
  }
  dbPool: {
    webMax: number
    workerMax: number
  }
  backup: {
    /** S3 versioning (delete/overwrite protection; required for AWS Backup on S3). ADR-037. */
    s3Versioning: boolean
    /** Days to keep noncurrent object versions (bounds versioning storage cost). */
    s3NoncurrentVersionExpirationDays: number
    /** RDS/Aurora automated backup retention = PITR window, days (1–35). */
    dbBackupRetentionDays: number
    /** AWS Backup plan (isolated vault, daily/monthly snapshots). false = disabled.
     *  The vault (kukan-<env>-backup) is RETAINed on disable; delete it manually
     *  once empty before re-enabling (ADR-037). */
    awsBackup: false | { dailyRetentionDays: number; monthlyRetentionMonths: number }
  }
}

/** Recursive partial — used for `overrides` (fine-grained tuning on top of a scale preset). */
export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K]
}

/**
 * One entry per environment in `config/environments.ts` (ADR-031).
 * Only `account` is required (misdeployment guard); other fields fall back to
 * scale defaults / built-in defaults.
 */
export interface EnvironmentConfig {
  /**
   * Target AWS account ID. **Required** — pinning it makes CDK refuse to deploy when the
   * active credentials are for a different account, preventing accidental deploys to the
   * wrong account. Set it equal to your login account for same-account operation.
   */
  account: string
  /** Target region. Omit → ap-northeast-1. */
  region?: string
  scale?: Scale
  dbEngine?: DbEngine
  enableOpenSearch?: boolean
  /**
   * CPU architecture of the web and worker tasks. The images are built for it
   * wherever the deploy runs: the pipeline publishes them on a CodeBuild of the
   * same architecture, and a standalone deploy from a machine of the other one
   * builds the image's own stages under QEMU (Docker Desktop provides it).
   * Omit → arm64 (Graviton, about 20% less per vCPU and GB than x86_64).
   */
  cpuArchitecture?: CpuArchitecture
  /**
   * What the web runs on, for every site of the environment (ADR-068).
   * `web-function` runs it on Lambda Web Functions behind CloudFront, reaching
   * the VPC through a network connector over IPv6 with no NAT: multi-site
   * (`sites`) only, and only where Web Functions exist (not Osaka). Hosts
   * outside the VPC that a site names — OPENAI_BASE_URL, OLLAMA_URL — must
   * then have an IPv6 address. Omit → fargate.
   *
   * Switching a deployed environment takes two deploys either way (see
   * `sharedAlb` / `webFunctionNetwork`).
   */
  webCompute?: WebCompute
  /**
   * The shared ALB and its CloudFront VPC origin, which Fargate sites are
   * reached through (ADR-049). Omit → on for fargate, off for web-function.
   * Set it true for the first deploy of a switch to web-function, while the
   * sites still use it; it cannot be off for fargate. Multi-site only.
   */
  sharedAlb?: boolean
  /**
   * The shared network the Web Function connectors use (ADR-068): IPv6 on
   * the public subnets, the connector security group, the Bedrock Runtime
   * endpoint. Omit → on for web-function, off for fargate. Set it true for
   * the first deploy of a switch back to fargate, while the sites' connectors
   * still use it; it cannot be off for web-function. Multi-site only.
   */
  webFunctionNetwork?: boolean
  /**
   * Certificate authority of the database's server certificate, which the web
   * and worker verify against the RDS CA bundle in their images. Named rather
   * than left to the account's default, which `modify-certificates` can change.
   * Omit → rds-ca-rsa2048-g1, the one offered in every Region (the other two
   * are not, e.g. in Mumbai or Zurich).
   */
  rdsCaCertificate?: RdsCaCertificate
  /**
   * PostgreSQL major version of the database, RDS and Aurora alike. Required:
   * a default would upgrade an environment that left it out the day the default
   * moved, so each environment names its own — 16 for one deployed before the
   * option (they all ran 16), 18 for a new one. Raising it on a deployed
   * environment upgrades the database in place, with downtime; to upgrade by
   * blue/green instead, switch over first and raise it afterwards
   * (docs/specs/jp/phase4-deploy.md). Never lowered: PostgreSQL has no downgrade.
   */
  postgresVersion: PostgresVersion
  /**
   * Full engine version of the database (`<major>.<minor>`, e.g. '18.7'), for
   * an environment whose database runs a minor other than the default one. With
   * the major alone the template names `18`, which RDS and Aurora read as the
   * default minor: after a blue/green switchover onto a newer minor, raising
   * `postgresVersion` would then ask them to go down to it, which fails and
   * rolls back to UPDATE_ROLLBACK_FAILED. Its major must be `postgresVersion`.
   * Not for a new environment: a minor AWS no longer offers fails to create.
   * The automatic minor upgrade stays on; CloudFormation sends the version
   * only when this value changes, so a database moved past it is left alone.
   * Removing it changes the template's version back to the major, which RDS
   * reads as the default minor again: remove it only once
   * `describe-db-engine-versions --default-only` names a minor at or past the
   * one the database runs. Omit → the major alone.
   */
  postgresMinorVersion?: string
  /**
   * Logical replication on the database (`rds.logical_replication`), which a
   * blue/green upgrade needs on the old database. Takes effect at the next
   * reboot. Omit → off: on Aurora it keeps the writer from pausing at 0 ACUs,
   * so turn it off again once the upgrade is done.
   */
  postgresLogicalReplication?: boolean
  /**
   * The domains the sites may send mail from (ADR-083). They belong to the
   * environment, since sites that shared one would each try to create it.
   */
  mailDomains?: MailDomain[]
  // --- Site-scoped fields, enableWaf through timeZone (ADR-041) ---
  // Legacy single-site placement, kept for compatibility: without `sites` they
  // apply to the environment's one site; with `sites` declared they are
  // rejected at synth (validateSites) — declare them per site instead.
  enableWaf?: boolean
  /** Non-empty: omit it to leave the site open (checked again at synth). */
  allowedIpRanges?: [string, ...string[]]
  /**
   * Basic auth edge gate (CF Function), OR-combined with `allowedIpRanges`. Light gate
   * only — credentials are embedded (base64) in the readable CF Function source (ADR-027).
   */
  basicAuth?: { username: string; password: string }
  /**
   * Resolve the domain over IPv6 too (an AAAA alias beside the A). Omit → on,
   * except behind `allowedIpRanges`: there a viewer admitted by its IPv4
   * address would come over IPv6 once its network has it, miss the list and
   * get a 403, which browsers do not retry over IPv4. Set it there only once
   * the list holds the IPv6 prefixes of every place it admits.
   */
  enableIpv6Dns?: boolean
  domainName?: string
  /** Single-site shape only: as SiteConfig.additionalDomainNames. */
  additionalDomainNames?: string[]
  hostedZoneId?: string
  hostedZoneName?: string
  /** IANA zone the web prerenders times in (env `TIME_ZONE`). Omit → Asia/Tokyo. */
  timeZone?: string
  /**
   * Days a deleted dataset or resource stays in the trash before it is purged
   * (TRASH_RETENTION_DAYS, ADR-082). Omit → 30; 0 keeps it for good.
   */
  trashRetentionDays?: number
  /**
   * Days the record of sign-ins is kept (SIGN_IN_LOG_RETENTION_DAYS, ADR-084).
   * Omit → 365; 0 keeps it for good.
   */
  signInLogRetentionDays?: number
  /** Mail through SES (ADR-083). Omit → the site sends none. */
  mail?: MailConfig
  /** Days the audit log is kept (AUDIT_LOG_RETENTION_DAYS, ADR-085). Omit → 1095; 0 = for good. */
  auditLogRetentionDays?: number
  /**
   * Pre-created us-east-1 ACM certificate ARN for CloudFront (ADR-030).
   * Supply this in pipeline mode to avoid cross-region references (which are
   * incompatible with CDK Pipelines). Create it once via a standalone
   * `cdk deploy -c env=<name> <Stage>/KukanGlobalStack`, then paste the ARN here.
   */
  certificateArn?: string
  /** Pre-created us-east-1 WAF WebACL ARN for CloudFront (see `certificateArn`). */
  webAclArn?: string
  /** S3 bucket name. Omit → CDK auto-naming (globally unique). */
  bucketName?: string
  enableGa4DataApi?: boolean
  /**
   * Name the site's URL in the worker's User-Agent (USER_AGENT_URL), so the
   * operators of the servers it fetches from can reach this site. Only for a
   * site anyone may visit and search engines may index; rejected at synth on
   * an edge-gated one.
   */
  nameSiteInUserAgent?: boolean
  /**
   * `<meta name="generator" content="KUKAN">` on the site's pages
   * (GENERATOR_META_ENABLED, ADR-070): the product, never the release. Omit →
   * on; `false` leaves the meta out.
   */
  generatorMeta?: boolean
  /**
   * What draws an Office file's original on the site's resource pages
   * (OFFICE_PREVIEW_VIEWER, ADR-065). Omit → `ibis-office`, in the viewer's
   * browser; `office-online` → Microsoft's Office Online Viewer.
   */
  officePreviewViewer?: OfficePreviewViewer
  /**
   * How the pages' Content-Security-Policy goes out (CSP_MODE, ADR-071). Omit →
   * `enforce`: the policy blocks; `report-only` → the policy is reported, not
   * enforced, beside the enforced `frame-src` and directives the pages have no
   * use for.
   */
  cspMode?: CspMode
  /**
   * `includeSubDomains` on the CloudFront Strict-Transport-Security header
   * (ADR-071). Omit → off: it binds every host under the site's domain to
   * HTTPS, which is the operator's call, not the catalog's.
   */
  hstsIncludeSubDomains?: boolean
  /**
   * Bedrock embedding for semantic search (ADR-034). Omit → enabled with Cohere
   * Embed v4; `false` → AI disabled (AI_TYPE=none). Cohere and Anthropic models
   * need a one-time subscription per AWS account (system admin guide); after
   * that the task-role IAM policy added here is the only access gate.
   * Multi-site environments set the shared default here and adjust it per site
   * (`sites[].bedrock`).
   */
  bedrock?: BedrockConfig | false
  /**
   * Post this environment's deploy outcomes to Slack (ADR-030). Omit → no
   * notification resources are created at all.
   *
   * Pipeline mode only — it reports on the pipeline's executions. The stack
   * creates the secret that holds the webhook; paste the URL into it once and
   * the messages start.
   */
  deployNotification?: boolean
  /** CodeConnections source repository in "owner/repo" form (ADR-030). */
  githubRepo?: string
  /** Branch that deploys this environment (ADR-030). */
  deployBranch?: string
  /**
   * CodeConnections connection ARN for this environment's pipeline, over the
   * top-level `connectionArn` (ADR-074). Its account is where the pipeline is
   * built: a pipeline reads only its own account's connections. Omit → the top-level value.
   */
  connectionArn?: string
  /** Fine-grained overrides of the scale preset. */
  overrides?: DeepPartial<ScaleComputed>
  /**
   * Sites deployed at once after the canary (ADR-041 wave parallelism). The
   * first site always deploys alone; the rest go this many at a time, each
   * wave waiting for the previous one. The connection budget counts this many
   * sites' rolling-update overlap (minSize new tasks each), so a value that
   * does not fit fails synth (size the database up first — see the table in
   * docs/specs phase4-deploy).
   * Omit → 2; set 1 to serialize. Multi-site only.
   */
  deployConcurrency?: number
  /**
   * What synth does when the connection budget's worst case exceeds the
   * shared database's estimated max_connections: `error` (omit) stops it,
   * `warn` only warns. The worst case assumes every web instance and worker
   * task at its maximum at once, which a lightly used environment (a demo)
   * never reaches: `warn` lets it add sites on the measured connections
   * (CloudWatch DatabaseConnections) instead. Where it does reach them,
   * connections past max_connections are refused, so keep `error` there.
   * Multi-site only.
   */
  connectionBudget?: ConnectionBudgetMode
  /**
   * Images kept in the CDK bootstrap container-assets repository (newest
   * first); older ones expire. Environments in one account/region share the
   * repository, so give them the same value. Omit → 100.
   */
  ecrImageRetention?: number
  /**
   * Days CloudFront access logs are kept in each site's log bucket before
   * they expire. Applies to every site of the environment. Omit → 90. They
   * hold viewers' IPs, User-Agents and queries: shorten to fit the site's
   * privacy policy (the WAF's log follows unless set apart, phase4-deploy).
   */
  cdnLogRetentionDays?: number
  /**
   * The environment's WAF WebACL: rate-based rules (block by default) and
   * the log of counted and blocked requests. Applies where the WebACL is
   * created by this environment's global stack; a change to it is a
   * standalone deploy of that stack, which the pipeline never redeploys
   * (ADR-027 supplement). Omit → rules in block mode, logging on.
   */
  waf?: WafConfig
  /**
   * Allow ECS Exec (`aws ecs execute-command`) into the web and worker tasks.
   * A shell there reads the secrets injected as environment variables, and
   * session contents are not logged — CloudTrail records only who opened one,
   * when, and into which task. Turn it on only where operators investigate in
   * place. A deploy changes only the service setting and the task role, not
   * the task definition: tasks running already keep what they started with
   * until replaced (`update-service --force-new-deployment`), while turning
   * it off drops the role's grant and so stops new sessions at once. The
   * default for every site, which `sites[].enableExecuteCommand` overrides.
   * Omit → off.
   */
  enableExecuteCommand?: boolean
  /**
   * Scan registered files for malware with GuardDuty (ADR-088), billed by the
   * file and by the GB. The default for every site, which
   * `sites[].malwareScan` overrides. Omit → off.
   */
  malwareScan?: boolean
  /**
   * Sites hosted by this environment (ADR-041). Presence (non-empty) opts the
   * environment into the SharedStack/SiteStack split; absence keeps the
   * all-in-one KukanStack with unchanged logical IDs. Existing single-site
   * environments migrate blue/green only — never by adding `sites` in place.
   */
  sites?: SiteConfig[]
}

/**
 * One site inside a multi-site environment (ADR-041). Undeclared aspects
 * (scale, dbEngine, enableOpenSearch, …) are shared-box territory and always
 * come from the environment entry.
 */
export interface SiteConfig {
  /**
   * Site key: lowercase alphanumeric, 2–16 chars, no hyphens (used in resource
   * names `kukan-<env>-<site>-*` AND PostgreSQL identifiers `kukan_<site>`).
   */
  name: string
  /**
   * Web image brand (ADR-042): the Docker build arg `KUKAN_BRAND`. Default
   * `'default'` (the `apps/web/brands/default` brand) — omitting it or setting
   * `'default'` are equivalent. Any other value requires a matching
   * `apps/web/brands/<brand>/` (an unknown brand fails the image build).
   */
  brand?: string
  domainName?: string
  /**
   * More names the site answers on beside `domainName`, which stays the one
   * its absolute URLs, canonical links and sign-in use. CloudFront takes them
   * all, and so must the certificate: the one the global stack creates puts
   * them in its SANs (each under `hostedZoneName`), a pasted `certificateArn`
   * must hold them already. Records are made for the names under
   * `hostedZoneName` alone; point the others from their own DNS.
   */
  additionalDomainNames?: string[]
  hostedZoneId?: string
  hostedZoneName?: string
  timeZone?: string
  /** Days in the trash before the purge (TRASH_RETENTION_DAYS, ADR-082). Omit → 30; 0 = never. */
  trashRetentionDays?: number
  /** Days the record of sign-ins is kept (SIGN_IN_LOG_RETENTION_DAYS, ADR-084). Omit → 365; 0 = for good. */
  signInLogRetentionDays?: number
  /** Mail through SES, from one of the environment's `mailDomains` (ADR-083). Omit → none. */
  mail?: MailConfig
  /** Days the audit log is kept (AUDIT_LOG_RETENTION_DAYS, ADR-085). Omit → 1095; 0 = for good. */
  auditLogRetentionDays?: number
  /**
   * Pre-created us-east-1 ACM certificate ARN. Omit in standalone mode to have
   * the environment's KukanGlobalStack create one per site domain; pipeline
   * mode requires the ARN (cross-region references are incompatible with CDK
   * Pipelines — same rule as single-site, ADR-030).
   */
  certificateArn?: string
  /** Pre-created us-east-1 WAF WebACL ARN. May be shared by several sites.
   *  Omit in standalone mode to have KukanGlobalStack create one shared ACL. */
  webAclArn?: string
  enableWaf?: boolean
  /** Non-empty: omit it to leave the site open (checked again at synth). */
  allowedIpRanges?: [string, ...string[]]
  basicAuth?: { username: string; password: string }
  /**
   * Resolve the domain over IPv6 too (an AAAA alias beside the A). Omit → on,
   * except behind `allowedIpRanges`: there a viewer admitted by its IPv4
   * address would come over IPv6 once its network has it, miss the list and
   * get a 403, which browsers do not retry over IPv4. Set it there only once
   * the list holds the IPv6 prefixes of every place it admits.
   */
  enableIpv6Dns?: boolean
  /** S3 bucket name. Omit → CDK auto-naming (globally unique). */
  bucketName?: string
  enableGa4DataApi?: boolean
  /**
   * Name the site's URL in the worker's User-Agent (USER_AGENT_URL), so the
   * operators of the servers it fetches from can reach this site. Only for a
   * site anyone may visit and search engines may index; rejected at synth on
   * an edge-gated one.
   */
  nameSiteInUserAgent?: boolean
  /**
   * `<meta name="generator" content="KUKAN">` on the site's pages
   * (GENERATOR_META_ENABLED, ADR-070): the product, never the release. Omit →
   * on; `false` leaves the meta out.
   */
  generatorMeta?: boolean
  /**
   * What draws an Office file's original on the site's resource pages
   * (OFFICE_PREVIEW_VIEWER, ADR-065). Omit → `ibis-office`, in the viewer's
   * browser; `office-online` → Microsoft's Office Online Viewer.
   */
  officePreviewViewer?: OfficePreviewViewer
  /**
   * How the pages' Content-Security-Policy goes out (CSP_MODE, ADR-071). Omit →
   * `enforce`: the policy blocks; `report-only` → the policy is reported, not
   * enforced, beside the enforced `frame-src` and directives the pages have no
   * use for.
   */
  cspMode?: CspMode
  /**
   * `includeSubDomains` on the CloudFront Strict-Transport-Security header
   * (ADR-071). Omit → off: it binds every host under the site's domain to
   * HTTPS, which is the operator's call, not the catalog's.
   */
  hstsIncludeSubDomains?: boolean
  /**
   * Listener rule priority on the environment's shared ALB (ADR-049). Omit →
   * derived from the site name (a stable hash in 1000–49999), so removing or
   * reordering sites never renumbers the others. Set it (1–999 — the derived
   * band is reserved, so an explicit value can never collide with one) on the
   * site you are adding when validateSites reports a collision, or to pin an
   * order deliberately. Never move a deployed site's value onto another
   * deployed site's: the live rule still holds it and the deploy fails.
   */
  albPriority?: number
  /**
   * ECS Exec into this site's web and worker tasks — only this site's task
   * roles get the exec channel permissions. Omit → the environment's
   * `enableExecuteCommand` (off unless set there).
   */
  enableExecuteCommand?: boolean
  /** Omit → the environment's `malwareScan` (off unless set there). */
  malwareScan?: boolean
  /**
   * Per-site AI on top of the environment's `bedrock`. An object deep-merges
   * onto it (arrays replace, so `completionModels` is given whole or not at
   * all), which is how one site gets a different `summaryModel` — or none, with
   * `summaryModel: undefined` — while the rest keep the environment's.
   * `false` turns AI off for this site alone. Requires the environment to
   * declare `bedrock` (with AI off there, a per-site entry is rejected: there
   * is no allow-list to override, and each site would need its own).
   */
  bedrock?: BedrockConfig | false
  /**
   * Per-site sizing on top of the environment's scale preset. Only the
   * site-owned sections — db/opensearch sizing belongs to the shared boxes.
   * Of `backup`, only the S3 (site bucket) settings are allowed: DB retention
   * and the AWS Backup schedule are environment-level settings (the DB plan
   * lives in the SharedStack, the per-site bucket plans follow the same
   * schedule — ADR-041). Of `worker`, not the health port: the shared
   * security groups open the environment's to the web (ADR-058).
   */
  overrides?: DeepPartial<Pick<ScaleComputed, 'web' | 'webFunction' | 'dbPool'>> & {
    worker?: DeepPartial<Omit<ScaleComputed['worker'], 'healthPort'>>
    backup?: Partial<
      Pick<ScaleComputed['backup'], 's3Versioning' | 's3NoncurrentVersionExpirationDays'>
    >
  }
}

/** Fully-resolved configuration consumed by stacks and constructs. */
export interface KukanConfig extends ScaleComputed {
  scale: Scale
  dbEngine: DbEngine
  enableOpenSearch: boolean
  cpuArchitecture: CpuArchitecture
  webCompute: WebCompute
  /** Whether the shared stack keeps the ALB (resolved from `webCompute`). */
  sharedAlb: boolean
  /** Whether the shared stack keeps the Web Function network (likewise). */
  webFunctionNetwork: boolean
  rdsCaCertificate: RdsCaCertificate
  postgresVersion: PostgresVersion
  postgresMinorVersion?: string
  postgresLogicalReplication: boolean
  enableWaf: boolean
  allowedIpRanges?: string[]
  basicAuth?: { username: string; password: string }
  /** Whether the domain has an AAAA alias beside the A. */
  enableIpv6Dns: boolean
  /** Whether the worker's User-Agent carries the site URL (USER_AGENT_URL). */
  nameSiteInUserAgent: boolean
  /** Whether the pages carry the generator meta (GENERATOR_META_ENABLED). */
  generatorMeta: boolean
  /** What draws an Office file's original (OFFICE_PREVIEW_VIEWER). */
  officePreviewViewer: OfficePreviewViewer
  /** How the pages' CSP goes out (CSP_MODE). */
  cspMode: CspMode
  /** Whether the HSTS header carries includeSubDomains. */
  hstsIncludeSubDomains: boolean
  domainName?: string
  /** More names the site answers on (resolveAdditionalDomainNames); [] when none. */
  additionalDomainNames: string[]
  hostedZoneId?: string
  hostedZoneName?: string
  timeZone?: string
  /** Days in the trash before the purge; 0 = never. */
  trashRetentionDays: number
  /** Days the record of sign-ins is kept; 0 = for good. */
  signInLogRetentionDays: number
  /** undefined → the site sends no mail. `address` is the bare one within `from`. */
  mail?: MailConfig & { address: string }
  /** The domains mail is sent from; [] when none. */
  mailDomains: MailDomain[]
  /** Days the audit log is kept; 0 = for good. */
  auditLogRetentionDays: number
  /** undefined → CDK auto-naming (globally unique). */
  bucketName?: string
  enableGa4DataApi: boolean
  /** undefined → AI disabled. `embeddingModel` / `completionModels` are resolved
   *  (never undefined here). */
  bedrock?: BedrockConfig & { embeddingModel: string; completionModels: string[] }
  /** Images kept in the bootstrap container-assets repository (account/region-wide). */
  ecrImageRetention: number
  /** Days CloudFront access logs are kept (lifecycle expiration on the log bucket). */
  cdnLogRetentionDays: number
  /** Whether the web and worker services allow ECS Exec. */
  enableExecuteCommand: boolean
  /** Whether GuardDuty scans the site's files (MALWARE_SCAN). */
  malwareScan: boolean
}
