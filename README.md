# KUKAN

**Knowledge Unified Katalog And Network**

[![GitHub Release](https://img.shields.io/github/v/release/kukan-project/kukan)](https://github.com/kukan-project/kukan/releases)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/kukan-project/kukan/badge)](https://scorecard.dev/viewer/?uri=github.com/kukan-project/kukan)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/15895/badge)](https://www.bestpractices.dev/projects/15895)

> [!NOTE]
> **Before 1.0** — An upgrade may change APIs, schemas or settings. Changes are listed in the [release notes](https://github.com/kukan-project/kukan/releases).
>
> **1.0 より前の版です** — 更新で API やスキーマ、設定が変わることがあります。変更点は[リリースノート](https://github.com/kukan-project/kukan/releases)に書いています。

> [!NOTE]
> **Versioning** — KUKAN follows [Semantic Versioning](https://semver.org/) (`vX.Y.Z` tags; `1.0.0` is reserved
> for GA). Use the latest [release](https://github.com/kukan-project/kukan/releases), and check
> the [CHANGELOG](CHANGELOG.md) for breaking changes before upgrading. After upgrading, a search index rebuild
> (`POST /api/v1/admin/reindex-metadata`) may be required due to mapping or schema changes.
>
> **バージョニング** — KUKAN は[セマンティックバージョニング](https://semver.org/lang/ja/)に従います（`vX.Y.Z`
> タグ。`1.0.0` は正式リリース時に付与）。最新の[リリース](https://github.com/kukan-project/kukan/releases)を
> ご利用ください。アップグレード前に [CHANGELOG](CHANGELOG.md) で破壊的変更を確認してください。更新後、
> マッピングやスキーマの変更により検索インデックスの再構築（`POST /api/v1/admin/reindex-metadata`）が
> 必要になる場合があります。

Read, query, connect. A full-stack TypeScript data platform for people and AI.
読めて、聞けて、つながる。人と AI のためのデータ基盤。

Website / 公式サイト: **[kukan.dev](https://kukan.dev)** — guides, API reference and the development diary / 導入の手順・API の資料・開発記

Cloud-native, yet deployable on-premises and in air-gapped networks (e.g. LGWAN).
クラウドからオンプレミス・閉域網（LGWAN等）まで対応するハイブリッドデプロイ設計。

CKAN-compatible read API, so existing CKAN clients keep working and migrating from CKAN is straightforward.
CKAN 互換の読み取り API を備え、既存の CKAN クライアントをそのまま使え、CKAN からの移行も容易です。

## Prerequisites / 必要環境

- Node.js 26+
- pnpm 10+
- Docker / Docker Compose
- ExifTool and Perl's Archive::Zip (optional): `sudo apt install libimage-exiftool-perl libarchive-zip-perl`,
  or `brew install exiftool`. Without them, `pnpm dev` leaves out the metadata embedded in files. The Docker image has both /
  ExifTool と Perl の Archive::Zip（任意）。無いと、`pnpm dev` ではファイルに埋め込まれたメタデータを読みません。
  Docker のイメージには入っています

## Getting Started / 開発環境セットアップ

Instead of installing Node.js and the tools, you can work in the [dev container](docs/dev-container.md) (in Japanese); it starts the services of step 3 and uses them /
Node.js や道具を入れる代わりに、[開発コンテナ](docs/dev-container.md)も使えます。手順 3 のサービスは、開くと起動します。

### 1. Install dependencies / 依存関係インストール

```bash
# If you do not have pnpm: installs the version this repository uses, beside your Node.js
# pnpm が無い場合：このリポジトリが使う版を、今の Node.js と同じ場所に入れる
sh scripts/install-pnpm.sh "$(node -p 'path.resolve(process.execPath, "../..")')"

pnpm install
```

### 2. Environment variables / 環境変数

```bash
cp .env.example .env
# Generate the auth secret / 認証用の秘密鍵を生成
sed -i.bak "s|^BETTER_AUTH_SECRET=.*|BETTER_AUTH_SECRET=$(openssl rand -base64 32)|" .env && rm .env.bak
```

Default values connect to the Docker Compose services.
Only `BETTER_AUTH_SECRET` has to be set, and Docker Compose refuses to start until it is:

デフォルト値で Docker Compose のサービスに接続できる。
設定が必要なのは `BETTER_AUTH_SECRET` だけで、未設定のままでは Docker Compose が起動しない。

#### Environment variable reference / 環境変数一覧

| Variable                          | Default                 | Description                                                                             |
| --------------------------------- | ----------------------- | --------------------------------------------------------------------------------------- |
| `POSTGRES_HOST`                   | `localhost`             | PostgreSQL hostname                                                                     |
| `POSTGRES_PORT`                   | `5432`                  | PostgreSQL port                                                                         |
| `POSTGRES_DB`                     | `kukan`                 | PostgreSQL database name                                                                |
| `POSTGRES_USER`                   | `kukan`                 | PostgreSQL user                                                                         |
| `POSTGRES_PASSWORD`               | `kukan`                 | PostgreSQL password                                                                     |
| `APP_POSTGRES_USER` / `_PASSWORD` | _(as above)_            | Compose: a role of the web and worker's own instead of the superuser; create it first   |
| `POSTGRES_SSLMODE`                | `disable`               | `verify-full` for RDS/Aurora, `require` (no CA check), `disable`                        |
| `POSTGRES_SSLROOTCERT`            | _(none)_                | CA bundle for `verify-full` (CDK: the images' RDS bundle); unset → Node's trust store   |
| `BETTER_AUTH_SECRET`              | _(must set)_            | Auth session secret (min 32 chars)                                                      |
| `BETTER_AUTH_URL`                 | `http://localhost:3000` | Auth callback base URL                                                                  |
| `S3_ENDPOINT`                     | _(omit for AWS)_        | S3-compatible endpoint (Compose `minio`: `http://localhost:9000`)                       |
| `S3_BUCKET`                       | `kukan-dev`             | S3 bucket name                                                                          |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY` | _(omit for IAM role)_   | S3 credentials (Compose `minio`: `minioadmin`)                                          |
| `SEARCH_TYPE`                     | `opensearch`            | `opensearch` or `postgres` (fallback)                                                   |
| `OPENSEARCH_URL`                  | `http://localhost:9200` | OpenSearch endpoint                                                                     |
| `WORKER_WAKE_URL`                 | _(dev: localhost:8080)_ | Where the web tells the worker a job is waiting (worker's `/wake`)                      |
| `AI_TYPE`                         | `none`                  | `none` / `bedrock` / `openai` / `ollama`                                                |
| `AI_COMPLETION_MODELS`            | _(provider default)_    | Allow-list of generation models (comma-separated); first is default                     |
| `AI_SUMMARY_MODEL`                | _(off)_                 | Model writing AI resource descriptions; unset = off, and not billed                     |
| `WEB_DB_POOL_MAX`                 | `5`                     | DB connection pool size (web)                                                           |
| `WORKER_DB_POOL_MAX`              | `5`                     | DB connection pool size (worker)                                                        |
| `WORKER_CONCURRENCY`              | _(pool − 2, at most 4)_ | Jobs one worker runs at once                                                            |
| `LOG_LEVEL`                       | `info`                  | Pino log level (`trace`/`debug`/`info`/`warn`/`error`/`fatal`)                          |
| `TIME_ZONE`                       | `Asia/Tokyo`            | IANA zone times are prerendered in (browser then shows the viewer's)                    |
| `TRASH_RETENTION_DAYS`            | `30`                    | Days a deleted dataset or resource stays in the trash before it is purged (`0` = never) |
| `SIGN_IN_LOG_RETENTION_DAYS`      | `365`                   | Days the record of sign-ins is kept (`0` = for good)                                    |
| `AUDIT_LOG_RETENTION_DAYS`        | `1095`                  | Days the audit log is kept (`0` = for good)                                             |

See [.env.example](.env.example) for all options including pool tuning.
プールチューニング等の全オプションは上記ファイルを参照。

### 3. Start infrastructure / インフラ起動

```bash
cp compose.override.dev.sample.yml compose.override.yml   # publish the ports below / 下のポートを開く
docker compose up -d
```

| Service               | Port                  | Description                                        |
| --------------------- | --------------------- | -------------------------------------------------- |
| PostgreSQL 18         | 5432                  | Database                                           |
| `minio`               | 9000 / 9001 (Console) | S3-compatible storage (`pgsty/silo`, a MinIO fork) |
| OpenSearch 3          | 9200                  | Full-text search engine                            |
| OpenSearch Dashboards | 5601                  | Search management UI                               |
| Mailpit               | 1025 / 8025 (Web UI)  | Catches the mail sent in development               |
| Ollama                | 11435                 | Local LLM (embeddings + AI suggestions)            |

The PostgreSQL version follows `POSTGRES_VERSION` in `.env`, which is required: `16` for a
database created before it was, `18` for a new one. To move an
existing 16 database to 18, stop `pnpm dev` and run `scripts/upgrade-postgres.sh`: it
dumps the data into the 18 volume and sets `POSTGRES_VERSION=18`, leaving the 16 volume
as it was. Data you can recreate can instead start over on an empty 18 database.

PostgreSQL の版は `.env` の `POSTGRES_VERSION` に従う（必須。この設定ができる前に作った DB は
`16`、新しく作るなら `18`）。既存の 16 の DB を
18 に移すときは、`pnpm dev` を止めて `scripts/upgrade-postgres.sh` を実行する。データを
18 のボリュームに移し、`POSTGRES_VERSION=18` を書き込む（16 のボリュームはそのまま残る）。
作り直せるデータなら、空の 18 の DB から始めてもよい。

#### Ollama GPU acceleration (optional) / Ollama GPU アクセラレーション（任意）

The bundled `ollama` service runs on **CPU by default**. To use a GPU:

同梱の `ollama` サービスは既定で **CPU 実行**。GPU を使う場合:

- **Linux / Windows (WSL2) with an NVIDIA GPU** — install the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html), then uncomment the GPU lines of `ollama` in `compose.override.yml` and recreate the container:
  NVIDIA GPU の Linux / Windows (WSL2) — NVIDIA Container Toolkit を入れ、`compose.override.yml` の `ollama` にある GPU の行のコメントを外してコンテナを再作成:

  ```bash
  docker compose up -d --force-recreate ollama
  docker compose exec ollama ollama ps   # PROCESSOR should read "100% GPU"
  ```

  On a production host, copy `compose.override.gpu.sample.yml` to `compose.override.yml` instead: it opens no port.
  本番のホストでは、代わりに `compose.override.gpu.sample.yml` を `compose.override.yml` へコピーする（ポートを開かない）。

- **macOS** — Docker Desktop cannot pass the Apple GPU into Linux containers, so the containerized `ollama` stays CPU-only. For Metal GPU acceleration, run [Ollama natively](https://ollama.com/download) and point KUKAN at it instead:
  macOS — Docker Desktop は Apple GPU をコンテナに渡せず、コンテナ内 `ollama` は CPU のみ。Metal で高速化するには Ollama をネイティブ実行し、KUKAN からそれを参照:

  ```bash
  brew install ollama && ollama serve        # native, uses the Metal GPU (:11434)
  # .env — point at the native instance instead of the compose service (:11435)
  OLLAMA_URL=http://localhost:11434
  ```

### 4. Start dev server / 開発サーバー起動

```bash
pnpm dev
```

- Web: http://localhost:3000
- The first start takes longer: it builds the packages the servers read / 初回は各パッケージをビルドするため時間がかかる
- Worker: Woken by the web when a job is queued / ジョブ投入時に web から通知を受ける

## Common Commands / よく使うコマンド

```bash
pnpm dev          # Start all dev servers / 全開発サーバー起動
pnpm build        # Build all packages / 全パッケージビルド
pnpm test         # Run all tests / 全テスト実行
pnpm lint         # oxlint
pnpm typecheck    # TypeScript type check / 型チェック
pnpm format       # Prettier
pnpm --filter @kukan/db db:generate  # Generate Drizzle migration / マイグレーション生成
pnpm --filter @kukan/db db:migrate   # Run migrations / マイグレーション実行
```

## AWS Deployment / AWS デプロイ

### Prerequisites / 前提条件

- AWS CLI configured / AWS CLI 設定済み
- Docker (CDK builds images automatically / CDK が自動ビルド)

Two deploy modes / デプロイは2モード:

- **Standalone** — `npx cdk deploy -c env=<name> '<Name>/**'` (manual, per-environment / 手動・環境単位)
- **Pipeline** — push-triggered CDK Pipelines (see below / 下記参照)

### Standalone deploy / Standalone デプロイ手順

```bash
# 1. Ensure AWS credentials are configured / AWS 認証情報を設定
# (e.g. aws configure, aws sso login, or environment variables)

# 2. Define your environments (first time only / 初回のみ環境を定義)
cp infra/config/environments.example.ts infra/config/environments.ts
# Edit environments.ts / environments.ts を編集

# 3. CDK Bootstrap (per account/region, first time only / 初回のみ)
#    Custom domain/WAF envs also need us-east-1 (GlobalStack) / 独自ドメイン/WAF は us-east-1 も
cd infra && npx cdk bootstrap aws://<account-id>/ap-northeast-1 aws://<account-id>/us-east-1

#    Building arm64 images (the default) on x86_64 Linux with Docker Engine only:
#    register QEMU once (Docker Desktop on Windows / Mac needs nothing)
#    Docker Engine だけの x86_64 Linux で arm64（既定）のイメージを作るなら、一度だけ
#    QEMU を登録する（Windows / Mac の Docker Desktop は不要）
docker run --privileged --rm tonistiigi/binfmt --install arm64

# 4. Deploy a named environment (Docker build + ECR push + all resources)
#    The stacks are nested in a Stage (e.g. Dev/KukanStack), so select the
#    Stage with a glob — `--all` only matches top-level stacks and finds none.
#    スタックは Stage 配下（例: Dev/KukanStack）にネストされるため Stage を
#    glob で指定する（--all はトップレベルのみ対象で何も見つからない）。
#    <Name> = pascal-cased env name (dev → Dev) / <Name> は env 名の PascalCase
npx cdk deploy -c env=dev 'Dev/**'
```

A `dev` environment in the example uses a `small` configuration:
example の `dev` は `small` 規模:

| Component | Service                                |
| --------- | -------------------------------------- |
| Web       | ECS Fargate + ALB (0.25 vCPU / 512 MB) |
| Worker    | ECS Fargate (0.25 vCPU / 1 GB)         |
| DB        | RDS PostgreSQL db.t4g.micro            |
| Search    | OpenSearch t3.small.search             |
| WAF       | 3 managed rule groups (optional)       |

### Environment config / 環境設定

Environments (dev / prd, etc.) are defined in `infra/config/environments.ts` (copy from
`environments.example.ts`; forks commit it, upstream does not). Each entry is an `EnvironmentConfig`:
環境は `infra/config/environments.ts`（example をコピー。フォークがコミット、upstream はコミットしない）で定義。各エントリのフィールド:

| Field                      | Type                             | Default                | Description                                                                                                                                                                                                                 |
| -------------------------- | -------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `account`                  | string                           | **required**           | Target account ID (misdeployment guard: CDK refuses if your credentials are for another account)                                                                                                                            |
| `region`                   | string                           | `ap-northeast-1`       | Target region                                                                                                                                                                                                               |
| `scale`                    | `small` \| `medium` \| `large`   | `small`                | Resource sizing preset                                                                                                                                                                                                      |
| `dbEngine`                 | `rds` \| `aurora`                | Scale-dependent        | DB engine                                                                                                                                                                                                                   |
| `enableOpenSearch`         | boolean                          | `true`                 | `false` → PostgreSQL full-text fallback                                                                                                                                                                                     |
| `cpuArchitecture`          | `arm64` \| `x86_64`              | `arm64`                | CPU of the web and worker tasks (Graviton by default); the images are built for it                                                                                                                                          |
| `rdsCaCertificate`         | string                           | `rds-ca-rsa2048-g1`    | CA of the RDS / Aurora server certificate, which the web and worker verify (`POSTGRES_SSLMODE=verify-full`)                                                                                                                 |
| `enableWaf`                | boolean                          | `!allowedIpRanges`     | WAF on CloudFront (~$12/mo), with rate-based rules that count by default                                                                                                                                                    |
| `allowedIpRanges`          | string[]                         | —                      | IP allowlist via CloudFront Function (CIDR, IPv4+IPv6)                                                                                                                                                                      |
| `enableIpv6Dns`            | boolean                          | `!allowedIpRanges`     | AAAA alias for the custom domain (IPv6); on behind `allowedIpRanges` only once it lists every IPv6 prefix                                                                                                                   |
| `domainName`               | string                           | —                      | Custom domain (CloudFront default domain when unset)                                                                                                                                                                        |
| `hostedZoneId/Name`        | string                           | —                      | Route53 Hosted Zone (required with `domainName`)                                                                                                                                                                            |
| `certificateArn`           | string                           | —                      | Pre-created us-east-1 ACM cert ARN (for pipeline mode)                                                                                                                                                                      |
| `webAclArn`                | string                           | —                      | Pre-created us-east-1 WAF WebACL ARN (for pipeline mode)                                                                                                                                                                    |
| `bucketName`               | string                           | auto                   | S3 bucket name (auto-generated, globally unique, when unset)                                                                                                                                                                |
| `enableGa4DataApi`         | boolean                          | `false`                | GA4 analytics dashboard                                                                                                                                                                                                     |
| `githubRepo`               | string                           | —                      | CodeConnections source repo (`owner/repo`)                                                                                                                                                                                  |
| `deployBranch`             | string                           | `main`                 | Branch that deploys this env (pipeline mode)                                                                                                                                                                                |
| `sites`                    | SiteConfig[]                     | —                      | Multi-site: run several catalogs on one shared backbone (opt-in; omit for a single stack)                                                                                                                                   |
| `sites[].name`             | string                           | — (required)           | Site key: lowercase alphanumeric, 2–16 chars, no hyphens (resource names `kukan-<env>-<site>-*` and PostgreSQL `kukan_<site>`)                                                                                              |
| `sites[].brand`            | string                           | `default`              | Web image brand (`KUKAN_BRAND`, ADR-042); needs `apps/web/brands/<brand>/`                                                                                                                                                  |
| `sites[].albPriority`      | number                           | derived from name      | Listener rule priority on the shared ALB (ADR-049); set 1–999 only on a reported collision                                                                                                                                  |
| `bedrock`                  | object \| `false`                | enabled                | Bedrock models to grant and inject, also per site (ADR-041); `false` turns AI off (`AI_TYPE=none`)                                                                                                                          |
| `bedrock.completionModels` | string[]                         | Haiku 5.5 (`jp.`)      | Generation models the task role may invoke (ADR-040); also the admin model-picker options                                                                                                                                   |
| `bedrock.summaryModel`     | string                           | — (off)                | Model writing AI resource abstracts (ADR-053); must be one of `completionModels`; unset = off                                                                                                                               |
| `basicAuth`                | `{ username, password }`         | —                      | Basic authentication in front of the site                                                                                                                                                                                   |
| `enableExecuteCommand`     | boolean                          | `false`                | ECS Exec into the web / worker tasks, also per site (`sites[].enableExecuteCommand`). A shell there reads the injected secrets: turn on only where operators investigate in place                                           |
| `malwareScan`              | boolean                          | `false`                | Scan registered files for malware with GuardDuty (ADR-088), also per site (`sites[].malwareScan`); billed by the file and by the GB                                                                                         |
| `nameSiteInUserAgent`      | boolean                          | `false`                | Put the site URL in the worker's User-Agent so the hosts it fetches from can reach you, also per site; rejected on a site behind `basicAuth` or `allowedIpRanges`                                                           |
| `generatorMeta`            | boolean                          | `true`                 | Put `<meta name="generator" content="KUKAN">` on the pages (the product, never the version), also per site; `false` leaves it out                                                                                           |
| `officePreviewViewer`      | `ibis-office` \| `office-online` | `ibis-office`          | What draws Office originals, also per site: ibisOffice in the viewer's browser, or Microsoft's Office Online Viewer                                                                                                         |
| `cspMode`                  | `report-only` \| `enforce`       | `enforce`              | How the pages' Content-Security-Policy goes out, also per site: reports violations in the browser console, or blocks them                                                                                                   |
| `hstsIncludeSubDomains`    | boolean                          | `false`                | Add `includeSubDomains` to the HSTS header CloudFront sends, also per site; it binds every host under the domain to HTTPS                                                                                                   |
| `timeZone`                 | string                           | `Asia/Tokyo`           | IANA zone the environment prerenders times in                                                                                                                                                                               |
| `trashRetentionDays`       | number                           | `30`                   | Days a deleted dataset or resource stays in the trash before it is purged; `0` = never                                                                                                                                      |
| `signInLogRetentionDays`   | number                           | `365`                  | Days the record of sign-ins, failed ones and sign-outs is kept; `0` = for good                                                                                                                                              |
| `auditLogRetentionDays`    | number                           | `1095`                 | Days the audit log is kept; `0` = for good                                                                                                                                                                                  |
| `deployConcurrency`        | number                           | `2`                    | Sites deployed per wave (`1` = serial); multi-site only. Parallel under the pipeline; standalone `cdk deploy` needs `--concurrency <n>`                                                                                     |
| `ecrImageRetention`        | number                           | `100`                  | Container images kept per repository                                                                                                                                                                                        |
| `cdnLogRetentionDays`      | number                           | `90`                   | Days CloudFront access logs are kept (every site of the environment)                                                                                                                                                        |
| `waf`                      | object                           | count only, logging on | The shared WebACL's rate rules (`rateLimit.mode` / `limit` / `authLimit` / `exemptIpRanges`) and the log of what they counted or blocked (`logging`); environment-level, applied by a standalone deploy of the global stack |
| `deployNotification`       | boolean                          | `false`                | Post deploy outcomes to Slack (pipeline mode; paste the webhook URL into the secret the stack creates)                                                                                                                      |
| `overrides`                | deep-partial                     | —                      | Fine-grained overrides of the scale preset                                                                                                                                                                                  |

Precedence: CLI `-c` > env entry > scale defaults. Override ad hoc:
優先順位: `-c` > env エントリ > スケール既定。一時上書き:

```bash
npx cdk deploy -c env=dev -c scale=medium 'Dev/**'
```

See [docs/specs/en/phase4-deploy.md](docs/specs/en/phase4-deploy.md) for full details.
詳細は [docs/specs/jp/phase4-deploy.md](docs/specs/jp/phase4-deploy.md)（正本）を参照。

### CI/CD (CDK Pipelines + CodeConnections) / 自動デプロイ

Deployment is automated with CDK Pipelines (AWS CodePipeline), triggered by branch pushes via a CodeConnections (GitHub App) source. The pipeline self-mutates and deploys each environment as a CDK Stage.
デプロイは CDK Pipelines（AWS CodePipeline）で自動化し、CodeConnections（GitHub App）ソース経由でブランチ push を起点に起動します。パイプラインは自己変異し、各環境を CDK Stage としてデプロイします。

```bash
# 1. Prepare your environment definitions (first time only) / 環境定義を用意（初回のみ）
cp infra/config/environments.example.ts infra/config/environments.ts
# Edit environments.ts (githubRepo / deployBranch / scale / domain, etc.) / environments.ts を編集

# 2. Create a CodeConnections connection in the AWS console (approve the GitHub App),
#    set its ARN as connectionArn in environments.ts
#    AWS コンソールで CodeConnections 接続を作成し、ARN を environments.ts の connectionArn に設定

# 3. Bootstrap first (prerequisite for cdk deploy; include us-east-1 for the GlobalStack)
#    先に bootstrap（cdk deploy の前提。GlobalStack 用に us-east-1 も含める）
cd infra && npx cdk bootstrap aws://<account-id>/ap-northeast-1 aws://<account-id>/us-east-1

# 4. For custom domain / WAF only: create the us-east-1 cert/WAF once (standalone), then
#    set certificateArn / webAclArn in environments.ts (CDK Pipelines can't do cross-region)
#    独自ドメイン/WAF を使う場合のみ: us-east-1 の cert/WAF を一度 standalone で作成し ARN を設定
npx cdk deploy -c env=prd Prd/KukanGlobalStack

# 5. Commit environments.ts + cdk.context.json so CodeBuild synth is hermetic (forks commit; upstream does not)
#    cdk synth resolves context lookups (AZs, CloudFront prefix list) into cdk.context.json
npx cdk synth >/dev/null
git add infra/config/environments.ts infra/cdk.context.json && git commit -m "chore: env config"

# 6. Deploy each env's pipeline stack once, from that env's branch (one stack per env, ADR-074)
#    環境ごとに、その環境のブランチで、パイプラインのスタックを初回のみ手動デプロイ
#    Upgrading from a single KukanPipeline stack: delete it first — see the migration in
#    docs/specs/en/phase4-deploy.md / 1 つの KukanPipeline スタックから移るときは先に削除する
#    （docs/specs/jp/phase4-deploy.md の移行の節）
npx cdk deploy KukanPipeline-Prd

# 7. After that, pushes to each env's deployBranch deploy automatically (self-mutating)
#    以降は各 env の deployBranch への push で自動デプロイ（自己変異）

# To deploy/diff a pipeline-managed env manually (hotfix), use its qualified path
# WITHOUT -c env — the -c env synthesis path differs and would change physical names,
# forcing resource replacement. / pipeline 管理環境を手動操作する場合は pipeline 修飾パスで
# 指定し -c env は付けない（-c env 合成だと物理名が変わり置換が発生する）。
npx cdk deploy 'KukanPipeline/Prd/KukanStack'
```

> [!IMPORTANT]
> CDK Pipelines is incompatible with cross-region references, so a custom domain / WAF
> (us-east-1) requires supplying `certificateArn` / `webAclArn` (step 2). Otherwise set `enableWaf: false`.
> CDK Pipelines は cross-region 参照と非互換のため、独自ドメイン/WAF（us-east-1）は手順2で ARN を供給するか `enableWaf: false` にしてください。

Design: [ADR-030 (CDK Pipelines)](docs/adr/jp/030-cdk-pipelines-deploy.md) / [ADR-031 (multi-env Stage)](docs/adr/jp/031-multi-environment-deploy.md).
詳細・設計判断は ADR-030 / ADR-031 を参照。

## On-Premise Deployment / オンプレミスデプロイ

Deploy KUKAN with Docker Compose for on-premise or air-gapped environments (e.g. LGWAN).
Docker Compose でオンプレミス・閉域網環境にデプロイ。

### Prerequisites / 前提条件

- Docker Engine 24+ with Compose V2
- 4 GB+ RAM (8 GB recommended / 推奨)

### Deploy / デプロイ手順

```bash
# 1. Configure environment / 環境変数を設定
cp .env.example .env
sed -i.bak "s|^BETTER_AUTH_SECRET=.*|BETTER_AUTH_SECRET=$(openssl rand -base64 32)|" .env && rm .env.bak
cp .env.prod.example .env.prod  # Set BETTER_AUTH_URL etc. / BETTER_AUTH_URL 等を設定
# Passwords of PostgreSQL and MinIO / PostgreSQL と MinIO のパスワード
chmod 600 .env .env.prod
for v in POSTGRES_PASSWORD MINIO_ROOT_PASSWORD; do sed -i.bak "s|^$v=.*|$v=$(openssl rand -hex 24)|" .env.prod; done; rm .env.prod.bak

# 2. Build and start all services / ビルド＆全サービス起動
docker compose --env-file .env --env-file .env.prod --profile prod up -d --build

# 3. Verify / 動作確認
curl http://localhost/api/health
```

### Services / サービス構成

| Service    | Description                          | External Port |
| ---------- | ------------------------------------ | ------------- |
| Caddy      | Reverse proxy (HTTP/HTTPS)           | 80, 443       |
| Web        | Next.js application                  | —             |
| Worker     | Pipeline worker (job queue)          | —             |
| PostgreSQL | Database                             | —             |
| `minio`    | S3-compatible storage (`pgsty/silo`) | —             |
| OpenSearch | Full-text search (kuromoji)          | —             |

### Environment / 環境変数

`.env` (dev defaults) + `.env.prod` (prod overrides) are loaded via `--env-file` stacking.
`.env`（開発デフォルト）+ `.env.prod`（本番オーバーライド）を `--env-file` で重ね合わせ。

`.env.prod` contains Docker internal endpoints (e.g. `http://minio:9000`) that override
the `localhost` values in `.env`. See [.env.prod.example](.env.prod.example) for all options.

| Variable              | Required | Description                                                 |
| --------------------- | -------- | ----------------------------------------------------------- |
| `BETTER_AUTH_URL`     | Yes      | Public URL (e.g. `https://catalog.example.com`)             |
| `BETTER_AUTH_SECRET`  | Yes      | Auth session secret (min 32 chars)                          |
| `POSTGRES_PASSWORD`   | Yes      | Password of the bundled PostgreSQL (`openssl rand -hex 24`) |
| `MINIO_ROOT_PASSWORD` | Yes      | Password of the bundled MinIO (`openssl rand -hex 24`)      |

### TLS / HTTPS

> **The default is plain HTTP (`:80`).** Anyone on the network path can read passwords and session cookies, and act as the person signed in. Use TLS wherever you can. A closed network without public DNS can use a certificate from your organization's CA, or one Caddy issues itself (`tls internal`; each computer has to trust Caddy's root certificate). Set `BETTER_AUTH_URL` to the `https://` address.
>
> **既定は平文の HTTP（`:80`）です。** 通信の経路にいる人は、パスワードとセッションの Cookie を読み取り、ログインした本人として操作できます。できるだけ TLS を使ってください。公開の DNS がない閉域網でも、庁内 CA などの証明書か、Caddy が自分で発行する証明書（`tls internal`。各端末に Caddy のルート証明書を信頼させる必要があります）を使えます。`BETTER_AUTH_URL` は `https://` の URL にしてください。

Edit `docker/Caddyfile`. See the file for examples including:
`docker/Caddyfile` を編集。以下の設定例がファイル内にあります:

- Automatic HTTPS with Let's Encrypt / Let's Encrypt 自動証明書
- Custom certificates / カスタム証明書（庁内 CA 等）
- Certificates Caddy issues itself (`tls internal`) / Caddy が自分で発行する証明書
- IP restriction / IP 制限
- Virtual hosts / 仮想ホスト

### Backup / バックアップ

`scripts/backup.sh` copies the bundled PostgreSQL and MinIO while the site runs. See [Backup and restore](https://kukan.dev/en/system-admin-guide/backup-restore/) for scheduling, restoring, and what to keep besides.
`scripts/backup.sh` で、サイトを動かしたまま、同梱の PostgreSQL と MinIO のバックアップを取れます。定期実行、復元、ほかに控えるものは[バックアップと復元](https://kukan.dev/ja/system-admin-guide/backup-restore/)を参照してください。

### Update / アップデート

Check the [release notes](https://github.com/kukan-project/kukan/releases) for breaking changes and migration steps before upgrading.
アップグレード前にリリースノートで破壊的変更と移行手順を確認してください。

When the notes say to stop first, run `docker compose --env-file .env --env-file .env.prod --profile prod down` before the commands below: `up -d --build` recreates services one at a time, and once the new worker has migrated the database an old web container can no longer sign users in. After such a migration, older images may not run; roll forward rather than back.
リリースノートが「先に止める」よう指示する版では、下記の前に `docker compose --env-file .env --env-file .env.prod --profile prod down` を実行してください。`up -d --build` はサービスを個別に作り直すため、新しい Worker がマイグレーションを適用した後の旧 web コンテナではサインインできなくなります。適用後は旧イメージが動かないことがあるので、戻すのではなく新しい版へ進めてください。

```bash
git fetch --tags
git checkout vX.Y.Z   # latest release / 最新リリース
docker compose --env-file .env --env-file .env.prod --profile prod up -d --build --remove-orphans
```

### Logs / ログ確認

```bash
docker compose logs -f web worker
```

## Documentation / ドキュメント

On the website / 公式サイト（[kukan.dev](https://kukan.dev)）:

- Quick Start / クイックスタート: [English](https://kukan.dev/en/getting-started/) | [日本語](https://kukan.dev/ja/getting-started/)
- User Guide / 利用者ガイド: [English](https://kukan.dev/en/user-guide/) | [日本語](https://kukan.dev/ja/user-guide/)
- Data Admin Guide / データ管理者ガイド: [English](https://kukan.dev/en/data-admin-guide/) | [日本語](https://kukan.dev/ja/data-admin-guide/)
- System Admin Guide / システム管理者ガイド: [English](https://kukan.dev/en/system-admin-guide/) | [日本語](https://kukan.dev/ja/system-admin-guide/)
- API (REST, CKAN-compatible, MCP) / API 概要: [English](https://kukan.dev/en/api/) | [日本語](https://kukan.dev/ja/api/)

In this repository, for design and development / このリポジトリ（設計と開発）:

- [Design Document / 設計書](docs/design-v4.md)
- AWS Deployment Spec / デプロイ仕様: [日本語 (正本)](docs/specs/jp/phase4-deploy.md) | [English](docs/specs/en/phase4-deploy.md)
- Implementation Specs / 実装仕様書: [日本語 (正本)](docs/specs/jp/) | [English](docs/specs/en/)
- ADR (Architecture Decision Records / 設計判断記録): [日本語 (正本)](docs/adr/jp/) | [English](docs/adr/en/)

## License / ライセンス

[AGPL-3.0-only](LICENSE)
