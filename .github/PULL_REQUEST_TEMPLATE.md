<!-- Title: English, Conventional Commits — e.g. "feat(api): add ..." -->
<!-- タイトルは英語で、Conventional Commits の形式にしてください -->

## What and why / 変更の内容と理由

<!-- Link the issue where this change was agreed. / 合意した Issue へのリンクを付けてください -->

## How it was tested / 確認したこと

## Verification record / 検証の記録

<!-- What you did, what it found, what you changed; or "none found", or "skipped" and why.
     See docs/development-flow.md (in Japanese). Another tool or a person can stand in for the ones named. -->
<!-- したこと・指摘・対応を書いてください。無ければ「指摘なし」、省いたら「省略」と理由。
     docs/development-flow.md を参照。ほかの道具や人のレビューでもかまいません -->

- Adversarial check / 敵対的検証:
- Simplification / シンプリファイ:
- Review by another model (Codex, else Fable) / 別モデルのレビュー（Codex、使えなければ Fable）:
- Last commit that review saw / そのレビューが最後に見たコミット:

## Checklist / チェックリスト

- [ ] `pnpm lint`, `pnpm typecheck`, `pnpm format` and `pnpm test` pass (documents only: `pnpm format`) / すべて通る（文書だけなら `pnpm format`）
- [ ] Tests are added or updated / テストを足した、または直した
- [ ] External contributors: I have signed the [CLA](https://github.com/kukan-project/kukan/blob/main/CLA.md) / 社外の方: CLA に署名した
