# ADR-077: 一太郎の原本も ibisOffice で描く

## ステータス

**承認済み（Accepted）** — 2026-12-20、実装済み。ADR-051 の決定 7 のうち、原本を EZPZ File JTD で
描く部分を置換する（抽出テキストのプレビューを出す部分はそのまま）。

## コンテキスト

一太郎（`.jtd` / `.jtt`）の原本は、ADR-051 の決定 7 で EZPZ File JTD（Rust を WebAssembly に
したもの）をブラウザで動かして描いている。Office の原本は ADR-065 で ibisOffice が描いており、
原本を描く仕組みが 2 つある。

ibisOffice は 0.8.10（2026-11-27）で一太郎の読み込みに対応し、Web 版でも開ける（読み取り専用）。
0.8.11 で、本文がシートに入っている文書、用紙を基準にした枠、レイアウトの枠の中の文字も読む。

北海道・埼玉県・徳島県が公開している一太郎の様式 24 本を、0.8.13 と EZPZ で並べて見た。

- どちらも 24 本すべてを開けた
- ibisOffice は用紙の大きさのページを描き、罫線の表を途切れずに描く。EZPZ は表の行の間に
  すき間ができる文書があり、図・縦書き・ヘッダー・フッターは描かない
- シートが 2 枚以上ある文書（24 本中 7 本）は、ibisOffice ではシートを続けたページとして描く。
  EZPZ はプレビュー枠内のシート一覧で切り替える
- ibisOffice は、段落の字下げや寄せ方が原本とずれる文書がある（工事期間延長願では、番号付きの
  項目が中央寄りになり、「（発注者） 殿」が右寄せになる。一太郎ビューアと EZPZ は左寄せ）。0.8.12 でも
  同じだった
- ibisOffice は、表の行が重なって字がかぶる文書がある（再審査申請書の 2 枚目のシート）

全体として ibisOffice の方が原本に近い。ずれる所は文書ごとに違うので、見つけたものを上流に
個別に報告する。

## 決定

### 1. 一太郎の原本は ibisOffice で描く

Office の原本と同じ部品（ADR-065）で描く。起動ページ、sandbox 付きの iframe、WASM のメモリの
上限（1 GiB）、取得の上限、先頭の署名の確かめ、落ちた文書の印、画面に入ってから動かすことは、
すべて Office と共通にする。ibisOffice にはファイル名で形式を伝えるので、複合文書の一太郎は
`document.jtd` / `document.jtt` という名前で渡す。

一太郎の複合文書も、Office の複合文書（DOC・XLS・PPT）と同じく、大きさと署名のほかは確かめない。
EZPZ のために置いていた、ストリームの大きさの合計がファイルを超えるものを断る検査
（`compound-budget.ts`）は外す。中の作りの細工は WASM のメモリの上限で受け止める（ADR-065 決定 3）。

### 2. Office Online Viewer を選んだサイトでも、一太郎は ibisOffice で描く

`officePreviewViewer` が `office-online` のサイトでも、一太郎は ibisOffice で描く。Office Online
Viewer は一太郎を読めないので、この設定は Office の形式だけに効く。

### 3. EZPZ File JTD を外す

EZPZ の部品（`ichitaro-preview.tsx`・`ichitaro-paint.ts`・`ichitaro-viewer.ts`・
`ichitaro-viewer.worker.ts`）、ラッパー crate（`apps/web/wasm/ezpzjtd-viewer/`）、コミットしていた
ビルド成果物（`apps/web/public/vendor/ezpzjtd/`）を消す。プレビュー枠内のシート一覧と
「Powered by EZPZ File」の表記もなくなる。シートは ibisOffice が続けたページとして描く。

圧縮形式（`.jtdc` / `.jttc`）は、これまでどおり原本を描かない（ADR-051）。

## トレードオフ

- **一太郎だけ見る閲覧者には重くなる。** EZPZ の WASM は約 320 KB、ibisOffice の WASM は約 91 MB
  （圧縮前）。Office の原本と同じファイルなので、どちらかを開いたことがあればキャッシュから読む
- **WebGPU か WebGL2 が要る。** EZPZ は canvas の 2D で描いていた。どちらも使えないブラウザでは、
  Office と同じく描けなかったことを示して抽出テキストへ案内する（ADR-065）
- **一太郎の忠実度を上流に預ける。** 字下げのずれのような崩れは、KUKAN では直せない。見つけたら
  上流に報告し、直った版に上げる。崩れている文書でも、抽出テキストのタブで本文は読める
- **一太郎の文書に、Office の閲覧の画面（ルーラー・ステータスバー）が付く。** EZPZ はページだけを
  描いていた

## 結果

- 原本を描く仕組みが ibisOffice 1 つになる。版を上げるときに見比べる対象も 1 つになる
- Rust のビルドと、開発者の機械で作ったバイナリのコミットがなくなる（ADR-051 決定 7 の「配布」）。
  ibisOffice はビルドのときに上流のリリースから取り、SHA-256 で照合する（ADR-065 決定 1）

## 関連

- ADR-051（一太郎のテキスト抽出。決定 7 の原本の部分をこの ADR が置換する）
- ADR-065（Office の原本を ibisOffice で描く）
