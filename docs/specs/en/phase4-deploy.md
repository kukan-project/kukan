> **Note**: This is a machine-translated version of the original Japanese implementation spec for reference purposes. The authoritative version is [`jp/phase4-deploy.md`](../jp/phase4-deploy.md).

# Phase 4: AWS Deployment & CDK Foundation

> **This is a record of a completed phase.** Later ADRs have changed parts of the implementation,
> so for the current shape see the phase list in `CLAUDE.md` and `docs/pipeline.md`. The file paths
> and step names below are the ones in use at the time.

## Overview

The AWS deployment foundation for publishing the demo environment externally.
The aim is that, once open sourced, users can build their own environment with `cdk deploy`.

## Architecture

```
Route53 ─→ CloudFront (WAF + Cache) ─→ [VPC Origin] ─→ ALB (HTTP) ─→ ECS Fargate "web" (:3000)

                              ┌─── Public Subnets ────┐
                              │  ECS Fargate "web"     │
                              │  ECS Fargate "worker"  │
                              └────────────────────────┘
                              ┌─── Isolated Subnets ──┐
                              │  ALB (internal)        │
                              │  Aurora/RDS PostgreSQL │
                              │  OpenSearch 3.x        │
                              └────────────────────────┘

S3 ← presigned URL (straight from the browser) / read and written by the Worker
job table (site DB) ← enqueued by the API → Worker (woken at /wake, ADR-058)
```

### Components

| Component | Service                               | Rationale                                                              |
| --------- | ------------------------------------- | ---------------------------------------------------------------------- |
| Web       | ECS Fargate + ALB + CloudFront        | L2 constructs, IP restriction via a CF Function, custom domain support |
| Worker    | ECS Fargate Service                   | Works the job table, woken at `/wake`, no timeout                      |
| DB        | RDS PostgreSQL / Aurora Serverless v2 | Switched by a CDK parameter                                            |
| Search    | OpenSearch (VPC)                      | The kuromoji plugin; can fall back to PostgreSQL                       |
| Storage   | S3                                    | Direct browser upload with presigned URLs                              |
| Queue     | PostgreSQL `job` table                | No extra service (ADR-058; originally SQS + DLQ)                       |
| WAF       | CloudFront WAF (optional)             | Managed rules (ADR-027)                                                |

## VPC Design

```
VPC (10.0.0.0/16)
├── Public Subnet A (AZ-a)  ← ECS Fargate (web, worker)
├── Public Subnet B (AZ-c)  ← ECS Fargate (web, worker)
├── Isolated Subnet A (AZ-a) ← ALB (internal) / RDS / OpenSearch
└── Isolated Subnet B (AZ-c) ← ALB (internal) / RDS (multi-AZ)
```

- ECS tasks run in the public subnets with `assignPublicIp: true` (no NAT needed)
- The ALB / DB / OpenSearch sit in isolated subnets (no internet access)
- A CloudFront VPC Origin connects directly to the ALB (no public IP needed)
- An S3 Gateway VPC Endpoint (free) optimizes S3 traffic

## Worker Health Check

The ECS Fargate HTTP health check asks whether the Worker's event loop can answer (ADR-058 §5).

- **Endpoint**: `GET http://localhost:8080/health`
- **Healthy when**: it answers (`ok`). It does not query the database (each check would wake it), nor
  look at how long the job in hand has run (that would stop a long job partway). A job that hangs lets
  its lease go at the hold limit, and another Worker takes it
- **ECS behavior**: no answer × 3 → unhealthy → the task restarts automatically
- `POST /wake` on the same port is how the web and other Workers say a job is waiting (resolved
  through Cloud Map, `WORKER_WAKE_URL`)

## Choosing the DB Engine

Switched with the CDK `dbEngine` parameter (`rds` | `aurora`).

|                     | RDS PostgreSQL t4g.micro | Aurora Serverless v2 (0 ACU) |
| ------------------- | ------------------------ | ---------------------------- |
| Monthly (always on) | ~$15                     | ~$73 (0.5 ACU min)           |
| Monthly (4h/day)    | ~$15                     | ~$13                         |
| Monthly (unused)    | ~$15                     | ~$1.20 (storage only)        |
| Cold start          | none                     | ~15 seconds                  |

### PostgreSQL version (`postgresVersion`)

`postgresVersion` (`'16'` | `'18'`) sets the PostgreSQL major version, the same for RDS and Aurora. 18 is recommended, and a new environment names it. It cannot be omitted (synth stops): with a default, the release that raised the default would upgrade every environment that left it out in place, unnoticed, at its next deploy. An environment created before the option runs 16 and names `'16'`. An environment still on 16 gets a warning at synth. The version cannot be lowered (PostgreSQL has no downgrade).

CDK creates a parameter group for each version offered (RDS: `<prefix>-postgres<version>`; Aurora, cluster groups: `<prefix>-aurora-postgresql<version>`; the prefix is e.g. `kukan-dev`). The groups of versions not in use stay too: a blue/green deployment names the newer version's group for green, and after the switchover the old database still uses the older one (removing it from the template would make CloudFormation's delete fail).

`postgresLogicalReplication: true` sets `rds.logical_replication=1` on every group, so the database can be the blue side of a blue/green deployment. It is off by default: an Aurora writer with logical replication on does not pause at 0 ACUs, so turn it on only while upgrading by blue/green. The value is static and takes effect after the database reboots.

`postgresMinorVersion` (optional, e.g. `'18.7'`) passes a full version to the database's engine alone (the parameter groups stay on the major). Its major must match `postgresVersion`, or synth stops. Env-only like `postgresVersion`: `-c` is not read. With the major alone, RDS and Aurora read the version as a change to the default minor, so an environment switched over by blue/green onto a minor newer than the default fails the deploy that raises `postgresVersion` (`Cannot upgrade postgres from 18.7 to 18.3`), and the rollback cannot return to the 16 parameter group, stopping at `UPDATE_ROLLBACK_FAILED`. Set it there, to match the database. Not for a new environment (a minor AWS no longer offers fails to create). The automatic minor upgrade stays on: CloudFormation sends the version only when the value changes, so a database moved past it is left alone. Removing it turns the template's version back to the major, so remove it only once the `--default-only` default minor is at or past the database's.

**The first deploy of a release with this option to an existing environment** moves the database from the default parameter group to its own (with the same values). RDS may reboot during the deploy for the change.

There are two ways to upgrade. Where some downtime is acceptable, upgrading in place is recommended. Blue/green is for a production environment that must stay up, and takes more preparation and has more pitfalls (logical replication workers, tables without a primary key, a failed create, a minor newer than the default).

- **In place**: set `postgresVersion: '18'` and deploy. CloudFormation upgrades the database on its own storage (the data carries over), and it is down meanwhile. Most of the downtime is the backup before the upgrade: an RDS db.t4g.small (gp2, 20 GB, seven sites) was down for about 3 minutes 15 seconds (about 2 minutes 30 seconds of backup, about 23 seconds for the engine upgrade). A larger database takes longer.
  - Take a snapshot first. RDS takes one before and after on its own; Aurora does not.
  - Deploy the version change on its own. If another resource fails after the upgrade, CloudFormation tries to go back to 16, fails, and leaves the stack in `UPDATE_ROLLBACK_FAILED`. If the upgrade's own checks stop it, the database stays on 16.
  - The extensions (`vector`, `pg_trgm`) are updated by the deploy after the upgrade: on a single site and with Compose by `updateExtensions` when the worker starts (only where its role owns them; otherwise it only warns), on multi-site by `site-db-handler` as master (the custom resource's `DeployNonce` changes on every synth, so every deploy sends an Update, and the extensions catch up after the automatic minor upgrade too).
- **Blue/green** (down for about a minute at the switchover):
  1. Set `postgresLogicalReplication: true`, deploy, and reboot the database (on Aurora, the writer instance). Check that `SHOW wal_level` is `logical`. On a multi-site deployment, before the reboot, set by hand in the 16 and 18 parameter groups `max_logical_replication_workers` (the number of databases + 2, for `postgres` and `rdsadmin`) and a `max_worker_processes` that holds it (about that + `autovacuum_max_workers` + `max_parallel_workers`). Blue/green takes a worker per database, and with the default of 4, creation fails with `INVALID_CONFIGURATION` at three sites or more. CDK does not manage these two.
  2. Check that no table lacks a primary key (during logical replication, UPDATE and DELETE on such a table fail):
     `SELECT c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND NOT EXISTS (SELECT FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary);`
     Tables in the `ducklake` schema are left from the shared catalog before ADR-067: drop them first with `drop-shared-lake-catalog.js --commit` (so they are not carried over to the new database).
  3. Create the blue/green deployment, with an 18 minor chosen from `aws rds describe-db-engine-versions` and the 18 parameter group CDK created:
     `aws rds create-blue-green-deployment --blue-green-deployment-name <name> --source <database ARN> --target-engine-version <18.x> --target-db-cluster-parameter-group-name <prefix>-aurora-postgresql18` (RDS: `--target-db-parameter-group-name <prefix>-postgres18`)
     The console marks the newest target as "recommended", which can be newer than the default minor (`aws rds describe-db-engine-versions --engine postgres --engine-version 18 --default-only`; Aurora: `--engine aurora-postgresql`). If you choose another than the default, step 7 needs `postgresMinorVersion`.
     If creation fails, turn off green's deletion protection (inherited from the original database), delete with `aws rds delete-blue-green-deployment --delete-target`, wait for the original database to be `available` again, fix the cause, and create it again.
  4. Deploy nothing between creation and switchover (migration DDL is not replicated to green).
  5. When green is ready, switch over with `aws rds switchover-blue-green-deployment`. The identifier, endpoint and ARN stay the same.
  6. The extensions are updated by the deploy in step 7 (as above).
  7. Set `postgresVersion: '18'` and deploy, bringing the template in line with the database. If green's minor differs from the default, also set `postgresMinorVersion: '<green's version>'`. If the deploy stopped at `UPDATE_ROLLBACK_FAILED` without it, finish the rollback with `aws cloudformation continue-update-rollback --resources-to-skip <the database's logical ID>` (the database is not touched), set `postgresMinorVersion`, and deploy again.
  8. Delete the deployment with `aws rds delete-blue-green-deployment`, then the old database (its name ends in `-old1`) after turning off its deletion protection.
  9. Remove `postgresLogicalReplication`, deploy, and reboot the database at a convenient time (so Aurora can pause at 0 ACUs again). If step 1 raised the number of workers, reset them in the 18 group before the reboot (`reset-db-parameter-group`).

## Cost Estimates

### Small (demo / PoC): ~$120/month

\* Based on the ap-northeast-1 (Tokyo) region. Excluding tax. ECS Fargate is priced for x86; the
default arm64 is about 20% cheaper (the same holds for the tables below).

| Service               | Spec                  | USD/month |
| --------------------- | --------------------- | --------- |
| ECS Fargate Web       | 0.25 vCPU / 0.5 GB    | ~$9       |
| ECS Fargate Worker    | 0.25 vCPU / 1 GB      | ~$13      |
| ALB                   | always on (internal)  | ~$18      |
| RDS PostgreSQL        | db.t4g.micro + 20 GB  | ~$22      |
| OpenSearch            | t3.small.search × 1   | ~$43      |
| CloudFront            | VPC origin + transfer | ~$2       |
| Public IPv4           | 2 ECS tasks           | ~$8       |
| S3                    | minimal               | ~$2       |
| Secrets Manager       | 1 secret              | ~$1       |
| ECR + CloudWatch etc. | minimal               | ~$2       |

Without OpenSearch (SEARCH_TYPE=postgres): ~$77/month
Adding WAF (enableWaf=true): +~$12/month
IP restriction is handled by a CloudFront Function (no extra cost)
CloudFront access logs: S3 storage and PUTs only (a few cents/month at a million requests a month)
Consumption tax (10% in the Japan region) is added on top

### Medium (a single municipality): ~$266/month

| Service                      | Spec                        | USD/month |
| ---------------------------- | --------------------------- | --------- |
| ECS Fargate Web              | 0.5 vCPU / 1 GB × 1         | ~$23      |
| ECS Fargate Worker           | 0.5 vCPU / 1 GB × 1         | ~$23      |
| ALB                          | always on (internal)        | ~$18      |
| Aurora Serverless v2         | 0.5–2 ACU, Single-AZ        | ~$57      |
| OpenSearch                   | m6g.large.search × 1 (50GB) | ~$127     |
| CloudFront                   | VPC origin + transfer       | ~$3       |
| Public IPv4                  | 2 ECS tasks                 | ~$8       |
| S3 + Secrets + ECR + CW etc. | —                           | ~$7       |

### Large (prefecture / national scale): ~$1,191/month

| Service                      | Spec                              | USD/month |
| ---------------------------- | --------------------------------- | --------- |
| ECS Fargate Web              | 1 vCPU / 2 GB × 2                 | ~$90      |
| ECS Fargate Worker           | 1 vCPU / 2 GB × 2                 | ~$90      |
| ALB                          | always on (internal)              | ~$18      |
| Aurora Serverless v2         | 2–8 ACU, Multi-AZ (Writer+Reader) | ~$444     |
| OpenSearch                   | m6g.xlarge.search × 2 (200GB)     | ~$510     |
| CloudFront                   | VPC origin + transfer             | ~$5       |
| Public IPv4                  | 4 ECS tasks                       | ~$15      |
| WAF (optional)               | managed rules + rate rules        | ~$12      |
| S3 + Secrets + ECR + CW etc. | —                                 | ~$10      |

### Cost allocation tags

Resources carry tags so that the bill can be split by environment and by site.

| Tag               | On                                                            | Value                                          |
| ----------------- | ------------------------------------------------------------- | ---------------------------------------------- |
| `kukan:env`       | Every stack of the environment (shared, site, global, single) | The environment name (e.g. `dev`)              |
| `kukan:site`      | Every stack of the environment; a site stack with its own     | The site name (e.g. `citya`), `_shared` if not |
| `kukan:component` | Each part (existing)                                          | `database`, `search`, ...                      |

- The shared stack's boxes (Aurora, OpenSearch, ALB, VPC) and the global stack (certificate, WAF) serve every site, so they carry `kukan:site=_shared`. How to apportion them by site (storage, record counts, search volume, ...) is for whoever reads the bill to decide
- A single-site environment is its own site, so all of it is `_shared`; split it by `kukan:env`
- Grouped by `kukan:site`, the bill falls into each site, `_shared`, and untagged: what cannot be tagged (data transfer, ...), what lies outside the environment (the CDK Pipelines stack), and the parts CDK makes for custom resources (which have no tags field)
- Fargate bills by task, so the ECS services pass the tags on to their tasks (`propagateTags: SERVICE`)
- A value starting with `_` cannot be a site name (which starts with a lowercase letter)
- **Costs split by a tag only from when the resources carried it, never before.** Activating the tags late loses nothing that a backfill (up to 12 months) cannot bring back
- Activating them is a manual step in the account that manages billing (the Organizations management account, or the account itself if it stands alone). A member account sees "Access denied" there
  1. After the first deploy, open Billing and Cost Management → **Cost allocation tags** (a tag can take up to 24 hours to appear)
  2. Under user-defined cost allocation tags, select `kukan:env` and `kukan:site` (and `kukan:component` if wanted), then **Activate** (activation can take up to another 24 hours)
  3. If they were activated after the deploy that added the tags, choose **Backfill tags** on the same page and start from that deploy's month. A backfill can be requested once every 24 hours
  4. In Cost Explorer, group by the tag to split the costs by environment or site
- Bedrock is called through per-site application inference profiles. The site stack (KukanStack for a single site) makes one for each model it uses (the embedding model and `completionModels`), named `kukan-<env>-<site>-ai-<8 hex digits of the model ID's hash>` (`kukan-<env>-ai-…` for a single site) with the model ID as its description and `kukan:component=ai`; it carries the stack's tags, so Bedrock is billed per site too
  - The app keeps working with model IDs and swaps in the profile only when it calls Bedrock, from `BEDROCK_INFERENCE_PROFILES` (JSON of model ID to profile ARN, set by CDK). `ai_usage` records and the admin model picker keep the model IDs
  - With `bedrock.region` set to a region other than the deployment's, no profiles are made (a profile answers only in its own region): the model IDs are called directly and Bedrock's cost lands in untagged

## CDK Stack Layout

Each environment is one CDK Stage (`KukanStage`), and the stacks inside it depend on whether
`sites` is set (`infra/lib/stacks/kukan-stage.ts`). The global resources for CloudFront (the ACM
certificate and the WAF WebACL) are deployed to us-east-1.

| Stack                  | Region                                              | Purpose                                                                                                  |
| ---------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| KukanStack             | the environment's `region` (default ap-northeast-1) | Single site (no `sites`): VPC, ECS, RDS, CloudFront etc. in one stack                                    |
| KukanSharedStack       | the environment's `region` (default ap-northeast-1) | Multi-site (ADR-041): the boxes every site shares (VPC, SGs, DB cluster, OpenSearch, ECS cluster, ALB …) |
| KukanSiteStack\<Name\> | the environment's `region` (default ap-northeast-1) | Multi-site: one per site — its database, bucket, web / worker, ALB listener rule, CloudFront etc.        |
| KukanGlobalStack       | us-east-1                                           | ACM certificate + WAF WebACL (for CloudFront)                                                            |
| KukanPipeline-\<Env\>  | ap-northeast-1 (fixed)                              | CDK Pipelines (pipeline mode; one per environment, top level, outside the Stage — ADR-030 / ADR-074)     |

- KukanGlobalStack is created only when CDK has to create the certificate or the WAF (a domain name
  is given or WAF is enabled, and no ARN is supplied)
- The site stacks read the shared stack's values (VPC, subnets, SGs …) from SSM parameters
  `/kukan/<env>/shared/…` (`sharedParamName` in `infra/lib/naming.ts`)
- After the shared stack, the first site (the canary) deploys alone and the rest deploy in waves of
  `deployConcurrency` (default 2) (ADR-041). A wave runs in parallel under CDK Pipelines; a
  standalone `cdk deploy` deploys one stack at a time unless given `--concurrency <deployConcurrency>`

```
infra/
├── bin/app.ts                        # entry point (standalone / pipeline branching)
├── config/
│   ├── environments.example.ts       # environment definition template (committed)
│   └── environments.ts               # environment definitions (committed by the fork; copy and edit the example)
├── lib/
│   ├── config.ts                     # config entry point (re-exports config/)
│   ├── config/
│   │   ├── types.ts                  # EnvironmentConfig / SiteConfig / KukanConfig
│   │   ├── load.ts                   # loadConfig, environment-level defaults and checks
│   │   ├── scale.ts                  # scale presets, overrides, database sizing
│   │   ├── sites.ts                  # multi-site validation (ADR-041 / ADR-049)
│   │   └── edge.ts                   # the CloudFront edge (when cert / WAF are created)
│   ├── naming.ts                     # resource and SSM parameter names (ADR-031)
│   ├── cpu-architecture.ts           # cpuArchitecture → image / task / CodeBuild
│   ├── stacks/
│   │   ├── kukan-stage.ts            # KukanStage (wraps the stacks, the env boundary)
│   │   ├── pipeline-stack.ts         # CDK Pipelines (CodeConnections, one per env)
│   │   ├── kukan-stack.ts            # the main stack (single site)
│   │   ├── shared-stack.ts           # the shared stack (multi-site, ADR-041)
│   │   ├── site-stack.ts             # a site stack (multi-site, ADR-041)
│   │   ├── composition.ts            # assembles the shared and the per-site parts
│   │   └── global-stack.ts           # the global stack (us-east-1)
│   └── constructs/
│       ├── network.ts                # VPC, SG, S3 Endpoint
│       ├── database.ts               # RDS / Aurora + Secrets Manager
│       ├── storage.ts                # S3 bucket (CORS, lifecycle)
│       ├── search.ts                 # OpenSearch (VPC)
│       ├── web-service.ts            # ECS Fargate + ALB
│       ├── worker-service.ts         # ECS Fargate + Auto Scaling
│       └── waf.ts                    # WAF WebACL (optional)
├── cdk.json
├── package.json
└── tsconfig.json
```

### Environment configuration (environments.ts)

Environments (dev / prd etc.) are defined in `infra/config/environments.ts` (ADR-031).
Copy `environments.example.ts` and edit it. `environments.ts` is **not gitignored — the fork
commits it** (upstream does not). This keeps CodeBuild's synth self-contained within the checkout
(ADR-031).

**Each entry = one environment.** In pipeline mode one pipeline is created per env, each deploying
from its own `deployBranch`. The example defines two, dev and prd, so **if you run a single
environment, delete the entry you do not need (e.g. `dev`)** (leaving it deploys two
environments). Note that removing an env from `environments.ts` does not automatically delete an
already-deployed stack (`cdk destroy` is needed manually).
At deploy time you choose the environment with `-c env=<name>`. Both same-account and
cross-account setups are switched purely by what is written in this file (the same `account` ID on
every env means one account; a distinct ID per env means separate ones). The account the pipelines
themselves are built in is independent of the targets and can be chosen per environment (ADR-074).
A pipeline's account is the account of the connection it uses (`connectionArn`, at the top level or
overridden on an environment entry). Synth builds only the pipelines in the credentials' account
(`CDK_DEFAULT_ACCOUNT`) and stops if there are none. The top-level `pipelineAccount` is no longer
needed (if set, synth stops when it differs from the top-level connection's account; see "Setup
procedure" below).

```bash
cp infra/config/environments.example.ts infra/config/environments.ts
# edit environments.ts
```

The full field list (types, defaults, whether it is env-scoped or site-scoped, and notes on
backwards compatibility) is consolidated in the **environment configuration reference** in the
public documentation
(`site/src/content/docs/ja/system-admin-guide/environment-config.mdx`, published at
<https://kukan-project.github.io/ja/system-admin-guide/environment-config/>).
`environments.example.ts` also lists every field with comments (presenting only the recommended
multi-site shape).

The key point: writing site-scoped fields (`enableWaf` through `timeZone`) directly under
env is **backwards compatibility** available only in the single-site shape (no `sites`); in an
environment that declares `sites` they go on each site entry (validateSites rejects a mix at synth
time).

Precedence: the CLI `-c` flag > the env entry in `environments.ts` > the scale defaults
(`config/scale.ts`) > built-in defaults.
However, `-c` only affects fields on the environment entry; `-c` for a site-scoped field is
ignored in a multi-site environment (preventing the accident of one `-c domainName=…` applying to
every site at once, ADR-041).

```ts
// example of infra/config/environments.ts
export const connectionArn = 'arn:aws:codeconnections:ap-northeast-1:...:connection/...'

export const environments = {
  dev: {
    scale: 'small',
    githubRepo: 'kukan-project/demo.kukan.dev',
    deployBranch: 'develop',
    sites: [{ name: 'main', enableWaf: false }],
  },
  prd: {
    scale: 'large',
    githubRepo: 'kukan-project/demo.kukan.dev',
    deployBranch: 'main',
    sites: [
      {
        name: 'main',
        domainName: 'demo.example.com',
        hostedZoneId: 'Z0123456789',
        hostedZoneName: 'example.com',
        allowedIpRanges: ['203.0.113.0/24', '2001:db8::/32'],
        certificateArn: 'arn:aws:acm:us-east-1:...:certificate/...', // created once for the pipeline (see below)
      },
    ],
  },
} satisfies Record<string, EnvironmentConfig>
```

#### Defaults per scale

| Parameter                                                                                           | small               | medium                               | large                                                     |
| --------------------------------------------------------------------------------------------------- | ------------------- | ------------------------------------ | --------------------------------------------------------- |
| Web vCPU / Memory                                                                                   | 0.25 / 512 MB       | 0.5 / 1 GB                           | 1 / 2 GB                                                  |
| Web min / max instances                                                                             | 1 / 2               | 1 / 5                                | 2 / 10                                                    |
| Worker vCPU / Memory                                                                                | 0.25 / 1 GB         | 0.5 / 1 GB                           | 1 / 2 GB                                                  |
| Worker min / max tasks                                                                              | 1 / 2               | 1 / 2                                | 2 / 5                                                     |
| DB                                                                                                  | RDS db.t4g.micro    | Aurora 0.5-2 ACU                     | Aurora 2-8 ACU, multi-AZ                                  |
| OpenSearch                                                                                          | t3.small × 1, 10 GB | m6g.large × 1, 50 GB                 | m6g.xlarge × 2, 100 GB, multi-AZ                          |
| DB pool (web / worker)                                                                              | 5 / 5               | 10 / 5                               | 20 / 10                                                   |
| Web Function (instances at once / DB pool per instance; with `webCompute: 'web-function'`, ADR-068) | 4 / 2               | 10 / 5                               | 20 / 10                                                   |
| Backups (ADR-037)                                                                                   | DB retained 7 days  | + S3 versioning, DB retained 14 days | DB retained 35 days + AWS Backup (daily 35d, monthly 12m) |

#### overrides (adjusting individual preset values)

Pick the broad shape with `scale`, then fine-tune individual parameters on the env entry
(ADR-031).

```ts
prd: {
  scale: 'large',
  overrides: { web: { maxSize: 20 }, opensearch: { instanceCount: 3, indexReplicas: 2 } },
}
```

#### Usage examples (standalone deploy)

```bash
# deploy the dev environment (the stacks nest under a Stage, so glob the Stage.
# --all only targets the top level and cannot pick up stacks inside a Stage)
npx cdk deploy -c env=dev 'Dev/**'

# deploy the prd environment
npx cdk deploy -c env=prd 'Prd/**'

# temporarily override the scale (takes precedence over the env entry)
npx cdk deploy -c env=dev -c scale=medium 'Dev/**'
```

## Multi-Site Configuration (ADR-041)

Declaring `sites: []` on an environment entry splits it into a SharedStack (the shared box) plus
N SiteStacks (per-site resources). An environment without `sites` keeps synthesizing the
traditional all-in-one KukanStack with unchanged logical IDs, for compatibility with existing
environments (verified mechanically by synth snapshot tests in `infra/lib/__tests__/`).

**New environments start with `sites`, even with a single site** (e.g. `sites: [{ name: 'main' }]`;
ADR-041's 2026-11-10 addendum). The single-site shape lacks the per-site separation, and adding
`sites` to an already-deployed environment replaces every resource (see the blue-green migration
below).

```
Dev (Stage)
├─ KukanSharedStack        VPC/SG, Aurora/RDS, OpenSearch, the ECS cluster,
│                          the shared ALB + CloudFront VPC origin (ADR-049),
│                          the Secrets Manager VPC endpoint, SSM parameters
└─ KukanSiteStack<Site>×N  the site DB + role (custom resource), S3,
                           the web/worker services, a target group + listener rule
                           on the shared ALB, CloudFront (+ domain), secrets
```

### Configuration

```ts
prd: {
  account: '...',
  scale: 'medium',
  postgresVersion: '18',
  githubRepo: '...', deployBranch: 'main',
  sites: [
    {
      name: 'citya',            // ^[a-z][a-z0-9]{1,15}$ (used in resource names kukan-<env>-<site>-* and the DB name kukan_<site>)
      domainName: 'catalog.city-a.example.jp',
      hostedZoneId: 'Z...', hostedZoneName: 'city-a.example.jp',
      certificateArn: 'arn:aws:acm:us-east-1:...',   // required in pipeline mode (standalone creates it automatically, see below)
      webAclArn: 'arn:aws:wafv2:us-east-1:...',      // can be shared across sites (same)
    },
    { name: 'cityb', enableWaf: false },
  ],
},
```

- **Certificates / WAF**: the same rules as single-site. In standalone mode GlobalStack creates
  whatever is missing (a per-site ACM certificate — which needs `hostedZoneId` /
  `hostedZoneName` — and one WebACL shared by the sites that have WAF enabled without an ARN).
  Pipeline mode cannot use cross-region references (ADR-030), so paste an ARN per site (create
  them once with `npx cdk deploy -c env=<name> <Stage>/KukanGlobalStack` and set the output ARNs).
  Auto-created certificates and WebACLs are **RETAIN** — even if they disappear from the template
  when you switch to an external ARN, deletion is not attempted (GlobalStack is updated before
  CloudFront, so deleting a resource still in use would fail the deploy). A detached WebACL keeps
  incurring charges, so delete it manually once nothing references it
- **Site-scoped fields cannot be written at the env level**: domainName / hostedZone\* /
  certificateArn / webAclArn / enableWaf / allowedIpRanges / basicAuth / enableIpv6Dns /
  bucketName / enableGa4DataApi / nameSiteInUserAgent / generatorMeta / officePreviewViewer / cspMode /
  hstsIncludeSubDomains and timeZone are declared only inside `sites` (writing them at the env level is rejected by
  validateSites at synth time — safer than being silently ignored). The exceptions are
  `bedrock`, `overrides`, `enableExecuteCommand` and `malwareScan`: the env value is every site's default and
  the site's value goes on top (`bedrock` and `overrides` deep-merge, a site's
  `enableExecuteCommand` and `malwareScan` win) — settings shared by all sites plus per-site overrides. To apply the same gate to every site, define it as a TypeScript
  variable and spread it into each site
- **AWS Backup**: works as-is with multi-site (enabled by default at scale `large`). The DB plan
  lives in the SharedStack (vault `kukan-<env>-backup`, snapshotting the shared cluster once) while
  the bucket plans live in each SiteStack (vault `kukan-<env>-<site>-backup`). Cluster-level PITR
  cannot "roll back just one site", so complement it with scheduled pg_dump runs for per-site
  restores (the ADR-037 / ADR-041 trade-off)
- **One ALB is shared per environment** (ADR-049): each site adds a target
  group + listener rule to the SharedStack's internal ALB, and the shared
  listener routes on the `X-Kukan-Site: kukan-<env>-<site>` header that the
  site's CloudFront adds to origin requests (the CloudFront VPC origin is the
  SharedStack's single one too). Rule priorities are derived from a stable hash
  of the site name (1000–49999); set `albPriority` (1–999 only — never colliding
  with the derived band) on the site being added only when `validateSites`
  reports a collision. CloudFront associates at most 50 distributions with one
  VPC origin (not adjustable), so **an environment holds at most 50 sites**
  (synth error beyond that — split into another environment).
  Adding or removing a site leaves the SharedStack untouched. An environment
  built before the shared ALB switches each site over when updated SharedStack
  first, then sites serially (a window of a few minutes of 503s per site; a
  zero-downtime two-stage path for publicly served sites is not implemented —
  ADR-049 open item). Cutover notes: (1) site stacks resolve the new SSM
  parameters at deploy time, so **a site's own `cdk diff` / `cdk deploy` fails
  until the SharedStack has been updated**; (2) the pipeline cuts sites over
  from `sites[0]` on, so cut over by hand before the pipeline runs if the order
  matters; (3) **verify afterwards that the old ALB / VPC origin were deleted** —
  CloudFormation does not fail the stack on cleanup-phase deletion failures, so
  delete leftovers by hand.
  Priorities are a deploy-time resource on the shared listener: **never reassign a
  deployed site's priority to another deployed site's value** (the first stack
  updated fails with `PriorityInUse`). Remove a site by `cdk destroy` of its stack
  first, then dropping it from `sites[]` (the other way round leaves its rule on
  the shared listener, blocking any new site that resolves to the same value)
- **If you would rather write it site-first**: `environments.ts` is plain TypeScript, so define a
  site ledger first and write a helper that transposes it into env entries (the native structure is
  env-outermost because the shared box, the AWS account and the pipeline are all per-env)

### Database sizing by site count

The smallest configuration that passes the `validateSites` connection budget without
a warning (≤ 70% of the estimated max_connections). K is `deployConcurrency` (sites
deployed at once after the canary, default 2). A deploy resets the desired count to
`minSize` (the template pins it), so each simultaneously updating site adds only the
connections of `minSize` new tasks — raising K is cheap. Change ACUs in two steps
("DB first, then reboot → in-sync → add sites"; max_connections is a static parameter).
Connections are bounded by each pool's maximum, not by the worker's job concurrency (`WORKER_CONCURRENCY`): raising it makes the extra
jobs wait for a connection rather than open more.
The most K can be is (estimated max_connections × 0.7 − the steady-state maximum) ÷ what one
updating site adds; past it, the synth warning or error names the largest K that fits. How far to
go within that is a trade against how many sites one wave can take down together (the canary is
always one site on its own).

**small (RDS, up to 20 connections per site + 10 while updating)** — `overrides: { db: { instanceClass } }`

| Sites | K=1           | K=2           | K=4           | K=8           |
| ----- | ------------- | ------------- | ------------- | ------------- |
| 1     | db.t4g.micro  | db.t4g.micro  | db.t4g.micro  | db.t4g.micro  |
| 2     | db.t4g.micro  | db.t4g.micro  | db.t4g.micro  | db.t4g.micro  |
| 3     | db.t4g.micro  | db.t4g.small  | db.t4g.small  | db.t4g.small  |
| 4     | db.t4g.small  | db.t4g.small  | db.t4g.small  | db.t4g.small  |
| 5     | db.t4g.small  | db.t4g.small  | db.t4g.small  | db.t4g.small  |
| 6     | db.t4g.small  | db.t4g.small  | db.t4g.medium | db.t4g.medium |
| 8     | db.t4g.medium | db.t4g.medium | db.t4g.medium | db.t4g.medium |
| 10    | db.t4g.medium | db.t4g.medium | db.t4g.medium | db.t4g.medium |
| 15    | db.t4g.medium | db.t4g.large  | db.t4g.large  | db.t4g.large  |
| 20    | db.t4g.large  | db.t4g.large  | db.t4g.large  | db.t4g.large  |

**medium (Aurora, up to 60 connections per site + 15 while updating)** — `overrides: { db: { minAcu, maxAcu } }`

| Sites | K=1        | K=2        | K=4        | K=8        |
| ----- | ---------- | ---------- | ---------- | ---------- |
| 1     | 0.5–2 ACU  | 0.5–2 ACU  | 0.5–2 ACU  | 0.5–2 ACU  |
| 2     | 0.5–2 ACU  | 0.5–2 ACU  | 0.5–2 ACU  | 0.5–2 ACU  |
| 3     | 0.5–2 ACU  | 0.5–2 ACU  | 0.5–2 ACU  | 0.5–2 ACU  |
| 4     | 0.5–2 ACU  | 0.5–2 ACU  | 0.5–4 ACU  | 0.5–4 ACU  |
| 5     | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–4 ACU  |
| 6     | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–4 ACU  |
| 8     | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–8 ACU  |
| 10    | 0.5–8 ACU  | 0.5–8 ACU  | 0.5–8 ACU  | 0.5–8 ACU  |
| 15    | 0.5–8 ACU  | 0.5–8 ACU  | 0.5–8 ACU  | 0.5–8 ACU  |
| 20    | 0.5–16 ACU | 0.5–16 ACU | 0.5–16 ACU | 0.5–16 ACU |

**large (Aurora, up to 250 connections per site + 60 while updating)**

| Sites | K=1                | K=2                | K=4                | K=8                |
| ----- | ------------------ | ------------------ | ------------------ | ------------------ |
| 1     | 0.5–4 ACU          | 0.5–4 ACU          | 0.5–4 ACU          | 0.5–4 ACU          |
| 2     | 0.5–4 ACU          | 0.5–4 ACU          | 0.5–4 ACU          | 0.5–4 ACU          |
| 3     | 0.5–8 ACU          | 0.5–8 ACU          | 0.5–8 ACU          | 0.5–8 ACU          |
| 4     | 0.5–8 ACU          | 0.5–8 ACU          | 0.5–16 ACU         | 0.5–16 ACU         |
| 5     | 0.5–16 ACU         | 0.5–16 ACU         | 1–16 ACU           | 1–16 ACU           |
| 6     | 1–16 ACU           | 1–16 ACU           | 1–16 ACU           | 1–16 ACU           |
| 8     | 1–16 ACU           | 1–16 ACU           | 1–16 ACU           | 1–32 ACU           |
| 10    | 1–32 ACU           | 1–32 ACU           | 1–32 ACU           | 1–32 ACU           |
| 15    | split environments | split environments | split environments | split environments |
| 20    | split environments | split environments | split environments | split environments |

`minAcu 1` appears because a minimum of 0/0.5 ACUs pins max_connections at 2,000
regardless of maxAcu. "Split environments" means the worst case exceeds 70% of
Aurora's 5,000 ceiling, so the sites need more than one shared cluster (environment).

### Deployment behavior

- Even on the first run the deployment order is controlled automatically: SharedStack → the first
  site (the canary) → the remaining sites **in waves of `deployConcurrency`** (default 2, `1`
  serializes; each wave waits for the previous one; a standalone `cdk deploy` runs a wave in
  parallel only with `--concurrency`). During a rolling update ECS runs old and new
  tasks side by side, so the connection budget counts that many sites' doubling and synth stops
  when it does not fit (lower `deployConcurrency` to 1, or size the database up). The SSM
  parameters the SharedStack
  writes (`/kukan/<env>/shared/*`: vpc/sg/ecs/db/search) are resolved by the SiteStacks at deploy
  time (CFN Exports are not used — changes on the shared side are not locked by site references)
- The site DB (`kukan_<site>` plus a dedicated role) is created idempotently by a Lambda custom
  resource inside the SiteStack. Migrations still run against each site's own DB when its tasks
  start
- A site role can connect only to its own DB. Besides its own DB, the CR takes CONNECT away from
  PUBLIC on the cluster's default `postgres` and `template1` (the master, their owner, still
  connects; any other role entering `postgres` needs an explicit GRANT). The CR property
  `Revision` is the version that applies the handler's SQL to existing sites too; bump it when
  the SQL changes (a change to the Lambda code alone does not rerun the CR). The shared catalogs
  `pg_database` / `pg_roles` are readable from the site's own DB, so other sites' database and
  role names stay visible (accepted to the same degree as ADR-069's `cluster_monitor`). A role
  meant to see every site gets CONNECT (and read access) on each site's DB, and on `postgres` if
  it needs it, granted explicitly by the same CR
- The extensions (`vector`, `pg_trgm`) live in the schema `extensions`, which the master owns. The
  site role can use them but not write there (an update runs with more rights than the site role
  has, so it does not run on a schema that role can write to). The CR moves them out of `public`
  where they are still there and adds `extensions` to the site role's search_path, in one
  transaction. The search_path is a setting of the database, so an earlier version of the
  application works too. A single site and Compose keep them in `public`: there the application
  and the update run as the same role, and separating them would protect nothing
- A change to the main code rolls out to every site in sequence. A brand-only change (ADR-042)
  touches only the affected site (thanks to content-hash management of the image)

### Resources left behind when a site is deleted

When a SiteStack is deleted (`cdk destroy` / removed from sites):

| Resource                            | Behavior                               | Manual purge                                                                                                                                                                                          |
| ----------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Site DB + role                      | **remains** (the CR does not delete)   | On master: `GRANT kukan_<site> TO CURRENT_USER; DROP DATABASE kukan_<site>; DROP ROLE kukan_<site>;` (without the GRANT, DROP DATABASE fails as not the owner)                                        |
| S3 bucket                           | **remains** (RETAIN)                   | Empty it, then delete                                                                                                                                                                                 |
| Access log bucket                   | **remains** (RETAIN)                   | Logs expire after `cdnLogRetentionDays`; delete it once empty                                                                                                                                         |
| WAF log bucket (global)             | **remains** (RETAIN)                   | Fixed name `aws-waf-logs-kukan-<env>-<account>`. Delete it once empty. **Delete it first when recreating an environment of the same name** (the name collides)                                        |
| Backup vault (when awsBackup is on) | **remains** (RETAIN)                   | Delete `kukan-<env>-<site>-backup` after the recovery points expire (or are deleted manually). **Delete it first if re-adding a site with the same name** (fixed names collide, same rule as ADR-037) |
| OpenSearch index                    | **remains** (inside the shared domain) | As the master role: `DELETE /kukan-<env>-<site>-search` (its OpenSearch role and mapping go with the shared stack update)                                                                             |
| Secrets / ECS / CloudFront          | deleted                                | —                                                                                                                                                                                                     |

### Migrating an existing single-site environment (blue-green)

Do not add `sites` to an already-deployed environment (splitting the stacks and changing physical
names replaces every resource). To migrate, build a new environment in parallel and go through
pg_dump / restore → S3 sync → reindex → DNS switch → destroy the old environment.

### Operational notes

- DB connections are (number of sites) × (`WEB_DB_POOL_MAX` × the web's **maximum** task count +
  `WORKER_DB_POOL_MAX` × the worker's maximum task count). DuckLake's catalogs are per-resource
  SQLite files and open no connection to PostgreSQL (ADR-067)
  - Estimate it against **one site mid-rolling-update** (old and new tasks running together).
    Aurora Serverless v2 fixes max_connections at maxACU (it does not shrink when you scale down).
    At synth time validateSites compares this worst case against an approximate max_connections
    derived from the official AWS table, and **warns above 70% and errors when exceeded**
    (remedies: tighten `sites[].overrides.dbPool` / `web.maxSize`, raise `db.maxAcu`, or use
    RDS Proxy)
  - The worst case has every site's web and worker spread to their maximum at once, which a
    lightly used environment (a demo, say) never actually reaches. Such an environment can put
    `connectionBudget: 'warn'` on its environment entry to make the overrun a warning instead
    of an error. The database refuses connections past the limit, so watch the measured
    CloudWatch `DatabaseConnections` and raise the instance class or ACU as it nears it
- **Do not raise `db.maxAcu` and add a site in the same deployment.** max_connections is a static
  parameter and **stays at the old value until the instance restarts**, even after maxACU changes.
  Deploy the ACU change first, let the restart happen, and add the site once the new ceiling is in
  effect
- A shared OpenSearch domain of medium (m6g.large.search) or above is recommended (a reindex of
  one site ripples into the search latency of every site). It is not enforced, but putting two or
  more sites on a burstable instance (t3.\*) produces a warning at synth time
- For non-AWS environments (Docker Compose), use the opt-in templates in `docker/multi-site/`
  (the procedure is in the README in that directory)

### Additional domain names (`additionalDomainNames`, ADR-041 note)

A site entry (the environment entry in an environment without `sites`) can list names it answers on
besides `domainName`. `domainName` stays **the domain name of record**: absolute URLs, canonical,
OGP, the sitemap and sign-in's `BETTER_AUTH_URL` use it. Whichever name a page is opened on, it is
shown as is (no redirect).

```ts
{
  name: 'main',
  domainName: 'catalog.snow.example.org', // the name of record (in this zone)
  additionalDomainNames: ['opendata.city.example.jp'], // the name the site moves to (in another organization's DNS)
  hostedZoneId: 'Z0123456789',
  hostedZoneName: 'snow.example.org',
  certificateArn: 'arn:aws:acm:us-east-1:...',    // a certificate holding every name in its SANs
}
```

What additional domain names change:

- CloudFront's alternate domain names become `[domainName, ...additionalDomainNames]`
- The web gets `TRUSTED_ORIGINS` (the origins of the additional names). Better Auth treats them as
  its own origins, so sign-in works on a name other than the name of record (without them, the Origin
  check returns 403). CSP's `frame-src` (the preview iframe) is built from the same value. The value
  also grants the API's credentialed CORS and the exemption from rejecting cross-site writes, so an
  additional name is trusted as much as the name of record. Always remove a name you give up (one
  whose DNS now points elsewhere) from `additionalDomainNames`
- The S3 CORS allows uploads from every name
- A page's canonical (HTTP `Link: <…>; rel="canonical"`) points at the name of record plus the path
  and the query, whichever name it was opened on (page 2 of a list names itself). Search engines
  group the pages under the name of record
- A / AAAA records are created only for names under `hostedZoneName`. For a name outside the zone,
  the owner of that DNS points it with a CNAME (at the CloudFront domain, or at a name in the zone)

**Certificate**: a CloudFront distribution takes one certificate, so every name goes into the SANs
of one certificate.

- When the global stack creates it (standalone, no `certificateArn`): it creates one certificate with
  `domainName` as the primary name and the additional names as SANs, DNS-validated in the
  `hostedZoneName` zone. If a name is outside the zone, synth stops and tells you to paste a
  `certificateArn`
- When you paste a `certificateArn`: prepare a us-east-1 certificate holding every name (its contents
  cannot be checked at synth time). If it includes names outside the zone, request one certificate
  with every name in ACM (us-east-1), and write each name's validation CNAME in its DNS. A validation
  CNAME is determined by the "account and domain" pair, so if you request a certificate again in the
  same account with the same domain, the records already written can be reused as they are

**Replacing the certificate**: the names (SANs or primary name) of a certificate the global stack
has already created cannot simply be changed. A change recreates the certificate and changes its ARN,
but the site stack reads that ARN through a CDK cross-region reference, and CDK cannot change a value
that is being read, so the global stack update fails (in standalone mode too). Do it in this order.

1. Request a certificate with the new set of names directly in ACM in us-east-1. In the same account
   with the same domains, the existing validation CNAMEs for those domains can be used as they are;
   write validation CNAMEs only for the new names
2. Paste the new ARN as `certificateArn`
3. Standalone: first deploy only the site stack
   (`npx cdk deploy -c env=<env> '<Env>/KukanSiteStack<Name>'`, or `'<Env>/KukanStack'` for a
   single site) so it stops reading the old ARN, then deploy `'<Env>/**'` as usual. Pipeline mode:
   commit and push, and let the pipeline switch CloudFront over
4. Clean up the old certificate with the steps below

A new site that lists `additionalDomainNames` from the start does not need this: the global stack
creates its certificate with the SANs.

After the ARN is pasted, the certificate the global stack created leaves the template and remains in
ACM (Retain); it is not kept under management the way the WebACL is.

**Cleaning up the old certificate** (us-east-1):

1. Check that it is no longer used:
   `aws acm describe-certificate --region us-east-1 --certificate-arn <old ARN> --query Certificate.InUseBy`
   returns `[]`
2. Delete it: `aws acm delete-certificate --region us-east-1 --certificate-arn <old ARN>`
3. **Do not delete the validation CNAMEs** (when the new certificate includes the same domains). A
   validation CNAME is determined by the "account and domain" pair, and the new certificate's
   automatic renewal uses the same records. Deleting them stops automatic renewal

**Swapping the name of record and an additional name** (e.g. once a move to a new domain is done, make the new name the name of record and move the old one to the additional names): swap the values of
`domainName` and `additionalDomainNames` and deploy. The set of names is the same, so the pasted
certificate keeps working. CloudFront, the records and the bucket are not recreated; only the order
of the alternate domain names, the order of the CORS origins and the web's environment variables
(`BETTER_AUTH_URL`, `TRUSTED_ORIGINS`) change. "The first name in the list that is under the zone"
holds the record's original logical ID, so with a single name in the zone the records do not change
on a swap. With two or more names in the zone whose order is swapped, the records move to other
logical IDs, and the deploy fails trying to create a record with the same name first (it rolls back,
so nothing breaks). In that case, keep the order of the names in the zone. A certificate the global
stack created is recreated, because the primary name changes (the steps in "Replacing the certificate" above).

## Sending mail (Amazon SES, ADR-083)

Nothing is sent unless configured. To use it, name the sending domain on the environment and the sender on the
site.

```typescript
prd: {
  // ...
  mailDomains: [{ name: 'example.jp', hostedZoneId: 'Z0123456789' }],
  sites: [
    {
      name: 'citya',
      // ...
      mail: { from: 'City A Open Data <noreply@example.jp>', replyTo: 'opendata@city-a.example.jp' },
    },
  ],
}
```

- **`mailDomains`** are the domains registered in SES, made once per environment (on the shared stack where there
  are several sites)
  - With `hostedZoneId`, the three DKIM CNAMEs are put in Route 53. Without it they are stack outputs, to be
    entered in the domain's DNS by hand; until they are, nothing can be sent from that domain
  - SES holds a domain once per account and Region. To use one made by another environment of the account, or by
    hand, set `existing: true`
  - Removing a domain this environment made, or changing it to `existing: true`, deletes it from SES. Any other
    environment using it can no longer send either
- **`mail.from`** must be at a domain named in `mailDomains` exactly (a subdomain is registered under its own
  name). It need not be the site's `domainName`. Anything else stops the synth
- Only the role of that site's worker may send, and only as the address in `mail.from`

### Before using it

1. **Production access**: SES in a new account sends only to verified recipients (the sandbox). Request access from
   the account dashboard of the SES console. It is granted per Region, with an initial response promised within
   96 hours, and need not wait for the domain or the deploy
2. **DMARC**: if the sending domain has no DMARC record (a TXT at `_dmarc.example.jp`), ask whoever runs the domain
   for one. KUKAN does not create it, since it is a policy for the whole domain
3. **Mail that does not arrive**: SES sends the bounce notice to the sender's address, so make `mail.from` one that
   can receive. A recipient that bounced goes on the account's suppression list and is not sent to again until it
   is taken off in the SES console

## Security

### IP restriction (CloudFront Function)

When `allowedIpRanges` is set, a CloudFront Function (viewer request) restricts IP addresses
(ADR-027). Both IPv4 CIDRs and IPv6 prefixes are supported. No extra cost.

The domain gets A and AAAA aliases, so it is reached over IPv6 too (`enableIpv6Dns`). On a site
with `allowedIpRanges` the AAAA is left out by default: a viewer admitted by its IPv4 address would
come over IPv6 once its network has it, miss the list and get a 403, which browsers do not retry
over IPv4. An IPv6 prefix in the list does not say every admitted IPv4 viewer's IPv6 is in it.
Once the list holds the IPv6 prefixes of every place it admits, `enableIpv6Dns: true` adds the AAAA.

The same function overwrites `x-kukan-client-ip` with `event.viewer.ip` on every request (a value
the viewer sent is never used). The web reads it for sign-in rate limits (`CLIENT_IP_HEADER`, set
by the CDK) and keeps the counts in the DB table `rate_limit` (so several tasks count the same). The per-caller limits on
anonymous queries and OData key on the same IP (signed-in queries key on the user; both are per task).

- ALB: internal (reachable only via the CloudFront VPC Origin, restricted by a managed prefix list)
- Web task SG: allows only port 3000 from the ALB (no direct access)
- Worker task SG: only `worker.healthPort` (8080 by default; the environment's `overrides.worker.healthPort` changes it, and a site cannot, since the SGs are shared) from the web and the workers, so the web can say a job is waiting with `POST /wake` (ADR-058). The SGs are shared by every site of the environment; a wake from another site is refused by the wake token derived from each site's own auth secret (`packages/queue/src/wake.ts`)

### WAF (optional)

WAF is controlled automatically by whether `allowedIpRanges` is set (ADR-027).
Because IP restriction is done by the CloudFront Function, WAF is only enabled when managed rules
(SQLi/XSS protection etc.) are needed.
WAF is deployed at CLOUDFRONT scope in us-east-1 (KukanGlobalStack).

> [!NOTE]
> Pipeline mode cannot create us-east-1 resources (WAF / ACM certificates) because CDK Pipelines
> is incompatible with cross-region references (ADR-030). An env that uses WAF must be created
> once in standalone mode, then set `webAclArn` in `environments.ts`. If WAF is not needed, use
> `enableWaf: false`. See the CI/CD section below for details.

| `allowedIpRanges` | `enableWaf` given | WAF behavior                                      |
| ----------------- | ----------------- | ------------------------------------------------- |
| absent            | absent            | **automatically enabled** (secure by default)     |
| absent            | `true`            | enabled                                           |
| absent            | `false`           | disabled (explicit opt-out)                       |
| present           | absent            | **automatically disabled** (already SG-protected) |
| present           | `true`            | enabled (SG + WAF, defense in depth)              |
| present           | `false`           | disabled                                          |

The three managed rule groups:

| Rule group                            | Content                                                                                                                                                                | Cost     |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| AWSManagedRulesCommonRuleSet          | SQLi, XSS, SSRF, path traversal etc. (a body over 8 KB and an IP-address URL in a body only count, one over 16 KB is blocked by a rule of its own; ADR-027 supplement) | $1/month |
| AWSManagedRulesKnownBadInputsRuleSet  | Known-vulnerability attacks such as Log4Shell, Spring4Shell                                                                                                            | $1/month |
| AWSManagedRulesAmazonIpReputationList | Blocks malicious IPs using AWS threat intelligence                                                                                                                     | $1/month |

Total WAF cost: WebACL $5/month + rules $6/month (3 managed + 2 rate + 1 body size) + requests $0.60/million = **~$12/month**

#### Rate-based rules and logging (ADR-027 supplement)

After the managed groups come two rules that count requests per viewer IP over 5 minutes:
`RateLimitAll` (every request, `/_next/static/` and `/vendor/ibis-office/` not counted, default 2000) and `RateLimitAuth` (`/api/auth/` only, default 100). The default is `block` (429 +
plain-text body + `Retry-After`). Put a known shared exit in `exemptIpRanges`; where none is
known yet, start with `count` (record only) and go back to `block` once the counted IPs have been
checked. A log of only what a rule counted or blocked goes to an S3 bucket in the same us-east-1
stack as the WebACL, `aws-waf-logs-kukan-<env>-<account>` (output `WafLogBucketName`), with
`cookie`, `authorization` and the API token headers `x-kukan-api-key` and `x-ckan-api-key`
redacted, and masked in the sampled requests too by the WebACL's data protection. The reasoning
and the switch-over procedure are in the ADR-027 supplement (2026-11).

`waf` on the environment entry (environment-only: the WebACL is shared by the environment's
sites, so a site entry carrying it is refused at synth; no `-c` override either):

```ts
waf: {
  rateLimit: {
    mode: 'count', // 'block' (omit) | 'count'
    limit: 2000, // requests per IP per 5 minutes, static assets not counted; integer ≥ 10
    authLimit: 100, // requests per IP per 5 minutes to /api/auth/; integer ≥ 10
    exemptIpRanges: ['203.0.113.0/24', '2001:db8::/32'], // CIDRs never counted; IPv4 / IPv6 become separate IP sets
  },
  logging: { retentionDays: 90 }, // omit → on, kept cdnLogRetentionDays; false → off
},
```

`waf` applies where this environment's global stack manages the WebACL. A change lands through a
standalone deploy of that stack (`npx cdk deploy -c env=<env> '<Env>/KukanGlobalStack'`; the
pipeline has no us-east-1).

**The global stack keeps managing its own WebACL after its ARN is pasted** (ADR-030 note). When the
pasted `webAclArn` is the WebACL the global stack created, the WebACL, IP set, log bucket and its
policy, and logging configuration all stay in the stack. It is recognized by name: the WebACL is not
given a name, so CloudFormation builds one from the logical ID, and the ARN starts with
`arn:aws:wafv2:us-east-1:<account>:global/webacl/WafWebAclBE24253C-`. A standalone synth includes
the global stack even when there is nothing else to create, so you can deploy it without removing
`webAclArn`. The ARN of a WebACL created elsewhere is left alone as before, and no unused WebACL is
created. The name is the same in every environment, so a WebACL another environment's global stack
created in the same account is taken as the stack's own too. Share a WebACL among an environment's
sites, not across environments (shared across them, that environment's global stack creates an
unused, billed WebACL; `cdk diff` shows the creation). A pipeline synth never includes the global stack.

The site stacks that read the pasted ARN hold no cross-region reference. Exports created by earlier
standalone deploys (SSM `/cdk/exports/<site stack>/…`) are removed, together with the mechanism that
writes them, by the next global stack deploy. Nothing reads them, so this does not fail.

> [!WARNING]
> **In older versions**, deploying the global stack standalone with `webAclArn` pasted detaches the
> WebACL and IP set (Retain) and deletes the logging configuration and the bucket policy (logging
> stops, and later rule changes no longer reach the WebACL). If you need a standalone deploy on an
> older version (for a new site's certificate, say), comment out `webAclArn` locally for that time
> only, and check with `cdk diff` that nothing in the WAF is deleted before deploying. A new site's
> certificate can also be requested from ACM directly and pasted as `certificateArn`.

**Re-importing a WebACL detached by an older version**: deploying the global stack with this version
makes CloudFormation try to create a new WebACL, which fails on a name clash with the remaining log
bucket (it rolls back, so nothing breaks). Use `npx cdk import -c env=<env> '<Env>/KukanGlobalStack'`
to import the remaining WebACL (`Waf/WebAcl`; identified by name, ID and scope `CLOUDFRONT`), the IP
set (if you wrote `waf.rateLimit.exemptIpRanges`) and the log bucket (`Waf/LogBucket`), then run a
normal deploy to recreate the logging configuration and the bucket policy. `cdk import` cannot
handle changes other than the import at the same time, so leave any other differences to the
following deploy. Try the procedure in a test environment first.

### OpenSearch access control (FGAC, ADR-069)

The AWS OpenSearch domain has FGAC (Fine-Grained Access Control) enabled.
**Once enabled, it cannot be turned off.** Docker Compose keeps the security plugin disabled.

- The master user is the IAM role `kukan-<env>-search-admin`. No internal users (passwords).
  In normal operation only the custom resource's Lambda below runs as this role
- Each site gets an OpenSearch role `kukan-<env>-<site>` (single-site: `kukan-<env>`), allowed on
  that site's indexes `<prefix>-search*` only. The prefix is `kukan-<env>-<site>` for multi-site,
  and the app default `kukan` for single-site
- The mapping (backend_roles) names the web and worker task roles `kukan-<env>-<site>-web-task` /
  `-worker-task` (single-site: `kukan-<env>-web-task`, ...). Because the names are fixed, the shared
  stack (single-site: `KukanStack`) builds the ARNs from `sites[]`, and a Lambda inside the VPC writes
  them through the security API. A site removed from `sites[]` loses its role and mapping
- The permission list is `SITE_SEARCH_PERMISSIONS` in `infra/lib/constructs/search.ts`
- The task roles and the master role have fixed names, and IAM names are unique across the account.
  So **an environment name is unique within its AWS account** (the same name cannot be reused in
  another region). A deploy under a name already in use stops when it creates the roles. Environment
  names differing only in case are refused at synth
- A principal without a mapping gets 403 even when it signs. In the deploy that enables FGAC,
  public search fails until the site's tasks are replaced by ones on the named roles (tasks before
  0.38.0 answer it with 500, since they do not turn a 403 into a 503). When the
  old tasks are 0.37.0 or later, content index writes that fail meanwhile are marked and indexed
  again by the new worker when it starts and then hourly. Workers before 0.37.0 do not mark them, so
  an upgrade from before 0.37.0 needs "Rebuild the search index" with the file content once on each
  site after the deploy
- Enabling FGAC on an existing domain makes AWS map every principal the domain policy admits to
  `default_role`. Left in place it defeats the site isolation, so the custom resource removes that
  mapping on every run and fails the deploy if it cannot (a custom resource that succeeded is not run
  again until its properties change, so a mapping left behind would stay). After the first deploy,
  check by hand that `rolesmapping/default_role` is gone
- If a deploy that enables FGAC fails after the domain update, CloudFormation tries to turn FGAC back
  off, fails, and leaves the shared stack in `UPDATE_ROLLBACK_FAILED`. Continue the rollback skipping
  the domain (`aws cloudformation continue-update-rollback --stack-name <shared stack>
--resources-to-skip SearchDomain<logical id>`), fix the cause, and deploy again

To inspect the domain by hand, assume the master role and sign. Its trust policy also names the
account, so you can assume it if your own IAM policy grants `sts:AssumeRole` on it. The endpoint
exists only inside the VPC, so requests must be sent from inside the VPC.

```bash
aws sts assume-role --role-session-name inspect \
  --role-arn arn:aws:iam::<account>:role/kukan-<env>-search-admin
# with the returned credentials in the environment
awscurl --service es --region <region> "https://<endpoint>/_cat/indices?v"
awscurl --service es --region <region> "https://<endpoint>/_plugins/_security/api/rolesmapping"
```

### Access logs (CloudFront)

CloudFront access logs are always on, in every environment and every site outside opt-in
regions, so that a traffic burst can be traced to its source, its URLs, and why the cache missed
(a common base whether or not WAF is on).

- **Legacy standard logging (direct delivery to S3).** Delivery is free; only S3 storage and PUTs are
  billed. Standard logging v2 can choose the destination (CloudWatch Logs / Firehose), fields and
  format (Parquet), but bills by volume delivered and needs its delivery resources
  (`AWS::Logs::DeliverySource` etc.) in us-east-1. Pipeline mode cannot make cross-region
  references (ADR-030), so like WAF they would have to be created beforehand in standalone mode
- **One bucket per site** (`Bucket` in `AccessLogConstruct`, RETAIN, ObjectOwnership ObjectWriter
  because delivery writes through ACLs). The bucket tells the sites apart, and removing a site
  cleans up per site. The name is in the stack output `CdnLogBucketName`
- **Retention is `cdnLogRetentionDays` (environment entry, default 90 days, long enough to trace
  something noticed weeks later)**, expired by a lifecycle rule. The logs keep the IP address,
  the User-Agent and the URL's query (search words included), and the WAF's log (counted or
  blocked requests only) defaults to the same. Shorten both where the privacy policy requires
  (the WAF's with `waf.logging.retentionDays`)
- **Cookies are not logged** (they carry the session token)
- **No logs in opt-in regions (af-south-1, ap-east-1 …).** Legacy logging cannot deliver to a
  bucket there. Not worth failing the deploy over, so synth only warns. A region CDK does not
  know is treated as opt-in (every region added since 2019 has been)
- Fields kept include `x-edge-result-type`, URI and query, `c-ip`, User-Agent, status, and
  `time-taken`
- **WAF logs hold only what a rule counted or blocked**, separately ("Rate-based rules and
  logging" above). Allowed requests are not logged there — WAF logs lack the cache result,
  status and time taken, and are billed per GB
- **CloudFront additional metrics (paid) are not enabled.** The hit rate can be counted from
  the access log

- **Queryable from Athena straight away** (`AccessLogConstruct`). Each site gets a Glue database
  `kukan_<env>[_<site>]_logs` with a table `cloudfront` (the 33 legacy standard-log fields, TSV,
  first 2 lines skipped). This removes the step of running a DDL at the moment a burst is
  noticed. Both are deleted with the site's stack
- **One Athena workgroup per environment** (`kukan-<env>-logs`, created by `composeShared`). It
  uses Athena-managed result storage, so there is no results bucket. A workgroup can query any
  database, so it is not a site boundary, and one per site would only make it look like one. The
  site is chosen by the database name in `FROM`

How to read them (an example query) is in the public admin guide
(System Admin Guide → Access logs).

## Dockerfile

A single multi-target Dockerfile at the project root:

```bash
docker build --target web -t kukan-web .
docker build --target worker -t kukan-worker .
```

Dependency installation and `pnpm build` (the `deps` / `build` stages) run on the build
machine's own architecture (`$BUILDPLATFORM`). Their output is JavaScript and does not depend on
the architecture; the target's native binaries (DuckDB, sharp + libvips) are picked when the
files move into the image. Only the `RUN` steps of the image's own stages (installing the DuckDB
extensions and the like) run on the target architecture.

### CPU architecture (`cpuArchitecture`)

The web and worker tasks run on **arm64 (Graviton)** by default. Fargate charges 20% less
per vCPU and per GB than x86_64 (Tokyo, Osaka). Set `cpuArchitecture: 'x86_64'` on the
environment entry to go back to x86_64. It is an environment-level setting and cannot differ
per site (there is one pipeline per environment), nor can `-c` override it (it would not reach
the pipeline's build environment).

This one field decides three things (`infra/lib/cpu-architecture.ts`):

| What                                      | arm64                                           | x86_64                      |
| ----------------------------------------- | ----------------------------------------------- | --------------------------- |
| Image build platform (`DockerImageAsset`) | `linux/arm64`                                   | `linux/amd64`               |
| Task definition `runtimePlatform`         | `ARM64`                                         | `X86_64`                    |
| Pipeline asset-publishing CodeBuild       | `amazonlinux-aarch64-standard:3.0` (ARM MEDIUM) | `standard:7.0` (x86 MEDIUM) |

- **Pipeline**: the images are built on a CodeBuild of the tasks' architecture, so QEMU is not
  involved. ARM MEDIUM has the same 8 GiB / 4 vCPU as x86 (the memory the Next.js type check needs). Tokyo
  and Osaka have it; set `x86_64` for a pipeline in a region without ARM CodeBuild (`ARM_CONTAINER`)
- **Standalone**: on a machine of the other architecture, only the image's own stages run under
  QEMU (building arm64 from WSL on x86_64 took about 75 s for the web and 50 s for the worker,
  close to a native build). Docker Desktop (Windows / Mac) registers QEMU itself, so nothing needs
  setting up. On Linux with Docker Engine alone, run
  `docker run --privileged --rm tonistiigi/binfmt --install arm64` once
- Different architectures give different image hashes (tags), so dev on arm64 and prd on x86_64
  in the same account do not collide
- Docker Compose (development, on-premises) builds for the local architecture and is not affected
  by this setting

## DB Migrations

Migrations run automatically when the Worker starts:

1. The Worker process starts → calls `runMigrations()` (before it starts working jobs)
2. An advisory lock taken by `runMigrations()` means only one task migrates when several start
   together; the rest wait holding no table locks at all
3. The connections running the DDL carry a 5-second `lock_timeout`, so a migration cannot sit in the
   ACCESS EXCLUSIVE queue with every query for that table piling up behind it. A timed-out attempt is
   retried in-process after a 5-second pause (up to 12 attempts, about two minutes). The session in the
   way is usually a legitimate one — a Worker on the old image partway through an ingest holds ACCESS
   SHARE on `resource_version` for tens of seconds — and a task that dies on the first timeout dies on
   its next boots too, until three consecutive failures make the ECS circuit breaker roll the deployment
   back. The pause lets the queries that queued behind the failed attempt drain. Once the attempts are
   spent the task exits, and that rollback is where it ends up
4. The health check server is up before migrations start and answers `starting` (200) until they
   finish, so to ECS a task that is migrating or waiting for the lock is healthy. What waits for the
   migrations is job processing and the scheduler

### A migration older images cannot run against (Better Auth contract)

Two migrations drop compatibility columns from the `account` table. Once either has been applied, **an image
older than that release cannot authenticate**.

1. The 1.6 compatibility shims (the `expiresAt` column and the default on `issuer`), dropped in v0.22.0.
   An older image fails sign-in and sign-up with `column "expiresAt" does not exist`
2. The `issuer` column and its unique index on `(issuer, accountId)`, dropped after Better Auth 1.7.3
   withdrew the requirement, went back to identifying accounts by `(providerId, accountId)`, and stopped
   writing the column. Images from v0.17.0 through v0.28.0 look accounts up by it, so they cannot
   authenticate either

The consequences are the same for both, and so is what to do about them.

- During an ECS rolling update, sign-in and sign-up served by the old tasks fail from the moment the Worker
  applies the migration until those tasks are replaced
- Rolling the image back afterwards does not restore authentication; rolling forward does
- On-premises Docker Compose is not safe either: `up -d --build` recreates the services one by one, so
  the same thing happens if the old web container is still serving auth when the new worker applies the
  migration. Upgrading to this version, stop the app first with
  `docker compose --env-file .env --env-file .env.prod --profile prod down`, then bring it up

## Deployment Procedure

There are two deployment modes. Building the Docker image and pushing it to ECR is done
automatically by CDK's `DockerImageAsset`, so no manual `docker build` / `docker push` is needed.

> [!NOTE]
> **ECR tag conflicts when running multiple environments (dev/prd) in one account**
> A `DockerImageAsset` tag is derived from **a hash of the build content**, so the same commit
> produces the same tag for dev and prd. If both environments run in the **same account and
> region** (the same `account` on every env in `environments.ts`) they share the CDK bootstrap asset ECR
> repository (`cdk-hnb659fds-container-assets-<account>-<region>` by default), so **deploying the
> same commit to dev and prd at nearly the same time** (e.g. merging to prd right after dev) can
> make two pushes to the same tag collide. Current CDK bootstrap creates that repository with
> **`ImageTagMutability: IMMUTABLE`**, so the second push fails on the immutability violation.
>
> It is **transient and retry-safe**, though: `cdk-assets` checks whether the tag exists before
> pushing and skips when the same digest is already there, so **re-running the failed side
> resolves it** (no data is lost).
>
> Permanent fixes (either one):
>
> - **Running prd in a separate account is recommended** (isolation, blast radius, billing, IAM
>   boundaries; ADR-031). With separate accounts the repositories are distinct and this conflict
>   cannot occur.
> - To stay same-account, make the asset ECR repository **MUTABLE**. Rewriting the bootstrap
>   template and re-bootstrapping is the IaC-clean and reliable route (since the tags are hashes,
>   an overwrite is a re-push of identical bytes — effectively a no-op — and safe; immutability is
>   already achieved by the hash tags):
>
>   ```bash
>   cd infra
>   npx cdk bootstrap --show-template \
>     | sed 's/ImageTagMutability: IMMUTABLE/ImageTagMutability: MUTABLE/' \
>     > bootstrap-mutable.yaml
>   npx cdk bootstrap --template bootstrap-mutable.yaml aws://<account>/<region>
>   ```
>
> - If an organizational SCP forbids MUTABLE, **serialize** the dev/prd deployments of the same
>   commit.

> [!NOTE]
> **Retention rule on the asset ECR repository (applied by KukanStack)**
> The lifecycle policy created by CDK bootstrap expires only **untagged** images, but
> `DockerImageAsset` tags every image with its build hash — so **nothing ever expires** and the
> repository grows without bound (one measured deployment: 348 images / 33.8 GB in 5.5 months).
>
> The repository belongs to the `CDKToolkit` stack, so app-side CDK code cannot declare lifecycle
> rules on it. Instead KukanStack (KukanSharedStack in multi-site) calls `ecr:PutLifecyclePolicy`
> from a custom resource, adding to the stock untagged rule a rule that **keeps the most recent N
> images and expires the rest** (`EcrAssetRetentionConstruct`). N is `ecrImageRetention` in
> `environments.ts` (default 100 ≈ two months of daily deploys). Environments in the same
> account/region share the repository, so give them the same value (synth fails otherwise). The
> bootstrap template is not modified.
>
> - **Why this is safe**: the pipeline redeploys every service on each run, so the images in use
>   are always among the most recently pushed (in that deployment, all 7 referenced images were
>   within the newest 8). Where some services go a long time without a redeploy, confirm with the
>   ECR preview (non-destructive) that no in-use image is in the deletion set before lowering the
>   value: take `lifecyclePolicyText` from `Custom::KukanEcrAssetRetention` in the `cdk synth` output,
>   pass it to
>   `aws ecr start-lifecycle-policy-preview --repository-name <repo> --lifecycle-policy-text file://policy.json`,
>   and read the result with `get-lifecycle-policy-preview`.
> - **Re-application**: a re-bootstrap resets the policy only when the bootstrap template's
>   repository definition changed, and every such change bumps the bootstrap version. The custom
>   resource's physical id includes `BootstrapVersion`, resolved from SSM at deploy time, so the
>   first deploy after such a bootstrap re-applies the policy (likewise when the value changes;
>   other deploys do not run it).
> - **KUKAN owns the full policy text**: `PutLifecyclePolicy` replaces the whole document, so the
>   stock untagged rule is restated in the construct. A test pins it to the bootstrap template
>   shipped with the installed CDK CLI, so an upstream change fails the test on a CDK upgrade
>   instead of being silently reverted.
> - `ecrImageRetention` is `environments.ts`-only (no `-c` context override): the value is shared
>   per account/region, and agreement across environments is checked at synth.
> - **On destroy**: the policy is left in place (so one environment's teardown never strips another
>   environment's retention in the same account).

| Mode              | Command                                    | Purpose                                             |
| ----------------- | ------------------------------------------ | --------------------------------------------------- |
| **A. Standalone** | `npx cdk deploy -c env=<name> '<Name>/**'` | Initial setup, manual deployment from a workstation |
| **B. Pipeline**   | push (CDK Pipelines runs automatically)    | Continuous deployment (ADR-030)                     |

Stack names are prefixed with the env (e.g. `Dev/KukanStack` → the CloudFormation stack name
`Dev-KukanStack`).

> [!IMPORTANT]
> **The two modes target the same CloudFormation stack names but synthesize along different
> paths.** Standalone puts the Stage directly under the App (`Dev/KukanStack/...`) while pipeline
> puts it under the Construct `KukanPipeline` directly under the App (`KukanPipeline/Dev/KukanStack/...`), so **the physical resource
> names generated from the path change**. Logical IDs are relative to the stack and therefore
> match, but resources whose physical name is replacement-required (e.g. an Application Auto
> Scaling ScalingPolicy) are **replaced**, and because the ECS service name is fixed the old and
> new policies end up on the same metric, failing with
> `Only one TargetTrackingScaling policy ...` (400). Therefore:
>
> - **To operate a pipeline-managed environment by hand, use the pipeline-qualified path and do
>   not pass `-c env`** (`npx cdk deploy 'KukanPipeline/Dev/KukanStack'`). Do not hit it with the
>   `-c env` standalone synthesis
> - **The pipeline is the source of truth** (it deploys what is committed in git). Standalone
>   deploys your local working tree, so uncommitted changes get rolled back to the git state by the
>   pipeline on the next push
> - Hitting the same stack manually while the pipeline is running is rejected by CloudFormation
>   with `UPDATE_IN_PROGRESS` (**do not run them concurrently**)
> - If your local `cdk.context.json` differs from the committed one, the synth result changes and
>   resources churn back and forth. Use the committed context locally too
>
> Limit `-c env` standalone use to **environments that do not use the pipeline / the initial
> bootstrap / creating the us-east-1 cert and WAF**. Emergency hotfixes to pipeline-managed
> environments go through the pipeline-qualified path above.

### A. Standalone deployment (manual, per environment)

```bash
# 1. Log in to AWS
aws sso login

# 2. Prepare the environment definitions (first time only)
cp infra/config/environments.example.ts infra/config/environments.ts
# edit environments.ts (scale, domain, allowedIpRanges etc.)

# 3. CDK bootstrap (once per account/region)
#    An env using a custom domain/WAF needs us-east-1 bootstrapped too, since GlobalStack lives there
cd infra && npx cdk bootstrap aws://<account-id>/ap-northeast-1 aws://<account-id>/us-east-1

# 4. Deploy (specify the env. Docker build + ECR push + creation of every resource)
#    The stacks nest under a Stage, so glob the Stage (--all cannot pick up stacks inside a Stage)
npx cdk deploy -c env=dev 'Dev/**'

# 5. Register the first user (first time only)
#    Open the sign-up page in a browser and register. While there are no users at all,
#    self-registration is enabled and the first registrant automatically becomes a sysadmin (ADR-038).
#    To create one headlessly there is also a CLI (DB connection details come from env vars):
#      pnpm db:create-user --email admin@example.com --name admin --role sysadmin
#    It prompts for the password (KUKAN_USER_PASSWORD when there is no terminal).

# 6. Verify
# - Access via the CloudFront domain (or your custom domain)
# - Create a dataset → upload a file → pipeline completes → confirm search works
```

For an env that uses a custom domain/WAF, the us-east-1 global stack (ACM certificate / WAF) is
created at the same time (standalone supports cross-region references).

## CI/CD Automated Deployment (CDK Pipelines + CodeConnections)

### B. Pipeline deployment

A push to `deployBranch` triggers CDK Pipelines (AWS CodePipeline + CodeBuild) to deploy
automatically (ADR-030). It is started from CodeConnections (a GitHub App) as the source, the
pipeline self-mutates (updating itself when its definition changes), and each environment is
deployed as a CDK Stage (ADR-031).

- Pipeline definition: `infra/lib/stacks/pipeline-stack.ts` (one pipeline per env)
- Environment boundary: `infra/lib/stacks/kukan-stage.ts` (`KukanStage` wraps Global+Main)
- Environment definitions: `infra/config/environments.ts`
- Authentication: CodeConnections (no long-lived tokens)

### Creating the CodeConnections connection (console work)

Authorizing the GitHub App requires browser interaction, so create it from the AWS console
(creating it via CLI/CDK leaves it in `PENDING` and still requires browser authorization).
One connection per account is enough; it can be reused across pipelines.

1. Open **CodeBuild** in the AWS console → **Settings → Connections** at the bottom of the left
   menu
   ("Settings → Connections" is shared across the Developer Tools family — CodeBuild, CodePipeline
   and so on. The Developer Tools home is hard to find, so going through CodeBuild is clearer)
2. Click **Create connection**
3. Choose **GitHub** as the provider → enter a connection name (e.g. `kukan-github`; this is an
   AWS-side label and is not shown on GitHub) → **Connect to GitHub**
4. Click **Install a new app** → install and authorize **AWS Connector for GitHub** on GitHub.
   At this point **choose "Only select repositories" and narrow it to the repositories you deploy**
   (`All repositories` grants too much; principle of least privilege)
5. Back in AWS click **Connect** → the connection status becomes **Available**
6. On the connection detail page, **copy the ARN**
   (`arn:aws:codeconnections:<region>:<account>:connection/...`)
7. Set that ARN as the **top-level `connectionArn`** in `infra/config/environments.ts` (a single
   export shared by every env). For an environment whose pipeline lives in another account, write
   the connection created in that account as the `connectionArn` of the environment entry (ADR-074)

> [!NOTE]
> The old name was "AWS CodeStar Connections". Both names may appear in the console and the
> documentation (they are the same feature).

#### Reusing a connection (its scope)

A connection is **a resource of the account (and region), not of the IAM user who created it**,
and the GitHub App authorization is per connection (not per IAM user). Reuse works as follows.

| Scope                                                 | Reusable | Notes                                                                                                 |
| ----------------------------------------------------- | :------: | ----------------------------------------------------------------------------------------------------- |
| A different IAM user/role in the same account         |    ✅    | Anyone with `codeconnections:UseConnection` can use it                                                |
| Multiple pipelines in the same account (dev/prd etc.) |    ✅    | Reuse the same `connectionArn`                                                                        |
| A different AWS account                               |    ❌    | Connections are account-exclusive; resource sharing (RAM) is not supported, so create one per account |

Important: the connection is used by **the pipeline (the source action)**, so it only needs to
exist in **the account where the pipeline runs**. Even if the deployment target (a Stage) is in
another account, deployment there happens through cross-account roles, so the target account does
not need a connection. If every environment's pipeline lives in one account, creating **one
connection** and sharing `connectionArn` across every env is enough. To split the pipelines across
accounts, create a connection in each of those accounts and write it as the `connectionArn` of the
environment entry. The connection's account becomes the pipeline's account (ADR-074).

### Setup procedure (manual, first time only)

```bash
# 1. Prepare the environment definitions (first time only)
cp infra/config/environments.example.ts infra/config/environments.ts
#    edit environments.ts (githubRepo / deployBranch / scale / domain etc. per env;
#    set connectionArn to the value obtained in step 2)
#    A pipeline is built in the account of its connectionArn's connection. To split them per
#    environment, write that account's connectionArn on the environment entry (ADR-074)

# 2. Create the CodeConnections connection (see "console work" above)
#    → set the connection ARN as connectionArn in environments.ts
#    * approving the GitHub App is a one-off manual step in the console/browser (cannot be IaC-ed)

# 3. Bootstrap (a prerequisite for cdk deploy; once per account and region)
#    3a. With the pipeline and the targets in one account, this single call is enough.
#        GlobalStack lives in us-east-1, so bootstrap that region alongside ap-northeast-1
cd infra && npx cdk bootstrap aws://<account-id>/ap-northeast-1 aws://<account-id>/us-east-1

#    3b. With separate accounts, switch credentials (--profile) per account. Run (1) once for the
#        pipeline account and repeat (2) and (3) for every target account
#        (dev and prd in accounts of their own: 1 + 2x2 = 5 runs in total)
#        (1) The pipeline account: only ap-northeast-1, where the pipeline itself is built
npx cdk bootstrap --profile <pipeline-profile> aws://<pipeline-account-id>/ap-northeast-1
#        (2) The target account, ap-northeast-1: make it trust the pipeline account
#            (the pipeline uses that trust to assume the target's bootstrap roles)
npx cdk bootstrap --profile <target-profile> --trust <pipeline-account-id> \
  --cloudformation-execution-policies arn:aws:iam::aws:policy/AdministratorAccess \
  aws://<target-account-id>/ap-northeast-1
#        (3) The target account, us-east-1: for GlobalStack (cert/WAF). No --trust — it is
#            deployed standalone and the pipeline never touches it
npx cdk bootstrap --profile <target-profile> aws://<target-account-id>/us-east-1

# 4. For an env using a custom domain/WAF, create the us-east-1 cert/WAF once in standalone mode
#    (with separate accounts, run it with the target account's credentials)
npx cdk deploy -c env=prd Prd/KukanGlobalStack
#    Set the emitted ACM certificate ARN / WAF WebACL ARN as
#    certificateArn / webAclArn in environments.ts
#    (CDK Pipelines is incompatible with cross-region references, so the ARNs are passed as strings)

# 5. Commit environments.ts and cdk.context.json (the fork commits them; CodeBuild's synth reads them)
#    If you switched credentials in step 4, switch back to the pipeline account here: a synth without
#    -c env runs in pipeline mode and fails if the credentials' account holds no pipeline at all
#    Run cdk synth to resolve the context lookups (AZs, the CloudFront prefix list) into cdk.context.json.
#    Synth builds only the Stages of the pipelines in the credentials' account, so once the pipelines
#    are split across accounts, switch credentials and synth once per pipeline account
npx cdk synth >/dev/null
git add infra/config/environments.ts infra/cdk.context.json && git commit -m "chore: env config"

# 6. Deploy the pipeline stack of each environment manually the first time (with that pipeline's
#    account's credentials, from a checkout of that environment's branch; one stack per
#    environment, ADR-074)
npx cdk deploy KukanPipeline-Dev
npx cdk deploy KukanPipeline-Prd

# 7. From then on, pushing to the target branch deploys automatically
#    (changes to the pipeline definition are applied by self-mutation)
```

**Pipelines and approval**: there is one pipeline per environment (`kukan-<env>`,
`infra/lib/stacks/pipeline-stack.ts`). It runs on a push to that environment's `deployBranch` and
deploys that environment's Stage only. There is no manual approval step. What reaches production
is decided by a release (the `develop` → `main` fast-forward and its tag, ADR-035), which serves as
the approval for production. To hold it further, disable the transition between stages in
CodePipeline (a console action; it sends no notification), or add a `ManualApprovalStep` to the
pipeline in your fork.

**The account that holds the pipelines**: there is one pipeline stack per environment
(`KukanPipeline-<Env>`), and each one's self-mutation updates only its own stack (ADR-074). If dev
and prd share an account, put them there. If they are in separate accounts, either **put each
environment's pipeline in that environment's account** (on the environment entry, a
`connectionArn` of a connection created in that account) or **gather them in a dedicated CI/CD
account** (the top-level `connectionArn` set to the dedicated account's connection). Avoid gathering every environment in the prd account, where the dev pipeline's
synth (unreleased `develop` code) would run in the production account's CodeBuild, or in the dev
account, where dev would become the starting point of deploy rights into prd. A pipeline in an
account different from its target gets a KMS key for its artifacts (`crossAccountKeys`), about
USD 1 a month per pipeline.

Splitting the stacks prevents only **unintended** overwrites of other environments' pipelines.
Pipelines in the same account use the same bootstrap deploy role, so someone who can push to
develop can change self-mutation's command and rewrite prd's pipeline stack too. The same holds
when every environment is gathered in a dedicated CI/CD account. To cut that off, put **prd's
pipeline in an account that dev's pipeline does not share** (prd's account, or a CI/CD account for
prd only).

**Moving a pipeline to another account** (e.g. prd's pipeline from account A to B):

1. In B, create a CodeConnections connection from the console (approve the GitHub App) and
   bootstrap B (if the targets are not B, re-bootstrap the targets with `--trust` B)
2. Write B's connection as `connectionArn` on prd's entry in `environments.ts` and commit
3. With A's credentials, delete the old pipeline stack (A's synth skips prd, so it is not removed
   automatically): `aws cloudformation delete-stack --stack-name KukanPipeline-Prd`
4. With B's credentials, from prd's branch, run `npx cdk deploy KukanPipeline-Prd`. Run the synth
   that records `cdk.context.json` once with B's credentials too. From then on, updates happen by
   self-mutation inside B when the pipeline receives a push

> [!IMPORTANT]
> **CDK Pipelines is incompatible with cross-region references.** For an env using a custom
> domain/WAF (us-east-1), create the cert/WAF once in step 4 and set `certificateArn` /
> `webAclArn`. If you include an env that needs us-east-1 resources in the pipeline without setting
> them, synth stops with an explicit error telling you to create `KukanGlobalStack` in standalone
> mode and set the ARNs. If WAF is not needed, use `enableWaf: false`.

> [!NOTE]
> **Files synth needs** (because CodeBuild synthesizes from the git source). Neither is gitignored,
> and upstream does not commit them (the fork does):
>
> - **`environments.ts` (the env definitions) is required for pipeline synth.** The fork must
>   commit it (upstream ships only `environments.example.ts`). It carries connection ARNs and
>   account IDs, but those are not secrets (`BETTER_AUTH_SECRET` and the like are CDK-generated
>   secrets).
> - **`cdk.context.json` (the lookup cache for AZs and the CloudFront prefix list,
>   `PrefixList.fromLookup`) — the fork is recommended to commit it for reproducibility.**
>   Without it, values are resolved live through the synth role's lookup role
>   (`cdk-*-lookup-role-*`, `sts:AssumeRole`), which makes synth that much less deterministic.
>
> A fork that wants to keep these private can gitignore them and supply them separately.

> [!IMPORTANT]
> Approving the CodeConnections GitHub App is a one-off manual console step and cannot be fully
> expressed as IaC (only the connection ARN is referenced from code).

### Migrating to per-environment pipeline stacks (ADR-074)

For forks deployed from a version with a single pipeline stack (`KukanPipeline`). The pipeline name
`kukan-<env>` and the CodeBuild project name `kukan-<env>-selfupdate` are fixed physical names and
cannot exist in the old and the new stacks at the same time, so delete the old stack first. The app
stacks (`<Env>-KukanStack`, `<Env>-KukanSharedStack` etc.) are separate CloudFormation stacks, so
they are not deleted, and neither their names nor their templates change.

Pushing to a branch that has the new code makes the old pipeline fail at synth or self-mutation,
before it reaches deployment. That environment is not deployed automatically until the migration is
done. If it is urgent, deploy by hand with the qualified path
(`npx cdk deploy 'KukanPipeline/<Env>/<Stack>'`, without `-c env`).

```bash
# 1. Delete the old stack (with the pipeline account's credentials; the new code's app has no
#    KukanPipeline stack, so cdk destroy cannot select it)
aws cloudformation delete-stack --stack-name KukanPipeline
aws cloudformation wait stack-delete-complete --stack-name KukanPipeline
#    If an environment is in a region different from the pipeline's, delete that region's support stack too
aws cloudformation delete-stack --stack-name KukanPipeline-support-<region> --region <region>

# 2. For each environment, deploy its pipeline stack from that environment's branch with the new code
#    (it runs once on the branch head right after creation; branches without the new code wait until it arrives)
git switch develop && cd infra && npx cdk deploy KukanPipeline-Dev
```

3. Environments with `deployNotification`: the secret holding the Slack webhook is deleted with the
   old stack. Paste the URL again into the secret shown in the new stack's outputs (see "Deploy
   notifications (Slack)" below)
4. Cleanup: the old stack's artifact bucket, the support stack's replication bucket and the
   notification Lambda's log group are retained (DeletionPolicy Retain). Empty them, then delete
   them by hand. The KMS key of a pipeline that deploys to other accounts is scheduled for deletion
   by CloudFormation

### Deploy notifications (Slack)

Setting `deployNotification: true` on an environment posts the outcome of that
environment's pipeline executions to Slack. An environment that omits it gets none
of the resources — no topic, no function, no rule.

The path is CodeStar Notifications → SNS → Lambda → Slack incoming webhook. AWS
Chatbot is not used, because approving a workspace there is a manual console step.

**Getting the webhook URL** (in Slack):

1. At <https://api.slack.com/apps>, **Create New App** → "From scratch" → pick the workspace
2. Turn on **Incoming Webhooks**, then **Add New Webhook to Workspace** and pick the channel
3. Copy the issued `https://hooks.slack.com/services/...`

**Where it goes**: the stack creates the box. Deploying with `deployNotification: true`
outputs the secret's ARN on the pipeline stack (`KukanPipeline-<Env>`) as `NotifySlackWebhookSecretArn`;
paste the URL into it once:

```bash
aws secretsmanager put-secret-value --secret-id <ARN from the output> --secret-string 'https://hooks.slack.com/services/...'
```

Until then the function logs that nothing is configured and returns; the deploy does not
fail. The secret is created with a generated value so CloudFormation stops touching it
after creation — a literal placeholder would be written back over the real URL on the
next deploy.

**What the message carries**: the outcome, the deployed commit's subject and short SHA,
the sites that were updated, the version with a link to its release notes (ADR-035), and a console
link to the pipeline execution.

The commit message is read from CodePipeline's `revisionSummary`. With a CodeConnections source this is
not the message itself but a JSON string, `{"ProviderType":"GitHub","CommitMessage":"…"}`, so the
`CommitMessage` is taken out first and its first line becomes the subject. A value that does not parse
as JSON is taken as the message itself.

The release-notes link is added when any line of the message, not only the subject, starts with
`chore(release): vX.Y.Z`. A fork usually deploys the merge commit of its own pull request, whose subject
is `Merge pull request #…` and whose third line is the pull request's title. Starting the title of the
pull request that brings in an upstream version with `chore(release): vX.Y.Z` gets the link to that
version's notes.

When the message names no version, the function shows the `version` of the root `package.json`, read
at synth and passed in the environment variable `KUKAN_VERSION`. The pipeline updates its own stack
before it deploys the sites, so at notification time the function carries the version of the commit
the execution built — except when executions overlap: the version belongs to the function, not to an
execution, so when a later execution updates the pipeline stack while an earlier one is still deploying
the sites, the earlier one's notification shows the later version. The short SHA in the message tells
which commit it was. The `package.json` version moves only at a release, so a deploy between releases
shows the last release's version.

A site name links to the site itself when that site sets `domainName`; a site without one
is named but not linked, because its CloudFront domain is decided inside the stage's own
stack, which the pipeline stack cannot reference (CDK Pipelines deploys stages separately).
An environment without `sites` shows its all-in-one `KukanStack` under the environment name.

The site table travels in a Lambda environment variable (4 KB for all of them, not raisable),
so long site names and domains can overflow it; synth then stops and names the size needed.

> [!NOTE]
> The site list names the stacks whose Deploy action **ran**, not the ones that actually
> changed. CodePipeline records a deploy with an identical template as a success and does
> not report whether anything differed.

> [!NOTE]
> **The first notification rule in an AWS account can fail once.** CodeStar Notifications needs the
> service-linked role `AWSServiceRoleForCodeStarNotifications` to create its CloudWatch Events
> managed rule, and that role is created by the first attempt. Creation takes up to 15 minutes, and
> rule creation fails with `ConfigurationException` until it finishes — CloudFormation reports it as
> `Invalid request provided: AWS::CodeStarNotifications::NotificationRule`. Nothing is misconfigured:
> wait and deploy again.

> [!WARNING]
> **Turning `deployNotification` off after it has been on takes the pasted webhook URL with
> it.** CloudFormation deletes what leaves the stack, and the secret goes with it (CDK's
> `Secret` defaults to `RemovalPolicy.DESTROY`). It is recoverable within the Secrets Manager
> recovery window (30 days by default), but turning notifications back on creates a secret
> under a new name, so the URL has to be pasted again.

## Related Files

- CDK: the whole `infra/` directory
- Environment definitions: `infra/config/environments.ts` (committed by the fork),
  `infra/config/environments.example.ts`
- CI/CD: `infra/lib/stacks/pipeline-stack.ts`, `infra/lib/stacks/kukan-stage.ts`
- Deploy notifications: `infra/lib/constructs/deploy-notification.ts`, `infra/lib/lambda/deploy-notification/`
- Dockerfile: `Dockerfile`, `.dockerignore`
- Worker health check: `apps/worker/src/index.ts`
- Web health check: `apps/web/src/app/api/health/route.ts`
- Job queue: `packages/queue/src/postgres.ts` (ADR-058)
- ADRs: `docs/adr/en/020-ecs-fargate-alb-migration.md`, `docs/adr/en/030-cdk-pipelines-deploy.md`,
  `docs/adr/en/031-multi-environment-deploy.md`

## On-Premises Docker Compose Deployment

Production deployment for on-premises and closed networks (LGWAN etc.) without AWS.
It shares the same Dockerfile and switches between development and production with Docker Compose
profiles.

### Architecture

```
Client ─→ Caddy (:80/:443) ─→ web (:3000)
                                    │
                         ┌──────────┤
                         ▼          ▼
                     postgres   opensearch
                         ▲          ▲
                         │          │
                      worker ──→ minio (S3-compatible, pgsty/silo)
```

### Profile design

| Command                               | Services started                                                                                                              |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `docker compose up -d`                | Infrastructure only (for development; `compose.override.yml`, copied from `compose.override.dev.sample.yml`, opens the ports) |
| `docker compose --profile prod up -d` | The full production stack (web + worker + caddy)                                                                              |

### Configuration files

| File                | Purpose                                                           |
| ------------------- | ----------------------------------------------------------------- |
| `compose.yml`       | The unified Compose file (switched by profiles)                   |
| `docker/Caddyfile`  | Reverse proxy configuration (customize TLS, IP restrictions etc.) |
| `.env.prod`         | Production environment variable overrides (gitignored)            |
| `.env.prod.example` | The production environment variable template                      |

### Environment variables

In production Compose, `.env` (development defaults) and `.env.prod` (production overrides) are
layered with `--env-file`. `.env.prod` contains the Docker-internal endpoints
(`http://minio:9000` etc.), overriding the `localhost` values in `.env`.

Values the user must set:

| Variable              | Required | Description                                                                        |
| --------------------- | -------- | ---------------------------------------------------------------------------------- |
| `BETTER_AUTH_URL`     | Yes      | The public URL (e.g. `https://catalog.example.com`)                                |
| `BETTER_AUTH_SECRET`  | Yes      | The auth session secret (32 characters or more)                                    |
| `POSTGRES_PASSWORD`   | Yes      | The password of the bundled PostgreSQL                                             |
| `MINIO_ROOT_PASSWORD` | Yes      | The password of the bundled MinIO                                                  |
| `LOG_LEVEL`           | No       | The pino log level (`trace`/`debug`/`info`/`warn`/`error`/`fatal`, default `info`) |

For every other option see `.env.prod.example`.

### Security considerations

- **TLS termination**: configured in the Caddyfile. Supports Let's Encrypt automatic certificates
  or custom certificates.
- **IP restriction**: configurable with the Caddyfile's `remote_ip` matcher.
- **Sign-in rate limits**: the counts are kept in the DB table `rate_limit`, and the client IP is read from `CLIENT_IP_HEADER` (default `x-forwarded-for`, set by Caddy). On AWS the CDK names `x-kukan-client-ip`, which CloudFront's viewer-request function overwrites (viewers cannot spoof it).
- **Exposed ports**: `compose.yml` opens only Caddy's ports on the host (besides the development
  profile `sso`). The infrastructure services' ports and OpenSearch Dashboards are in
  `compose.override.dev.sample.yml`, for development.
- **Password management**: `.env.prod` is gitignored. On the default passwords
  of PostgreSQL and MinIO, the production web and worker do not start (`packages/shared/src/env.ts`;
  allowed when the service is on localhost, for the E2E tests, which run a production build against
  the development services).
- **DB SSL**: set with `POSTGRES_SSLMODE`. `verify-full` encrypts and also checks the server
  certificate (its issuer and host name); `require` encrypts without checking the certificate.
  AWS (RDS/Aurora PG16+) requires SSL, so CDK sets `verify-full` and pins the CA of the server
  certificate with `rdsCaCertificate` (default `rds-ca-rsa2048-g1`, offered in every Region). The
  CA bundle used for the check is at `/etc/ssl/rds-ca.crt` in the images, and CDK points
  `POSTGRES_SSLROOTCERT` at it (the bundle shared by every Region of the commercial partition,
  fetched at build time with a checksum, so the build fails when AWS replaces it). GovCloud and
  China publish their own bundles, which this one cannot verify (unsupported). On an existing
  environment whose instances use a CA other than `rdsCaCertificate`, the deploy switches the CA
  and the database restarts. To connect on-premises to a PostgreSQL with your own CA under
  `verify-full`, mount the CA file into the web and worker and point `POSTGRES_SSLROOTCERT` at it
  (the `volumes` example in compose.yml).
  On-premises defaults to `disable` because postgres:16-alpine does not support SSL.
- **Preventing direct ALB access**: on AWS the CloudFront VPC Origin keeps the ALB internal (no
  public IP). On-premises, Caddy sits in front as the reverse proxy.

### Deployment procedure

```bash
# 1. Configure the environment variables
cp .env.prod.example .env.prod
# edit .env.prod

# 2. Build and start
#    Upgrading across a migration that earlier images cannot run against, stop the app first
#    (see "A migration older images cannot run against")
docker compose --env-file .env --env-file .env.prod --profile prod up -d --build

# 3. Register the first user (first time only)
#    Open the sign-up page in a browser and register. While there are no users at all,
#    self-registration is enabled and the first registrant automatically becomes a sysadmin (ADR-038).
#    To create one headlessly: pnpm db:create-user --email ... --role sysadmin
#    (it prompts for the password; KUKAN_USER_PASSWORD when there is no terminal)

# 4. Check it works
curl http://localhost/api/health
```

### Related files

- Dockerfile: `Dockerfile` (multi-target, no changes needed)
- Compose: `compose.yml`
- Caddy: `docker/Caddyfile`
- Environment variable template: `.env.prod.example`

## Access Analytics (GA4 Integration)

An access analytics feature for internet-facing environments. GA4 is the measurement platform;
KUKAN itself contains no measurement logic.
In closed networks such as LGWAN it is disabled automatically because
`brandConfig.gaMeasurementId` is unset (the default).

Design decision details: `docs/adr/en/024-ga4-access-analytics.md`

### 4a: Conditionally embedding gtag.js

Controlled by `brandConfig.gaMeasurementId` (`brand-config.ts`). When it is `null` (the default),
gtag.js is not loaded. The fork writes the measurement ID directly (following the ADR-023 policy;
no environment variable is involved).

**What is measured:**

| Item           | Method                              | Extra code                                |
| -------------- | ----------------------------------- | ----------------------------------------- |
| Page views     | GA4 automatic measurement           | None                                      |
| File downloads | Custom event                        | `onClick` on `DownloadButton`             |
| Site search    | Enhanced Measurement auto-detection | None (automatic from the `?q=` parameter) |

**Files to change:**

| File                                          | Change                                      |
| --------------------------------------------- | ------------------------------------------- |
| `apps/web/src/types/brand.ts`                 | Add `gaMeasurementId?: string \| null`      |
| `apps/web/src/brand/brand-config.ts`          | Add `gaMeasurementId: null` as the default  |
| `apps/web/src/app/layout.tsx`                 | Conditionally embed gtag.js with `<Script>` |
| `apps/web/src/components/download-button.tsx` | Send the custom event from `onClick`        |

**The download event:**

```typescript
gtag('event', 'file_download', {
  file_name: displayFilename,
  link_url: href,
  dataset_name: datasetNameOrId,
  resource_id: resourceId,
  format: format,
})
```

### 4b: The analytics dashboard in the admin screens

Fetches data from the GA4 Data API and shows analytics rankings in the admin screens (sysadmin
only).

**Environment variables:**

| Variable           | Purpose                                 | When unset                              |
| ------------------ | --------------------------------------- | --------------------------------------- |
| `GA4_PROPERTY_ID`  | The GA4 property ID                     | The analytics page shows setup guidance |
| `GA4_CLIENT_EMAIL` | The service account's email address     | Same                                    |
| `GA4_PRIVATE_KEY`  | The service account's private key (PEM) | Same                                    |

**The analytics page:**

| Ranking            | Description                                |
| ------------------ | ------------------------------------------ |
| Dataset views      | Page views of `/dataset/{name}`            |
| Resource views     | Page views of `/dataset/.../resource/{id}` |
| Resource downloads | The `file_download` custom event           |
| Search keywords    | Site search from Enhanced Measurement      |

**UI features:**

- Period selection: presets (7 days / 30 days / 90 days / 1 year) + free calendar selection
- Rankings: paginated
- When unset: the menu is still shown, and the page displays GA4 setup instructions

**Data retrieval:**

- Real-time calls to the GA4 Data API + lru-cache (TTL 1 hour)
- Uses the `@google-analytics/data` Node.js client
- Service account authentication

**Files to change:**

| File                                                         | Content                                    |
| ------------------------------------------------------------ | ------------------------------------------ |
| `packages/api/src/services/analytics-service.ts`             | GA4 Data API calls + caching               |
| `packages/api/src/routes/admin.ts`                           | Add the `GET /admin/analytics/*` endpoints |
| `apps/web/src/app/dashboard/admin/analytics/page.tsx`        | The analytics dashboard page               |
| `apps/web/src/components/analytics/analytics-ranking.tsx`    | The ranking display component              |
| `apps/web/src/components/analytics/analytics-date-range.tsx` | The period selection component             |

### Related files (access analytics)

- ADR: `docs/adr/en/024-ga4-access-analytics.md`
- Download button: `apps/web/src/components/download-button.tsx`
- Brand configuration: `apps/web/src/brand/brand-config.ts` (ADR-023)
