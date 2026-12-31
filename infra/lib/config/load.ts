/**
 * Resolving an environment entry into the configuration the stacks consume:
 * environment-level defaults and checks, and loadConfig itself.
 */

import { isIP } from 'node:net'
import type { Construct } from 'constructs'
// Resolves to dist/ — the cdk.json app command builds @kukan/shared first so
// synth works on a clean checkout (the pipeline runs no workspace build)
import { DEFAULT_BEDROCK_COMPLETION_MODEL } from '@kukan/shared/ai'
import {
  CSP_MODES,
  DEFAULT_CSP_MODE,
  auditLogRetentionDaysSchema,
  signInLogRetentionDaysSchema,
  trashRetentionDaysSchema,
  OFFICE_PREVIEW_VIEWERS,
  isTimeZone,
  mailboxSchema,
  type CspMode,
  type OfficePreviewViewer,
} from '@kukan/shared/env'
import { POSTGRES_VERSIONS, RDS_CA_CERTIFICATES, WEB_COMPUTES } from './types.js'
import type {
  BedrockConfig,
  CpuArchitecture,
  DbEngine,
  EnvironmentConfig,
  KukanConfig,
  MailDomain,
  PostgresVersion,
  RdsCaCertificate,
  Scale,
  WafRateLimitMode,
  WebCompute,
} from './types.js'
import { computeScaled } from './scale.js'
import { DOMAIN_NAME, isEdgeGated, resolveAdditionalDomainNames } from './edge.js'
import { pascal } from '../naming.js'

/** Default region when an environment does not specify one. */
export const DEFAULT_REGION = 'ap-northeast-1'

/** Matches the bedrock adapter's default (packages/adapters/ai). Resolved here so
 *  the container env and the IAM model scope always agree. */
export const DEFAULT_BEDROCK_EMBEDDING_MODEL = 'cohere.embed-v4:0'

/** Images kept in the container-assets repository when `ecrImageRetention` is omitted:
 *  roughly two months of daily deploys, and far beyond what running tasks reference. */
export const DEFAULT_ECR_IMAGE_RETENTION = 100

/** Architecture of the web and worker when `cpuArchitecture` is omitted. */
export const DEFAULT_CPU_ARCHITECTURE: CpuArchitecture = 'arm64'

/** CA of the database's server certificate when `rdsCaCertificate` is omitted. */
export const DEFAULT_RDS_CA_CERTIFICATE: RdsCaCertificate = 'rds-ca-rsa2048-g1'

/** Days CloudFront access logs are kept when `cdnLogRetentionDays` is omitted:
 *  long enough to look back on a burst noticed weeks later. */
export const DEFAULT_CDN_LOG_RETENTION_DAYS = 90

/** Seconds a WAF rate-based rule counts over. AWS allows 60, 120, 300 or 600. */
export const WAF_RATE_LIMIT_WINDOW_SEC = 300

/** Requests per window from one IP before the catch-all rate rule matches,
 *  static assets not counted: well above a person reading, below a scraper. */
export const DEFAULT_WAF_RATE_LIMIT = 2000

/** Requests per window from one IP to the sign-in API before its rate rule
 *  matches: a credential-stuffing run, not a forgotten password. */
export const DEFAULT_WAF_AUTH_RATE_LIMIT = 100

/** The least limit AWS accepts on a rate-based rule. */
export const WAF_RATE_LIMIT_MIN = 10

/** The environment's WAF settings with the defaults filled in (see WafConfig). */
export interface ResolvedWafConfig {
  rateLimit: {
    mode: WafRateLimitMode
    limit: number
    authLimit: number
    exemptIpRanges: string[]
  }
  logging: false | { retentionDays: number }
}

/**
 * Validated `waf` (rate rules and logging of the environment's WebACL).
 * Checked at runtime because tsx strips types without type-checking; the
 * exempt ranges must be CIDRs, which is what an IP set holds (a bare address
 * would fail the deploy, after the rest of the stack).
 */
export function resolveWafConfig(
  env: Pick<EnvironmentConfig, 'waf' | 'cdnLogRetentionDays'>
): ResolvedWafConfig {
  const { rateLimit: rate = {}, logging = {} } = env.waf ?? {}
  const mode = rate.mode ?? 'block'
  if (mode !== 'count' && mode !== 'block') {
    throw new Error(`waf.rateLimit.mode must be "count" or "block" (got ${JSON.stringify(mode)})`)
  }
  const exemptIpRanges = rate.exemptIpRanges ?? []
  for (const range of exemptIpRanges) {
    if (typeof range !== 'string' || !isCidr(range)) {
      throw new Error(
        `waf.rateLimit.exemptIpRanges entry ${JSON.stringify(range)} is not a CIDR ` +
          '(e.g. 203.0.113.0/24 or 2001:db8::/32; a single address is /32 or /128)'
      )
    }
  }
  return {
    rateLimit: {
      mode,
      limit: positiveInt(
        'waf.rateLimit.limit',
        rate.limit ?? DEFAULT_WAF_RATE_LIMIT,
        WAF_RATE_LIMIT_MIN
      ),
      authLimit: positiveInt(
        'waf.rateLimit.authLimit',
        rate.authLimit ?? DEFAULT_WAF_AUTH_RATE_LIMIT,
        WAF_RATE_LIMIT_MIN
      ),
      exemptIpRanges,
    },
    logging:
      logging === false
        ? false
        : {
            retentionDays:
              logging.retentionDays !== undefined
                ? positiveInt('waf.logging.retentionDays', logging.retentionDays)
                : resolveCdnLogRetentionDays(env),
          },
  }
}

/** `range` is an address with a prefix length an IP set accepts: /1 up to the
 *  address width — a WAF IP set refuses /0, and the deploy would be where it said so. */
function isCidr(range: string): boolean {
  const [address, prefix, ...rest] = range.split('/')
  if (rest.length > 0 || prefix === undefined || !/^\d+$/.test(prefix)) return false
  const version = isIP(address)
  if (version === 0) return false
  const bits = Number(prefix)
  return bits >= 1 && bits <= (version === 4 ? 32 : 128)
}

/** Resolve completionModels with a fail-fast guard, normalized to match runtime.
 *  The adapter trims+dedupes these IDs before invoking (adapters.ts), so the IAM
 *  scope must too — otherwise a stray-whitespace ID grants one ARN while the call
 *  uses another, failing with IAM denial. An empty list or blank entry grants no
 *  IAM yet the adapter still falls back to a model, so reject it at synth instead.
 *  Omit → default. */
function resolveCompletionModels(models: string[] | undefined): string[] {
  if (models === undefined) return [DEFAULT_BEDROCK_COMPLETION_MODEL]
  const normalized = [...new Set(models.map((m) => m.trim()))]
  if (normalized.length === 0 || normalized.some((m) => !m)) {
    throw new Error(
      'bedrock.completionModels must be a non-empty list of model IDs (omit it to use the default)'
    )
  }
  return normalized
}

/**
 * Validate `summaryModel` against the allow-list, normalized the same way the
 * adapter normalizes it. Outside the list the worker refuses the model at
 * startup and abstracts stay off (ADR-053) — a deploy that looks successful and
 * writes nothing, so reject it at synth instead. Omit → abstracts off.
 */
function resolveSummaryModel(
  model: string | undefined,
  completionModels: string[]
): string | undefined {
  if (model === undefined) return undefined
  const normalized = model.trim()
  if (!completionModels.includes(normalized)) {
    throw new Error(
      `bedrock.summaryModel "${normalized}" is not in bedrock.completionModels ` +
        `(${completionModels.join(', ')}) — that list is the IAM grant, so the worker ` +
        'would refuse the model and leave abstracts off (ADR-053)'
    )
  }
  return normalized
}

/** Model IDs and similarity floor filled in, `false` resolved to AI disabled. */
function resolveBedrock(bedrock: BedrockConfig | false): KukanConfig['bedrock'] {
  if (bedrock === false) return undefined
  const completionModels = resolveCompletionModels(bedrock.completionModels)
  return {
    ...bedrock,
    embeddingModel: bedrock.embeddingModel ?? DEFAULT_BEDROCK_EMBEDDING_MODEL,
    completionModels,
    summaryModel: resolveSummaryModel(bedrock.summaryModel, completionModels),
  }
}

/** `value` checked to be an integer of `min` or more, named `field` in the error. */
export function positiveInt(field: string, value: number, min = 1): number {
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${field} must be an integer of ${min} or more (got ${String(value)})`)
  }
  return value
}

/**
 * A boolean from CDK context: `-c key=false` arrives as the string "false",
 * truthy as it stands, while cdk.json gives a real boolean.
 */
export function contextFlag(key: string, value: unknown): boolean | undefined {
  if (value === undefined || typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error(`-c ${key} must be true or false (got ${JSON.stringify(value)})`)
}

/** Validated `ecrImageRetention` (images kept, ≥ 1). */
export function resolveEcrImageRetention(
  env: Pick<EnvironmentConfig, 'ecrImageRetention'>
): number {
  return positiveInt('ecrImageRetention', env.ecrImageRetention ?? DEFAULT_ECR_IMAGE_RETENTION)
}

/** Validated `cdnLogRetentionDays` (days the CloudFront access logs are kept, ≥ 1). */
export function resolveCdnLogRetentionDays(
  env: Pick<EnvironmentConfig, 'cdnLogRetentionDays'>
): number {
  return positiveInt(
    'cdnLogRetentionDays',
    env.cdnLogRetentionDays ?? DEFAULT_CDN_LOG_RETENTION_DAYS
  )
}

/** What an environment name may be: it becomes OpenSearch role names too. */
const ENVIRONMENT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9-]*$/

/**
 * Environment names that would collide. Their construct ids (`pascal(name)`:
 * the Stage, `Pipeline<Name>`) share one app whatever the account. And the
 * fixed IAM role names they create (ADR-069) are account-wide, so a clash
 * fails the second deploy whatever its region — after it has turned on
 * fine-grained access control, which does not roll back. Refused here
 * instead, along with names the security API refuses.
 */
export function validateEnvironmentNames(environments: Record<string, EnvironmentConfig>): void {
  const ids = new Map<string, string>()
  const seen = new Map<string, string>()
  for (const [name, env] of Object.entries(environments)) {
    if (!ENVIRONMENT_NAME_PATTERN.test(name)) {
      throw new Error(
        `Environment name "${name}" must start with a letter and hold only letters, digits and hyphens`
      )
    }
    const id = pascal(name)
    const sameId = ids.get(id)
    if (sameId) {
      throw new Error(`Environments "${sameId}" and "${name}" would share the construct id "${id}"`)
    }
    ids.set(id, name)
    const base = `kukan-${name.toLowerCase()}`
    const sites = env.sites?.map((site) => `${base}-${site.name}`) ?? [base]
    const roles = [
      `${base}-search-admin`,
      ...sites.flatMap((p) => [`${p}-web-task`, `${p}-worker-task`]),
    ]
    const { account } = resolveEnv(env)
    for (const role of roles) {
      const prior = seen.get(`${account}/${role}`)
      if (prior && prior !== name) {
        throw new Error(
          `Environments "${prior}" and "${name}" would both create the IAM role "${role}" in account ${account}`
        )
      }
      seen.set(`${account}/${role}`, name)
    }
  }
}

/**
 * Environments in one account/region share the bootstrap repository, so their
 * `ecrImageRetention` must agree — otherwise the last deploy silently wins.
 */
export function validateEcrImageRetention(environments: Record<string, EnvironmentConfig>): void {
  const seen = new Map<string, { name: string; keep: number }>()
  for (const [name, env] of Object.entries(environments)) {
    const { account, region } = resolveEnv(env)
    const key = `${account}/${region}`
    const keep = resolveEcrImageRetention(env)
    const prior = seen.get(key)
    if (prior && prior.keep !== keep) {
      throw new Error(
        `ecrImageRetention differs between "${prior.name}" (${prior.keep}) and "${name}" (${keep}), ` +
          `which share the bootstrap ECR repository in ${key}`
      )
    }
    seen.set(key, { name, keep })
  }
}

/**
 * Validated `cpuArchitecture`. Checked at runtime too because tsx strips types
 * without type-checking, and a typo would otherwise fall through to x86_64.
 */
export function resolveCpuArchitecture(
  env: Pick<EnvironmentConfig, 'cpuArchitecture'>
): CpuArchitecture {
  const arch = env.cpuArchitecture ?? DEFAULT_CPU_ARCHITECTURE
  if (arch !== 'x86_64' && arch !== 'arm64') {
    throw new Error(`cpuArchitecture must be "x86_64" or "arm64" (got ${JSON.stringify(arch)})`)
  }
  return arch
}

/** Validated `webCompute`, checked at runtime for the same reason. */
export function resolveWebCompute(env: Pick<EnvironmentConfig, 'webCompute'>): WebCompute {
  const compute = env.webCompute ?? 'fargate'
  if (!WEB_COMPUTES.includes(compute)) {
    throw new Error(
      `webCompute must be one of ${WEB_COMPUTES.join(', ')} (got ${JSON.stringify(compute)})`
    )
  }
  return compute
}

/** The shared part each webCompute's sites need: the ALB, or the connectors' network. */
const SHARED_WEB_PART = {
  fargate: 'sharedAlb',
  'web-function': 'webFunctionNetwork',
} as const satisfies Record<WebCompute, keyof EnvironmentConfig>

/**
 * What the shared stack keeps for the web: the part its webCompute needs, on
 * unless set and never off, and the other off unless set. The other one on
 * (`kept`) is the first deploy of a switch, kept while the sites move.
 */
export function resolveSharedWebInfra(
  env: Pick<EnvironmentConfig, 'sharedAlb' | 'webFunctionNetwork'>,
  webCompute: WebCompute
): { sharedAlb: boolean; webFunctionNetwork: boolean; kept?: string } {
  const needed = SHARED_WEB_PART[webCompute]
  if (env[needed] === false) {
    throw new Error(`${needed} cannot be false with webCompute "${webCompute}": its sites need it`)
  }
  const resolved = {
    sharedAlb: env.sharedAlb ?? false,
    webFunctionNetwork: env.webFunctionNetwork ?? false,
  }
  resolved[needed] = true
  const other = needed === 'sharedAlb' ? 'webFunctionNetwork' : 'sharedAlb'
  return { ...resolved, kept: resolved[other] ? other : undefined }
}

/** Validated `rdsCaCertificate`, checked at runtime for the same reason. */
export function resolveRdsCaCertificate(
  env: Pick<EnvironmentConfig, 'rdsCaCertificate'>
): RdsCaCertificate {
  const ca = env.rdsCaCertificate ?? DEFAULT_RDS_CA_CERTIFICATE
  if (!RDS_CA_CERTIFICATES.includes(ca)) {
    throw new Error(
      `rdsCaCertificate must be one of ${RDS_CA_CERTIFICATES.join(', ')} (got ${JSON.stringify(ca)})`
    )
  }
  return ca
}

/**
 * Validated `postgresVersion`, checked at runtime for the same reason, and
 * required there too: `bin/app.ts` runs without a type check.
 */
export function resolvePostgresVersion(
  env: Partial<Pick<EnvironmentConfig, 'postgresVersion'>>
): PostgresVersion {
  const version = env.postgresVersion
  if (version === undefined) {
    throw new Error(
      "postgresVersion is required: '16' for an environment deployed before the option " +
        "(it runs 16), '18' for a new one. See docs/specs/en/phase4-deploy.md"
    )
  }
  if (!POSTGRES_VERSIONS.includes(version)) {
    throw new Error(
      `postgresVersion must be one of ${POSTGRES_VERSIONS.map((v) => `'${v}'`).join(', ')} ` +
        `(got ${JSON.stringify(version)})`
    )
  }
  return version
}

/**
 * Validated `postgresMinorVersion`: `<major>.<minor>`, its major the
 * environment's `postgresVersion`. A mismatch would name another major than
 * the parameter group's family.
 */
export function resolvePostgresMinorVersion(
  env: Partial<Pick<EnvironmentConfig, 'postgresMinorVersion'>>,
  major: PostgresVersion
): string | undefined {
  const minor = env.postgresMinorVersion
  if (minor === undefined) return undefined
  if (typeof minor !== 'string' || !/^\d+\.\d+$/.test(minor)) {
    throw new Error(
      `postgresMinorVersion must be <major>.<minor>, e.g. '18.7' (got ${JSON.stringify(minor)})`
    )
  }
  if (minor.split('.')[0] !== major) {
    throw new Error(
      `postgresMinorVersion '${minor}' is not a version of postgresVersion '${major}'`
    )
  }
  return minor
}

/**
 * Resolve the AWS environment (account/region) for an environment definition.
 * `account` is mandatory — the explicit account makes CDK reject deploys whose
 * active credentials target a different account (misdeployment guard, ADR-031).
 * Enforced at runtime too because tsx strips types without type-checking.
 */
export function resolveEnv(env: EnvironmentConfig): { account: string; region: string } {
  if (!env.account) {
    throw new Error(
      'EnvironmentConfig.account is required — set the target AWS account ID in ' +
        'config/environments.ts to prevent accidental deploys to the wrong account.'
    )
  }
  return { account: env.account, region: resolveRegion(env) }
}

/** The environment's region, `region` or the default. */
export function resolveRegion(env: Pick<EnvironmentConfig, 'region'>): string {
  return env.region ?? DEFAULT_REGION
}

/** Where one environment's pipeline goes (ADR-074). */
export interface PipelinePlacement {
  /** The account of its connection, which it must be built in. */
  account: string
  connectionArn: string
}

/**
 * An environment's pipeline placement. A connection belongs to one account and
 * a pipeline reads only its own account's, so the connection names the
 * account: the environment's `connectionArn`, else the top level's. The
 * top-level `pipelineAccount`, from before ADR-074, is checked against the
 * top-level connection's account.
 */
export function resolvePipelinePlacement(
  name: string,
  env: Pick<EnvironmentConfig, 'connectionArn'>,
  /** The top level of config/environments.ts. */
  defaults: { connectionArn?: string; pipelineAccount?: string }
): PipelinePlacement {
  const connectionArn = env.connectionArn ?? defaults.connectionArn
  if (!connectionArn) {
    throw new Error(
      `Environment "${name}" has a pipeline but no connectionArn: set it on the environment ` +
        `or export it at the top level of config/environments.ts. See ADR-030.`
    )
  }
  const account = connectionArn.split(':')[4] ?? ''
  if (!/^\d{12}$/.test(account)) {
    throw new Error(`Environment "${name}": "${connectionArn}" is not a CodeConnections ARN.`)
  }
  const declared = env.connectionArn === undefined ? defaults.pipelineAccount : undefined
  if (declared !== undefined && declared !== account) {
    throw new Error(
      `pipelineAccount "${declared}" is not the account of connectionArn "${connectionArn}", ` +
        `"${account}". A pipeline is built in its connection's account, so pipelineAccount ` +
        `is no longer needed — drop it, or correct it. See ADR-074.`
    )
  }
  return { account, connectionArn }
}

/**
 * The pipelines a synth builds, `here`: those in the active credentials'
 * account, so a pipeline's self-mutation, synthesized in its own account,
 * builds only the pipelines that live there. A synth that would build none of
 * them is refused — the misdeployment guard (ADR-031).
 */
export function pipelinesInAccount<T extends { placement: PipelinePlacement }>(
  pipelines: T[],
  credentialsAccount: string
): { here: T[]; elsewhere: T[] } {
  const isHere = (p: T) => p.placement.account === credentialsAccount
  const here = pipelines.filter(isHere)
  if (pipelines.length > 0 && here.length === 0) {
    const accounts = [...new Set(pipelines.map((p) => p.placement.account))].join(', ')
    throw new Error(
      `Pipeline account mismatch: config/environments.ts puts the pipelines in ${accounts} ` +
        `(the accounts of their connections) but the active credentials are for ` +
        `"${credentialsAccount}". Switch credentials.`
    )
  }
  return { here, elsewhere: pipelines.filter((p) => !isHere(p)) }
}

/** Validated `mailDomains`: names lowercased, each once ([] when omitted). */
function resolveMailDomains(env: Partial<EnvironmentConfig>): MailDomain[] {
  const domains = (env.mailDomains ?? []).map((d) => ({ ...d, name: d.name.toLowerCase() }))
  const seen = new Set<string>()
  for (const { name, hostedZoneId, existing } of domains) {
    if (!DOMAIN_NAME.test(name)) {
      throw new Error(`mailDomains: "${name}" is not a domain name`)
    }
    if (seen.has(name)) throw new Error(`mailDomains lists "${name}" twice`)
    seen.add(name)
    if (existing && hostedZoneId) {
      throw new Error(
        `mailDomains: "${name}" is existing, so its records are not made here — drop hostedZoneId`
      )
    }
  }
  return domains
}

/** Validated `mail`, whose sender must be at one of the environment's domains. */
function resolveMail(mail: EnvironmentConfig['mail'], domains: MailDomain[]): KukanConfig['mail'] {
  if (!mail) return undefined
  const read = (key: 'from' | 'replyTo', value: string) => {
    const mailbox = mailboxSchema.safeParse(value)
    if (!mailbox.success) {
      throw new Error(`mail.${key} "${value}" must be \`address\` or \`Name <address>\``)
    }
    return mailbox.data.address
  }
  const address = read('from', mail.from)
  if (mail.replyTo !== undefined) read('replyTo', mail.replyTo)
  // A subdomain of a verified domain can send too, but the domain is asked for
  // by its own name so that a typo stops here rather than in SES
  const domain = address.slice(address.lastIndexOf('@') + 1)
  if (!domains.some(({ name }) => name === domain)) {
    throw new Error(
      `mail.from is at "${domain}", which the environment's mailDomains does not list (ADR-083)`
    )
  }
  return { ...mail, address }
}

/**
 * Resolve the effective configuration.
 * Precedence: CLI `-c` context > environment entry > scale defaults > built-in defaults.
 * `ignoreContext` lists keys the `-c` channel must NOT override — site stacks
 * pass the site-scoped fields, otherwise one `-c domainName=…` would stamp the
 * same domain/bucket/edge-gate onto every site (ADR-041).
 */
export function loadConfig(
  scope: Construct,
  env: Partial<EnvironmentConfig> = {},
  ignoreContext: readonly string[] = []
): KukanConfig {
  const ctx = <T>(key: string): T | undefined =>
    ignoreContext.includes(key) ? undefined : (scope.node.tryGetContext(key) as T | undefined)
  const flag = (key: string): boolean | undefined => contextFlag(key, ctx<unknown>(key))

  const scale = ctx<Scale>('scale') ?? env.scale ?? 'small'
  const enableOpenSearch = flag('enableOpenSearch') ?? env.enableOpenSearch ?? true
  // env-only (no ctx): the pipeline picks its asset-publishing CodeBuild from
  // the entry, which a -c on a standalone deploy cannot reach
  const cpuArchitecture = resolveCpuArchitecture(env)
  // env-only (no ctx): the shared stack and the pipeline's synth step are
  // built for it too, and neither sees a -c
  const webCompute = resolveWebCompute(env)
  // The all-in-one shape has its own ALB and neither shared part
  const { sharedAlb, webFunctionNetwork } = env.sites?.length
    ? resolveSharedWebInfra(env, webCompute)
    : { sharedAlb: false, webFunctionNetwork: false }
  // env-only (no ctx): the database is shared by every site in the environment
  const rdsCaCertificate = resolveRdsCaCertificate(env)
  // env-only (no ctx): a -c would upgrade the database for one deploy and
  // leave the entry naming the old version
  const postgresVersion = resolvePostgresVersion(env)
  // env-only (no ctx), as postgresVersion
  const postgresMinorVersion = resolvePostgresMinorVersion(env, postgresVersion)
  const postgresLogicalReplication = env.postgresLogicalReplication ?? false
  const allowedIpRanges = ctx<string[]>('allowedIpRanges') ?? env.allowedIpRanges
  // Read as written, an empty allowlist admits nobody; the viewer-request
  // function reads it as no gate at all. Neither can be what was meant.
  if (allowedIpRanges?.length === 0) {
    throw new Error(
      'allowedIpRanges is empty — omit it to leave the site open, or list the ranges to admit'
    )
  }
  // env-only (no ctx): a credential must not live in committed cdk.json / shell history.
  const basicAuth = env.basicAuth
  // WAF provides managed rules on CloudFront scope (ADR-027). The edge gate (IP allowlist
  // and/or Basic auth) is handled by a CloudFront Function, so WAF defaults OFF when either
  // is set (saves ~$9/month).
  const enableWafExplicit = flag('enableWaf') ?? env.enableWaf
  const edgeGated = isEdgeGated({ allowedIpRanges, basicAuth })
  const enableWaf = enableWafExplicit ?? !edgeGated
  // Off behind an IP allowlist unless asked: see EnvironmentConfig.enableIpv6Dns
  const enableIpv6Dns = flag('enableIpv6Dns') ?? env.enableIpv6Dns ?? !allowedIpRanges
  // Asked for, not inferred: whether a site is meant to be found is the
  // operator's call. Behind an edge gate it cannot be, whatever was asked.
  const nameSiteInUserAgent = flag('nameSiteInUserAgent') ?? env.nameSiteInUserAgent ?? false
  if (nameSiteInUserAgent && edgeGated) {
    throw new Error(
      'nameSiteInUserAgent is set on an edge-gated site — the worker would hand out ' +
        'an address the gate keeps from the public; drop one of the two'
    )
  }
  const generatorMeta = flag('generatorMeta') ?? env.generatorMeta ?? true
  const officePreviewViewer =
    ctx<OfficePreviewViewer>('officePreviewViewer') ?? env.officePreviewViewer ?? 'ibis-office'
  if (!OFFICE_PREVIEW_VIEWERS.includes(officePreviewViewer)) {
    throw new Error(
      `officePreviewViewer "${officePreviewViewer}" is not one of ${OFFICE_PREVIEW_VIEWERS.join(', ')}`
    )
  }
  const cspMode = ctx<CspMode>('cspMode') ?? env.cspMode ?? DEFAULT_CSP_MODE
  if (!CSP_MODES.includes(cspMode)) {
    throw new Error(`cspMode "${cspMode}" is not one of ${CSP_MODES.join(', ')}`)
  }
  const hstsIncludeSubDomains = flag('hstsIncludeSubDomains') ?? env.hstsIncludeSubDomains ?? false
  const domainName = ctx<string>('domainName') ?? env.domainName
  const hostedZoneId = ctx<string>('hostedZoneId') ?? env.hostedZoneId
  const hostedZoneName = ctx<string>('hostedZoneName') ?? env.hostedZoneName
  // No ctx: a list, and the certificate's SANs follow it
  const additionalDomainNames = resolveAdditionalDomainNames(
    {
      domainName,
      additionalDomainNames: env.additionalDomainNames,
      certificateArn: env.certificateArn,
      hostedZoneName,
    },
    'Environment'
  )
  // undefined → CDK auto-naming (globally unique). ADR-031.
  const bucketName = ctx<string>('bucketName') ?? env.bucketName
  const enableGa4DataApi = flag('enableGa4DataApi') ?? env.enableGa4DataApi ?? false
  // env-only (no ctx): shared by every environment in the account/region and
  // checked for agreement across environments.ts (validateEcrImageRetention).
  const ecrImageRetention = resolveEcrImageRetention(env)
  // env-only (no ctx): applies to every site's log bucket
  const cdnLogRetentionDays = resolveCdnLogRetentionDays(env)
  // No ctx: the pipeline never sees a -c, so a shell into the tasks stays
  // visible in the committed entry rather than one deploy's flags
  const enableExecuteCommand = env.enableExecuteCommand ?? false
  // No ctx: it adds a billed AWS service, so it stays in the committed entry
  const malwareScan = env.malwareScan ?? false
  // env-only (no ctx): structured value, awkward to pass via -c. Default ON —
  // hybrid search is the flagship behaviour and its costs are usage-based.
  const bedrock = resolveBedrock(env.bedrock ?? {})
  // The connectors reach Bedrock through an interface endpoint in the VPC,
  // which serves its own Region only (ADR-068 §決定 2)
  const region = resolveRegion(env)
  if (webCompute === 'web-function' && bedrock?.region && bedrock.region !== region) {
    throw new Error(
      `bedrock.region "${bedrock.region}" is not the environment's region (${region}) — ` +
        'a Web Function reaches Bedrock only in its own region; omit bedrock.region'
    )
  }

  const computed = computeScaled(scale, ctx<DbEngine>('dbEngine') ?? env.dbEngine, env.overrides)
  const { db } = computed

  // --- Consistency checks (catch broken override combinations at synth time) ---
  if (computed.opensearch.indexReplicas >= computed.opensearch.instanceCount) {
    throw new Error(
      `opensearch.indexReplicas (${computed.opensearch.indexReplicas}) must be < instanceCount (${computed.opensearch.instanceCount})`
    )
  }
  if (db.engine === 'aurora' && db.minAcu != null && db.maxAcu != null && db.minAcu > db.maxAcu) {
    throw new Error(`db.minAcu (${db.minAcu}) must be <= db.maxAcu (${db.maxAcu})`)
  }
  const { backup } = computed
  if (backup.dbBackupRetentionDays < 1 || backup.dbBackupRetentionDays > 35) {
    throw new Error(
      `backup.dbBackupRetentionDays (${backup.dbBackupRetentionDays}) must be 1–35 (RDS/Aurora limit)`
    )
  }
  // AWS Backup for S3 depends on bucket versioning — reject instead of silently forcing it on.
  if (backup.awsBackup && !backup.s3Versioning) {
    throw new Error('backup.awsBackup requires backup.s3Versioning: true (ADR-037)')
  }
  if (backup.awsBackup && backup.awsBackup.dailyRetentionDays < 1) {
    throw new Error('backup.awsBackup.dailyRetentionDays must be >= 1')
  }

  const timeZone = ctx<string>('timeZone') ?? env.timeZone
  // The web validates TIME_ZONE too, but only where it renders: a typo caught
  // here stops the deploy instead of every page after it.
  if (timeZone !== undefined && !isTimeZone(timeZone)) {
    throw new Error(`timeZone "${timeZone}" is not an IANA time zone name (e.g. Asia/Tokyo, UTC)`)
  }

  const trash = trashRetentionDaysSchema.safeParse(
    ctx<number>('trashRetentionDays') ?? env.trashRetentionDays
  )
  if (!trash.success) {
    throw new Error('trashRetentionDays must be a whole number of days, 0 or more')
  }
  const signInLog = signInLogRetentionDaysSchema.safeParse(
    ctx<number>('signInLogRetentionDays') ?? env.signInLogRetentionDays
  )
  if (!signInLog.success) {
    throw new Error('signInLogRetentionDays must be a whole number of days, 0 or more')
  }
  const auditLog = auditLogRetentionDaysSchema.safeParse(
    ctx<number>('auditLogRetentionDays') ?? env.auditLogRetentionDays
  )
  if (!auditLog.success) {
    throw new Error('auditLogRetentionDays must be a whole number of days, 0 or more')
  }

  // env-only (no ctx), both: a -c would send mail for one deploy
  const mailDomains = resolveMailDomains(env)
  const mail = resolveMail(env.mail, mailDomains)

  return {
    scale,
    dbEngine: db.engine,
    enableOpenSearch,
    cpuArchitecture,
    webCompute,
    sharedAlb,
    webFunctionNetwork,
    rdsCaCertificate,
    postgresVersion,
    ...(postgresMinorVersion && { postgresMinorVersion }),
    postgresLogicalReplication,
    enableWaf,
    allowedIpRanges,
    basicAuth,
    enableIpv6Dns,
    nameSiteInUserAgent,
    generatorMeta,
    officePreviewViewer,
    cspMode,
    hstsIncludeSubDomains,
    domainName,
    additionalDomainNames,
    timeZone,
    trashRetentionDays: trash.data,
    signInLogRetentionDays: signInLog.data,
    mail,
    mailDomains,
    auditLogRetentionDays: auditLog.data,
    hostedZoneId,
    hostedZoneName,
    bucketName,
    enableGa4DataApi,
    bedrock,
    ecrImageRetention,
    cdnLogRetentionDays,
    enableExecuteCommand,
    malwareScan,
    ...computed,
  }
}
