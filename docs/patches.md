# ライブラリへのパッチ

`patches/` のパッチ（`pnpm patch` で当てている変更）の一覧。それぞれ、なぜ要るか、いつ外せるか、当て直し方を書く。
パッチを足す・外すときは、ルートの `package.json` の `pnpm.patchedDependencies` とこの一覧を一緒に直す。

パッチは版ごとに当たる。依存を更新して版が変わると、`pnpm install` が `ERR_PNPM_UNUSED_PATCH` で止まる。
そのときは次の順で直す。

1. 新しい版で要らなくなっていないかを、下の「外せるとき」で確かめる
2. まだ要るなら `pnpm patch <パッケージ>@<新しい版>` で同じ変更を当て直し、`pnpm patch-commit` で書き出す
3. 古いパッチのファイルを消し、「確かめ方」のテストを通す。パッチが当たっても効いていないことがある

## 一覧

### `pdfjs-dist`

- **変更:** `buildFontPaths` が何もせずに戻る
- **理由:** Node.js の pdf.js は、フォントを読むたびに全グリフを描画用の線に変え、文書を閉じるまで持ち続ける。
  KUKAN は描画しない。日本語のフォントを何度も読み直す PDF で、数 MB のファイルが 3 GB を超えるメモリを使った
- **外せるとき:** 上流が、描画しない読み取りで線を作らなくなったとき
- **当て直し:** `officeparser` が決まった版の `pdfjs-dist` を使うので、`officeparser` の更新でも版が変わる。
  `legacy/build/pdf.worker.mjs` の `buildFontPaths` を直す
- **確かめ方:** `apps/worker/src/__tests__/pdfjs-patch.test.ts`

### `officeparser`

- **変更:** 設定 `headingDetection` に `'tags'` を足す。PDF のタグが示す見出しだけを使う
- **理由:** 元の版は、文字の大きさから推定した見出しと、タグの見出しを区別せずに返す
- **外せるとき:** 提案した `'tags'` は上流に入った（harshankur/officeParser#117。8.5.0 の型定義で確認）。`officeparser` を
  その版以降へ上げるときに外す。`pdfjs-dist` の版も変わるので、そちらのパッチは見直す
- **当て直し:** 動作を変えるのは `textLayout.js` の `headingLevel` だけで、ほかは型定義の 2 か所。`headingSized` は番号付きの行をリストと見なす
  判定にも使われていて、変えると本文が変わる
- **確かめ方:** `apps/worker/src/__tests__/officeparser-patch.test.ts`。パッチを外した後もそのまま使える

### `@better-auth/sso`

- **変更:** 設定 `fallbackEmail` を足す。`email` のクレームが無いとき、検証済みの ID トークンのクレームから代わりの
  メールアドレスを決める
- **理由:** 元の版は、`email` が無いと KUKAN の処理を呼ぶ前にログインを失敗させる（ADR-076）
- **外せるとき:** 上流に同じことをする口ができたとき。Better Auth 1.8 の正式版で確かめる
- **確かめ方:** `packages/api/src/__tests__/auth/sso-sign-in.integration.test.ts`（`email` の無い利用者の節）。
  E2E テストはこの場合を通らない

### `yazl`

- **変更:** CRC-32 の計算を、JavaScript の実装から Node.js の `zlib.crc32` に替える
- **理由:** データセットを ZIP にするときの計算が、およそ 10 倍速くなる（ADR-080）
- **外せるとき:** thejoshwolfe/yazl#97 が入った版が出たとき
- **確かめ方:** 出力は変わらないので、ZIP のテストが通ればよい

## パッチではない回避

上流の挙動に合わせて、コードの側で避けているもの。

- **Node.js の zstd の展開は、つながった複数のフレームのうち最初の 1 つしか返さないことがある。** 残りは
  エラーも出さずに捨てられる（Node.js 26.15.0 で確認）。`*.ndjson.zst` の成果物は 1 フレームで書く。
  フレームに分けて部分的に読む形へ変えるなら、すべての読み手をフレーム単位の展開に替える
