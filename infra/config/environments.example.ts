/**
 * KUKAN environment definitions (EXAMPLE / committed template — ADR-031).
 *
 * Copy this file to `environments.ts` and edit it for your fork:
 *
 *   cp infra/config/environments.example.ts infra/config/environments.ts
 *
 * Forks commit their `environments.ts`; upstream does not — this example is the
 * fallback. On a fresh upstream checkout: `pnpm typecheck` works unconditionally;
 * a standalone `cdk synth -c env=<name>` additionally needs AWS credentials (to resolve
 * context lookups) or a committed `cdk.context.json`. A pipeline-mode synth (no `-c env`)
 * also needs your own `connectionArn`: the placeholder's account (000000000000) is where
 * the pipelines would be, so it stops with a pipeline account mismatch (ADR-074).
 *
 * Same-account vs separate-account is chosen purely here:
 *   - the same `account` on every env → same-account operation
 *   - a different `account` per env    → separate-account operation
 *   - `connectionArn` (below)          → its account is where the pipelines themselves are
 *                                        built (per env too, ADR-074)
 * Separate accounts are RECOMMENDED for prd (isolation, blast radius, billing,
 * IAM boundary — ADR-031). Same-account is fully supported for evaluation / small
 * / cost-conscious setups, with one caveat: deploying the same commit to two envs
 * in one account near-simultaneously can hit an ECR asset-tag push conflict
 * (transient and retry-safe — see docs/specs/en/phase4-deploy.md).
 *
 * An environment name is unique within its AWS account, across regions too:
 * it names IAM roles (the task roles, the search master role), and IAM names
 * are account-wide. A second deploy under a name already used fails on them.
 *
 * This example presents the multi-site shape only (ADR-041): every environment
 * declares `sites`, starting with a single entry, because `sites` cannot be
 * added to an already-deployed single-site environment later (that path is a
 * blue/green migration). An environment without `sites` still synthesizes the
 * classic all-in-one single-site stack — the site-scoped fields below then
 * live on the environment entry (see docs/specs/en/phase4-deploy.md).
 *
 * Where each field goes:
 *   - Environment entry ONLY (the shared boxes + CI/CD):
 *       account, region, scale, dbEngine, postgresVersion, postgresMinorVersion,
 *       postgresLogicalReplication, enableOpenSearch, cpuArchitecture, rdsCaCertificate, bedrock,
 *       waf, mailDomains, githubRepo, deployBranch
 *   - Site entries ONLY (rejected on the environment entry):
 *       name, brand, domainName, hostedZoneId, hostedZoneName, certificateArn,
 *       webAclArn, enableWaf, allowedIpRanges, basicAuth, enableIpv6Dns,
 *       bucketName, enableGa4DataApi, nameSiteInUserAgent, generatorMeta,
 *       officePreviewViewer, cspMode, hstsIncludeSubDomains, timeZone,
 *       trashRetentionDays, signInLogRetentionDays, auditLogRetentionDays, mail
 *       (the type still accepts these on the environment entry, but ONLY as
 *       the legacy single-site shape without `sites`. Mixing the shapes —
 *       `sites` plus env-level site fields — is invalid and rejected at synth)
 *   - BOTH: `enableExecuteCommand`, `malwareScan` — the environment value is every site's
 *     default, and a site entry's value wins.
 *   - BOTH: `overrides` — the environment level tunes every section (including
 *     the shared db/opensearch and the backup schedule); a site may only tune
 *     its own sections (web / webFunction / worker / dbPool / backup S3 settings), deep-merged
 *     on top of the environment's.
 *
 * Custom domain / WAF in PIPELINE mode (ADR-030):
 *   CDK Pipelines is incompatible with cross-region references, so the us-east-1
 *   ACM certificates and WAF WebACL cannot be created inside the pipeline
 *   (standalone deploys auto-create the missing ones). Create them once via a
 *   standalone deploy, then paste the ARNs into the site entries:
 *     npx cdk deploy -c env=prd Prd/KukanGlobalStack
 *   WAF defaults ON (secure by default, ADR-027); set `enableWaf: false` or
 *   supply `webAclArn` per site to use pipeline mode.
 */

import type { EnvironmentConfig } from '../lib/config.js'

/**
 * CodeConnections connection ARN (ADR-030).
 * Create the connection once in the AWS console (approve the GitHub App "AWS Connector")
 * and paste its ARN here. An environment whose pipeline is in another account sets
 * its own `connectionArn` (a connection belongs to one account, ADR-074).
 */
export const connectionArn =
  'arn:aws:codeconnections:ap-northeast-1:000000000000:connection/REPLACE_ME'

// No `pipelineAccount` export any more (ADR-074): each environment has a pipeline stack
// of its own (`KukanPipeline-<Env>`), built in the account of the connection it reads, and
// a synth builds only the pipelines in the active credentials' account. One still exported
// from before is checked against the top-level connection's account. Setup for pipelines
// in their own account: docs/specs/en/phase4-deploy.md.

// IMPORTANT: every entry here becomes its own environment — in pipeline mode each one
// gets its own CodePipeline and is deployed (on its `deployBranch`). Keep only the
// environments you actually want. For a single environment, delete the others (e.g.
// remove `dev` and keep only `prd`).
export const environments = {
  // `dev` below documents every available field (optional ones commented out).
  dev: {
    // --- Target AWS environment ---
    account: '000000000000', // REQUIRED: target AWS account ID (misdeployment guard — CDK
    //                          refuses to deploy if your credentials are for another account)
    // region: 'ap-northeast-1', // omit → ap-northeast-1

    // --- Sizing (the shared boxes) ---
    scale: 'small', // 'small' | 'medium' | 'large'
    // dbEngine: 'rds', // omit → scale default (small=rds, medium/large=aurora)
    postgresVersion: '18', // REQUIRED: '16' | '18' — the database's PostgreSQL major; '16' for an environment
    //                        created before the option (it runs 16). Raising it upgrades in place (with
    //                        downtime); see docs/specs/en/phase4-deploy.md for blue/green
    // postgresMinorVersion: '18.7', // only after a blue/green switchover onto a minor newer than the
    //                                // default; never on a new environment (docs/specs/en/phase4-deploy.md)
    // postgresLogicalReplication: true, // only while upgrading by blue/green (takes a reboot); it keeps
    //                                   // an Aurora writer from pausing at 0 ACUs
    // enableOpenSearch: true, // false → PostgreSQL full-text fallback
    // cpuArchitecture: 'arm64', // 'arm64' | 'x86_64' — web/worker tasks; omit → arm64 (Graviton)
    // webCompute: 'fargate', // 'fargate' | 'web-function' (ADR-068; a future release
    //                           makes it the default): the web on Lambda Web Functions — needs `sites`,
    //                           a domainName per site and a region Web Functions run in; the pipeline's
    //                           synth then builds the zip (Docker)
    // sharedAlb: true, // keep the shared ALB; omit → on for fargate, off for web-function. Set it only for
    //                  // the first of the two deploys that move an environment to web-function
    // webFunctionNetwork: true, // likewise the Web Function network, for the first deploy back to fargate
    // rdsCaCertificate: 'rds-ca-rsa2048-g1', // CA of the DB's server certificate; omit → rds-ca-rsa2048-g1
    // deployConcurrency: 1, // sites deployed at once after the canary; omit → 2, 1 = serial (ADR-041)
    // connectionBudget: 'warn', // a worst case over the DB's max_connections only warns; omit → 'error'.
    //                           // For lightly used environments: watch DatabaseConnections instead
    // ecrImageRetention: 100, // images kept in the bootstrap ECR repository; omit → 100
    // cdnLogRetentionDays: 90, // days CloudFront access logs are kept (every site); omit → 90

    // --- WAF beyond the managed rules (the WebACL the sites share; ADR-027 supplement) ---
    // Two rate-based rules count requests per IP over 5 minutes: all requests except
    // the cached static assets, and the sign-in API, and answer 429 over the limit.
    // A shared exit (an office NAT, an isolated-browsing gateway) puts many people
    // behind one address: put it in exemptIpRanges, or set mode 'count' and read the
    // counts (CloudWatch kukan-waf-rate-all / kukan-waf-rate-auth, the S3 log) before
    // blocking. Applies where this environment's global stack creates the WebACL;
    // after a change, redeploy that stack standalone (the pipeline never does — see
    // the header).
    // waf: {
    //   rateLimit: {
    //     mode: 'count', // 'block' (omit) answers the IPs over the limit 429; 'count' only records them
    //     limit: 2000, // requests per 5 minutes from one IP, static assets not counted; omit → 2000 (min 10)
    //     authLimit: 100, // requests per 5 minutes from one IP to /api/auth/; omit → 100 (min 10)
    //     exemptIpRanges: ['203.0.113.0/24', '2001:db8::/32'], // CIDRs never counted (an office exit)
    //   },
    //   // The log of counted and blocked requests (not the allowed ones — those are in the
    //   // CloudFront access log), cookies redacted, in an S3 bucket beside the WebACL:
    //   logging: { retentionDays: 90 }, // omit → on, kept cdnLogRetentionDays; `false` → off
    // },

    // --- Fine-tuning (deep-merged onto the scale preset, then under each site's overrides) ---
    // overrides: {
    //   // Scaling
    //   web: { maxSize: 5 },
    //   // webCompute 'web-function' only: instances at once, and each one's DB pool
    //   // (small 4 × 2 / medium 10 × 5 / large 20 × 10)
    //   webFunction: { maxInstances: 4, dbPoolMax: 2 },
    //   opensearch: { instanceCount: 2, indexReplicas: 1 },
    //   // The database refuses deletion unless this is false (deployed first): an
    //   // environment made to be torn down with `cdk destroy` turns it off
    //   db: { deletionProtection: false },
    //   // Backup (ADR-037). Presets: small = 7-day DB retention only; medium adds
    //   // S3 versioning + 14 days; large = 35 days + AWS Backup (daily 35d + monthly 12mo).
    //   // The DB plan runs once in the SharedStack, bucket plans per site (ADR-041)
    //   backup: {
    //     s3Versioning: true, // required when awsBackup is set
    //     dbBackupRetentionDays: 35, // PITR window, days (1–35)
    //     awsBackup: { dailyRetentionDays: 35, monthlyRetentionMonths: 12 }, // isolated vault
    //   },
    // },

    // --- AI (Bedrock: semantic search ADR-034, metadata suggestions ADR-040,
    //     resource abstracts ADR-053) ---
    // On unless opted out. The defaults are Marketplace models and need a one-time
    // step per AWS account, before the first deploy (system admin guide):
    // - Cohere Embed v4 (embedding): an admin invokes it once to subscribe:
    //     aws bedrock-runtime invoke-model --region ap-northeast-1 \
    //       --model-id cohere.embed-v4:0 --content-type application/json \
    //       --body '{"texts":["test"],"input_type":"search_document"}' /dev/stdout
    // - Claude Haiku 5.5 (completion): submit the Anthropic use-case form in the
    //   Bedrock console and subscribe through Marketplace.
    // Amazon models (Titan, Nova) work on first invocation.
    // `bedrock: false` opts out (AI_TYPE=none).
    // One `bedrock` object with the fields you want to override:
    // bedrock: {
    //   vectorMinSimilarity: 0.2, // similarity floor override — omit → model default (Titan 0.15 / Cohere 0.3, ADR-034)
    //   // Embedding model. Omit → Cohere Embed v4. Titan v2 needs no subscription but
    //   // finds less in Japanese (measured nDCG 84 vs Cohere 87, ADR-034). After
    //   // changing it, regenerate the embeddings from the admin screen:
    //   embeddingModel: 'amazon.titan-embed-text-v2:0',
    //   // AI-suggestion completion models (ADR-040): the task role is granted InvokeModel
    //   // on exactly these and they become the admin model-picker options. The first
    //   // entry is the provider default. Omit → the default jp. Claude Haiku 5.5 profile
    //   // only. Use region-appropriate profiles (jp.* stays in Japan):
    //   completionModels: ['jp.anthropic.claude-haiku-5-5', 'jp.anthropic.claude-sonnet-5-5'],
    //   // Model that writes the AI resource abstracts (ADR-053). Omit → no abstracts
    //   // and nothing billed for them; it must be one of completionModels above
    //   // (that list is the IAM grant). Nova cannot write them; Claude Haiku 5.5
    //   // wrote them better than Sonnet 4.6 at a thirtieth of the cost (ADR-053
    //   // appendix 20):
    //   summaryModel: 'jp.anthropic.claude-haiku-5-5',
    // },
    // Sites adjust this per site — see sites[].bedrock below.

    // --- Mail (Amazon SES, ADR-083; docs/specs/en/phase4-deploy.md) ---
    // The domains the sites may send mail from. Each becomes one SES identity here, its
    // DKIM records put in hostedZoneId's zone, or given as stack outputs without one.
    // SES holds a domain once per account and Region: where another environment (or
    // someone by hand) has made it, mark it existing. Each site then names its sender
    // (sites[].mail). Until AWS grants production access, only verified recipients get mail.
    // mailDomains: [
    //   { name: 'example.com', hostedZoneId: 'Z0123456789' },
    //   { name: 'example.jp', existing: true },
    // ],

    // --- CI/CD (pipeline mode) ---
    githubRepo: 'kukan-project/your-repo', // CodeConnections source repo (owner/repo)
    deployBranch: 'develop', // branch that deploys this env
    // connectionArn: 'arn:aws:codeconnections:...', // this env's pipeline in that connection's
    //                                                  account, over the top level's (ADR-074)
    // Post deploy outcomes (success and failure) to Slack — the stack creates the
    // secret, the ARN is a stack output, paste the webhook URL into it once:
    // deployNotification: true,

    // --- Sites (ADR-041): resources kukan-dev-<site>-*, database kukan_<site> ---
    sites: [
      {
        name: 'main', // ^[a-z][a-z0-9]{1,15}$ (used in resource names AND PostgreSQL identifiers)

        // --- Security (edge gate, per site) ---
        enableWaf: false, // omit → ON unless allowedIpRanges or basicAuth is set (ADR-027)
        // allowedIpRanges: ['203.0.113.0/24', '2001:db8::/32'],
        // Basic auth gate, OR-combined with allowedIpRanges (light gate only — ADR-027):
        // basicAuth: { username: 'preview', password: 'change-me' },
        // enableIpv6Dns: false, // AAAA alias; omit → on (off when allowedIpRanges is set)

        // --- Custom domain (standalone: cert auto-created from the hosted zone;
        //     pipeline: paste the us-east-1 ARNs — see the header) ---
        // domainName: 'dev.example.com',
        // additionalDomainNames: ['www.example.com'], // more names it answers on; the cert must hold them
        // hostedZoneId: 'Z0123456789',
        // hostedZoneName: 'example.com',
        // certificateArn: 'arn:aws:acm:us-east-1:000000000000:certificate/...',
        // webAclArn: 'arn:aws:wafv2:us-east-1:000000000000:global/webacl/...', // sharable across sites

        // --- Misc ---
        // brand: 'my-brand', // web image brand; unset → apps/web/brands/default (a named brand needs apps/web/brands/my-brand/, ADR-042)
        // albPriority: 10, // shared-ALB rule priority (1–999); omit → derived from the site name, set only on a reported collision (ADR-049)
        // bucketName: 'my-resource-bucket', // omit → CDK auto-naming (globally unique)
        // enableGa4DataApi: false,
        // nameSiteInUserAgent: true, // worker's User-Agent carries this site's URL; public, indexable sites only
        // generatorMeta: false, // leave out <meta name="generator" content="KUKAN">; omit → on (never the version, ADR-070)
        // officePreviewViewer: 'office-online', // Office originals in Microsoft's viewer; omit → ibisOffice in the browser (ADR-065)
        // cspMode: 'report-only', // pages' Content-Security-Policy only reports to the console; omit → enforce (CSP_MODE, ADR-071)
        // hstsIncludeSubDomains: true, // Strict-Transport-Security binds every host under the domain too; omit → this host only (ADR-071)
        // ECS Exec into this site's web and worker (only its task roles get the grant); off by
        // default because a shell reads the injected secrets and sessions are not logged.
        // Set on the environment entry instead to make it every site's default:
        // enableExecuteCommand: true,
        // Scan registered files for malware with GuardDuty (ADR-088), billed by the file and
        // by the GB; an upload cannot be downloaded until its scan ends, seconds as a rule.
        // Omit → off:
        // malwareScan: true,
        // timeZone: 'Asia/Tokyo', // IANA zone times are prerendered in (env TIME_ZONE); omit → Asia/Tokyo
        // trashRetentionDays: 30, // days a deleted dataset or resource stays in the trash before it is purged; 0 = for good (TRASH_RETENTION_DAYS, ADR-082)
        // signInLogRetentionDays: 365, // days the record of sign-ins is kept; 0 = for good (SIGN_IN_LOG_RETENTION_DAYS, ADR-084)
        // mail: { from: 'Open Data Catalog <noreply@example.com>', replyTo: 'opendata@example.com' }, // at one of
        //                          // mailDomains above; omit → the site sends no mail (MAIL_FROM, MAIL_REPLY_TO, ADR-083)
        // auditLogRetentionDays: 1095, // days the audit log is kept; 0 = for good (AUDIT_LOG_RETENTION_DAYS, ADR-085)
        // overrides: { web: { maxSize: 2 }, dbPool: { webMax: 5 } }, // site-owned sections only
        // Per-site AI over the environment's `bedrock` above: an object deep-merges
        // (arrays replace, so completionModels is given whole), `false` turns AI off
        // for this site alone. Requires the environment to declare `bedrock`.
        // bedrock: { summaryModel: 'jp.anthropic.claude-sonnet-5-5' }, // another abstract model here
        // bedrock: { summaryModel: undefined }, // no abstracts for this site
        // bedrock: false, // no AI at all for this site
      },
    ],
  },

  // `prd` shows a typical production environment. Add sites as they onboard —
  // the first site is the deploy canary, the rest deploy `deployConcurrency` at a
  // time (omit → 2; a standalone `cdk deploy` needs `--concurrency` for that),
  // and only sites whose image content changed actually roll.
  prd: {
    account: '000000000000', // REQUIRED: target AWS account ID (misdeployment guard)
    scale: 'large',
    postgresVersion: '18', // see the dev entry
    githubRepo: 'kukan-project/your-repo',
    deployBranch: 'main',
    // overrides: { web: { maxSize: 20 }, opensearch: { instanceCount: 3, indexReplicas: 2 } },
    sites: [
      { name: 'main', enableWaf: false }, // pipeline mode: WAF on needs a pasted webAclArn
      // {
      //   name: 'citya',
      //   domainName: 'catalog.city-a.example.jp',
      //   hostedZoneId: 'Z0123456789',
      //   hostedZoneName: 'city-a.example.jp',
      //   enableIpv6Dns: false, // AAAA alias; omit → on (off when allowedIpRanges is set)
      //   certificateArn: 'arn:aws:acm:us-east-1:000000000000:certificate/...', // pipeline only
      //   webAclArn: 'arn:aws:wafv2:us-east-1:000000000000:global/webacl/...', // sharable
      //   overrides: { web: { maxSize: 10 } },
      // },
      // { name: 'cityb', enableWaf: false, basicAuth: { username: 'preview', password: '...' } },
    ],
  },
} satisfies Record<string, EnvironmentConfig>
