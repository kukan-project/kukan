# Phase 4: AWS デプロイ & CDK 基盤

> **完了フェーズの記録である。** 以降の ADR が実装を変えている箇所があるため、現在の姿は
> `CLAUDE.md` のフェーズ一覧と `docs/pipeline.md` を参照。以下のファイルパス・ステップ名は
> 当時のものである。

## 概要

デモ環境を外部に公開するための AWS デプロイ基盤。
OSS 公開時にユーザーが `cdk deploy` で自環境を構築できることを目指す。

## アーキテクチャ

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

S3 ← presigned URL (ブラウザ直接) / Worker 読み書き
job 表（サイト DB）← API enqueue → Worker（/wake で起床、ADR-058）
```

### コンポーネント

| コンポーネント | サービス                              | 理由                                                            |
| -------------- | ------------------------------------- | --------------------------------------------------------------- |
| Web            | ECS Fargate + ALB + CloudFront        | L2 コンストラクト、CF Function で IP 制限、カスタムドメイン対応 |
| Worker         | ECS Fargate Service                   | job 表を処理、`/wake` で起床、タイムアウトなし                  |
| DB             | RDS PostgreSQL / Aurora Serverless v2 | CDK パラメータで切替                                            |
| 検索           | OpenSearch (VPC)                      | kuromoji プラグイン、PostgreSQL フォールバック可                |
| ストレージ     | S3                                    | presigned URL でブラウザ直接アップロード                        |
| キュー         | PostgreSQL の `job` 表                | 追加のサービスなし（ADR-058。当初は SQS + DLQ）                 |
| WAF            | CloudFront WAF (オプション)           | マネージドルール（ADR-027）                                     |

## VPC 設計

```
VPC (10.0.0.0/16)
├── Public Subnet A (AZ-a)  ← ECS Fargate (web, worker)
├── Public Subnet B (AZ-c)  ← ECS Fargate (web, worker)
├── Isolated Subnet A (AZ-a) ← ALB (internal) / RDS / OpenSearch
└── Isolated Subnet B (AZ-c) ← ALB (internal) / RDS (multi-AZ)
```

- ECS タスクは Public サブネットで `assignPublicIp: true`（NAT 不要）
- ALB / DB / OpenSearch は Isolated サブネット（インターネットアクセスなし）
- CloudFront VPC Origin が ALB に直接接続（パブリック IP 不要）
- S3 Gateway VPC Endpoint（無料）で S3 トラフィックを最適化

## Worker ヘルスチェック

ECS Fargate の HTTP ヘルスチェックで、Worker のイベントループが応答できるかを見る（ADR-058 §5）。

- **エンドポイント**: `GET http://localhost:8080/health`
- **正常判定**: 応答できれば正常（`ok`）。DB には問い合わせず（毎回 DB を起こさないため）、
  処理中のジョブの長さも見ない（長いジョブを途中で止めないため）。止まったジョブはリースの
  上限で手放され、別の Worker が引き取る
- **ECS 動作**: 応答なし × 3 回 → unhealthy → タスク自動再起動
- 同じポートに `POST /wake` があり、web と他の Worker がジョブを積んだことを知らせる
  （Cloud Map の名前で引く。`WORKER_WAKE_URL`）

## DB エンジン選択

CDK の `dbEngine` パラメータ（`rds` | `aurora`）で切替。

|                  | RDS PostgreSQL t4g.micro | Aurora Serverless v2 (0 ACU) |
| ---------------- | ------------------------ | ---------------------------- |
| 月額 (常時)      | ~$15                     | ~$73 (0.5 ACU min)           |
| 月額 (4h/日)     | ~$15                     | ~$13                         |
| 月額 (未使用)    | ~$15                     | ~$1.20 (storage のみ)        |
| コールドスタート | なし                     | ~15 秒                       |

### PostgreSQL の版（`postgresVersion`）

`postgresVersion`（`'16'` | `'18'`）で、RDS・Aurora 共通に PostgreSQL のメジャー版を指定する。推奨は 18 で、新しい環境は 18 を書く。省略はできない（synth が止まる）。既定値があると、既定値を上げたリリースで、省略していた環境がデプロイのたびに気づかないままその場でアップグレードされるため。この設定ができる前に作った環境は 16 で動いているので `'16'` を書く。16 のままの環境では synth で警告を出す。版は下げられない（PostgreSQL に版を戻す手段はない）。

CDK は、選べる版それぞれのパラメータグループを作る（RDS は `<接頭辞>-postgres<版>`、Aurora はクラスターの `<接頭辞>-aurora-postgresql<版>`。接頭辞は `kukan-dev` など）。使っていない版のグループも残すのは、Blue/Green で Green に新しい版のグループを指定するためと、切り替えの後も古い DB が古い版のグループを使い続けるため（テンプレートから消すと、CloudFormation の削除が失敗する）。

`postgresLogicalReplication: true` にすると、どのグループも `rds.logical_replication=1` になり、DB が Blue/Green の元（Blue）になれる。既定は off。論理レプリケーションが有効な Aurora のライターは 0 ACU で自動停止しないので、Blue/Green で上げる間だけ有効にする。この値は静的で、DB の再起動の後に効く。

`postgresMinorVersion`（任意、`'18.7'` など）を書くと、DB のエンジンにだけ完全な版を渡す（パラメータグループはメジャー版のまま）。メジャー版は `postgresVersion` と一致しなければ synth で止まる。`postgresVersion` と同じく env 専用で、`-c` では受け付けない。メジャー版だけだと RDS・Aurora は既定のマイナー版への変更と受け取るので、Blue/Green で既定より新しいマイナー版に切り替えた環境は、`postgresVersion` を上げるデプロイで `Cannot upgrade postgres from 18.7 to 18.3` のように失敗し、ロールバックも 16 のパラメータグループに戻せず `UPDATE_ROLLBACK_FAILED` で止まる。その環境で実物と合わせるために書く。新しい環境では書かない（AWS が提供をやめたマイナー版は作成に失敗する）。自動マイナーバージョンアップは切らない。値を変えない限り CloudFormation は版を送らないので、実物が先へ上がっても害はない。外すとテンプレートの版がメジャー版に戻るので、外すのは `--default-only` の既定のマイナー版が実物以上になってから。

**この設定が入った版を既存の環境に初めてデプロイするとき**、DB は既定のパラメータグループから自前のグループに付け替わる（中身は既定と同じ）。RDS はこの付け替えでデプロイ中に再起動することがある。

上げ方は 2 つある。止まる時間を許せるなら、その場で上げるのを勧める。Blue/Green は止めたくない本番のためのもので、準備と注意点が多い（論理レプリケーションのワーカー数、主キーのない表、作成の失敗、既定より新しいマイナー版など）。

- **その場で上げる**: `postgresVersion: '18'` にしてデプロイする。CloudFormation が同じストレージの上で版を上げ（データはそのまま引き継がれる）、その間 DB は止まる。止まる時間の大半は上げる前のバックアップで、RDS db.t4g.small（gp2 20GB、7 サイト）では約 3 分 15 秒だった（バックアップ約 2 分 30 秒、エンジンの更新約 23 秒）。DB が大きいほど長くなる。
  - 先にスナップショットを取る。RDS は前後に自動で取るが、Aurora は取らない。
  - 版の変更は、ほかの変更と同じデプロイに入れない。版が上がった後で別のリソースが失敗すると、CloudFormation は 16 へ戻そうとして失敗し、スタックが `UPDATE_ROLLBACK_FAILED` で止まる。事前の検査で止まったときは、DB は 16 のまま残る。
  - 拡張機能（`vector`・`pg_trgm`）は、上げた後のデプロイで新しい版に更新される。シングルサイトと Compose は worker の起動時の `updateExtensions`（持ち主のときだけ流し、そうでなければ警告だけ）、マルチサイトは `site-db-handler`（マスターで流す。カスタムリソースのプロパティ `DeployNonce` が synth ごとに変わるので、デプロイのたびに Update が届き、自動マイナーバージョンアップの後も追いつく）。
- **Blue/Green で上げる**（止まるのは切り替えの 1 分前後）:
  1. `postgresLogicalReplication: true` にしてデプロイし、DB を再起動する（Aurora はライターのインスタンス）。`SHOW wal_level` が `logical` であることを確かめる。マルチサイトでは、再起動の前に 16 と 18 のパラメータグループへ `max_logical_replication_workers`（データベースの数 + 2。`postgres` と `rdsadmin` の分）と、それが収まる `max_worker_processes`（目安はそれ + `autovacuum_max_workers` + `max_parallel_workers`）を手で入れる。Blue/Green はデータベースごとにワーカーを使い、既定の 4 ではサイト 3 つ以上で作成が `INVALID_CONFIGURATION` になる。CDK はこの 2 つを管理しない。
  2. 主キーのない表がないことを確かめる（論理レプリケーション中、その表の UPDATE・DELETE は失敗する）:
     `SELECT c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND NOT EXISTS (SELECT FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary);`
     `ducklake` スキーマの表は ADR-067 の前の共有カタログの残りで、`drop-shared-lake-catalog.js --commit` で先に消す（新しい DB へ持ち越さないため）。
  3. Blue/Green を作る。版は `aws rds describe-db-engine-versions` で選んだ 18 の minor、パラメータグループは CDK が作った 18 のもの:
     `aws rds create-blue-green-deployment --blue-green-deployment-name <名前> --source <DB の ARN> --target-engine-version <18.x> --target-db-cluster-parameter-group-name <接頭辞>-aurora-postgresql18`（RDS は `--target-db-parameter-group-name <接頭辞>-postgres18`）
     コンソールは上げられる先の最新を「推奨」と出し、既定のマイナー版（`aws rds describe-db-engine-versions --engine postgres --engine-version 18 --default-only`、Aurora は `--engine aurora-postgresql`）より新しいことがある。既定と違う版を選んだら、手順 7 で `postgresMinorVersion` が要る。
     作成に失敗したら、Green の削除保護を外してから（元の DB から引き継ぐ）`aws rds delete-blue-green-deployment --delete-target` で消し、元の DB が `available` に戻ってから直して作り直す。
  4. 作成から切り替えまで、デプロイを流さない（マイグレーションの DDL は Green に複製されない）。
  5. Green の準備ができたら `aws rds switchover-blue-green-deployment` で切り替える。識別子・エンドポイント・ARN は元のまま。
  6. 拡張機能は手順 7 のデプロイで更新される（上と同じ）。
  7. `postgresVersion: '18'` にしてデプロイし、テンプレートを実物に合わせる。Green のマイナー版が既定と違えば `postgresMinorVersion: '<Green の版>'` も書く。書かずに `UPDATE_ROLLBACK_FAILED` で止まったら、`aws cloudformation continue-update-rollback --resources-to-skip <DB の論理 ID>` でロールバックを終え（DB には触れない）、`postgresMinorVersion` を書いてデプロイし直す。
  8. `aws rds delete-blue-green-deployment` で Blue/Green を消し、古い DB（名前に `-old1` が付く）を、削除保護を外してから消す。
  9. `postgresLogicalReplication` を外してデプロイし、都合のよい時間に DB を再起動する（Aurora が 0 ACU で自動停止できるように戻す）。手順 1 でワーカー数を上げたときは、再起動の前に 18 のグループで既定に戻す（`reset-db-parameter-group`）。

## コスト試算

### Small（デモ / PoC）: ~$120/月

※ ap-northeast-1（東京）リージョン基準。税別。ECS Fargate は x86 の単価。既定の arm64 では
約 2 割安い（以下の表も同じ）。

| サービス            | スペック             | 月額 USD |
| ------------------- | -------------------- | -------- |
| ECS Fargate Web     | 0.25 vCPU / 0.5 GB   | ~$9      |
| ECS Fargate Worker  | 0.25 vCPU / 1 GB     | ~$13     |
| ALB                 | 常時稼働（internal） | ~$18     |
| RDS PostgreSQL      | db.t4g.micro + 20 GB | ~$22     |
| OpenSearch          | t3.small.search × 1  | ~$43     |
| CloudFront          | VPC origin + 転送    | ~$2      |
| パブリック IPv4     | ECS タスク × 2       | ~$8      |
| S3                  | 最小                 | ~$2      |
| Secrets Manager     | 1 secret             | ~$1      |
| ECR + CloudWatch 等 | 最小                 | ~$2      |

OpenSearch なし（SEARCH_TYPE=postgres）: ~$77/月
WAF 追加（enableWaf=true）: +~$12/月
IP 制限は CloudFront Function で対応（追加コストなし）
CloudFront アクセスログ: S3 の保存と書き込みのみ（月 100 万リクエストで数セント）
消費税（日本リージョン 10%）: 別途加算

### Medium（単一自治体）: ~$266/月

| サービス                   | スペック                    | 月額 USD |
| -------------------------- | --------------------------- | -------- |
| ECS Fargate Web            | 0.5 vCPU / 1 GB × 1         | ~$23     |
| ECS Fargate Worker         | 0.5 vCPU / 1 GB × 1         | ~$23     |
| ALB                        | 常時稼働（internal）        | ~$18     |
| Aurora Serverless v2       | 0.5–2 ACU, Single-AZ        | ~$57     |
| OpenSearch                 | m6g.large.search × 1 (50GB) | ~$127    |
| CloudFront                 | VPC origin + 転送           | ~$3      |
| パブリック IPv4            | ECS タスク × 2              | ~$8      |
| S3 + Secrets + ECR + CW 等 | —                           | ~$7      |

### Large（都道府県 / 国レベル）: ~$1,191/月

| サービス                   | スペック                          | 月額 USD |
| -------------------------- | --------------------------------- | -------- |
| ECS Fargate Web            | 1 vCPU / 2 GB × 2                 | ~$90     |
| ECS Fargate Worker         | 1 vCPU / 2 GB × 2                 | ~$90     |
| ALB                        | 常時稼働（internal）              | ~$18     |
| Aurora Serverless v2       | 2–8 ACU, Multi-AZ (Writer+Reader) | ~$444    |
| OpenSearch                 | m6g.xlarge.search × 2 (200GB)     | ~$510    |
| CloudFront                 | VPC origin + 転送                 | ~$5      |
| パブリック IPv4            | ECS タスク × 4                    | ~$15     |
| WAF（オプション）          | マネージドルール + レートルール   | ~$12     |
| S3 + Secrets + ECR + CW 等 | —                                 | ~$10     |

### コスト配分タグ

環境とサイトごとに請求を分けられるよう、リソースにタグを付ける。

| タグ              | 付く範囲                                         | 値                                        |
| ----------------- | ------------------------------------------------ | ----------------------------------------- |
| `kukan:env`       | 環境の全スタック（共有・サイト・global・単体）   | 環境名（例: `dev`）                       |
| `kukan:site`      | 環境の全スタック。サイトのスタックは自分の名前で | サイト名（例: `citya`）、共有は `_shared` |
| `kukan:component` | 部品ごと（既存）                                 | `database`・`search` など                 |

- 共有スタックの箱（Aurora・OpenSearch・ALB・VPC）と global スタック（証明書・WAF）は全サイトで使うので、`kukan:site=_shared` になる。サイトごとの按分の基準（容量・件数・検索の回数など）は、請求を読む側が決める
- シングルサイトの環境は「環境＝サイト」なので、全体が `_shared` になる。`kukan:env` で分ける
- `kukan:site` で分けると、サイトごと・`_shared`・タグなしの 3 つになる。タグなしに入るのは、タグを付けられない費用（データ転送など）と、環境の外のもの（CDK Pipelines のスタック）、CDK が作るカスタムリソースの部品（タグの欄が無い）
- Fargate はタスクごとに課金されるので、ECS のサービスからタスクへタグを伝える（`propagateTags: SERVICE`）
- `_` で始まる値は、サイト名（英小文字で始まる）と重ならない
- **費用がタグで分かれるのは、リソースにタグが付いた時点からで、それより前にはさかのぼらない。** 有効にするのが遅れた分は、バックフィルで取り戻せる（最大 12 か月前まで）
- 有効にするのは、請求を管理するアカウント（Organizations の管理アカウント、単独のアカウントならそのアカウント）での手作業になる。メンバーのアカウントで開くと「アクセスが拒否されました」と出る
  1. 最初のデプロイの後、Billing and Cost Management → **Cost allocation tags** を開く（タグが一覧に出るまで最大 24 時間かかる）
  2. 「ユーザー定義のコスト配分タグ」で `kukan:env`・`kukan:site`（必要なら `kukan:component`）を選び、**Activate** を押す（有効になるまでさらに最大 24 時間）
  3. タグを付けたデプロイより後に有効にした場合は、同じ画面の **Backfill tags**（タグのバックフィル）で、そのデプロイの月から当てはめる。依頼は 24 時間に 1 回まで
  4. Cost Explorer で「グループ化の条件」にタグを選ぶと、環境・サイトごとに分かれる
- Bedrock は、サイトごとのアプリケーション推論プロファイルを通して呼ぶ。サイトのスタック（シングルサイトでは KukanStack）が、使うモデル（埋め込みと `completionModels`）ごとに 1 つ作り（名前は `kukan-<env>-<site>-ai-<モデル ID のハッシュ 8 桁>`、シングルサイトでは `kukan-<env>-ai-…`、説明欄がモデル ID、`kukan:component=ai`）、スタックのタグが付くので、Bedrock の費用もサイトごとに分かれる
  - アプリはモデル ID で動いたまま、Bedrock を呼ぶときだけ `BEDROCK_INFERENCE_PROFILES`（モデル ID からプロファイルの ARN への JSON、CDK が設定）でプロファイルに置き換える。`ai_usage` 表の記録や管理画面のモデルの選択肢はモデル ID のまま
  - `bedrock.region` をデプロイ先と別のリージョンにした環境では、プロファイルは作らない（プロファイルは作ったリージョンでしか呼べない）。モデル ID で直接呼び、Bedrock の費用はタグなしに入る

## CDK スタック構成

環境ごとに 1 つの CDK Stage（`KukanStage`）があり、その中のスタックは `sites` の有無で変わる
（`infra/lib/stacks/kukan-stage.ts`）。CloudFront 用のグローバルリソース（ACM 証明書・WAF WebACL）は
us-east-1 にデプロイ。

| スタック               | リージョン                             | 用途                                                                                                         |
| ---------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| KukanStack             | 環境の `region`（既定 ap-northeast-1） | シングルサイト（`sites` なし）: VPC, ECS, RDS, CloudFront 等を 1 つにまとめる                                |
| KukanSharedStack       | 環境の `region`（既定 ap-northeast-1） | マルチサイト（ADR-041）: 全サイト共有の箱（VPC・SG・DB クラスター・OpenSearch・ECS クラスター・ALB 等）      |
| KukanSiteStack\<Name\> | 環境の `region`（既定 ap-northeast-1） | マルチサイト: サイトごとの DB・バケット・web / worker・ALB のリスナールール・CloudFront 等（サイトの数だけ） |
| KukanGlobalStack       | us-east-1                              | ACM 証明書 + WAF WebACL（CloudFront 用）                                                                     |
| KukanPipeline-\<Env\>  | ap-northeast-1（固定）                 | CDK Pipelines（pipeline モード、環境ごとに 1 つ。Stage の外のトップレベル。ADR-030 / ADR-074）               |

- KukanGlobalStack は証明書か WAF を CDK が作る必要があるとき（ドメイン名指定時または WAF 有効時で、
  ARN を渡していないとき）だけ作られる
- 共有スタックの値（VPC・サブネット・SG など）は、SSM パラメータ `/kukan/<env>/shared/…` を通して
  サイトスタックが読む（`infra/lib/naming.ts` の `sharedParamName`）
- サイトスタックは、共有スタックの後に最初のサイト（カナリア）が単独で、残りが `deployConcurrency`
  件ずつ（既定 2）の wave でデプロイされる（ADR-041）。wave の中が並列になるのは CDK Pipelines の場合で、
  standalone の `cdk deploy` は既定で 1 スタックずつ。同じ並列にするには `--concurrency <deployConcurrency>` を付ける

```
infra/
├── bin/app.ts                        # エントリポイント（standalone / pipeline 分岐）
├── config/
│   ├── environments.example.ts       # 環境定義テンプレート（commit）
│   └── environments.ts               # 環境定義（フォークがコミット。example をコピーして編集）
├── lib/
│   ├── config.ts                     # 設定の入口（config/ の型と関数を再エクスポート）
│   ├── config/
│   │   ├── types.ts                  # EnvironmentConfig / SiteConfig / KukanConfig
│   │   ├── load.ts                   # loadConfig、環境単位の既定値と検査
│   │   ├── scale.ts                  # スケール既定値、overrides、DB のサイズ
│   │   ├── sites.ts                  # マルチサイトの検証（ADR-041 / ADR-049）
│   │   └── edge.ts                   # CloudFront のエッジ（証明書・WAF の要否）
│   ├── naming.ts                     # リソース名・SSM パラメータ名（ADR-031）
│   ├── cpu-architecture.ts           # cpuArchitecture → イメージ・タスク・CodeBuild
│   ├── stacks/
│   │   ├── kukan-stage.ts            # KukanStage（スタックを内包、env 境界）
│   │   ├── pipeline-stack.ts         # CDK Pipelines（CodeConnections、env ごと）
│   │   ├── kukan-stack.ts            # メインスタック（シングルサイト）
│   │   ├── shared-stack.ts           # 共有スタック（マルチサイト、ADR-041）
│   │   ├── site-stack.ts             # サイトスタック（マルチサイト、ADR-041）
│   │   ├── composition.ts            # 共有部分とサイト部分の組み立て
│   │   └── global-stack.ts           # グローバルスタック（us-east-1）
│   └── constructs/
│       ├── network.ts                # VPC, SG, S3 Endpoint
│       ├── database.ts               # RDS / Aurora + Secrets Manager
│       ├── storage.ts                # S3 Bucket (CORS, lifecycle)
│       ├── search.ts                 # OpenSearch (VPC)
│       ├── web-service.ts            # ECS Fargate + ALB
│       ├── worker-service.ts         # ECS Fargate + Auto Scaling
│       └── waf.ts                    # WAF WebACL (オプション)
├── cdk.json
├── package.json
└── tsconfig.json
```

### 環境設定（environments.ts）

環境（dev / prd 等）は `infra/config/environments.ts` で定義する（ADR-031）。
`environments.example.ts` をコピーして編集する。`environments.ts` は **gitignore せず、フォークがコミットする**（upstream はコミットしない）。これにより CodeBuild の synth が checkout の中身だけで完結する（ADR-031）。

**各エントリ = 1 環境**。pipeline モードでは env ごとに 1 パイプラインが作られ、それぞれの `deployBranch` でデプロイされる。example は dev / prd の 2 つを定義しているため、**単一環境で運用する場合は不要なエントリ（例: `dev`）を削除する**（残すと 2 環境分デプロイされる）。なお `environments.ts` から env を削除しても、既にデプロイ済みのスタックは自動削除されない（手動で `cdk destroy` が必要）。
デプロイ時は `-c env=<name>` でどの環境かを選ぶ。同一アカウント・別アカウントのどちらも
このファイルの記述だけで切り替わる（`account` に全 env 同じ ID＝同一、env ごとに別 ID＝別アカウント）。
パイプライン自身が建つアカウントはデプロイ先とは独立に、環境ごとに選べる（ADR-074）。
そのパイプラインが使う接続（`connectionArn`。トップレベル、または環境のエントリで上書き）の
アカウントがパイプラインのアカウントになる。synth は認証情報（`CDK_DEFAULT_ACCOUNT`）のアカウントに
あるパイプラインだけを作り、1 つも無ければ止まる。トップレベルの `pipelineAccount` は不要になった
（書いてあれば、トップレベルの接続のアカウントと食い違ったときに synth が止まる。後述「セットアップ手順」）。

```bash
cp infra/config/environments.example.ts infra/config/environments.ts
# environments.ts を編集
```

フィールドの一覧（型・デフォルト・env 側 / サイト側の区分、過去互換の注記）は
公開ドキュメントの**環境設定リファレンス**に一元化した
（`site/src/content/docs/ja/system-admin-guide/environment-config.mdx`、公開 URL:
<https://kukan-project.github.io/ja/system-admin-guide/environment-config/>）。
`environments.example.ts` も全フィールドをコメント付きで列挙する（推奨の
マルチサイト形状のみを提示）。

要点: サイトスコープのフィールド（`enableWaf` 〜 `timeZone`）を env
直下に書けるのはシングルサイト形状（`sites` なし）だけの**過去互換**で、`sites`
を宣言した環境では各サイトエントリに書く（混在は synth 時に validateSites が拒否）。

優先順位: CLI `-c` フラグ > `environments.ts` の env エントリ > スケール既定（`config/scale.ts`）> 組込み既定。
ただし `-c` が効くのは環境エントリのフィールドのみで、サイトスコープのフィールドへの
`-c` はマルチサイト環境では無視される（1 つの `-c domainName=…` が全サイトへ
一括適用される事故の防止、ADR-041）。

```ts
// infra/config/environments.ts の例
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
        certificateArn: 'arn:aws:acm:us-east-1:...:certificate/...', // pipeline 用に一度作成（後述）
      },
    ],
  },
} satisfies Record<string, EnvironmentConfig>
```

#### スケール別デフォルト値

| パラメータ                                                                                                  | small               | medium                            | large                                             |
| ----------------------------------------------------------------------------------------------------------- | ------------------- | --------------------------------- | ------------------------------------------------- |
| Web vCPU / Memory                                                                                           | 0.25 / 512 MB       | 0.5 / 1 GB                        | 1 / 2 GB                                          |
| Web min / max instances                                                                                     | 1 / 2               | 1 / 5                             | 2 / 10                                            |
| Worker vCPU / Memory                                                                                        | 0.25 / 1 GB         | 0.5 / 1 GB                        | 1 / 2 GB                                          |
| Worker min / max tasks                                                                                      | 1 / 2               | 1 / 2                             | 2 / 5                                             |
| DB                                                                                                          | RDS db.t4g.micro    | Aurora 0.5-2 ACU                  | Aurora 2-8 ACU, multi-AZ                          |
| OpenSearch                                                                                                  | t3.small × 1, 10 GB | m6g.large × 1, 50 GB              | m6g.xlarge × 2, 100 GB, multi-AZ                  |
| DB Pool (web / worker)                                                                                      | 5 / 5               | 10 / 5                            | 20 / 10                                           |
| Web Function（同時のインスタンス / 1 インスタンスの DB Pool。`webCompute: 'web-function'` のとき、ADR-068） | 4 / 2               | 10 / 5                            | 20 / 10                                           |
| バックアップ（ADR-037）                                                                                     | DB 保持 7日         | + S3 バージョニング、DB 保持 14日 | DB 保持 35日 + AWS Backup（日次35日・月次12ヶ月） |

#### overrides（preset の個別上書き）

`scale` で大枠を選び、個別パラメータだけ env エントリで微調整できる（ADR-031）。

```ts
prd: {
  scale: 'large',
  overrides: { web: { maxSize: 20 }, opensearch: { instanceCount: 3, indexReplicas: 2 } },
}
```

#### 使用例（standalone デプロイ）

```bash
# dev 環境をデプロイ（スタックは Stage 配下にネストするため Stage を glob 指定。
# --all はトップレベルのみ対象で Stage 内スタックを拾えない）
npx cdk deploy -c env=dev 'Dev/**'

# prd 環境をデプロイ
npx cdk deploy -c env=prd 'Prd/**'

# 一時的に scale を上書き（env エントリより優先）
npx cdk deploy -c env=dev -c scale=medium 'Dev/**'
```

## マルチサイト構成（ADR-041）

環境エントリに `sites: []` を宣言すると、その環境は SharedStack（共有の箱）+
SiteStack × N（サイト別リソース）に分割される。`sites` の無い環境は、既存環境との互換のために
従来の全部入り KukanStack を論理 ID 不変のまま合成し続ける（synth スナップショットテストが
機械検証する。`infra/lib/__tests__/`）。

**新規環境は、サイトが 1 つでも `sites`（例: `sites: [{ name: 'main' }]`）で始める**
（ADR-041 の 2026-11-10 の追記）。シングルサイト形状はサイト単位の分離を持たず、デプロイ済み環境への
`sites` 後付けは全リソース置換になる（後述のブルーグリーン移行）。

```
Dev (Stage)
├─ KukanSharedStack        VPC/SG・Aurora/RDS・OpenSearch・ECS クラスタ・
│                          共有 ALB + CloudFront VPC origin（ADR-049）・
│                          Secrets Manager VPC endpoint・SSM パラメータ
└─ KukanSiteStack<Site>×N  サイト DB+ロール（Custom Resource）・S3・
                           web/worker サービス・共有 ALB 上のターゲットグループ +
                           リスナールール・CloudFront(+ドメイン)・Secrets
```

### 設定

```ts
prd: {
  account: '...',
  scale: 'medium',
  postgresVersion: '18',
  githubRepo: '...', deployBranch: 'main',
  sites: [
    {
      name: 'citya',            // ^[a-z][a-z0-9]{1,15}$（リソース名 kukan-<env>-<site>-* と DB 名 kukan_<site> に使用）
      domainName: 'catalog.city-a.example.jp',
      hostedZoneId: 'Z...', hostedZoneName: 'city-a.example.jp',
      certificateArn: 'arn:aws:acm:us-east-1:...',   // pipeline モードでは必須（standalone は自動作成、下記）
      webAclArn: 'arn:aws:wafv2:us-east-1:...',      // 複数サイトで共有可（同上）
    },
    { name: 'cityb', enableWaf: false },
  ],
},
```

- **証明書 / WAF**: シングルサイトと同じ規則。standalone モードでは不足分を
  GlobalStack が自動作成する（サイトごとの ACM 証明書 — `hostedZoneId` /
  `hostedZoneName` が必要 — と、WAF が有効で ARN 未指定のサイトが共有する
  WebACL 1 つ）。pipeline モードは cross-region 参照が使えないため（ADR-030）
  サイトごとに ARN を貼る（`npx cdk deploy -c env=<name> <Stage>/KukanGlobalStack`
  で一度作成して出力 ARN を設定）。自動作成済みの証明書 / WebACL は **RETAIN**
  — 外部 ARN への切り替えでテンプレートから消えても削除は試みない（GlobalStack
  は CloudFront より先に更新されるため、使用中リソースの削除はデプロイを失敗
  させる）。切り離されて残った WebACL は課金が続くため、参照が無くなったら
  手動で削除する
- **サイトスコープのフィールドは env 側に書けない**: domainName / hostedZone\* /
  certificateArn / webAclArn / enableWaf / allowedIpRanges / basicAuth /
  enableIpv6Dns / bucketName / enableGa4DataApi / nameSiteInUserAgent / generatorMeta /
  officePreviewViewer / cspMode / hstsIncludeSubDomains / timeZone は `sites` 内でのみ宣言する（env 側に書くと
  synth 時に validateSites が拒否。黙って無視されるより安全）。例外は
  `bedrock` / `overrides` / `enableExecuteCommand` / `malwareScan` で、env の値が全サイトの既定になり、
  その上にサイトの値が重なる（`bedrock` と `overrides` は deep-merge、
  `enableExecuteCommand` と `malwareScan` はサイトの値が優先。全サイト共通の設定 + サイト個別上書き）。全サイトに同じゲートを掛けたい
  場合は TypeScript の変数として定義し各サイトへスプレッドする
- **AWS Backup**: マルチサイトでもそのまま使える（scale `large` の既定で有効）。
  DB プランは SharedStack（vault `kukan-<env>-backup`、共有クラスタを 1 回だけ
  スナップショット）、バケットプランは各 SiteStack（vault
  `kukan-<env>-<site>-backup`）に分かれる。クラスタ単位 PITR で「1 サイトだけ
  戻す」はできないため、サイト単位の復元には pg_dump の定期実行を補完する
  （ADR-037 / ADR-041 トレードオフ）
- **ALB は環境で 1 本を共有する**（ADR-049）: SharedStack の internal ALB に
  各サイトがターゲットグループ + リスナールールを追加し、そのサイトの CloudFront
  がオリジンリクエストに付ける `X-Kukan-Site: kukan-<env>-<site>` ヘッダーで
  振り分ける（CloudFront VPC origin も SharedStack の 1 個を全サイトで共用）。
  ルールの優先度はサイト名の安定ハッシュ（1000–49999）で自動採番され、
  `validateSites` が衝突を検出したときだけ、追加したサイトに `albPriority`（1–999
  のみ。派生帯と衝突しない）を書く。CloudFront は 1 つの VPC origin に 50 個までしか
  Distribution を関連付けられない（引き上げ不可）ため、**1 環境のサイト数は 50 が
  上限**（synth でエラー。超える場合は環境を分ける）。サイトの追加・削除で SharedStack は変わらない。
  共有 ALB 導入前に構築した環境は、SharedStack → サイト直列の順で更新すると
  各サイトの ALB が共有 ALB に切り替わる（切替中に数分の 503 窓あり。公開中の
  サイトを無停止で切り替える二段階経路は未実装 — ADR-049 残課題）。
  切替の注意: (1) サイトスタックは新しい SSM パラメータをデプロイ時に解決するため、
  **SharedStack を先に更新するまでサイト単体の `cdk diff` / `cdk deploy` は失敗する**
  (2) pipeline は `sites[0]` から順に切り替えるので、順序を選びたければ pipeline に
  流す前に手動で切り替える (3) **切替後に旧 ALB / VPC origin が削除されたことを
  確認する** — CloudFormation はクリーンアップ段階の削除失敗をスタック失敗にしない
  ため、残った場合は手動削除。
  優先度は共有リスナー上のデプロイ時資源なので、**稼働中サイトの優先度を別の稼働中
  サイトの値に付け替えない**（先に更新されるスタックが `PriorityInUse` で失敗する）。
  サイトの削除は「スタックを `cdk destroy` → `sites[]` から除去」の順（逆だと
  ルールが共有リスナーに残り、同じ値に解決する新サイトのデプロイを塞ぐ）
- **サイト中心で書きたい場合**: `environments.ts` は素の TypeScript なので、
  サイト台帳を先に定義して env エントリへ転置するヘルパーを書けばよい
  （ネイティブ構造が env 外側なのは、共有の箱・AWS アカウント・パイプラインが
  いずれも env 単位のため）

### サイト数と DB サイズの目安

`validateSites` の接続数バジェット（警告なし = 推定 max_connections の 70% 以下）で
求めた最小構成。K は `deployConcurrency`（カナリア後に同時デプロイするサイト数、
既定 2）。デプロイ時は希望数が `minSize` に戻る（テンプレートが固定）ため、同時更新
1 サイトあたりの追加は新タスク `minSize` 台分の接続だけで、K を上げるコストは小さい。
ACU の変更は「先に DB だけ変えて再起動 → in-sync 確認 → サイト追加」の二段階
（max_connections は静的パラメータ）。
接続数は各プールの上限で決まり、worker のジョブの
並行数（`WORKER_CONCURRENCY`）には依存しない。並行数を上げても、足りない分のジョブは接続を待つだけで
接続は増えない。
K の上限は「(推定 max_connections × 0.7 − 平常時の最大) ÷ 同時更新 1 サイトあたりの追加」で、
超えると synth の警告・エラーが収まる最大の K を示す。その範囲でどこまで上げるかは、1 つの波で
同時に止まりうるサイト数との兼ね合いになる（カナリアは常に 1 サイトだけ）。

**small（RDS、1 サイト最大 20 接続 + 更新中 10）** — `overrides: { db: { instanceClass } }`

| サイト数 | K=1           | K=2           | K=4           | K=8           |
| -------- | ------------- | ------------- | ------------- | ------------- |
| 1        | db.t4g.micro  | db.t4g.micro  | db.t4g.micro  | db.t4g.micro  |
| 2        | db.t4g.micro  | db.t4g.micro  | db.t4g.micro  | db.t4g.micro  |
| 3        | db.t4g.micro  | db.t4g.small  | db.t4g.small  | db.t4g.small  |
| 4        | db.t4g.small  | db.t4g.small  | db.t4g.small  | db.t4g.small  |
| 5        | db.t4g.small  | db.t4g.small  | db.t4g.small  | db.t4g.small  |
| 6        | db.t4g.small  | db.t4g.small  | db.t4g.medium | db.t4g.medium |
| 8        | db.t4g.medium | db.t4g.medium | db.t4g.medium | db.t4g.medium |
| 10       | db.t4g.medium | db.t4g.medium | db.t4g.medium | db.t4g.medium |
| 15       | db.t4g.medium | db.t4g.large  | db.t4g.large  | db.t4g.large  |
| 20       | db.t4g.large  | db.t4g.large  | db.t4g.large  | db.t4g.large  |

**medium（Aurora、1 サイト最大 60 接続 + 更新中 15）** — `overrides: { db: { minAcu, maxAcu } }`

| サイト数 | K=1        | K=2        | K=4        | K=8        |
| -------- | ---------- | ---------- | ---------- | ---------- |
| 1        | 0.5–2 ACU  | 0.5–2 ACU  | 0.5–2 ACU  | 0.5–2 ACU  |
| 2        | 0.5–2 ACU  | 0.5–2 ACU  | 0.5–2 ACU  | 0.5–2 ACU  |
| 3        | 0.5–2 ACU  | 0.5–2 ACU  | 0.5–2 ACU  | 0.5–2 ACU  |
| 4        | 0.5–2 ACU  | 0.5–2 ACU  | 0.5–4 ACU  | 0.5–4 ACU  |
| 5        | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–4 ACU  |
| 6        | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–4 ACU  |
| 8        | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–8 ACU  |
| 10       | 0.5–8 ACU  | 0.5–8 ACU  | 0.5–8 ACU  | 0.5–8 ACU  |
| 15       | 0.5–8 ACU  | 0.5–8 ACU  | 0.5–8 ACU  | 0.5–8 ACU  |
| 20       | 0.5–16 ACU | 0.5–16 ACU | 0.5–16 ACU | 0.5–16 ACU |

**large（Aurora、1 サイト最大 250 接続 + 更新中 60）**

| サイト数 | K=1        | K=2        | K=4        | K=8        |
| -------- | ---------- | ---------- | ---------- | ---------- |
| 1        | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–4 ACU  |
| 2        | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–4 ACU  | 0.5–4 ACU  |
| 3        | 0.5–8 ACU  | 0.5–8 ACU  | 0.5–8 ACU  | 0.5–8 ACU  |
| 4        | 0.5–8 ACU  | 0.5–8 ACU  | 0.5–16 ACU | 0.5–16 ACU |
| 5        | 0.5–16 ACU | 0.5–16 ACU | 1–16 ACU   | 1–16 ACU   |
| 6        | 1–16 ACU   | 1–16 ACU   | 1–16 ACU   | 1–16 ACU   |
| 8        | 1–16 ACU   | 1–16 ACU   | 1–16 ACU   | 1–32 ACU   |
| 10       | 1–32 ACU   | 1–32 ACU   | 1–32 ACU   | 1–32 ACU   |
| 15       | 環境分割   | 環境分割   | 環境分割   | 環境分割   |
| 20       | 環境分割   | 環境分割   | 環境分割   | 環境分割   |

`minAcu 1` は、minACU 0/0.5 では max_connections が 2,000 に固定される制約による
（maxAcu を上げても効かない）。「環境分割」は Aurora の上限 5,000 に対して 70% を
超えるため、共有クラスタ（環境）を分ける。

### デプロイ挙動

- 初回もデプロイ順は自動制御される: SharedStack → 先頭サイト（カナリア）→
  残りサイトを **`deployConcurrency` サイトずつの wave で並列デプロイ**（既定 2、
  `1` で直列。各 wave は前 wave の完了を待つ。standalone の `cdk deploy` では `--concurrency` を付けたときだけ並列）。ローリング更新中は ECS が新旧
  タスクを併走させるため、接続数バジェットは同時に更新されうるサイト数分の倍化を
  計上し、収まらなければ synth で止まる（`deployConcurrency: 1` に下げるか DB を
  上げる）。SharedStack が書く SSM パラメータ（`/kukan/<env>/shared/*`:
  vpc/sg/ecs/db/search）を SiteStack がデプロイ時に解決する（CFN Export 不使用
  — 共有側の変更がサイト参照でロックされない）
- サイト DB（`kukan_<site>` + 専用ロール）は SiteStack 内の Lambda Custom
  Resource が冪等に作成する。マイグレーションは従来どおり各サイトのタスクが
  起動時に自 DB へ実行
- サイトのロールが接続できるのは自分の DB だけ。CR は自 DB に加えて、クラスター
  既定の `postgres` と `template1` からも PUBLIC の CONNECT を外す（所有者の
  master は接続できる。master 以外のロールで `postgres` に入るなら明示の GRANT
  が要る）。CR のプロパティ `Revision` は、ハンドラーの SQL を既存サイトにも
  当てるための版で、SQL を変えたら上げる（Lambda のコードの変更だけでは CR は
  再実行されない）。共有カタログの `pg_database` / `pg_roles` は自 DB からも
  読めるので、他サイトの DB 名・ロール名は見える（ADR-069 の `cluster_monitor`
  と同じ程度として受け入れる）。全サイトを見る管理用のロールを置くときは、各サイトの
  DB と、必要なら `postgres` への CONNECT（と読み取りの権限）を、その CR で明示的に付ける
- 拡張機能（`vector`・`pg_trgm`）は、master が所有する `extensions` スキーマに置く。
  サイトのロールは使えるが書き込めない（更新はサイトのロールより強い権限で動くので、
  サイトのロールが書き込めるスキーマでは動かさない）。CR が、`public` にあれば移し、サイトの
  ロールの search_path に `extensions` を足すところまでを 1 つのトランザクションで行う。
  search_path は DB 側の設定なので、アプリは前の版でも動く。シングルサイトと Compose は、
  アプリと更新が同じロールで動き、分けても守るものが無いので `public` のまま
- 本体コード変更 → 全サイトが順次ローリング。ブランドのみの変更（ADR-042）→
  該当サイトのみ（イメージのコンテンツハッシュ管理による）

### サイト削除時の残存リソース

SiteStack を削除（`cdk destroy` / sites から除去）した場合:

| リソース                         | 挙動                        | 手動パージ                                                                                                                                                         |
| -------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| サイト DB + ロール               | **残る**（CR は削除しない） | master で `GRANT kukan_<site> TO CURRENT_USER; DROP DATABASE kukan_<site>; DROP ROLE kukan_<site>;`（GRANT が無いと DROP DATABASE が所有者でないとして拒否される） |
| S3 バケット                      | **残る**（RETAIN）          | 空にしてから削除                                                                                                                                                   |
| アクセスログのバケット           | **残る**（RETAIN）          | ログは `cdnLogRetentionDays` で消える。空になってから削除                                                                                                          |
| WAF ログのバケット（global）     | **残る**（RETAIN）          | 固定名 `aws-waf-logs-kukan-<env>-<account>`。空になってから削除。**同名環境を作り直す場合は先に削除**（名前が衝突する）                                            |
| Backup vault（awsBackup 有効時） | **残る**（RETAIN）          | リカバリポイントの失効（または手動削除）後に `kukan-<env>-<site>-backup` を削除。**同名サイトを再追加する場合は先に削除**（固定名のため衝突、ADR-037 と同じ規則）  |
| OpenSearch インデックス          | **残る**（共有ドメイン内）  | マスターのロールで `DELETE /kukan-<env>-<site>-search`（ロールと割り当ては共有スタックの更新で消える）                                                             |
| Secrets / ECS / CloudFront       | 削除される                  | —                                                                                                                                                                  |

### 既存シングルサイト環境の移行（ブルーグリーン）

デプロイ済み環境に `sites` を追加してはならない（スタック分割 + 物理名変更で
全リソース置換になる）。移行する場合は新環境を並行構築し、
pg_dump / restore → S3 sync → 再インデックス → DNS 切替 → 旧環境破棄の順で行う。

### 運用ノート

- DB 接続数はサイト数 ×（`WEB_DB_POOL_MAX` × web の**最大**タスク数 +
  `WORKER_DB_POOL_MAX` × worker の最大タスク数）。DuckLake のカタログはリソースごとの SQLite
  ファイルで、PostgreSQL への接続を張らない（ADR-067）
  - **ローリング更新中の 1 サイト分**（新旧タスク併走）で見積もる。
    Aurora Serverless v2 の max_connections は maxACU で固定（縮退しても減らない）。
    synth 時に validateSites がこの worst case を AWS 公式表ベースの概算
    max_connections と比較し、**70% 超で警告・超過でエラー**にする（対処:
    `sites[].overrides.dbPool` / `web.maxSize` を絞る、`db.maxAcu` を上げる、
    または RDS Proxy）
  - worst case は全サイトの web と worker が同時に上限まで広がった場合で、アクセスの
    少ない環境（デモなど）では実際には届かない。そうした環境は環境エントリに
    `connectionBudget: 'warn'` を置くと、超過をエラーではなく警告にできる。上限を超えた
    接続は DB に断られるので、CloudWatch の `DatabaseConnections` の実測を見て、
    近づいたらインスタンスクラスや ACU を上げる
- **`db.maxAcu` の引き上げとサイト追加は同一デプロイにしない**。max_connections は
  静的パラメータで、maxACU 変更後も**インスタンス再起動まで旧値のまま**残る。
  先に ACU 変更をデプロイして再起動を済ませ、新しい上限が効いてからサイトを追加する
- 共用 OpenSearch は medium（m6g.large.search）以上を推奨（1 サイトの
  再インデックスが全サイトの検索レイテンシに波及するため）。強制はしないが、
  2 サイト以上を burstable インスタンス（t3.\*）に載せると synth 時に警告が出る
- 非 AWS 環境（Docker Compose）は `docker/multi-site/` の opt-in テンプレートを
  使う（手順は同ディレクトリの README）

### 追加のドメイン名（`additionalDomainNames`、ADR-041 補足）

サイトのエントリ（`sites` の無い環境では環境のエントリ）に、`domainName` のほかに応答する名前を書ける。
`domainName` は**正のドメイン名**のままで、絶対 URL・canonical・OGP・sitemap・サインインの
`BETTER_AUTH_URL` はこれを使う。どの名前で開いても、ページはそのまま表示される（リダイレクトしない）。

```ts
{
  name: 'main',
  domainName: 'catalog.snow.example.org',        // 正のドメイン名（このゾーンの中）
  additionalDomainNames: ['opendata.city.example.jp'], // 移行先の名前（ほかの組織の DNS）
  hostedZoneId: 'Z0123456789',
  hostedZoneName: 'snow.example.org',
  certificateArn: 'arn:aws:acm:us-east-1:...',    // 全部の名前を SAN に載せた証明書
}
```

追加のドメイン名で変わるもの:

- CloudFront の代替ドメイン名が `[domainName, ...additionalDomainNames]` になる
- web に `TRUSTED_ORIGINS`（追加の名前のオリジン）が入る。Better Auth はこれを自分のオリジンとして扱うので、
  正でない名前の上でもサインインできる（入れないと Origin の検査で 403）。CSP の `frame-src`（プレビューの
  iframe）も同じ値から作る。この値は API の資格情報付きの CORS と、cross-site の書き込みの拒否の例外にも
  なるので、追加の名前は正のドメイン名と同じだけ信頼される。手放した名前（DNS を別の向け先に変えたもの）は
  必ず `additionalDomainNames` から外す
- S3 の CORS が、全部の名前からのアップロードを許可する
- ページの canonical（HTTP の `Link: <…>; rel="canonical"`）は、どの名前で開いても正のドメイン名と
  パスとクエリを指す（一覧の 2 ページ目は自分自身を指す）。検索エンジンは正のドメイン名の下にまとめる
- A / AAAA レコードは、`hostedZoneName` の下にある名前にだけ作る。ゾーンの外の名前は、その DNS の
  持ち主が CNAME で向ける（CloudFront のドメイン、またはゾーンの中の名前へ）

**証明書**: CloudFront のディストリビューションに付けられる証明書は 1 枚なので、全部の名前を 1 枚の
SAN に載せる。

- global スタックが作る場合（standalone、`certificateArn` なし）: `domainName` を主の名前、追加の名前を
  SAN にして 1 枚作り、`hostedZoneName` のゾーンで DNS 検証する。ゾーンの外の名前があると、synth が
  「`certificateArn` を貼る」ように止まる
- `certificateArn` を貼る場合: 全部の名前を載せた us-east-1 の証明書を用意する（合成の時点では中身を
  確かめられない）。ゾーンの外の名前を含むときは、ACM（us-east-1）で全部の名前を 1 枚に載せて申請し、
  名前ごとの検証用の CNAME をそれぞれの DNS に書く。検証用の CNAME は「アカウントとドメインの組」で
  決まるので、同じアカウントで同じドメインを含む証明書を申請し直しても、すでに書いてもらったレコードを
  そのまま使える

**証明書を付け替えるとき**: global スタックがすでに作った証明書の名前（SAN や主の名前）は、そのままでは
変えられない。変えると証明書は作り直しになって ARN が変わるが、サイトのスタックはその ARN を CDK の
リージョンをまたぐ参照で読んでいて、CDK は読まれている値を変えられないので、global スタックの更新が
失敗する（standalone でも同じ）。次の順に行う。

1. 新しい名前の集合で、us-east-1 の ACM に証明書を直接申請する。同じアカウントで同じドメインを含むなら、
   そのドメインの検証用の CNAME はすでにあるものがそのまま使える。新しい名前の分だけ検証用の CNAME を書く
2. 新しい ARN を `certificateArn` に貼る
3. standalone: 先にサイトのスタックだけをデプロイし（`npx cdk deploy -c env=<env> '<Env>/KukanSiteStack<Name>'`、
   シングルサイトは `'<Env>/KukanStack'`）、古い ARN を読まないようにしてから、いつもどおり
   `'<Env>/**'` をデプロイする。pipeline モード: コミットして push し、パイプラインで CloudFront を付け替える
4. 古い証明書を下の手順で片付ける

新しいサイトに最初から `additionalDomainNames` を書く場合は、global スタックが SAN 付きで作るので、この手順は要らない。

ARN を貼った後、global スタックが作った証明書はテンプレートから外れ、Retain で ACM に残る（WebACL の
ように管理し続けはしない）。

**古い証明書の片付け**（us-east-1）:

1. 使われていないことを確かめる:
   `aws acm describe-certificate --region us-east-1 --certificate-arn <古い ARN> --query Certificate.InUseBy`
   が `[]` になっていること
2. 削除する: `aws acm delete-certificate --region us-east-1 --certificate-arn <古い ARN>`
3. **検証用の CNAME は消さない**（新しい証明書が同じドメインを含むとき）。検証用の CNAME は
   「アカウントとドメインの組」で決まり、新しい証明書の自動更新も同じレコードを使う。消すと自動更新が止まる

**正と追加の入れ替え**（例: 新しいドメインへの移行が済んだときに、正のドメイン名を移行先の名前に替え、元の名前を追加に回す）:
`domainName` と `additionalDomainNames` の値を入れ替えてデプロイする。名前の集合が同じなので、貼った
証明書はそのまま使える。CloudFront・レコード・バケットは作り直されず、変わるのは代替ドメイン名の並び・
CORS の並び・web の環境変数（`BETTER_AUTH_URL`、`TRUSTED_ORIGINS`）だけである。レコードは
「並びの中でゾーンの下にある最初の名前」が元の論理 ID を持つので、ゾーンの中の名前が 1 つなら入れ替えても
変わらない。ゾーンの中の名前が 2 つ以上あって、その並びが入れ替わると、レコードが別の論理 ID に移り、
同じ名前のレコードを先に作ろうとしてデプロイが失敗する（ロールバックするので壊れない）。そのときは、
ゾーンの中の名前の並びを保つ。global スタックが作った証明書は、主の名前が変わるので作り直しになる
（上の「証明書を付け替えるとき」の手順）。

## メールの送信（Amazon SES、ADR-083）

設定しなければ何も送らない。使うサイトは、環境に送信元のドメインを、サイトに差出人を書く。

```typescript
prd: {
  // ...
  mailDomains: [{ name: 'example.jp', hostedZoneId: 'Z0123456789' }],
  sites: [
    {
      name: 'citya',
      // ...
      mail: { from: 'A市オープンデータ <noreply@example.jp>', replyTo: 'opendata@city-a.example.jp' },
    },
  ],
}
```

- **`mailDomains`** は SES に登録するドメイン。環境に 1 つずつ作る（マルチサイトでは共有スタック）
  - `hostedZoneId` を書くと、DKIM の CNAME 3 本を Route 53 に入れる。書かなければスタックの出力に出るので、
    ドメインの DNS に手で入れる。入るまで、そのドメインからは送れない
  - SES のドメインは、アカウントとリージョンに 1 つしか作れない。同じアカウントの別の環境や手作業で作ったものを
    使うときは `existing: true` にする
  - 環境が自分で作ったドメインの行を消すか `existing: true` に変えると、SES のドメインも消える。同じドメインを
    使うほかの環境も送れなくなる
- **`mail.from`** のドメインは、`mailDomains` のどれかと同じ名前にする（サブドメインも、そのまま書いて登録する）。
  サイトの `domainName` と同じでなくてよい。違えば synth で止まる
- 送る権限は、そのサイトの worker のロールだけに付く。差出人は `mail.from` のアドレスに限る

### 使い始める前に

1. **本番利用の申請**: 新しいアカウントの SES は、検証済みの宛先にしか送れない（サンドボックス）。SES のコンソールの
   「アカウントダッシュボード」から申請する。リージョンごとに要り、最初の回答まで 96 時間以内とされている。
   ドメインの登録やデプロイを待たずに出せる
2. **DMARC**: 送信元のドメインに DMARC のレコード（`_dmarc.example.jp` の TXT）が無ければ、ドメインの管理者に
   設定を頼む。KUKAN は作らない。ドメイン全体の方針になるため
3. **届かなかったメール**: SES は、不達の通知を差出人のアドレスへ送る。`mail.from` を受信できるアドレスにしておくと
   気づける。不達だった宛先は、アカウントの抑止リストに入り、以後は送られない（外すのは SES のコンソール）

## セキュリティ

### IP 制限（CloudFront Function）

`allowedIpRanges` 設定時、CloudFront Function（Viewer Request）で IP アドレスを制限（ADR-027）。
IPv4 CIDR と IPv6 プレフィックスの両方に対応。追加コストなし。

ドメインには A と AAAA のエイリアスを置き、IPv6 でも受ける（`enableIpv6Dns`）。ただし
`allowedIpRanges` を設定したサイトでは、既定で AAAA を置かない。IPv4 で許可した利用者も、回線が
IPv6 を持てば IPv6 で来て許可リストに当たらず 403 になり、ブラウザは IPv4 でやり直さないため。
リストに IPv6 のプレフィックスがあっても、許可した IPv4 の利用者すべての IPv6 が入っているとは
限らない。許可するすべての拠点の IPv6 をリストに入れたら、`enableIpv6Dns: true` で AAAA を置く。

同じ関数は `x-kukan-client-ip` を毎リクエスト `event.viewer.ip` で上書きする（閲覧者が送った値は
使わない）。web はこれをサインインの回数制限に使い（`CLIENT_IP_HEADER`、CDK が設定）、回数は DB の
`rate_limit` 表に置く（タスクが複数でも同じ数を数える）。匿名のクエリと OData の呼び出し元ごとの上限も同じ IP で
数える（サインイン済みのクエリは利用者で数える。どちらもタスクごと）。

- ALB: internal（CloudFront VPC Origin 経由のみ、マネージドプレフィックスリストで制限）
- Web タスク SG: ALB からの 3000 番ポートのみ許可（直接アクセス不可）
- Worker タスク SG: web と worker からの `worker.healthPort`（既定 8080。環境の `overrides.worker.healthPort` で変えられ、SG を共有するのでサイト単位では変えられない）のみ許可。web がジョブを積んだことを `POST /wake` で知らせるため（ADR-058）。SG は環境の全サイトで共有なので、他サイトからの wake は、サイトごとの認証シークレットから導いた wake トークンで断る（`packages/queue/src/wake.ts`）

### WAF（オプション）

WAF は `allowedIpRanges` の有無で自動制御される（ADR-027）。
IP 制限は CloudFront Function で行うため、WAF はマネージドルール（SQLi/XSS 保護等）が必要な場合のみ有効化。
WAF は CLOUDFRONT スコープで us-east-1（KukanGlobalStack）にデプロイされる。

> [!NOTE]
> pipeline モードでは us-east-1 リソース（WAF / ACM 証明書）を作成できない（CDK Pipelines は
> cross-region 参照と非互換、ADR-030）。WAF を使う env は一度 standalone で作成し、`webAclArn` を
> `environments.ts` に設定する。WAF が不要なら `enableWaf: false`。詳細は後述の CI/CD 節を参照。

| `allowedIpRanges` | `enableWaf` 指定 | WAF 動作                               |
| ----------------- | ---------------- | -------------------------------------- |
| なし              | なし             | **自動有効**（セキュアバイデフォルト） |
| なし              | `true`           | 有効                                   |
| なし              | `false`          | 無効（明示的にオプトアウト）           |
| あり              | なし             | **自動無効**（SG で保護済み）          |
| あり              | `true`           | 有効（SG + WAF 二重防御）              |
| あり              | `false`          | 無効                                   |

マネージドルールグループ（3 つ）:

| ルールグループ                        | 内容                                                                                                                             | 費用  |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----- |
| AWSManagedRulesCommonRuleSet          | SQLi, XSS, SSRF, パストラバーサル等（本文 8 KB 超と本文の IP 直書き URL は数えるだけ、16 KB 超は別ルールで止める、ADR-027 補足） | $1/月 |
| AWSManagedRulesKnownBadInputsRuleSet  | Log4Shell, Spring4Shell 等の既知の脆弱性攻撃                                                                                     | $1/月 |
| AWSManagedRulesAmazonIpReputationList | AWS 脅威インテリジェンスによる悪意ある IP ブロック                                                                               | $1/月 |

WAF 費用合計: WebACL $5/月 + ルール $6/月（マネージド 3 + レート 2 + 本文サイズ 1） + リクエスト $0.60/百万 = **~$12/月**

#### レートベースルールとログ（ADR-027 補足）

マネージドグループの後ろに、閲覧者 IP ごとに 5 分間の件数を数えるルールを 2 つ置く:
`RateLimitAll`（全リクエスト、`/_next/static/` と `/vendor/ibis-office/` は数えない、既定 2000）と
`RateLimitAuth`（`/api/auth/` だけ、既定 100）。既定は `block`（429 + プレーンテキスト本文 +
`Retry-After`）。共有の出口が分かっていれば `exemptIpRanges` に入れ、分からなければ `count`
（数えるだけ）で始めて、数えた IP を確かめてから `block` に戻す。ルールが
COUNT / BLOCK した分だけのログを、WebACL と同じ us-east-1 の S3 バケット
`aws-waf-logs-kukan-<env>-<account>`（出力 `WafLogBucketName`）に残す（`cookie`、
`authorization`、API トークンの `x-kukan-api-key` と `x-ckan-api-key` は伏せる。サンプリングした
要求でも WebACL のデータ保護で伏せる）。理由と
切り替えの手順は ADR-027 の補足（2026-11）。

環境エントリの `waf`（環境専用。WebACL は環境のサイトで共有するので、サイトエントリに書くと
synth で断る。`-c` でも上書きしない）:

```ts
waf: {
  rateLimit: {
    mode: 'count', // 'block'（省略時）| 'count'
    limit: 2000, // IP あたり 5 分の件数、静的アセットを除く。10 以上の整数
    authLimit: 100, // /api/auth/ への IP あたり 5 分の件数。10 以上の整数
    exemptIpRanges: ['203.0.113.0/24', '2001:db8::/32'], // 数えない CIDR。IPv4 / IPv6 は別の IP セットになる
  },
  logging: { retentionDays: 90 }, // 省略時は有効で cdnLogRetentionDays。false で無効
},
```

`waf` は WebACL をこの環境の global スタックが管理しているときに効く。変更は global スタックの
standalone デプロイ（`npx cdk deploy -c env=<env> '<Env>/KukanGlobalStack'`）で反映する
（pipeline は us-east-1 を持たない）。

**ARN を貼った後も、global スタックは自分の WebACL を管理し続ける**（ADR-030 補足）。貼った
`webAclArn` が global スタックの作った WebACL なら、WebACL・IP セット・ログのバケットとポリシー・
ログ設定はそのままスタックに残る。見分けは名前で行う。WebACL には名前を付けていないので、
CloudFormation が論理 ID から名前を作り、ARN は `arn:aws:wafv2:us-east-1:<account>:global/webacl/WafWebAclBE24253C-`
で始まる。standalone の合成では、ほかに作るものが無くても global スタックが現れるので、`webAclArn` を
外さずにデプロイできる。外部で作った WebACL の ARN は今までどおり扱わず、使われない WebACL も作らない。名前は環境によらず同じなので、同じアカウントの別の環境の global スタックが作った WebACL も自分のものと見なす。WebACL は環境の中のサイトで共有し、環境をまたいで共有しない（共有すると、その環境の global スタックが使われない WebACL を作り、課金される。`cdk diff` に作成が出る）。
pipeline の合成には global スタックは入らない。

貼った ARN を読むサイトのスタックは、リージョンをまたぐ参照を持たない。以前の standalone デプロイで
作られた export（SSM の `/cdk/exports/<サイトのスタック>/…`）は、次の global スタックのデプロイで
書き込み側の仕組みごと消える。読む側が無いので失敗しない。

> [!WARNING]
> **古い版では**、`webAclArn` を貼ったまま global スタックを standalone でデプロイすると、WebACL と
> IP セットは Retain で切り離され、ログ設定とバケットのポリシーは削除される（ログが止まり、以後の
> ルールの変更も届かない）。古い版で standalone のデプロイが要るとき（新しいサイトの証明書など）は、
> その間だけ手元で `webAclArn` をコメントアウトし、`cdk diff` で WAF に削除が出ないことを確かめてから
> デプロイする。新しいサイトの証明書は、ACM に直接申請して `certificateArn` に貼ってもよい。

**古い版で切り離された WebACL を取り込み直す**：この版で global スタックをデプロイすると、
CloudFormation は WebACL を新しく作ろうとし、残っているログのバケットと名前がぶつかって失敗する
（ロールバックするので壊れない）。`npx cdk import -c env=<env> '<Env>/KukanGlobalStack'` で、残っている
WebACL（`Waf/WebAcl`。識別子は名前・ID・スコープ `CLOUDFRONT`）、IP セット（`waf.rateLimit.exemptIpRanges`
を書いた場合）、ログのバケット（`Waf/LogBucket`）を取り込み、続けて通常のデプロイでログ設定と
バケットのポリシーを作り直す。`cdk import` は取り込み以外の変更を同時に扱えないので、ほかの差分は
その後のデプロイに回す。手順は検証用の環境で先に試すこと。

### OpenSearch のアクセス制御（FGAC、ADR-069）

AWS の OpenSearch ドメインは FGAC（Fine-Grained Access Control）を有効にしている。
**一度有効にすると無効に戻せない。** Docker Compose は security plugin 無効のまま。

- マスターユーザーは IAM ロール `kukan-<env>-search-admin`。内部ユーザー（パスワード）は使わない。
  ふだんこのロールで動くのは、下のカスタムリソースの Lambda だけである
- サイトごとに OpenSearch のロール `kukan-<env>-<site>`（シングルサイトは `kukan-<env>`）を作り、
  そのサイトのインデックス `<prefix>-search*` だけを許可する。接頭辞はマルチサイトなら
  `kukan-<env>-<site>`、シングルサイトはアプリの既定値 `kukan`
- 割り当て（backend_roles）は、web・worker のタスクロール `kukan-<env>-<site>-web-task` /
  `-worker-task`（シングルサイトは `kukan-<env>-web-task` など）。名前が決まっているので、
  共有スタック（シングルサイトは `KukanStack`）が `sites[]` から ARN を組み立て、VPC の中の
  Lambda がセキュリティ API に書く。`sites[]` から外したサイトのロールと割り当ては消える
- 権限の一覧は `infra/lib/constructs/search.ts` の `SITE_SEARCH_PERMISSIONS` にまとめてある
- タスクロールとマスターのロールは名前が決まっていて、IAM の名前はアカウント全体で一意である。
  そのため**環境名は AWS アカウントの中で一意にする**（リージョンが違っても同じ名前は使えない）。
  使われている名前でデプロイすると、ロールの作成で失敗して止まる。大文字と小文字だけが違う環境名は
  synth で止める
- 割り当ての無いプリンシパルは、署名していても 403 になる。FGAC を有効にするデプロイでは、
  サイトのタスクが名前の付いたロールに入れ替わるまで公開側の検索が失敗する（0.38.0 より前のタスクは
  403 を 503 に変えないので、500 を返す）。古いタスクが
  0.37.0 以降なら、その間に失敗した本文の索引は未反映フラグが立ち、新しい worker が起動の後と毎時に
  索引し直す。0.37.0 より前の worker はフラグを立てないので、0.37.0 より前の版から上げる場合は、
  デプロイの後に各サイトで「検索インデックスの再構築」を本文の索引も含めて 1 回行う
- 既存のドメインで FGAC を有効にすると、AWS はドメインポリシーが通すプリンシパルを `default_role` に
  割り当てる。これが残るとサイトの分離が効かないので、カスタムリソースが毎回その割り当てを消し、
  消せなければデプロイを失敗させる（成功したカスタムリソースは、プロパティが変わるまで再実行されない
  ため、残したまま成功にすると残り続ける）。最初のデプロイの後、`rolesmapping/default_role` が無いこと
  を手で確かめる
- FGAC を有効にしたデプロイが、ドメインの更新の後で失敗すると、CloudFormation は FGAC を無効に戻そうと
  して失敗し、共有スタックが `UPDATE_ROLLBACK_FAILED` で止まる。その場合はドメインを飛ばして巻き戻しを
  続ける（`aws cloudformation continue-update-rollback --stack-name <共有スタック>
--resources-to-skip SearchDomain<論理 ID>`）。原因を直してから、もう一度デプロイする

手で調べるときは、マスターのロールを引き受けて署名する。信頼ポリシーはアカウントも
名指ししているので、自分の IAM ポリシーに、このロールへの `sts:AssumeRole` があれば引き受けられる。
エンドポイントは VPC の中にしか無いので、リクエストは VPC の中から送る。

```bash
aws sts assume-role --role-session-name inspect \
  --role-arn arn:aws:iam::<account>:role/kukan-<env>-search-admin
# 得た認証情報を環境変数に入れて
awscurl --service es --region <region> "https://<endpoint>/_cat/indices?v"
awscurl --service es --region <region> "https://<endpoint>/_plugins/_security/api/rolesmapping"
```

### アクセスログ（CloudFront）

CloudFront のアクセスログは、オプトインリージョンを除き全環境・全サイトで常に有効。アクセスの
集中を、アクセス元・URL・キャッシュに当たらなかった理由までたどれるようにするため（WAF の有無に
よらない共通の土台）。

- **方式は旧来の標準ログ（S3 へ直接配信）。** 配信料がかからず S3 の料金だけで済む。
  標準ログ v2 は出力先（CloudWatch Logs / Firehose）・項目・形式（Parquet）を選べるが、
  配信量に応じて課金され、配信リソース（`AWS::Logs::DeliverySource` 等）を us-east-1 に
  置く必要がある。pipeline モードは cross-region 参照と非互換のため（ADR-030）、
  WAF と同じく standalone での事前作成が要る
- **バケットはサイトごと**（`AccessLogConstruct` の `Bucket`、RETAIN、ACL 書き込みのため
  ObjectOwnership は ObjectWriter）。サイトの区別はバケットで付き、サイトを消すときの
  後始末もサイト単位で済む。名前はスタック出力 `CdnLogBucketName`
- **保持日数は `cdnLogRetentionDays`（環境エントリ、省略時 90 日。数週間後に気づいた異常をさかのぼれる長さ）**。
  ライフサイクルで失効。ログには IP アドレス・User-Agent・URL のクエリ（検索語を含む）が残り、WAF のログ
  （数えた・断った要求だけ）も同じ日数を既定とする。プライバシーポリシーと合わなければ短くする（WAF は
  `waf.logging.retentionDays`）
- **Cookie は残さない**（セッションのトークンを含む）
- **オプトインリージョン（af-south-1 や ap-east-1 など）ではログを作らない。** 旧来の方式はそこにあるバケットへ
  配信できない。デプロイを止めるほどではないため、synth の警告にとどめる。CDK が知らないリージョンも
  オプトインとして扱う（2019 年以降に追加されたリージョンはすべてオプトイン）
- 残る項目: `x-edge-result-type`、URI とクエリ、`c-ip`、User-Agent、ステータス、`time-taken` ほか
- **WAF のログは、ルールが数えた・止めた分だけ別に取る**（上の「レートベースルールとログ」）。
  許可したリクエストは残さない — WAF のログにはキャッシュの状態・ステータス・応答時間が残らず、
  GB 単位で課金されるため
- **CloudFront の追加メトリクス（有料）は有効にしない。** ヒット率はアクセスログから数えられる

- **Athena からすぐ読めるようにする**（`AccessLogConstruct`）。サイトごとに Glue データベース
  `kukan_<env>[_<site>]_logs` とテーブル `cloudfront`（旧来の標準ログの 33 項目、TSV、先頭 2 行を
  読み飛ばす）を作る。集中に気づいた時点で DDL を流す手間を無くすため。サイトのスタックとともに
  削除される
- **Athena ワークグループは環境に 1 つ**（`kukan-<env>-logs`、`composeShared` が作る）。
  Athena 管理の結果ストレージを使い、結果用のバケットを持たない。ワークグループはどのデータベースも
  引けるのでサイトの境界にならず、サイトごとに分けるとかえって境界に見える。サイトは `FROM` の
  データベース名で選ぶ

読み方（集計例）は公開の管理者ガイド（システム管理者ガイド →
アクセスログ）に置く。

## Dockerfile

プロジェクトルートに単一マルチターゲット Dockerfile:

```bash
docker build --target web -t kukan-web .
docker build --target worker -t kukan-worker .
```

依存のインストールと `pnpm build`（`deps` / `build` ステージ）は、ビルドするマシン本来の
アーキテクチャ（`$BUILDPLATFORM`）で動く。出力が JavaScript でアーキテクチャに依存しないためで、
ターゲットのネイティブバイナリ（DuckDB、sharp + libvips）はイメージへ移すときに選ぶ。
ターゲットのアーキテクチャで動くのは、イメージそのものの段の `RUN`（DuckDB 拡張機能の
INSTALL など）だけ。

### CPU アーキテクチャ（`cpuArchitecture`）

web と worker のタスクは、既定で **arm64（Graviton）** で動く。Fargate の単価は x86_64 より
vCPU・メモリとも 2 割安い（東京・大阪）。環境エントリの `cpuArchitecture: 'x86_64'` で
x86_64 に戻せる。環境単位の設定で、サイトごとには変えられない（パイプラインが環境ごとに
1 本のため）。`-c` でも上書きできない（パイプラインのビルド環境に届かないため）。

この 1 項目が次の 3 つを決める（`infra/lib/cpu-architecture.ts`）。

| 対象                                     | arm64                                            | x86_64                       |
| ---------------------------------------- | ------------------------------------------------ | ---------------------------- |
| イメージのビルド先（`DockerImageAsset`） | `linux/arm64`                                    | `linux/amd64`                |
| タスク定義の `runtimePlatform`           | `ARM64`                                          | `X86_64`                     |
| パイプラインのアセット公開 CodeBuild     | `amazonlinux-aarch64-standard:3.0`（ARM MEDIUM） | `standard:7.0`（x86 MEDIUM） |

- **pipeline**: イメージはタスクと同じアーキテクチャの CodeBuild でビルドするので、QEMU を使わない。
  ARM の MEDIUM は x86 と同じ 8 GiB / 4 vCPU（Next.js の型検査に要るメモリ）。東京・大阪にはあるが、
  ARM の CodeBuild（`ARM_CONTAINER`）がないリージョンにパイプラインを置くなら `x86_64` を指定する
- **standalone**: デプロイするマシンと違うアーキテクチャでは、イメージそのものの段だけが QEMU で動く
  （WSL・x86_64 から arm64 を作っても、web が約 75 秒・worker が約 50 秒で、同じアーキテクチャと
  ほぼ変わらない）。Docker Desktop（Windows / Mac）は QEMU を自分で登録しているので準備は要らない。
  Docker Engine だけの Linux では一度だけ `docker run --privileged --rm tonistiigi/binfmt --install arm64`
  を実行する
- アーキテクチャが違えばイメージのハッシュ（タグ）も違うので、同一アカウントで dev を arm64、
  prd を x86_64 にしてもタグは競合しない
- Docker Compose（開発・オンプレ）は手元のアーキテクチャでビルドするので、この設定に関係しない

## DB マイグレーション

Worker 起動時にマイグレーションを自動実行:

1. Worker プロセス起動 → `runMigrations()` を呼び出し（ジョブの処理を始める前）
2. `runMigrations()` が取る advisory lock により、複数タスクが同時に起動しても実際に流すのは 1 つ。
   残りはロック待ちの間、テーブルのロックは一切保持しない
3. DDL 側の接続には `lock_timeout`（5 秒）が入っており、`ACCESS EXCLUSIVE` を待たされ続けて
   その後ろに当該テーブルへの問い合わせが積み上がる事態を避ける。タイムアウトしたら 5 秒置いて
   同じプロセス内でやり直す（最大 12 回、約 2 分）。塞いでいるのはたいてい正当なセッション
   （旧イメージの Worker が取込中に `resource_version` の `ACCESS SHARE` を数十秒保持する等）で、
   初回のタイムアウトで落ちるタスクは次の起動でも落ち、3 回連続で ECS の circuit breaker が
   デプロイをロールバックしてしまうため。間を置くのは、失敗した試行の後ろに並んだ問い合わせを
   はかせるため。全試行を使い切ったらタスクは落ち、上記のロールバックに至る
4. ヘルスチェックサーバーはマイグレーション前から起動しており、完了までは `starting`（200）を
   返す。ECS から見るとマイグレーション中・ロック待ち中のタスクは健全。マイグレーション完了後に
   始まるのはジョブの処理とスケジューラ

### 旧バージョンへ戻せないマイグレーション（Better Auth contract）

`account` テーブルから互換用の列を落とすマイグレーションが 2 つ入っている。適用後の DB に対して
**それより前のイメージは認証が動かない**。

1. 1.6 互換のシム（`expiresAt` 列と `issuer` のデフォルト）を落とす（v0.22.0）。それより前のイメージは
   サインイン・サインアップが `column "expiresAt" does not exist` で 500 になる
2. `issuer` 列と `(issuer, accountId)` の一意インデックスを落とす。better-auth 1.7.3 がこの列の要求を
   撤回して `(providerId, accountId)` によるアカウント識別に戻し、書き込まなくなったため。
   v0.17.0 から v0.28.0 までのイメージはこの列でアカウントを引くので、同じく認証が動かない

影響は同じなので、対処も同じである。

- ECS のローリング更新では、Worker がマイグレーションを適用した時点から旧タスクが入れ替わるまでの間、
  旧タスクが処理するサインイン・サインアップが失敗する
- 適用後にイメージだけロールバックしても認証は戻らない。ロールフォワードで復旧する
- オンプレの Docker Compose も安全ではない。`up -d --build` はサービスを個別に作り直すため、
  新しい worker がマイグレーションを適用した時点で旧 web コンテナがまだ認証を処理していれば同じことが起きる。
  このバージョンへ上げるときは、先に `docker compose --env-file .env --env-file .env.prod --profile prod down`
  でアプリを止めてから起動する

## デプロイ手順

デプロイには2つのモードがある。Docker イメージのビルド・ECR プッシュは CDK が
`DockerImageAsset` で自動実行するため、手動の `docker build` / `docker push` は不要。

> [!NOTE]
> **同一アカウントで複数環境（dev/prd）を運用する場合の ECR タグ競合**
> `DockerImageAsset` のイメージタグは**ビルド内容のハッシュ**で決まるため、同一コミットは
> dev と prd で同じタグになる。両環境を**同一アカウント・リージョン**で運用すると
> （`environments.ts` で全 env に同じ `account` を指定）CDK bootstrap のアセット用 ECR リポジトリ
> （既定で `cdk-hnb659fds-container-assets-<account>-<region>`）を共有するため、**同一コミットを
> dev と prd へほぼ同時にデプロイ**（dev マージ直後に prd マージ等）すると同じタグへの push が
> 競合し得る。現行の CDK bootstrap はこのリポジトリを **`ImageTagMutability: IMMUTABLE`** で作るため、
> 2 つ目の push が immutability 違反で失敗する。
>
> ただし **transient かつ retry-safe**: `cdk-assets` は push 前にタグ存在を確認し、既に同一
> ダイジェストがあればスキップするため、**落ちた側を再実行すれば解消**する（データ損失ではない）。
>
> 恒久対策（いずれか）:
>
> - **prd は別アカウント運用を推奨**（分離・blast radius・課金・IAM 境界。ADR-031）。別アカウントなら
>   リポジトリが分かれるため本競合は発生しない。
> - same-account を維持するなら、アセット用 ECR リポジトリを **MUTABLE 化**する。bootstrap
>   テンプレートを書き換えて bootstrap し直すのが IaC 的で確実（ハッシュタグなので上書きは
>   同一バイト列の再 push＝実質 no-op であり安全。イミュータビリティはハッシュタグで既に達成済み）:
>
>   ```bash
>   cd infra
>   npx cdk bootstrap --show-template \
>     | sed 's/ImageTagMutability: IMMUTABLE/ImageTagMutability: MUTABLE/' \
>     > bootstrap-mutable.yaml
>   npx cdk bootstrap --template bootstrap-mutable.yaml aws://<account>/<region>
>   ```
>
> - 組織 SCP が MUTABLE を許さない場合は、同一コミットの dev/prd デプロイを**直列化**する。

> [!NOTE]
> **アセット用 ECR リポジトリの保持ルール（KukanStack が適用）**
> CDK bootstrap が作るライフサイクルポリシーは **untagged イメージ**しか期限切れにしないが、
> `DockerImageAsset` は全イメージにビルドハッシュのタグを打つため、**何も期限切れにならず**
> リポジトリは無限に増える（実測例: 5.5 か月で 348 イメージ / 33.8 GB）。
>
> リポジトリは `CDKToolkit` スタックの所有で、アプリ側の CDK コードにライフサイクルルールは
> 書けない。そこで KukanStack（マルチサイトでは KukanSharedStack）がカスタムリソースから
> `ecr:PutLifecyclePolicy` を呼び、既定の untagged ルールに加えて**直近 N 件を残し、それより
> 古いものを期限切れにする**ルールを付ける（`EcrAssetRetentionConstruct`）。N は
> `environments.ts` の `ecrImageRetention`（省略時 100 ≒ 毎日デプロイして約 2 か月分）。
> 同一アカウント・リージョンの環境はリポジトリを共有するため、同じ値にする（違えば synth
> エラー）。bootstrap テンプレートは変更しない。
>
> - **安全性の根拠**: パイプラインは毎回すべてのサービスを再デプロイするため、稼働中イメージは
>   常に最新側に固まる（前掲の環境では、参照中 7 件がすべて最新 8 件に収まっていた）。一部の
>   サービスだけ長期間再デプロイしない運用では、値を下げる前に ECR のプレビュー（非破壊）で
>   稼働中イメージが削除対象に入らないことを確認する: `cdk synth` の出力にある
>   `Custom::KukanEcrAssetRetention` の `lifecyclePolicyText` を
>   `aws ecr start-lifecycle-policy-preview --repository-name <repo> --lifecycle-policy-text file://policy.json`
>   に渡し、`get-lifecycle-policy-preview` で結果を見る。
> - **再適用**: 再 bootstrap でポリシーが既定に戻るのは、bootstrap テンプレートのリポジトリ定義が
>   変わった時だけで、その変更は必ず bootstrap バージョンを上げる。カスタムリソースの物理 ID に
>   デプロイ時に SSM から解決される `BootstrapVersion` を含めているため、そのような bootstrap の
>   後の最初のデプロイで再適用される（値の変更時も同様。それ以外のデプロイでは実行されない）。
> - **ポリシー全文は KUKAN が所有**: `PutLifecyclePolicy` は全文置換なので、既定の untagged ルールも
>   コンストラクト側に書いてある。CDK CLI 同梱の bootstrap テンプレートと一致することをテストで
>   固定しており、上流が既定ルールを変えると CDK 更新時にテストが落ちて追従を促す。
> - `ecrImageRetention` は `environments.ts` 専用（`-c` コンテキストでは上書きできない）。
>   アカウント・リージョンで共有する値のため、環境間の一致を synth 時に検証する。
> - **destroy 時**: ポリシーは残す（同一アカウントの他環境の分を消さないため）。

| モード            | コマンド                                   | 用途                                         |
| ----------------- | ------------------------------------------ | -------------------------------------------- |
| **A. Standalone** | `npx cdk deploy -c env=<name> '<Name>/**'` | 初回セットアップ・ローカルからの手動デプロイ |
| **B. Pipeline**   | push（CDK Pipelines が自動実行）           | 継続的デプロイ（ADR-030）                    |

スタック名は env でプレフィックスされる（例 `Dev/KukanStack` → CloudFormation スタック名 `Dev-KukanStack`）。

> [!IMPORTANT]
> **2つのモードは同じ CloudFormation スタック名を対象にするが、合成パスが異なる**。standalone は
> Stage を App 直下（`Dev/KukanStack/...`）に、pipeline は App 直下の Construct `KukanPipeline` の配下（`KukanPipeline/Dev/KukanStack/...`）に
> 置くため、**パスから生成される物理リソース名が変わる**。論理 ID はスタック内相対なので一致するが、
> 物理名が replacement-required なリソース（例: Application Auto Scaling の ScalingPolicy）は
> **置換**され、ECS サービス名が固定のため同一メトリクスに新旧2ポリシーが並び
> `Only one TargetTrackingScaling policy ...`（400）で失敗する。よって:
>
> - **pipeline 管理の環境を手動操作する場合は pipeline 修飾パスで指定し `-c env` を付けない**
>   （`npx cdk deploy 'KukanPipeline/Dev/KukanStack'`）。`-c env` の standalone 合成で叩かない
> - **pipeline が source of truth**（git のコミット内容をデプロイ）。standalone は手元の作業ツリーを
>   デプロイするため、未コミットの変更は次の push で pipeline が git 状態に巻き戻す
> - pipeline 実行中に同じスタックを手動で叩くと CloudFormation が `UPDATE_IN_PROGRESS` で弾く（**同時実行しない**）
> - ローカルの `cdk.context.json` がコミット済みと異なると synth 結果が変わりリソースが揺り戻る
>   （churn）。ローカルでもコミット済み context を使う
>
> `-c env` の standalone は **pipeline を使わない環境 / 初回 bootstrap / us-east-1 の cert・WAF 作成**に
> 限定する。pipeline 管理環境の緊急ホットフィックスは上記の pipeline 修飾パスで行う。

### A. Standalone デプロイ（手動・環境単位）

```bash
# 1. AWS ログイン
aws sso login

# 2. 環境定義を用意（初回のみ）
cp infra/config/environments.example.ts infra/config/environments.ts
# environments.ts を編集（scale, domain, allowedIpRanges 等）

# 3. CDK Bootstrap（アカウント/リージョンごとに初回のみ）
#    カスタムドメイン/WAF を使う env は GlobalStack が us-east-1 のため us-east-1 も bootstrap する
cd infra && npx cdk bootstrap aws://<account-id>/ap-northeast-1 aws://<account-id>/us-east-1

# 4. デプロイ（env を指定。Docker ビルド + ECR プッシュ + 全リソース作成）
#    Stage 配下にネストするため Stage を glob 指定（--all は Stage 内スタックを拾えない）
npx cdk deploy -c env=dev 'Dev/**'

# 5. 初期ユーザー登録（初回のみ）
#    ブラウザでサインアップページを開いて登録する。ユーザーが1人もいない間は
#    自己登録が有効で、最初の登録者が自動的に sysadmin になる（ADR-038）。
#    ヘッドレスで作成する場合は CLI も使える（DB 接続情報は環境変数から取得）:
#      pnpm db:create-user --email admin@example.com --name admin --role sysadmin
#    パスワードは入力を求められる（端末がなければ環境変数 KUKAN_USER_PASSWORD）。

# 6. 確認
# - CloudFront ドメイン（またはカスタムドメイン）でアクセス
# - データセット作成 → ファイルアップロード → パイプライン完了 → 検索動作確認
```

カスタムドメイン/WAF を使う env では、us-east-1 の global stack（ACM 証明書 / WAF）も
同時に作成される（standalone は cross-region 参照に対応）。

## CI/CD 自動デプロイ（CDK Pipelines + CodeConnections）

### B. Pipeline デプロイ

`deployBranch` への push を起点に、CDK Pipelines（AWS CodePipeline + CodeBuild）が
自動デプロイする（ADR-030）。CodeConnections（GitHub App）をソースに起動し、パイプラインは
自己変異（定義変更時に自身を更新）し、各環境を CDK Stage（ADR-031）としてデプロイする。

- パイプライン定義: `infra/lib/stacks/pipeline-stack.ts`（env ごとに1パイプライン）
- 環境境界: `infra/lib/stacks/kukan-stage.ts`（`KukanStage` が Global+Main を内包）
- 環境定義: `infra/config/environments.ts`
- 認証: CodeConnections（長期トークン不要）

### CodeConnections 接続の作成（コンソール操作）

GitHub App の認可はブラウザでの操作が必須のため、AWS コンソールから作成する
（CLI/CDK で作成しても `PENDING` 状態になり、結局ブラウザでの認可が必要）。
接続はアカウント単位で一度だけ作れば、複数パイプラインで使い回せる。

1. AWS コンソールで **CodeBuild** を開く → 左メニュー下部の **Settings → Connections**
   （「Settings → Connections」は CodeBuild / CodePipeline 等「Developer Tools」共通の設定。Developer Tools のトップは見つけにくいので CodeBuild 経由が分かりやすい）
2. **Create connection** をクリック
3. プロバイダで **GitHub** を選択 → 接続名（例 `kukan-github`。AWS 側の識別ラベルで GitHub には表示されない）を入力 → **Connect to GitHub**
4. **Install a new app** をクリック → GitHub 側で **AWS Connector for GitHub** をインストール・認可。
   このとき **「Only select repositories」を選び、デプロイ対象のリポジトリのみ**に絞る
   （`All repositories` は付与しすぎ。最小権限の原則）
5. AWS に戻り **Connect** → 接続ステータスが **Available** になる
6. 接続の詳細ページで **ARN をコピー**（`arn:aws:codeconnections:<region>:<account>:connection/...`）
7. その ARN を `infra/config/environments.ts` の **トップレベル `connectionArn`**（全 env 共通の export）に設定。
   パイプラインを別のアカウントに置く環境は、そのアカウントで作った接続を環境のエントリの `connectionArn` に書く（ADR-074）

> [!NOTE]
> 旧名称は「AWS CodeStar Connections」。コンソールやドキュメントで両表記が混在する場合がある（同じ機能）。

#### 接続の使い回し（スコープ）

接続は**作成した IAM ユーザー個人ではなく、アカウント（＋リージョン）のリソース**であり、
GitHub App の認可も接続単位（IAM ユーザー単位ではない）。再利用範囲は以下のとおり。

| 範囲                                             | 使い回し | 補足                                                                        |
| ------------------------------------------------ | :------: | --------------------------------------------------------------------------- |
| 同一アカウント内の別 IAM ユーザー/ロール         |    ✅    | `codeconnections:UseConnection` 権限があれば誰でも利用可                    |
| 同一アカウント内の複数パイプライン（dev/prd 等） |    ✅    | 同じ `connectionArn` を使い回す                                             |
| 別の AWS アカウント                              |    ❌    | 接続はアカウント専有。リソース共有（RAM）非対応。アカウントごとに作成が必要 |

重要: 接続を使うのは**パイプライン（source アクション）**であり、**パイプラインが動くアカウントにだけ**
接続があればよい。デプロイ先（Stage）が別アカウントでも、そこへは cross-account ロールで配るため
デプロイ先アカウントに接続は不要。全環境のパイプラインを 1 アカウントに置くなら、**接続は1つ**作って
`connectionArn` を全 env で共有すれば足りる。パイプラインをアカウントごとに分けるなら、そのアカウントごとに
接続を作り、環境のエントリの `connectionArn` に書く。接続のアカウントがパイプラインのアカウントになる（ADR-074）。

### セットアップ手順（初回のみ手動）

```bash
# 1. 環境定義を用意（初回のみ）
cp infra/config/environments.example.ts infra/config/environments.ts
#    environments.ts を編集（env ごとに githubRepo / deployBranch / scale / domain 等。
#    connectionArn は手順2で取得した値を設定）
#    パイプラインは connectionArn の接続のアカウントに建つ。環境ごとに分けるなら、環境のエントリに
#    そのアカウントの connectionArn を書く（ADR-074）

# 2. CodeConnections 接続を作成（上記「コンソール操作」を参照）
#    → Connection ARN を environments.ts の connectionArn に設定
#    ※ GitHub App 承認はコンソール/ブラウザでの一度きりの手動操作（IaC 化不可）

# 3. Bootstrap（cdk deploy の前提。各アカウント・各リージョンで初回のみ）
#    3a. パイプラインとデプロイ先が同一アカウントの場合はこれ 1 回で済む
#        GlobalStack は us-east-1 のため us-east-1 も併せて bootstrap する
cd infra && npx cdk bootstrap aws://<account-id>/ap-northeast-1 aws://<account-id>/us-east-1

#    3b. 別アカウントにする場合は、アカウントごとに認証情報（--profile）を切り替えて実行する。
#        (1) はパイプラインアカウントで 1 回、(2)(3) はデプロイ先アカウントごとに繰り返す
#        （dev / prd をそれぞれ別アカウントにするなら 1 + 2×2 = 計 5 回）
#        (1) パイプラインアカウント: パイプライン自身が建つ ap-northeast-1 のみ
npx cdk bootstrap --profile <pipeline-profile> aws://<pipeline-account-id>/ap-northeast-1
#        (2) デプロイ先アカウントの ap-northeast-1: パイプラインアカウントを信頼させる
#            （パイプラインはこの信頼でデプロイ先の bootstrap ロールを assume する）
npx cdk bootstrap --profile <target-profile> --trust <pipeline-account-id> \
  --cloudformation-execution-policies arn:aws:iam::aws:policy/AdministratorAccess \
  aws://<target-account-id>/ap-northeast-1
#        (3) デプロイ先アカウントの us-east-1: GlobalStack（cert/WAF）用。standalone デプロイ専用で
#            パイプラインは触らないため --trust は不要
npx cdk bootstrap --profile <target-profile> aws://<target-account-id>/us-east-1

# 4. カスタムドメイン/WAF を使う env は、us-east-1 の cert/WAF を一度だけ standalone で作成
#    （別アカウント運用ならデプロイ先アカウントの認証情報で実行する）
npx cdk deploy -c env=prd Prd/KukanGlobalStack
#    出力された ACM 証明書 ARN / WAF WebACL ARN を
#    environments.ts の certificateArn / webAclArn に設定
#    （CDK Pipelines は cross-region 参照と非互換のため ARN を文字列で渡す）

# 5. environments.ts と cdk.context.json をコミット（フォークがコミット。CodeBuild の synth が読む）
#    手順4で認証情報を切り替えた場合は、ここでパイプラインアカウントに戻す（-c env なしの synth は
#    pipeline モードで走り、認証情報のアカウントにパイプラインが 1 つも無ければ落ちる）
#    cdk synth で context lookup（AZ・CloudFront プレフィックスリスト）を解決して cdk.context.json を生成。
#    synth は認証情報のアカウントのパイプラインの Stage しか作らないので、パイプラインをアカウントごとに
#    分けたら、パイプラインのアカウントごとに認証情報を切り替えて synth する
npx cdk synth >/dev/null
git add infra/config/environments.ts infra/cdk.context.json && git commit -m "chore: env config"

# 6. パイプラインのスタックを環境ごとに初回手動デプロイ（そのパイプラインのアカウントの認証情報で、
#    その環境のブランチをチェックアウトして実行する。スタックは環境ごとに 1 つ、ADR-074）
npx cdk deploy KukanPipeline-Dev
npx cdk deploy KukanPipeline-Prd

# 7. 以降は対象ブランチへの push で自動デプロイ（パイプライン定義の変更も自己変異で反映）
```

**パイプラインと承認**: パイプラインは環境ごとに 1 本（`kukan-<env>`、`infra/lib/stacks/pipeline-stack.ts`）で、
その環境の `deployBranch` への push で動き、その環境の Stage だけをデプロイする。手動承認のステップは無い。
本番に入る版はリリース（`develop` → `main` の ff とタグ、ADR-035）で決まり、これが本番への承認にあたる。
それ以上に止めたいときは、CodePipeline のステージ間の遷移を無効にする（コンソールの操作。通知は出ない）か、
フォークでパイプラインに `ManualApprovalStep` を足す。

**パイプラインを置くアカウント**: パイプラインのスタックは環境ごとに 1 つ（`KukanPipeline-<Env>`）で、
それぞれの self-mutation は自分のスタックだけを更新する（ADR-074）。dev と prd が同じアカウントなら、
そこに置けばよい。アカウントを分けるなら、**各環境のパイプラインをその環境のアカウントに置く**か
（環境のエントリに、そのアカウントで作った接続の `connectionArn`）、**CI/CD 専用アカウントにまとめる**
（トップレベルの `connectionArn` を専用アカウントの接続に）。全環境を prd のアカウントにまとめると、dev 用パイプラインの synth
（未リリースの `develop` のコード）が本番アカウントの CodeBuild で走り、dev のアカウントにまとめると、
dev が prd へのデプロイ権限の起点になるので避ける。デプロイ先と違うアカウントのパイプラインには
成果物の KMS 鍵（`crossAccountKeys`）が付く（1 本あたり月 1 ドル程度）。

スタックを分けて防げるのは、ほかの環境のパイプラインの**意図しない**上書きまでである。同じアカウントの
パイプラインは同じ bootstrap のデプロイ用ロールを使うので、develop に push できる人が self-mutation の
コマンドを変えれば、prd のパイプラインのスタックも書き換えられる。CI/CD 専用アカウントに全環境を
まとめた場合も同じである。これを断つには、**prd のパイプラインを dev のパイプラインと共有しないアカウント**
（prd のアカウント、または prd 専用の CI/CD アカウント）に置く。

**パイプラインを別のアカウントへ移す**（例：prd のパイプラインをアカウント A から B へ）:

1. B でコンソールから CodeConnections の接続を作り（GitHub App を承認）、B を bootstrap する
   （デプロイ先が B 以外なら、デプロイ先は B を `--trust` して bootstrap し直す）
2. `environments.ts` の prd のエントリに B の接続の `connectionArn` を書いてコミットする
3. A の認証情報で古いパイプラインのスタックを削除する（A の synth は prd を外すので自動では消えない）:
   `aws cloudformation delete-stack --stack-name KukanPipeline-Prd`
4. B の認証情報で、prd のブランチから `npx cdk deploy KukanPipeline-Prd`。`cdk.context.json` を作る
   synth も B の認証情報で一度行う。以降の更新は、push を受けたパイプラインが B の中で self-mutation する

> [!IMPORTANT]
> **CDK Pipelines は cross-region 参照と非互換。** カスタムドメイン/WAF（us-east-1）を使う env は、
> 手順4で cert/WAF を一度作成し、ARN を `certificateArn` / `webAclArn` に設定すること。
> 未設定のまま us-east-1 リソースが必要な env を pipeline に含めると、synth が
> 「`KukanGlobalStack` を standalone で作成して ARN を設定せよ」という明示エラーで停止する。
> WAF が不要なら `enableWaf: false`。

> [!NOTE]
> **synth に必要なファイル**（CodeBuild が git ソースから synth するため）。どちらも gitignore せず、
> upstream はコミットしない（フォークがコミット）:
>
> - **`environments.ts`（env 定義）= pipeline synth に必須**。フォークが必ずコミットする（upstream は
>   `environments.example.ts` のみ）。connection ARN / account ID が載るが秘密情報ではない
>   （`BETTER_AUTH_SECRET` 等は CDK 生成の Secrets）。
> - **`cdk.context.json`（AZ・CloudFront プレフィックスリストの lookup キャッシュ、`PrefixList.fromLookup`）
>   = 再現性のためフォークがコミット推奨**。未コミットでも synth ロールの lookup ロール
>   （`cdk-*-lookup-role-*`、`sts:AssumeRole`）でライブ解決されるが、その分非決定的。
>
> 秘匿したいフォークのみ、これらを gitignore して別途供給する運用も可。

> [!IMPORTANT]
> CodeConnections の GitHub App 承認はコンソールでの一度きりの手動操作で、完全な IaC 化はできない（Connection ARN のみコードで参照）。

### 環境ごとのパイプラインのスタックへの移行（ADR-074）

パイプラインのスタックが 1 つ（`KukanPipeline`）だった版からデプロイしているフォーク向け。
パイプライン名 `kukan-<env>` と CodeBuild のプロジェクト名 `kukan-<env>-selfupdate` は固定の物理名で、
古いスタックと新しいスタックに同時には存在できないため、古いスタックを先に削除する。
アプリのスタック（`<Env>-KukanStack`、`<Env>-KukanSharedStack` など）は別の CloudFormation スタックなので
削除されず、名前もテンプレートも変わらない。

新しいコードが届いたブランチに push すると、古いパイプラインは synth か self-mutation で失敗し、
デプロイには進まない。移行が済むまでその環境は自動デプロイされない。急ぐときは修飾パスで手動デプロイする
（`npx cdk deploy 'KukanPipeline/<Env>/<Stack>'`、`-c env` なし）。

```bash
# 1. 古いスタックを削除（パイプラインのアカウントの認証情報で。新しいコードの app には
#    KukanPipeline スタックが無いので cdk destroy では選べない）
aws cloudformation delete-stack --stack-name KukanPipeline
aws cloudformation wait stack-delete-complete --stack-name KukanPipeline
#    パイプラインと違うリージョンの環境があれば、そのリージョンのサポートスタックも削除
aws cloudformation delete-stack --stack-name KukanPipeline-support-<region> --region <region>

# 2. 環境ごとに、新しいコードを含むその環境のブランチで、パイプラインのスタックをデプロイ
#    （作成直後にブランチの先頭で一度走る。新しいコードがまだ届いていないブランチは、届いてから）
git switch develop && cd infra && npx cdk deploy KukanPipeline-Dev
```

3. `deployNotification` の環境：Slack の webhook を入れたシークレットは古いスタックと一緒に削除される。
   新しいスタックの出力に出るシークレットに URL を貼り直す（後述「デプロイ通知（Slack）」）
4. 片付け：古いスタックの成果物のバケットと、サポートスタックのレプリケーションのバケット、通知の Lambda の
   ロググループは残る（DeletionPolicy が Retain）。中身を空にしてから手で削除する。別アカウントへ配る
   パイプラインの KMS 鍵は、CloudFormation が削除を予約する

### デプロイ通知（Slack）

環境に `deployNotification: true` を置くと、その環境のパイプライン実行の成否が Slack に流れる。
省略した環境には通知用のリソースがひとつも作られない（トピックも関数もルールも作らない）。

仕組みは CodeStar Notifications → SNS → Lambda → Slack incoming webhook。AWS Chatbot は
ワークスペースの OAuth 承認がコンソール手動操作になるため採らない。

**Webhook URL の入手**（Slack 側の操作）:

1. <https://api.slack.com/apps> で **Create New App** →「From scratch」→ 通知先ワークスペースを選ぶ
2. **Incoming Webhooks** を On にし、**Add New Webhook to Workspace** で投稿先チャンネルを選ぶ
3. 発行された `https://hooks.slack.com/services/...` をコピーする

**格納先**: 箱はスタックが作る。`deployNotification: true` でデプロイすると、シークレットの ARN が
パイプラインのスタック（`KukanPipeline-<Env>`）の出力（`NotifySlackWebhookSecretArn`）に出るので、そこへ一度貼る:

```bash
aws secretsmanager put-secret-value --secret-id <出力の ARN> --secret-string 'https://hooks.slack.com/services/...'
```

貼るまでの間、関数は「まだ設定されていない」とログに書いて何もしない（デプロイは失敗しない）。
シークレットは生成値で作るため、CloudFormation は作成後に中身を書き換えない
（リテラルの置き値にすると、次のデプロイで本物の URL を上書きしてしまう）。

**通知の内容**: 成否、デプロイしたコミットの件名と短縮 SHA、更新したサイト、版とそのリリースノートへの
リンク（ADR-035）、パイプライン実行のコンソールリンク。

コミットのメッセージは CodePipeline の `revisionSummary` から読む。CodeConnections のソースでは、これは
メッセージそのものではなく `{"ProviderType":"GitHub","CommitMessage":"…"}` という JSON の文字列なので、
`CommitMessage` を取り出してから 1 行目を件名にする。JSON として読めない値は、メッセージそのものとして扱う。

リリースノートへのリンクは、件名だけでなく、メッセージのどの行でも行頭に `chore(release): vX.Y.Z` が
あれば付ける。フォークがデプロイするのは多くの場合自分の PR のマージコミットで、件名は
`Merge pull request #…`、3 行目に PR のタイトルが入る。upstream の版を取り込む PR のタイトルを
`chore(release): vX.Y.Z` で始めれば、その版のリリースノートへのリンクが付く。

メッセージに版が無いときは、synth のときにルートの `package.json` から読んだ `version` を、関数の環境変数
`KUKAN_VERSION` で渡して出す。パイプラインはサイトをデプロイする前に自分のスタックを更新するので、通知の
時点の関数は、その実行がビルドしたコミットの版を持っている。例外は実行が重なったとき — 版は実行ごとではなく
関数に 1 つなので、サイトをデプロイしている実行の後ろで次の実行が自分のスタックを更新すると、先の実行の通知に
後の版が出る。そのときは通知の短縮 SHA で確かめる。`package.json` の版はリリースでしか上がらないので、
リリースの間のデプロイには直前のリリースの版が出る。

サイト名は `domainName` を設定したサイトだけそのサイトへのリンクになる。設定していないサイトは
名前だけ出る — CloudFront のドメインはステージ側のスタックが決めるため、パイプラインスタックからは
参照できない（CDK Pipelines はステージを別のデプロイとして流す）。
`sites` を持たない環境は、全部入りの `KukanStack` を環境名で表示する。

サイトの対応表は Lambda の環境変数（合計 4 KB、引き上げ不可）に載るため、サイト名とドメインが
長いと入りきらない。その場合は合成時に必要バイト数を添えて停止する。

> [!NOTE]
> サイト一覧は「Deploy アクションが**走った**スタック」であって、実際に変更があったスタックではない。
> テンプレートに差がないデプロイも CodePipeline は成功として記録し、差の有無を報告しないため。

> [!NOTE]
> **アカウントで最初に作る通知ルールは一度失敗することがある。** CodeStar Notifications は
> CloudWatch Events の managed rule を作るためにサービスリンクロール
> （`AWSServiceRoleForCodeStarNotifications`）を必要とし、そのロールは最初の作成試行で作られる。
> 完了まで最大 15 分かかり、その間の作成は `ConfigurationException` で失敗する
> （CloudFormation には `Invalid request provided: AWS::CodeStarNotifications::NotificationRule`
> として出る）。設定は正しいので、15 分ほど待ってデプロイし直せば通る。

> [!WARNING]
> **一度有効にした後に `deployNotification` を外すと、貼った webhook URL ごと消える。**
> スタックから消えたリソースは CloudFormation が削除するため、シークレットも削除される
> （CDK の `Secret` は `RemovalPolicy.DESTROY` が既定）。Secrets Manager の復旧期間（既定 30 日）
> 内なら復元できるが、もう一度有効にすると別名のシークレットが作られるので、URL は貼り直しになる。

## 関連ファイル

- CDK: `infra/` ディレクトリ全体
- 環境定義: `infra/config/environments.ts`（フォークがコミット）, `infra/config/environments.example.ts`
- CI/CD: `infra/lib/stacks/pipeline-stack.ts`, `infra/lib/stacks/kukan-stage.ts`
- デプロイ通知: `infra/lib/constructs/deploy-notification.ts`, `infra/lib/lambda/deploy-notification/`
- Dockerfile: `Dockerfile`, `.dockerignore`
- Worker ヘルスチェック: `apps/worker/src/index.ts`
- Web ヘルスチェック: `apps/web/src/app/api/health/route.ts`
- ジョブキュー: `packages/queue/src/postgres.ts`（ADR-058）
- ADR: `docs/adr/jp/020-ecs-fargate-alb-migration.md`, `docs/adr/jp/030-cdk-pipelines-deploy.md`, `docs/adr/jp/031-multi-environment-deploy.md`

## オンプレミス Docker Compose デプロイ

AWS を使わないオンプレミス・閉域網（LGWAN 等）向けの本番デプロイ。
同一の Dockerfile を共有し、Docker Compose profiles で開発用と本番用を切り替える。

### アーキテクチャ

```
Client ─→ Caddy (:80/:443) ─→ web (:3000)
                                    │
                         ┌──────────┤
                         ▼          ▼
                     postgres   opensearch
                         ▲          ▲
                         │          │
                      worker ──→ minio（S3 互換、pgsty/silo）
```

### プロファイル設計

| コマンド                              | 起動サービス                                                                                                 |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `docker compose up -d`                | インフラのみ（開発用。`compose.override.dev.sample.yml` をコピーした `compose.override.yml` がポートを開く） |
| `docker compose --profile prod up -d` | フルスタック本番（web + worker + caddy）                                                                     |

### 設定ファイル

| ファイル            | 用途                                                 |
| ------------------- | ---------------------------------------------------- |
| `compose.yml`       | 統一 Compose ファイル（profiles で切替）             |
| `docker/Caddyfile`  | リバースプロキシ設定（TLS, IP 制限等をカスタマイズ） |
| `.env.prod`         | 本番環境変数オーバーライド（gitignore 対象）         |
| `.env.prod.example` | 本番環境変数テンプレート                             |

### 環境変数

本番 Compose では `.env`（開発デフォルト）+ `.env.prod`（本番オーバーライド）を `--env-file` で重ね合わせ。
`.env.prod` には Docker 内部エンドポイント（`http://minio:9000` 等）が含まれ、`.env` の `localhost` 値を上書きする。

ユーザーが設定すべき値:

| 変数                  | 必須 | 説明                                                                                 |
| --------------------- | ---- | ------------------------------------------------------------------------------------ |
| `BETTER_AUTH_URL`     | Yes  | 公開 URL（例: `https://catalog.example.com`）                                        |
| `BETTER_AUTH_SECRET`  | Yes  | 認証セッション秘密鍵（32 文字以上）                                                  |
| `POSTGRES_PASSWORD`   | Yes  | 同梱の PostgreSQL のパスワード                                                       |
| `MINIO_ROOT_PASSWORD` | Yes  | 同梱の MinIO のパスワード                                                            |
| `LOG_LEVEL`           | No   | pino ログレベル（`trace`/`debug`/`info`/`warn`/`error`/`fatal`、デフォルト: `info`） |

その他すべてのオプションは `.env.prod.example` を参照。

### セキュリティ考慮事項

- **TLS 終端**: Caddyfile で設定。Let's Encrypt 自動証明書またはカスタム証明書に対応。
- **IP 制限**: Caddyfile の `remote_ip` マッチャーで設定可能。
- **サインインの回数制限**: 回数は DB の `rate_limit` 表に置き、クライアントの IP は `CLIENT_IP_HEADER`（既定 `x-forwarded-for`、Caddy が付ける）から取る。AWS では CDK が CloudFront の viewer-request 関数が上書きする `x-kukan-client-ip` を指定する（閲覧者が偽れない）。
- **ポート公開**: `compose.yml` がホストに開くのは Caddy だけ（開発用の `sso` プロファイルを除く）。インフラサービスのポートと OpenSearch Dashboards は、開発用の `compose.override.dev.sample.yml` にある。
- **パスワード管理**: `.env.prod` は `.gitignore` 対象。PostgreSQL と MinIO の既定のパスワードのままでは、本番の web と worker は起動しない（`packages/shared/src/env.ts`。接続先が localhost のときは、開発用のサービスに本番ビルドをつなぐ E2E のために許す）。
- **DB SSL**: `POSTGRES_SSLMODE` で指定する。`verify-full` は暗号化に加えてサーバーの証明書（発行元とホスト名）を検証し、`require` は暗号化だけで証明書を検証しない。AWS（RDS/Aurora PG16+）は SSL 必須のため、CDK が `verify-full` を設定し、サーバーの証明書の CA を `rdsCaCertificate`（既定 `rds-ca-rsa2048-g1`、全リージョンで使える）で固定する。検証に使う CA の束はイメージの `/etc/ssl/rds-ca.crt` にあり、CDK が `POSTGRES_SSLROOTCERT` でそこを指す（商用パーティションの全リージョン共通の束。ビルド時に checksum 付きで取得し、AWS が束を差し替えるとビルドが落ちる）。GovCloud・中国は束の配布元が別で、この束では検証できない（未対応）。既存の環境で、インスタンスの今の CA が `rdsCaCertificate` と違うと、デプロイで CA が切り替わり DB が再起動する。オンプレで独自 CA の PostgreSQL に `verify-full` でつなぐときは、CA のファイルを web と worker にマウントし `POSTGRES_SSLROOTCERT` で指す（compose.yml の `volumes` の例）。オンプレは postgres:16-alpine が SSL 非対応のためデフォルト `disable`。
- **ALB 直アクセス防止**: AWS では CloudFront VPC Origin により ALB は internal（パブリック IP なし）。オンプレミスでは Caddy がリバースプロキシとして前面に立つ。

### デプロイ手順

```bash
# 1. 環境変数を設定
cp .env.prod.example .env.prod
# .env.prod を編集

# 2. ビルド＆起動
#    更新の場合、マイグレーションが旧イメージと両立しないバージョンでは先に down する
#    （「旧バージョンへ戻せないマイグレーション」を参照）
docker compose --env-file .env --env-file .env.prod --profile prod up -d --build

# 3. 初期ユーザー登録（初回のみ）
#    ブラウザでサインアップページを開いて登録する。ユーザーが1人もいない間は
#    自己登録が有効で、最初の登録者が自動的に sysadmin になる（ADR-038）。
#    ヘッドレスで作成する場合: pnpm db:create-user --email ... --role sysadmin
#    （パスワードは入力を求められる。端末がなければ環境変数 KUKAN_USER_PASSWORD）

# 4. 動作確認
curl http://localhost/api/health
```

### 関連ファイル

- Dockerfile: `Dockerfile`（マルチターゲット、変更不要）
- Compose: `compose.yml`
- Caddy: `docker/Caddyfile`
- 環境変数テンプレート: `.env.prod.example`

## アクセス統計（GA4 連携）

インターネット公開環境向けのアクセス統計機能。GA4 を計測基盤とし、KUKAN 自体には計測ロジックを持たない。
LGWAN 等の閉域網では `brandConfig.gaMeasurementId` 未設定（デフォルト）により自動的に無効化される。

設計判断の詳細: `docs/adr/jp/024-ga4-access-analytics.md`

### 4a: gtag.js 条件埋め込み

`brandConfig.gaMeasurementId`（`brand-config.ts`）で制御。`null`（デフォルト）の場合は gtag.js をロードしない。フォーク側が Measurement ID を直接記述する（ADR-023 の方針に準拠、環境変数は介さない）。

**計測対象:**

| 計測項目             | 方式                          | 追加コード                       |
| -------------------- | ----------------------------- | -------------------------------- |
| ページビュー         | GA4 自動計測                  | なし                             |
| ファイルダウンロード | カスタムイベント              | `DownloadButton` の `onClick`    |
| サイト内検索         | Enhanced Measurement 自動検出 | なし（`?q=` パラメータから自動） |

**実装対象ファイル:**

| ファイル                                      | 変更内容                                         |
| --------------------------------------------- | ------------------------------------------------ |
| `apps/web/src/types/brand.ts`                 | `gaMeasurementId?: string \| null` 追加          |
| `apps/web/src/brand/brand-config.ts`          | `gaMeasurementId: null` をデフォルト値として追加 |
| `apps/web/src/app/layout.tsx`                 | `<Script>` で gtag.js 条件埋め込み               |
| `apps/web/src/components/download-button.tsx` | `onClick` でカスタムイベント送信                 |

**ダウンロードイベント:**

```typescript
gtag('event', 'file_download', {
  file_name: displayFilename,
  link_url: href,
  dataset_name: datasetNameOrId,
  resource_id: resourceId,
  format: format,
})
```

### 4b: 管理画面の統計ダッシュボード

GA4 Data API からデータを取得し、管理画面（sysadmin 限定）に統計ランキングを表示する。

**環境変数:**

| 環境変数           | 用途                                   | 未設定時                   |
| ------------------ | -------------------------------------- | -------------------------- |
| `GA4_PROPERTY_ID`  | GA4 プロパティ ID                      | 統計ページに設定案内を表示 |
| `GA4_CLIENT_EMAIL` | サービスアカウントのメールアドレス     | 同上                       |
| `GA4_PRIVATE_KEY`  | サービスアカウントの秘密鍵（PEM 形式） | 同上                       |

**統計ページ:**

| ランキング             | 説明                                        |
| ---------------------- | ------------------------------------------- |
| データセット閲覧数     | `/dataset/{name}` のページビュー            |
| リソース閲覧数         | `/dataset/.../resource/{id}` のページビュー |
| リソースダウンロード数 | `file_download` カスタムイベント            |
| 検索キーワード         | Enhanced Measurement のサイト内検索         |

**UI 機能:**

- 期間指定: プリセット（7 日 / 30 日 / 90 日 / 1 年）+ カレンダー自由選択
- ランキング: ページネーション付き
- 未設定時: メニュー表示あり、ページ内に GA4 セットアップ手順の案内を表示

**データ取得:**

- GA4 Data API をリアルタイム呼び出し + lru-cache（TTL 1 時間）
- `@google-analytics/data` Node.js クライアント使用
- サービスアカウント認証

**実装対象ファイル:**

| ファイル                                                     | 内容                                        |
| ------------------------------------------------------------ | ------------------------------------------- |
| `packages/api/src/services/analytics-service.ts`             | GA4 Data API 呼び出し + キャッシュ          |
| `packages/api/src/routes/admin.ts`                           | `GET /admin/analytics/*` エンドポイント追加 |
| `apps/web/src/app/dashboard/admin/analytics/page.tsx`        | 統計ダッシュボードページ                    |
| `apps/web/src/components/analytics/analytics-ranking.tsx`    | ランキング表示コンポーネント                |
| `apps/web/src/components/analytics/analytics-date-range.tsx` | 期間選択コンポーネント                      |

### 関連ファイル（アクセス統計）

- ADR: `docs/adr/jp/024-ga4-access-analytics.md`
- ダウンロードボタン: `apps/web/src/components/download-button.tsx`
- ブランド設定: `apps/web/src/brand/brand-config.ts`（ADR-023）
