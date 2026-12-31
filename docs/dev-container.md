# 開発コンテナ（dev container）

[標準の開発フロー](development-flow.md)を、手元に道具をそろえずに始めるための環境。使うかどうかは任意で、
`README.md` の手順で直接そろえてもよい。

入っているもの: Node.js・pnpm・Claude Code・Codex CLI・GitHub CLI・AWS CLI・ExifTool。PostgreSQL・ストレージ・
OpenSearch・Ollama などのサービスは入っておらず、**ホストで動かしているルートの `compose.yml` のものを使う**。

## 始め方

要るもの: Docker（メモリ 8 GB 以上を割り当てる）と、dev container に対応したエディター（VS Code と Dev Containers
拡張機能など）か [Dev Container CLI](https://github.com/devcontainers/cli)。Windows では WSL の中に clone する
（`C:\` などに clone したものは開けない）。

1. ホストで、`README.md` の手順 2 のとおり `.env` を作り、手順 3 の `compose.override.yml` をコピーする
2. VS Code では「Dev Containers: Reopen in Container」。CLI では次のとおり

   ```bash
   devcontainer up --workspace-folder .
   devcontainer exec --workspace-folder . bash
   ```

   サービスのうち、動いていないものは、開くたびに起動する。初回はサービスのイメージ（数 GB）の取得とビルド、
   `pnpm install` に時間がかかる。ホストで入れた `node_modules` があれば、入れ直される

3. コンテナの中でサインインする。Claude Code・Codex・GitHub CLI の情報は専用のボリュームに残り、コンテナを
   作り直しても消えない。git の設定は残らないので、作り直したらもう一度行う

   ```bash
   claude                     # 初回の案内に従う
   codex login --device-auth  # Codex を使う人だけ
   gh auth login
   gh auth setup-git          # HTTPS で push するとき
   git config --global user.name "<名前>"      # CLI で開いたとき（VS Code はホストの設定を写す）
   git config --global user.email "<メール>"
   ```

   Codex にサインインしなければ、別モデルのレビューは Fable で行う（`docs/development-flow.md` の段階 5）

4. `claude --model opus` を起動し、作業を頼む。`AGENTS.md` の案内で、標準の開発フローのとおりに進む

`pnpm dev`・`pnpm test` などは、ふだんどおり動く。`.env` もホストと同じものでよい。コンテナの中の `localhost` の
ポートは、`.devcontainer/forward-ports.sh` がそれぞれのサービスへ中継する。`OLLAMA_PORT` や `compose.override.yml` で
ポートを変えたときは、このファイルも合わせて直し、コンテナを作り直す。
画面は、VS Code がホストの http://localhost:3000 へ転送する（CLI は転送しない）。E2E テストは、先に
`pnpm exec playwright install --with-deps chromium` でブラウザーを入れる。

## ホストで開発するときとの違い

コード・git・`.env`・サービスのデータ・画面の URL と、`pnpm dev`・`pnpm test`・`pnpm test:e2e` などのコマンドは同じ。
違うのは次のところ。

|                                             | ホスト                            | 開発コンテナ                                                                                                                              |
| ------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 道具                                        | 自分で入れる                      | 入っている                                                                                                                                |
| サービスの起動                              | `docker compose up -d` を実行する | 開くと起動する                                                                                                                            |
| Docker                                      | 使える                            | 使えない。検証用のコンテナ、イメージのビルド、手動の `cdk deploy`、SSO のテストの Keycloak とウイルス検査の ClamAV の起動は、ホストで行う |
| AWS のプロファイル                          | ホストの `~/.aws` のすべて        | コンテナの `~/.aws/config` に書いたものだけ                                                                                               |
| Claude Code・Codex・GitHub CLI のサインイン | ホストのもの                      | コンテナで 1 回ずつ行う                                                                                                                   |
| Claude Code のメモリと会話の履歴            | ホストのもの                      | ホストとは別                                                                                                                              |
| 見えるファイル                              | PC の全体                         | 作業フォルダーと、コンテナの中だけ                                                                                                        |
| E2E のブラウザー                            | 一度入れれば残る                  | コンテナを作り直すたびに入れる                                                                                                            |

## AWS を使うとき

Bedrock を使う（`.env` の `AI_TYPE=bedrock`）、デプロイ先のログやメトリクスを見る、といったときだけ要る。

ホストの `~/.aws` は、コンテナから見えない。コンテナの `~/.aws/config` に、**使うプロファイルだけ**を書く。
IAM Identity Center（SSO）なら次のとおり。

```ini
[sso-session <セッション名>]
sso_start_url = <開始 URL>
sso_region = <リージョン>
sso_registration_scopes = sso:account:access

[profile <プロファイル名>]
sso_session = <セッション名>
sso_account_id = <アカウント ID>
sso_role_name = <許可セット名>
region = <リージョン>
```

`aws sso login --use-device-code --profile <プロファイル名>` でログインし、`.env` に `AWS_PROFILE=<プロファイル名>` を
書く。`.env` はホストの `pnpm dev` も読むので、プロファイルの名前はホストと同じにする。`aws` コマンドには `--profile` を
付ける。設定とログインの情報は、専用のボリュームに残る。

- 書いていないプロファイルは使えないが、**誤操作を防ぐ仕切りで、制限ではない**。SSO のログインの情報は、その人が
  入れるすべてのアカウントに通じる
- 許可セットは、弱いものを勧める。Bedrock の呼び出しと、ログ・メトリクスの閲覧で足りる
- **手動の `cdk deploy` は、ホストで行う。** イメージを作る Docker が、コンテナには無い。Linux（WSL を含む）の
  ホストなら、同じフォルダーで、コンテナの中で入れた `node_modules` のまま動く

## 困ったとき

- **`Failed to initialize: protocol not available`**（Windows と WSL）: VS Code をすべて閉じて、開き直す。
  続くときは、PowerShell で `docker context use default` を実行する
- **`The initializeCommand in the devcontainer.json failed`**: サービスを起動できなかった。その上に出ている
  `docker compose` のエラー（`.env` が無い、ポートが使用中など）を直して、開き直す
- **`network … not found` や `Command failed: docker compose` で起動しない**: コンテナを閉じている間に、
  `docker compose down` でネットワークが作り直されたか、開発コンテナの構成が変わった。コンテナも作り直す（VS Code は「Dev Containers: Rebuild
  and Reopen in Container」、CLI は `devcontainer up` に `--remove-existing-container` を付ける）。サインインの情報は残る
- **DB などにつながらない**: ホストで `docker compose ps` を見て、止まっていれば `docker compose up -d` で起動する。
  コンテナを開き直す必要は無い

## 決まりごと

- **サービスはホストのもので、データも共通。** 開発コンテナを開くと起動するが、閉じても、作り直しても止まらない。
  止めるときは、ホストで `docker compose stop` を実行する（`down` だと、次に開くときにコンテナの作り直しが要る）。
  `.env` や `compose.yml` の変更は、ホストで `docker compose up -d` を実行するとサービスに反映される
- **`pnpm dev` と E2E テストは、ホストとコンテナで同時に動かさない。** 同じ DB を使うので、互いのジョブを取り合う
- **フォルダーのパスは、ホストと同じになる。** コンテナの中かどうかは、プロンプトの `[dev container]` で見分ける。
  リポジトリの中（`.claude/worktrees/` など）の git worktree は、どちらで作っても両方で使える
- **開くのはリポジトリのルートだけ。** worktree のフォルダーを開くと、git が使えない。リポジトリの外に worktree が
  あるときは、コンテナの中で `git worktree prune` を実行しない（外の worktree の登録が消える）
- 依存パッケージは、コンテナの中で入れる。ホストで `pnpm install` をすると、入れ直しになる
- **コンテナは安全の境界ではない。** 作業フォルダーはホストと共有され、外への通信も制限していない。
  サインインの情報も中にある。Codex のサンドボックスを動かすために、Docker の既定の制限（seccomp と AppArmor）も
  外している。信用できないコードを開かず、`--dangerously-skip-permissions` は使わない
- 消すときは、ホストのリポジトリのルートで `docker compose ls -a` で名前を確かめ、
  `docker compose -p <名前> -f .devcontainer/compose.yml down --volumes` を実行する。コンテナとサインインの情報が消え、
  サービスとデータは残る
