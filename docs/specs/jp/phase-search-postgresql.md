# Phase Search-PostgreSQL: 検索を PostgreSQL に寄せる — 実装仕様書

> **目標**: データセット・リソースの検索と文書の該当箇所の検索を、PostgreSQL の 3 層の表で
> 並行して動かし、今の OpenSearch とゴールデンセットで比べる（段階 1）。合格したら切り替えて
> OpenSearch を退役する（段階 2）。**段階 1 では利用者への応答は OpenSearch のままにし、
> PostgreSQL の検索は評価と計測からだけ呼ぶ。** 設計判断は ADR-061 を正とする。

この仕様書は段階 1 を扱う。段階 2 は段階 1 の判定の後に節を足す。

## 0. この仕様書で決めること

ADR-061 は表の形、経路、採点の式、段階 1 の合否条件を決めている。ここに書くのは、
それをパッケージと PR に分けたときに、PR をまたいで揃えておく必要がある事項だけである。
閾値の初期値や列の細部は、1 つの PR で閉じるので PR 本文とテストに書く。

| 事項                               | 答え                                                                                       | 節   |
| ---------------------------------- | ------------------------------------------------------------------------------------------ | ---- |
| 段階 1 で書き込みをするサイト      | 環境変数 `PG_SEARCH_PARALLEL` を付けたサイトだけ。既定は書かない                           | §2   |
| 解析器の置き場所                   | 新しいパッケージ `@kukan/text-analysis`。web と worker の両方から使う                      | §3   |
| 解析の 3 つの使い分け              | 索引側・メタデータの検索側・本文の検索側。今の kuromoji の 3 つの analyzer に対応させる    | §3   |
| 文書長に数える語                   | decompose の語だけ。normal から重ねた複合語は数えない（Lucene の `discountOverlaps`）      | §3   |
| 解析器の版の記録                   | 行ごとに `analyzer_version`。検索語はいま有効な版で解析する                                | §3   |
| メタデータの語を書く経路           | 今の検索文書の同期（`syncMarkedPackageDocs` / `syncMarkedDocs`）の中で、そのプロセスで解析 | §5.1 |
| 本文の節を書く経路                 | Index ステップ。解析は重い処理の子プロセス（ADR-059）                                      | §5.2 |
| `term_set` などの集め直しの決まり  | 層 1 の行を `FOR UPDATE` で取ってから、別の文で集める                                      | §4.3 |
| データセットの削除                 | OpenSearch からデータセットを消す所で、層 1〜3 の行も消す                                  | §5.3 |
| 節の番地                           | 索引した行の位置と、その行の中の文字の位置の組                                             | §4.4 |
| 項目の番号と tags                  | 今の `cross_fields` の項目に合わせる。tags は解析せず、タグ 1 つを 1 語にする              | §4.2 |
| 層 1 の AND と緩和に使う語         | メタデータの検索側の解析の語                                                               | §7.1 |
| 統計（df・avgdl）の置き場所と更新  | 表 2 つ。定期ジョブで数え直す。層 3 の補充と切り詰めも同じジョブ                           | §6   |
| 既存のデータの作り直し             | 管理者が積む全件のジョブ。進み具合と終わりは管理画面の検索の索引のページで確かめる         | §6.3 |
| 検索の入口（段階 1）               | `/api/v1/packages` と `/api/v1/passages` の `engine=postgres`。sysadmin だけ               | §8.1 |
| 比べるときに揃える変数・変わる変数 | 融合の窓などは今の値のまま。AND の単位と索引の単位は変わる（ADR の決定）                   | §7.1 |
| 2 段目の対象                       | 今と同じく文書の成果物を持つリソースだけ                                                   | §7.4 |
| ベクトルの HNSW 索引               | 計測のときだけ計測の手順で張る。常設するかは段階 2 で決める                                | §8.4 |
| 速さの測り方                       | API の中で測った時間を応答に載せ、評価ハーネスが集める                                     | §8   |
| ハイライト（検索結果の画面）       | 段階 1 では作らない。段階 2 で作る                                                         | §7.3 |
| 合否の記録                         | ADR-061 の「段階 1 の判定」に数値と判定を足す                                              | §10  |

## 1. 前提

- **段階 0 は条件付きの合格。** 段階 1 で確かめる条件は ADR-061 §段階 0 の判定と §段階 1 にある。
  経路と表の形は `spike/adr-061/bench-units.mjs` で測ったものを本番の表に移す
- **ADR-058**: ジョブは `@kukan/queue`。定期の処理は worker の `startCronJob`
- **ADR-059**: 重い処理は worker の子プロセスで行う。要求はファイルを渡し、ファイルか JSON を返す。
  子プロセスは DB に接続しない。1 つの worker に 1 つで、要求は 1 つずつ動く
- **ADR-046**: 解釈の成果物（`text.ndjson.zst`、`profile.ndjson.zst`）は版から決定的に作る
- **ADR-054**: リソースの埋め込みは `resource.embedding`（次元を固定しない `vector`、HNSW 索引なし）
- **ADR-063**: 表形式は表のプロファイルで索引する。自由記述の文はプロファイルの成果物の 1 行ずつ
- 今の検索の実装は `packages/adapters/search`（`OpenSearchAdapter`、`PostgresSearchAdapter`）と
  `packages/api/src/services/search`（`hybridSearch`、`runPassageSearch`、`search-index.ts`）にある。
  `PostgresSearchAdapter` のキーワード一致は ILIKE で、段階 1 では触らない

## 2. 段階分けと PR

段階 1 の書き込みは、DB の大きさと worker の CPU とメモリ（解析器の辞書）を使う。どのサイトにも入れると、
本文の厚くない小さな DB（demo の t4g.micro など）が先に詰まる。そこで、**環境変数
`PG_SEARCH_PARALLEL=true` を付けたサイトだけが書き込み、`engine=postgres` を受け付ける。** 既定は
`false` で、そのサイトでは表は空のまま残る（マイグレーションは全サイトに当たる）。infra では
`infra/config/environments.ts` のサイトの設定に項目を足し、web と worker に渡す。段階 2 で既定を逆にし、
変数をなくす。

| PR  | 中身                                                                                                | 利用者から見える変化 |
| --- | --------------------------------------------------------------------------------------------------- | -------------------- |
| 1   | `@kukan/text-analysis`（§3）。`ja_request_words` の一覧を `@kukan/shared` に移す                    | なし                 |
| 2   | 表とマイグレーション（§4）、語の辞書への追加、`PG_SEARCH_PARALLEL`（env と infra）                  | なし                 |
| 3   | メタデータの語の書き込み（§5.1）、データセットの削除（§5.3）                                        | なし                 |
| 4   | 本文の節の書き込み（§5.2）。重い処理の種別 `analyse-units`。リソースの削除・版の差し替え・層 3 の行 | なし                 |
| 5   | 統計と層 3 の定期ジョブ、全件の作り直しのジョブ、管理画面の並行索引の状態（§6）                     | sysadmin の管理画面  |
| 6   | 1 段目の検索（§7）と `engine=postgres`（§8.1）。web のイメージで解析が動くことのテスト              | なし                 |
| 7   | 2 段目（§7.4）と `/api/v1/passages` の `engine=postgres`                                            | なし                 |
| 8   | 評価ハーネスの並行比較、`_explain` との突き合わせ、合成データの計測（§8.2〜§8.4）                   | なし                 |

1 → 2 → 3・4（互いに独立）→ 5 → 6 → 7 の順に乗る。8 のうち `_explain` との突き合わせは 6 の後、
それ以外は 7 の後。計測（§9）は 8 の後に、本文の厚い環境で行う。

## 3. 解析器（`@kukan/text-analysis`）

新しいパッケージを `packages/text-analysis` に置く。依存は `lindera-wasm-ipadic-nodejs` と
`@kukan/shared` だけで、DB にもストレージにも触らない。

```typescript
export type AnalyzerRole = 'index' | 'metadata-query' | 'content-query'

export interface Analysis {
  /** 語。decompose の語に、normal にしか出ない語を重ねたもの（多重集合） */
  terms: string[]
  /** 文書長。decompose の語の数（重ねた語は数えない） */
  length: number
}

export const ANALYZER_VERSION: number // 規則か辞書を変えたら上げる

export function createAnalyzer(): Promise<(text: string, role: AnalyzerRole) => Analysis>
```

- **3 つの役割は、今の OpenSearch の 3 つの analyzer に対応させる**（`opensearch.ts` の
  `KUROMOJI_ANALYSIS`）。`index` は `kuromoji_analyzer`（基本形化、品詞の除外、`ja_prefix`、小文字化）、
  `metadata-query` はそれに `ja_stop` と `ja_request_words` を足したもの、`content-query` は
  `ja_request_words` だけを足したもの。品詞の一覧は Lucene の `stoptags.txt` の既定、`ja_stop` は
  Lucene の `stopwords.txt` を写す（Apache License 2.0、出典をファイルの先頭に書く）。
  `ja_request_words` の一覧は `@kukan/shared` に移し、OpenSearch の設定もそれを読む
- **decompose ∪ normal**（ADR-061 §決定 1）。文書長は decompose の語の数とする。Lucene の search モードは、
  部品に重ねて複合語の全体を位置の増分 0 で出し、それを文書長に数えない（`discountOverlaps` の既定）。
  normal から重ねる語はこの複合語の全体に当たる。ADR-061 §残課題の 1 つ目を、これで決着とする
- **`ANALYZER_VERSION`** を、解析で作った語を持つ行ごとに記録する。版を上げたときの解析し直しは
  §6.3 の全件の作り直しで行う。版を混在させたまま検索する間は、分割が変わった語だけが外れる
  （ADR-061 §決定 6）
- 解析器は 1 プロセスに 1 つ、必要になったときに作って使い回す（辞書の組み立てに 0.3〜1.2 秒、
  RSS +140MB）。`PG_SEARCH_PARALLEL` のないサイトでは作らない
- 手元の OpenSearch の `_analyze` の出力を期待値にしたテストを置く。一致しない既知の差（「令和」、
  カタカナの複合語。ADR-061 §残課題）は、差のまま期待値に固定して、どちらかが変わったら分かるようにする。
  wasm 版の Lindera はファイルを読めないので、ユーザー辞書（`setUserDictionary`）で「令和」を足す方法は
  使えない。段階 1 では差のまま測る

## 4. 表

ADR-061 §決定 2 の表を本番の形にする。ADR の SQL からの差分だけを書く。

### 4.1 辞書と統計

```sql
CREATE TABLE search_term (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, lexeme text NOT NULL UNIQUE);

-- 項目ごとの df。field は §4.2 の統計の番号
CREATE TABLE search_term_df (term_id int NOT NULL, field int2 NOT NULL, df int NOT NULL,
                             PRIMARY KEY (field, term_id));
-- 項目ごとの行数と平均の長さ
CREATE TABLE search_field_stats (field int2 PRIMARY KEY, n int NOT NULL, avgdl float4 NOT NULL,
                                 updated timestamptz NOT NULL);
```

- 語の追加は、語を並べてから `INSERT … ON CONFLICT DO NOTHING` で行い、ID を引き直す（ADR-061 §決定 2）。
  `@kukan/db` に関数を 1 つ置き、書き込みは全部それを通す
- 検索語のうち辞書にない語は、該当なしの語として扱う（AND なら 0 件、語数の緩和では「持たない語」）。
  検索の側から辞書に語を足すことはしない
- `search_term_df` と `search_field_stats` は §6 の定期ジョブが作り直す。書き込みのたびには更新しない

### 4.2 項目の番号

今の `cross_fields` の項目と重みに合わせる（`opensearch.ts` の `packageMatch`・`resourceMatch`）。
語 ID への埋め込みは `語 ID × 8 + 項目番号`（ADR-061 §決定 3）。データセットとリソースは別の配列に
持つので、番号はそれぞれ 0 から振る。df と統計の表では重ならないように番号を分ける。

| 対象         | 項目番号（配列内） | 統計の番号 | 項目        | 重み |
| ------------ | -----------------: | ---------: | ----------- | ---: |
| データセット |                  0 |          0 | title       |    3 |
|              |                  1 |          1 | name        |    2 |
|              |                  2 |          2 | notes       |    1 |
|              |                  3 |          3 | tags        |    1 |
| リソース     |                  0 |          8 | name        |    3 |
|              |                  1 |          9 | description |    2 |
|              |                  2 |         10 | section     |    1 |
|              |                  3 |         11 | summary     |    1 |
|              |                  4 |         12 | columns     |    2 |
| 本文の節     |                  — |         15 | —           |    — |

- 重みは表ではなくコードの定数に持つ。今の値を変えるのは、段階 1 の比較が終わってからにする
- **tags は解析しない。** 今の OpenSearch の `tags` は `keyword` 型で、`cross_fields` の中では
  ほかの項目と別のグループになり、問いの全体がタグと一致したときだけ当たる。そこでタグ 1 つを、そのままの
  文字列で 1 語にして項目 3 に入れる。検索では問いの全体（前後の空白を除く）を 1 語として引き、一致したら
  データセットの脚の点に足す。足し方は §8.3 の突き合わせで今の点に合わせる。タグの語は `term_set` に入れず、
  層 1 の `tags` 列（GIN 索引を張る）で引く。問いの全体がタグと一致したデータセットは、ほかの語を持たなくても
  該当とする（§7.1。今の OpenSearch でもタグのグループだけで当たる）

### 4.3 層 1 `package_search` とリソースの列

- 行は、今 OpenSearch に親文書を入れているデータセットだけに作る（`buildDatasetDocs` と同じ条件）
- 絞り込みとファセットの列は、今の `buildFilterClauses` が使う項目を全部持つ。ADR の SQL の列に、
  `organization`（組織の名前。今の絞り込みとファセットは名前で扱う）、`creator_user_id`、`updated`、
  `created`、`name`（並べ替え用）、`resource_extras_pairs`（どれかのリソースの `extras`）を足す。
  `groups` も名前で持つ。`formats`・`vocab_meanings`・`area_roots`・`area_places` は、今の `has_child` と
  同じく「どれかのリソースが持つ」の意味で、リソースの値の和集合にする
- `term_set` は、データセットのメタデータ、全リソースのメタデータ、全節の語の和集合（項目番号を外した語 ID、
  昇順。tags の語は入れない）
- **`term_set` とリソースの値の和集合の列は、書き込みのたびにそのデータセットの分を SQL で集め直す。
  集め直すときは、先に層 1 の行を `SELECT … FOR UPDATE` で取り、それから別の文で集めて書く。**
  1 つの `UPDATE … SET term_set = (SELECT …)` にすると、同じデータセットの別のリソースを並行して書いたとき
  （作り直しのジョブでは日常的に起きる）、行ロックを待った側の副問い合わせが古いスナップショットのまま
  評価され、相手の語が消える。行がまだないとき（データセットのメタデータを書く前）は集め直さない。
  メタデータの書き込みが行を作るときに、その時点の節の語を集める
- リソースのメタデータの語は `resource` に列を足して持つ（`search_terms int4[]`、`search_tfs int2[]`、
  `search_dl int2[]`（項目ごとの長さ）、`search_analyzer_version int2`）

### 4.4 層 2 `content_unit`

ADR の SQL に次を足す。

```sql
  source int2 NOT NULL,        -- 0: 文書の成果物、1: 表のプロファイル、2: テキスト形式、3: ZIP の一覧
  line_from int NOT NULL, char_from int NOT NULL,   -- 番地の始まり：索引した何行目の何文字目
  line_to int NOT NULL, char_to int NOT NULL,       -- 番地の終わり（含まない）
  analyzer_version int2 NOT NULL
```

- **番地は「索引した行の位置」と「その行の中の文字の位置」の組とする。** 文書（source 0）では、
  `text.ndjson.zst` のブロックの位置（ヘッダーの次を 0 とする行番号）である。ブロックには ID がなく、位置が
  同一性である。節は 4,000 字で切るので 1 つのブロック（たとえば 1 ページ）の途中で切れることがあり、行の
  位置だけでは足りない。ADR の `block_from` / `block_to` をこの 4 列に置き換える
- source 1〜3 の行は、今の Index ステップが OpenSearch に入れる行（`profileLines`、タグを外した HTML の行、
  表にならない表形式の先頭、ZIP の一覧）の位置である。版のファイルの行とは対応しない。段階 1 の 2 段目は
  文書だけを返すので（§7.4）、これらの番地は使わない。2 段目に足すときに番地を決め直す
- `page_from` / `page_to` / `heading` は ADR のとおり、出典のために持つ
- 成果物の鍵は持たない。読むときは今と同じく `resource_pipeline` の鍵を使う。Index ステップは本文の
  チャンクを書くときに必ず節も書き直し、書かないとき（その実行で解釈していないとき）は鍵も変わらない
- `version` は `resource_version.version`。`resource_id` に `resource` への外部キー（`ON DELETE CASCADE`）を
  張る。`unit_term_top` も同じ
- `embedding` 列は作るが、段階 1 では書かない（ADR-061 §決定 5）

### 4.5 層 3 `unit_term_top`

ADR の SQL のまま。1 リソースあたりの上限（3）、語ごとの目標件数（max(1,000, df の 1%)）、
層 3 を持つ df の閾値（5,000）は、検索と定期ジョブの両方が読む定数として `@kukan/shared` に置く。

## 5. 書き込み

### 5.1 メタデータ（データセットとリソース）

**今の検索文書の同期の中で書く。** `syncMarkedPackageDocs` と `syncMarkedDocs`（`search-index.ts`）が
OpenSearch に書く文書を組み立てた後、同じ文書から語を作り、`package_search` とリソースの列を書く。
この 2 つは worker の `sync-search-docs` ジョブからも、API のルート（`writeMarkedPackageDoc`・
`writeMarkedResourceDocs`）からも呼ばれ、印を消すところまで済ませる。どちらから呼ばれても書くので、
PostgreSQL への反映は OpenSearch と同じ時点になる。

- **解析は、呼んだプロセスの中で行う**（API なら web、ジョブなら worker の本体）。メタデータは短く、
  解析は数ミリ秒で済む。重い処理の子プロセスに渡すと、同期の advisory lock を握ったまま、前に並んだ
  大きな文書の解釈を待つことになる（非公開にするときのロックの待ちも時間切れになる）
- 解析器の辞書（+140MB）は、`PG_SEARCH_PARALLEL` のサイトの web と worker の本体に載る。ADR-061 §決定 1
  の「worker の解析は子プロセスで」は、本文の解析（§5.2）に限る
- ADR-061 §決定 6 の「元のデータと同じトランザクションで書く」は、段階 2 で同期の仕組みをなくすときに入れる。
  段階 1 は同期と同じ時点で書けば、並行比較の条件（可視性の反映の時点）が揃う

### 5.2 本文の節

**Index ステップで書く。** `indexDocument`・`indexTableProfile`・`indexTextStream`・`indexManifest` が
OpenSearch にチャンクを入れるのと同じ実行で、同じ行を重い処理の子プロセスに渡し、返った節を書く。
子プロセスに足す種別は `analyse-units` 1 つで、入力は行のファイル（文書は成果物そのもの、ほかは Index が
組み立てた行）、出力は節の一覧（番地、ページ、見出し、語と tf、長さ）の JSON の行である。子プロセスは
語を文字列で返し、語 ID への置き換えと DB への書き込みは worker の本体が行う。

1 つのトランザクションで次を行う。

1. そのリソースの `content_unit` と `unit_term_top` の行を消す
2. 節の語を辞書に足して ID にし、`content_unit` に入れる
3. 節の語のうち層 3 に行のある語について、その時点の `search_field_stats` の avgdl で点を計算し、
   1 リソースあたりの上限の中で `unit_term_top` に入れる（ADR-061 §決定 4）
4. そのデータセットの `term_set` を §4.3 の決まりで集め直す

節の区切りは ADR-061 §決定 2 の規則による。境界は「最も内側の見出し・ページ・シートのどれかが変わる所」、
400 字に満たない節は次と併せ、4,000 字を超える節は行の切れ目（なければ 4,000 字）で切る。
表のプロファイルは、自由記述の文 1 つを 1 節にし、値の行（列名と値の一覧）も 1 行を 1 節にする。
上限と下限の値は段階 1 で分布を見て決める（§9）。

消すのは、今 `deleteContent` を呼んでいる所（リソースの削除、版の差し替え・パージ、撤回の破棄、
本文の索引の削除）で、同じ条件で層 2・層 3 の行を消し、`term_set` を集め直す。API のプロセスから
消すときは解析が要らないので、そのトランザクションの中で行う。

### 5.3 データセットの削除

今の同期は、削除したデータセットを `deletePackage` で子ごと OpenSearch から消し、`deleteContent` を
通らない。同じ所（同期の `remove` の行と、`rebuildMetadataIndex` の掃除）で、`package_search` の行と、
そのデータセットの全リソースの `content_unit`・`unit_term_top` の行を消す。データセットを戻したときは、
今と同じくパイプラインを流し直す経路（`rebuildPackageSearch`）で節が書き直される。リソースのパージは
§4.4 の外部キーで消える。

## 6. 統計、層 3、作り直し

### 6.1 統計

定期ジョブ `refresh-search-stats`（worker の cron、1 日 1 回の深夜）が次を行う。

- `search_term_df` と `search_field_stats` を作り直す（`unnest` と `GROUP BY`。ADR-061 §決定 3）
- avgdl が前回から数 % 以上動いた項目だけ、層 3 の点を計算し直す（ADR-061 §決定 4）

`PG_SEARCH_PARALLEL` のないサイトでは cron を登録しない。

### 6.2 層 3 の補充と切り詰め

同じジョブの続きで、ADR-061 §決定 4 の 2 種類の語だけを層 2 から作り直す。目標を割った語と、
df が閾値を超えたのに行のない語である。それ以外の語は、目標の件数への切り詰めだけを行う。

### 6.3 全件の作り直し

ジョブ `rebuild-search-terms`（管理者の操作で積む）が、全リソースについて §5.2 を、全データセットに
ついて §5.1 を行う。段階 1 を始めるサイトの初回と、`ANALYZER_VERSION` を上げたときに使う。

- リソースごとの子ジョブに分ける。成果物は解釈し直さない。Index ステップのうち、節の書き込みだけを行う
  （OpenSearch には触らない）。最後に §6.1 と §6.2 を 1 回行う
- 本文の解析は worker 1 つにつき重い処理の子プロセス 1 つで、1 つずつ動く。並列の度合いは worker の
  タスクの数で決まる。ADR-061 §決定 6 の見込み（1 スレッドで 15 万件 14 時間超）では、一晩に収めるのに
  worker が 2〜3 つ要る。作り直しの間だけ worker の数を増やす運用とし、§9 で 1 タスクあたりの速さを測って、
  15 万件の時間を見積もる
- 管理画面の検索の索引のページ（`dashboard/admin/search`）に、並行索引の状態のカードを足し、作り直しを
  積むボタンもそこに置く（sysadmin だけ、`PG_SEARCH_PARALLEL` のサイトだけ）。カードには、層 1 に入った
  データセットの数と対象の数、節のあるリソースの数と本文を持つリソースの数、古い `analyzer_version` の行の数、
  待っている作り直しの子ジョブの数、統計を最後に数え直した時刻を出す。対象と入った数が揃い、待ちのジョブが
  0 になれば終わりである。`PG_SEARCH_PARALLEL` を付けた後の書き込み（§5.1・§5.2）は触られたものしか拾わない
  ので、付けたら最初に一度積む（§9）
- **作り直しは自分の終わりを記録する。** 数字の突き合わせだけでは、失敗したリソースや、本文があっても節が 0 の
  リソース（抽出した文字が空白だけなど）があると揃わず、「途中」と「終わったが一部が入らなかった」を区別
  できない。そこで、最後の作り直しについて、積んだ時刻、終わった時刻、子ジョブの数（済み・失敗・残り）、
  失敗したリソース（データセットとリソースの名前、理由）を記録し、カードに出す。子ジョブは済むか失敗するたびに
  数を進め、最後の 1 つが §6.1・§6.2 を積み、それが済んだら終わった時刻を書く。終わった時刻が出ていれば完了で、
  失敗したリソースはそのリソースだけを再処理する。数字の突き合わせは、途中経過と、作り直しの後に漏れがないかを
  確かめるのに使う

作り直しが一晩（8 時間）以内に収まるかは、段階 1 の合否条件である（§9）。

## 7. 検索

`packages/api/src/services/search/pg/` に置く。`SearchAdapter` は実装しない。段階 2 で検索の
アダプター境界を外すので（ADR-061 §段階 2）、サービスの関数として作る。

### 7.1 1 段目の流れ

1. 検索語を `metadata-query` と `content-query` で解析し、辞書で語 ID にする
2. 層 1 で該当するデータセットの件数を取る。`SET LOCAL enable_seqscan = off` を付けた
   トランザクションで発行する。**AND（`term_set @>`）には `metadata-query` の語を使う。** 今の OpenSearch は
   どの脚で当たってもよく、データセットの脚ではストップワードを要求しないので、それより狭くしない。
   該当は `term_set @> 語` と `tags @> ARRAY[問いの全体]` の OR とする（§4.2）。タグで当たったデータセットは、
   語数の緩和でも全部の語を持つものとして数える
3. 件数 × 平均の節数で経路を選ぶ（ADR-061 §決定 3）。全件採点か、層 3 の候補からの採点か
4. データセットの点を、メタデータの点・リソースの点の最大・節の点の最大の重み付きの和で出す。
   重みは今の値（リソース 0.4、本文 0.15）。メタデータは `metadata-query` の語、節は `content-query` の語で
   採点する
5. ファセットは層 1 の該当の集合で数える

語数の緩和（`minWords`）の「語」は、今と同じく空白で区切った単位（`queryTerms`）である。1 つの単位が
複数の語 ID になるので、単位の語 ID が全部 `term_set` にあれば「持つ」とする。解析ですべての語が落ちる
単位（ストップワードだけ）は「持つ」と数える。

段階 1 で揃える変数は次のとおり。どれも今の OpenSearch の構成の値のままにする。
変えると、質の差が保存の形から来たのか、変えた値から来たのか分けられなくなる。

- 融合の窓（`FUSION_WINDOW = 50`）、RRF の定数、ベクトルの重みと立ち上がり
- 語数の緩和（`relaxedSteps`）の規則
- ファセットの意味（BM25 の該当の全件と、ベクトルの窓の分の和）

ADR-061 の決定で変わる変数は次の 2 つで、質の差はこの 2 つから来たものとして読む。

- AND の単位。今は脚ごと（データセット、1 つのリソース、1 つのチャンク）に全部の語を要求する。PostgreSQL では
  データセット全体で全部の語を要求し、節は OR で採点する（ADR-061 §決定 2）
- 本文の索引の単位。64KB のチャンクから、見出しの境界の節に変わる

窓を 200 にする、点の線形結合にする、などの比較は段階 1 の合格の後に同じハーネスで行う。

### 7.2 融合

BM25 とベクトルの融合は SQL 1 文で行う（ADR-061 §決定 4）。ベクトルの脚は今の `resource.embedding` を
使い、`embedding_model` の条件も今と同じにする。可視性と絞り込みは層 1 で 1 回だけ当てる。語の側と融合の側の
SQL は別の関数に置き、融合の文は語の側の CTE を組み込んで作る。

### 7.3 返すもの

`hybridSearch` と同じ形（`HybridSearchResult`）で返し、ルートは今と同じく `semantic` と `minWords` も
返す。`matchedResources` は点の最大の節を持つリソースと、メタデータで当たったリソースを入れる。
**ハイライト（`highlightedTitle` など）は段階 1 では返さない。** 評価の指標はハイライトを使わないので、
段階 2 で作る（ADR-061 §決定 4 のアプリ側のハイライト）。

### 7.4 2 段目

`runPassageSearch` に、節の行から箇所を選ぶ経路を足す。候補のリソースの節を層 2 から引き
（`resource_id = ANY(候補) AND terms && 検索語`）、1 段目と同じ式で採点し、上位の節の番地で成果物を
読んで本文を返す。結果の `via` は `'units'` とする。

- 対象は、今と同じく文書の成果物を持つリソースだけ（`getDocumentTexts`）。表とテキスト形式を足すと、
  比べる対象が変わる。節の行は `source = 0` だけを引く
- 1 段目は §7.1 の結果を使う（OpenSearch の結果を候補にしない）
- 成果物は今の `readDocumentBlocks` で先頭から読み、節の番地まで進んで切り出す。長い PDF の後ろの節で
  500ms を超えるかは §9 で測る。超えたときの成果物の形の変更（ブロックごとの zstd フレーム）は、
  別の PR で決める
- 1 リソースあたりの件数、前後の窓、文字数の予算、出典の付け方、カーソル（`encodeSectionCursor`）は
  今の経路と共有する

## 8. 並行比較

### 8.1 入口

`GET /api/v1/packages` と `GET /api/v1/passages` に `engine=postgres` を足す。

- sysadmin のトークンかセッションのときだけ受け付ける。それ以外は `403`（`SysadminRequiredError`）、
  `PG_SEARCH_PARALLEL` のないサイトは `400`（`ValidationError`）
- 応答の形は今と同じで、`engine`、`tookMs`（API の中で、検索の関数に入ってから出るまでの時間）、
  `route`（全件採点か候補からの採点か）を足す。`engine` を付けない今の呼び出しの応答は変えない
- MCP には出さない

### 8.2 評価ハーネス

`eval:search` と `eval:passages` に `--engine opensearch,postgres` を足し、同じ問いを両方に投げて
並べて出す。トークンは `KUKAN_TOKEN`（`eval:suggest` と同じ）。

- 出すもの：AI なし・あり × エンジンごとの overall（nDCG@10、Recall@10）と種類別、`tookMs` の
  p50 / p95（経路別）、両者の差（ポイント）
- `eval:passages` は、外れた問いを「1 段目の取りこぼし」「2 段目の順位」「語の不一致」に分ける
  （ADR-061 §段階 1）。1 段目の取りこぼしの割合は別に出す

### 8.3 `_explain` との突き合わせ

`packages/api/scripts/compare-explain.ts`。ゴールデンセットの問いについて、OpenSearch の上位の
データセットの `_explain` から、データセットの脚の語ごと・項目ごとの点を取り、PostgreSQL の
メタデータの点の内訳と並べる。Lucene の文書長の 1 バイトへの丸めは再現せず、その分の差を許す
（許す幅はスクリプトに定数で持つ）。tags のグループの点の足し方（§4.2）も、ここで合わせる。

### 8.4 合成データとベクトルの索引

`packages/api/scripts/seed-synthetic-search.ts` が、空の DB に、本番の表の形でリソース 15 万件の
合成データ（スパイクの `units.mjs` と同じ分布）を入れる。`bench-pg-search.ts` が §7 の関数を直接
呼んで、経路ごとの p50 / p95、層 3 の recall@20（厳密な採点に対して）、CM の条件の `EXPLAIN` を取る。
スパイクのハーネスは本番の表の形に追従させない。

ADR-061 の段階 1 の条件には「融合がベクトルの HNSW 索引で p95 500ms」がある。`resource.embedding` は
次元を固定しない型なので、そのままでは HNSW を張れない。計測では、そのサイトのモデルの次元に
キャストした式の部分索引（`embedding_model` で絞る）を `bench-pg-search.ts` の手順で張って測る。
常設の索引にするか（モデルを替えたときの張り直しを含む）は、段階 2 で決める。

## 9. 計測と合否

合否条件は ADR-061 §段階 1 のとおり。この仕様書で足すのは、どこで測るかだけである。

- **実データ**：本文の厚い環境で `PG_SEARCH_PARALLEL` を付け、§6.3 で作り直し、カードで終わりを確かめてから測る。
  作業集合が ACU（またはインスタンスのメモリ）に載ることは、`pg_statio_*` のヒット率と表・索引の
  大きさで確かめる。そのサイトの web と worker のメモリは、辞書の分（+140MB）を見込んで決める
- **合成データ**：§8.4 を一時的な DB で行う。Aurora で測るなら段階 0 の `aurora.sh` で一時の資源を作り、
  終わったら消す
- **解析器の起動**：web（Lambda Web Function と、メモリ 1024MB 以上の ECS）で、`engine=postgres` の最初の
  呼び出しの時間と RSS を取る。small の ECS（512MB）では辞書を組まない（ADR-061 §段階 0 の判定）
- **作り直し**：1 タスクあたりの速さを測り、15 万件の時間を見積もる（§6.3）
- **節の区切り**：実データの節の長さの分布を出し、上限・下限を決める

## 10. 判定の記録

計測の数値と判定は ADR-061 の「段階 1 の判定」に足す（段階 0 と同じ書き方）。不合格なら ADR-061
§不合格のとき に従い、段階 1 で足した表と書き込みをどうするか（A' で使う解析器と辞書は残す）を
そこに書く。合格なら、この仕様書に段階 2 の節を足す。
