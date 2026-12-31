# Contributing to KUKAN / KUKAN への貢献

Thank you for your interest in KUKAN!

KUKAN に関心をお寄せいただきありがとうございます。

## Current Status / 現在の状況

KUKAN is in active development. We accept pull requests **from invited
contributors only**, a small group for now. Bug reports and feature
requests are open to everyone. If you would like to contribute code, say so
in an issue about the change you have in mind. We cannot invite everyone
who asks.

KUKAN は活発に開発中です。プルリクエストは当面、**招待したコントリビューター
からのみ**受け付けています。バグ報告と機能要望は、どなたからでも歓迎します。
コードでの貢献を希望される方は、取り組みたい変更についての Issue でお知らせ
ください。ご希望に添えない場合もあります。

## Bug Reports and Feature Requests / バグ報告と機能要望

We welcome bug reports and feature requests via
[GitHub Issues](https://github.com/kukan-project/kukan/issues). When
filing an issue, please include:

バグ報告や機能要望は
[GitHub Issues](https://github.com/kukan-project/kukan/issues) で受け付けて
います。Issue を作成する際は、以下の情報を含めてください。

- A clear and descriptive title / 明確で分かりやすいタイトル
- Steps to reproduce the problem (for bugs) / 再現手順（バグの場合）
- Expected and actual behavior / 期待される動作と実際の動作
- Your environment (OS, Node.js version, browser) / 環境情報（OS、Node.js バージョン、ブラウザ）

## How a Contribution Is Accepted / コントリビューションの流れ

1. **Agree on the change in an issue** before writing code: what it does,
   and what it leaves out. A change to the design needs an ADR, and we
   decide in the issue who writes it.
2. **Sign the CLA.** Post the statement at the end of the
   [Individual Contributor License Agreement](CLA.md) as a comment on that
   issue. We need it before we can invite you, so that the project can
   continue to be offered under its dual-licensing model (AGPL-3.0 +
   commercial). If you contribute as part of your job, get your employer's
   permission first (section 5 of the CLA).
3. **Open a pull request** from your fork to `main`. Keep it small; split a
   large change into pull requests that can each be reviewed alone.
4. **Review** happens on that pull request.
5. **We import the approved change** into our development branch, where it
   goes through the full test suite again. We may resolve conflicts,
   renumber migrations or make small adjustments there.
6. **It ships in the next release.** The change reaches `main` with the
   release, as a commit that credits you as a co-author. We then close your
   pull request with a link to that commit, so GitHub shows it as "Closed",
   not "Merged".

Use your
[GitHub noreply address](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address)
for your commits if you want to keep your email private. The co-author
credit uses your GitHub user name and noreply address.

Please do not include changes to these in a pull request; ask in the issue
if you need one, and we will make it: `.github/`, dependencies and
`pnpm-lock.yaml`, `scripts` in any `package.json`, Dockerfiles and
`AGENTS.md` / `CLAUDE.md`.

Never report or fix a security vulnerability in a public issue or pull
request. Follow [SECURITY.md](SECURITY.md).

1. **コードを書く前に、Issue で変更に合意します。** 何をするか、何をしないかを
   決めます。設計を変えるものには ADR が要り、誰が書くかも Issue で決めます。
2. **CLA に署名します。** [Individual Contributor License Agreement (CLA)](CLA.md)
   の末尾にある声明を、その Issue にコメントしてください。デュアルライセンス
   モデル（AGPL-3.0 + 商用）を維持するために必要なもので、署名の後に招待します。
   業務として貢献する場合は、先に雇用者の許可を得てください（CLA 第 5 条）。
3. **フォークから `main` 宛てにプルリクエストを出します。** 小さく保ち、大きな
   変更は、それぞれ単独でレビューできるプルリクエストに分けてください。
4. **レビュー**はそのプルリクエストで行います。
5. **承認した変更を、メンテナーが開発ブランチに取り込みます。** そこで全テストを
   もう一度走らせます。競合の解消、マイグレーションの番号の振り直し、小さな調整を
   メンテナーが行うことがあります。
6. **次のリリースに入ります。** 変更はリリースのときに、あなたを共同作成者
   （co-author）として記したコミットで `main` に入ります。その後、コミットへの
   リンクを付けてプルリクエストを閉じます。GitHub の表示は「Merged」ではなく
   「Closed」になります。

メールアドレスを公開したくない場合は、コミットに
[GitHub の noreply アドレス](https://docs.github.com/ja/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address)
を使ってください。共同作成者の表記には、GitHub のユーザー名と noreply アドレスを
使います。

次のものへの変更は、プルリクエストに含めないでください。必要なときは Issue で
相談いただければ、メンテナーが行います: `.github/`、依存パッケージと
`pnpm-lock.yaml`、`package.json` の `scripts`、Dockerfile、`AGENTS.md` /
`CLAUDE.md`。

セキュリティ脆弱性は、公開の Issue やプルリクエストで報告・修正しないでください。
[SECURITY.md](SECURITY.md) の手順に従ってください。

## Requirements for Contributions / 貢献の要件

These rules apply to the project's own changes and to contributions
alike:

- **Coding conventions**: naming, imports, error handling, database and
  test rules are in [AGENTS.md](AGENTS.md) (in Japanese), under
  「コーディング規約」. Design decisions are recorded as ADRs in
  [docs/adr/](docs/adr/).
- **Pull request titles** are in English and follow
  [Conventional Commits](https://www.conventionalcommits.org/)
  (`feat`, `fix`, `docs`, `test`, ...); a check enforces it. The
  title becomes the commit message.
- **Before committing**, `pnpm lint`, `pnpm typecheck` and `pnpm format`
  must pass. A change to documents alone only needs `pnpm format`.

プロジェクト自身の変更にも、コントリビューションにも、同じ規則を適用します。

- **コーディング規約**: 命名・インポート・エラー処理・データベース・テストの
  規則は [AGENTS.md](AGENTS.md) の「コーディング規約」にあります。設計判断は
  ADR として [docs/adr/](docs/adr/) に記録しています。
- **プルリクエストのタイトル**は英語で、
  [Conventional Commits](https://www.conventionalcommits.org/ja/) に従います
  （`feat`・`fix`・`docs`・`test` など）。チェックで確かめます。
  タイトルがコミットメッセージになります。
- **コミットの前に** `pnpm lint`・`pnpm typecheck`・`pnpm format` が通ること。
  文書だけの変更は `pnpm format` だけでかまいません。

## Recommended Workflow / 推奨する開発の流れ

We develop KUKAN with [Claude Code](https://code.claude.com/docs/) (Opus),
and have a different model check the result: Codex where it is available,
otherwise Fable. We recommend the same to contributors. It is not required:
other tools, or a review by another person, are fine as long as the pull
request says what was checked.

1. Implement, with tests, and pass the checks above.
2. **Adversarial check**: have an agent that has not seen your reasoning look
   for the cases where the change is wrong or breaks.
3. **Simplify**: run `/simplify`.
4. **Review by another model**, before opening the pull request:
   Codex, with the model and the command given in stage 5 of
   [the flow](docs/development-flow.md) (the base is `upstream/main`,
   `upstream` being this repository, freshly fetched), or Fable. Repeat until
   it finds nothing, or say why you did not accept a finding.
5. Open the pull request and fill in its "Verification record".

The adversarial check and `/simplify` can be skipped for a minor change such
as a typo. An ADR or a specification is not minor. On some plans Fable is
billed on top of the plan's own limits. [AGENTS.md](AGENTS.md) points agents to this
flow, so Claude Code follows it by itself; the details are in
[docs/development-flow.md](docs/development-flow.md), and known pitfalls of
the local environment and the tests in
[docs/development-notes.md](docs/development-notes.md) (both in Japanese).

KUKAN は [Claude Code](https://code.claude.com/docs/)（Opus）で開発し、別の
モデル（Codex、使えなければ Fable）で検証しています。コントリビューターの方にも
同じ流れを推奨しますが、必須ではありません。何を確かめたかがプルリクエストの
「検証の記録」に書かれていれば、ほかの道具や、ほかの人によるレビューでも
かまいません。Fable は、プランによっては利用枠と別に課金されます。手順は
[docs/development-flow.md](docs/development-flow.md) に
あります。[AGENTS.md](AGENTS.md) がエージェントに案内するので、Claude Code は
自動でこのとおりに進めます。手元の環境やテストの落とし穴は
[docs/development-notes.md](docs/development-notes.md) にまとめています。

## Tests / テスト

A pull request that adds or changes functionality adds or updates its
tests in the same pull request. CI runs every suite on every pull request
that changes code, and measures coverage once a week on the development
branch.

- Unit tests: Vitest (`*.test.ts`); integration tests against a real
  PostgreSQL: Vitest (`*.integration.test.ts`); end-to-end tests:
  Playwright (`*.e2e.ts`). Tests go in a `__tests__/` directory next to
  the code.
- Tests are type-checked like the code they test.
- `pnpm test` runs the unit and integration suites (integration needs the
  Docker Compose services); `pnpm test:coverage` adds coverage.
- `pnpm check:bundle` checks the JavaScript the pages load at the start: its
  size, and that public pages carry no Zod. It reads the web app's last
  production build, so run `pnpm build` first. CI runs it.
- `pnpm test:e2e` runs the end-to-end suite against its own copy of the
  app: it recreates the `kukan_e2e` database, the `kukan-e2e` bucket and
  search indices, builds the web app and serves it on port 3100 with a
  worker on 3101, so it does not touch your dev data or need `pnpm dev`.
  It needs the Docker Compose services; the SSO tests also need Keycloak
  (`docker compose --profile sso up -d keycloak`) and are skipped without it.

機能を足したり変えたりするプルリクエストは、同じプルリクエストでテストを
足すか直します。CI はコードを変えるすべてのプルリクエストで全テストを走らせ、
開発ブランチでは週に 1 回カバレッジも取ります。

- ユニットテストは Vitest（`*.test.ts`）、実際の PostgreSQL に対する統合テストは
  Vitest（`*.integration.test.ts`）、E2E テストは Playwright（`*.e2e.ts`）。
  テストはコードの隣の `__tests__/` ディレクトリに置きます。
- テストも、テストするコードと同じく型検査します。
- `pnpm test` でユニットテストと統合テストを走らせます（統合テストには
  Docker Compose のサービスが要ります）。`pnpm test:coverage` でカバレッジも
  取ります。
- `pnpm check:bundle` は、ページが最初に読み込む JavaScript を確かめます
  （大きさと、公開ページに Zod が入っていないこと）。web の本番ビルドを読むので、
  先に `pnpm build` を実行します。CI でも走ります。
- `pnpm test:e2e` は E2E テスト専用のアプリに対して走ります。`kukan_e2e`
  データベース、`kukan-e2e` のバケットと検索の索引を作り直し、web をビルドして
  3100 番で、worker を 3101 番で動かします。開発用のデータには触れず、
  `pnpm dev` も要りません。Docker Compose のサービスは要ります。SSO のテストには
  Keycloak も要り（`docker compose --profile sso up -d keycloak`）、無ければ飛ばします。

## Database Migrations / データベースのマイグレーション

The schema is defined in `packages/db/src/schema/`, and migrations are
generated from it with Drizzle Kit into `packages/db/drizzle/`. The Worker
applies pending migrations when it starts, all in one transaction.

- **Generating**: edit the schema, run
  `pnpm --filter @kukan/db db:generate`, then `pnpm format`. Commit the
  three generated files together: the `.sql`, its `meta/NNNN_snapshot.json`
  and `meta/_journal.json`. If another pull request took the same number,
  merge the development branch and generate again; do not renumber by hand.
- **Hand-written SQL**: you may add SQL to a generated migration when
  existing rows need it in the same step — a backfill, or moving data
  before a column goes. Put it where it must run: SQL that reads a column
  or table the migration drops goes before that `DROP`, not at the end.
  Keep comments in the SQL to one line and explain in the pull request.
- **Old code runs against the new schema.** During a deployment the
  previous release's processes keep running after the migration is
  applied. A migration must leave that code working:
  - add a column as nullable, or with a default — never `NOT NULL` without
    one;
  - to drop or rename a column, first release code that no longer uses it,
    and drop it in a later release;
  - to change what a value means, add a new column and move to it.
- **No down migrations.** To undo a change, write a new migration forward.
- **Do not break the previous release.** Split a change into expand and
  contract releases as above, so that no migration stops the previous
  images from running. If that cannot be avoided, the migration is a
  breaking change: mark the pull request title with `!`, and give the
  deployment procedure in the release notes — stop the old processes before
  the new Worker migrates (on Docker Compose, `down` before `up`), and say
  that rolling the images back will not restore them.
- **Locks**: DDL waits at most 5 seconds for a table lock and is retried,
  but every query on that table queues behind it while it waits. Avoid
  statements that rewrite a large table. `CREATE INDEX CONCURRENTLY` cannot
  run inside the migration transaction.
- **Tests**: add a new table to `cleanDatabase()` in the API and Worker
  test helpers. If a change alters the SQL that a query emits, update the
  snapshots in `packages/api/src/__tests__/services/sql-shape.integration.test.ts`
  in the same pull request so the difference can be reviewed.
- **Documents**: a new table, or a change to a table's role or its `state`
  values, updates [docs/design-v4.md](docs/design-v4.md) §6.

スキーマは `packages/db/src/schema/` に定義し、マイグレーションはそこから
Drizzle Kit で `packages/db/drizzle/` に生成します。Worker が起動時に、
未適用のマイグレーションを 1 つのトランザクションで適用します。

- **生成**: スキーマを編集し、`pnpm --filter @kukan/db db:generate`、続けて
  `pnpm format` を実行します。生成される 3 つのファイル（`.sql`、
  `meta/NNNN_snapshot.json`、`meta/_journal.json`）は一緒にコミットします。
  他のプルリクエストと番号が重なったら、開発ブランチを取り込んで生成し直します。
  番号を手で付け替えないでください。
- **手で書く SQL**: 既存の行に同じ段階で手当てが要るとき（バックフィル、列を
  消す前のデータの移し替え）は、生成されたマイグレーションに SQL を足して
  かまいません。走るべき位置に置きます。同じマイグレーションが消す列や表を
  読む SQL は、末尾ではなくその `DROP` より前に置きます。SQL 内のコメントは
  1 行にとどめ、説明はプルリクエストに書きます。
- **古いコードが新しいスキーマで動きます。** デプロイ中は、マイグレーションの
  適用後も前のリリースのプロセスが動き続けます。マイグレーションはそのコードを
  壊してはいけません。
  - 列は null を許すか、既定値付きで足します。既定値の無い `NOT NULL` にしません
  - 列を消す・名前を変えるときは、先にその列を使わないコードをリリースし、
    消すのは後のリリースにします
  - 値の意味を変えるときは、新しい列を足してそちらへ移します
- **down マイグレーションは書きません。** 変更を取り消すときは、前に進む新しい
  マイグレーションを書きます。
- **前のリリースを壊しません。** 上のとおり拡張と縮小のリリースに分け、どの
  マイグレーションも前のイメージを動かなくしないようにします。避けられない
  ときは破壊的変更です。プルリクエストのタイトルに `!` を付け、リリースノートに
  デプロイの手順を書きます。新しい Worker がマイグレーションを適用する前に古い
  プロセスを止めること（Docker Compose では `up` の前に `down`）、イメージを
  戻しても元には戻らないことです。
- **ロック**: DDL は表のロックを最大 5 秒待って再試行しますが、待っている間は
  その表への問い合わせがすべて後ろに並びます。大きな表を書き換える文は避けます。
  `CREATE INDEX CONCURRENTLY` はマイグレーションのトランザクションの中では
  使えません。
- **テスト**: 新しい表は API と Worker のテストヘルパーの `cleanDatabase()` に
  足します。クエリが発行する SQL が変わるときは、同じプルリクエストで
  `packages/api/src/__tests__/services/sql-shape.integration.test.ts` の
  スナップショットを更新し、差分をレビューできるようにします。
- **文書**: 表を足した、または表の役割や `state` の値を変えたときは、
  [docs/design-v4.md](docs/design-v4.md) §6 を直します。

## License / ライセンス

By contributing to KUKAN, you agree that your contributions will be
licensed under the [GNU Affero General Public License v3.0](LICENSE) and
that you grant the rights described in the [CLA](CLA.md).

KUKAN に貢献することにより、あなたの貢献が
[GNU Affero General Public License v3.0](LICENSE) の下でライセンスされること、
および [CLA](CLA.md) に記載された権利を付与することに同意したものとみなされます。
