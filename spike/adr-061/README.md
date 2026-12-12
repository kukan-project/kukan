# ADR-061 スパイク: PostgreSQL での BM25 と語の持ち方

ADR-061（検索を PostgreSQL に寄せる）の段階 1 の前に行った計測のハーネス。
判定と実測値は `docs/adr/jp/061-search-on-postgresql.md` の「事前の計測」節が正本。
結果の JSON（`results*.json`）はコミットしない。

## 準備

```bash
(cd spike/adr-061 && npm install)   # ワークスペース外。kuromoji / lindera-wasm / pg
spike/adr-061/pg.sh up              # 計測専用の PostgreSQL（127.0.0.1:5433、メモリ 16GB）
```

開発用の DB とテスト用の DB（`kukan_test_template` を含む）には触らない。接続先は
`SPIKE_DATABASE_URL`（既定は `postgres://postgres:spike@127.0.0.1:5433/spike`）で切り替える。
`analyzer.mjs` と `real.mjs` は、手元の OpenSearch（`kukan-search`）の本文を読む。

## 実行方法

リポジトリの root で実行する。

```bash
# 解析器の比較（OpenSearch の kuromoji_analyzer の出力と比べる）
node spike/adr-061/analyzer.mjs [--samples 300]

# 合成データ（既定 500 万行）→ 語 ID の配列 → 計測
node spike/adr-061/generate.mjs [--rows 5000000] [--workers 12]
node spike/adr-061/build-ids.mjs [--workers 12]
node spike/adr-061/bench.mjs [--per-type 10] [--timeout 30000]
node spike/adr-061/docs.mjs --build        # 1 段目：文書単位の語 ID・tf の配列
node spike/adr-061/postings.mjs --build    # 1 段目：点の高い順の表（全語・全行で作る）

# 3 層の形（2026-12 改訂）：節単位の合成データを直接作り、件数・ファセット・候補からの採点・
# 2 段目・融合を測る。既定はリソース 15 万件（約 450 万節）
node spike/adr-061/units.mjs [--resources 150000] [--units 30] [--len 700] [--top-df 5000] [--workers 20]
node spike/adr-061/bench-units.mjs [--per-type 10] [--m 1000] [--small 2000] [--skip exact]

# Aurora での実測（段階 0）：一時クラスターと EC2 を既定 VPC に立て、EC2 から units.mjs / bench-units.mjs を回す。
# 数日で down する。AWS_PROFILE は管理者のもの
AWS_PROFILE=... spike/adr-061/aurora.sh up        # Aurora PG 16 Serverless v2（0.5〜8 ACU）、t4g.medium、S3 バケット
AWS_PROFILE=... spike/adr-061/aurora.sh sync      # このディレクトリをバケットへ
AWS_PROFILE=... spike/adr-061/aurora.sh status
aws ssm start-session --target <EC2 ID>           # status が示す
sudo -iu ec2-user /opt/spike/pull.sh build --workers 4   # ec2-run.sh を取り直し、units.mjs を背景で
sudo -iu ec2-user /opt/spike/pull.sh bench               # bench-units.mjs；log で最新のログ
AWS_PROFILE=... spike/adr-061/aurora.sh down      # 全部消す（タグ kukan:spike=adr-061）

# 実データ（手元の本文を 1,500 字で切る）→ 持ち方の比較
docker exec adr061-pg psql -U postgres -c 'CREATE DATABASE spike_real'
export SPIKE_DATABASE_URL=postgres://postgres:spike@127.0.0.1:5433/spike_real
node spike/adr-061/real.mjs
node spike/adr-061/layout.mjs
node spike/adr-061/variants.mjs
```

## 構成

- `pg.sh` — 計測専用の PostgreSQL コンテナの起動と削除
- `lib.mjs` — 接続、引数、時間計測、パーセンタイル
- `analysis.mjs` — kuromoji_analyzer の絞り込み（基本形化、品詞の除外、`ja_prefix`、小文字化）を
  kuromoji.js と Lindera の上に組んだもの
- `analyzer.mjs` — 解析器の比較。語の多重集合での再現率・適合率、速さ、辞書を読み込んだ後のメモリ
- `generate.mjs` — Zipf 分布の語で合成パッセージを作り、GIN と df を作る。`--df-only` で df だけ数え直す。
  `ts_stat` は 500 万行でメモリ 16GB を使い切ったので使わない
- `build-ids.mjs` — `tsvector` の表から、語の辞書と語 ID・tf の配列の表を並列に作る
- `build-hot.mjs` — よく出る語ごとの上位リスト（hot postings）。2 段階の検索にしたので本計測では使っていない
- `bench.mjs` — クエリの形 × 経路（全体から、先頭だけ、2 段目）× 持ち方の p50 / p95。
  語 ID の上位 10 件が `tsvector` と一致するかも確かめる
- `docs.mjs` — パッセージをリソースごとに束ねた文書単位の語 ID・tf の配列。AND の判定だけと、
  文書単位の BM25 で全部を採点する場合を比べる
- `postings.mjs` — 文書単位の (語, リソース, idf を除いた点) の表と点の高い順の索引。語ごとに上位 M 件から
  候補を作る方式の速さと、厳密な採点に対する recall@20
- `units.mjs` — 3 層の形。節単位の `content_unit`（語 ID・tf、リソース内の語の相関あり）、データセット単位の
  `package_search`（語の集合とファセット列）、よく出る語の `unit_term_top`（標本で切る値を決めてから 1 回の
  走査で上位を残す、1 リソースあたりの上限あり）、乱数の `resource_vec`（halfvec 1024）
- `bench-units.mjs` — 3 層の形の経路ごとの p50 / p95 と recall@20（データセット単位）。件数、ファセット、
  層 3 の候補からの採点、絞り込みが小さいときの全件採点、厳密な採点（正解）、2 段目、BM25 とベクトルの
  RRF を 1 文で行う融合
- `aurora.sh` / `ec2-run.sh` — Aurora での実測のための一時資源（up / sync / status / down）と、EC2 側で
  接続文字列を解決して units.mjs / bench-units.mjs を背景で回す補助
- `real.mjs` — 手元の本文を Lindera で解析し、実データのパッセージの表を作る
- `layout.mjs` — 実データで `tsvector` と語 ID の大きさと採点の速さを比べる
- `variants.mjs` — `tsvector` を TOAST させない設定（`MAIN` / `PLAIN`）と、intarray の GIN を比べる

## 要点（詳細は ADR 本文）

- 解析器は Lindera。kuromoji の出力との一致は kuromoji.js 以上で、メモリが半分。速さは normal だけなら 3.6 倍だが、
  採用する decompose ∪ normal は 2 回解析するので kuromoji.js と同程度
- 語は辞書の表と語 ID・tf の配列で持つ。`tsvector` より 1 行が 1/3、採点が約 25 倍速い。
  差は TOAST ではなく、`tsvector` を展開して語を探す処理から来ている
- よくある語だけの検索は、全体から BM25 で引くと語 ID でも数秒〜十数秒かかる。
  リソースを探してからパッセージを並べる 2 段階で受ける。2 段目は p95 23ms 以下
- 1 段目も、文書単位ではよくある語が全文書の 9 割に当たり、配列で全部採点すると 5〜9 秒かかる。
  よく出る語だけ点の高い順の表を持ち、語ごとに上位 1,000 件から候補を作ると p95 200ms 以下、recall@20 は 0.96 以上
- 3 層の形（節単位）の数値は ADR の「事前の計測」の「3 層の形」節
