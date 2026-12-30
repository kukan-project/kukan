# 開発の落とし穴

知らないと時間を失う挙動と、その避け方。過去に実際に踏んだものと、そこから決めた書き方を載せる。
手順は[開発フロー](development-flow.md)、テストとマイグレーションの決まりは `CONTRIBUTING.md`、
言葉の決まりは[日本語の用語](writing-style.md)、ライブラリへのパッチは[パッチの一覧](patches.md)にある。

項目を足すときは「何が起きるか」と「どうするか」だけを書く。直って起きなくなったら、項目ごと消す。

## 1. `pnpm dev`

- **worker が落ちたまま残ることがある。** 起動時に `packages/*` の `tsc --watch` が `dist` を書き直している最中に
  worker がそれを読むと、`does not provide an export named …` で止まる。`tsx watch` は監視するファイルが
  変わるまで起動し直さない。`curl localhost:8080/health` が返らなければ、`touch apps/worker/src/index.ts` で起動し直す
- **ブランチを切り替えると、`packages/*/dist` が前のブランチのまま残ることがある。** `packages/` の中身が違う
  ブランチへ切り替えたら、`pnpm --filter <パッケージ> build` をしてから画面を信用する
- **手元のストレージは http の MinIO で、認証情報も固定。** 本番の S3 との差（https の証明書、一時認証情報の失効）で
  起きる不具合は、手元でも E2E でも出ない。DuckDB の設定やストレージへの接続を変えたら、https と一時認証情報で
  どうなるかを別に確かめる

## 2. 整形

- **文書は `pnpm exec prettier --check <ファイル>` でも確かめる。** `pnpm format` の後に差分が残り、CI で落ちたことがある
- **リポジトリの外に作った worktree のファイルを絶対パスで調べると、設定が効かない。** Prettier は設定をファイルの
  位置から上へ探すので、`.prettierrc` が見つからず既定の設定で合格になる。worktree はリポジトリの中
  （`.claude/worktrees/`）に作り、その中で実行する

## 3. テスト

- **`beforeEach(() => mock.mockReset())` と書かない。** `mockReset()` はモック自身を返し、Vitest は `beforeEach` が
  返した関数を後片付けとして呼ぶ。テストの後にモックが 1 回余計に動く。`beforeEach(() => { mock.mockReset() })` と
  波括弧で包む
- **統合テストが一斉に `source database "kukan_test_template" is being accessed by other users` で落ちたら、
  自分の変更より先に接続を疑う。** テストの DB はテンプレートの写しで、テンプレートへの接続が 1 本でもあると作れない

  ```sql
  SELECT pid, datname, backend_start, query FROM pg_stat_activity WHERE datname LIKE 'kukan_test%';
  ```

- **全件のテストが終わりぎわに数分止まるときは、`DROP DATABASE` がチェックポイントを待っている。** PostgreSQL の
  ログの `checkpoint complete` の行で、同期したファイルの数を見る
- **worktree から `docker compose` を実行する前に、本体の `.env` と `compose.override.yml` を写す。** どちらも git の
  管理外で worktree には無い。コンテナは本体と共用なので、違う設定で `up` や `run` をすると、本体が使っている
  コンテナが、ポートの無い形などに作り直される
- **SQLite のロックは別のプロセスから取る。** POSIX のロックはプロセス単位なので、テストと同じプロセスで取っても
  DuckDB は待たされず、競合の再現にならない

## 4. 検証の作業

人にも起きるが、AI エージェントがとくに踏みやすいもの。

- **一時的に外した修正を `git checkout <ファイル>` で戻さない。** テストが本当に落ちるかを見るために修正を外した
  とき、修正がまだコミットされていなければ、一緒に消える。外す前にファイルを写しておき、写しから戻す
- **`pkill -f <名前>` を使わない。** 自分のシェルのコマンドラインにも一致し、実行中のシェルごと止まる。
  起動したときに `$!` を控えるか、`ps` で番号を調べて `kill <番号>` にする
- **計測を別のエージェントに頼むときは、使い捨ての DB を作らせる。** 手近な `kukan_test_template` に対して回し、
  残った接続がほかの統合テストをすべて落としたことがある
- **PR のレビューコメントは全ページ取る。** `gh api --paginate repos/<所有者>/<リポジトリ>/pulls/<番号>/comments`。
  既定では 30 件までしか返らない。行番号の無い（古い差分への）コメントもあるので、`in_reply_to_id` で返信の無い
  ものを洗い出す

## 5. 検索の品質を測るとき

`pnpm eval:search` の数値を、ある変更の効果だと言うための条件。根拠と実測は
[ADR-034](adr/jp/034-metadata-vector-search.md) の「測定器の注意」にある。

- 変えるのは 1 つだけにする
- 比べる索引は、どちらも `_reindex` の後にそろえる
- AI の抄録を作り直した前後の数値は比べない
- 問いの種類ごとの、3 ポイント未満の差は、差と言わない
- 応答時間は、同じ検索語で比べる。全体の平均は、来た検索語の違いで動く

## 6. DuckLake へのクエリ

`duckdb_*()`・`information_schema`・`SHOW` を使わず、`ducklake_table_info` のように 1 つのカタログだけを読む関数を使う。
条件で絞っても、つながっているほかのリソースのカタログまで読み、書き込みとぶつかる（理由は
[ADR-067](adr/jp/067-per-resource-lake-catalog.md)）。

## 7. イメージとデプロイ

- **worker に、OS ごとのバイナリを持つ依存を足すときは、`Dockerfile` も直す。** worker のイメージは optional な依存を
  落とすので、バイナリを写し戻す行が要る（`worker-deps` の段のコメント）。`docker build --target worker` で
  作ったイメージの中で、足したパッケージを `import` できることまで確かめる
- **`.dockerignore` の否定（`!…`）はルート直下のファイルだけに使う。** `!**/…` と書くと `infra` のテストが何十倍も遅くなる
  （理由はファイルのコメント）
- **CDK の bootstrap のテンプレートは書き換えない。** 運用する人の手順が増える。bootstrap が作ったリソースに設定を
  足したいときは、アプリ側のスタックのカスタムリソース（`AwsCustomResource`）でできないかを先に考える
- **`pnpm install` が `ERR_PNPM_UNUSED_PATCH` で止まったら、[パッチの一覧](patches.md)の手順で当て直す**
- **AWS のアセットを作る CodeBuild で、理由の出ない型検査の失敗（`Failed to type check.` だけ）が出たら、
  メモリ不足を疑う。** 手元の `docker build` が通るなら、コードの誤りではない

## 8. 画面の通知

- エラーや、すぐ気付いてほしい警告は `<Alert variant="destructive">`・`<Alert variant="warning">`（既定の
  `role="alert"`）。成功や完了の知らせは `<Alert role="status">`
- 色は `globals.css` のトークン（`--success`・`--warning`、淡い背景の上の文字は `--success-tint-foreground`・
  `--warning-tint-foreground`）を使い、`green-600` のような生の色を書かない。サイトごとの外観の設定が効かなくなる。
  フォーマットの識別色と JSON の構文の色は例外
- 入力欄のエラーは、文言の `id` を `aria-describedby` でつなぐ
- テストは文言だけでなく、`getByRole('alert')`・`getByRole('status')`・`toHaveAccessibleDescription()` で確かめる
