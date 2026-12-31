# KUKAN（空間）— 設計方針書 v4

> **Knowledge Unified Katalog And Network**
> みんなが使えるデータカタログ — A modern alternative to CKAN
> License: AGPL-3.0 — Copyright (C) 2026 KUKAN Contributors

## 1. プロジェクト概要

### 1.1 背景と動機

CKANは世界中の政府・自治体で利用されるデータカタログの事実上の標準であるが、
以下の構造的課題を抱えている:

- **技術スタックの老朽化**: Python/Flask + SQLAlchemy + Solr + Jinja2
- **パフォーマンス問題**: アーキテクチャに起因する応答速度の遅さ
- **DataStoreの実用性**: 日本語CSV等との親和性が低く、利用実績が乏しい
- **検索の限界**: メタデータのみの検索で、PDF等のデータ本体は検索不可
- **DBスキーマの肥大化**: \*\_revisionテーブル群、EAVパターンの非効率性
- **プラグイン互換性**: バージョン間で頻繁に破壊される

### 1.2 基本方針

- CKAN Action API の実用的互換性を維持し、既存データの移行を可能にする
- DataStoreを廃止し、OpenSearch統合インデックスで全リソース横断検索を実現する
- プレビュー機能はパイプライン処理時の事前生成+S3キャッシュで高品質に提供する
- AI活用により、メタデータ自動生成・PII検出・セマンティック検索を実現する
- Node.js + TypeScript によるモダンアーキテクチャで高速・軽量を実現する
- **サーバーレス（AWS）とオンプレ閉域網の両方に対応するハイブリッド設計**

### 1.3 ハイブリッド対応の設計原則

アプリケーションコードは一つ。インフラ層のみアダプターパターンで差し替える。

```
同一のアプリケーションコード + Dockerイメージ
       │
       ├─► AWS ECS Fargate + ALB (Web) + ECS Fargate (Worker) → クラウド（標準）
       ├─► Docker Compose          → オンプレ / 閉域網
       ├─► EKS                     → 大規模クラウド（将来）
       └─► ローカル (node server)   → 開発環境
```

---

## 2. 現行CKANの分析

### 2.1 技術スタック

| レイヤー         | 現行技術            | 課題                                          |
| ---------------- | ------------------- | --------------------------------------------- |
| バックエンド     | Python (Flask)      | プロセスモデルの非効率（ワーカー×メモリ消費） |
| ORM              | SQLAlchemy          | 非効率なクエリ生成、N+1問題                   |
| DB               | PostgreSQL          | ✅ 継続利用（スキーマは再設計）               |
| 検索エンジン     | Apache Solr         | Node.js親和性低、設定煩雑、ベクトル検索弱い   |
| DataStore        | PostgreSQL (別DB)   | CSV前提、日本語ヘッダー問題、利用率低         |
| キャッシュ/Queue | Redis + RabbitMQ    | 二重構成の複雑さ                              |
| テンプレート     | Jinja2              | サーバーサイドレンダリングの限界              |
| フロントエンド   | jQuery + レガシーJS | モダンUI構築が困難                            |
| プラグイン       | Python (IPlugin)    | 密結合、バージョン間互換性問題                |

### 2.2 DBスキーマの課題

**EAV（Entity-Attribute-Value）の多用**

- `package_extra` / `group_extra` はKey-Value行を大量生成
- 「特定のextra値でフィルタ」するクエリが非常に遅い（JOINの連鎖）
- PostgreSQL JSONBカラムへの統合で解決可能

**group/organizationの同居**

- `group`テーブルが`is_organization`フラグでグループと組織を兼用
- 権限モデルが異なるエンティティを1テーブルに混在
- `member`テーブルが多態的（`table_name`で'package'/'user'/'group'を判別）
- FK制約が効かず、整合性をアプリ側で保証する必要がある

**\_revisionテーブルの肥大化**

- 全主要テーブルに完全カラムコピーのrevisionテーブルが存在
- 更新のたびに全カラムの値が丸ごと複製（差分ではなくスナップショット）
- DB容量の肥大化とクエリ性能劣化の主因

**DataStore DBの分離**

- メタデータDBとDataStore DBが別PostgreSQLインスタンス
- メタデータとデータ本体のJOINが原理的に不可能

**ID体系の曖昧さ**

- UUIDとname（slug）の二重識別子体系
- APIによってどちらでも指定可能で混乱の元

### 2.3 DataStoreの実務上の問題

現行DataStoreは「CSVをPostgreSQLテーブルに変換する仕組み」だが、
日本の自治体データとの親和性が極めて低い:

**ヘッダーの問題**

- マルチラインヘッダー（結合セル前提の構造）
- 日本語カラム名（「施設名称」「所在地（住所）」等）
- 括弧・空白・特殊文字を含むヘッダー（「面積（㎡）」）
- 重複ヘッダー（「金額」列が複数存在）
- 極端に長いヘッダー（PostgreSQLカラム名として切り詰められる）

**データ構造の問題**

- ヘッダー前のタイトル行・説明行
- 末尾の合計行・注釈行
- 途中の空行・区切り行
- 数値の「,」「▲」等の日本固有表記
- 同一列でのデータ型混在

**結果**

- DataPusher/XLoaderのテーブル化が頻繁に失敗
- できあがったテーブルが元データとの対応関係不明
- データAPIの利用実績が乏しい

**根本原因**

- 自治体データはCSV/Excel以外にPDF・画像・テキスト等が多い
- DataStoreの「構造化データをRDBテーブル化する」というアプローチ自体が
  利用者のニーズ（検索・発見・プレビュー・ダウンロード）と乖離

### 2.4 API体系 — Action API

CKANのAPIは `/api/3/action/{action_name}` 形式のRPCスタイル。

**GET系（主要）**

```
package_list, package_show, package_search
resource_show, resource_search
group_list, group_show
organization_list, organization_show
tag_list, tag_show
user_show, user_list
package_autocomplete
current_package_list_with_resources
```

**CREATE/UPDATE/DELETE系（主要）**

```
package_create / update / patch / delete
resource_create / update / patch / delete
group_create / update / patch / delete / purge
organization_create / update / patch / delete / purge
user_create / update
tag_create / delete
member_create / delete
```

**レスポンス形式（互換性必須）**

```json
{
  "help": "...",
  "success": true,
  "result": { ... },
  "error": { "__type": "...", "message": "..." }
}
```

**DataStore API（廃止 → OpenSearchベースAPIに代替）**

```
datastore_create, datastore_upsert, datastore_delete
datastore_search, datastore_search_sql
datastore_info
```

### 2.5 主要Extension分析

| Extension               | 機能                       | 新版方針                     |
| ----------------------- | -------------------------- | ---------------------------- |
| ckanext-harvest         | 他CKANからのメタデータ収集 | コア機能として組み込み       |
| ckanext-spatial         | 地理空間検索・PostGIS      | コア（OpenSearch geo_shape） |
| ckanext-scheming        | カスタムメタデータスキーマ | コア機能として組み込み       |
| ckanext-dcat            | DCAT/RDFメタデータ連携     | コア機能として組み込み       |
| XLoader/DataPusher+     | 自動DataStore投入          | 廃止 → Pipeline Workerに統合 |
| ckanext-pages           | 静的ページCMS              | プラグイン                   |
| ckanext-geoview         | 地理データビューア         | プレビュー機能に統合         |
| ckanext-ldap/shibboleth | SSO認証                    | OpenID Connect で汎用化      |
| ckanext-qa              | 品質管理                   | AI品質チェックに発展         |

---

## 3. 新アーキテクチャ

### 3.1 技術スタック

| レイヤー               | 技術                        | 選定理由                                        |
| ---------------------- | --------------------------- | ----------------------------------------------- |
| ランタイム             | Node.js v24 LTS "Krypton"   | 非同期I/O、高い並行処理性能                     |
| 言語                   | TypeScript 7.x              | 型安全、開発体験（Go native のコンパイラ）      |
| APIフレームワーク      | Hono 5                      | 軽量・高速・マルチランタイム                    |
| DB                     | PostgreSQL 18               | メタデータ専用（スキーマ簡素化）                |
| ORM                    | Drizzle ORM 0.45 / 1.0-beta | 型安全・軽量・SQL近接・Aurora Data API公式対応  |
| 検索エンジン           | OpenSearch 3.x (OSS)        | 統合検索インデックス（Lucene 10、9.5x性能向上） |
| キュー                 | PostgreSQL `job` 表         | 全環境で1実装。Worker へ直接通知（ADR-058）     |
| キャッシュ             | lru-cache (インメモリ)      | 全環境共通。Redis不要                           |
| オブジェクトストレージ | S3互換 (AWS S3 / MinIO)     | 原本保管 + プレビューキャッシュ                 |
| フロントエンド         | React 19 + Next.js 16       | SSR/SSG・モダンUI                               |
| UI                     | shadcn/ui + Tailwind CSS    | 柔軟・カスタマイズ性                            |
| 認証                   | Better Auth（OIDC は予定）  | フレームワーク非依存・Drizzle ORM統合・SSO対応  |
| コンテナ               | Docker                      | 全環境共通のデプロイ単位                        |
| API仕様                | OpenAPI 3.1                 | 自動生成・互換性                                |
| テスト                 | Vitest + Playwright         | モダンテスティング                              |

#### バージョン詳細（2026年4月時点）

| モジュール                     | バージョン                  | 備考                                                          |
| ------------------------------ | --------------------------- | ------------------------------------------------------------- |
| Node.js                        | **v24 LTS "Krypton"**       | Active LTS（2028/4まで）。v22は Maintenance LTS               |
| TypeScript                     | **5.9.3**（安定版）         | 6.0-beta公開中（JS最終版）。7.0はGo native移行（10x高速化）   |
| Hono                           | **4.12.14**                 | Express比3.5x高速。Web Standards準拠マルチランタイム          |
| PostgreSQL                     | **18.3**                    | 最新安定版（Aurora Serverless v2はPG 16互換）                 |
| Drizzle ORM                    | **0.45.1** / **1.0.0-beta** | v1.0 RC段階。スキーマ定義+マイグレーション統合管理            |
| OpenSearch                     | **3.3.1** (OSS)             | Apache 2.0。Lucene 10ベース。v1.3比9.5x性能向上               |
| Better Auth                    | **1.6.x**                   | フレームワーク非依存（Hono/Next.js対応）。Drizzle ORM直接統合 |
| lru-cache                      | **11.x**                    | Node.js標準インメモリキャッシュ。Redis不要                    |
| React                          | **19.2.5**                  | Activity API、Server Components安定                           |
| Next.js                        | **16.2.4**                  | Turbopack FSキャッシュ安定化、App Router                      |
| @opensearch-project/opensearch | **3.5.1**                   | Node.js用OpenSearchクライアント                               |

> **注記**: Drizzle ORMとKyselyは両方とも0.x台だが、Drizzleはv1.0-betaに到達。
> TypeScript は 7.x（Go native）に移行済みで、型検査は 6.x の約 3.4 倍速くなった。
> OpenSearch 3.xはAWS Managed OpenSearchでもサポート開始済み。
> v3で使用していたRedis/BullMQはv4でSQS（開発環境はElasticMQ）に移行し、Redis依存を完全に排除。
> その後 SQS / ElasticMQ も廃止し、キューは PostgreSQL の `job` 表に移した（ADR-058）。

### 3.2 全体構成

```
┌─────────────────────────────────────────────────────────────┐
│                     クライアント層                              │
│   Next.js (SSR/SSG) ─── React SPA ─── Mobile App            │
└───────────┬──────────────────────────────────┬──────────────┘
            │                                  │
┌───────────▼──────────┐    ┌─────────────────▼──────────────┐
│ CKAN互換 API Gateway  │    │ ネイティブ REST / GraphQL API    │
│ /api/3/action/*      │    │ /api/v1/*                      │
└───────────┬──────────┘    └─────────────────┬──────────────┘
            │                                  │
┌───────────▼──────────────────────────────────▼──────────────┐
│                    ビジネスロジック層                           │
│                                                             │
│  PackageService   ResourceService   OrganizationService     │
│  SearchService    PipelineService   HarvestService          │
│  PreviewService   AIService         AuthService             │
│  MCPService       PluginManager                             │
└──┬──────────────┬──────────────┬──────────────┬────────────┘
   │              │              │              │
┌──▼──────┐  ┌───▼──────┐  ┌───▼──────┐  ┌───▼──────────────┐
│PostgreSQL│  │OpenSearch │  │PostgreSQL│  │ S3互換ストレージ   │
│          │  │ (OSS)    │  │ job 表   │  │                  │
│メタデータ │  │統合検索   │  │キュー    │  │原本ファイル       │
│専用      │  │インデックス│  │(Pipeline)│  │プレビューJSON    │
│          │  │全リソース │  │          │  │ページ画像        │
│          │  │横断      │  │          │  │                  │
└─────────┘  └──────────┘  └──────────┘  └──────────────────┘
```

### 3.3 3層ストレージモデル

DataStoreを廃止し、以下の3層構成とする。

**第1層: PostgreSQL — メタデータ専用**

- データセット、リソース、組織、ユーザー等のメタデータ管理
- ACID トランザクション、リレーション整合性
- 監査ログ
- DataStore用テーブルは作成しない
- TSVECTOR による全文検索フォールバック（OpenSearchなし構成用）

**第2層: OpenSearch — 統合検索インデックス**

- メタデータ + 全リソースの抽出コンテンツ
- CSV/Excelの行データ（JSON形式）
- PDFの抽出テキスト
- 画像のOCRテキスト（オプション）
- AIメタデータ（要約・自動タグ・Embedding）
- 地理空間データ（geo_shape）
- ※OpenSearch OSSはApache 2.0ライセンス、Docker環境でセルフホスト可

**第3層: S3互換ストレージ — 原本 + キャッシュ**

- 全ファイルの原本保管
- プレビューJSON（テーブルデータ用）
- PDF→ページ画像（ドキュメントプレビュー用）
- AWS S3 / MinIO / Cloudflare R2 等、S3互換APIで統一

### 3.4 Turborepoモノレポ構成

pnpm workspaces + Turborepo でモノレポ管理する。
Turborepo（Vercel開発、Rustコア）は2026年現在のJavaScript/TypeScriptモノレポのデファクトスタンダード。

**解決する問題:**

1. **ビルドの無駄排除** — 変更パッケージのみビルド。コンテンツハッシュベースキャッシュでCI高速化
2. **タスク依存関係自動整理** — `turbo.json` で依存グラフ定義。共有パッケージ → API → フロントの順に自動ビルド
3. **開発体験統一** — `turbo run dev` 一発で全サービス起動

```
ckan-modern/
├── apps/
│   ├── worker/       # Pipeline Worker (ジョブキュー consumer, ECS Fargate)
│   ├── web/          # Next.js フロントエンド + Hono API（単一オリジン）
│   └── editor/       # Data Editor UI（Next.js、独立デプロイ可能）※アドオン
├── packages/
│   ├── api/          # Hono API サーバー + Better Auth（ライブラリ）
│   ├── db/           # Drizzle スキーマ + マイグレーション + Better Auth テーブル
│   ├── shared/       # 型定義、バリデーション (Zod)、lru-cache ユーティリティ
│   ├── editor-core/  # Data Editor ビジネスロジック（スキーマ定義、正規化、参照、バージョン管理）
│   ├── search/       # SearchAdapter (OpenSearch / PostgreSQL)
│   ├── storage/      # StorageAdapter (S3 / MinIO)
│   ├── queue/        # JobQueue (PostgreSQL job 表、アダプターではない。ADR-058)
│   ├── ai/           # AIAdapter (Bedrock / OpenAI / Ollama / NoOp)
│   ├── quality/      # Quality Monitor（リンク切れ検出、CSV検証、メタデータ監査、PII）
│   ├── pipeline/     # パイプライン（ステップ + processResource）
│   └── ui/           # shadcn/ui コンポーネント
├── turbo.json
├── pnpm-workspace.yaml
├── compose.yml
├── Dockerfile
└── CLAUDE.md         # 開発エージェント設定
```

インフラ抽象化レイヤー（StorageAdapter、SearchAdapter、AIAdapter）とジョブキュー（`@kukan/queue`）が
`packages/` 配下の独立パッケージとなり、Turborepoとの相性が非常に良い。
各パッケージが独立してテスト・ビルド可能。

### 3.5 認証基盤: Better Auth

**Better Authを選定した理由:**

| 要件                                         |   Better Auth    |      Auth.js v5       |       Keycloak       |
| -------------------------------------------- | :--------------: | :-------------------: | :------------------: |
| フレームワーク非依存（Hono + Next.js両対応） |        ✅        |   △（Next.js中心）    |          ✅          |
| Drizzle ORM直接統合（DB接続共有）            |        ✅        | △（テーブル構造固定） |          ❌          |
| OIDCクライアント（外部IdP連携）              | ✅（プラグイン） |          ✅           |          ✅          |
| 外部サービス不要（閉域網対応）               |        ✅        |          ✅           |          ✅          |
| 軽量（JVM不要）                              |        ✅        |          ✅           | ❌（512MB〜1GB RAM） |
| MITライセンス                                |        ✅        |          ✅           |      Apache 2.0      |

**Drizzle ORM統合の意味:**

認証ライブラリとアプリケーション本体が同じ DB クライアントを使う。`createAuth(db, clientIpHeader)`
（`packages/api/src/auth/auth.ts`）が、API と同じ `createDb()`（`packages/db/src/client.ts`）の接続を
`drizzleAdapter` に渡す。

1. **スキーマ一元管理** — Better Auth の表（`user`、`session`、`account`、`verification`、`rate_limit`）も
   `packages/db/src/schema/` に置き、他の表と同じマイグレーションで管理する（§6.2）
2. **トランザクション跨ぎ可能** — ユーザーの削除とセッション・API トークンの失効を 1 トランザクションで行える

接続プールは web と worker で別に持つ（`WEB_DB_POOL_*` / `WORKER_DB_POOL_*`）。

**現在の構成:**

| 項目                   | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 方式                   | メールアドレスとパスワード。パスワードは強度を検査する（zxcvbn）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| セッション             | Cookie。有効期間 7 日、1 日ごとに延長。`state` が `active` でないユーザーのセッションは使えない                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| sysadmin               | `user.role = 'sysadmin'`（admin プラグインの列を使う。admin プラグインの API は塞ぐ）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| API トークン           | `kukan_` + 乱数。保存するのは SHA-256 のハッシュだけ。`Authorization: Bearer` / `X-KUKAN-API-Key`（CKAN 互換は `X-CKAN-API-Key` も）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| トークンでできないこと | API トークンの発行・一覧・失効（`/api-tokens`）、ユーザーの作成・編集・パスワードの再設定・削除・復活・完全削除（`/admin/users` の書き込み）、全データ削除（`DELETE /admin/data`）、ログインの記録と監査ログの閲覧（`GET /admin/sign-in-log`、`GET /admin/audit-log`）、SSO の設定と紐づけの変更（`/admin/sso` の書き込み）、webhook の送信先（`/admin/webhooks`）は 403。漏れたトークンで、その期限や失効の後も残る sysadmin のアカウントやアカウントそのものを作れないようにする。ほかの `/admin` は sysadmin のトークンで使える。組織・グループのメンバーの変更はトークンで行えるので、すでにあるアカウントに組織の admin を付けることはできる（監査ログに `authMethod: token` で残る） |
| 初回ユーザー           | 最初の登録者を sysadmin にする。以後は自己登録できず、sysadmin か SSO の初回ログインが作る（ADR-038、ADR-079）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 回数制限               | Better Auth の回数制限を DB（`rate_limit`）に持ち、タスクが複数でも効く。クライアント IP は CDN が付けるヘッダーから読める                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 掃除                   | 期限切れのセッション・検証トークン・回数制限の行と、`SIGN_IN_LOG_RETENTION_DAYS`（既定 365）日を過ぎたログインの記録、`AUDIT_LOG_RETENTION_DAYS`（既定 1095）日を過ぎた監査ログは worker が毎時消す                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 秘密鍵                 | `BETTER_AUTH_SECRET` が例示の値のままなら、本番（`NODE_ENV=production`）では起動しない                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

**外部 IdP 連携（OIDC / SAML）は今後の予定**で、まだ入っていない。入れるときは Better Auth のプラグインで
アプリケーション側の実装を 1 つにし、IdP 側（Cognito、Keycloak、既存の認証基盤）だけを環境に応じて差し替える二層構成とする。

### 3.6 権限モデル

CKANの多態的`member`テーブルを廃止し、エンティティごとに専用の membership テーブルを設ける。
ロールは `member` / `editor` / `admin` の3段階で、組織とグループのそれぞれにある。`sysadmin` はシステム全体の管理者で、
すべての判定を通る。メンバーシップとデータセットの判定は `packages/api/src/auth/permissions.ts` にある。
sysadmin だけに許す操作（組織・グループの作成・復活・完全削除など）は、ルートが `user.sysadmin` を直接確かめている。

**データセットの操作権限（所属組織のロール）:**

| 操作                             | 未ログイン | ログイン済（非メンバー） | member | editor | admin | sysadmin |
| -------------------------------- | :--------: | :----------------------: | :----: | :----: | :---: | :------: |
| 公開データセット閲覧             |     ○      |            ○             |   ○    |   ○    |   ○   |    ○     |
| 非公開データセット閲覧           |     -      |            -             |   ○    |   ○    |   ○   |    ○     |
| 削除済みデータセット閲覧（詳細） |     -      |            -             |   ○    |   ○    |   ○   |    ○     |
| 組織の無い下書きの作成           |     -      |            ○             |   ○    |   ○    |   ○   |    ○     |
| 組織の付いた下書きの作成         |     -      |            -             |   -    |   ○    |   ○   |    ○     |
| 他人の下書きの閲覧・編集・公開   |     -      |            -             |   -    |   ○    |   ○   |    ○     |
| データセット作成・編集・公開     |     -      |            -             |   -    |   ○    |   ○   |    ○     |
| データセット削除（ゴミ箱へ）     |     -      |            -             |   -    |   ○    |   ○   |    ○     |
| データセット復活                 |     -      |            -             |   -    |   ○    |   ○   |    ○     |
| データセット完全削除             |     -      |            -             |   -    |   -    |   ○   |    ○     |
| リソースの削除・復活             |     -      |            -             |   -    |   ○    |   ○   |    ○     |
| リソースの完全削除               |     -      |            -             |   -    |   -    |   ○   |    ○     |

- 下書き（ADR-039）は作成者・sysadmin・所属組織の editor が扱える（中のリソースの完全削除も）。パージの途中で止まった下書き（`purging`）も同じ
- 組織の付いた下書きを公開するときは、作成者であっても公開の時点で所属組織の editor であることを確かめ直す。組織を抜けた作成者は、下書きの閲覧・編集・削除はできるが公開はできない
- 組織の無いデータセットは sysadmin だけが変更できる。ただし下書きは除く（組織の無い下書きは作成者と sysadmin が扱える）
- ダッシュボードの削除済み一覧は editor 以上

**組織・グループの操作権限:**

| 操作                                 | 必要なもの                                       |
| ------------------------------------ | ------------------------------------------------ |
| 組織・グループの作成、復活、完全削除 | sysadmin                                         |
| 組織・グループの更新・削除           | その組織・グループの admin                       |
| 組織・グループのメンバー管理         | その組織・グループの admin                       |
| 組織・グループのメンバー一覧の閲覧   | その組織・グループの member 以上                 |
| データセットをグループに入れる       | データセットの編集権限（グループのロールは不要） |

- グループの `editor` は、今は `member` と同じことしかできない（グループで editor を求める操作が無い）。組織と同じ 3 段の形に揃えてある
- **CKAN との違い**: CKAN は、データセットをグループに入れる・外すのに、そのグループのメンバーであること（ロールは問わない）を求める
  （メンバーでなければ `member_create` は拒否し、`package_update` の `groups` は黙って無視する）。KUKAN はグループのロールを求めず、
  データセットを編集できれば入れられる。そのため、グループの admin は勝手に入れられたデータセットを外せない（外せるのはデータセットを編集できる人）。
  グループの editor と member に差が無いのは CKAN も同じ

**可視性ルール:**

- 見えないデータセット（下書き・非公開・削除済み）は、**存在しないものと同じく 404** を返す。403 は「見えるが、操作に必要なロールが無い」ときだけ返す。
  書き込み（PUT・DELETE）も、先に閲覧できるかを確かめてからロールを見る
- 公開ページ（`/dataset`）: 公開・active のみ表示。ログイン済みの場合、所属 org の非公開も表示
- 下書きは検索インデックスに入れない。非公開は入れるが、検索結果を DB で引き直して見えないものを除く
- ダッシュボード: `my_org=true` で自組織のデータセットを管理。削除済みタブで soft-deleted を閲覧可能
- 削除済みデータセットは公開ページには一切表示されない

**ユーザー管理（sysadmin のみ）:**

| 操作                           | 説明                                                                                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| ユーザー作成・編集             | 名前・表示名・ロール変更                                                                                                                          |
| ユーザー削除（ソフトデリート） | セッション・APIトークン即時無効化                                                                                                                 |
| ユーザー復活                   | ソフトデリート済みユーザーの再有効化                                                                                                              |
| ユーザー完全削除（パージ）     | パッケージにリンクがないことが条件。activity/audit_log から操作した人の ID を外す（audit_log の `purge` の行には ID・名前・メールアドレスが残る） |

**エラー応答:** RFC 9457（旧 RFC 7807）の Problem Details で返す。`KukanError` からエラーハンドラーが組む応答では、`title` はエラーコード（`NOT_FOUND`、`VALIDATION_ERROR` 等）。
ルートが本文を直接組む箇所（`app.notFound`、MCP の 405 等）も `title` はエラーコードの形にそろえている。クライアントは `status` と `type` で判断する。
画面が利用者の言語で理由を言い分ける必要があるものだけ、`type` に `https://kukan.dev/problems/<種別>` を入れる
（一覧は `packages/shared/src/problem-types.ts`）。それ以外は `about:blank`。

---

## 4. ハイブリッドデプロイ設計

### 4.1 デプロイプロファイル

```typescript
export const profiles = {
  // 開発環境
  development: {
    runtime: 'node', // ローカル node server
    database: 'postgres', // Docker Compose
    search: 'postgres', // OpenSearch 不要で開発可
    storage: 'minio', // ローカル MinIO
    ai: 'none',
    auth: 'better-auth', // メール/パスワード（外部IdP不要）
    scheduler: 'node-cron', // 品質チェック定期実行（プロセス内）
  },

  // small — 小規模（最小コスト、CDK scale=small）
  small: {
    runtime: 'node', // ECS Fargate + ALB (web 0.25vCPU/0.5GB × 1, worker 0.25vCPU/0.5GB × 1)
    database: 'rds', // RDS db.t4g.micro (Single-AZ)
    search: 'postgres', // OpenSearch オプション（t3.small.search）
    storage: 's3',
    ai: 'none', // or bedrock
    auth: 'better-auth', // + OIDC プラグイン（外部IdP連携時）
    scheduler: 'node-cron', // 品質チェック定期実行（プロセス内）
  },

  // medium — 中規模（標準推奨、CDK scale=medium）
  medium: {
    runtime: 'node', // ECS Fargate + ALB (web 0.5vCPU/1GB × 1, worker 0.5vCPU/1GB × 1)
    database: 'aurora-serverless', // Aurora Serverless v2 (0.5–2 ACU)
    search: 'opensearch', // OpenSearch Managed (m6g.large.search)
    storage: 's3',
    ai: 'bedrock',
    auth: 'better-auth', // + OIDC（Cognito or 外部IdP連携）
    scheduler: 'node-cron', // 品質チェック定期実行（Worker プロセス内）
  },

  // large — 大規模（CDK scale=large、EKS はさらに上のスケール）
  large: {
    runtime: 'node', // ECS Fargate + ALB (web 1vCPU/2GB × 2, worker 1vCPU/2GB × 2)
    database: 'aurora-serverless', // Aurora Serverless v2 (2–8 ACU, Multi-AZ)
    search: 'opensearch', // OpenSearch Managed (m6g.xlarge.search × 2, Multi-AZ)
    storage: 's3',
    ai: 'bedrock',
    auth: 'better-auth', // + OIDC
    scheduler: 'node-cron', // 品質チェック定期実行（Worker プロセス内）
  },

  // オンプレ閉域網
  'on-premise': {
    runtime: 'node', // Docker Compose
    database: 'postgres',
    search: 'opensearch', // OpenSearch OSS (Docker) or 'postgres'
    storage: 'minio',
    ai: 'ollama', // or 'none'
    auth: 'better-auth', // + OIDC（Keycloak IdP連携）
    scheduler: 'node-cron', // 品質チェック定期実行（プロセス内）
  },
}
```

**キャッシュ戦略**: 全環境共通で `lru-cache`（Node.jsインメモリLRUキャッシュ）を使用。
Redis不要。将来Redisが必要になった時点でCacheAdapter抽象化に昇格。

**キュー**: 全環境共通で PostgreSQL の `job` 表（ADR-058）。環境差が無いのでプロファイルには持たない。

### 4.2 AWS 構成（標準推奨）

Web / Worker ともに ECS Fargate で運用する。Web は ALB 経由でリクエストを受ける。
環境の設定（`webCompute: 'web-function'`）で、Web だけを Lambda Web Functions で動かすこともできる
（ADR-068）。そのとき CloudFront は OAC で Web Function を呼び、ALB は使わない。

```
┌───────────────────────────────────────────────────────────┐
│ AWS                                                        │
│                                                            │
│  Route53 → CloudFront (WAF + Cache) → [VPC Origin] → ALB (internal) │
│               │                                            │
│  ┌────────────▼──────────────────────────────────────┐    │
│  │ VPC                                                │    │
│  │                                                    │    │
│  │  ┌──────────────────────┐                          │    │
│  │  │ ECS Fargate "web"    │                          │    │
│  │  │                      │                          │    │
│  │  │ Hono API Server      │                          │    │
│  │  │ + Next.js SSR        │                          │    │
│  │  │ + CKAN互換APIレイヤー  │                          │    │
│  │  │ + Better Auth (認証)  │                          │    │
│  │  │                      │                          │    │
│  │  │ 0.25vCPU / 0.5GB     │                          │    │
│  │  │ min:1 max:10         │                          │    │
│  │  │ Auto Scaling          │                          │    │
│  │  └────┬─────────────────┘                          │    │
│  │       │                                            │    │
│  │       │ job 表へ INSERT → コミット後に POST /wake  │    │
│  │       │ （通知は内容なし、正本は DB。ADR-058）     │    │
│  │       ▼                                            │    │
│  │  ┌──────────────────┐  ┌────────────────────────┐ │    │
│  │  │ ECS Fargate      │  │ Aurora Serverless v2   │ │    │
│  │  │ "worker"         │  │ (PostgreSQL)           │ │    │
│  │  │                  │  │ job 表 = キュー        │ │    │
│  │  │ Pipeline Worker  │  │ 0.5〜N ACU             │ │    │
│  │  │ (/wake で起床)   │  └────────────────────────┘ │    │
│  │  │                  │                              │    │
│  │  │ 1vCPU / 2GB      │                              │    │
│  │  │ desiredCount: 1  │                              │    │
│  │  └──────────────────┘                              │    │
│  │                                                    │    │
│  │  ┌────────────────────────────────────────────┐   │    │
│  │  │ OpenSearch Managed                          │   │    │
│  │  │ ※小規模ならPostgreSQLフォールバックで省略可  │   │    │
│  │  └────────────────────────────────────────────┘   │    │
│  └────────────────────────────────────────────────────┘    │
│                                                            │
│  ┌──────────┐                                              │
│  │ S3       │ ← 原本ファイル + プレビューParquet            │
│  └──────────┘   S3 Gateway VPC Endpoint経由                 │
└───────────────────────────────────────────────────────────┘
```

**Web に ECS Fargate + ALB を選定した理由**

- Honoの同一Dockerイメージがオンプレ/Docker Composeとそのまま共通
- CloudFront でカスタムドメイン + ACM 証明書を設定、ALB は HTTP のみ（ADR-027）
- CloudFront Function で IP 制限を制御（WAF はオプション、ADR-027）
- CDK L2 コンストラクトで型安全に構成可能
- `autoScaleTaskCount` で CPU 使用率のターゲット追跡による Auto Scaling（ADR-020 追記）
- 元は App Runner を採用していたが、AWS のメンテナンスモード移行に伴い ECS Fargate + ALB に移行（ADR-020 参照）

**Worker に ECS Fargate を選定した理由**

- Worker はジョブキュー（PostgreSQL の `job` 表）のコンシューマー。HTTP はヘルスチェックと `/wake`（ジョブ投入の通知）だけ（ADR-058）
- Web からは Cloud Map のプライベート DNS 名で `/wake` に届く。ALB は不要
- 待ちジョブ数を Worker が CloudWatch メトリクス（`JobsWaiting`）として出し、ECS Service Auto Scaling がそれに従う

**APIとWorkerを分離する理由**

スケール特性が根本的に異なる:

|                | API                             | Worker                         |
| -------------- | ------------------------------- | ------------------------------ |
| トリガー       | ユーザーHTTPリクエスト          | ファイルアップロードイベント   |
| 頻度           | 常時（検索、閲覧、API呼び出し） | 散発的（日に数回〜数十回）     |
| レイテンシ要件 | 低レイテンシ必須（100ms以内）   | 数秒〜数十秒かかっても問題ない |
| CPU特性        | 軽い（DB/検索プロキシ）         | 重い（CSV解析、AI呼び出し）    |
| スペック       | 0.25vCPU/0.5GBで十分            | 1vCPU/2GB欲しい                |

ジョブキューによる分離で、重いCSV処理がAPI側レスポンスに影響しない。
Workerが落ちていてもジョブは `job` 表に残り、起動時に表を空になるまで処理して再開する（ADR-058）。

### 4.3 オンプレ / 閉域網構成

```
┌──────────────────────────────────────────────────────┐
│ Docker Compose                                        │
│                                                       │
│  ┌────────────┐                                      │
│  │ Caddy      │ :80 / :443                           │
│  │ (リバプロ)  │                                      │
│  └─────┬──────┘                                      │
│        │ reverse_proxy web:3000                       │
│  ┌─────▼──────┐  ┌────────────┐                      │
│  │ Web        │  │ Worker     │                      │
│  │ (Hono +    │  │ (job 表    │                      │
│  │  Next.js)  │  │  consumer) │                      │
│  └─────┬──────┘  └─────┬──────┘                      │
│        │               │                              │
│  ┌─────▼───────────────▼─────────────────────────────┐│
│  │  内部ネットワーク                                    ││
│  └──┬──────────┬──────────┬──────────────────────────┘│
│     │          │          │                            │
│  ┌──▼───┐  ┌──▼──────┐ ┌▼────────┐                  │
│  │Postgre│  │OpenSearch│ │MinIO   │                  │
│  │SQL    │  │ OSS     │ │(S3互換) │                  │
│  │+job表 │  │         │ │        │                   │
│  └───────┘  └─────────┘ └────────┘                  │
└──────────────────────────────────────────────────────┘

特徴:
  - Redis不要、キュー用コンテナも不要 → PostgreSQL の job 表（ADR-058）
  - コンテナレジストリ: 内部 Harbor 等
  - 外部アクセスなし: 事前ビルド済みイメージ使用
  - TLS証明書: 自己署名 or 内部CA
  - AI機能: ローカル LLM (Ollama) or 無効化
  - 認証: Better Auth（予定: OIDC で Keycloak IdP 連携）
  - キャッシュ: lru-cache（インメモリ、全環境共通）
```

### 4.4 コスト概算

CDK デプロイプロファイル（`infra/lib/config/scale.ts`）に基づく東京リージョンでの月額概算。
ECS タスクは Public サブネット構成（NAT Gateway 不要）、CloudFront → VPC Origin → internal ALB。

**small — 小規模（最小コスト）**

※ 詳細は `docs/specs/jp/phase4-deploy.md` のコスト試算セクションを参照。
※ ap-northeast-1（東京）リージョン基準。税別。

| 構成要素                                | 月額概算     |
| --------------------------------------- | ------------ |
| ECS Fargate "web" (0.25vCPU/0.5GB × 1)  | ~$11         |
| ECS Fargate "worker" (0.25vCPU/1GB × 1) | ~$13         |
| ALB (internal)                          | ~$18         |
| RDS db.t4g.micro + 20 GB                | ~$22         |
| CloudFront (VPC origin + 転送)          | ~$2          |
| パブリック IPv4 (ECS タスク × 2)        | ~$8          |
| S3 + Secrets + ECR + CW 等              | ~$7          |
| **合計（OpenSearch なし、税別）**       | **~$77/月**  |
| + OpenSearch t3.small.search × 1 (10GB) | + ~$43       |
| **合計（OpenSearch あり、税別）**       | **~$120/月** |

**medium — 中規模（標準推奨）**

| 構成要素                                    | 月額概算     |
| ------------------------------------------- | ------------ |
| ECS Fargate "web" (0.5vCPU/1GB × 1)         | ~$23         |
| ECS Fargate "worker" (0.5vCPU/1GB × 1)      | ~$23         |
| ALB (internal)                              | ~$18         |
| Aurora Serverless v2 (0.5–2 ACU, Single-AZ) | ~$57         |
| OpenSearch m6g.large.search × 1 (50GB)      | ~$127        |
| CloudFront (VPC origin + 転送)              | ~$3          |
| パブリック IPv4 (ECS タスク × 2)            | ~$8          |
| S3 + Secrets + ECR + CW 等                  | ~$7          |
| **合計（税別）**                            | **~$266/月** |

**large — 大規模**

| 構成要素                                     | 月額概算       |
| -------------------------------------------- | -------------- |
| ECS Fargate "web" (1vCPU/2GB × 2)            | ~$90           |
| ECS Fargate "worker" (1vCPU/2GB × 2)         | ~$90           |
| ALB (internal)                               | ~$18           |
| Aurora Serverless v2 (2–8 ACU, Multi-AZ)     | ~$444          |
| OpenSearch m6g.xlarge.search × 2 (200GB, AZ) | ~$510          |
| CloudFront (VPC origin + 転送)               | ~$5            |
| パブリック IPv4 (ECS タスク × 4)             | ~$15           |
| WAF (optional)                               | ~$11           |
| S3 + Secrets + ECR + CW 等                   | ~$10           |
| **合計（税別）**                             | **~$1,193/月** |

※ Fargate 料金: 東京リージョン vCPU $0.05056/h, メモリ $0.00553/h
※ ALB 固定料金 $0.0243/h ≒ $18/月（LCU 従量分は低トラフィック時ほぼゼロ）
※ Aurora Serverless v2: $0.12/ACU/h（東京）、0.5 ACU 常時 ≒ $44/月 + I/O
※ small の RDS db.t4g.micro は単価 ~$13/月（リザーブドで更に削減可）
※ WAF は small/medium では CloudFront Function の IP 制限で代替可（デフォルト OFF、ADR-027）

**オンプレ構成**

サーバー1台（4〜8GBメモリ）で全コンポーネント稼働可能。
Redis不要のため、Docker Composeのコンテナ数が減り運用がさらに簡素化。
クラウドランニングコストなし。

---

## 5. インフラ抽象化レイヤー

### 5.1 アダプターインターフェース

環境によって実装が変わるものだけを抽象化する。アダプターは Storage / Search / AI / Mail の4つ。
キューは当初4つ目のアダプター（SQS / ElasticMQ）だったが、PostgreSQL の `job` 表に移して環境差がなくなったため、
アダプターから外した（ADR-058、ADR-005 補足）。

```typescript
// ============================================================
// ストレージ（S3互換APIで統一）
// ============================================================
interface StorageAdapter {
  put(key: string, data: Buffer | Readable, options?: PutOptions): Promise<void>
  get(key: string): Promise<{ data: Readable; metadata: ObjectMetadata }>
  delete(key: string): Promise<void>
  exists(key: string): Promise<boolean>
  head(key: string): Promise<ObjectMetadata>
  list(prefix: string, options?: ListOptions): AsyncIterable<StorageObject>
  copy(sourceKey: string, destKey: string): Promise<void>
  getDownloadUrl(key: string, options?: UrlOptions): Promise<string>
  getUploadUrl(key: string, options?: UploadUrlOptions): Promise<UploadInstruction>
}

interface UploadInstruction {
  method: 'presigned-put' | 'presigned-post' | 'server-proxy'
  url: string
  headers?: Record<string, string>
  fields?: Record<string, string>
  expiresAt: Date
  maxSize?: number
}

// ============================================================
// 検索エンジン（ADR-009, ADR-013 参照）
// ============================================================
interface SearchAdapter {
  search(query: SearchQuery): Promise<SearchResult>
  index(doc: DatasetDoc): Promise<void>
  delete(id: string): Promise<void>
  bulkIndex(docs: DatasetDoc[]): Promise<void>
  deleteAll(): Promise<void>
}

// AppContext には search（設定に従う）と dbSearch（常に PostgreSQL）の
// 2つの SearchAdapter を注入。ダッシュボード（my_org=true）は dbSearch を使用し
// DB との一貫性を保証する。詳細は ADR-013 参照。

// ============================================================
// AI / Embedding
// ============================================================
interface AIAdapter {
  generateEmbedding(text: string): Promise<number[]>
  detectPII(text: string): Promise<PIIDetection[]>
  inferSchema(headers: string[], sampleRows: any[][]): Promise<SchemaInference>
  summarize(text: string): Promise<string>
}

// ============================================================
// メール（SES / SMTP / 送らない。ADR-083）
// ============================================================
interface MailAdapter {
  readonly enabled: boolean
  send(message: MailMessage): Promise<{ messageId?: string }>
}
```

**ジョブキュー（`@kukan/queue`）**: アダプターではない。全環境で PostgreSQL の `job` 表を使う
1 つの実装（`PostgresJobQueue`）で、Worker へは `POST /wake` で知らせる（AWS は Cloud Map の DNS 名、
Compose はサービス名）。仕組みは ADR-058、ジョブの依存関係は `docs/jobs.md` を参照。

**キャッシュ**: 抽象化不要（全環境共通で `lru-cache` を使用）

```typescript
// packages/shared/cache.ts
import { LRUCache } from 'lru-cache'

const cache = new LRUCache<string, unknown>({
  max: 1000,
  ttl: 1000 * 60 * 5, // 5分
})

export const appCache = {
  get: <T>(key: string) => cache.get(key) as T | undefined,
  set: (key: string, value: unknown) => cache.set(key, value),
  del: (key: string) => cache.delete(key),
}
```

将来Redisキャッシュが本当に必要になった時点で `CacheAdapter` に昇格させる。

### 5.2 ストレージ統一実装

S3 APIが業界標準であるため、**1クラスで全環境対応**できる。

```typescript
class S3CompatStorageAdapter implements StorageAdapter {
  private client: S3Client
  private bucket: string
  private publicBaseUrl?: string

  constructor(config: StorageConfig) {
    this.client = new S3Client({
      region: config.region,
      endpoint: config.endpoint, // ← 環境差はここだけ
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
      forcePathStyle: config.forcePathStyle,
    })
    this.bucket = config.bucket
    this.publicBaseUrl = config.publicBaseUrl
  }

  // put, get, delete, getDownloadUrl, getUploadUrl ...
  // 全メソッドが AWS SDK S3 Client 経由 → S3/MinIO/R2 全対応
}
```

各環境の設定値:

```typescript
// AWS S3
{ endpoint: undefined, region: 'ap-northeast-1', forcePathStyle: false }

// MinIO (オンプレ / Docker)
{ endpoint: 'http://minio:9000', region: 'us-east-1', forcePathStyle: true }

// Cloudflare R2
{ endpoint: 'https://{account}.r2.cloudflarestorage.com', forcePathStyle: false }
```

**MinIO** はS3互換のオブジェクトストレージOSS（Go製、Apache 2.0ライセンス）。
Docker Composeで `minio/minio` イメージを起動するだけで、
AWS S3と全く同じAPIがオンプレ上で利用可能。管理UIも付属。

### 5.3 検索フォールバック

PostgreSQLのみで最低限の検索を動作させる:

```typescript
class PostgresSearchAdapter implements SearchAdapter {
  // メタデータ全文検索 → TSVECTOR
  // ファセット → GROUP BY + COUNT
  // リソース内検索 → metadata JSONB
  // ベクトル検索 → pgvector 拡張（オプション）
}
```

| 機能                  | PG検索 (最小) | OpenSearch (フル) |
| --------------------- | :-----------: | :---------------: |
| メタデータ全文検索    |      ✅       |        ✅         |
| ファセット検索        | ✅ (GROUP BY) | ✅ (Aggregations) |
| CSV/Excelヘッダー検索 |  ✅ (JSONB)   |        ✅         |
| CSV行データ検索       |  △ (制限的)   |        ✅         |
| PDF本文検索           |      ❌       |        ✅         |
| セマンティック検索    | △ (pgvector)  |     ✅ (kNN)      |
| 地理空間検索          | ✅ (PostGIS)  |  ✅ (geo_shape)   |
| 日本語形態素解析      |  △ (pg_trgm)  |   ✅ (kuromoji)   |

小規模自治体はPostgreSQLのみで開始し、必要に応じてOpenSearchを追加する
**段階的スケールアップ**が可能。

### 5.4 AI アダプター

```typescript
class OpenAIAdapter implements AIAdapter {
  /* OpenAI API / Azure OpenAI */
}
class BedrockAdapter implements AIAdapter {
  /* AWS Bedrock */
}
class OllamaAdapter implements AIAdapter {
  /* ローカル LLM (閉域網用) */
}
class NoOpAIAdapter implements AIAdapter {
  // AI機能無効 — 全メソッドがスキップ or デフォルト値返却
  // 最小構成・閉域網で外部API不可の場合
}
```

### 5.5 バケット構造

```
bucket/
  ├── resources/                    # 原本ファイル（アップロード or 外部 URL から取得）
  │   └── {packageId}/{resourceId}.{token}
  ├── uploads/                      # 署名付き URL で送られた、確定前のファイル（ADR-088）
  │   └── {packageId}/{resourceId}.{token}
  ├── previews/                     # プレビュー Parquet（ADR-014）
  │   └── {packageId}/{resourceId}.parquet
  ├── thumbnails/                   # サムネイル・ページ画像（Phase 5+）
  │   └── {resourceId}/
  │       ├── thumb.webp
  │       ├── page-001.webp
  │       └── page-002.webp
  └── exports/                      # エクスポートファイル（一時）
      └── {job_id}/{filename}
```

---

## 6. DBスキーマ設計

### 6.1 設計方針

- コアテーブル名は維持（package, resource, group 等）→ 移行容易性
- `*_revision` テーブル群を全廃 → `audit_log` に統合
- `package_extra` / `group_extra` を廃止 → JSONB `extras` カラムに統合
- `member` テーブルの多態性を解消 → 用途別テーブルに分離
- DataStore関連テーブルを全廃
- 論理削除フラグは使わず、`state` 列で状態を持つ（§6.3）。`package` と `resource` の `deleted_at` は、ゴミ箱に入れた時刻の記録（ADR-082）

**列の正本は `packages/db/src/schema/` の Drizzle 定義**であり、本節は表の役割と規約だけを書く。
マイグレーションは `packages/db/drizzle/` に Drizzle Kit で生成する（worker が起動時に適用。§4 / `docs/specs/jp/phase4-deploy.md`）。

### 6.2 表の一覧

| 区分                | 表                                                              | 定義ファイル                        | 役割                                                                                  |
| ------------------- | --------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------- |
| カタログ            | `organization`、`group`                                         | `organization.ts` 等                | 組織とグループ（分離）                                                                |
|                     | `package`                                                       | `package.ts`                        | データセット（= CKAN package）                                                        |
|                     | `resource`                                                      | `resource.ts`                       | リソース。ストレージキー、AI 抄録、埋め込み（pgvector）、品質の列、未反映フラグを持つ |
|                     | `vocabulary`、`tag`、`package_tag`                              | `tag.ts`                            | タグ                                                                                  |
|                     | `user_org_membership`、`user_group_membership`、`package_group` | `membership.ts`                     | メンバーシップとグループ所属（多態性を解消し用途別に分離）                            |
| 認証（Better Auth） | `user`、`session`、`account`、`verification`、`rate_limit`      | `user.ts`・`auth.ts`                | ユーザー、セッション、資格情報、回数制限（§3.5）                                      |
| SSO                 | `sso_provider`、`sso_link_reservation`、`sso_link_refusal`      | `auth.ts`                           | サイトの IdP、SSO の紐づけの予約、紐づけを断った理由（ADR-076）                       |
|                     | `api_token`                                                     | `api-token.ts`                      | API トークン（SHA-256 のハッシュだけを保存）                                          |
| パイプライン        | `job`                                                           | `job.ts`                            | ジョブキュー（ADR-058）。終わったジョブは消す                                         |
|                     | `resource_pipeline`、`resource_pipeline_step`                   | `resource-pipeline.ts`              | パイプラインの実行記録                                                                |
|                     | `resource_version`                                              | `resource-version.ts`               | 正本の版（ADR-043 層 1）                                                              |
|                     | `resource_version_file_metadata`                                | `resource-version-file-metadata.ts` | 版のファイルに埋め込まれたメタデータ（ADR-081）                                       |
|                     | `resource_malware_scan`、`malware_scan_hold`                    | `malware-scan.ts`                   | ウイルス検査の結果と、検査が終わるまでの配信の保留（ADR-088）                         |
|                     | `orphaned_object`                                               | `orphaned-object.ts`                | ストレージオブジェクトの回収予約（ADR-045）                                           |
|                     | `fetch_rate_limit`                                              | `fetch-rate-limit.ts`               | 外部 URL 取得のホストごとの間隔                                                       |
| 記録                | `audit_log`                                                     | `audit.ts`                          | 監査ログ（`*_revision` の代替）                                                       |
|                     | `sign_in_log`                                                   | `auth.ts`                           | ログインの成功・失敗とログアウト（ADR-084）                                           |
|                     | `activity`                                                      | `activity.ts`                       | アクティビティストリーム                                                              |
|                     | `ai_usage`                                                      | `ai-usage.ts`                       | AI の呼び出しと利用量                                                                 |
| 設定                | `system_setting`                                                | `system-setting.ts`                 | ランタイム設定（ADR-036）。サイトのメタデータ（ADR-064）もここのキー                  |
|                     | `webhook_endpoint`                                              | `webhook-endpoint.ts`               | webhook の送信先（ADR-089）。送信先ごとに 1 行                                        |
|                     | `announcement`                                                  | `announcement.ts`                   | お知らせ                                                                              |

DuckLake のカタログ（ADR-043 層 2）は PostgreSQL ではなく、リソースごとの SQLite ファイルに置く（ADR-067）。

### 6.3 列の規約と例外

カタログの実体（`organization`、`group`、`package`、`resource` 等）は次の形をとる。

- `id`: UUID（`gen_random_uuid()`）
- `created` / `updated`: `TIMESTAMPTZ NOT NULL DEFAULT now()`。`updated` は DB では自動更新せず、更新する側が書く
- `extras`: JSONB（`{}`）。型は TypeScript の側で付ける
- 子・結合表への外部キーは `ON DELETE CASCADE`。それ以外の参照（`package.owner_org`、`audit_log.user_id`、`tag.vocabulary_id` 等）は指定せず NO ACTION なので、参照先の行を消すサービスは、その前に参照元を片付けておく必要がある（片付け忘れは外部キーの違反で失敗する）

次は形が違う。理由があって違う。

| 表                                                  | 形                                                                         | 理由                              |
| --------------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------- |
| `user`・`session`・`account`                        | text の id、`createdAt` / `updatedAt`                                      | Better Auth の表の形に合わせる    |
| `verification`                                      | UUID の id、`createdAt` / `updatedAt`                                      | 同上（id だけ UUID）              |
| `rate_limit`                                        | text の id、時刻列なし                                                     | Better Auth が期限切れを消す      |
| `sso_provider`                                      | text の id、`created` / `updated`                                          | SSO プラグインの表の形（ADR-076） |
| `fetch_rate_limit`、`orphaned_object`               | 自然キー（FQDN、オブジェクトキー）が主キー                                 | 1 キー 1 行                       |
| `resource_version_file_metadata`                    | 版の id（`version_id`）が主キー                                            | 版ごとに 1 行                     |
| `resource_malware_scan`                             | リソースの id と内容のハッシュが主キー、時刻は `scanned_at`・`released_at` | 同じ内容の版は結果を共有する      |
| `malware_scan_hold`                                 | 自然キー（オブジェクトキー）が主キー、時刻は `expires_at` のみ             | 1 キー 1 行。検査が終われば消す   |
| `sso_link_refusal`                                  | `user_id` が主キー、`refused` のみ                                         | 利用者ごとに最後の 1 件だけ       |
| `audit_log`                                         | `BIGSERIAL`、`created_at` のみ                                             | 追記だけの記録。期限で消す        |
| `sign_in_log`                                       | `BIGSERIAL`、`created_at` のみ                                             | 追記だけの記録。期限で消す        |
| `activity`、`api_token`、メンバーシップ             | `created`（`created_at`）のみ                                              | 更新しない                        |
| `vocabulary`、`tag`、`package_tag`、`package_group` | 時刻列なし                                                                 | 更新しない                        |

**`state` の値**（`varchar`。enum や CHECK 制約は使わない。値の型は `package` が `packages/shared/src/types.ts`、`resource_version` が `packages/shared/src/version-views.ts`、`job` が `packages/db/src/schema/job.ts` にあり、ほかは書き込むサービスのリテラル）:

| 表                 | 値                              | 一時値・旧方式の値                                                                                      |
| ------------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `package`          | `draft` / `active` / `deleted`  | `purging`（パージの途中。ADR-039）                                                                      |
| `organization`     | `active` / `deleted`            | `purging`（ADR-028）                                                                                    |
| `group`            | `active` / `deleted`            | なし（パージは 1 トランザクション）                                                                     |
| `resource`         | `active` / `deleted`            | `purging`（パージの途中。ADR-082）                                                                      |
| `resource_version` | `active` / `purging` / `purged` | 旧方式の巻き戻しが残した行だけ `superseded`（新しくは書かない。`packages/shared/src/version-views.ts`） |
| `user`             | `active` / `deleted`            | なし                                                                                                    |
| `job`              | `ready` / `dead`                | なし（終わったジョブは行ごと消す。ADR-058）                                                             |

`deleted` は「ゴミ箱」で、パージ（完全削除）で行が消える。`package` と `resource` は、`deleted_at` から
`TRASH_RETENTION_DAYS`（既定 30、`0` は無効）日たつと worker が自動でパージする（ADR-082。監査ログの `user_id` は空、`authMethod` は `system`）。`purging` は外部の掃除を始める前に立てる印で、
立っている間は復元も配下の新規作成もできない。途中で落ちても `purging` のまま残り、再実行が拾う（ADR-028）。
同時に走るパージどうしの排他は、この印ではなくリソースの実行 claim が担う（ADR-044）。

**未反映フラグ**: `package.doc_sync_due_at`、`resource.doc_sync_due_at` / `embedding_due_at` / `content_index_due_at` は、
検索索引・埋め込みへの反映を待っていることを示す（立っていれば NULL でない）。書き込みと同じ文で立て、
反映したジョブが下ろす（`docs/jobs.md`）。

**ログインの記録（`sign_in_log`、ADR-084）**: ログインの成功・失敗とログアウトを、Better Auth のフックから 1 行ずつ書く
（`packages/api/src/auth/sign-in-log.ts`）。書けなくてもログインは通す。該当者のいないアドレスは残さない。
読むのは `GET /api/v1/admin/sign-in-log` と `/dashboard/admin/audit-log/sign-in`（sysadmin だけ）。変える・消す API は無い。

**監査ログ（`audit_log`）に書く操作**: 権限・設定とカタログの操作（ADR-085）を、その変更と同じトランザクションで 1 行書く
（例外はユーザー作成と本人のパスワード変更で、Better Auth が書き終えたあとに書く）。何も変わらない保存は書かない。
編集は変わった項目の名前（`fields`）だけを残し、値は書かない
（例外はデータセットの所属の組織と公開・非公開、お知らせの公開日時で、前後の値を残す）。
`user_id` は操作した人、
`changes.authMethod` はその人の認証の方法（`session` / `token`。期限切れの自動の完全削除は `system` で `user_id` なし。`pnpm db:create-user` は `cli` で `user_id` なし。
worker が書く `resource_version` の `purge` の行には無く、`purge_request` の行にある）。
ユーザーの id は text なので `entity_id` には入らず、`changes.userId` に置く（`entity_id` は乱数）。
トークンの値やパスワードは書かない。書き込みは `packages/api/src/services/audit.ts` の `writeAudit` を通す。
読むのは `GET /api/v1/admin/audit-log` と `/dashboard/admin/audit-log/changes`（sysadmin だけ、API トークンは不可）。対象の名前は、表示のときに今のものを引く。

| `entity_type`            | `action`                                             | `entity_id`         | `changes`                                                                                                                                                                                  |
| ------------------------ | ---------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `user`                   | `create`                                             | 乱数                | `userId`、`role`（初回ユーザーの昇格は `bootstrap: true`、ADR-038）                                                                                                                        |
| `user`                   | `update`（役割が変わったときだけ）                   | 乱数                | `userId`、`previousRole`、`role`                                                                                                                                                           |
| `user`                   | `delete` / `restore`                                 | 乱数                | `userId`                                                                                                                                                                                   |
| `user`                   | `change-password`（本人）                            | 乱数                | `userId`                                                                                                                                                                                   |
| `user`                   | `purge`                                              | 乱数                | `purgedUserId`、`purgedEmail`、`purgedName`                                                                                                                                                |
| `organization`           | `member_add` / `member_update` / `member_remove`     | 組織の id           | `userId`、`role`（`member_update` は `previousRole` も。同じ役割での追加は書かない）                                                                                                       |
| `group`                  | 同上                                                 | グループの id       | 同上                                                                                                                                                                                       |
| `organization` / `group` | `create` / `update` / `delete` / `restore` / `purge` | 組織・グループの id | `update` は `fields`。`purge` は `purgedName`（名前）。組織の `purge` は worker が書き、`packages`（消したデータセットの数）も                                                             |
| `organization`           | `purge_request`                                      | 組織の id           | なし（完全削除を頼んだ人）                                                                                                                                                                 |
| `announcement`           | `create` / `update` / `delete`                       | お知らせの id       | `create` は `publishedAt`。`update` は `fields` と、変わったときだけ `previousPublishedAt`・`publishedAt`                                                                                  |
| `api_token`              | `create` / `revoke`                                  | トークンの id       | `userId`（持ち主）、`name`（`create` は `expiresAt` も）                                                                                                                                   |
| `catalog`                | `delete_all`（`DELETE /admin/data`）                 | 乱数                | 消した件数（`packages`、`organizations`、`groups`、`tags`）。`audit_log` 自体は消さない                                                                                                    |
| `system_setting`         | `update`                                             | 設定の id           | `key`、`value`、`previous`                                                                                                                                                                 |
| `webhook_endpoint`       | `create` / `update` / `regenerate-secret` / `delete` | 送信先の id         | `label`、`host`（URL のホスト名だけ）。`create`・`update` は `events`・`enabled`、`update` は `urlChanged` も                                                                              |
| `resource`               | `create` / `update` / `delete` / `restore` / `purge` | リソースの id       | `packageId`。`purge` は `purgedName`（名前）も。`update` は `fields`（ファイルの差し替えは `file`、表の設定は `primaryKey`・`columnRoles`・`columnTypes`、抄録の非表示は `summaryHidden`） |
| `resource`               | `revert`                                             | リソースの id       | `packageId`、`restoredFrom`（戻した版。空にしたときは null）、`version`（作った版）                                                                                                        |
| `resource`               | `scan_release`                                       | リソースの id       | `packageId`、`hash`、`threat`（ウイルス検査で止めたファイルの配信の再開）                                                                                                                  |
| `package`                | `create` / `publish` / `delete` / `restore`          | データセットの id   | `ownerOrg`、`private`。`create` は `state` と、一緒に登録した `resourceIds` も                                                                                                             |
| `package`                | `update`                                             | データセットの id   | `fields`（並べ替えは `resourceOrder`、区切りは `resourceSections`）。`private`・`ownerOrg` は変わったときだけ、前の値（`previousPrivate`・`previousOwnerOrg`）と                           |
| `package`                | `purge`                                              | データセットの id   | `ownerOrg`、`purgedName`（名前）。下書きは `draft: true`                                                                                                                                   |
| `resource_version`       | `purge_request` / `purge`                            | リソースの id       | `packageId`、`version`、`reason`（`purge` は `rolledBack` も）                                                                                                                             |
| `resource_version`       | `type_review`                                        | リソースの id       | `packageId`、`version`、`choices`（列ごとの選択、Versioning ii-c §8.4）                                                                                                                    |

### 6.4 計画中の表（未実装）

次の表は計画のみで、まだ作っていない。

#### Quality Monitor

```sql
-- ============================================================
-- 品質チェック結果
-- ============================================================
CREATE TABLE quality_check (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  check_type      VARCHAR(50) NOT NULL,  -- 'health_check' | 'csv_validation' | 'metadata_audit' | 'pii_scan'
  resource_id     UUID REFERENCES resource(id) ON DELETE CASCADE,
  dataset_id      UUID REFERENCES package(id) ON DELETE CASCADE,
  organization_id UUID REFERENCES organization(id),
  status          VARCHAR(20) NOT NULL,  -- 'ok' | 'warning' | 'error'
  details         JSONB NOT NULL,        -- チェック種別ごとの詳細結果
  checked_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at     TIMESTAMPTZ,           -- 問題解決日時
  resolved_by     TEXT REFERENCES "user"(id)
);

CREATE INDEX idx_quality_check_resource ON quality_check(resource_id, check_type);
CREATE INDEX idx_quality_check_org ON quality_check(organization_id, status);
CREATE INDEX idx_quality_check_date ON quality_check(checked_at DESC);

-- ============================================================
-- 品質スコア履歴（日次集計）
-- ============================================================
CREATE TABLE quality_score_history (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organization(id),
  date            DATE NOT NULL,
  total_resources INTEGER NOT NULL,
  healthy_count   INTEGER NOT NULL,
  broken_links    INTEGER NOT NULL,
  csv_errors      INTEGER NOT NULL,
  metadata_completeness NUMERIC(5,2),  -- 0.00〜100.00
  pii_warnings    INTEGER NOT NULL,
  overall_score   NUMERIC(5,2),        -- 0.00〜100.00
  UNIQUE(organization_id, date)
);
```

#### Harvest

```sql
-- ============================================================
-- Harvest
-- ============================================================
CREATE TABLE harvest_source (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  url             TEXT NOT NULL,
  title           TEXT,
  type            VARCHAR(50) NOT NULL,
  config          JSONB DEFAULT '{}',
  active          BOOLEAN DEFAULT TRUE,
  organization_id UUID REFERENCES organization(id),
  created         TIMESTAMPTZ DEFAULT NOW(),
  updated         TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE harvest_job (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id       UUID NOT NULL REFERENCES harvest_source(id),
  status          VARCHAR(20) DEFAULT 'pending',
  gather_started  TIMESTAMPTZ,
  gather_finished TIMESTAMPTZ,
  import_started  TIMESTAMPTZ,
  import_finished TIMESTAMPTZ,
  stats           JSONB,
  created         TIMESTAMPTZ DEFAULT NOW()
);
```

---

## 7. パイプライン

### 7.1 設計方針

パイプライン処理は**ステップ分割**で設計する。
各ステップは独立したビジネスロジック（全環境共通）で、
キューイングも全環境で PostgreSQL の `job` 表を使う（ADR-058）。

```
pipeline/
  ├── steps/                          # ビジネスロジック（全環境共通）
  │   ├── analyze.ts                  # ファイル種別判定、処理プラン決定
  │   ├── extract.ts                  # コンテンツ抽出
  │   │   ├── tabular.ts              #   CSV/Excel処理
  │   │   ├── document.ts             #   PDF処理
  │   │   ├── geospatial.ts           #   GeoJSON処理
  │   │   └── image.ts                #   画像処理
  │   ├── preview.ts                  # プレビューJSON生成 → S3保存
  │   ├── ai.ts                       # スキーマ推定、PII検出、要約、Embedding
  │   └── index.ts                    # OpenSearchインデックス、PostgreSQL更新
  │
  └── process-resource.ts             # 全ステップを順次実行する統合関数
```

### 7.2 ステップ定義

```typescript
interface PipelineStep<TInput, TOutput> {
  name: string
  execute(input: TInput, ctx: ServiceContext): Promise<TOutput>
}

// Analyze → Extract → Preview → AI → Index
const PIPELINE_STEPS = [analyzeStep, extractStep, previewStep, aiStep, indexStep]

// 全ステップを順次実行する統合関数
async function processResource(resourceId: string, ctx: ServiceContext) {
  await db
    .update(schema.resources)
    .set({ status: 'processing' })
    .where(eq(schema.resources.id, resourceId))

  try {
    const analyzed = await analyzeStep.execute({ resourceId }, ctx)
    const extracted = await extractStep.execute(analyzed, ctx)
    const previewed = await previewStep.execute(extracted, ctx)
    const aiResult = await aiStep.execute(previewed, ctx)
    await indexStep.execute(aiResult, ctx)

    await db
      .update(schema.resources)
      .set({ status: 'complete' })
      .where(eq(schema.resources.id, resourceId))
  } catch (err) {
    await db
      .update(schema.resources)
      .set({ status: 'error', error: String(err) })
      .where(eq(schema.resources.id, resourceId))
    throw err // ジョブキュー側でリトライ判断（上限に達したら dead）
  }
}
```

### 7.3 全体フロー

```
ユーザーがファイルをアップロード
       │
       ▼
  API Server (ECS Fargate "web")
  「resourceレコード作成、S3にPresigned URL発行、即座にレスポンス返却」
  → ユーザーには「アップロード完了、処理中」と表示
       │
  クライアントがPresigned URLにファイルをPUT
       │
  アップロード完了通知
       │
       ▼
  queue.enqueue('resource-pipeline', { resourceId })
  （job 表に INSERT → コミット後に Worker へ POST /wake、ADR-058）
       │
       ├─ [AWS] ECS Fargate "worker" が通知を受け、job 表から取得
       │                     → processResource(resourceId) 実行
       │
       └─ [開発/オンプレ] Worker プロセスが通知を受け、job 表から取得
       │
       ├── Step 1: Analyze（軽量）
       │   ファイル種別判定、サイズ確認、処理プラン決定
       │
       ├── Step 2: Extract（中〜重量）
       │   コンテンツ抽出（CSV→JSON、PDF→テキスト等）
       │
       ├── Step 3: Preview（中量）
       │   プレビューJSON生成、サムネイル生成 → S3保存
       │
       ├── Step 4: AI（中量、オプション）
       │   スキーマ推定、PII検出、要約、Embedding生成
       │   ※NoOpAIAdapterならスキップ
       │
       └── Step 5: Index（軽量）
           OpenSearchインデックス投入、PostgreSQL resource更新
           status = 'complete'
       │
       ▼
  ユーザーの画面が自動更新（SSE or ポーリング）
  → プレビューが表示される
```

### 7.4 API → キュー → Worker 実装

**API側（ジョブ投入）:**

```typescript
// packages/api/routes/resources.ts
app.post('/datasets/:id/resources', async (c) => {
  const file = await c.req.file('file')
  const s3Key = await storage.upload(file)
  const resource = await db
    .insert(schema.resources)
    .values({
      datasetId,
      s3Key,
      status: 'pending',
    })
    .returning()

  // job 表に INSERT し、Worker に通知（ADR-058）
  await queue.enqueue(PIPELINE_JOB_TYPE, { resourceId: resource.id })

  return c.json(resource, 202) // Accepted
})
```

**Worker側:** ヘルスチェックと同じ HTTP サーバーの `/wake` で通知を受け、`queue.process()` に
登録したジョブ型ごとのハンドラーで、取得できるジョブがなくなるまで処理する（`apps/worker/src/index.ts`）。
キュー用のコンテナは全環境で要らない。job 表にした理由と仕組みは ADR-058 を参照。

### 7.5 ファイル種別ごとの処理

| 種別              | 抽出処理                 | プレビュー               | OpenSearch格納               |
| ----------------- | ------------------------ | ------------------------ | ---------------------------- |
| CSV/TSV           | スマートパース           | テーブルJSON             | ヘッダー + 全行データ + 全文 |
| Excel             | シート別パース           | テーブルJSON（シート別） | 同上                         |
| PDF               | テキスト抽出             | ページ画像化             | 抽出テキスト全文             |
| 画像              | EXIF + OCR（オプション） | サムネイル生成           | OCRテキスト + EXIF           |
| GeoJSON/Shapefile | GeoJSON正規化            | 地図プレビュー           | geo_shape + 属性             |
| XML/JSON          | 構造解析                 | ツリービュー             | テキスト化                   |
| テキスト/HTML     | そのまま                 | テキスト/HTMLビュー      | 全文                         |
| その他            | なし                     | ダウンロードのみ         | ファイル名・メタのみ         |

### 7.6 スマートパーサー（日本の自治体CSV対応）

```typescript
interface StructureAnalysis {
  detected_header_row: number
  multi_line_header: boolean
  header_rows: number[]

  skipped_prefix_rows: number[] // タイトル・説明行
  skipped_suffix_rows: number[] // 合計・注釈行

  headers: {
    original: string // "施設名称（通称含む）"
    display: string // 表示用（原本まま）
    normalized: string // "facility_name"（AI推定）
    inferred_type: ColumnType // "text" | "number" | "date"
    duplicate_index?: number // 重複時の連番
    width_hint: number
  }[]

  value_transforms: {
    column_index: number
    patterns: {
      pattern: string // "▲{n}" → negative number
      transform: string
    }[]
  }[]
}
```

パース戦略:

1. ヘッダー行検出（マルチライン対応）
2. データ開始行検出（タイトル・説明行スキップ）
3. フッター検出（「合計」「注」「※」「出典」等）
4. 重複ヘッダー解決
5. 型推定（"1,234"→number、"▲500"→number、"R5.4.1"→date、"-"→null）

### 7.7 プレビューデータ

```typescript
interface PreviewData {
  resource_id: string
  format: string
  generated_at: string

  table?: {
    sheets: {
      name: string
      structure: StructureAnalysis
      rows: any[][] // 先頭200行
      total_rows: number
      column_stats?: ColumnStat[]
    }[]
  }

  document?: {
    page_count: number
    page_image_keys: string[]
    extracted_text_preview: string // 先頭2000文字
  }

  image?: {
    thumbnail_key: string
    width: number
    height: number
    exif?: Record<string, any>
  }

  geospatial?: {
    type: string
    feature_count: number
    bbox: [number, number, number, number]
    sample_features: any[] // 先頭20フィーチャー
  }

  ai_notes?: string[] // AIが検出した注意点
}
```

プレビューJSONはS3に保存し、CDN経由で配信。
表示時にDBアクセスもOpenSearchアクセスも不要。
フィルタ・ソートは200行に対しクライアントサイドJSで実行。

---

## 8. OpenSearch 統合検索

### 8.1 インデックス設計

```typescript
// パッケージインデックス
interface PackageDocument {
  id: string
  name: string
  title: string
  notes: string
  tags: string[]
  organization_name: string
  organization_title: string
  groups: string[]
  license_id: string
  state: string
  type: string
  private: boolean
  extras: Record<string, any>
  created: string
  updated: string
  res_formats: string[]
  resource_count: number
  spatial_coverage?: GeoJSON
  temporal_start?: string
  temporal_end?: string
  ai_summary?: string
  ai_tags?: string[]
  embedding?: number[]
  quality_score?: number
}

// リソースインデックス（全リソース横断検索）
interface ResourceDocument {
  resource_id: string
  dataset_id: string
  dataset_title: string
  organization: string
  resource_name: string
  format: string
  content_type: 'tabular' | 'document' | 'geospatial' | 'image' | 'text' | 'other'
  extracted_text: string
  original_headers?: string[]
  normalized_headers?: string[]
  row_count?: number
  sample_rows?: Record<string, any>[]
  summary?: string
  semantic_tags?: string[]
  embedding?: number[]
  pii_detected?: boolean
  geo_shape?: GeoJSON
  temporal_range?: { start: string; end: string }
}
```

### 8.2 検索API

```
# メタデータ検索（CKAN package_search 互換）
GET /api/3/action/package_search?q=横浜市+公園&facet.field=["tags","organization"]

# 統合検索（新機能: メタデータ + データ本体 + ファイル内容を横断）
GET /api/v1/search?q=横浜市+人口&scope=all
GET /api/v1/search?q=横浜市+人口&scope=metadata
GET /api/v1/search?q=横浜市+人口&scope=content
GET /api/v1/search?q=横浜市+人口&scope=semantic

# リソース内検索・データアクセス
GET /api/v1/resources/{id}/search?q=中区
GET /api/v1/resources/{id}/rows?limit=100&offset=0
GET /api/v1/resources/{id}/preview
GET /api/v1/resources/{id}/download
GET /api/v1/resources/{id}/schema

# BI ツール向け OData フィード（読み取り専用、`/api/v1` の下ではない。ADR-055）
GET /odata/v1/resources/{id}/Rows
```

### 8.3 Solr → OpenSearch 移行のポイント

| 項目         | Solr (CKAN)          | OpenSearch (新版)                   |
| ------------ | -------------------- | ----------------------------------- |
| 全文検索     | text フィールド      | multi_match query                   |
| ファセット   | facet.field          | aggregations                        |
| 地理空間     | 要PostGIS + 追加設定 | geo_shape ネイティブ                |
| 日本語       | kuromoji 追加必要    | kuromoji 標準バンドル               |
| ベクトル検索 | Solr 9.x から限定的  | kNN + dense_vector                  |
| Node.js      | 非公式ライブラリ     | 公式 @opensearch-project/opensearch |
| ライセンス   | Apache 2.0           | Apache 2.0                          |
| デプロイ     | ZooKeeper必要        | Docker単体で動作                    |

---

## 9. AI機能

### 9.1 スキーマ自動推定・意味付け

CSVアップロード時にAIがカラムの意味を推定:

- 「施設名称」→ semantic: "facility_name", type: "text"
- 「緯度」→ semantic: "latitude", type: "float", geo_role: "lat"
- 「住所」→ semantic: "address", type: "text", pii_risk: "medium"

### 9.2 PII（個人情報）検出・公開前チェック

```
アップロード → PII自動検出
  ├─ 検出なし → 公開可能
  ├─ 低リスク → 警告表示、管理者判断
  └─ 高リスク → 公開ブロック、管理者レビュー必須

匿名化オプション提案:
  マスキング / ハッシュ化 / 一般化 / 列削除 / k-匿名化
```

### 9.3 メタデータ自動生成・セマンティック検索

- 説明文自動生成、タグ・カテゴリ自動付与
- 類似データセット自動リンク
- データ品質スコア算出
- Embedding生成 + OpenSearch kNN ベクトル検索
- ハイブリッド検索（キーワード + セマンティック）

---

## 10. Quality Monitor（データ品質監視）

### 10.1 設計方針

データカタログの品質劣化は、公開後に時間とともに進行する。
リンク切れ、CSV形式崩れ、メタデータ不備、秘匿情報混入などの問題を、
**毎日の自動チェック**で検出し、管理者にレポートする。

従来この種の監視は外部ツールに頼る必要があった（例: Datashelf データカタログ管理）が、
モダンクローンではコア機能として内蔵する。データとアクションが同一システム内で完結するため、
検出 → 通知 → 修正 → 再チェックのサイクルを迅速に回せる。

```
packages/
  └── quality/                        # Quality Monitor パッケージ
      ├── checks/
      │   ├── health-check.ts         # リンク切れ検出（HTTP HEAD/GET）
      │   ├── csv-validator.ts        # CSV形式エラーチェック
      │   ├── metadata-audit.ts       # メタデータ完全性チェック
      │   └── pii-scanner.ts          # 秘匿情報検出（AIAdapter連携）
      ├── scheduler.ts                # 定期実行スケジューラー
      ├── report.ts                   # 品質レポート生成
      └── index.ts
```

### 10.2 品質チェック項目

#### リンク切れ検出

外部URLリソース（`resource.url_type = 'link'`）に対して定期的にHTTP HEADリクエストを送信し、
到達可能性を検証する。

```typescript
interface HealthCheckResult {
  resourceId: string
  url: string
  statusCode: number | null // HTTP ステータスコード（タイムアウト時はnull）
  responseTimeMs: number | null
  error?: string // "TIMEOUT" | "DNS_RESOLUTION" | "SSL_ERROR" | ...
  checkedAt: Date
  previousStatus: 'ok' | 'warning' | 'error' | null
}

async function checkResourceHealth(resource: Resource): Promise<HealthCheckResult> {
  // HEAD リクエスト（5秒タイムアウト）
  // 4xx/5xx → error
  // リダイレクト3回以上 → warning
  // SSL証明書期限切れ → warning
  // タイムアウト → 3回リトライ後 error
}
```

**外部ツールとの決定的な違い:**

- リンク切れ検出と同時に `resource.health_status` をDB更新
- OpenSearchインデックスにフラグ反映 → 検索結果でリンク切れリソースを非表示/警告表示可能
- 管理者通知（メール / Webhook）を即座に送信
- ダッシュボードにリアルタイム集計表示

#### CSV形式エラーチェック

アップロード済みCSVファイルをS3から取得し、構造的な問題を検出する。
パイプライン処理時のスマートパーサー（7.6節）と同じロジックを再利用。

```typescript
interface CsvValidationResult {
  resourceId: string
  issues: CsvIssue[]
  checkedAt: Date
}

interface CsvIssue {
  type:
    | 'column_mismatch' // 行ごとの列数不一致
    | 'encoding_error' // 文字化け検出
    | 'empty_header' // 空ヘッダー
    | 'duplicate_header' // 重複ヘッダー
    | 'mixed_line_endings' // 改行コード混在
    | 'trailing_whitespace' // 不要な空白
    | 'inconsistent_quoting' // クォーティング不整合
  severity: 'error' | 'warning'
  rowNumber?: number
  columnIndex?: number
  message: string
}
```

#### メタデータ完全性チェック

データセット・リソースのメタデータが十分に記入されているかを検査する。

```typescript
interface MetadataAuditResult {
  datasetId: string
  completenessScore: number // 0〜100（必須項目の充足率）
  issues: MetadataIssue[]
}

interface MetadataIssue {
  type:
    | 'missing_required' // 必須項目未記入
    | 'missing_recommended' // 推奨項目未記入
    | 'outdated_temporal' // 時間範囲が古い
    | 'missing_license' // ライセンス未設定
    | 'missing_description' // 説明文なし
    | 'short_title' // タイトルが短すぎる
    | 'no_tags' // タグ未設定
    | 'stale_data' // 長期間更新なし
  field?: string
  message: string
}
```

チェック基準はDCAT-AP準拠をデフォルトとし、組織ごとにカスタマイズ可能:

```typescript
// packages/quality/metadata-audit.ts
const DEFAULT_RULES: MetadataRule[] = [
  { field: 'title', required: true, minLength: 5 },
  { field: 'notes', required: true, minLength: 20 },
  { field: 'license_id', required: true },
  { field: 'tags', required: true, minCount: 1 },
  { field: 'author', recommended: true },
  { field: 'maintainer', recommended: true },
  // 組織ごとの追加ルール: organization.extras.metadata_rules でオーバーライド
]
```

#### 秘匿情報検出

AIAdapter を使ったPII（個人情報）スキャン。パイプライン処理時（9.2節）に加え、
定期的な再スキャンで見逃しを防ぐ。

```typescript
interface PiiScanResult {
  resourceId: string
  findings: PiiFinding[]
  scanType: 'pipeline' | 'periodic'
  checkedAt: Date
}

interface PiiFinding {
  type: 'name' | 'address' | 'phone' | 'email' | 'id_number' | 'other'
  confidence: number // 0.0〜1.0
  location: {
    row?: number
    column?: string
    sample?: string // マスク済みサンプル: "田中 ＊＊"
  }
}
```

### 10.3 スケジューリング

定期処理は全環境で Worker プロセス内の cron（croner）で実行する。
当初案の EventBridge Scheduler → SQS の経路は採らない（SQS は ADR-058 で廃止）。

実装済みの品質チェックはリンク確認（ヘルスチェック）だけで、既定では 5 分ごと（`HEALTH_CHECK_CRON='*/5 * * * *'`）に
前回確認から `HEALTH_CHECK_STALENESS_HOURS`（既定 24 時間）たったリソースを HEAD で確かめる。
次のリソースをパイプラインのジョブとして `job` 表に積む。追加インフラ不要。

- 変更を検知したもの（ETag / Last-Modified が変わった）
- 変更判定用のヘッダーが無く、前回の全取得から `HEALTH_CHECK_FULL_FETCH_INTERVAL_HOURS`（既定 168 時間）たったもの（全取得してハッシュで比べる）

```
Worker プロセス内の cron（HEALTH_CHECK_CRON）
    │
    ▼
check-batch.ts → リソースURL確認（HEAD）→ DB更新
    │ 変更検知・定期全取得の対象だけ queue.enqueue('resource-pipeline', ...)
    ▼
Worker が job 表から取得 → 再取得・再処理
```

CSV 検証・メタデータ監査・PII 検出の定期実行は当初案のまま未実装（スケジュールも未定）。

### 10.4 品質ダッシュボード

管理画面のトップに品質サマリーを表示する。

```typescript
interface QualityDashboard {
  overview: {
    totalDatasets: number
    totalResources: number
    healthyResources: number // リンク正常
    brokenLinks: number // リンク切れ
    csvErrors: number // CSV形式エラー
    metadataCompleteness: number // 平均メタデータ充足率(%)
    piiWarnings: number // PII検出数
    lastCheckedAt: Date
  }
  trends: {
    // 過去30日の推移
    date: string
    brokenLinks: number
    csvErrors: number
    completeness: number
  }[]
  topIssues: QualityIssue[] // 優先度順の問題リスト
}
```

品質スコアの推移を可視化し、「先月のリンク切れ率: 14.8% → 今月: 2.1%」のような
改善の定量化ができる。これにより品質維持のモチベーションと説明責任を支える。

### 10.5 品質レポート

定期チェック結果を組織管理者に自動送信する。

```typescript
interface QualityReport {
  organizationId: string
  period: { from: Date; to: Date }
  summary: {
    newIssues: number
    resolvedIssues: number
    totalOpenIssues: number
    overallScore: number // 0〜100
    scoreDelta: number // 前期比
  }
  sections: {
    healthCheck: HealthCheckSummary
    csvValidation: CsvValidationSummary
    metadataAudit: MetadataAuditSummary
    piiScan: PiiScanSummary
  }
  recommendations: string[] // AI生成の改善提案（オプション）
}
```

配信方式:

- メール通知（組織管理者宛）
- Webhook（Slack / Teams連携）
- ダッシュボード内レポートビュー
- CSVエクスポート（メタデータ一覧 + 品質ステータス付き）

### 10.6 DBスキーマ

Quality Monitor関連テーブル（`quality_check`、`quality_score_history`）は **6.4節**（計画・未実装）。
`resource` テーブルの品質カラム（`health_status`、`health_checked_at`、`health_check_state`、`quality_issues`）は実装済み
（`packages/db/src/schema/resource.ts`）。

---

## 11. Data Editor（データ入力・整備）— アドオンモジュール

### 11.1 設計方針

CKANには「データを作る・整える」機能が完全に欠落している。
CKANは「完成したファイルをアップロードする場所」でしかなく、
各部署がExcelで独自にデータを作成するため、列名不統一・表記揺れ・形式不整合が日常的に発生する。

Data Editorは、この問題を「入力時点で防ぐ」ためのアドオンモジュールである。
Quality Monitor（10節）が品質の「検出・修正」なら、Data Editorは品質の「予防」。
両方揃って初めてデータ品質のライフサイクルが完成する。

```
Data Editor（予防）              Quality Monitor（検出）
  入力時バリデーション              リンク切れ検出
  表記揺れ正規化                   CSV形式チェック
  参照整合性チェック                メタデータ完全性
  スキーマ定義・制約                PII検出
       │                            │
       ▼                            ▼
   "綺麗に作る"                  "汚れを見つける"
```

**アドオンとする理由:**

1. **全自治体に必須ではない** — 既にデータ作成フローが確立している組織もある
2. **独立した価値がある** — カタログなしでも庁内データ管理ツールとして単体運用可能
3. **段階的導入が可能** — カタログ導入 → 品質問題が可視化 → Data Editor追加、という自然なストーリー

ただし「深く統合されたアドオン」であり、同じDB・認証基盤・ストレージを共有し、
カタログとシームレスにつながる。追加インフラコストはほぼゼロ。

```
ckan-modern/
├── apps/
│   ├── worker/         # Pipeline Worker
│   ├── web/            # カタログUI + Hono API（単一オリジン）
│   └── editor/         # ← Data Editor UI（独立デプロイ可能）
├── packages/
│   ├── editor-core/    # ← Data Editor ビジネスロジック
│   │   ├── schema-definition.ts   # スキーマ定義・カラム制約
│   │   ├── validation.ts          # 入力バリデーション
│   │   ├── normalization.ts       # 表記揺れ正規化
│   │   ├── reference.ts           # データ間参照関係
│   │   ├── versioning.ts          # バージョン管理
│   │   └── export.ts              # カタログへの公開エクスポート
│   └── ...
```

### 11.2 スキーマ定義・入力制約

Data Editorのテーブルは「スキーマ定義」を持ち、列ごとに型・制約・正規化ルールを設定できる。
これにより入力時点でデータ品質を担保する。

```typescript
interface EditorTable {
  id: string
  name: string // "佐賀市公共施設一覧"
  organizationId: string
  columns: EditorColumnSchema[]
  createdBy: string
  createdAt: Date
  updatedAt: Date
}

interface EditorColumnSchema {
  name: string // "施設名称"
  normalizedName: string // "facility_name"（AI推定 or 手動設定）
  type: 'text' | 'number' | 'date' | 'select' | 'boolean' | 'reference'
  required: boolean
  description?: string // カラム説明（ツールチップ表示）
  position: number // 表示順

  constraints: {
    pattern?: string // 正規表現（例: 郵便番号 "^\d{3}-\d{4}$"）
    min?: number // 数値最小値
    max?: number // 数値最大値
    minLength?: number // 文字列最小長
    maxLength?: number // 文字列最大長
    allowedValues?: string[] // プルダウン選択肢
    dateFormat?: string // "YYYY-MM-DD" | "YYYY/MM/DD"
    numberFormat?: {
      decimal: boolean // 小数許可
      negative: boolean // 負数許可
      separator: boolean // 桁区切りカンマ表示
    }
    unique?: boolean // ユニーク制約
    referenceTable?: string // 参照先テーブルID
    referenceColumn?: string // 参照先カラム名
  }

  normalization?: ColumnNormalization
}
```

**自治体でよく使う制約パターン（プリセット）:**

```typescript
const PRESETS = {
  郵便番号: { type: 'text', constraints: { pattern: '^\\d{3}-\\d{4}$' } },
  電話番号: { type: 'text', constraints: { pattern: '^0\\d{1,4}-\\d{1,4}-\\d{4}$' } },
  緯度: { type: 'number', constraints: { min: 20, max: 46, decimal: true } },
  経度: { type: 'number', constraints: { min: 122, max: 154, decimal: true } },
  日付: { type: 'date', constraints: { dateFormat: 'YYYY-MM-DD' } },
  メールアドレス: { type: 'text', constraints: { pattern: '^[^@]+@[^@]+$' } },
  URL: { type: 'text', constraints: { pattern: '^https?://' } },
}
```

### 11.3 表記揺れ正規化

データ入力時に自動的に表記を正規化する。
このロジックは `packages/editor-core/normalization.ts` に実装し、
パイプラインのスマートパーサー（7.6節）とも共有する。

```typescript
interface ColumnNormalization {
  trim: boolean // 前後空白除去
  fullWidthToHalf: boolean // 全角英数字→半角 "１２３" → "123"
  halfWidthKanaToFull: boolean // 半角カタカナ→全角 "ｱｲｳ" → "アイウ"
  companyNormalize: boolean // "㈱" → "株式会社"、"(有)" → "有限会社"
  addressNormalize: boolean // 住所の正規化（全角数字→半角、丁目・番地）
  customRules: NormalizationRule[]
}

interface NormalizationRule {
  pattern: string // 正規表現 or リテラル
  replacement: string
  description: string // "全角ハイフン類を統一"
}
```

**自治体データの典型的な正規化ルール:**

| カテゴリ | 元データ             | 正規化後                   |
| -------- | -------------------- | -------------------------- |
| 法人名   | ㈱インフォ・ラウンジ | 株式会社インフォ・ラウンジ |
| 法人名   | (有)サンプル商事     | 有限会社サンプル商事       |
| 日付     | ２０２５年４月１日   | 2025-04-01                 |
| 日付     | R7.4.1               | 2025-04-01                 |
| 数値     | 1,234,567            | 1234567                    |
| 数値     | ▲500                 | -500                       |
| 住所     | 佐賀市　栄町１−１    | 佐賀市栄町1-1              |
| 電話番号 | ０９５２−２４−XXXX   | 0952-24-XXXX               |
| ハイフン | −／‐／ー／—          | -（半角ハイフン統一）      |

正規化は入力時にリアルタイム適用し、元の入力値も保持する（復元可能）。

### 11.4 データ間参照関係

Data Editorのテーブル間に参照関係を設定できる。
これにより「施設名を毎回手入力」ではなく「マスターデータから選択」となり、
表記揺れの大半を構造的に防ぐ。

```typescript
// 施設マスターテーブル
const facilityTable = defineTable({
  name: '佐賀市公共施設',
  columns: [
    { name: '施設コード', type: 'text', constraints: { unique: true } },
    { name: '施設名称', type: 'text', required: true },
    { name: '住所', type: 'text' },
    { name: '緯度', type: 'number', presetType: '緯度' },
    { name: '経度', type: 'number', presetType: '経度' },
  ],
})

// イベントテーブル → 施設を参照
const eventTable = defineTable({
  name: 'イベント情報',
  columns: [
    { name: 'イベント名', type: 'text', required: true },
    {
      name: '開催施設',
      type: 'reference',
      constraints: {
        referenceTable: '佐賀市公共施設',
        referenceColumn: '施設名称', // ← プルダウンで施設を選択
      },
    },
    { name: '開催日', type: 'date', presetType: '日付' },
  ],
})
```

UIでは参照カラムがプルダウン（オートコンプリート付き）として表示される。
参照先マスターの更新は、参照元テーブルにも自動反映。

```
editor_table_reference テーブル:
  source_table_id → target_table_id
  source_column   → target_column
```

### 11.5 バージョン管理・承認フロー

Data Editor上のデータ変更はすべてバージョン管理される。
庁内の承認フロー（担当者が編集 → 上長が承認 → 公開）にも対応。

```typescript
interface DataVersion {
  id: string
  tableId: string
  versionNumber: number
  createdBy: string
  createdAt: Date
  changeType: 'create' | 'update' | 'delete' | 'schema_change'
  changeSummary: string // "3行追加、2行更新"
  rowsAdded: number
  rowsUpdated: number
  rowsDeleted: number
  snapshotKey: string // S3上のスナップショットファイル

  // 承認フロー
  approvalStatus: 'draft' | 'pending_review' | 'approved' | 'rejected' | 'published'
  reviewedBy?: string
  reviewedAt?: Date
  reviewComment?: string
  publishedAt?: Date
}
```

**承認フロー:**

```
担当者が編集 → "レビュー依頼" → 上長に通知
                                    │
                              ┌─────┴─────┐
                              ▼           ▼
                          "承認"        "差し戻し"
                              │           │
                              ▼           ▼
                        "公開" ボタン   担当者に通知
                              │         再編集
                              ▼
                    カタログに自動エクスポート
```

バージョン間の差分表示（どのセルが変更されたか）も提供。
任意のバージョンへのロールバックが可能。

### 11.6 カタログ連携（エクスポート・自動公開）

Data Editorとカタログの統合ポイント。承認済みデータをワンクリックで公開:

```
Data Editor上のテーブル（承認済み）
    │
    │ "カタログに公開" ボタン
    ▼
  ① CSV/JSON生成 → S3保存（StorageAdapter）
  ② package/resource レコード作成 or 更新（Drizzle ORM）
  ③ メタデータ自動付与（テーブル名→タイトル、カラム説明→スキーマ情報）
  ④ queue.enqueue('resource-pipeline', { resourceId })（job 表、ADR-058）
  ⑤ パイプライン実行（ただし既にバリデーション済みなので高速）
  ⑥ OpenSearchインデックス更新
    │
    ▼
カタログ上にデータセットとして公開
```

**連携オプション:**

```typescript
interface CatalogPublishOptions {
  datasetId?: string // 既存データセットを更新（nullなら新規作成）
  organizationId: string
  format: 'csv' | 'json' | 'xlsx'
  license: string
  visibility: 'public' | 'private'
  autoUpdate: boolean // テーブル更新時に自動再公開
  autoUpdateSchedule?: string // cron式（例: 毎月1日に公開更新）
}
```

`autoUpdate: true` にすると、Data Editor上でデータが承認されるたびに
カタログ側のリソースが自動更新される。手動エクスポート不要。

**Quality Monitorとの連携:**

Data Editor経由で作成されたリソースは `resource.source = 'editor'` フラグが付く。
Quality Monitorはこのフラグを見て、CSV形式チェックをスキップできる
（Editor経由なら既にバリデーション済みのため）。

### 11.7 API連携（外部システムへのデータ提供）

Data Editor上のテーブルデータを外部システムにAPIで提供する。
佐賀市DMSでは「スーパーアプリへのイベントデータ提供」に使われている機能。

```typescript
// Data Editor テーブルのAPI自動公開
app.get('/api/v1/editor/tables/:tableId/rows', async (c) => {
  // 認証チェック（APIキー or Better Auth セッション）
  // クエリパラメータ: limit, offset, sort, filter
  // レスポンス: JSON配列
})

app.get('/api/v1/editor/tables/:tableId/rows/:rowId', async (c) => {
  // 特定行の取得
})

// Webhook: テーブル更新時に外部システムに通知
app.post('/api/v1/editor/tables/:tableId/webhooks', async (c) => {
  // { url: 'https://saga-app.example.com/webhook', events: ['row.created', 'row.updated'] }
})
```

カタログ経由のAPI（`/api/v1/resources/{id}/rows`）との違い:

- カタログAPI: 公開済みリソースの読み取り専用。エンドユーザー向け
- Editor API: 編集中テーブルのリアルタイムデータ。システム連携向け

### 11.8 DBスキーマ

```sql
-- ============================================================
-- Data Editor テーブル定義
-- ============================================================
CREATE TABLE editor_table (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT NOT NULL,
  description     TEXT,
  organization_id UUID NOT NULL REFERENCES organization(id),
  schema          JSONB NOT NULL,        -- EditorColumnSchema[] の配列
  row_count       INTEGER DEFAULT 0,
  created_by      UUID NOT NULL REFERENCES "user"(id),
  created         TIMESTAMPTZ DEFAULT NOW(),
  updated         TIMESTAMPTZ DEFAULT NOW()
);

-- ============================================================
-- Data Editor 行データ（JSONB格納）
-- ============================================================
CREATE TABLE editor_row (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  table_id        UUID NOT NULL REFERENCES editor_table(id) ON DELETE CASCADE,
  row_number      INTEGER NOT NULL,
  data            JSONB NOT NULL,        -- { "施設名称": "...", "住所": "..." }
  raw_data        JSONB,                 -- 正規化前の元データ（復元用）
  validation_errors JSONB DEFAULT '[]',  -- バリデーションエラー
  created_by      UUID REFERENCES "user"(id),
  created         TIMESTAMPTZ DEFAULT NOW(),
  updated         TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_editor_row_table ON editor_row(table_id, row_number);

-- ============================================================
-- Data Editor テーブル間参照関係
-- ============================================================
CREATE TABLE editor_table_reference (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_table_id UUID NOT NULL REFERENCES editor_table(id) ON DELETE CASCADE,
  source_column   TEXT NOT NULL,
  target_table_id UUID NOT NULL REFERENCES editor_table(id) ON DELETE CASCADE,
  target_column   TEXT NOT NULL
);

-- ============================================================
-- Data Editor バージョン管理
-- ============================================================
CREATE TABLE editor_version (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  table_id        UUID NOT NULL REFERENCES editor_table(id) ON DELETE CASCADE,
  version_number  INTEGER NOT NULL,
  change_type     VARCHAR(20) NOT NULL,  -- 'create' | 'update' | 'delete' | 'schema_change'
  change_summary  TEXT,
  rows_added      INTEGER DEFAULT 0,
  rows_updated    INTEGER DEFAULT 0,
  rows_deleted    INTEGER DEFAULT 0,
  snapshot_key    TEXT,                   -- S3上のスナップショット
  created_by      UUID NOT NULL REFERENCES "user"(id),
  created         TIMESTAMPTZ DEFAULT NOW(),

  -- 承認フロー
  approval_status VARCHAR(20) DEFAULT 'draft',
  reviewed_by     UUID REFERENCES "user"(id),
  reviewed_at     TIMESTAMPTZ,
  review_comment  TEXT,
  published_at    TIMESTAMPTZ,
  UNIQUE(table_id, version_number)
);

-- ============================================================
-- Data Editor → カタログ連携
-- ============================================================
CREATE TABLE editor_catalog_link (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  table_id        UUID NOT NULL REFERENCES editor_table(id) ON DELETE CASCADE,
  dataset_id      UUID NOT NULL REFERENCES package(id),
  resource_id     UUID NOT NULL REFERENCES resource(id),
  auto_update     BOOLEAN DEFAULT FALSE,
  auto_schedule   TEXT,                  -- cron式（自動公開スケジュール）
  last_published  TIMESTAMPTZ,
  publish_format  VARCHAR(10) DEFAULT 'csv',
  created         TIMESTAMPTZ DEFAULT NOW()
);
```

---

## 12. MCP サーバー

Streamable HTTP（ステートレス）トランスポートで `POST /api/mcp` を公開する。現状は
**ツールのみ**を提供し、MCP リソース（URI）は未実装。実装済みと当初構想（未実装）を区別して示す。

```typescript
const mcpServer = new MCPServer({
  tools: [
    // --- 実装済み（カタログ探索 + データクエリ） ---
    { name: 'search_datasets', description: 'データセットを検索（組織・タグでフィルタ）' },
    { name: 'get_dataset', description: 'データセット詳細（リソース一覧含む）を取得' },
    { name: 'get_resource', description: 'リソースのメタデータと URL を取得' },
    { name: 'get_resource_schema', description: 'リソースの列スキーマを取得（ADR-032 Part A）' },
    { name: 'query_resource', description: 'リソースに読み取り専用 SQL を実行（ADR-032 Part B）' },
    { name: 'list_organizations', description: '組織一覧を取得' },
    { name: 'list_groups', description: 'グループ（カテゴリ）一覧を取得' },
    { name: 'list_tags', description: 'タグ一覧を取得' },

    // --- 未実装（当初構想・将来） ---
    // { name: 'get_dataset_summary', description: 'AI要約と統計を取得' },          // Phase 5+（AI）
    // { name: 'search_across_data', description: 'リソース横断のデータ検索' },
    // { name: 'get_quality_report', description: '品質レポートを取得' },           // Quality Monitor（Phase 4+）
    // { name: 'check_broken_links', description: 'リンク切れ状況を確認' },          // Quality Monitor
    // { name: 'list_editor_tables', description: 'Data Editor テーブル一覧を取得' },   // Data Editor（Phase 7+）
    // { name: 'get_editor_table_data', description: 'Data Editor テーブルのデータを取得' }, // Data Editor
  ],
  // --- 未実装（当初構想・将来）: MCP リソース（URI）。現状はツールのみ ---
  // resources: [
  //   { uri: 'dataset://{id}', description: 'データセットメタデータ' },
  //   { uri: 'resource://{id}/data', description: 'リソースデータ内容' },
  //   { uri: 'editor://{tableId}', description: 'Data Editor テーブルデータ' },
  // ],
})
```

---

## 13. プラグインアーキテクチャ

```typescript
interface CatalogPlugin {
  name: string
  version: string

  hooks?: {
    'dataset:beforeCreate'?: (data: DatasetInput) => DatasetInput | void
    'dataset:afterCreate'?: (dataset: Dataset) => void
    'resource:afterUpload'?: (resource: Resource) => void
    'resource:afterPipeline'?: (resource: Resource, result: PipelineResult) => void
    'search:modifyQuery'?: (query: SearchQuery) => SearchQuery
    'preview:render'?: (resource: Resource) => PreviewComponent | null
    'quality:afterCheck'?: (result: QualityCheckResult) => void
    'quality:customCheck'?: (resource: Resource) => QualityIssue[]
    'editor:beforePublish'?: (table: EditorTable, data: any[]) => any[] | void
    'editor:afterPublish'?: (table: EditorTable, resource: Resource) => void
    'editor:customValidation'?: (row: any, schema: EditorColumnSchema[]) => ValidationError[]
  }

  components?: {
    'dataset-detail-sidebar'?: React.ComponentType
    'resource-preview'?: React.ComponentType<{ resource: Resource }>
    'admin-panel-tab'?: React.ComponentType
    'editor-toolbar'?: React.ComponentType
  }

  routes?: RouteDefinition[]
  schemaExtensions?: Record<string, FieldDefinition>
}
```

主要extension機能はコアに取り込み済み（harvest, spatial, scheming, dcat）。
新規プラグインはTypeScript/JavaScript + npmパッケージとして配布。

---

## 14. CKAN API互換レイヤー

### 14.1 互換対象（優先度順）

**P1: 必須（データ移行・ハーベスト互換）**

- package_list, package_show, package_search
- resource_show, organization_list, organization_show
- group_list, group_show, tag_list, tag_show

**P2: 高優先（既存クライアント互換）**

- package_create / update / patch / delete
- resource_create / update / delete
- organization_create / update
- user_show, user_list, package_autocomplete

**P3: 中優先**

- member_create / delete, user_create / update
- current_package_list_with_resources
- package_search の全ファセットオプション

**廃止**: datastore\_\* 系 → 代替: /api/v1/resources/{id}/rows, /search 等

### 14.2 実装

```typescript
const ckanCompat = new Hono()

ckanCompat.all('/api/3/action/:action', async (c) => {
  const action = c.req.param('action')
  const handler = ckanActionRegistry.get(action)
  if (!handler) {
    return c.json({ success: false, error: { __type: 'Not Found' } }, 404)
  }
  const params = c.req.method === 'GET' ? c.req.query() : await c.req.json()
  const result = await handler(params, await buildContext(c))
  return c.json({ help: handler.helpText, success: true, result })
})
```

---

## 15. データ移行

```
既存CKAN                                KUKAN
┌──────────┐                           ┌─────────┐
│PostgreSQL │─── ckanapi dump ─────────►│Migration │
│(メタデータ)│     (JSONL)              │CLI Tool  │
└──────────┘                           │          │
┌──────────┐                           │  ① JSONL解析        │
│FileStore │─── rsync / S3 sync ──────►│  ② スキーマ変換       │
│          │                           │    extras → JSONB   │
└──────────┘                           │    revision除外     │
                                       │    member分離       │
                                       │  ③ PostgreSQL投入   │
                                       │  ④ S3ファイルコピー  │
                                       │  ⑤ パイプライン実行 │
                                       │  ⑥ OpenSearchインデ │
                                       │    ックス構築       │
                                       └─────────┘
```

---

## 16. 取捨選択サマリー

### 取り入れるもの

| 要素                     | 理由             |
| ------------------------ | ---------------- |
| Action API (RPC形式)     | 互換性の生命線   |
| コアデータモデル         | 移行基盤         |
| DCAT/DCAT-AP 標準        | 国際相互運用性   |
| ファセット検索           | 必須UX           |
| 組織/グループ管理        | 運用必須         |
| Harvest                  | エコシステム連携 |
| 空間検索                 | GISニーズ        |
| アクティビティストリーム | 監査・通知       |
| プレビュー機能           | ユーザー要望大   |

### CKANにない新規機能

| 要素                                | 理由                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------- |
| **Quality Monitor（品質監視）**     | リンク切れ・CSV形式・メタデータ不備の自動検出。Datashelf機能のコア統合    |
| **Data Editor（データ入力・整備）** | 表記揺れ防止・入力制約・参照関係・承認フロー。佐賀市DMS機能のアドオン統合 |
| 品質ダッシュボード                  | 品質スコア推移の可視化、組織別レポート自動送信                            |
| PII検出・公開前チェック             | 秘匿情報の自動検出、公開ブロックワークフロー                              |
| AI メタデータ自動生成               | スキーマ推定、要約、タグ付与、品質スコア算出                              |
| セマンティック検索                  | Embedding + kNN によるベクトル検索                                        |
| 全リソース横断検索                  | CSV行データ・PDF本文・画像OCRを含む統合検索                               |
| MCPサーバー                         | AIエージェント連携                                                        |

### 廃止・再設計するもの

| 要素                      | 代替                                           |
| ------------------------- | ---------------------------------------------- |
| DataStore (RDBテーブル化) | OpenSearch + プレビューJSON                    |
| DataStore API             | リソース検索/行取得API                         |
| XLoader / DataPusher+     | Pipeline Worker（ジョブキュー + ステップ分割） |
| \*\_revision テーブル群   | audit_log                                      |
| Solr                      | OpenSearch (OSS)                               |
| package_extra (EAV)       | JSONB extras                                   |
| member (多態テーブル)     | 用途別テーブル                                 |
| Pythonプラグイン          | TypeScriptプラグイン                           |
| Jinja2テンプレート        | React + Next.js                                |
| Redis / BullMQ（v3）      | PostgreSQL `job` 表（ADR-058）+ lru-cache      |
| Auth.js（v3）             | Better Auth + OIDC                             |

---

## 17. 実装ロードマップ

### Phase 1: Foundation ✅

- プロジェクトセットアップ（Turborepoモノレポ + pnpm workspaces）
- DBスキーマ設計・マイグレーション（Drizzle ORM — `packages/db`）
- インフラ抽象化レイヤー（StorageAdapter, SearchAdapter, AIAdapter, QueueAdapter）
  ※ QueueAdapter は後にアダプターから外し `@kukan/queue` に（ADR-058）
- コアCRUD API（package, resource, organization, group, tag, user）
- CKAN互換APIレイヤー（P1エンドポイント10個）
- 認証基盤（Better Auth — メール/パスワード + API Key + sysadminロール）
- Docker Compose 開発環境
- PostgreSQL ILIKE 検索（フォールバック）
- lru-cacheユーティリティ（`packages/shared`）
- テスト基盤（Vitest — ユニット + 統合、194テスト）

### Phase 2: フロントエンド

- Next.js 16 (App Router) + shadcn/ui + Tailwind CSS 4（`apps/web`）
- データセット一覧・詳細・検索UI
- 組織・グループ一覧・詳細UI
- 管理画面（パッケージ/組織/グループ CRUD）
- 認証UI（ログイン/登録 — Better Auth クライアント連携）
- i18n 基盤（日本語/英語 — 構造のみ、翻訳は段階的追加）

### Phase 3: Pipeline & ファイルストレージ

- Pipeline Worker（QueueAdapter — SQS/ElasticMQ + ステップ分割パイプライン）
  ※ キューは後に PostgreSQL の `job` 表へ移行（ADR-058）
- スマートパーサー（日本語CSV対応）
- プレビューJSON生成・S3保存
- ファイルアップロードUI + Presigned URL対応
- PDF/Excel/画像のコンテンツ抽出
- OpenSearch統合インデックス（リソース横断検索）
- プレビューUI（テーブル・PDF・地図・画像）

### Phase 4: Quality Monitor

- **Quality Monitor 基盤**（`packages/quality`）
  - リンク切れ検出（HTTP HEAD巡回）
  - CSV形式エラーチェック（スマートパーサー再利用）
  - メタデータ完全性チェック
  - スケジューラー（Worker プロセス内の cron）
  - quality_check / quality_score_history テーブル
- **品質ダッシュボード**（品質スコア推移、問題一覧、組織別レポート）

### Phase 5: AI & 高度機能

- AIスキーマ推定・メタデータ自動生成
- PII検出・公開前チェックフロー
- **PII定期再スキャン**（Quality Monitor + AIAdapter連携）
- **品質レポート自動送信**（メール / Webhook / CSVエクスポート）
- セマンティック検索（Embedding + kNN）
- Harvest機能（CKAN互換プロトコル）
- 空間検索（geo_shape）
- データ移行CLIツール

### Phase 6: デプロイ & エコシステム

- AWS ECS Fargate + ALB デプロイ（CDK — Web + Worker）
- オンプレ Docker Compose 本番構成（Redis不要）
- プラグインシステム
- MCPサーバー
- DCAT/DCAT-AP エクスポート
- OpenAPI仕様自動生成

### Phase 7: Data Editor — アドオン

- **`packages/editor-core`** ビジネスロジック
  - スキーマ定義・入力制約エンジン
  - 表記揺れ正規化（スマートパーサーとロジック共有）
  - データ間参照関係
  - バージョン管理・承認フロー
- **`apps/editor`** フロントエンドUI
  - スプレッドシートライク編集UI（AG Grid or 類似OSSベース）
  - スキーマ定義管理画面
  - 差分表示・ロールバック画面
  - 承認フローUI
- **カタログ連携**
  - ワンクリック公開（Editor → S3 → Pipeline → カタログ）
  - 自動公開スケジュール（`editor_catalog_link`）
- **API連携**
  - Editor テーブルデータのREST API自動公開
  - Webhook通知（外部システム連携）
- **DBスキーマ**（`editor_table`, `editor_row`, `editor_version`, `editor_catalog_link`）

---

## 18. リスクと対策

| リスク                                | 対策                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------- |
| CKAN API完全互換の困難さ              | 主要エンドポイントの「実用的互換」に絞る                                     |
| OpenSearchの運用コスト                | PostgreSQLフォールバックで省略可能                                           |
| 日本語CSVの多様性                     | スマートパーサーの段階的改善 + AI活用                                        |
| 既存CKANエクステンション非互換        | コア取り込み + プロトコルレベル互換                                          |
| 自治体のIT環境制約（閉域網等）        | Docker Compose一括デプロイ、AI無効化可、Redis不要                            |
| ECS Fargate タスク数上限              | デフォルトクォータ申請で拡張可、国レベルは EKS 検討                          |
| Embedding生成コスト                   | バッチ処理 + オプション化 + NoOpAdapter                                      |
| Better Authの成熟度（まだ若い）       | OIDC標準準拠のため、将来IdP差し替え容易                                      |
| Data Editorのスコープ肥大化           | アドオン設計で分離。コアカタログ機能と独立してリリース可                     |
| スプレッドシートUI の大規模データ性能 | 仮想スクロール + サーバーサイドページネーション。1万行超はバッチ編集UIに切替 |

---

_v4 — Turborepoモノレポ構成、Better Auth認証基盤、Redis排除（SQS/ElasticMQ + lru-cache）、
QueueAdapter抽象化、API/Worker SQSイベント駆動分離（SQS は後に PostgreSQL の `job` 表へ置換、ADR-058）、
Quality Monitor（Datashelf機能のコア統合: リンク切れ・CSV検証・メタデータ監査・PII検出）、
Data Editor（佐賀市DMS機能のアドオン統合: スキーマ定義・表記揺れ正規化・参照関係・承認フロー・カタログ連携）、
コスト最適化（~$144〜170/月、ECS Fargate + ALB 構成）を反映_
