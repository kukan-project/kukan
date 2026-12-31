# KUKAN — プロジェクトルール

> **Knowledge Unified Katalog And Network**
> みんなが使えるデータカタログ — CKANモダンクローン

## プロジェクト概要

CKANの後継として設計されたTypeScriptフルスタックのデータカタログシステム。
クラウド（AWS）からオンプレミス・閉域網（LGWAN等）まで対応するハイブリッドデプロイ設計。

主な前提: Node.js 26、TypeScript 7、Next.js 16（App Router）+ React 19 + Tailwind CSS 4 + shadcn/ui、Hono 5、Drizzle ORM、Zod 4、Better Auth。
学習時より新しい版が多いので、書く前にその版の書き方を確かめる（版は各 `package.json`）。

設計書全文: `docs/design-v4.md`
パイプラインの実行時挙動（書き込みと条件の対応、オブジェクトの一生）: `docs/pipeline.md`
ジョブの依存関係（誰が何を積むか、全件と個別、claim の有無）: `docs/jobs.md`
開発の落とし穴: `docs/development-notes.md`。DuckLake のクエリ・イメージの依存・画面の通知・検索の計測に触る前と、思い当たらない失敗に当たったときに見る
日本語の用語と出典の書き方: `docs/writing-style.md`

## 開発フロー

PR を出すことになる作業は、**始める前に `docs/development-flow.md` を読み**、そのとおりに最後まで進める。

- PR を出す前に、**敵対的検証**（経緯を知らない別のエージェント）→ **シンプリファイ**（`/simplify`）→
  **別モデルのレビュー**（Codex、使えなければ Fable）を済ませ、結果を PR の「検証の記録」に書く。3 つは別のもので、
  互いの代わりにならない。チェックリストにも別々の項目として入れる
- 省けるのは、軽微な変更の前 2 つだけ（Dependabot の PR は別）。軽微かどうかと、後から変えたときに何をやり直すかは、
  同じ文書の §2 の基準で決める。ADR・仕様書・設計の文書は軽微ではない
- CI の合格までは都度の確認なしで進め、**マージは人が決める**
- 検証やレビューを頼まれた側（Codex を含む）、作業の一部だけを任された側は、このフローを始めない

## コーディング規約

### 命名規則

- ファイル名: `kebab-case`（例: `storage-adapter.ts`）
- クラス・インターフェース: `PascalCase`（例: `StorageAdapter`）
- 関数・変数: `camelCase`（例: `processResource`）
- 定数: `UPPER_SNAKE_CASE`（例: `DEFAULT_PAGE_SIZE`）
- DBカラム: `snake_case`（例: `created_at`）
- テーブル名: `snake_case` 単数形（例: `package`, `resource`）

### Git コミットメッセージ

- **PR titles must be in English and follow [Conventional Commits](https://www.conventionalcommits.org/)**
  — enforced by the `pr-guard` workflow (the PR title becomes the squash commit
  subject). Allowed types (`@commitlint/config-conventional`): `feat`, `fix`,
  `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`.
- Commit messages: follow Conventional Commits format where practical.
- メンテナーが立てる Issue のタイトルは、接頭辞に日本語を続ける

### コミット前チェック

コミット前に以下を必ず実行し、すべてパスしてからコミットする（文書だけの変更は `pnpm format` だけでよい）:

```bash
pnpm lint          # oxlint
pnpm typecheck     # TypeScript 型チェック
pnpm format        # Prettier フォーマット
```

フォーマットで変更が発生した場合は、本体のコミットに含める。

### コメント

- コードのコメント（SQL を含む）は英語で書く。日本語が正本なのは ADR・仕様書などの文書
- 「何をするか」の言い換えは書かず、読んで分からない「なぜ」だけを書く。量は周囲のコードに合わせる
- SQL の中のコメントは 1 行まで。説明は関数の doc コメントに書く
- コードと公開する文書に、このリポジトリの Issue・PR の番号を書かない。理由を文章で書く
  （上流の番号は `owner/repo#123` の形なら書いてよい。CHANGELOG は例外）

### インポート規則

- パッケージ間は `@kukan/パッケージ名` でインポート
  ```typescript
  import { StorageAdapter } from '@kukan/storage-adapter'
  import { db } from '@kukan/db'
  ```
- 相対パスインポートはパッケージ内部のみ

### フロントエンド SSR / CSR 使い分け

| 領域                                              | レンダリング | API クライアント                    | 理由                                          |
| ------------------------------------------------- | ------------ | ----------------------------------- | --------------------------------------------- |
| 公開一覧（dataset, organization, group, tag）     | SSR          | `serverFetch`（`server-api.ts`）    | SEO・初回表示速度                             |
| データセット詳細（dataset/[nameOrId]）            | SSR          | `serverFetch`（`server-api.ts`）    | SEO・OGP 対応                                 |
| リソース詳細（dataset/.../resource/[resourceId]） | SSR          | `serverFetch`（`server-api.ts`）    | SEO・ダウンロードリンク                       |
| データセット検索結果（dataset?q=...）             | CSR          | `clientFetch`（`client-api.ts`）    | OpenSearch 待ちを避け体感向上・クローラー制御 |
| Dashboard layout（認証ガード）                    | SSR          | `getCurrentUser`（`server-api.ts`） | 未認証フラッシュ防止                          |
| Dashboard 各ページ                                | CSR          | `clientFetch`（`client-api.ts`）    | インタラクティブ性・ページ遷移の軽量化        |
| ヘッダー                                          | SSR          | `getCurrentUser`（`server-api.ts`） | ユーザーメニュー表示                          |

- `server-api.ts` は `import 'server-only'` でクライアントバンドルへの混入を防止
- Dashboard のユーザー情報は `UserProvider`（layout SSR → 子 CSR）で伝播、`useUser()` で参照
- UI コンポーネントは `packages/ui`（shadcn/ui）。テーマは ADR-010、ブランドの上書きは ADR-023 に従い、
  外部のスキルや一般的な shadcn の作法より優先する

### サービスとルートの責務分担

- **サービス（`services/`）**: データ操作とビジネスロジック。トランザクション、整合性チェック、CASCADE 処理を含む
- **ルート（`routes/`）**: 認証・権限チェック、リクエスト/レスポンスの変換、HTTP ステータスコードの決定

ルートは「認証 → 権限確認 → サービス呼び出し → レスポンス」に徹する。
ビジネスロジック（リンクチェック、FK の SET NULL、監査ログ記録等）はサービスに置く。

### エラーハンドリング

- カスタムエラークラスを使う（`KukanError` を基底クラス）
- エラーは発生箇所に最も近い場所でキャッチ
- APIレスポンスは RFC 9457（旧 RFC 7807）Problem Details 形式。エラーは `KukanError` の派生を投げ、
  エラーハンドラーに Problem Details を組ませる。そのとき `title` はエラーコードになる。
  ルートで本文を直接組まない（やむを得ず組む所でも `title` はエラーコードの形にする）
  ```typescript
  { type: 'about:blank', title: 'NOT_FOUND', status: 404, detail: '...' }
  ```
- 画面が利用者の言語で理由を言い分けるエラーだけ、`type` に problem type の URI を入れる
  （閉じた一覧は `packages/shared/src/problem-types.ts`）。画面は英語の `detail` ではなく `type` で分岐する

### データベース

- カタログの実体の表は `id` (UUID), `created` (TIMESTAMPTZ), `updated` (TIMESTAMPTZ) を持つ。`updated` は自動更新しない（書く側が更新する）。
  例外: Better Auth の表（`createdAt` / `updatedAt`。id は `verification` だけ UUID で他は text）、自然キーの表（`fetch_rate_limit`、`orphaned_object`、`malware_scan_hold`、`resource_malware_scan`）、
  追記だけの記録（`audit_log`、`activity`）、時刻列を持たない `vocabulary`・`tag` と結合表。一覧は `docs/design-v4.md` §6
- 論理削除は使わない（`state` カラムで管理: package は `draft` / `active` / `deleted`、organization / group / resource は `active` / `deleted`。
  package・organization・resource は purge 遷移中に一時値 `purging` を取る — ADR-028 / ADR-039 / ADR-082。
  `package`・`resource` の `deleted_at` はゴミ箱に入れた時刻で、状態の判定には使わない）
- マイグレーションは Drizzle Kit で管理。書き方（生成物、手で足す SQL、古いコードとの共存、戻さない）は `CONTRIBUTING.md` の Database Migrations
- **投影内の相関サブクエリを生 SQL で書かない。** `exists()` / `db.$count()` を使い、
  相関は WHERE 側に置く。FROM が単一テーブルのとき、Drizzle は投影に置かれた裸のカラム
  参照からテーブル修飾を落とす。`WHERE rv.resource_id = ${resource.id}` は
  `WHERE rv.resource_id = "id"` になり、内側スコープに解決されて**エラーを出さず常に
  false / 0 を返す**。型検査も、期待値が 0 のアサーションも素通りする。
  WHERE 句と JOIN のある select では修飾は保たれるので、危険なのは投影だけ。
  この種のクエリは `packages/api/src/__tests__/services/sql-shape.integration.test.ts`
  で発行 SQL を pin してから書き換え、差分を 1 件ずつ見る（値が `$1` になるのは同じ意味）。機能の変更とは PR を分ける。oxlint の
  `kukan/no-raw-subquery-in-projection` が機械的に落とす。
  上流未修正（drizzle-team/drizzle-orm#5734、修正 PR drizzle-team/drizzle-orm#5795 も取りこぼしあり）
- `exists()` / `notExists()` の副問い合わせは `db.select({})` と書く。空の投影は
  `SELECT FROM t` を生み、PostgreSQL で有効。`select 1` は select リストが評価された
  時代の名残で、`select()`（引数なし）は全カラムを列挙するため、無関係なカラム追加で
  スナップショットが動く

### テスト

- ユニットテスト: Vitest（`*.test.ts`）
- 統合テスト: Vitest + テスト用DB（`*.integration.test.ts`）
- E2Eテスト: Playwright（`*.e2e.ts`、`apps/web/src/__tests__/e2e/`）
- テストファイルは `__tests__/` サブディレクトリに配置（例: `src/__tests__/errors.test.ts`）
- E2Eテストは Docker Compose サービス起動中に実行（dev サーバーは不要。専用の `kukan_e2e` DB・3100 番の web・3101 番の worker を Playwright が用意する。SSO のテストは `--profile sso` の Keycloak が要る）
- **テストも型検査する。** `dist` へ emit するパッケージはビルド設定から `src/__tests__` を
  除外する必要があるため、`src/__tests__/tsconfig.json`（`noEmit`）を置き、`typecheck`
  スクリプトの追加パスとして実行する。型検査していないテストは、本番の型が変わっても
  黙って古いまま通る
- **統合テストの TRUNCATE は `@kukan/db-testing` の `truncateTables` を通す。**
  プールも `createTestPool` で作る（接続数の上限はそこが持つ）。TRUNCATE は対象表の
  ACCESS EXCLUSIVE を要求するので、前のテストが残した読み取りが握る ACCESS SHARE と
  デッドロックする。`truncateTables` はプールの接続を全部握ってから TRUNCATE し、
  待機中のクエリがあれば接続を返して消化させ、TRUNCATE をやり直す（空にした表に
  残りの書き込みが着地しないように）。生の `TRUNCATE` を `db.execute` で書くと、
  テストの隔離が静かに壊れる

### 環境変数

- `packages/shared/src/env.ts` で Zod バリデーション付きの環境変数定義
- `.env` ファイルはリポジトリに含めない（`.env.example` を用意）

## Review guidelines

- PR のレビューは日本語で書く（指摘の見出し・本文・要約、レビューのまとめ）。コード・識別子・エラー
  メッセージ・ログの引用は原文のまま。指摘の重さは、起きる頻度と回復の手段で量る。まれな場合で、致
  命的な状態（データの消失、取り返しのつかない状態、いつまでも残り続ける誤り）を引き起こさず、回復
  の手段（再処理・設定のやり直し・ファイルの差し替えなど、管理者の操作を含む）があるものには、対応
  を求めない。そのために実装を複雑にする提案（継ぎ足しの印・ロック・判定の追加など）はしない。それ
  でも指摘する場合は、どのくらい起きるかと、回復の手段が無い理由を書く。優先度（P1・P2 など）も同じ
  基準で付け、まれで致命的な状態を引き起こさず回復の手段があるものを P1 にしない

## インフラ抽象化の原則

環境差があるものだけアダプターを作る。それ以外は抽象化しない:

| アダプター     | AWS        | 開発/オンプレ          |
| -------------- | ---------- | ---------------------- |
| StorageAdapter | S3         | MinIO (S3互換)         |
| SearchAdapter  | OpenSearch | PostgreSQL全文検索     |
| AIAdapter      | Bedrock    | Ollama / OpenAI / NoOp |
| MailAdapter    | SES        | SMTP / 送らない        |

キャッシュは lru-cache ユーティリティ（全環境共通、アダプター不要）。
ジョブキューも環境差が無くなったのでアダプターではない — `@kukan/queue`（ADR-058、ADR-005 補足）。

## 設計判断

実装中に「なぜこの技術を選んだのか」迷ったら、`docs/adr/README.md` の一覧から該当する ADR を開く（英語版: `docs/adr/en/`）。

新しい設計判断が必要になったら、同じフォーマットで `jp/` と `en/` の両方にADRを追加し、`docs/adr/README.md` の一覧に 1 行足す。
既存ADRの判断を覆す場合は、新ADRで「ADR-XXX を置換する」と明記し、
旧ADRのステータスを「置換済み」に更新する。
詳細の補足や誤記修正は既存ADRを直接編集してよい。
実装仕様書をいつ書くか、スパイクの成果物をどう残すかも `docs/adr/README.md` にある。

## 現在のフェーズ

**Versioning ii-c まで実装済み。** 層 1（正本バージョン保持・パージ）と層 2（DuckLake
行レベル差分、主キーなし）はどちらも v0.12.0、ii-b（主キー指定による変更行追跡。
巻き戻しの版発行化・`superseded` 廃止を含む）は v0.15.0 で入っている。ii-c（型の確定、
型の変化の取り込み後の確認、主キーと型の推奨、値なしの印）は 2026-11-22 に実装を終えた
（実装仕様書: `docs/specs/jp/phase-versioning-2-ducklake.md` §8・§6.3・§6.5）。
バージョン番号を書くのは「どこで入ったか」だけにする —
「最新リリースは」はリリースごとに古くなるので書かない。

**Excel の表の解釈（ADR-057）は Step 1 まで実装済み**（素直な表を自動で表にする。既存の版も読み直す）。
次は Step 2（読み方の指示を人が確定する）。実装仕様書は `docs/specs/jp/phase-excel-tables.md`。
ii-c を前提にしていたもののうち、ADR-073 の段階 2（「表の設定」タブでの語彙の確定）と、
標準データモデルとの対応付けは、まだ着手していない。

- Phase 1: Foundation ✅ 完了
- Phase 2: フロントエンド ✅ 完了（実装仕様書: `docs/specs/jp/phase2-frontend.md`）
- Phase 3: リソース処理 & ファイルストレージ ✅ 完了（実装仕様書: `docs/specs/jp/phase3-pipeline.md`）
- Phase 4: AWS デプロイ & CDK 基盤 ✅ 完了（`docs/specs/jp/phase4-deploy.md`、ADR-030 / ADR-031）
- Phase 5a: メタデータベクトル検索 ✅ 完了（`docs/specs/jp/phase5-vector-search.md`、ADR-034。
  埋め込みの単位はその後リソースへ移した — ADR-054）
- Phase Versioning-i: 正本バージョン保持 & パージ ✅ 完了
  （`docs/specs/jp/phase-versioning-1-file-retention.md`、ADR-043 層 1）
- Phase Versioning-ii-a: DuckLake 行レベル差分（主キーなし）✅ 完了
  （`docs/specs/jp/phase-versioning-2-ducklake.md`、ADR-043 層 2）
- Phase Versioning-ii-b: 主キー指定による変更行追跡 ✅ 完了
  （`docs/specs/jp/phase-versioning-2-ducklake.md` §6、ADR-043 層 2 / ADR-044 改訂）
- Phase Versioning-ii-c: 型の確定と、型の変化の取り込み後の確認 ✅ 完了
  （`docs/specs/jp/phase-versioning-2-ducklake.md` §8、ADR-043 層 2 / ADR-072 Step 3）
- Phase AI-Summary: リソースの AI 生成抄録 ✅ 完了
  （`docs/specs/jp/phase-ai-summary.md`、ADR-053）
- Phase Excel-Tables: Excel の表をテーブルとして解釈する（Step 1 ✅ 完了、Step 2 着手前）
  （`docs/specs/jp/phase-excel-tables.md`、ADR-057）

実装仕様書も ADR と同様に日本語を正本とし、`docs/specs/jp/` と `docs/specs/en/` の
両方に置く（英語版は機械翻訳・参考）。仕様書を追加・更新したら両方を更新する。

## パイプライン

パイプラインは Fetch → Version → Interpret → Lake → Index → Summarize の6ステップ
（Summarize は `AI_SUMMARY_MODEL` を設定したサイトのみ、ADR-053）。
Index ステップでリソースコンテンツの OpenSearch 投入を行う（ADR-021）。文書（PDF・Office・Markdown）のテキスト抽出は Interpret が行い、ページ・見出し・図の位置付きの成果物（`text.ndjson.zst`）を Index が読む。
メタデータの検索インデックス更新は、サービスが書き込みと同じ文で未反映フラグ（`doc_sync_due_at`）を立て、
ルートがその場で反映する。反映できなかった分は `sync-search-docs` ジョブと定期再投入が拾う（`docs/jobs.md`）。
Interpret のみフォーマット別処理を行う。JSON/GeoJSON はレコードの一覧として読めるものだけ表になる
（最上位の配列、1 キーの下の配列、FeatureCollection の properties。ADR-063 §決定 10）。

フォーマット別の処理（エンコーディング検出・Parquet 生成・プレビュー表示）、サイズ制限、関連ファイルは
`docs/pipeline.md` §10 にある。フォーマットを足す・変えるときはそこを更新する。

## よく使うコマンド（セットアップ後）

```bash
pnpm test:e2e                   # E2Eテスト実行（Playwright、要 Docker Compose）
pnpm --filter @kukan/db db:generate   # Drizzle マイグレーション生成
pnpm --filter @kukan/db db:migrate    # マイグレーション実行
pnpm db:create-user             # ユーザー作成（初期 sysadmin 作成等）
pnpm eval:search                # 検索品質評価（ゴールデンセット、要稼働環境。ADR-034）
pnpm eval:suggest               # AI提案品質評価（ゴールデンセット、要稼働環境+KUKAN_TOKEN。ADR-040）
```

### AWS デプロイ

環境は `infra/config/environments.ts` で定義（`environments.example.ts` をコピー）。
通常は CDK Pipelines（push 起点）でデプロイ。合成パスが standalone と pipeline で異なり
物理リソース名が変わるため、**その環境を作った側の合成方法で手動操作する**（ADR-030 / ADR-031、`docs/specs/jp/phase4-deploy.md`）。

```bash
cd infra
# standalone 管理の環境（pipeline を使わない環境）: -c env で環境を選ぶ
npx cdk deploy -c env=dev 'Dev/**'            # 指定環境を直接デプロイ（Stage 配下を glob 指定。
                                              # --all はトップレベルのみ対象で Stage 内スタックを拾えない）
npx cdk diff   -c env=dev 'Dev/KukanStack'    # 差分確認（diff は --all 不可）

# pipeline 管理の環境を手動操作する場合: pipeline 修飾パスで指定し、-c env は付けない
# standalone 合成（-c env）だと物理名が変わり、置換や偽差分が発生する（例: scaling policy が
# 同一メトリクスで再作成衝突し「Only one TargetTrackingScaling policy ...」400）。
npx cdk deploy 'KukanPipeline/Dev/KukanStack' # 手動デプロイ（-c env なし）
npx cdk diff   'KukanPipeline/Dev/KukanStack' # 差分確認（-c env なし）
npx cdk deploy KukanPipeline-Dev              # その環境のパイプラインのスタックの初回デプロイ
                                              # （環境ごとに 1 つ、その環境のブランチで。ADR-074）
```
