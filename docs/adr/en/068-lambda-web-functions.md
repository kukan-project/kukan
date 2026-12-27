# ADR-068: Run the Web on Lambda Web Functions (No NAT, by a Connector and IPv6)

## Status

**Accepted — implemented, tried as a canary on one site of the public demo (<https://demo.kukan.dev>, run by KUKAN's developers in the Tokyo Region; “demo” below) (§Canary), and since adopted by all of the demo's sites. No longer experimental as of 2026-12-26. The default stays `fargate`; a future release is to make `web-function` the default** — 2026-11-18

Let the web in AWS environments run on **Lambda Web Functions** as well as on ECS Fargate + ALB.
Web Functions run an ordinary Node HTTP server that listens on a port, so the main reasons ADR-020
turned Lambda down (OpenNext is needed; the single origin of ADR-012 breaks) no longer apply. What
remains in the way is the DuckDB inside the web (ADR-032's query child process, ADR-055's OData
feed) and the way out to the VPC.

For the way out, making the egress network connector **DualStack** and leaving over IPv6 through
the existing internet gateway is expected to avoid a NAT. The only destination without IPv6 is
Bedrock Runtime in Tokyo, which is reached through an interface endpoint. Web Functions are Arm64
only, but the web and worker already run on arm64 Fargate (the default), and an arm64 build
environment exists.

**ECS Fargate stays the default, and each environment can choose Web Functions instead**
(§Decision 1), since Web Functions are new and not yet run on a real site. Where an environment
chooses them, they replace the web part of ADR-020, and ADR-049 (shared ALB) remains only for
Fargate environments. The worker stays on ECS Fargate (§Out of scope). Docker Compose (development, on-premises, closed networks)
is unaffected.

> **This ADR is a draft written with Claude Code from a design conversation.** The Web Functions
> specification comes from the official documentation as of 2026-10-17, prices from the AWS Price
> List API, and the web's touch points from the source on develop (`2de25638`). Stage 1
> measurements are in §Context 4. On 2026-11-18, §Context 3 and 6 and §Decision 2, 7 and 9 were
> revised for the CDK L2's release (§Context 6) and the source on develop (`b1522f90`). The same day,
> §Decision 1, 2, 3 and 8 and §Canary were revised for the implementation and the canary, and the ADR accepted.

## Context

### 1. Lambda Web Functions (announced 2026-10-12)

A third form of Lambda; the existing Lambda is renamed Event Functions.

| Item                | Detail                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------ |
| How it runs         | An HTTP server listening on `AWS_LAMBDA_HTTP_ENDPOINT`. No adapter                               |
| Environment         | 2 vCPU / 2 GB fixed, Arm64 only (not selectable), Node.js 24 and 26 (`nodejs24.x`, `nodejs26.x`) |
| Concurrency         | Up to 128 requests per environment (default 64, `maxConcurrencyPerEnvironment`)                  |
| Startup             | Must start listening within 10 seconds. Scales to zero about 6 minutes after the last request    |
| Requests            | Up to 900 seconds. Response streaming. HTTP/1.1 only, no WebSocket                               |
| Packaging           | Zip only (in a versioned S3 bucket). No container images                                         |
| Runtime patches     | Applied automatically; cannot be pinned                                                          |
| Inbound             | Always a public endpoint. No PrivateLink. Protected by CloudFront OAC and `IamAuth`              |
| Outbound            | Without a connector, directly over Lambda's public IPv4. With one, from the VPC's subnets        |
| Billing             | Active CPU time + memory used × the time an environment lives + requests + data transfer         |
| Regions (at launch) | us-east-1, us-east-2, us-west-2, ap-northeast-1, eu-west-1 (not Osaka)                           |

A connector replaces the default way out, and its network interfaces get no public IPv4 (there is
no setting for one). The documentation says "IPv4 destinations need a route to a NAT gateway, IPv6
destinations a route to an egress-only internet gateway". IPv6 addresses are global in themselves,
so `::/0 → internet gateway` in a public subnet also works (an egress-only gateway refuses inbound
by route; a security group refusing it makes that unnecessary).

### 2. What became of ADR-020's reasons against Lambda

| ADR-020's reason                                    | With Web Functions                                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Needs OpenNext; incompatible with the single origin | **Gone.** `server.js` runs as is; the difference is a few lines of listen address    |
| Next.js standalone cold start of 1–3 s              | Starting from zero remains, but one environment takes many requests and scales ahead |
| INIT-phase billing erodes the cost advantage        | A different billing model (active CPU time)                                          |
| Kept warm, it costs about as much as Fargate        | Idle time is not billed for CPU, and memory is billed as used, not as held           |

### 3. Where the web reaches, inside and outside the VPC

Taken from the source on develop.

| Destination                                  | Use                              | Path (this ADR)                  |
| -------------------------------------------- | -------------------------------- | -------------------------------- |
| PostgreSQL (RDS / Aurora, isolated)          | Everything                       | Connector                        |
| OpenSearch (isolated)                        | Search                           | Connector                        |
| The worker's `/wake` (Cloud Map, ADR-058 §3) | Job notification                 | Connector                        |
| S3                                           | Storage adapter, DuckDB          | Gateway endpoint (existing)      |
| Bedrock Runtime (Converse, InvokeModel)      | Query embedding, AI suggestions  | **Interface endpoint**           |
| GA4 Data API (`*.googleapis.com`)            | Access statistics (ADR-024)      | IPv6                             |
| OpenAI-compatible APIs (`baseUrl`)           | AI adapter                       | IPv6 (the official API has AAAA) |
| Secrets Manager                              | Secrets at startup (§Decision 5) | Interface endpoint (existing)    |

Not going out: authentication (no social login, no mail), DuckDB extensions (autoinstall is off),
fetching external URLs (the worker's Fetch only), STS (credentials arrive in environment variables,
and DuckDB's `credential_chain` reads them there), and the `/api`, `/odata` and download routes (an
in-process `app.fetch`). Rechecked on develop (`b1522f90`) on 2026-11-18: no new destinations.

Secrets Manager already has an interface endpoint, which the shared infrastructure places in the
isolated subnets for the site DB bootstrap. Its private DNS is on, so the connector resolves it to
addresses inside the VPC and does not use the IPv6 path (the dedicated VPC in stage 2 had no such
endpoint, and reached it over IPv6).

`OPENAI_BASE_URL` and `OLLAMA_URL` can name any host in a site's settings. In an environment that
chooses Web Functions, a host outside the VPC must be reachable over IPv6 (have an AAAA record):
with no NAT, an IPv4-only host on the internet is unreachable. A host inside the VPC (a private IPv4
address) is reached through the connector, like the DB (its security group allows the connector).

Bedrock Runtime in Tokyo has no IPv6. The official endpoint list has only
`bedrock-runtime.ap-northeast-1.amazonaws.com`, which has no AAAA, and the dual-stack names
(`*.api.aws`, `*.dualstack.*`) do not resolve. `bedrock-mantle.ap-northeast-1.api.aws` has an A
record only. The VPC documentation's table of services that support IPv6 lists Amazon Bedrock with
"Public endpoints support IPv6: Yes", but looked up again on 2026-11-18, none of the Bedrock
endpoints in Tokyo, us-east-1 or us-west-2 (`bedrock`, `bedrock-runtime`, `bedrock-agent-runtime`,
`bedrock-mantle`) had AAAA. Go by DNS, not by the table.

### 4. Stage 1 measurements (2026-10-17, Tokyo, without DuckDB)

A dependency-free Node probe was deployed as a Web Function to check what the web's query path
assumes (`services/child/host.ts`, `serve.ts`, `process-memory.ts`). The code is in
`spike/adr-068/`, as is stage 2's below.

| Question                              | Result                                                                                                                                                      |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Can it `fork`                         | Yes (about 27 ms per child)                                                                                                                                 |
| Can a child raise its `oom_score_adj` | It can write it, but the OOM behaviour below makes it moot                                                                                                  |
| cgroup memory limit                   | **None** (no memory files under `/sys/fs/cgroup`). `os.totalmem()` returns the environment's (about 2.4 GB)                                                 |
| Past 2 GB                             | **The whole environment stops** (`Runtime.OutOfMemory` → `spinDownStart`). Every in-flight request fails; a new environment was listening about 0.2 s later |
| What a child could allocate           | Up to 1900 MB without trouble                                                                                                                               |
| `/tmp`                                | 525 MB, shared by every request. `ENOSPC` past it. The code directory is read-only (`EROFS`)                                                                |
| OS                                    | Amazon Linux 2023, glibc 2.34, arm64, 2 vCPU                                                                                                                |
| V8 heap limit                         | 1408 MB (the documentation says 1024 MB)                                                                                                                    |
| Startup                               | 6–8 ms to listening (the probe alone)                                                                                                                       |
| Environment variables                 | The execution role's credentials (`AWS_ACCESS_KEY_ID` etc.) are there as values                                                                             |

Also: an endpoint's rate limit accepts only 0 or steps of 100. Two log groups are created,
`<name>` and `<name>.local`.

### 5. The child process still earns its place

What decided the child process in ADR-032 (open issue 2) was "giving back the memory a query
leaves behind" (480–525 MB stayed in-process; a child's exit returns it). Having the kernel pick
the child on OOM was the backstop covering the monitor's interval. Web Functions lose only the
backstop, and the deciding reason weighs more (2 GB shared by up to 64 requests). The parent's RSS
budget with `SIGKILL`, stopping at a timeout, isolating a native crash, and keeping credentials out
of the child's environment (last row of §Context 4) all still work.

### 6. CDK support (as of 2026-11-18)

| Layer          | State                                                                                                                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CloudFormation | `AWS::Lambda::WebFunction`, `WebFunctionRevision`, `WebFunctionEndpoint`, `NetworkConnector`, `ResourcePolicy`                                                                                  |
| CDK L1         | `CfnWebFunction`, `CfnWebFunctionRevision`, `CfnWebFunctionEndpoint`, `CfnNetworkConnector`. 2.277.0 removed `ElasticIpConfiguration` from `VpcEgressConfiguration`                             |
| CDK L2         | **Released in 2.276.0** (aws-cdk#39210): `WebFunction`, `WebFunctionCode`, `WebFunctionEndpoint`, `NetworkConnector` in the stable `aws-lambda`. The same release added `authType` to endpoints |
| CloudFront     | OAC origin type `lambda` (`OriginAccessControlOriginTypes.LAMBDA`), signing `always-amz-auth`. The existing L2 takes an origin's `originAccessControlId`                                        |

What the L2 does that bears on KUKAN:

- **Where the code sits.** The code cannot sit in the CDK bootstrap bucket (it needs versioning,
  read access for the Lambda service, and no AWS-managed KMS key). The L2's
  `WebFunctionCode.fromAssetToManagedBucket()` creates one bucket per stack, copies the asset into
  it and pins the written version ID on the revision. The custom resource of our own that this ADR
  expected is no longer needed.
- **Referencing a connector.** A connector in the same stack pins the revision to its latest
  version at deploy time, and the deployment that updates the connector replaces the revision too.
  A connector defined in another stack is rejected at synthesis; the only way across is a pinned
  version ARN (`NetworkConnector.fromNetworkConnectorVersionArn()`), and then the function stays on
  the old version after a connector update until the ARN is changed.
- **Resource policy.** One per function. Grants from an endpoint's `grants.invoke()` and from
  `addToResourcePolicy()` go into a single `AWS::Lambda::ResourcePolicy`. CloudFront's OAC is
  allowed by passing `cloudfront.amazonaws.com` with `aws:SourceArn` to `grants.invoke()`.
- **Execution role.** Passed as `role`. The connector's `operatorRole` is a separate role (reusing
  the execution role would let the function's code manage network interfaces).

## Options considered

### A) Stay as is (ECS Fargate + shared ALB) — the baseline

### B) Web Functions + connector + NAT Gateway — rejected

The plainest, but a NAT Gateway costs $0.062/h ($45.26/month) + $0.062/GB in Tokyo, nearly
cancelling what small saves, and breaks ADR-020's "no NAT".

### C) Web Functions + connector (DualStack) + an interface endpoint for Bedrock — adopted (proposed)

Leave over IPv6 through the existing internet gateway; reach only Bedrock, which lacks IPv6,
through an interface endpoint (one per VPC, shared by every site).

### D) No connector (use the DB and OpenSearch from outside the VPC) — rejected

RDS Data API means a different Drizzle driver, two ways to the DB between AWS and Compose (against
the rule of no adapters where environments do not differ). The DB is not made public. OpenSearch
is headed for retirement (ADR-061) and not worth the work.

### E) Make the worker an Event Function to drop the web's connector — rejected

Only the `/wake` path goes away; the DB and OpenSearch still need the connector. The worker would
itself sit in the VPC and need a NAT for Fetch — the NAT only moves.

## Decision (proposed)

### 1. Switching between the two (Fargate by default)

- Add `webCompute: 'fargate' | 'web-function'` to the environment configuration, defaulting to
  `fargate`. As with `cpuArchitecture` (`infra/lib/cpu-architecture.ts`), one table states what it
  means and every place reads it.
- Per environment. Mixing per site would need both an ALB and a connector in the shared
  infrastructure, and multiply the combinations.
- No branches in the application code. These are harmless either way and go in unconditionally:
  - Listen on `AWS_LAMBDA_HTTP_ENDPOINT` when it is set (unchanged otherwise)
  - Without a cgroup, watch the environment through `/proc/meminfo` (§Decision 4)
  - Store sign-in rate limiting in the DB (§Decision 6; also better for Fargate with several tasks)
  - Take the client's IP from the header CloudFront's viewer-request function sets (CloudFront is in front either way)
  - Fetch secrets from Secrets Manager when they are not in the environment (§Decision 5; on ECS
    they are injected, as today)

  **Supplement (2026-10, v0.36.0):** These five are implemented. `apps/web/start.mjs` reads the
  listen address; without a cgroup the memory limit comes from `AWS_LAMBDA_FUNCTION_MEMORY_SIZE`.
  Rate limits live in the `rate_limit` table, and the client IP comes from `x-kukan-client-ip`,
  which the viewer-request function overwrites (`CLIENT_IP_HEADER`). Secrets are read at startup
  from the ARNs listed in `SECRET_ARNS`.

- Three branches in the CDK: the site's web (`WebService` or a Web Function), the shared
  infrastructure (shared ALB and VPC origin, or IPv6, connector and the Bedrock endpoint), and the
  CloudFront origin (`cdn.ts` takes a `cloudfront.IOrigin`, so it is a swap). The worker, DB,
  OpenSearch and Cloud Map are common; only what their security groups allow changes, the web or
  the connector.
- Switching recreates the web's resources, but CloudFront and the domain stay, so DNS does not
  change.
- The web's part of the shared infrastructure is set by two settings: `sharedAlb` (the shared ALB
  and VPC origin) and `webFunctionNetwork` (IPv6, the connector security group, the Bedrock
  endpoint), defaulting from `webCompute` (the ALB alone for fargate, the network alone for
  web-function). The one a `webCompute` needs cannot be `false`.
- Switching a deployed environment takes **two deploys, either way**. A pipeline deploys the shared
  stack before the sites, so adding something shared takes one deploy, but removing what a site
  still uses can only follow the sites' move. The first deploy sets the one that keeps the old
  (`sharedAlb: true` towards web-function, `webFunctionNetwork: true` towards fargate) while the
  sites move; the second removes it. Switching is rare, so the steps are written down (the system
  admin guide's Web Functions page) rather than automated.
- A future release is to make `web-function` the default `webCompute`. Web Functions need the
  multi-site shape, so single-site environments are given notice to move before then. An
  environment that stays on Fargate after the change sets `webCompute: 'fargate'` explicitly.
- `web-function` was experimental at first. With all of the public demo's sites running on it, it
  no longer is, as of 2026-12-26. A path nobody uses goes stale, so the public demo
  keeps using it, CI builds the zip, and the synth snapshots cover both.

### 2. Network

- Give the VPC and public subnets IPv6 CIDRs and add `::/0 → internet gateway`. RDS, OpenSearch
  and ECS (the worker) stay on IPv4. The subnets' /64s are `AWS::EC2::SubnetCidrBlock`
  associations: as a subnet's `Ipv6CidrBlock`, CloudFormation replaces the existing subnet (seen in
  a change set against demo), and every site's tasks and the shared ALB are in the public subnets.
- The connector is `DualStack`, in public subnets (two or more AZs). **Each site stack has its own
  connector; the shared infrastructure has one security group for them.** The security group is
  outbound-only, and RDS, OpenSearch and the worker allow it. Site stacks receive it through an SSM
  parameter, as they receive `sg/web` today, and never modify the shared security groups.
  - The connector sits in the function's stack because the L2 references a connector in another
    stack only by a pinned version ARN (§Context 6). A shared connector would mean rewriting every
    site's version ARN on each connector update; a per-site one updates the connector and replaces
    the revision in one deployment.
  - A connector per site adds no cost. Network interfaces have no hourly charge, the connector's
    interfaces get no public IPv4, and the price list has no item for connectors. The only thing
    that grows is address use in the public subnets.
  - The security group is shared, as `sg/web` is today, so that the DB, OpenSearch and worker
    rules stay inside the shared infrastructure. Per-site groups would have sites add rules to the
    shared security groups.
- One interface endpoint for Bedrock Runtime in the shared infrastructure (ADR-041), in one AZ:
  $0.014/hour in Tokyo ($10.22/month) plus $0.01/GB processed.
  While that AZ is down, AI suggestions and query embedding stop and everything else works; they
  come back with the AZ.
- A connector works only with `HomeRegion` endpoints (no multi-Region).

### 3. Inbound

CloudFront → Web Function (`IamAuth` + OAC). The origin request policy is already
`AllViewerExceptHostHeader` (forwarding Host gives 404). IP restriction already happens in the
CloudFront Function, so nothing replaces the ALB's security group. A web-function environment has
no shared ALB by default (`sharedAlb`, §Decision 1).

The last `X-Forwarded-For` value becomes a CloudFront address. Whatever uses the client's IP takes
it from `x-kukan-client-ip`, which the viewer-request function overwrites with the viewer's address
on every request (`CLIENT_IP_HEADER`). `CloudFront-Viewer-Address` is not used: it carries the source
port, which Better Auth cannot read as it is.

### 4. Memory and disk

- Without a cgroup, the environment-wide check (the container bound in `host.ts`) uses
  `MemTotal - MemAvailable` from `/proc/meminfo`. The limit is the function's configured memory
  (`AWS_LAMBDA_FUNCTION_MEMORY_SIZE`), not `os.totalmem()` (about 2.4 GB for a 2 GB function).
  OData's capacity reads the same figure and names its source `web-function` (falling back to
  `host` would give the larger figure and a warning).
- Re-divide the 2 GB among `maxConcurrencyPerEnvironment`, `QUERY_MAX_CONCURRENT` and the OData
  slots. Without the OOM backstop, make the poll interval or the headroom conservative.
- Fit DuckDB's spill limit (`max_temp_directory_size`) to the shared `/tmp`.

### 5. Secrets

A revision takes only environment variables (KMS-encrypted); there is no reference to Secrets
Manager. Fetch from Secrets Manager at startup (reachable over IPv6). Baking values into
environment variables means a new revision for every secret change.

### 6. Sign-in rate limiting

Better Auth's rate limiter records in process memory by default. Environments come and go and
split the record, so store it in the DB.

### 7. Build and deploy

- Build a zip for AWS: Next.js standalone, `query-child.mjs`, the **glibc**
  `@duckdb/node-bindings-linux-arm64` (with `libduckdb.so` beside it), DuckDB extensions for
  `linux_arm64`, and an entry file moving the listen address into `HOSTNAME` and `PORT`. A separate
  artifact from the Docker image (alpine, musl). The glibc arm64 binaries come from the build's
  install with `libc: [glibc]` and `cpu: [arm64]` added to `supportedArchitectures` (checked in stage 2c).
- **The static files stay out of the zip and are served by CloudFront from a bucket of the site's
  own** (added 2026-11-27). Web Functions take at most 512 MB unzipped, not adjustable. DuckDB 2.0
  grew the binding and extensions until the zip reached 570 MB; leaving out the aws extension
  (credentials are read from the environment) brought it to 504 MB, with no room left.
  `/_next/static/*` (about 87 MB) and `/vendor/ibis-office/*` (about 111 MB) already have behaviors
  of their own in CloudFront; only those two take a bucket with OAC as their origin.
  - The Dockerfile's `web-function-static` target takes the static files from the same build as the
    zip. A `BucketDeployment` uploads them before the function, and never deletes old ones
    (`prune: false`): a page left at the edge or in a browser names the last deploy's hashes.
  - Cache-Control is split as `next.config.ts` splits it: the hashed files and ibisOffice's `pkg`
    and `assets` immutable, its boot page and the rest `max-age=0`.
  - The `.wasm` files are compressed with brotli and uploaded from a target of their own
    (`web-function-static-wasm`) with `Content-Encoding: br` (added 2026-12-27): CloudFront does not
    compress a file over 10 MB. ibisOffice goes from 99 MB to 26 MB, DuckDB from 34 MB to 7 MB.
  - The headers the web gave them (`next.config.ts`'s security headers, and under the ibisOffice
    directory CORS and the proxy's CSP) come from CloudFront response headers policies. The CSP is
    built by `ibisOfficeBootPolicy` in `@kukan/shared`, shared with the web, with the site's names
    fixed at the deploy.
  - A Fargate site keeps serving them from the web.
- Build the zip keeping symlinks (`zip -y`), not relying on `aws lambda-web deploy`'s packaging.
- Build it on the ARM CodeBuild the pipeline already uses for assets
  (`LinuxArmBuildImage.AMAZON_LINUX_2023_STANDARD_3_0`, `infra/lib/cpu-architecture.ts`). It is the
  same Amazon Linux 2023 (glibc) as the Web Functions environment, so no QEMU and no fetching for
  another OS. Where the Docker `deps` stage installs musl only through `supportedArchitectures`,
  the zip takes the glibc binding.
- The zip is built by the CDK asset bundling, so inside synth. An arm64 environment's pipeline
  synthesizes on ARM with Docker on, whatever `webCompute` says. CDK Pipelines synthesizes a pushed
  commit with the synth settings it has, and updates its own settings only by self-mutation after a
  synth passes: turning Docker on in the switching commit would fail that synth and go no further.
  An x86_64 environment deploys the pipeline stack by hand before pushing the switch.
- **CloudFormation gets the synth output without the zips.** CDK Pipelines hands the synth output
  (the whole `cdk.out`, `Synth_Output`) to every CloudFormation action as well, and that input may
  be at most 256 MB. There is one zip per brand (about 140 MB each), so two brands pass the limit
  (demo's four stopped there). CloudFormation reads only the templates, and the Assets stage has
  put the zips in S3 by then. The pipeline therefore adds an action to the Assets stage
  (`StripAssets`) that copies the output without the `asset.*` entries, and points the
  CloudFormation actions at the copy. Every pipeline does this whatever `webCompute` says, so the
  pipeline keeps its shape across a switch and the code has no fork. A Fargate environment's
  output (Docker build contexts of source only, a few MB each compressed in CI) is far from the
  limit, but CloudFormation does not read it either. CDK Pipelines has no setting for this, so the
  built pipeline is rewritten at the L1.
- **The synth's assets carry over to the next synth.** The Docker builds of each brand's zip and
  static files take about 100 s a brand, one after another. The synth's CodeBuild gets a fresh
  host every time, so even a change that leaves web alone (one line of settings) built them all
  again. A web asset's hash comes from its sources (per `.dockerignore`) and build args, and CDK
  skips the bundling when output of the same hash is in `cdk.out`. So in a
  `webCompute: 'web-function'` environment the synth's CodeBuild gets an S3 cache (a bucket of its
  own, expiring after 7 days) that carries the web assets over (`infra/lib/synth-cache.ts`). They
  are put back before the synth and, only when the synth passes, the web assets it used are saved
  as one tar. A tar, so that nothing the cache's globs would not match (dot files) is dropped. Only
  on a pass, because the zip's pages name the static files by build ID, so a brand's zip and static
  files must not come from different builds (a synth that fails part way can leave only one).
  `cdk synth` only adds to `cdk.out`, so before saving, the `asset.*` entries no asset manifest
  names are removed, keeping old ones out of the synth output. The hash comes from all the sources
  but `infra/`, `docs/` and `*.md`, so this helps a deploy that changes only those; a deploy that
  changes the sources builds every brand again. While the sources stay the same, what the build
  fetches (DuckDB's extensions) stays as it was too.
- **The brands are built in parallel.** CDK bundles the assets one by one, so the first asset that
  needs bundling builds the zip and static files of every brand in the environment, and each asset
  takes its output from there (`infra/lib/constructs/web-function-builds.ts`). A change to the
  sources changes every brand's hash, so building them all wastes nothing (only a brand added to an
  unchanged tree builds the existing brands once more). The shared `web-function-deps` is built
  once first, then the brands `KUKAN_WEB_BUILD_CONCURRENCY` at a time. A Next.js build takes a few
  GB, so the pipeline gives a Web Functions environment's synth a LARGE instance (ARM, 16 GB) and
  builds 3 at once. A manual deploy without the variable builds one by one, as before.
- Build with the L2 (`aws-cdk-lib` 2.276.0 or later). Pass the code with
  `WebFunctionCode.fromAssetToManagedBucket()` and leave the copy and version-ID pinning to the L2
  (§Context 6). The bootstrap is left alone. Whether the L2's packaging drops `*.pem` is to be
  checked once built.
- The connector is created in the site stack, with the function (§Decision 2).
- **The execution role gets a fixed name, different from the Fargate task role's.** The shared
  OpenSearch's FGAC (ADR-069) has the shared stack map roles by fixed names, from the site list
  alone. The Web Function's execution role gets a fixed name too (e.g. `<prefix>-web-function`),
  and the shared stack maps, per site, both the Fargate task role and the Web Function execution
  role, whatever `webCompute` says.
  - Not the task role's name: on the switching deployment CloudFormation creates the new role
    before deleting the old one, so a shared name fails with "already exists".
  - Both are always mapped so that search keeps working through the switch. Choosing the mapping
    by `webCompute` would have the shared stack's deployment drop the old role first, and the web
    could not search until the site deployed. A mapped role that does not exist yet only benefits
    someone who can create a role of that name in the account.
- Check automatic revision cleanup (old revisions no endpoint routes to go at the limit) and what
  happens to the old revision on replacement.
- Runtime patches cannot be pinned; the web alone leaves the digest pinning (of the base image).

### 8. DB connections

Every environment gets its own pool. Set `maxEnvironments` so that it times the pool size stays
inside the DB's limit.

A tight `maxEnvironments`, though, returns 429 on ordinary use (seen in stage 2c). The dynamic limit
on what one environment takes at once **starts at two requests on a fresh environment and rises with
use toward `maxConcurrencyPerEnvironment`** (64 by default). With `maxEnvironments: 2`, repeated bursts
of parallel requests each held for 2 s were taken 4 → 18 → 63–73 → 82–100 → 115 at a time across the two
environments (`spike/adr-068/concurrency.sh`). A request over the limit is refused without waiting,
with a 429 `Platform.EndpointMaxEnvThrottle`.

Environments go to zero when unused and are rebuilt on redeploy, so the quieter a site, the more often
its first burst meets that low starting limit. The dashboard sends bursts (Next.js prefetching and the
count requests), and with a limit of 2 its loading failed now and then; with 10 it did not (a burst of
60 parallel requests started five environments and all returned 200).

So keep `maxEnvironments` from being too tight, and keep the DB's connection limit by a small pool
per environment. The settings sit in a `webFunction` section, named apart from KUKAN's own
"environments" (dev, demo): `maxInstances` (AWS's `MaxEnvironments`) and `dbPoolMax`
(`WEB_DB_POOL_MAX`). The defaults are small 4 × 2, medium 10 × 5, large 20 × 10, the product about
the Fargate web's maximum (small 2 × 5 and so on). Four small sites (db.t4g.micro, about 112
connections) come to 86 in the connection budget (100 on Fargate). One instance takes many requests
at once, but they spread over instances and queries are short, so a small pool should mean short
waits. The values are to be tuned against real sites.

### 9. Node major version

The Web Functions runtime is `nodejs24.x` only (as of 2026-11-18), and the documentation does not
say whether it follows the Event Functions' `nodejs26.x`. Running the web on different Node majors
in Web Functions and Fargate environments would run the same web on two versions, with CI likely
covering one, and the packages shared by the web and worker would have to target the lower one.

So **raising the Node major is conditional on the Web Functions runtime supporting that version.**
Until it does, every environment stays on the current version. Raising it is delayed; the versions
never stay split.

The Web Functions runtime has since added `nodejs26.x` (Supported as of 2026-12-16), which meets
this condition, and every environment moved to Node 26.

## Stage 2 (pass or fail)

In place of the stage 1 probe, a server bundling KUKAN's query parts (`runQueryInProcess`,
`@kukan/lake`'s `openDuckdb`), joined by a connector to §Decision 2's network built in a VPC of its
own (2026-10-17, `spike/adr-068/stage2a` and `stage2b`). Last, the whole web (the Next.js
standalone) went on the same connector (`stage2c`, with an `IamAuth` endpoint).

| What to check                                  | Passes when                                       | Result                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Zip size and deployment                        | It deploys and listens within 10 seconds          | ✓ 167 MB unpacked (DuckDB binding 61 MB, four extensions 104 MB), 59.6 MB zipped. Listening in 8 ms. `INSTALL` and `LOAD` work with the extensions in the read-only code directory                                                                                                                                                                                                                         |
| DuckDB in the query child                      | `/query` and OData's way return results           | ✓ A 109 MB Parquet (1.2 million rows) loaded under a 256 MB limit, aggregated and sorted in 1.3–1.7 s. In-process DuckDB (OData's way) in 0.84 s                                                                                                                                                                                                                                                           |
| A heavy query                                  | The budget stops the child; the environment stays | ✓ A query with DuckDB allowed 1.5 GB was stopped at the budget (613 MB) with a 400. The environment went on                                                                                                                                                                                                                                                                                                |
| RDS, OpenSearch, `/wake` through the connector | Reached, with latency close to Fargate's          | ✓ RDS over TLS (certificate verified) connected in 141 ms; `SELECT 1` round trips had a 0.58 ms median. OpenSearch and `/wake` take the same path (a private address in the VPC), so RDS stood in                                                                                                                                                                                                          |
| IPv6 egress                                    | GA4 and Secrets Manager reached without a NAT     | ✓ Secrets Manager (107 ms), the GA4 API and OpenAI were reached; IPv4-only hosts were not. S3 through the gateway endpoint, Bedrock Runtime through its interface endpoint (an address in the VPC). The 109 MB aggregation through the connector took 2.0 s                                                                                                                                                |
| Billing                                        | What memory is billed on; the VPC transfer rate   | ✓ Checked against the bill (Billing as measured, below). Memory is billed as used, not as held (2 GB). Transfer to the VPC was counted on the Lambda side as cross-AZ at $0, but the volume was too small to be sure                                                                                                                                                                                       |
| The whole web (Next.js)                        | It starts and answers SSR and API requests        | ✓ 330 MB unpacked, 108 MB zipped (accepted past the 250 MB limit of Event Functions). SSR pages, static files, DB-backed APIs, the CKAN-compatible API, the first sign-up (sysadmin) and creating a dataset all worked. A 23 MB upload (straight to a presigned URL) took 0.3 s; a 23 MB download through the web took 2.8 s. The first request on a new environment took 2.5–2.6 s, later ones 0.08–0.4 s |

What the checks turned up:

- `aws lambda-web deploy` leaves `*.pem` out of the package (to keep private keys out). The
  certificate bundle went in under another extension; check whether a CDK build has the same rule.
- DuckDB's httplib HTTP client gets no response inside Web Functions (the default and curl do).
  KUKAN uses the default.
- A URL signed with local credentials can be refused on conditions of the signer's (such as source
  IP). The web signs with its own role, so it is unaffected.
- pnpm's standalone output holds many symlinks (235 here). The zip was built by hand (`zip -y`, links
  kept), put in a versioned bucket, and given to the revision.
- Next.js's trace takes DuckDB's `duckdb.node` but not `libduckdb.so` (as in the image).
  `duckdb.node` looks beside itself (`$ORIGIN`), so placing it there needs no `LD_LIBRARY_PATH`.
- Calling an `IamAuth` endpoint directly needs SigV4 with `X-Amz-Content-SHA256` signed. curl 7.81's
  signing got 403; the AWS SDK's signer passed (with CloudFront OAC in front, CloudFront signs).
- With `maxEnvironments: 2`, the dashboard's loading failed now and then with 429
  (`Platform.EndpointMaxEnvThrottle`), since a fresh environment takes only two requests at once. It
  never reaches the application, so its logs show nothing (§Decision 8).
- Responses felt faster than demo's Fargate (small, 0.25 vCPU / 0.5 GB). The environment has 2 vCPU /
  2 GB with CPU billed as used; holding 2 vCPU / 2 GB on Fargate (arm64) costs about $65 a month. The
  conditions differ, though: one dataset in the probe's DB, PostgreSQL search, AI off.

### Billing as measured (the bill for 2026-10-17)

The bill for the three test functions on 2026-10-17 (Cost Explorer) was matched against the
CloudWatch metrics (`AWS/Lambda/Web`), which outlive the functions.

| Usage type (Tokyo, arm64)  | Quantity      | Rate (matches the Price List) | Matched against                                                                                                                                                     |
| -------------------------- | ------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Web-vCPU-Second-ARM`      | 79.879 vCPU-s | $0.0000322421 / vCPU-s        | The sum of `EnvironmentCPUTime`, 79.879 s: the CPU time used, exactly                                                                                               |
| `Web-Memory-GB-Second-ARM` | 3,480 GB-s    | $0.0000042688 / GB-s          | Environments lived 12,167 s in all; held memory would be 24,334 GB-s. Memory used × time alive, per minute, gives 3,420–3,905 GB-s (weighted by average to maximum) |
| `Web-Request-ARM`          | 1,737         | $0.30 / million               | Equals the sum of `ExecutedRequests`                                                                                                                                |
| `DataTransfer-xAZ-In/Out`  | 0.00004 GB    | $0 on the bill                | Transfer to the VPC through the connector. Not to be read as free (see the note below)                                                                              |

- **Memory is billed as used:** the memory an environment used (`EnvironmentMaxMemoryUsage`) × the
  time it lived. The whole web's environments used about 0.3 GB (up to 851 MB where DuckDB queries
  ran).
- An environment lives about 6 minutes after its last request, its memory billed all the while (its
  CPU not).
- Tokyo is about 1.16 times us-east-1 (memory $0.0000036667, vCPU $0.0000276944); requests cost the
  same.
- The Price List (`AWSDataTransfer`) has xAZ-In/Out at $0.00 at any volume, but EC2 cross-AZ
  transfer is normally charged under `DataTransfer-Regional-Bytes` ($0.01/GB), so it is not to be
  read as free. `AWSLambda` has no entry for it. At the tested volume (0.00004 GB) even $0.01/GB
  shows as 0, so the two cannot be told apart.
- The tests called the functions without CloudFront, so internet transfer (0.047 GB at $0.114/GB)
  was billed to Lambda. How it is billed behind CloudFront is to be checked once the CDK is built.

## Cost (small, per month)

Tokyo prices (Price List API; Web Functions confirmed against the bill). Web Functions usage is
estimated from two weeks of demo's Main site (small): 160k requests a month (the ALB's
`RequestCountPerTarget`, i.e. CloudFront cache misses) and Fargate CPU at 1.37% on average (of
0.25 vCPU), about 54 ms of CPU per request. An environment lives as long as requests come less than
6 minutes apart, so one environment at 0.3 GB is taken to live all month.

| Kind                              | Item                                              | Per month                                              |
| --------------------------------- | ------------------------------------------------- | ------------------------------------------------------ |
| Goes away (per site)              | The web's Fargate (0.25 vCPU / 0.5 GB × 1, arm64) | $9.00                                                  |
|                                   | The web task's public IPv4                        | $3.65                                                  |
| Goes away (once every site moves) | Shared ALB (hourly)                               | $17.74 + LCU                                           |
|                                   | The ALB's public IPv4 (2 AZs)                     | $7.30                                                  |
| Added (shared)                    | Bedrock Runtime endpoint (1 AZ)                   | $10.22 + $0.01/GB                                      |
| Added (per site)                  | Web Functions usage (160k requests/month)         | about $3.7 (memory $3.32 + CPU $0.29 + requests $0.05) |
|                                   | Transfer between Web Functions and the VPC        | $0 in the tests (too small to be sure)                 |

The baseline is arm64 Fargate (vCPU $0.04045/h, GB $0.00442/h; the web and worker default to
arm64). Expected saving: about $24/month for one site ($37.69 + LCU gone, about $14 added), about
$42/month for three ($63 + LCU gone, about $21 added).

### Break-even at medium / large

Web Functions usage comes to "the environments always alive × $3.3 a month (0.3 GB) + about $2.0
per million requests ($1.74 for 54 ms of CPU, $0.30 for the requests)". Fargate is taken at its
minimum task count.

| Scale  | The web's Fargate (minimum, IPv4 included) | Requests a month at which Web Functions cost more    |
| ------ | ------------------------------------------ | ---------------------------------------------------- |
| medium | 0.5 vCPU / 1 GB × 1 = $21.64               | about 6–9 million (3 to 1 environments always alive) |
| large  | 1 vCPU / 2 GB × 2 = $79.26                 | about 26–36 million (8 to 2)                         |

- Fargate grows past its minimum as traffic rises, so this break-even leans against Web Functions.
- The 54 ms is demo's, mostly browsing. Sites heavy on DuckDB queries or search use more, which
  lowers the break-even.
- How many environments live depends on concurrent requests and on a fresh environment taking only
  two at once (§Decision 8). In stage 2c's steady clicking, 120 requests a minute reached 8
  environments.

## Canary (2026-11-18, the demo main site)

Of demo's four sites, main alone was switched to a Web Function by hand (only the shared stack and
main's site stack, with `--exclusively`; the other three stayed on Fargate, and so did the shared ALB).

- The first `cdk diff` showed both public subnets replaced (§Decision 2); they were made
  associations before the deploy
- The top page, lists, the API and `/api/health` returned 200 (0.1–0.4 s), with `lambda-web-request-id` on the response
- A POST with a body (sign-in) reaches the app through OAC (the app's own 401 comes back)

## Out of scope

- **The worker.** Stays on ECS Fargate. Draining until the table is empty (ADR-058), reusing the
  heavy child process (ADR-059) and fetching external URLs (needs a NAT) do not suit Event
  Functions.
- **Docker Compose.** Development, on-premises and closed networks stay as they are; the web's code
  differs only in the listen address.
- **The Osaka Region.** No Web Functions there, so Fargate stays; the CDK keeps both paths.

## Open issues

1. The transfer rate between Web Functions and the VPC ($0 in the tests, at a small volume), and how
   internet transfer is billed behind CloudFront.
2. Measure, on a real site, how many environments stay alive and the CPU per request (the
   break-even's assumptions).
3. The effect of starting from zero on SSR (SEO), and of lru-cache leaving with an environment. In
   stage 2c the first request on a new environment took 2.5–2.6 s.
4. Should Bedrock Runtime get a dual-stack endpoint, the interface endpoint can go. Judge by whether
   AAAA records appear (§Context 3).
5. The documentation does not say how many network interfaces one connector creates (per subnet,
   per security group). With a connector per site (§Decision 2), count them once built.
6. Check with a valid token that `Authorization: Bearer` reaches the app (the documentation says the
   original `Authorization` is kept and passed to the function after OAC signs).
7. Tune the `webFunction.maxInstances` and `dbPoolMax` defaults against real sites' DB connections and 429s.

## Related

- ADR-012 (single origin), ADR-017 (server-proxied downloads), ADR-020 (web = Fargate + ALB; the web
  part is replaced if adopted), ADR-027 (CloudFront), ADR-032 (query child process), ADR-041
  (shared infrastructure), ADR-049 (shared ALB; rewritten if adopted), ADR-055 (OData), ADR-058
  (`/wake`), ADR-059 (the worker's child process), ADR-061 (retiring OpenSearch), ADR-069
  (OpenSearch FGAC; why the execution role's name is fixed)
