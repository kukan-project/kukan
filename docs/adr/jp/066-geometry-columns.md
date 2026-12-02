# ADR-066: GeoJSON の図形を、表の列（GEOMETRY）として持つ

## ステータス

**承認済み（Accepted）** — 2026-11-29（提案 2026-10-11）、実装済み

DuckDB 2.0 に合わせて改稿した（変換を本体の関数にし、GeometryCollection も表に入れる。表のセルの見せ方を
決めた） — 2026-11-29

GeoJSON の FeatureCollection を表にするとき（ADR-063 §決定 10）、地物の図形を **`geometry` 列**として
表に持つ。型は DuckDB 本体の `GEOMETRY`（中身は WKB）で、プレビュー Parquet には GeoParquet の
メタデータ付きで書く。点・線・面とその集まりのどれも同じ 1 列に入る。

DuckDB の spatial 拡張は使わない。DuckDB 2.0 では、`GEOMETRY` 型、GeoParquet の読み書き、GeoJSON との
相互変換（`ST_GeomFromGeoJSON`・`ST_AsGeoJSON`）が本体にあり、worker・API・ブラウザのどの DuckDB も
spatial なしで図形を作り、GeoJSON に戻せる。

データ API・MCP は図形を GeoJSON の geometry で、OData は WKT の文字列で返す。表のプレビューでは図形を
アイコンで示し、押すと小さな地図で見せる。Point の `geometry_lon`・`geometry_lat` 列は残す。

本 ADR は ADR-063 §決定 10（「線と面の座標は表に入れない」）を改める。

## コンテキスト

### 1. いまの扱い

ADR-063 §決定 10 で、GeoJSON の FeatureCollection は地物の `properties` を行とする表になった。図形は
Point の座標だけを `geometry_lon`・`geometry_lat` の 2 列で持ち、線と面は図形の種類の一覧
（`ResourceSchema.geometryTypes`）しか持たない。線と面を表に入れなかった理由は 2 つあった。

- 列スキーマの型・OData・フィールド一覧・プロファイルが、スカラーしか知らない
- 座標はファイルのバイト数の大半を占め、行グループ単位で読むプレビューのページや、OData のページが
  運べなくなる

その結果、線と面の地物は、データ API でも OData でも位置を引けない。地図で見られるのは、元の
GeoJSON を丸ごと読む地図プレビューだけである。

### 2. 前提が変わった — DuckDB 本体の GEOMETRY

当初は、図形を持つには spatial 拡張（81MB）をイメージに同梱し、`ST_GeomFromGeoJSON` で変換して
GeoParquet に書く想定だった。DuckDB 1.5 で `GEOMETRY` 型と GeoParquet の読み書きが本体に入り、2.0 で
GeoJSON との相互変換も本体に入った。worker・API・層 2 が使う `@duckdb/node-api` 2.0.1 と、ブラウザの
DuckDB-WASM（中身 2.0.1）で、spatial なしに次のことを確かめた。

| できること                                                                                                      | 確かめた方法                 |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `ST_GeomFromGeoJSON`・`ST_AsGeoJSON`（7 種すべて、3 次元座標、穴のある面、空の図形）                            | 本体のみで実行、WASM でも    |
| `COPY … (FORMAT parquet)` で GeoParquet の `geo` メタデータ（WKB、図形の種類、bbox、version 1.0.0）を自動で書く | `parquet_kv_metadata` で確認 |
| 読み戻した列の型は `GEOMETRY('OGC:CRS84')`（GeoParquet の既定の座標参照系）                                     | `typeof`                     |
| `ST_AsText`・`ST_AsWKB`・`ST_GeomFromWKB`・bbox の重なり（`&&`、`ST_Intersects_Extent`）                        | `duckdb_functions()`         |
| DuckLake（層 2）への取り込み、読み戻し、`IS DISTINCT FROM`                                                      | ローカルの DuckLake          |

本体に無いのは `ST_X`・`ST_Y` と、図形そのものを使う空間関数（`ST_Intersects`・`ST_Contains`・
`ST_Distance`・`ST_DWithin`・`ST_Area`・`ST_Centroid` など）である。

速さは、2.5 万個の多角形（約 100 万点、30MB の GeoJSON）を 1 スレッドで 0.22 秒で図形にし、0.06 秒で
GeoJSON に戻した。JSON の 1 オブジェクトの上限（32MB、ADR-063 §決定 10）の中では、読み込みのほうが重い。

ブラウザの hyparquet（ADR-048 の最初のページ）は GeoParquet のメタデータを読み、図形の列を GeoJSON の
オブジェクトにして返す。

### 3. BI ツールが図形をどう受け取るか

OData で表を読む BI ツールの公開文書を調べた（2026-11-29）。どれも、OData の空間の型（`Edm.Geography`
など）を地図に使える形で読むとは書いていない。

- **Power BI・Excel（Power Query）**: OData コネクタの文書に空間の型の記述はない。WKT を読む関数
  （`Geography.FromWellKnownText`、結果は `Kind`・`Longitude`・`Latitude` のレコード）はあるが、GeoJSON を
  読む関数は無い。標準の地図ビジュアルは緯度・経度の数値列か地名で描く
- **Tableau**: OData は抽出のみで、図形を直接読める接続先の一覧に入っていない。図形を作る関数は、数値の
  緯度・経度からの `MAKEPOINT` と、WKT の文字列からの `PARSE_WKT`。GeoJSON はファイルとしてだけ読める

## 検討した選択肢

### A) spatial 拡張を同梱する

worker と web のイメージがそれぞれ約 81MB 増える（`LOAD` は 35ms、常駐メモリ +25MB）。将来の空間検索
（`ST_Within` など）はそのまま足せる。変換と GeoJSON への書き戻しは本体でできるので、今は要らない。

### B) 変換を自前で書く

GeoJSON の座標から WKT を SQL で組み立てる（1.5 のときの案。約 15 行で、8 例すべて spatial と同じ WKB に
なった）か、WKB の組み立てや GeoJSON への書き戻しを TypeScript で持つ（hyparquet の `wkbToGeojson` を
使う）。本体に同じ関数がある今、持つ理由がない。

### C) 本体の GEOMETRY と、本体の GeoJSON 変換 — 採用

地物の `geometry` を JSON のまま `ST_GeomFromGeoJSON` に渡し、返すときは `ST_AsGeoJSON` で GeoJSON に
する。変換のコードを持たない。

### D) 座標を JSON のテキストとして 1 列に持つ

型は増えないが、GeoParquet にならず、bbox も持てず、データ API でも位置で絞れない。将来の空間検索に
つながらない。

## 決定（提案）

### 1. `geometry` 列を足す

FeatureCollection の表に `geometry` 列（DuckDB の `GEOMETRY`）を足す。地物の `geometry` を
`ST_GeomFromGeoJSON` で変換する。点・線・面とその集まりのどれも同じ 1 列に入る。

- 列名は `geometry`。`properties` に同名の列があれば、既存の規則（ADR-063 §決定 10）どおり接尾辞で区別する
- 図形が `null` の地物と、変換できない図形の地物は NULL にし、表の取り込みは止めない。
  `ST_GeomFromGeoJSON` は JSON の `null` にも、壊れた図形（`{"type":"Point","coordinates":[1]}`、未知の
  `type`、`type` の無いもの）にも例外を投げるので、変換を `TRY(…)` で包む
- **GeometryCollection も入れる。** 本体の変換・hyparquet・地図（Leaflet）・WKT のどれも扱える
- **Point の `geometry_lon`・`geometry_lat` は残す。** 表示のためだけなら要らない — 本体に `ST_X`・`ST_Y`
  は無いが、`(ST_AsGeoJSON(geometry)->>'$.coordinates[0]')::DOUBLE` で取り出せ、10 万点の並べ替えも
  絞り込みも 20ms 台だった。残すのは表示の外の理由による。BI ツールの地図と `MAKEPOINT` は緯度・経度の
  数値列を使い（コンテキスト §3）、OData の `$filter` は実在する列にしか書けない。データ API の SQL でも
  `geometry_lat BETWEEN …` と書けるほうが易しく、数値の列なら範囲の統計も持てる。2 列は v0.34.0 から
  公開しており、外すのは破壊的変更になる。点では情報が重なるが、数値の列が絞り込み・BI を、`geometry`
  列が図形そのものを受け持つ。使われ方を見て要らなければ、後で外すかを決め直す
- **座標参照系は GeoJSON の定め（RFC 7946、経度・緯度の CRS84）のとおりとし、列には付けない。**
  GeoParquet は座標参照系を書かなければ CRS84 と読む定めで、読み戻すと `GEOMETRY('OGC:CRS84')` になる。
  付けても層 2 の DuckLake は落とし、CRS84 以外を付けると GeoParquet の書き出しが失敗する。旧仕様の
  `crs` メンバー（平面直角座標系など）は今までどおり読まない

### 2. 列の型に `geometry` を足す

`ResourceColumnType` に `geometry` を足す（末尾に足すので、既存のスキーマはそのまま読める）。
`semanticType` は DuckDB の `GEOMETRY` をこれに写す。

- **統計は持たない。** 欠損の数は数える。異なる値の数は持たない
- **プロファイルと索引には入れない。** 役割は `measure`（根拠 `typed`）のままで、値の一覧にも文にも
  ならない。座標は検索の手がかりにならない（ADR-063 §決定 1）
- **AI の抄録（ADR-053）に渡す見本の行にも入れない。** 面 1 つで数千点になり、プロンプトを座標が占める
- **主キーには選べない。** `canIdentifyRows` は `float` に加えて `geometry` も断る。図形は行を見分ける
  名前ではなく、同じ地点に複数の地物があるのは普通のことである
- **型の確定（Versioning ii-c）の対象にしない。** `geometry` は確定で選べる型に入れず、`geometry` 列を
  ほかの型に確定することもできない。Point の `geometry_lon`・`geometry_lat` も確定の対象にしない。
  図形の座標（倍精度）を取り出した列で、固定小数点にすると、同じ点が図形の列と 2 つの型に分かれる。
  名前では見分けず、スキーマの列に `fromShape` の印を付ける（properties に同じ名前があればそちらが名前を
  保ち、座標の列に接尾辞が付くため）。列は `geometry`・`geometry_lon`・`geometry_lat` の順に並べる

### 3. 大きさ

座標がファイルの大半を占めるのは変わらない。ただし、図形の列ができるのは FeatureCollection だけで、
それは 1 オブジェクトの上限（32MB）の中にある。図形の列の大きさは元の GeoJSON を超えない。

- **プレビューの行グループは今の 4,096 行のまま。** 1 つの行グループに載る図形は、地図プレビューが既に
  丸ごと読んでいる元ファイルより小さい
- **OData のページの予算はそのまま。** 1 行の大きさは元ファイルのサイズを行数で割って見積もっている
  （ADR-055）ので、座標の分は既に入っている

### 4. データ API・MCP は GeoJSON の geometry で、OData は WKT で返す

DuckDB の中で `ST_AsGeoJSON` を通し、GeoJSON の geometry（`{"type":"Polygon","coordinates":…}`）にして
返す（OData だけは WKT、下記）。node 側で WKB を読み解かない。

`ST_AsGeoJSON` の戻り値は DuckDB の `JSON` 型で、`@duckdb/node-api` の JSON への変換（今の
`rowObjectsJson` が使う `JsonDuckDBValueConverter`）は、それを JSON のテキストのまま文字列で返す。
オブジェクトとして返す出口（データ API・OData）では、`GEOMETRY` を包んだ列の値を node 側で `JSON.parse`
してから応答に載せる。

- **データ API（`query_resource`、ADR-032）**: SQL は利用者が書くので、結果の列のうち型が `GEOMETRY` の
  ものを、外側の `SELECT * REPLACE (ST_AsGeoJSON(…) AS …)` で GeoJSON にし、上のとおり parse して、行の
  値として GeoJSON のオブジェクトを返す。今は WKB をエスケープした文字列（`\x01\x01…`）になっている
- **MCP**: 表の各セルには GeoJSON のテキストを入れる。`get_resource_schema` は型を `geometry` と示す
- **OData（ADR-055）**: 型は `Edm.String`、値は **WKT**（本体の `ST_AsText`、`LINESTRING (…)`）とする。
  SQL はサーバーが組むので、図形の列を `ST_AsText` で選ぶ。どの BI ツールの文書も `Edm.Geography` の扱いを
  書いていない（コンテキスト §3）ので、`Edm.Geography`（値は OData JSON 形式 §7.1 の GeoJSON）の試しの
  フィードを Excel・Power BI Desktop・Tableau に読ませて確かめた（2026-11-29）
  - Excel と Power BI の Power Query は `Edm.Geography` を読み、`SRID=4326;POINT (…)` の形の WKT の
    文字列（型はテキスト）にした
  - Tableau は行を読んだが、`Edm.Geography` の列の値はすべて NULL になった。`Edm.String` の WKT にすると
    値が入り、9 万字近い線も切られなかった。計算フィールドの `PARSE_WKT` で図形に戻り、線を地図に描けた
    （Tableau Public）
  - Power Query が `Edm.Geography` を WKT にするので、`Edm.String` の WKT にしても Excel・Power BI で
    得るものは変わらない。OData を直接読むクライアントには図形であることが型で伝わらなくなるが、3 つの
    ツールのどれでも値が届く形を選ぶ。WKT は Power Query の `Geography.FromWellKnownText` と Tableau の
    `PARSE_WKT` で図形に戻せる
- **Excel と Power BI では 32,767 文字ほどで切られる。** Excel はワークシートに、Power BI はモデルに
  読み込むときに、長い文字列をこの上限で切る。2,325 点の線（WKT で約 9 万字）は Excel で 32,765 字、
  Power BI で 32,766 字に切られ、図形に戻せない WKT になった（Tableau は切らない）。座標 1 組がおよそ
  38 字なので、850 点ほどを超える線・面がこれに当たる。型の選び方では避けられない。そうした図形が要る
  ときは、元の GeoJSON を地図のツールで読む

### 5. 位置での絞り込み

- **範囲の重なりは本体だけで書ける。** データ API の SQL で、`geometry && 'POLYGON (…)'::GEOMETRY` や
  `ST_Intersects_Extent` により、範囲の矩形と外接矩形が重なる地物を拾える。ただし外接矩形どうしの比較で、
  図形が範囲に本当に掛かるかは見ない。行グループの読み飛ばしにも使われない（32MB の上限の中なので実害は
  小さい）
- **点の範囲は `geometry_lon`・`geometry_lat` で絞る。** OData の `$filter` もこの 2 列で書ける
- 図形そのものでの判定（交差・包含）と距離は本 ADR の範囲外（§8）。OData の `geo.intersects`・
  `geo.distance` も扱わない

### 6. 層 2

`GEOMETRY` のまま DuckLake に取り込む。主キーによる追跡（ADR-043 ii-b）では、図形の変化も
`IS DISTINCT FROM` で拾う。差分の表示では、図形のセルをプレビューと同じ短い要約（§7）にする
（「面（318 点）→ 面（320 点）」）。座標の全体は差分の画面には出さない。

既存のリソースは、再処理すればプレビューと版のスキーマに `geometry` 列が入る。層 2 に取り込み済みの版は
取り込み直さないので、DuckLake の中の古い版には `geometry` 列が無いままになる。そのため、次に中身の
変わった版が来たとき、その 1 組の差分は列の構成の変化（`geometry` の追加）として示し、行の差分は出さない
（ADR-043 層 2 の、列が揃わない版どうしの扱い）。主キーによる追跡はその次の版から続く。それより前の版
どうしの差分は今のまま見られ、層 2 を作り直せば（ADR-067）どの版にも `geometry` 列が揃う。列が増える
ことは型の変化ではないので、取り込み後の確認（Versioning ii-c）にも出ない。1 回きりで、作り直しで揃えられる
ので、取り込み済みの版を読み直す仕組みは足さない

### 7. プレビュー

- **表のセルは、図形の種類のアイコン・種類・短い要約にする。** 要約は、点なら座標（`135.53, 34.69`）、
  線と面なら点の数（「線（42 点）」「面（318 点）」）、Multi〜 と GeometryCollection なら図形の個数
  （「複数の面（3 個）」）。座標の全体はセルに出さない。点の座標は `geometry_lon`・`geometry_lat` と重なるが、
  線・面と同じ形で示すために出す。図形が無い行は、ほかの列と同じ「（値なし）」にする
- **セルを押すと、ポップオーバーに小さな地図**（既存の Leaflet、ADR-063 §決定 10 の地図と同じ部品）を開き、
  その 1 行の図形を描いて、図形に合わせて拡大する。hyparquet からは GeoJSON のオブジェクトで届くので、
  要約はブラウザで数える。DuckDB-WASM で読むときは SQL で `ST_AsGeoJSON` を通して揃える
- **地図プレビューとはつながない。** 行を押して地図プレビューの側で地物を強調する案もあるが、表と地図は
  別のビューなので、まずはポップオーバーで足りる
- **図形の列は、並べ替え・列の絞り込み・キーワード検索の対象から外す。** 今の絞り込みは全列を VARCHAR に
  して比べるので、WKB を文字列として比べることになる。見出しに並べ替えのボタンも出さない
- フィールド一覧では型を「図形」と示す

### 8. 後続

- **空間検索**（`ST_Intersects`・`ST_Within`・`ST_Distance` など、図形そのものでの判定と距離）が要るように
  なったら、spatial を同梱する。そのときは、閉域網のためにイメージの構築時に入れる（今の `httpfs`・
  `ducklake` と同じ）。図形の列はそのまま使える
- **シェープファイル**（ADR-052）を表として解釈するときは、同じ `geometry` 列に載せる。平面直角座標系
  など CRS84 以外の図形は、経度・緯度に変換してから載せることになる（変換には spatial が要る）
- **CSV・Excel の緯度・経度の列**を語彙（ADR-073）で確かめた表は、同じ `geometry` 列をプレビュー Parquet に
  足せる。元の列は残し、層 2 には入れない。どの列を緯度・経度とみなすかは ADR-073 の側で決める
- **座標を読まずに属性だけを取り出す読み方**、32MB を超える FeatureCollection（ADR-063 §決定 10）は別に扱う

## 結果

- 線と面の地物も、データ API・MCP・OData で位置ごと引ける。プレビューの属性テーブルから地物を地図で見られる
- イメージは増えず、変換のコードも持たない。spatial を入れる判断は、空間検索が要るときまで先送りできる
- 列の型が 8 種になる。型ごとの対応表（OData の Edm、web の型ラベル）は網羅を型検査で強制しているので、
  足し忘れはコンパイルで分かる
- 変換は DuckDB 本体の関数に従う。DuckDB を上げるときは、図形の往復（GeoJSON → `GEOMETRY` → GeoJSON）を
  テストで押さえる
- DuckDB 1.5 には戻れない（1.5 の本体に GeoJSON の変換が無い）。DuckDB 2.0 への移行は済んでいる

## 関連

- ADR-032（MCP データクエリ）、ADR-043（層 2）、ADR-048（表のプレビュー）、ADR-052（シェープファイル）、
  ADR-055（OData）、ADR-059（worker の子プロセス）、ADR-063（表のプロファイル、§決定 10）
