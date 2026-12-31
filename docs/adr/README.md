# Architecture Decision Records (ADR)

## Directory Structure

```
docs/adr/
├── jp/    # Japanese (authoritative / master)
└── en/    # English (machine-translated reference)
```

- **`jp/`** contains the authoritative versions of all ADRs, written and maintained in Japanese.
- **`en/`** contains machine-translated English versions provided for reference purposes only. In case of any discrepancy, the Japanese version in `jp/` takes precedence.

## Naming Convention

Files use a zero-padded sequential number prefix:

```
NNN-short-descriptive-name.md
```

## Format

Each ADR follows a consistent structure:

1. **Title** — `ADR-NNN: <title>`
2. **Status** — Accepted / Proposed / Superseded by ADR-NNN
3. **Context** — The problem or situation that motivated the decision
4. **Decision** — What was decided and why
5. **Consequences** — Trade-offs, risks, and follow-up actions

## Specs and spikes

- 実装仕様書（`docs/specs/`）を書くのは、決定がパッケージや PR をまたぐときだけ。1 つの PR で閉じる細部（閾値、列名の
  一覧など）は PR の本文とテストに書く
- 仕様書は ADR ごとに 1 本にし、段階が増えたら節を足す。同じ細部を ADR と仕様書の両方に書かない
- 技術を確かめるスパイクの数値と判定は ADR に書く。計測の生データはコミットしない。計測用のコードを
  `spike/adr-<番号>/` に残すかは、コミットの前に人に確かめる

## Index

When you add an ADR, add a line here too. Each entry links the authoritative Japanese version in `jp/`; the English version has the same file name in `en/`.

- ORM選定 → [`docs/adr/jp/001-drizzle-orm.md`](jp/001-drizzle-orm.md)
- キュー方式 → [`docs/adr/jp/002-sqs-over-bullmq.md`](jp/002-sqs-over-bullmq.md)（置換済み → ADR-058）
- 認証方式 → [`docs/adr/jp/003-better-auth.md`](jp/003-better-auth.md)
- キャッシュ方式 → [`docs/adr/jp/004-lru-cache-no-adapter.md`](jp/004-lru-cache-no-adapter.md)
- アダプター設計 → [`docs/adr/jp/005-four-adapters-only.md`](jp/005-four-adapters-only.md)
- 品質監視 → [`docs/adr/jp/006-quality-monitor-core.md`](jp/006-quality-monitor-core.md)
- Data Editor → [`docs/adr/jp/007-data-editor-addon.md`](jp/007-data-editor-addon.md)
- モノレポ → [`docs/adr/jp/008-turborepo-monorepo.md`](jp/008-turborepo-monorepo.md)
- 日本語全文検索 → [`docs/adr/jp/009-opensearch-ilike-fallback.md`](jp/009-opensearch-ilike-fallback.md)
- テーマ戦略 → [`docs/adr/jp/010-shadcn-ui-theming-strategy.md`](jp/010-shadcn-ui-theming-strategy.md)
- バリデーション統一 → [`docs/adr/jp/011-unified-validation-system.md`](jp/011-unified-validation-system.md)
- API ライブラリ化・単一オリジン → [`docs/adr/jp/012-api-as-library-single-origin.md`](jp/012-api-as-library-single-origin.md)
- 検索と DB フィルタリングの分離 → [`docs/adr/jp/013-search-vs-db-filtering.md`](jp/013-search-vs-db-filtering.md)
- プレビュー Parquet 形式 → [`docs/adr/jp/014-parquet-preview-format.md`](jp/014-parquet-preview-format.md)
- DuckDB-WASM データエクスプローラー → [`docs/adr/jp/016-duckdb-wasm-data-explorer.md`](jp/016-duckdb-wasm-data-explorer.md)（置換済み → ADR-048）
- 統一 preview-url エンドポイント → [`docs/adr/jp/015-unified-preview-url.md`](jp/015-unified-preview-url.md)（置換済み → ADR-017）
- サーバー経由ダウンロード・プレビュー URL → [`docs/adr/jp/017-server-proxied-download.md`](jp/017-server-proxied-download.md)
- Web=App Runner, Worker=Fargate → [`docs/adr/jp/018-app-runner-plus-fargate.md`](jp/018-app-runner-plus-fargate.md)（置換済み → ADR-020）
- Web=ECS Fargate+ALB, Worker=Fargate → [`docs/adr/jp/020-ecs-fargate-alb-migration.md`](jp/020-ecs-fargate-alb-migration.md)
- ロギング戦略 → [`docs/adr/jp/019-logging-strategy.md`](jp/019-logging-strategy.md)
- リソースコンテンツ全文検索 → [`docs/adr/jp/021-resource-content-indexing.md`](jp/021-resource-content-indexing.md)
- DB ポーリングによる SQS 代替（取り下げ） → [`docs/adr/jp/022-db-polling-queue.md`](jp/022-db-polling-queue.md)
- ブランドオーバーライドレイヤー → [`docs/adr/jp/023-brand-override-layer.md`](jp/023-brand-override-layer.md)
- GA4 アクセス統計 → [`docs/adr/jp/024-ga4-access-analytics.md`](jp/024-ga4-access-analytics.md)
- OpenSearch parent-child 統合 → [`docs/adr/jp/025-opensearch-parent-child-index.md`](jp/025-opensearch-parent-child-index.md)
- API Cache-Control 戦略 → [`docs/adr/jp/026-api-cache-control.md`](jp/026-api-cache-control.md)
- CloudFront 再導入 → [`docs/adr/jp/027-cloudfront-reintroduction.md`](jp/027-cloudfront-reintroduction.md)
- 組織パージの非同期化と durable claim → [`docs/adr/jp/028-org-purge-async-claim.md`](jp/028-org-purge-async-claim.md)
- CSV/TSV プレビュー Parquet の列型自動推定 → [`docs/adr/jp/029-csv-type-inference.md`](jp/029-csv-type-inference.md)（ADR-014/016 拡張）
- CDK Pipelines + CodeConnections による自動デプロイ → [`docs/adr/jp/030-cdk-pipelines-deploy.md`](jp/030-cdk-pipelines-deploy.md)
- マルチ環境（dev/prd）デプロイ設計（CDK Stage） → [`docs/adr/jp/031-multi-environment-deploy.md`](jp/031-multi-environment-deploy.md)
- MCP データクエリ基盤（スキーマ永続化 + サーバーサイド DuckDB） → [`docs/adr/jp/032-mcp-data-query.md`](jp/032-mcp-data-query.md)
- 外部 SQL データソース（スナップショット/ライブ proxy 両論 + connector 拡張、提案） → [`docs/adr/jp/033-external-sql-data-source.md`](jp/033-external-sql-data-source.md)
- メタデータのベクトル検索（セマンティック検索・AI 向け発見） → [`docs/adr/jp/034-metadata-vector-search.md`](jp/034-metadata-vector-search.md)
- セマンティックバージョニングとリリースノート → [`docs/adr/jp/035-semver-release-notes.md`](jp/035-semver-release-notes.md)
- DB バックエンドのランタイムシステム設定（初適用: ベクトルしきい値の目盛り調整） → [`docs/adr/jp/036-runtime-system-settings.md`](jp/036-runtime-system-settings.md)
- スケール連動バックアップ戦略（S3 バージョニング + AWS Backup + DB 保持期間） → [`docs/adr/jp/037-backup-strategy.md`](jp/037-backup-strategy.md)
- 初回ユーザーブートストラップとランタイム登録制御（初回登録者=sysadmin、`REGISTRATION_ENABLED` 廃止） → [`docs/adr/jp/038-first-user-bootstrap.md`](jp/038-first-user-bootstrap.md)
- データセット下書き状態（draft、作成と公開の分離） → [`docs/adr/jp/039-package-draft-state.md`](jp/039-package-draft-state.md)
- AI メタデータ提案（提案型・オンデマンド生成） → [`docs/adr/jp/040-ai-metadata-suggest.md`](jp/040-ai-metadata-suggest.md)
- マルチサイトデプロイ（共用インフラ + サイト単位の論理分離、ADR-031 拡張） → [`docs/adr/jp/041-multi-site-deploy.md`](jp/041-multi-site-deploy.md)
- マルチブランドビルド（`KUKAN_BRAND` によるブランド選択、ADR-023 拡張） → [`docs/adr/jp/042-multi-brand-build.md`](jp/042-multi-brand-build.md)
- リソースバージョニングと行レベル差分（DuckLake、層 1・ii-a・ii-b・ii-c 実装済み） → [`docs/adr/jp/043-resource-versioning-ducklake.md`](jp/043-resource-versioning-ducklake.md)
- リソース単位の実行 claim（同時実行の排他） → [`docs/adr/jp/044-resource-execution-claim.md`](jp/044-resource-execution-claim.md)
- ストレージオブジェクトの先行記録（クラッシュ由来のリーク） → [`docs/adr/jp/045-object-write-ahead.md`](jp/045-object-write-ahead.md)
- 正本の確定と、その解釈の分離（Version 先行 + DuckDB の Interpret ステージ） → [`docs/adr/jp/046-interpret-stage.md`](jp/046-interpret-stage.md)
- 取得内容が宣言と食い違うとき正本を差し替えない（サイト閉鎖時の一括転送、提案） → [`docs/adr/jp/047-fetched-content-mismatch.md`](jp/047-fetched-content-mismatch.md)
- テーブルプレビューの一枚化（閲覧=Range 配信 / 対話=クライアント計算、解析モードトグル廃止） → [`docs/adr/jp/048-modeless-table-preview.md`](jp/048-modeless-table-preview.md)（ADR-016 を置換）
- マルチサイトの ALB 統合（共有 ALB + オリジンカスタムヘッダールーティング） → [`docs/adr/jp/049-shared-alb-multi-site.md`](jp/049-shared-alb-multi-site.md)（ADR-041 拡張）
- リソースのセクション分け（`position` は 1 本のまま、`section` は表示ラベル、公開側は `/` で入れ子表示） → [`docs/adr/jp/050-resource-section.md`](jp/050-resource-section.md)
- 一太郎文書のテキスト抽出（自前の複合文書パーサ、Ver.8 以降の非圧縮のみ、シートごとに読む。原本を EZPZ File JTD で描く部分は ADR-077 で置換） → [`docs/adr/jp/051-ichitaro-text-extraction.md`](jp/051-ichitaro-text-extraction.md)
- シェープファイルの地図プレビュー（ZIP 内の SHP を GeoJSON として解釈、提案・着手保留） → [`docs/adr/jp/052-shapefile-map-preview.md`](jp/052-shapefile-map-preview.md)
- リソースの AI 生成抄録（推論はサマリー文に限り、値は生成しない） → [`docs/adr/jp/053-ai-resource-summary.md`](jp/053-ai-resource-summary.md)
- 埋め込みの単位はリソース（「どの表を開けばよいか」に答える、ADR-034 の単位部分を置換） → [`docs/adr/jp/054-resource-embedding-unit.md`](jp/054-resource-embedding-unit.md)
- BI ツールからの表データ接続（OData 読み取り専用、バルクはファイルへ誘導、Step 1 実装済み） → [`docs/adr/jp/055-bi-table-access-odata.md`](jp/055-bi-table-access-odata.md)
- Excel の表をテーブルとして解釈（どこを読むかは「読み方の指示」、素直な表だけ規則で自動、ほかは規則と AI の案を人が確定、表の形は変えない、読み取りは自前のものを広げ XLS も対象、提案） → [`docs/adr/jp/057-xlsx-table-interpretation.md`](jp/057-xlsx-table-interpretation.md)
- ジョブキューの PostgreSQL 化（worker へは直接通知、SQS 廃止、ADR-002 を置換） → [`docs/adr/jp/058-db-queue-direct-wake.md`](jp/058-db-queue-direct-wake.md)
- worker の重い処理を使い回す 1 つの子プロセスで行う（テキスト抽出・CSV の解釈、ADR-032 の子プロセスを worker へ） → [`docs/adr/jp/059-worker-heavy-child-process.md`](jp/059-worker-heavy-child-process.md)
- CKAN 互換 API を CKAN 2.12 の読み取りに合わせる（POST・`/api/action`・`fq`/`sort`・extras の形、読めない指定は断る、書き込みは範囲外） → [`docs/adr/jp/060-ckan-compat-read-parity.md`](jp/060-ckan-compat-read-parity.md)
- 検索を PostgreSQL に寄せる（アプリ側の形態素解析 + 語 ID の配列を 3 層の表で持つ + SQL の BM25、本文は見出し境界の節を単位に、文書の該当箇所は節の行をそのまま返す、節の埋め込みは最初の移行では作らない、Aurora で測ってから並行稼働、合格したら OpenSearch 退役、提案。段階 1 は pg_textsearch を待って保留） → [`docs/adr/jp/061-search-on-postgresql.md`](jp/061-search-on-postgresql.md)
- extras のキーと値で絞り込む（`extras_<key>` / `res_extras_<key>`、完全一致、`fq` も同名、ADR-060 拡張） → [`docs/adr/jp/062-extras-search-filter.md`](jp/062-extras-search-filter.md)
- 表形式のファイルは中身でなく「表のプロファイル」で索引（列名・カテゴリの値・範囲・自由記述の列は行の文脈付き、今の OpenSearch に先に入れる、ADR-032 拡張、提案） → [`docs/adr/jp/063-table-profile-indexing.md`](jp/063-table-profile-indexing.md)
- サイト全体のカスタムメタデータ（値だけのフラットな key-value をランタイム設定に、数値・文字列・日付、意味は読む側が決める、本体とブランドで共用） → [`docs/adr/jp/064-site-metadata.md`](jp/064-site-metadata.md)
- Office 文書の原本を ibisOffice でブラウザに描く（WebGPU、無ければ WebGL2。サーバーで文書を開かず、ブラウザでも sandbox の iframe に文書を `postMessage` で渡す。既定で ibisOffice、`OFFICE_PREVIEW_VIEWER=office-online` のサイトは Office Online Viewer。worker の LibreOffice で PDF にする案は当初の仮の決定から外した。ZetaOffice・軽量ライブラリ・自前グリッド・HTML 書き出しは不採用、実装済み） → [`docs/adr/jp/065-office-original-preview.md`](jp/065-office-original-preview.md)
- GeoJSON の図形を表の列に持つ（DuckDB 本体の `GEOMETRY`・GeoParquet、変換は本体の `ST_GeomFromGeoJSON` / `ST_AsGeoJSON` で spatial は同梱しない、データ API・MCP は GeoJSON・OData は WKT で返す、ADR-063 §決定 10 を改める、実装済み） → [`docs/adr/jp/066-geometry-columns.md`](jp/066-geometry-columns.md)
- 層 2 のカタログをリソース単位の SQLite ファイルにし、パージを再構築で行う（バイト列消去を再び主張、ADR-043 §5 を改訂、実装済み） → [`docs/adr/jp/067-per-resource-lake-catalog.md`](jp/067-per-resource-lake-catalog.md)
- web を Lambda Web Functions で動かす（`webCompute`、connector を DualStack にして IPv6 で出し NAT を置かない、Bedrock だけインターフェースエンドポイント。既定は fargate で将来 web-function に、切り替えはどちらの方向も 2 回のデプロイ、承認） → [`docs/adr/jp/068-lambda-web-functions.md`](jp/068-lambda-web-functions.md)
- 共有 OpenSearch のサイト間分離を FGAC で強制する（マスターは IAM ロール、ロールの割り当ては共有スタックがサイト一覧から作る、ADR-041 拡張、提案） → [`docs/adr/jp/069-opensearch-fgac-site-isolation.md`](jp/069-opensearch-fgac-site-isolation.md)
- 製品名は名乗りバージョンは未認証に出さない（`<meta name="generator" content="KUKAN">` はサイト単位で無効化可、worker の User-Agent からも版を外す、MCP の版は機能面の版、版は管理画面だけ） → [`docs/adr/jp/070-product-name-without-version.md`](jp/070-product-name-without-version.md)
- CSP を nonce なしで入れ、HSTS を TLS 終端で出す（`script-src 'unsafe-inline'`：App Router のインラインスクリプトはハッシュできず nonce は CDN の HTML キャッシュと両立しない。守るのは読み込み先と送信先。`CSP_MODE` は report-only で入れ既定は enforce に切り替え済み、`frame-src` は report-only 中も強制、違反報告先は置かない。HSTS は CloudFront のレスポンスヘッダーポリシーと Caddy の TLS ブロックだけ、`includeSubDomains` はサイト単位、preload なし） → [`docs/adr/jp/071-csp-without-nonce-hsts-at-tls-edge.md`](jp/071-csp-without-nonce-hsts-at-tls-edge.md)
- 管理画面のデータセット編集を公開ページの鏡にする（URL を対にし、左にリソースの一覧・右にタブ、データセットを開いている間はサイドバーを一覧に入れ替える。編集側はデータセットを ID で指す。保存は「版が増えない保存」「列の適用」「並び順の保存」に分け、列の人の決定は 1 つの「表の設定」タブで下書き→1 回の適用（主キー・確定型を含めば 1 版、役割の上書きだけなら版なし）、公開側には `editor` 以上に「管理」ボタン、提案） → [`docs/adr/jp/072-dashboard-mirrors-public-page.md`](jp/072-dashboard-mirrors-public-page.md)
- 列に語彙を割り当てる（概念・体系・表現の 3 層。概念は国を問わず、体系は国・地域の束、表現は 6 桁・5 桁・名称などの書き方。最初は行政区域と日本の束、2 つ目に位置、3 つ目に年（年度）、核に国固有のものを置かない。推定は解釈が規則で、確定は `column_settings.concepts` で版を増やさない。登録簿は最初プリセットだけ（コード表・対応表は束の中のファイル、サイトで更新できる段階 4 から有効期間付きのリソース）、提案） → [`docs/adr/jp/073-column-vocabulary.md`](jp/073-column-vocabulary.md)
- パイプラインのスタックを環境ごとに分ける（`KukanPipeline-<Env>`、self-mutation は自分のスタックだけ。Stage は App 直下の `KukanPipeline` の下に置きアプリのスタックのパスを変えない。パイプラインのアカウントと接続を環境ごとに選べる、ADR-030 / ADR-031 の一部を置換） → [`docs/adr/jp/074-pipeline-stack-per-environment.md`](jp/074-pipeline-stack-per-environment.md)
- OIDC による SSO ログイン（`@better-auth/sso`、IdP はサイトごとに 1 つで管理画面から設定し `sso_provider` の行は KUKAN が書く（保存時にパスワード再入力、client secret は DB に平文）、閉域網は discovery なし。DB アダプタのトランザクションを有効に。同定は provider + `sub`、メールでの名寄せは列挙したドメインで IdP とローカルの両方が確かめたメールに限り（ローカルは sysadmin が決めたメールを確認済みとする）、ほかは sysadmin の予約で紐づける。初回ログインで作成し、SSO 経由では sysadmin に昇格しない。IdP の属性を対応表で組織・グループのロールにし、ログインのたびに同期、手動の所属には触れない。パスワードログインを sysadmin だけに限る設定、ADR-003 を補う、一部実装済み） → [`docs/adr/jp/076-sso-oidc-sign-in.md`](jp/076-sso-oidc-sign-in.md)
- 一太郎の原本も ibisOffice で描く（Office Online Viewer を選んだサイトでも、EZPZ File JTD を外す、ADR-051 決定 7 の原本の部分を置換） → [`docs/adr/jp/077-ichitaro-original-on-ibis-office.md`](jp/077-ichitaro-original-on-ibis-office.md)
- 自己登録を最初の sysadmin だけにする（`registration-enabled` を廃止、以後は sysadmin か SSO で作る、ADR-038 決定 2 を置換） → [`docs/adr/jp/079-close-self-registration.md`](jp/079-close-self-registration.md)
- データセットの一括ダウンロード（ZIP に Data Package v2 の `datapackage.json` を同梱、規格に無い項目は `kukan:`、外部 URL は `path` に URL、CSV の列の型と主キーは Table Schema、テキストの形式だけを圧縮する、合計 500 MB まで、ADR-017 を補う、API と画面は実装済み） → [`docs/adr/jp/080-dataset-zip-data-package.md`](jp/080-dataset-zip-data-package.md)
- ファイルに埋め込まれたメタデータの確認（位置・作成者・シリアル番号などを ExifTool で読み、DOC・XLS・PPT は自前で Windows-31J として読む。版ごとに専用テーブル、見られるのは編集できる人だけ、公開前に知らせるが止めない、ファイルは書き換えない、読み取りと保存は実装済み） → [`docs/adr/jp/081-embedded-file-metadata.md`](jp/081-embedded-file-metadata.md)
- 削除したデータセットとリソースをゴミ箱に置き、30 日で自動的に完全削除する（入れる・戻すは editor、完全削除は admin、日数は `TRASH_RETENTION_DAYS`） → [`docs/adr/jp/082-trash-and-automatic-purge.md`](jp/082-trash-and-automatic-purge.md)
- メールの送信をアダプターにし、公開の通知をジョブから送る（`MAIL_TRANSPORT` で `ses` / `smtp` / `none`、既定は送らない。差出人はサイトに 1 つ。公開と同じトランザクションで宛先ごとに 1 ジョブを積み worker が送る。通知先は組織ごとに別テーブルで、匿名の API に出さない。一斉送信は後から `sendBatch` で足す、ADR-005 を補う、提案、送信層と SES の構成だけ実装済み、公開の通知は ADR-089 で置き換えた） → [`docs/adr/jp/083-mail-delivery.md`](jp/083-mail-delivery.md)
- ログインの成功・失敗とログアウトを利用者ごとに記録する（監査ログとは別の `sign_in_log`、該当者のいないアドレスは残さない、既定 365 日で消す `SIGN_IN_LOG_RETENTION_DAYS`、見られるのは sysadmin だけ、実装済み） → [`docs/adr/jp/084-sign-in-log.md`](jp/084-sign-in-log.md)
- データセット・リソース・組織・カテゴリー・お知らせの操作を、だれが行ったか監査ログに残す（編集は変わった項目の名前だけで値は残さない、所属の組織と公開・非公開、お知らせの公開日時だけは前後の値、`audit_log` に入れて既定 3 年で消す `AUDIT_LOG_RETENTION_DAYS`、worker の処理は完全削除だけ、見る画面は sysadmin だけ） → [`docs/adr/jp/085-audit-log-of-catalog-changes.md`](jp/085-audit-log-of-catalog-changes.md)
- 外部リンクの HTML は、サイトが許すときだけ元のページを枠に表示する（可否は worker が応答ヘッダーから判定、中継ページを挟んでサイト全体の `frame-src` は変えない、出せるときは最初に開き、枠が画面に入るまで相手につながない、実装済み） → [`docs/adr/jp/086-external-html-in-a-frame.md`](jp/086-external-html-in-a-frame.md)
- リソースに質問でき、SQL の結果か原文の引用だけから答える（1 つのリソースの中だけ、横断チャットは作らない。用意された質問は AI が下書きし、プログラムの検査と別の AI の判定を経て、職員が確認して公開、自由な質問は後から開く。根拠・版・確認の状態を DB に置き、版が変われば確かめ直す。モデルは設置者が決めた一覧から使う場所ごとに選ぶ、ADR-032 の上に作り ADR-053 決定 2 を広げる、未実装） → [`docs/adr/jp/087-ask-a-resource.md`](jp/087-ask-a-resource.md)
- 登録されたファイルをウイルス検査し、終わるまで原本の配信を保留する（AWS は GuardDuty・Compose は ClamAV に固定し運用者はオン・オフだけ選ぶ、既定はオフ。登録はすぐ受け付け、アップロードした原本の配信だけを検査まで保留し、1 時間で打ち切る。結果はリソースと内容のハッシュの組で持ち、検査できなかったものは止めずに知らせる、承認済み・段階 3（管理画面の一覧と一括検査）まで実装） → [`docs/adr/jp/088-malware-scan-of-registered-files.md`](jp/088-malware-scan-of-registered-files.md)
- データセットの公開と取り下げを webhook で外へ知らせる（`dataset.published` / `dataset.unpublished`、Standard Webhooks の形式と署名。宛先・条件・文面は外の受け手が決める。操作と同じトランザクションでジョブを積み worker が送る、送信先は複数持て、イベントと鍵を送信先ごとに sysadmin が設定、絞り込みはイベントの種類から始める、ADR-083 の公開の通知を置換、実装済み） → [`docs/adr/jp/089-dataset-event-webhook.md`](jp/089-dataset-event-webhook.md)
