# KUKAN マルチサイト Compose テンプレート(ADR-041)

1 台のホスト(またはオンプレ環境)で複数の KUKAN サイトを運用するための
opt-in テンプレート集。AWS 版(SharedStack / SiteStack)と同じ
「時間課金の箱は共有・データと名前空間はサイト別」モデルを Docker Compose で構成する。

通常のシングルサイト運用はリポジトリルートの `compose.yml` をそのまま使う。
本ディレクトリのファイルは**コピーして編集する前提のテンプレート**であり、
`compose.yml` とは独立している(サービス設定を変更する際は両方を見直すこと)。

## 構成

```
共有スタック(1 回起動): postgres / minio / opensearch / ollama / caddy
                          └ ネットワーク kukan-shared(attachable)
サイトスタック × N       : web-<site> / worker-<site>(kukan-shared に join)
```

- 分離の実体は AWS 版と同一: サイト別 DB + 専用ロール(`kukan_<site>`)、
  OpenSearch インデックス prefix(`kukan-<site>-search`)、S3 バケット。
  ジョブキューはサイトの DB の中にある(ADR-058)
- エッジは Caddy 1 本のバーチャルホスト(`Caddyfile`)

## セットアップ手順

### 1. 共有スタックの起動

```bash
# サイト一覧に合わせて事前に編集するもの:
#   - Caddyfile        … サイトごとの vhost
#   - S3_BUCKETS       … サイトごとのバケット名(スペース区切り)

# 設定ファイルを作る(1 回だけ。パスワードは生成する)
(umask 077; cat > docker/multi-site/.env <<EOF
POSTGRES_VERSION=18
POSTGRES_PASSWORD=$(openssl rand -hex 24)
MINIO_ROOT_PASSWORD=$(openssl rand -hex 24)
S3_BUCKETS="kukan-citya kukan-cityb"
EOF
)
docker compose -f docker/multi-site/compose.shared.yml up -d
```

`POSTGRES_PASSWORD` は全サイトの DB に届く superuser、`MINIO_ROOT_PASSWORD` は全サイトの
ファイルに届く管理者のパスワード。どちらも必須で、無ければ起動しない。

PostgreSQL の版は `POSTGRES_VERSION` で選ぶ(必須。この設定ができる前に作った DB は 16、
新しく作るなら 18 を推奨する)。
イメージとボリュームは
リポジトリルートの `compose.postgres.yml` にあり、`compose.shared.yml` が相対パスで参照する
(テンプレートを別の場所へコピーしたときはパスも直す)。既存の 16 の DB を 18 に移すときは、
各サイトの web と worker を止めてから、
`scripts/upgrade-postgres.sh -f docker/multi-site/compose.shared.yml` を実行する。
全サイトの DB とロールを 18 のボリュームに移し、`docker/multi-site/.env` に
`POSTGRES_VERSION=18` を書き込む(16 のボリュームはそのまま残る)。

ローカル AI(Ollama)を使う場合は、**共有スタックの `docker/multi-site/.env` にも** AI 設定を書く
(モデルの取得は共有側の `ollama-init` が行うため。サイト env の `AI_TYPE` は
アプリの利用設定であり、モデル取得はトリガーしない):

```bash
AI_TYPE=ollama
AI_EMBEDDING_MODEL=bge-m3
AI_COMPLETION_MODELS=gemma4:e4b
```

AI による説明（ADR-053）はサイト単位の設定で、サイト env の `AI_SUMMARY_MODEL` に
共有側で取得済みのモデルを書いたサイトだけが生成する。

登録したファイルのウイルス検査（ADR-088）を使う場合は、共有スタックを `--profile clamav` 付きで
起動し、使うサイトの env に `MALWARE_SCANNER=clamav` を書く。ClamAV は全サイトで 1 つを共有する:

```bash
docker compose -f docker/multi-site/compose.shared.yml --profile clamav up -d
```

検査を使うサイトでは、共有の ClamAV を外部 URL の取得先から自動で除く。**使わないサイトの env には
`FETCH_DENY_HOSTS=clamav` を書く**（ほかのホストもあればカンマで区切る）。ClamAV を起動していないときは書かない。
名前を引けないホストがあると、社内のアドレスをすべて断るため。

閉域網での定義ファイルの更新は、システム管理者ガイドの「ウイルスの定義ファイルの更新」と同じ手順で行う。設定は
`docker/multi-site/.env` に書き、コンテナの名前は `kukan-shared-clamav` に読み替える。

### 2. サイト DB とロールの作成(サイトごとに 1 回)

パスワードは URL セーフな `openssl rand -hex 24` を推奨(`DATABASE_URL` は
文字列連結で組み立てられるため、記号入りパスワードは接続を壊し得る)。
値は psql 変数として渡す — SQL 側で安全に引用されるため、sed 置換のような
エスケープ事故が起きない。

```bash
docker exec -i kukan-shared-postgres psql -U kukan -d postgres \
  -v db=kukan_citya -v password='<生成したパスワード>' \
  -f - < docker/multi-site/init-site-db.sql.example
```

### 3. サイトスタックの起動(サイトごと)

```bash
cp docker/multi-site/sites/citya.env.example docker/multi-site/sites/citya.env
chmod 600 docker/multi-site/sites/citya.env
# SITE / SITE_URL / SITE_DB_PASSWORD / S3_SECRET_KEY / SITE_AUTH_SECRET を編集
# (S3_SECRET_KEY は docker/multi-site/.env の MINIO_ROOT_PASSWORD と同じ値)

docker compose -f docker/multi-site/compose.site.yml \
  --env-file docker/multi-site/sites/citya.env -p kukan-citya up -d --build
```

初回起動時に各サイトの web/worker が自分の DB へマイグレーションを実行する
(advisory lock 付き、シングルサイトと同じ仕組み)。共有スタック側の起動が
完了していない間はヘルスチェック失敗で再起動を繰り返し、揃い次第安定する
(プロジェクトをまたぐ `depends_on` は使えないため)。

### 4. サイトの追加

1. `docker/multi-site/.env` の `S3_BUCKETS` に追加して `minio-init` を再実行(`up -d` で再走する)
2. `Caddyfile` に vhost を追記 → `docker exec kukan-shared-caddy caddy reload -c /etc/caddy/Caddyfile`
3. 手順 2〜3 を新サイトで実行

### 既定のパスワードで動いている環境を新しい版へ上げるとき

`POSTGRES_PASSWORD` と `MINIO_ROOT_PASSWORD` は、以前は既定値(`kukan`・`minioadmin`)で
起動できた。既定値のまま使っている環境は、次の順で変えてから上げる。

1. 新しいパスワードを 2 つ作る(`openssl rand -hex 24` を 2 回)
2. 共有スタックの DB で、superuser のパスワードを変える(1 つ目を 2 回入れる)

   ```bash
   docker exec -it kukan-shared-postgres psql -U kukan -d postgres -c '\password'
   ```

3. `docker/multi-site/.env` に `POSTGRES_PASSWORD`(1 つ目)と `MINIO_ROOT_PASSWORD`(2 つ目)、
   これまで起動時に渡していた `POSTGRES_VERSION`・`S3_BUCKETS` なども書く
4. 各サイトの env に `S3_SECRET_KEY`(2 つ目)を書く
5. 共有スタックを `up -d` し、続けて各サイトを `up -d --build` する。その間、サイトはファイルを
   読み書きできない

### バックアップ

全サイトの DB とファイルをまとめて取る(root で定期的に実行する)。復元の手順は管理者ガイドの
「バックアップと復元」(https://kukan.dev/ja/system-admin-guide/backup-restore/)にある。

```bash
BACKUP_DIR=/srv/kukan-backup scripts/backup.sh -f docker/multi-site/compose.shared.yml
```

## セキュリティ境界(重要)

この構成は**同一運用主体が全サイトを運用する前提**であり、サイト間の
ハードなマルチテナント境界ではない(ADR-041 のトレードオフに明記):

- **資格情報レベルで分離されるのは PostgreSQL のみ**(サイト別ロール +
  `REVOKE CONNECT`)。他サイトの DB には接続できない。ジョブキューも DB の中に
  あるので同様に分離される。worker への通知(`/wake`)はサイトの
  `SITE_AUTH_SECRET` から導いたトークンで認証する
- **MinIO / OpenSearch は共有資格情報・認証なし**で、バケット名・
  インデックス prefix は命名規約にすぎない。サイトのコンテナが
  侵害された場合、他サイトのオブジェクト・インデックスへ到達できる
- 信頼できない相手にサイトを提供する用途には使わないこと。その要件が出た
  場合の強化パスは、MinIO のサイト別ユーザー + バケットポリシー
  (`mc admin user add` / `mc admin policy attach`)、OpenSearch security
  plugin の有効化等 — もしくは AWS 版(SG + IAM)や
  完全分離(ADR-041 選択肢 A)を検討する

## キャパシティ計画

- **OpenSearch ヒープ**(`OPENSEARCH_JAVA_OPTS`、既定 2g)が実質的なサイト数上限を
  決める。全サイトのインデックスが 1 JVM を共有するため、サイト追加に合わせて
  ヒープとホストメモリを増やす
- PostgreSQL の接続数はサイト数 ×(web/worker プール)で線形に増える
  (`WEB_DB_POOL_MAX` / `WORKER_DB_POOL_MAX` で調整、既定 5 / 5)。1 サイトあたり
  「web プール + worker プール」。worker が同時に流すジョブ数は `WORKER_CONCURRENCY`(既定は
  worker プール − 2、最大 4)

## サイトの削除(パージ)

```bash
# web/worker の停止・削除(起動したときと同じファイルと env を指定する)
docker compose -f docker/multi-site/compose.site.yml \
  --env-file docker/multi-site/sites/<site>.env -p kukan-<site> down
docker exec -i kukan-shared-postgres psql -U kukan -d postgres \
  -c 'DROP DATABASE kukan_<site>' -c 'DROP ROLE kukan_<site>'
# MinIO バケット・OpenSearch インデックス(kukan-<site>-search)・
# Caddyfile / S3_BUCKETS のエントリも忘れずに削除する
```
