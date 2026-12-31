# Changelog

All notable changes to KUKAN are documented in this file (English / 日本語).
This project adheres to [Semantic Versioning](https://semver.org/).

The #nnn references are internal change-tracking numbers, not issues or pull requests on this repository.
本文中の #nnn は開発時の内部管理番号であり、このリポジトリの issue・PR 番号ではありません。

## [0.67.0] - 2027-01-01

**Highlights**

- **Registered files can be scanned for malware.** An uploaded file is held back until its scan ends, and a file in which malware is found is no longer served. It uses Amazon GuardDuty on AWS and ClamAV on Docker Compose, and is off by default (see Upgrade Notes) (#1703, #1716).
- **KUKAN can tell other systems when a dataset is published or withdrawn.** Register a webhook, and KUKAN sends it an event, so that the receiving side can post a notice or send mail (#1705).
- **HTML resources are shown as web pages.** An uploaded HTML file is drawn as the page it writes, and a link to an external page shows that page where its site allows it. **Showing an external page connects the viewer's browser to that site without a click** (see Upgrade Notes) (#1683, #1684).
- **Private datasets are easy to tell apart.** They carry a "Private" mark in lists and on their own pages for the people who can see them (#1722).

**Features**

- Malware scan: registering a file is not held up, and table previews, extracted text, search and the data API keep working during a scan. If there is no result after an hour, the file is served unscanned. Files that cannot be looked into, such as password-protected ZIP files, stay available (#1703).
- Malware scan: a file in which malware is found is kept, not deleted. A sysadmin can serve it again if the find was false, and this is recorded in the audit log (#1703).
- Malware scan: files at external URLs are scanned after KUKAN fetches them. A find stops downloads through KUKAN, but not from the original site (#1703).
- Health Check in the admin dashboard is now split into Broken links and Malware scan. Malware scan lists the files by result, and can scan the files being served that have no result yet, or all of them again. With ClamAV it also shows the date of the virus definitions and warns when they are 7 or more days old (#1717, #1720).
- The Processing tab of a resource shows its scan result and date to those who can edit the dataset (#1712).
- Webhooks: a sysadmin sets them under Site Management → Webhook. There can be several, each with its own events and signing secret, and a test can be sent from the screen. The guide explains how to receive them, check the signature, and what happens when one fails: https://kukan.dev/en/system-admin-guide/webhook/ (#1705, #1709).
- Uploaded HTML: "Web view" shows files of up to 16 MB. Scripts and forms do not run, and images and styles kept outside the file are not loaded. A note is shown when a file has scripts or such images and styles (#1683).
- External HTML: "Web view" opens first where the linked site lets any site embed its page. A site that allows only certain sites, even this one, is shown as text. It is not offered for `http://` links, or on KUKAN sites served over `http://` (#1684).

**Improvements**

- Dataset management lists public and private datasets together under Active, with a Visibility filter to narrow them. Drafts can now be filtered by category, also through the API (`groups` with `state=draft`) (#1723).
- Dataset, organization, resource processing and health check screens switch lists with tabs instead of cards. The organization tabs are shown to sysadmins only (#1717, #1718).
- The Markdown preview now has its tabs in the same order as other formats: Original, Formatted, Extracted text. It still opens on Formatted (#1683).
- Site metadata entries stay on one line at ordinary window widths (#1719).
- API: `GET /admin/jobs/stats` and `GET /admin/health/stats` return `0` for a status with nothing in it, instead of leaving it out (#1718).

**Security**

- Next.js is updated to 16.5.3 and Hono to 5.0.6, which include security fixes. DuckDB's Node.js package is updated to a version with memory-safety fixes (#1690, #1694).
- The bundled Node.js is updated to 26.15.1 (#1724).

**Upgrade Notes** (for system administrators)

- Two migrations are applied automatically. They only add three tables. No setting has to be changed and no reprocessing is needed.
- **External web pages**: when the preview of an external HTML resource scrolls into view, the viewer's browser connects to the linked site. That site, and any services the page embeds, see the viewer's IP address (the referring address is not sent). No setting turns this off, so if your site's privacy policy lists external connections, add this one.
- **External pages already registered** get the web view after the periodic link check, within about a day by default, without reprocessing. Where that check is turned off (`HEALTH_CHECK_ENABLED=false`), reprocess them with "Fetch the file from its URL again" selected.
- **Webhooks**: add them after the deployment has finished. Until then, a worker of the old version may discard the events.
- **To turn on the malware scan on AWS**, set `malwareScan: true` on the environment or a site in `environments.ts` and deploy. GuardDuty bills by the number and size of the files scanned.
- **To turn it on with Docker Compose**, set `MALWARE_SCAN=true` in `.env.prod` and add `--profile clamav` to the start command. Allow about 4 GB of memory and at least 1 CPU for ClamAV. On a closed network, the virus definitions also have to be updated regularly. The guide has the steps: https://kukan.dev/en/system-admin-guide/#malware-scanning
- **Where several sites share one host**, the steps to turn it on differ, and sites that do not use the scan need a setting too: see `docker/multi-site/README.md`.
- **Turn the scan on after this update has finished**, in a deployment of its own. In the same deployment, a worker of the old version may discard a scan, and that file then cannot be downloaded for up to an hour.
- **To scan the files you already had**, run "Scan files with no result or timed out" under Health Check → Malware scan once the scan is on. It covers the files being served now, not earlier versions or anything in the trash.
- **A program that downloads right after uploading has to wait and retry.** Where the scan is on, downloading an uploaded file, or a preview that reads the original such as a PDF or an image, answers `409` with `Retry-After` until the scan ends, and `403` if malware was found. A dataset's ZIP also answers `409` while one of its files is being scanned, and leaves out files in which malware was found.
- **Known limit**: with ClamAV, a single file inside a ZIP that is close to 2 GB or larger is reported clean without being scanned.
- **What was tested**: on AWS, a scan of an upload, detection of a test file, and a scan of 654 existing files, which took about 4 minutes. Sending a webhook from AWS and showing web pages in Safari have not been tested.

---

**ハイライト**

- **登録されたファイルを、ウイルス検査できるようになりました。** アップロードしたファイルは、検査が終わるまで配信を保留します。ウイルスが見つかったファイルは、配信を止めます。AWS では Amazon GuardDuty、Docker Compose では ClamAV を使います。既定はオフです（「更新時の注意」を参照）（#1703、#1716）。
- **データセットの公開や取り下げを、外のシステムへ知らせられるようになりました。** webhook の送信先を登録すると、KUKAN がイベントを送ります。受け取る側で、お知らせの投稿やメールの送信に使えます（#1705）。
- **HTML のリソースを、ウェブページとして表示するようになりました。** アップロードした HTML はページの形で描きます。外部のページへのリンクは、相手のサイトが許可していれば、そのページを表示します。**外部のページの表示では、閲覧者のブラウザが、クリックしなくても相手のサイトへ接続します**（「更新時の注意」を参照）（#1683、#1684）。
- **非公開のデータセットを、見分けやすくしました。** 見る権限のある人の画面で、一覧とデータセットのページに「非公開」の印が付きます（#1722）。

**新機能**

- ウイルス検査：検査中もファイルの登録は待たされず、表のプレビュー、抽出テキスト、検索、データ API は使えます。1 時間たっても結果が出なければ、検査しないまま配信します。パスワード付きの ZIP など、中を検査できないファイルは配信を続けます（#1703）。
- ウイルス検査：ウイルスが見つかったファイルは、消さずに残します。誤検知のときはシステム管理者が配信を再開でき、監査ログに残ります（#1703）。
- ウイルス検査：外部 URL のファイルは、KUKAN が取り込んだ後に検査します。見つかると KUKAN からのダウンロードを止めますが、元のサイトからの取得は止められません（#1703）。
- 管理画面の「ヘルスチェック」を、「リンク切れ」と「ウイルス検査」に分けました。「ウイルス検査」では、検査の結果ごとにファイルを一覧でき、いま配信しているファイルのうち未検査のもの、またはすべてを、まとめて検査できます。ClamAV では、ウイルスの定義の日付も表示し、7 日以上古いと警告します（#1717、#1720）。
- リソースの「処理状況」タブに、ウイルス検査の結果と日時を表示します。見られるのは、データセットを編集できる人だけです（#1712）。
- webhook：システム管理者が「サイト管理」の「Webhook」で設定します。送信先は複数登録でき、送るイベントと署名の鍵を送信先ごとに持ちます。画面からテスト送信もできます。受け取り方、署名の確かめ方、送り直しの決まりはガイドにあります：https://kukan.dev/ja/system-admin-guide/webhook/ （#1705、#1709）
- アップロードした HTML：「ウェブ表示」で、16 MB までのファイルを表示します。スクリプトとフォームは動かず、ファイルの外にある画像やスタイルは読み込みません。スクリプトや外部の画像・スタイルがあるファイルでは、その旨を表示します（#1683）。
- 外部の HTML：相手のサイトが埋め込みを制限していなければ、「ウェブ表示」を最初に開きます。特定のサイトにだけ許可しているページは、KUKAN のサイトが含まれていてもテキストで表示します。`http://` のリンクと、`http://` で公開している KUKAN のサイトでは使えません（#1684）。

**改善**

- データセット管理の「登録済」タブに、公開と非公開のデータセットをまとめて並べ、「公開状態」で絞り込めるようにしました。下書きもカテゴリーで絞り込めます。API でも同じです（`state=draft` での `groups`）（#1723）。
- データセット管理、組織管理、リソース処理状況、ヘルスチェックの一覧を、カードではなくタブで切り替えるようにしました。組織管理のタブは、システム管理者にだけ表示します（#1717、#1718）。
- Markdown のプレビューのタブを、ほかの形式と同じ「原本、整形表示、抽出テキスト」の順にしました。最初に開くのは、これまでどおり「整形表示」です（#1683）。
- 「サイトのメタデータ」を、ふつうのウィンドウ幅で 1 件 1 行に収まるようにしました（#1719）。
- API：`GET /admin/jobs/stats` と `GET /admin/health/stats` は、該当が無い状態も省かずに `0` で返します（#1718）。

**セキュリティ**

- セキュリティの修正を含む Next.js 16.5.3 と Hono 5.0.6 に更新しました。DuckDB の Node.js 用パッケージも、メモリの扱いの不具合を直した版に更新しました（#1690、#1694）。
- 同梱する Node.js を 26.15.1 に更新しました（#1724）。

**更新時の注意**（システム管理者向け）

- マイグレーションが 2 件あり、自動で適用されます。テーブルを 3 つ足すだけです。変えなければならない設定はなく、再処理も要りません。
- **外部のページの表示**：外部の HTML のリソースのプレビューが画面に入ると、閲覧者のブラウザがリンク先のサイトへ接続します。リンク先と、そのページが埋め込んでいるサービスには、閲覧者の IP アドレスが伝わります（参照元の URL は送りません）。止める設定はないので、プライバシーポリシーに外部への接続を書いているサイトは、これも書き足してください。
- **登録済みの外部のページ**は、定期的なリンクの確認の後（既定では 1 日ほど）に表示できるようになり、再処理は要りません。リンクの確認を止めているサイト（`HEALTH_CHECK_ENABLED=false`）では、「URL からファイルを取得し直す」を選んで再処理すると使えます。
- **webhook**：送信先は、デプロイが終わってから設定してください。それまでは、前の版の worker がイベントを捨てることがあります。
- **AWS でウイルス検査をオンにするには**、`environments.ts` の環境かサイトのエントリに `malwareScan: true` を書いてデプロイします。GuardDuty の料金が、検査したファイルの数と大きさに応じてかかります。
- **Docker Compose でオンにするには**、`.env.prod` に `MALWARE_SCAN=true` を書き、起動のコマンドに `--profile clamav` を足します。ClamAV には、メモリ約 4 GB と CPU 1 つ以上を見込んでください。閉域網では、ウイルスの定義ファイルの定期的な更新も要ります。手順はガイドにあります：https://kukan.dev/ja/system-admin-guide/#ウイルス検査
- **1 台に複数のサイトを置く構成**では、オンにする手順が違い、検査を使わないサイトにも設定が要ります。`docker/multi-site/README.md` を参照してください。
- **ウイルス検査は、この版への更新が終わってから、別のデプロイでオンにしてください。** 同じデプロイでオンにすると、前の版の worker が検査を捨て、そのファイルを最長 1 時間ダウンロードできなくなることがあります。
- **前からあるファイルを検査するには**、オンにした後に「ヘルスチェック」の「ウイルス検査」で「未検査・時間切れのファイルを検査」を実行します。対象は、いま配信しているファイルです。過去の版と、ゴミ箱にあるデータセットやリソースのファイルは含みません。
- **アップロードの直後にダウンロードするプログラムは、待ってからやり直す必要があります。** ウイルス検査がオンのサイトでは、アップロードしたファイルのダウンロードと、PDF や画像など原本を使うプレビューが、検査が終わるまで `409`（`Retry-After` 付き）、ウイルスが見つかると `403` を返します。データセットの ZIP も、検査中のファイルがあると `409` になり、ウイルスが見つかったファイルは除きます。
- **既知の限界**：ClamAV では、ZIP の中の 1 つのファイルが 2 GB に近いか、それより大きいと、検査しないまま「問題なし」になります。
- **試した範囲**：AWS で、アップロードしたファイルの検査、テスト用ファイルの検出、登録済みの 654 ファイルの一括検査（約 4 分）を確かめました。AWS からの webhook の送信と、Safari でのウェブページの表示は試していません。

## [0.66.1] - 2026-12-28

**Highlights**

- **Excel and BI tools can read tables over OData again on AWS.** Since 0.48.0, every request for a table's rows over OData failed with a 500 error on sites whose storage is reached over HTTPS, which includes every site on AWS. Update if your users connect Excel or a BI tool to KUKAN (#1680).

**Bug Fixes**

- OData: the database engine that reads the tables, DuckDB, was kept from every local file, and from version 2.0 that included the certificates it checks the storage's HTTPS connection with. It may now read those certificates and the site's own storage bucket, and nothing else. Until now it was not kept from other buckets (#1680).

**Upgrade Notes** (for system administrators)

- There is no migration and no setting to change. No reprocessing is needed.
- **Who is affected**: sites on AWS, and Docker Compose sites whose `S3_ENDPOINT` is `https://`. Sites that use the bundled storage over `http://` worked, and work as before. Table previews, SQL queries, the REST API and MCP were not affected.
- If you are updating from 0.65.0 or earlier, read the Upgrade Notes of 0.66.0 first.

---

**ハイライト**

- **AWS のサイトで、Excel や BI ツールから OData で表を読めるようになりました。** 0.48.0 から、ストレージに HTTPS で接続するサイト（AWS のサイトはすべて該当）では、OData で表の行を読むと必ずエラー（500）になっていました。利用者が Excel や BI ツールを KUKAN につないでいるサイトは、更新してください（#1680）。

**バグ修正**

- OData：表を読むデータベースエンジンの DuckDB に、サーバー内のファイルを一切読ませない設定にしていました。DuckDB 2.0 からは、ストレージとの HTTPS 接続を確かめる証明書も、この設定で読めなくなっていました。読めるものを、この証明書とそのサイトのストレージのバケットだけに改めました。これまで制限していなかった、ほかのバケットも読めなくなります（#1680）。

**更新時の注意**（システム管理者向け）

- マイグレーションも、変える設定もありません。再処理も要りません。
- **影響のあったサイト**：AWS のサイトと、`S3_ENDPOINT` が `https://` の Docker Compose のサイトです。同梱のストレージを `http://` で使うサイトは、これまでも動いていて、変わりません。表のプレビュー、SQL での集計、REST API、MCP には影響していません。
- 0.65.0 以前から上げる場合は、先に 0.66.0 の「更新時の注意」を読んでください。

## [0.66.0] - 2026-12-27

**Highlights**

- **Sysadmins can see who changed what, and when.** Creating, editing, publishing, deleting, restoring and purging datasets, resources, organizations and categories is now recorded, along with announcements, and can be read under Audit log → Changes. An edit records which fields changed, not their contents; only the owning organization, public or private, and an announcement's publication time are kept with their old and new values (#1666, #1667).
- **Dataset pages stay fast as the catalog grows.** Opening one dataset no longer sums up the versions of every resource on the site. On a test copy with 17,000 datasets, the page took 28 ms instead of 311 ms (#1668).
- **Easier to read, and to use from the keyboard or with a screen reader.** Text and button colors now have enough contrast, controls have names, and closing a dialog returns you to where you were (#1671, #1673, #1675, #1676).
- **Backup and restore are documented, with a backup script for Docker Compose.** The guide covers taking a backup, restoring it, and what to check and redo before reopening the site: https://kukan.dev/en/system-admin-guide/backup-restore/ (#1663).

**Features**

- Audit log: narrow the list by who made the change, target, type, action and period. Narrowing by a dataset also shows its resources and their versions. Changes to settings, members and users, recorded until now but readable only in the database, appear there too. Also available as `GET /api/v1/admin/audit-log`, not with an API token (#1667).
- The audit log now also records users changing their own password, changes to table settings, and putting a file back to an earlier version (#1666).
- When a dataset, resource, organization or category is purged, the row for the purge keeps its name, so it can be explained later what was erased. Resources that go along with their dataset have no row of their own (#1672).
- Audit log entries are deleted automatically after three years by default. The number of days can be changed (see Upgrade Notes) (#1670).
- Each release on GitHub, from this one on, comes with an SBOM (a list of the npm packages KUKAN depends on, in SPDX and CycloneDX) and a signed statement of which commit its source archive was built from. The system admin guide explains how to check them (#1660).
- Docker Compose: web and worker can connect to PostgreSQL with an account of their own instead of the superuser, through `APP_POSTGRES_USER` and `APP_POSTGRES_PASSWORD`. Without them nothing changes (#1663).

**Improvements**

- Downloading a dataset as a ZIP compresses CSV, TSV, JSON, GeoJSON, XML, HTML, text and Markdown files. In one test, 105 MB of CSV came to 37 MB. Other formats, mostly compressed already, go in as they are (#1678).
- Several people downloading large ZIPs at once no longer slows the rest of the site as much (#1677).
- Public pages are lighter: the HTML is about 40% smaller, and dataset and resource pages load about 30 kB less JavaScript (both compressed) (#1655, #1657).
- The dashboard asks the server for less when a page opens, and shifts less while loading (#1664, #1665).
- Sites on Lambda Web Functions now send the large program files behind Office previews and tables compressed, at about a quarter of the size. Sites on ECS Fargate and Docker Compose already did (#1661).
- The sign-in log moved from User Management to Audit log → Sign-in activity. The old address still leads there (#1667).
- The KUKAN logo and favicon use the same darker blue as the buttons. A site with its own logo and favicon keeps them (#1674).

**Bug Fixes**

- The dataset list is no longer fetched a second time right after the page opens, and the example searches no longer push it down as they appear (#1659, #1662).
- Setting up a new site with the multi-site Docker Compose no longer fails with `permission denied to create extension "vector"`. The database template now creates the extension (#1663).
- The security whitepaper said that who made a version is kept. It was not. From this release, the audit log records who registered or replaced a file (#1666).

**Upgrade Notes** (for system administrators)

- **Audit log retention**: the audit log used to be kept for good. The worker now deletes entries older than 1,095 days (three years), including those written before the upgrade. If your rules ask for longer, set `AUDIT_LOG_RETENTION_DAYS` on the worker (on AWS, the site's `auditLogRetentionDays`) as you upgrade; `0` keeps them for good. Deleted entries cannot be brought back.
- **What the audit log holds**: earlier versions recorded only part of what is done to the catalog, such as purges and, from v0.65.0, deleting a resource; what they did not record is not added. The name in a purge's row is the title, or the name where there is no title. It stays until the entry's retention period ends, and only sysadmins can read it. If that must go, change it before deleting; restore what is in the trash first.
- One migration adds two indexes to the audit log. While they are built, operations that write to it wait.
- **Lambda Web Functions**: uncompressed copies already in CloudFront are used until they expire, and work as before. To send the compressed files at once, invalidate `/vendor/ibis-office/*` and `/_next/static/media/*` after deploying. The first build takes a little longer.
- **Sites with their own brand**: a color you override stays as it is, but hovering over a button now darkens it instead of fading it. If a component you replaced or added runs in the browser on a public or sign-in page, it now receives only the messages those pages use themselves, so a namespace of your own, or one that only the dashboard uses, no longer reaches it: read the text on the server and pass it as props. Changing the wording of existing messages works as before.
- **AWS**: the configuration has new settings for sending mail through Amazon SES (`mailDomains`, `mail`), in preparation for a later release. No feature sends mail yet, so there is no need to set them (#1650).

---

**ハイライト**

- **だれが、いつ、何を変えたかを、システム管理者が見られるようになりました。** データセット・リソース・組織・カテゴリーの作成・編集・公開・削除・復活・完全削除と、お知らせの操作を記録し、「監査ログ → 操作」に表示します。編集は、変わった項目の名前だけを残し、内容は残しません。所属の組織、公開・非公開、お知らせの公開日時だけは、前後の値も残します（#1666, #1667）。
- **データが増えても、データセットのページがすばやく開くようになりました。** 1 件を開くたびに、サイト全体のリソースの版を集計していたのをやめました。1.7 万件のデータセットを入れた試験環境では、311 ミリ秒が 28 ミリ秒になりました（#1668）。
- **画面が読みやすくなり、キーボードや読み上げソフトでも使いやすくなりました。** 文字とボタンの色を十分な濃さにし、操作する部品に名前を付け、ダイアログを閉じると元の場所に戻るようにしました（#1671, #1673, #1675, #1676）。
- **バックアップと復元の手順を公開し、Docker Compose 用のバックアップのスクリプトを付けました。** 取り方と戻し方、サイトを再び公開する前に確かめることとやり直すことをまとめています。https://kukan.dev/ja/system-admin-guide/backup-restore/ をご覧ください（#1663）。

**新機能**

- 監査ログの一覧は、操作した人・対象・対象の種類・操作・期間で絞れます。データセットで絞ると、そのリソースと版の操作も出ます。これまでデータベースでしか読めなかった、設定・メンバー・利用者の操作の記録も並びます。API（`GET /api/v1/admin/audit-log`）でも読めますが、API トークンでは使えません（#1667）。
- 本人によるパスワードの変更、表の設定の変更、ファイルを以前の版に戻す操作も、監査ログに残します（#1666）。
- データセット・リソース・組織・カテゴリーを完全に削除したとき、その名前を、監査ログの完全削除の行に残します。何を消したのかを、後から説明できるようにするためです。データセットと一緒に消えたリソースには、個別の行はありません（#1672）。
- 監査ログは、既定で 3 年たつと自動で消えます。日数は変えられます（「更新時の注意」をご覧ください）（#1670）。
- この版から、GitHub のリリースに、SBOM（KUKAN が使う npm パッケージの一覧。SPDX と CycloneDX の 2 形式）と、ソースコードの書庫をどのコミットから作ったかを示す署名付きの証明を付けます。確かめ方は管理者ガイドにあります（#1660）。
- Docker Compose で、web と worker が、PostgreSQL の管理者ではない専用のアカウントで接続できるようになりました。`APP_POSTGRES_USER` と `APP_POSTGRES_PASSWORD` で設定します。設定しなければ、これまでどおりです（#1663）。

**改善**

- データセットの ZIP ダウンロードで、CSV・TSV・JSON・GeoJSON・XML・HTML・テキスト・Markdown のファイルを圧縮するようにしました。試験では、105 MB の CSV が 37 MB になりました。ほかの形式は、多くがすでに圧縮されているので、そのまま入れます（#1678）。
- 大きな ZIP のダウンロードが重なっても、ほかのページが遅くなりにくくなりました（#1677）。
- 公開ページを軽くしました。圧縮後の大きさで、HTML は約 4 割、データセットとリソースのページの JavaScript は約 30 kB 減りました（#1655, #1657）。
- 管理画面を開くときのサーバーへの問い合わせを減らし、読み込み中の表示のずれも抑えました（#1664, #1665）。
- Lambda Web Functions のサイトでも、Office のプレビューと表の表示に使う大きなプログラムのファイルを圧縮して送るようにしました。大きさは約 4 分の 1 です。ECS Fargate と Docker Compose のサイトでは、以前から圧縮しています（#1661）。
- ログインの記録を、「ユーザー管理」から「監査ログ → ログイン・ログアウト」へ移しました。以前の URL からも開けます（#1667）。
- KUKAN のロゴとファビコンを、ボタンと同じ濃い青に揃えました。独自のロゴとファビコンを使うサイトは変わりません（#1674）。

**バグ修正**

- データセットの一覧を開いた直後に、同じ一覧をもう一度取得していたのを直しました。検索例が後から現れて、一覧が下にずれる動きも直しました（#1659, #1662）。
- マルチサイトの Docker Compose で新しいサイトを作ると、`permission denied to create extension "vector"` で失敗していたのを直しました。データベースを作るテンプレートで、この拡張機能も作ります（#1663）。
- セキュリティのホワイトペーパーに「版を作った人は残る」と書いていましたが、実際には残っていませんでした。この版から、ファイルを登録・差し替えた人が監査ログに残ります（#1666）。

**更新時の注意**（システム管理者向け）

- **監査ログの保存期間**: 監査ログは、これまで期限なく残していました。この版から、1095 日（3 年）を過ぎた記録を worker が自動で消します。更新より前の記録も対象です。もっと長く残す決まりがある組織は、更新と同時に `AUDIT_LOG_RETENTION_DAYS` を worker に設定してください（AWS はサイトの `auditLogRetentionDays`）。`0` は消さない設定です。消えた記録は元に戻せません。
- **監査ログに残るもの**: これまでの版が記録していたカタログの操作は、版の完全削除や、v0.65.0 からのリソースの削除など、一部だけです。記録していなかった操作は、さかのぼって残りません。完全削除の行に残る名前は、タイトル（無ければ名前）です。記録の保存期間が過ぎるまで残り、システム管理者だけが読めます。残したくない情報が入っているときは、削除する前に変えてください。ゴミ箱にあるものは、復活してから変えます。
- マイグレーションは 1 つで、監査ログに索引を 2 つ足します。作っている間は、監査ログに書き込む操作が待たされます。
- **Lambda Web Functions**: CloudFront に残っている圧縮前のファイルは、期限が切れるまでそのまま使われ、動作は変わりません。すぐに圧縮したものを送るには、デプロイの後に `/vendor/ibis-office/*` と `/_next/static/media/*` のキャッシュを無効化してください。最初のビルドは少し長くかかります。
- **独自のブランドを使うサイト**: 上書きした色はそのまま使われますが、ボタンにマウスを乗せたときは、薄くなる代わりに濃くなります。差し替えたり足したりした部品が、公開ページやログインの画面のブラウザ側（クライアントコンポーネント）で文言を読む場合、届くのは、その画面がもともと使う文言だけになります。独自に足した名前空間や、管理画面だけが使う文言は届かないので、サーバー側で読んで props で渡してください。既存の文言の上書きは、これまでどおり使えます。
- **AWS**: Amazon SES でメールを送るための設定（`mailDomains`、`mail`）を、今後の版の準備として足しました。メールを送る機能はまだ無いので、設定する必要はありません（#1650）。

## [0.65.0] - 2026-12-26

**Breaking Changes**

- **What is in the trash is now purged automatically after 30 days.** Deleted datasets and resources, with their files and past versions, are erased for good 30 days after deletion. What was deleted before this release counts from when the worker first finds it after the upgrade, so nothing already deleted disappears for the first 30 days. To keep deleted items for good, set `TRASH_RETENTION_DAYS=0` on both web and worker (on AWS, the site's `trashRetentionDays: 0`) as you upgrade, or within those 30 days. Changing `0` back to a number later starts purging whatever is already past it within about an hour, over several hours when there is a lot. Organizations and categories are not purged automatically (#1633).
- **Searching for users through the API is limited to those who can add members.** `GET /api/v1/users?q=` answers only sysadmins and admins of an active organization or category, and returns 403 to any other signed-in user. Until now, anyone signed in could look up other users' names and email addresses. The screens work as before (#1627).

**Highlights**

- **A deleted resource can be brought back.** Resources now go to a trash of their own, shown in the dataset editor, and an editor of the organization can restore them (#1631).
- **Sysadmins can see who signed in, when and from where.** Successful and failed sign-ins and sign-outs are recorded per user, with the reason a sign-in failed, under User Management → Sign-in log (#1638, #1639).
- **Editors can check what a file carries before publishing it.** KUKAN reads what is embedded in documents, photos, audio and video, such as the author's name or where a photo was taken, and points out what to look at (#1635, #1649).
- **A security whitepaper and checklists, in Japanese.** They set out what KUKAN protects against, what the operator has to do and what it does not do, answered against published Japanese government and IPA checklists. The checklists can be downloaded as an Excel file. See https://kukan.dev/ja/security/ (#1626).

**Features**

- Trash: "Deleted resources" in the dataset editor lists each deleted resource with the time it will be purged. Editors can restore; admins of the organization can purge at once (in a draft, so can whoever may edit it). Resources deleted before this release appear there too (#1631, #1633).
- Editors of an organization can restore a deleted dataset, which only admins could do. Purging one by hand still takes an admin (#1631).
- The list of deleted datasets shows when each will be purged. Restoring and purging are done from the dataset's own page (#1633).
- Sign-in log: narrow it by user, event and period, or open one user's entries from their edit dialog. Also available as `GET /api/v1/admin/sign-in-log`, not with an API token. An address that belongs to no user is not kept (#1638, #1639).
- The audit log records deleting, restoring and purging a resource, and purging a dataset (#1631, #1633).
- Before publishing, editors can check what is embedded in the files. Above the save and publish buttons, the dataset editor lists the files that hold a location, names, a company, a device's serial number and the like, and those that could not be read or have not been read yet. The Basic tab of the resource editor shows the values, how to remove them, and everything else that was read (very long content is cut short). It does not stop publishing, and only those who can edit the dataset see it. Finding nothing does not prove that a file holds nothing. Also available as `GET /api/v1/resources/{id}/file-metadata` and `GET /api/v1/packages/{nameOrId}/file-metadata` (#1635, #1649, #1652).

**Improvements**

- Dates and times in the user list and the trash carry their time zone (#1633).
- Lambda Web Functions, one of the two ways to run web on AWS, is no longer marked experimental. ECS Fargate remains the default (#1625).
- AWS: OpenSearch is raised from 3.7 to 3.9 (#1629).

**Bug Fixes**

- The confirmation for deleting a version no longer says that rows may remain in internal storage. The data behind comparisons has been rebuilt without the deleted version for some time (#1628).
- The admin guide now gives the right default for the WAF rate limits, which is to block (#1636).

**Upgrade Notes** (for system administrators)

- Three migrations add columns and tables. Nothing existing is rewritten.
- **Personal data**: the sign-in log keeps user, IP address and browser for 365 days by default. To follow your organization's rules, set `SIGN_IN_LOG_RETENTION_DAYS` on the worker (on AWS, the site's `signInLogRetentionDays`); `0` keeps it for good. Sign-ins before the upgrade are not in it. The metadata read from files can also hold names and places, and is deleted with its version.
- **AWS, OpenSearch 3.9**: the domain is upgraded in place, and indexes and the endpoint stay. It cannot be taken back to 3.7. It can take over an hour, during which writes may be slower. On a multi-site environment it affects every site at once. Take a manual snapshot first if you want a way back, and do not upgrade the domain from the console.
- **Embedded metadata**: files already registered are read when they are next processed; to read the current versions now, choose the formats under Resource Processing (`/dashboard/admin/jobs`) and reprocess them, which works from the stored files and fetches an external URL only when nothing is stored for it. The container image includes ExifTool. If you run the worker without the image, install ExifTool and Perl's Archive::Zip to read all the formats; without them the worker goes on and reads only the older Office formats and Ichitaro.

---

**破壊的変更**

- **ゴミ箱の中身が、30 日たつと自動で完全に削除されるようになりました。** 削除したデータセットとリソースは、ファイルや過去の版ごと、削除から 30 日で完全に消えます。この版より前に削除したものは、更新の後に worker が最初に見つけた時から数えるので、最初の 30 日間に消えることはありません。ずっと残したいサイトは、更新と同時に、遅くともその 30 日のうちに、`TRASH_RETENTION_DAYS=0` を web と worker の両方に設定してください（AWS はサイトの `trashRetentionDays: 0`）。後から `0` を日数に戻すと、すでにその日数を過ぎているものを 1 時間ほどのうちに消し始めます（数が多いと何時間かに分かれます）。組織とカテゴリーは、自動では消えません（#1633）。
- **API での利用者の検索を、メンバーを追加できる人だけに絞りました。** `GET /api/v1/users?q=` を使えるのは、システム管理者と、有効な組織・カテゴリーの管理者だけです。それ以外の人は、ログインしていても 403 になります。これまでは、ログインしていればだれでも、ほかの利用者の名前とメールアドレスを調べられました。画面の動きは変わりません（#1627）。

**ハイライト**

- **削除したリソースを元に戻せるようになりました。** リソースにもゴミ箱ができ、データセットの編集画面に表示されます。組織の編集者が復活できます（#1631）。
- **だれが、いつ、どこからログインしたかを、システム管理者が見られるようになりました。** ログインの成功・失敗とログアウトを利用者ごとに記録し、失敗には理由も残します。ユーザー管理の「ログインの記録」から開けます（#1638, #1639）。
- **ファイルに残った情報を、公開の前に確かめられるようになりました。** 文書・写真・音声・動画に埋め込まれた、作成者の氏名や写真の撮影場所などを読み取り、確認が必要なものを知らせます（#1635, #1649）。
- **セキュリティのホワイトペーパーとチェックシートを公開しました（日本語）。** KUKAN が備える対策、運用する側に残る作業、対応していないことを、国や IPA が公開しているチェックリストに沿って答えています。チェックシートは Excel でもダウンロードできます。https://kukan.dev/ja/security/ をご覧ください（#1626）。

**新機能**

- ゴミ箱: データセットの編集画面の「削除済のリソース」に、削除したリソースと、自動で完全に削除される予定の日時が並びます。編集者は復活、組織の管理者は「今すぐ完全削除」もできます（下書きの中では、編集できる人もできます）。この版より前に削除したリソースも、ここに現れます（#1631, #1633）。
- 削除したデータセットを、組織の編集者も復活できるようになりました。これまでは管理者だけでした。手動の完全削除は、これまでどおり管理者だけです（#1631）。
- 削除済みのデータセットの一覧に、自動で完全に削除される予定の日時を表示します。復活と完全削除は、データセットの個別の画面で行います（#1633）。
- ログインの記録は、利用者・種類・期間で絞れます。利用者の編集画面から、その人の記録だけを開くこともできます。API（`GET /api/v1/admin/sign-in-log`）でも読めますが、API トークンでは使えません。該当する利用者のいないメールアドレスは残しません（#1638, #1639）。
- リソースの削除・復活・完全削除と、データセットの完全削除を、監査ログに残します（#1631, #1633）。
- 公開の前に、ファイルに埋め込まれた情報を編集者が確かめられるようになりました。データセットの編集画面の保存・公開ボタンの上に、位置、氏名、会社名、機器のシリアル番号などを含むファイルと、読み取れなかったファイル、まだ読み取っていないファイルが並びます。リソースの編集画面の「基本」タブでは、値と消し方、そのほかに読み取った項目を見られます（量が多いときは一部を省きます）。公開は止めません。見られるのは、そのデータセットを編集できる人だけです。何も見つからなくても、情報が含まれていないとは限りません。API（`GET /api/v1/resources/{id}/file-metadata`、`GET /api/v1/packages/{nameOrId}/file-metadata`）でも読めます（#1635, #1649, #1652）。

**改善**

- ユーザー管理の一覧とゴミ箱の日時に、タイムゾーンを付けました（#1633）。
- AWS で web を動かす方法の 1 つ、Lambda Web Functions から「試験的」の表示を外しました。既定は、これまでどおり ECS Fargate です（#1625）。
- AWS の OpenSearch を 3.7 から 3.9 に上げました（#1629）。

**バグ修正**

- 版を削除するときの確認画面から、「内部ストレージに行が残ることがある」という古い説明を外しました。版の比較に使うデータは、以前から、削除した版を除いて作り直しています（#1628）。
- 管理者ガイドの、WAF の回数制限の既定値の説明を直しました。正しくは、既定で遮断します（#1636）。

**更新時の注意**（システム管理者向け）

- マイグレーションは 3 つで、列とテーブルを足すだけです。既存のデータは書き換えません。
- **個人情報**: ログインの記録は、利用者・IP アドレス・ブラウザの種類を、既定で 365 日残します。組織の規程に合わせるには、`SIGN_IN_LOG_RETENTION_DAYS` を worker に設定してください（AWS はサイトの `signInLogRetentionDays`）。`0` は消さない設定です。更新より前のログインは含まれません。ファイルから読み取った情報にも氏名や場所が含まれることがあり、これは版と一緒に消えます。
- **AWS の OpenSearch 3.9**: ドメインはその場で上がり、索引とエンドポイントは変わりません。3.7 には戻せません。1 時間を超えることがあり、その間は書き込みが遅くなることがあります。複数サイトの環境では、全サイトに同時に効きます。戻す手段が要る場合は、先に手動のスナップショットを取ってください。コンソールからドメインを先に上げないでください。
- **ファイルに埋め込まれた情報**: 登録済みのファイルは、次に処理したときに読み取ります。今の版をすぐに読み取るには、「リソース処理状況」（`/dashboard/admin/jobs`）で形式を選んで再処理してください。保存済みのファイルから読み、外部 URL を取得するのは、保存済みのファイルが無いものだけです。コンテナイメージには ExifTool が入っています。イメージを使わずに worker を動かしている場合、すべての形式を読むには ExifTool と Perl の Archive::Zip を入れてください。無くても worker は動き、旧形式の Office と一太郎だけを読み取ります。

## [0.64.0] - 2026-12-26

**Highlights**

- **Video files play in the browser.** MP4, M4V, MOV and WebM resources get a player on the resource page, so a video can be watched without downloading it first (#1622).

**Features**

- Seeking fetches only the part being played, and playback pauses when you pick another resource or switch tabs, as with audio (#1622).
- Whether a video plays also depends on how it was compressed. Some browsers cannot play HEVC, which iPhones record in, or ProRes. The page then says that the preview failed to load, or plays the sound without the picture. The file can still be downloaded (#1622, #1623).
- Other video formats (AVI, WMV, MPEG, FLV, OGV, …) are still offered for download (#1622).

**Bug Fixes**

- Audio and video previews play on a site whose brand settings allow an external media host. When a brand's `csp` listed only external hosts under `media-src`, the browser blocked KUKAN's own player, which has affected audio since audio playback was added. KUKAN now always allows media from the site itself, and a brand's hosts are added to that (#1623).

**Upgrade Notes** (for system administrators)

- There is no migration and no setting to change. Videos that are already registered play without reprocessing. A video at an external URL plays only if KUKAN could fetch it: up to 100 MB, and within 30 seconds.

---

**ハイライト**

- **動画のファイルをブラウザで再生できるようになりました。** MP4・M4V・MOV・WebM のリソースは、リソースのページにプレーヤーが出ます。ダウンロードしなくても、その場で見られます（#1622）。

**新機能**

- 音声と同じく、早送りや巻き戻しでは再生する部分だけを取得し、別のリソースを選んだときや別のタブへ移ったときは一時停止します（#1622）。
- 再生できるかどうかは、動画の圧縮方式にもよります。iPhone の撮影で使われる HEVC や、ProRes の動画は、再生できないブラウザがあります。そのときは、プレビューを読み込めないと表示されるか、映像が出ずに音声だけが流れます。ダウンロードはできます（#1622, #1623）。
- ほかの動画の形式（AVI・WMV・MPEG・FLV・OGV など）は、これまでどおりダウンロードで扱います（#1622）。

**バグ修正**

- ブランドの設定で外部の動画・音声のホストを許しているサイトでも、音声と動画のプレビューを再生できるようにしました。ブランドの `csp` の `media-src` に外部のホストだけを書いていると、KUKAN 自身のプレーヤーまでブラウザに止められていました（音声は、再生に対応した版から起きていました）。サイト自身の動画・音声は常に許すようにし、ブランドのホストはそこに加わります（#1623）。

**更新時の注意**（システム管理者向け）

- マイグレーションも、変える設定もありません。登録済みの動画も、再処理なしで再生できます。外部 URL の動画を再生できるのは、KUKAN が取り込めたもの（100 MB まで、30 秒以内に取り込みが終わるもの）だけです。

## [0.63.1] - 2026-12-26

**Highlights**

- **Office and Ichitaro originals look closer to the real document.** The viewer that draws them, ibisOffice, is raised to 0.8.14. PowerPoint slides no longer show drawing guides or prompts such as “Click to add text”, and Ichitaro files are laid out much closer to the original (#1620).

**Improvements**

- PowerPoint: drawing guides saved in a file (red dotted lines) and the prompts of empty placeholders are not drawn over the slides. The guides were a known issue since 0.60.0 (#1620).
- Ichitaro: paragraphs that were wrongly centred or right-aligned, and table rows whose text overlapped, are now drawn in place in the documents where we had found them (#1620).
- At 100%, documents are drawn larger than before, at the size Microsoft Office uses. On a narrow screen, more documents need scrolling sideways (#1620).

**Bug Fixes**

- When someone cancels a ZIP download, the server no longer records it as an error. The log has `ZIP download cut short` at the `info` level instead of `ZIP download failed` at `error`, which now means a real failure, such as a file that could not be read from storage (#1619).

**Upgrade Notes** (for system administrators)

- There is no migration and no setting to change. No reprocessing is needed.
- **Closed networks**: replace the zip placed in `apps/web/vendor/ibis-office/` with `ibisOffice-0.8.14-Web.zip`.
- The viewer's program, which a browser downloads when it first shows an original, is about 1 MB larger (about 35 MB compressed).

---

**ハイライト**

- **Office と一太郎の原本が、より元の文書に近い見た目になりました。** 原本を描くビューアーの ibisOffice を 0.8.14 に上げました。PowerPoint のスライドにガイド線や「Click to add text」などの案内文が出なくなり、一太郎の配置も原本に大きく近づきました（#1620）。

**改善**

- PowerPoint：ファイルに保存された描画のガイド線（赤い点線）と、空の枠の案内文を、スライドの上に描かないようにしました。ガイド線は、0.60.0 から既知の問題としていたものです（#1620）。
- 一太郎：段落が誤って中央や右に寄る、表の行が重なって字がかぶる、というずれが、これまでに見つけていた文書で直りました（#1620）。
- 100 % での表示が Microsoft Office と同じ大きさになり、文書がこれまでより大きく表示されます。幅の狭い画面では、横にスクロールする文書が増えます（#1620）。

**バグ修正**

- 利用者が ZIP のダウンロードを途中でやめたときに、サーバーのログにエラーとして残さないようにしました。`error` の `ZIP download failed` の代わりに、`info` の `ZIP download cut short` を記録します。`ZIP download failed` は、ストレージのファイルを読めなかったなど、本当の失敗のときだけ残ります（#1619）。

**更新時の注意**（システム管理者向け）

- マイグレーションも、変える設定もありません。再処理も要りません。
- **閉域網**：`apps/web/vendor/ibis-office/` に置く zip を `ibisOffice-0.8.14-Web.zip` に置き直してください。
- 原本を初めて表示するときにブラウザが読み込むビューアーのプログラムが、約 1 MB 大きくなります（圧縮した状態で約 35 MB）。

## [0.63.0] - 2026-12-26

**Highlights**

- **Download a dataset's files in one go.** A dataset's page now offers all of its files, those of one section, or the ones you choose, as a single ZIP. The ZIP also describes what is in it, in a standard form that other tools can read (#1609, #1610, #1611).

**Features**

- A download icon beside the resource list's heading, and beside each section's, opens a menu: download everything there as a ZIP, or choose what to download. A single file can be downloaded this way too, to get it with its metadata. Sections become folders in the ZIP. One ZIP holds up to 500 MB of files. Up to 40 resources can be picked one by one; downloading all of them has no such limit (#1610, #1612, #1617).
- For a resource on an external site, the ZIP has its URL in place of the file. These are marked while you choose, and a dataset with nothing else can be downloaded too (#1609, #1617).
- Every ZIP has a `datapackage.json` in the [Data Package v2](https://datapackage.org/) form, with the metadata of the dataset and of each resource (#1609). For a CSV or TSV in the ZIP that KUKAN reads as a table, it also gives the column types, the primary key someone has set, the character encoding and how dates are written (#1611, #1612). Column types that a person has settled are marked (#1613).
- API: `GET /api/v1/packages/{nameOrId}/download` returns the same ZIP, and `section` and `resource_id` narrow it (#1609).
- Access analytics counts one ZIP as one download and lists it as “dataset name (ZIP)” (#1610).

**Bug Fixes**

- A dataset's URL has the same name, “Source URL”, where it is edited and where it is shown, with a note on what to enter. The edit screen used to say only “URL” (#1614).
- AWS multi-site: the text of files being added to the search index no longer appears in the task list of the OpenSearch domain that the sites share (#1615).

**Documentation**

- Pull requests are now accepted from invited contributors. [CONTRIBUTING.md](https://github.com/kukan-project/kukan/blob/main/CONTRIBUTING.md) explains how a contribution is agreed, reviewed and released, and the CLA can be signed in a comment on an issue (#1616).

**Upgrade Notes** (for system administrators)

- There is no migration and no setting to change. The search index does not need to be rebuilt.
- CSV files registered before this update mostly have no record of their delimiter and header line, or of how the dates KUKAN inferred are written. Until they are reprocessed, `datapackage.json` describes what is not recorded as separated by commas (tabs for TSV), with the header on the first line, and leaves the format of inferred dates open. Where that is wrong, such as a file separated by `;` or with a title above its header, reprocess the resource. The files themselves, their previews and search are not affected.

---

**ハイライト**

- **データセットのファイルを、まとめてダウンロードできます。** データセットのページから、全部のファイル、1 つのセクションのファイル、選んだファイルを、1 つの ZIP で受け取れます。ZIP には中身の説明も、ほかのツールで読める標準の形式で入ります（#1609、#1610、#1611）。

**機能追加**

- リソース一覧の見出しと各セクションの見出しの横に、ダウンロードのアイコンが付きました。押すと「ZIP でダウンロード」と「選んでダウンロード」を選べます。ファイルが 1 件だけでも、メタデータ付きで受け取れます。セクションは ZIP の中でフォルダになります。1 つの ZIP に入るのは合計 500 MB までです。一部だけを選ぶときは 40 件までで、全部をダウンロードするときは件数の上限はありません（#1610、#1612、#1617）。
- 外部サイトにあるリソースは、ファイルの代わりに URL が ZIP に入ります。選んでいる間は印が付きます。外部サイトのリソースだけのデータセットもダウンロードできます（#1609、#1617）。
- ZIP には、[Data Package v2](https://datapackage.org/) の形式の `datapackage.json` が入ります。データセットと各リソースのメタデータが載ります（#1609）。ZIP に入る CSV・TSV のうち、KUKAN が表として読んでいるものには、列の型、人が指定した主キー、文字コード、日付の書き方も載ります（#1611、#1612）。人が確定した列の型には印が付きます（#1613）。
- API：`GET /api/v1/packages/{nameOrId}/download` で同じ ZIP を取得できます。`section` と `resource_id` で絞り込めます（#1609）。
- アクセス統計では、ZIP 1 つを 1 回のダウンロードと数え、「データセット名 (ZIP)」と表示します（#1610）。

**バグ修正**

- データセットの URL の呼び名を、編集画面と公開ページで「出典のURL」にそろえ、編集画面に何を入れるかの説明を付けました。これまで編集画面では「URL」とだけ表示していました（#1614）。
- AWS のマルチサイト：検索の索引に登録している途中のファイルの本文が、サイトが共有する OpenSearch ドメインのタスク一覧に載らないようにしました（#1615）。

**文書**

- 招待したコントリビューターからのプルリクエストを受け付けるようにしました。合意・レビュー・リリースまでの流れを [CONTRIBUTING.md](https://github.com/kukan-project/kukan/blob/main/CONTRIBUTING.md) に書きました。CLA には、Issue へのコメントでも署名できます（#1616）。

**更新時の注意**（システム管理者向け）

- マイグレーションも、変える設定もありません。検索の索引の作り直しも要りません。
- この版に更新する前に登録した CSV の多くには、区切り文字と見出しの行、KUKAN が推定した日付の書き方の記録がありません。再処理するまで、記録の無いものは `datapackage.json` に、カンマ区切り（TSV はタブ区切り）・1 行目が見出しとして載り、推定した日付の書式は指定なしになります。`;` 区切りのファイルや、見出しの上に題名があるファイルなど、実際と違うものは、そのリソースを再処理してください。ファイルそのもの、プレビュー、検索には影響しません。

## [0.62.1] - 2026-12-25

**Bug Fixes**

- Development: on a fresh clone, `pnpm dev` now starts the worker too. The packages it reads are built first; before, the worker stopped with `ERR_MODULE_NOT_FOUND` (#1607).
- Development: `scripts/install-pnpm.sh`, which installs the pnpm version this repository uses, no longer needs the `sha512sum` command, which older versions of macOS do not have (#1607).

**Documentation**

- The README and the Quick Start say how to install pnpm. The Quick Start no longer has a step for the database migrations: it failed on a fresh clone, and the worker runs them when it starts (#1607).

**Upgrade Notes** (for system administrators)

- A running site does not change, so there is no hurry to update from 0.62.0. There is no migration and no setting to change. If you are updating from 0.61.1 or earlier, read the Upgrade Notes of 0.62.0 first.

---

**バグ修正**

- 開発環境：clone した直後の `pnpm dev` で、worker も起動するようになりました。worker が読むパッケージを先にビルドします。これまでは `ERR_MODULE_NOT_FOUND` で止まっていました（#1607）。
- 開発環境：このリポジトリが使う版の pnpm を入れる `scripts/install-pnpm.sh` で、`sha512sum` コマンドが要らなくなりました。古い macOS には無いコマンドです（#1607）。

**文書**

- README とクイックスタートに、pnpm の入れ方を書きました。クイックスタートから、データベースのマイグレーションの手順を削りました。clone した直後は失敗する手順で、マイグレーションは worker が起動時に実行します（#1607）。

**更新時の注意**（システム管理者向け）

- 稼働中のサイトの動きは変わらないので、0.62.0 から急いで上げる必要はありません。マイグレーションも、変える設定もありません。0.61.1 以前から上げる場合は、先に 0.62.0 の「更新時の注意」を読んでください。

## [0.62.0] - 2026-12-25

**Breaking Changes**

- **Docker Compose: a site still on the published passwords does not start.** With PostgreSQL's password left at `kukan` or MinIO's at `minioadmin`, the web and the worker refuse to start in production. Change the passwords before updating (see the Upgrade Notes). Multi-site Compose requires all of its passwords to be set (#1599). AWS is not affected.
- **Docker Compose: only the reverse proxy (Caddy) opens ports on the host.** PostgreSQL, MinIO, OpenSearch and Ollama are no longer reachable through the host's ports, and OpenSearch Dashboards no longer starts in production (#1599).
- **Self-registration is gone.** Only the first person on a new site can sign up, and becomes its sysadmin. After that, users are created by a sysadmin or at their first single sign-on. People already registered sign in as before (#1600, #1605).
- **Linking a user to single sign-on no longer ends their other access.** Their password, sessions and API tokens stay as they are. A site that had self-registration on should check those users before linking them (see the Upgrade Notes) (#1605).
- **On AWS Bedrock, the default model for semantic search is now Cohere Embed v4** instead of Titan Text Embeddings v2. It finds more in Japanese. Sites that name a model in `embeddingModel` do not change; the others need a one-time subscription and regenerated embeddings (#1602).

**Highlights**

- **Safer as installed.** This release completes the changes from the security review that began in 0.61.0, including the ones that change how a site is set up.
- **You are told before earlier files become public.** When a dataset is published, the files replaced while it was a draft or private can be downloaded from its version history too. The dashboard now lists them and asks first (#1586).

**Features**

- A confirmation when a dataset that holds earlier files is published. The API gives the same list at `GET /api/v1/packages/{nameOrId}/earlier-files`, for editors (#1586).
- Single sign-on with Entra ID now works for people whose "Mail" attribute is empty: their user principal name (UPN) is used as the email address (#1601).
- The user list marks users whose email address has not been confirmed as their own, and the edit screen says to check with the person before raising their role (#1596).
- The sign-up page is now “Create the first administrator”. Once a user exists, it leads to the sign-in page (#1605).
- After you change your password, the screen says that your API tokens still work and links to the list, so that you can delete any you do not recognize (#1591).

**Bug Fixes**

- The worker no longer stops when the database restarts or fails over. The connection that was cut is replaced (#1597).
- Saving two datasets at the same moment can no longer drop a tag from one of them (#1594).
- When a sysadmin changes a user's email address, whether the address counts as confirmed stays as it was. It used to become confirmed every time (#1585).
- After publishing a dataset from its form, saving another field no longer brings back the values from before it was published (#1586).
- One person registering many files in drafts outside any organization no longer holds up the processing of other organizations' files (#1588).
- Public answers no longer include a resource's table settings, which could still name columns of a purged version (#1587).
- AWS multi-site: the database extensions of each site are kept where the site itself cannot change them (#1598).
- Creating a user with a username or an email address already in use now says so (409), as changing one already did (#1605).
- AWS multi-site: the warnings about the environment's settings, such as too many database connections, now appear at synth. They were never shown. A new one tells you when the sites need more CloudFront policies than an AWS account allows by default, which is from the seventh site on (#1604).

**Maintenance**

- The OpenSearch image for Docker Compose is updated to a newer build of the same version, 3.10.1 (#1527). Updating with `--build` rebuilds it.
- For development only: Keycloak 26.8.4 (#1528), and the GitHub Actions used by CI (#1529).

**Documentation**

- The administrator guides cover updating a site that runs on the published passwords, creating a user from the command line under Docker Compose, when to refuse resource URLs on your internal network, and checking the users again after resetting a sysadmin's password (#1589, #1595, #1599). The API page now gives the parameter names as the API reads them, without brackets (#1594).

**Upgrade Notes** (for system administrators)

- **Migrations:** none. If you are updating from 0.60.0 or earlier, read the Upgrade Notes of 0.61.0 first.
- **Docker Compose, single site:**
  - If PostgreSQL or MinIO still has its published password, change it first, in the order given in the administrator guide under updating. Writing a new PostgreSQL password only in `.env.prod` does not work: the existing database keeps the old one, and the site cannot connect.
  - Update with `docker compose --env-file .env --env-file .env.prod --profile prod up -d --build --remove-orphans`. Without `--remove-orphans`, an OpenSearch Dashboards started by an earlier version keeps running, and it shows the search index without a password. **The worker no longer refuses resource URLs that point at it**, so add the option to any automated update too.
  - Backups and monitoring that connect to the host's ports (5432, 9000, 9001, 9200, 5601, 11435) have to run inside the containers instead, or open the ports they need in `compose.override.yml`.
  - `pnpm db:create-user` can no longer reach the database from the host. Run it with the new `cli` service, as the administrator guide shows.
- **Docker Compose, multi-site:** set `POSTGRES_PASSWORD` and `MINIO_ROOT_PASSWORD` in `docker/multi-site/.env`, and `SITE_DB_PASSWORD` and `S3_SECRET_KEY` in each site's env file. Compose stops with a message if one is missing. `docker/multi-site/README.md` has the steps for a site on the published passwords.
- **AWS Bedrock sites that do not set `embeddingModel`** (`AI_EMBEDDING_MODEL` outside AWS CDK):
  - Before updating, have an administrator of the AWS account invoke Cohere Embed v4 once, which subscribes the account. The administrator guide has the command.
  - After updating, regenerate the embeddings from the dashboard. Until that finishes, semantic search does not find the resources not yet regenerated; keyword search works as usual.
  - To stay on Titan, set `embeddingModel` to `amazon.titan-embed-text-v2:0`. Nothing changes then.
- **Sites that had self-registration on:** the switch is gone from the dashboard, and `PUT /api/v1/admin/settings/registration-enabled` returns 404. To let many people in, use single sign-on. If you link existing users to single sign-on, first find the ones who registered themselves, as the single sign-on guide shows: someone else may have registered with that address, and their password, sessions and API tokens would go on working. Reset the password of any you cannot confirm; that ends all three. Do this before updating if links are already reserved for such users: a reservation made on the earlier version is still used after the update, and no longer ends that access.
- **AWS multi-site:** the deploy moves each site's extensions by itself. From then until the new version has replaced the old one, search may be keyword-only; embeddings that could not be saved are retried. To load a dump taken from a site before this release into a new site, follow the multi-site guide: the extensions have to be moved back for the load.
- **Single sign-on with Entra ID:** to let in people with an empty "Mail" attribute, add `upn` to the ID token's optional claims in the app registration. People who can sign in today are not affected.
- **API clients:** resources and datasets no longer carry `columnSettings`, which was not documented. Read the types, primary key and roles of the columns from `GET /api/v1/resources/{id}/schema`.
- **Developers:** the ports and OpenSearch Dashboards for local work moved to `compose.override.dev.sample.yml`. Run `cp compose.override.dev.sample.yml compose.override.yml` once, then `docker compose up -d`. If you already have a `compose.override.yml`, merge the two; the GPU settings are in the sample as comments.

---

**破壊的変更**

- **Docker Compose：公開されている既定のパスワードのままのサイトは起動しません。** PostgreSQL のパスワードが `kukan`、MinIO が `minioadmin` のままだと、本番の web と worker が起動を断ります。上げる前にパスワードを変えてください（「更新時の注意」を参照）。マルチサイトの Compose では、すべてのパスワードの設定が必須になります（#1599）。AWS は対象外です。
- **Docker Compose：ホストにポートを開くのは、リバースプロキシ（Caddy）だけになります。** PostgreSQL・MinIO・OpenSearch・Ollama には、ホストのポートからつなげなくなります。OpenSearch Dashboards は、本番では起動しません（#1599）。
- **ユーザーの自己登録を廃止しました。** 自分で登録できるのは、新しいサイトの最初の 1 人だけで、その人が sysadmin になります。以後のユーザーは、sysadmin が作るか、SSO での初回ログインで作られます。登録済みの人は、今までどおりログインできます（#1600、#1605）。
- **ユーザーを SSO に紐づけても、それまでの使い方は止まらなくなりました。** パスワード・セッション・API トークンはそのまま残ります。自己登録を有効にしていたサイトは、紐づける前にユーザーを確かめてください（「更新時の注意」を参照）（#1605）。
- **AWS Bedrock でのセマンティック検索の既定のモデルを、Titan Text Embeddings v2 から Cohere Embed v4 に変えました。** 日本語の検索で、より見つかりやすくなります。`embeddingModel` でモデルを指定しているサイトは変わりません。指定していないサイトは、一度だけのサブスクライブと、埋め込みベクトルの再生成が要ります（#1602）。

**ハイライト**

- **導入したままの状態で、より安全になりました。** 0.61.0 から続けてきたセキュリティ点検への対応のうち、サイトの設定のしかたが変わるものを含む残りを入れました。
- **以前のファイルが公開される前に確認します。** データセットを公開すると、下書きや非公開の間に差し替えたファイルも、バージョン履歴からダウンロードできるようになります。管理画面が、公開の前に該当するファイルを示して確認を求めます（#1586）。

**機能**

- 以前のファイルが残っているデータセットを公開するときに、確認を出します。同じ一覧は、編集者なら API の `GET /api/v1/packages/{nameOrId}/earlier-files` でも取れます（#1586）。
- Entra ID での SSO で、「メール」属性が空の人もログインできるようになりました。ユーザー プリンシパル名（UPN）をメールアドレスとして使います（#1601）。
- ユーザー一覧で、メールアドレスが本人のものか確かめていないユーザーに「メール未確認」と表示します。編集の画面では、役割を上げる前に本人に確かめるよう案内します（#1596）。
- 登録の画面は「最初の管理者を作る」画面になりました。ユーザーがいるサイトで開くと、ログイン画面に移ります（#1605）。
- パスワードを変えた後の画面で、API トークンはそのまま使えることを伝え、一覧へ案内します。心当たりのないトークンを削除できます（#1591）。

**バグ修正**

- データベースの再起動やフェイルオーバーで、worker が止まることがなくなりました。切れた接続はつなぎ直します（#1597）。
- 2 つのデータセットを同時に保存したとき、片方のタグが失われることがなくなりました（#1594）。
- sysadmin がユーザーのメールアドレスを変えても、確認済みかどうかは元のままにします。これまでは、変えると必ず確認済みになっていました（#1585）。
- データセットの編集画面から公開した後に別の項目を保存しても、公開する前の値に戻らなくなりました（#1586）。
- 組織に属さない下書きに 1 人が大量のファイルを登録しても、ほかの組織のファイルの処理が待たされなくなりました（#1588）。
- 公開の応答に、リソースの「表の設定」を含めないようにしました。完全削除した版の列名が残っていることがありました（#1587）。
- AWS のマルチサイト：各サイトのデータベースの拡張機能を、サイト自身が書き換えられない場所に置くようにしました（#1598）。
- 使用中のユーザー名やメールアドレスでユーザーを作ろうとしたとき、変更のときと同じように、使用中だと伝えるようにしました（409）（#1605）。
- AWS のマルチサイト：データベースの接続数が多すぎるなど、環境の設定についての警告が、synth のときに表示されるようになりました。これまでは表示されていませんでした。あわせて、サイトに必要な CloudFront のポリシーの数が AWS アカウントの既定の上限を超えるとき（7 サイト目から）の警告を足しました（#1604）。

**保守**

- Docker Compose の OpenSearch のイメージを、同じ 3.10.1 の新しいビルドに更新しました（#1527）。`--build` を付けて上げると作り直されます。
- 開発用だけの更新：Keycloak 26.8.4（#1528）と、CI の GitHub Actions（#1529）。

**文書**

- 管理者ガイドに、既定のパスワードで動いているサイトの上げ方、Docker Compose でコマンドからユーザーを作る方法、庁内ネットワークのリソース URL を断るとよい場合、sysadmin のパスワードを再設定した後にユーザーをもう一度確かめることを書きました（#1589、#1595、#1599）。API のページのパラメータ名を、API が実際に読む、角括弧の無い名前に直しました（#1594）。

**更新時の注意**（システム管理者向け）

- **マイグレーション**：ありません。0.60.0 以前から上げる場合は、先に 0.61.0 の「更新時の注意」を読んでください。
- **Docker Compose（シングルサイト）**：
  - PostgreSQL か MinIO が既定のパスワードのままなら、先に変えます。順番は、管理者ガイドの更新の節にあります。PostgreSQL の新しいパスワードを `.env.prod` に書くだけでは変わりません。既存のデータベースは古いパスワードのままなので、サイトがつながらなくなります。
  - `docker compose --env-file .env --env-file .env.prod --profile prod up -d --build --remove-orphans` で上げます。`--remove-orphans` を付けないと、以前の版が起動した OpenSearch Dashboards が動いたまま残り、パスワードなしで検索の索引を読めます。**worker は、Dashboards を指すリソース URL を断らなくなった**ので、自動の更新にもこのオプションを足してください。
  - ホストのポート（5432・9000・9001・9200・5601・11435）につないでいるバックアップや監視は、コンテナの中で実行する形に変えるか、必要なポートを `compose.override.yml` で開けてください。
  - `pnpm db:create-user` は、ホストからデータベースにつなげなくなります。管理者ガイドのとおり、新しい `cli` サービスで実行してください。
- **Docker Compose（マルチサイト）**：`docker/multi-site/.env` に `POSTGRES_PASSWORD` と `MINIO_ROOT_PASSWORD` を、各サイトの env ファイルに `SITE_DB_PASSWORD` と `S3_SECRET_KEY` を設定します。足りないと、Compose がメッセージを出して止まります。既定のパスワードで動いているサイトの手順は `docker/multi-site/README.md` にあります。
- **`embeddingModel` を指定していない AWS Bedrock のサイト**（CDK を使わない場合は `AI_EMBEDDING_MODEL`）：
  - 上げる前に、AWS アカウントの管理者が Cohere Embed v4 を一度呼び出して、サブスクライブします。コマンドは管理者ガイドにあります。
  - 上げた後に、管理画面で埋め込みベクトルを再生成します。終わるまで、まだ再生成していないリソースはセマンティック検索では見つかりません。キーワードでの検索は、今までどおりできます。
  - Titan のまま使うなら、`embeddingModel` に `amazon.titan-embed-text-v2:0` を指定します。何も変わりません。
- **自己登録を有効にしていたサイト**：管理画面の切り替えが無くなり、`PUT /api/v1/admin/settings/registration-enabled` は 404 を返します。多くの人に使ってもらうサイトは、SSO を使ってください。既存のユーザーを SSO に紐づける場合は、先に、SSO のガイドの手順で自分で登録したユーザーを確かめてください。他人がそのアドレスで登録していると、その人のパスワード・セッション・API トークンが使えるまま残ります。本人と確かめられないユーザーは、パスワードを再設定してください。3 つとも使えなくなります。そうしたユーザーの紐づけをすでに予約しているなら、上げる前に済ませてください。以前の版で作った予約は上げた後も使われ、それまでの使い方は止まりません。
- **AWS のマルチサイト**：拡張機能の移動は、デプロイが自動で行います。移動してから新しい版に入れ替わるまでの間、検索がキーワードだけになることがあります。保存できなかった埋め込みベクトルは、後で作り直されます。この版より前に取ったサイトのダンプを新しいサイトに戻すときは、拡張機能をいったん元の場所へ戻す必要があります。マルチサイトのガイドの手順に従ってください。
- **Entra ID での SSO**：「メール」属性が空の人も入れるようにするには、アプリの登録で、ID トークンのオプションの要求に `upn` を追加します。今ログインできている人には影響しません。
- **API の利用者**：リソースとデータセットの応答から `columnSettings` が無くなりました（文書には載せていなかった項目です）。列の型・主キー・役割は `GET /api/v1/resources/{id}/schema` で読めます。
- **開発者**：手元で使うポートと OpenSearch Dashboards は `compose.override.dev.sample.yml` に移しました。一度だけ `cp compose.override.dev.sample.yml compose.override.yml` を実行し、`docker compose up -d` してください。すでに `compose.override.yml` がある場合は、内容を合わせてください。GPU の設定は、見本にコメントで入っています。

## [0.61.1] - 2026-12-25

**Maintenance**

- Two indirect dependencies are raised to versions that fix newly published security advisories (#1583). Neither affected a running KUKAN site.
  - `domutils` 4.1.2 is used only to build the project's website.
  - `hono` 4.13.28 comes with the MCP SDK. The advisory is about its AWS Lambda adapter, which KUKAN does not use.

**Upgrade Notes** (for system administrators)

- There is no migration and no setting to change. If you are updating from 0.60.0 or earlier, read the Upgrade Notes of 0.61.0 first.

---

**保守**

- 新しく公開された脆弱性に合わせて、間接の依存を 2 つ、修正版に上げました（#1583）。どちらも、稼働中の KUKAN のサイトには影響しないものです。
  - `domutils` 4.1.2：公式サイトのビルドだけで使います。
  - `hono` 4.13.28：MCP SDK と一緒に入ります。脆弱性は AWS Lambda 用のアダプターのもので、KUKAN では使っていません。

**更新時の注意**（システム管理者向け）

- マイグレーションも、変える設定もありません。0.60.0 以前から上げる場合は、先に 0.61.0 の「更新時の注意」を読んでください。

## [0.61.0] - 2026-12-25

**Highlights**

- **A round of security fixes.** This release fixes most of what a new security review of the whole project found. Small files and unusual requests can no longer hold the server or the worker for long, information of a purged version no longer stays behind, and internal error details and addresses no longer appear in answers. Several requests far beyond normal use are now refused; see the Upgrade Notes before updating.
- **The Public Data License (PDL 1.0) can be chosen as a dataset's license.** It is the successor to Japan's Government Standard Terms of Use, and comes first in the list of licenses (#1581).

**Features**

- **Public Data License (PDL 1.0).** Its ID is `PDL-1.0`, and it counts as an open license, like the Government Standard Terms of Use: its text says it is compatible with CC BY 4.0. It is not on the Open Definition's list of approved licenses. IDs of known licenses are now saved in one spelling (`cc-by-4.0` becomes `CC-BY-4.0`), so datasets brought in from other catalogs no longer split into two choices in the search filter. Searching by the other spelling still works (#1581).
- The single sign-on settings have a button that copies the redirect URI to register with the identity provider (#1526).

**Bug Fixes**

Access and sign-in

- When adding members to an organization or a category, users whose email address has not been confirmed as their own are marked "Email unverified", in the candidates and in the member list. They can still be added (#1569).
- An API token can no longer be issued by a request whose session is revoked while it runs, for example by a password reset (#1560).
- An organization, category or dataset can no longer be given a name that is the ID of another one, which could send an operation to the wrong one. The dashboard now works by ID throughout (#1559).
- On a site where only sysadmins may sign in with a password, the refusal is the same, and takes the same time, whatever the address. Sign-in forms no longer put the password in the URL when sent before the page's scripts have loaded (#1573).
- On a site served over plain HTTP, writes sent from another site's page are refused also when the browser does not say where they come from in `Sec-Fetch-Site` (#1573).
- An SVG preview opened directly by its URL can no longer submit forms from the site's origin (#1555).

Purged and replaced versions

- Purging a version now also removes its column information and its text in the search index when the current file has no text or cannot be read. A version can no longer be downloaded from the moment its purge is requested (when it is the current one, the ordinary download of the resource goes on until the purge is done), and a type change that was compared with a purged version no longer shows the earlier type (#1554, #1576).

Stability

- Saving several datasets at once can no longer use up the database connections and leave other visitors waiting (#1552).
- Very long text in searches, passwords, headings and descriptions no longer holds the server (#1550).
- Reading documents through the API and MCP takes turns, and what one request reads is bounded (#1575). AI metadata suggestions take turns too (#1578).
- Metadata, tags, resources of a dataset and formats in a search have upper limits. Saving a dataset with many tags is also much faster (#1568, #1578).
- Small files made to be costly — Excel, CSV, JSON, PDF, Markdown — can no longer take up the worker's time or memory as they could before (#1563, #1565, #1567, #1577, #1579).
- Downloads that are cut off, and `HEAD` requests, release their connection to the storage at once (#1562).
- Fetching external URLs no longer spins when many of them redirect to one busy host (#1564), and link checks that reach no result no longer keep other resources from being checked (#1553).
- A document whose text contains certain Unicode line separators can be read again. It used to fail in the text view and could make a passage search fail. No reprocessing is needed (#1558).
- A missing static file gets an empty 404 instead of a full page (#1571).

Queries, MCP and OData

- An SQL query's column names count toward the size limit of its result, and a very long error message is cut short (#1561). Functions that run SQL given as text, such as `query()`, are refused (#1574).
- MCP answers no longer carry the details of an internal failure, and mark which part is the document's own text. An OData page that fails midway ends as a connection error instead of looking complete (#1566).

Deployment

- Multi-site Docker Compose now passes `FETCH_DENY_PRIVATE_NETWORKS`, `FETCH_DENY_HOSTS`, `TIME_ZONE` and `AI_EMBEDDING_DIMENSIONS` to the containers. They had no effect before. The reason shown for a failed fetch no longer includes internal addresses (#1572).
- AWS: the connection that prepares each site's database no longer depends on settings the site can change (#1556), and the edge drops a request header that could leave an empty page in the cache (#1557).

Display

- The user list in the dashboard no longer always scrolls sideways (#1524).

**Improvements**

- The metadata sent to the AI model when writing a resource's description is bounded in length. Existing descriptions are not rewritten (#1570).

**Documentation**

- The API and MCP pages list the new limits. The single sign-on guide has a check for sites that allowed self-registration before v0.57.0, and the README and the sample Caddyfile explain the risk of plain HTTP and how to use TLS on a closed network (#1569, #1573, #1575, #1578). ADR-019 now says that the on-premises log stack is left to each site (#1518).

**Upgrade Notes** (for system administrators)

- **Migrations:** two run on their own. 0067 adds an index for tags. 0068 puts the IDs of known licenses into one spelling; the kind of license and the update date do not change, and the CKAN-compatible API returns the new spelling in `license_id`. A dataset saved by the old version during the deploy with another spelling is missing from the license filter until it is saved again.
- **Text of versions purged before this release** may still be in the search index. Under "Rebuild the search index", check "Also rebuild the index of file content" and run it: this clears PDFs without text and workbooks with a password. To be sure of clearing everything, including ZIP files that cannot be opened, run "Reprocess all resources" for all formats; content search is incomplete until it finishes. Column information left by such a version goes away when the file is replaced by one that can be read.
- **Sites that allowed self-registration before v0.57.0 and use, or plan to use, single sign-on:** follow the check in the single sign-on guide before linking users by email address.
- **Plain HTTP sites, and older browsers:** a write by a signed-in user from a page of another host or port gets 403. If that is intended, or the site is open under another name, add the origin to `TRUSTED_ORIGINS`.
- **Multi-site Docker Compose:** update `compose.site.yml` and restart. If a site's env file already sets any of the four variables above, it takes effect now. With `FETCH_DENY_PRIVATE_NETWORKS=true`, files on your internal network are no longer fetched. If `AI_EMBEDDING_DIMENSIONS` is set, check that it is the value you intend.
- **Metadata limits:** a save past a limit gets 400, also for long values stored earlier. Titles and resource names 2,000 characters (the limit of 100 for the name used in a dataset's, organization's or category's URL is unchanged), URLs 8,000, descriptions 30,000 (10,000 for a resource), custom fields 50,000 as JSON (20,000 for a resource), 500 tags and 1,000 resources per dataset (up to 500 resources in the request that creates the dataset). A dataset already over 1,000 resources can still be viewed and edited, but not added to. Check these before migrating from CKAN.
- **Resources with a non-ASCII `mimetype`** (possible only through the API) can no longer be saved. This clears them, and the type is then detected automatically: `UPDATE resource SET mimetype = NULL WHERE mimetype ~ '[^\x20-\x7e]';`
- **Names equal to another row's ID** saved before this release remain. Find them with the following, once each for `organization`, `"group"` and `package`, and rename any that appear: `SELECT a.id, a.name FROM organization a JOIN organization b ON a.name = b.id::text AND a.id <> b.id;`
- **API and MCP clients** (a refusal inside an MCP tool is returned as the tool's error, `isError: true`, not as an HTTP status):
  - 400: `fq` and `fq_list` over 10,000 characters together, more than 20 `res_format`, more than 5 messages in one MCP request, `newPassword` sent anywhere but `/change-password`, SQL queries that use `query()` and the like, and query results whose column names alone exceed 5 MB or still repeat.
  - 429: more than 4 document outline and section reads, or 4 MCP `search_datasets` calls, at once from one caller (anonymous callers are counted by address), and more than 2 AI suggestions at once per user. Wait and try again.
  - 413: a document whose extracted text has a line too long to read. Reprocessing the resource may fix it.
  - When OpenSearch does not answer in time, the search returns 503 after about 10 seconds (up to about 40 before).
- **Files that are now treated differently when next processed:** a file whose column names exceed 256 KB in total is not shown as a table. An XLSX over 1 GB when unpacked gives neither text nor a table. A document whose extracted data exceeds 512 MB gives no text. In a very heavy PDF, later pages may lack figure information and the check for garbled text. A URL whose redirect target stays busy is recorded as failed after 20 waits; to try again, reprocess it with fetching from the URL turned on.
- **Tables processed earlier with a single value of about a million characters or more:** once the index is rebuilt, that value is not searchable until the resource is reprocessed. After that, its first 65,536 characters are.
- **Failed fetches:** when a host gave no response, the detailed reason is now only in the worker's log. Reasons recorded earlier stay until the resource is reprocessed.
- **CloudFront:** invalidating `/odata/*` once after the deploy makes sure that no OData page cut midway is left in the cache.

---

**ハイライト**

- **セキュリティの修正をまとめて入れました。** プロジェクト全体をあらためて点検し、見つかったものの大半を直しました。小さなファイルや特殊な要求でサーバーや worker が長く占有されること、削除した版の情報が残ること、内部のエラーの詳細やアドレスが応答に出ることを防ぎます。通常の使い方を大きく超える要求は断るようになるので、更新の前に「更新時の注意」を見てください。
- **データセットのライセンスに「公共データ利用規約（第1.0版）」（PDL1.0）を選べるようになりました。** 政府標準利用規約の後継で、選択肢の先頭に出ます（#1581）。

**機能**

- **公共データ利用規約（PDL1.0）。** ID は `PDL-1.0` です。規約に CC BY 4.0 と互換と書かれているので、政府標準利用規約と同じくオープンなライセンスとして扱います（Open Definition の承認済みの一覧には載っていません）。あわせて、一覧にあるライセンスの ID を同じ表記で保存するようにしました（`cc-by-4.0` は `CC-BY-4.0` になります）。ほかのカタログから取り込んだデータセットが、検索の絞り込みで別の選択肢に分かれなくなります。これまでの表記でも検索できます（#1581）。
- SSO の設定に、IdP に登録するリダイレクト URI をコピーするボタンを付けました（#1526）。

**バグ修正**

権限とログイン

- 組織・カテゴリーにメンバーを追加するとき、メールアドレスが本人のものか確かめていない利用者に「メール未確認」と表示します。候補とメンバーの一覧の両方に出ます。追加は今までどおりできます（#1569）。
- 要求の途中でパスワードの再設定などによりセッションが失効したとき、API トークンが発行されないようにしました（#1560）。
- 組織・カテゴリー・データセットに、別のものの ID と同じ名前を付けられないようにしました。操作が別のものに届くことがありました。管理画面の操作は、すべて ID で行います（#1559）。
- パスワードでのログインを sysadmin だけにしたサイトで、断るときの答えと時間を、アドレスによらず同じにしました。また、ページのスクリプトが読み込まれる前にログインのフォームを送っても、パスワードが URL に載らないようにしました（#1573）。
- 平文の HTTP で動くサイトで、ブラウザが `Sec-Fetch-Site` を送らない場合も、別のサイトのページからの書き込みを断るようにしました（#1573）。
- SVG のプレビューの URL を直接開いたとき、サイトのオリジンからフォームを送信できないようにしました（#1555）。

削除した版と差し替えた版

- 版を削除（パージ）したとき、今のファイルにテキストが無い場合や読めない場合も、削除した版の列の情報と検索の本文を消すようにしました。削除を申し込んだ時点で、その版はダウンロードできなくなります（今の版を削除するときは、処理が終わるまでリソースの通常のダウンロードは続きます）。型の変化の確認では、比べた相手の版が削除されていれば、変わる前の型を表示しません（#1554、#1576）。

安定性

- 複数のデータセットを同時に保存したとき、データベースの接続を使い切って、ほかの利用者を待たせることが無くなりました（#1552）。
- 検索条件・パスワード・見出し・説明文にとても長い文字列を渡しても、サーバーが止まらないようにしました（#1550）。
- API と MCP での文書の読み取りは順番に行い、1 回に読む量にも上限を設けました（#1575）。AI によるメタデータの提案も順番に行います（#1578）。
- メタデータの長さ、タグとリソースの件数、検索で指定する形式の数に上限を設けました。多くのタグを持つデータセットの保存も、大幅に速くなりました（#1568、#1578）。
- 処理に大きな負荷がかかるように作られた小さなファイル（Excel・CSV・JSON・PDF・Markdown）で、worker の時間やメモリが占有されにくいようにしました（#1563、#1565、#1567、#1577、#1579）。
- 途中で切れたダウンロードと `HEAD` の要求で、ストレージへの接続をすぐに解放するようにしました（#1562）。
- 多数の外部 URL が混み合った 1 つのホストへ転送されるとき、取得が空回りしないようにしました（#1564）。結論の出ないリンクの確認が、ほかのリソースの確認を妨げることも無くなりました（#1553）。
- 本文に特定の Unicode の行区切り文字を含む文書を読めるようにしました。これまではテキストの表示が失敗し、文章検索全体が失敗することもありました。再処理は要りません（#1558）。
- 無い静的ファイルを求められたとき、ページを描画せず、空の 404 を返すようにしました（#1571）。

クエリ・MCP・OData

- SQL クエリの結果の大きさの上限に、列名も含めました。とても長いエラーの文は途中で切ります（#1561）。`query()` など、文字列で渡した SQL を実行する関数は断ります（#1574）。
- MCP の応答に、内部の障害の詳細を出さないようにしました。どこが文書の本文かも示します。OData のページを返す途中で失敗したときは、完全な応答に見えないよう、接続のエラーにします（#1566）。

デプロイ

- マルチサイトの Docker Compose で、`FETCH_DENY_PRIVATE_NETWORKS`・`FETCH_DENY_HOSTS`・`TIME_ZONE`・`AI_EMBEDDING_DIMENSIONS` がコンテナーに渡るようにしました。これまでは書いても効いていませんでした。取得に失敗した理由に、内部のアドレスを出さないようにしました（#1572）。
- AWS で、各サイトのデータベースを準備する接続が、サイト側で変えられる設定に左右されないようにしました（#1556）。空のページがキャッシュに残る原因になりうるヘッダーを、エッジで落とすようにしました（#1557）。

表示

- ユーザー管理の一覧で、いつも横スクロールが出ていたのを直しました（#1524）。

**改善**

- AI でリソースの説明を作るときに送るメタデータの長さに、上限を設けました。既存の説明は書き直しません（#1570）。

**ドキュメント**

- API と MCP のページに、新しい上限を載せました。SSO の手順書に、v0.57.0 より前に自己登録を開けていたサイトの確認手順を足しました。README と Caddyfile のひな形に、平文の HTTP の危険と、閉域網で TLS を使う方法を書きました（#1569、#1573、#1575、#1578）。ADR-019 に、オンプレミスのログ基盤は各サイトで用意することを明記しました（#1518）。

**更新時の注意**（システム管理者向け）

- **マイグレーション：** 2 つが自動で走ります。0067 はタグの索引を足します。0068 は一覧にあるライセンスの ID の表記を揃えます。ライセンスの種類と更新日時は変わりません。CKAN 互換 API の `license_id` は、揃えた後の表記になります。デプロイの途中で古い版が別の表記を保存したデータセットは、保存し直すまでライセンスの絞り込みに出ません。
- **このリリースより前に削除した版の本文**が、検索の索引に残っていることがあります。「検索インデックスの再構築」を「ファイルの本文の索引も作り直す」にチェックを入れて実行すると、テキストの無い PDF とパスワード付きのブックの分は消えます。開けない ZIP も含めて確実に消すには、「全リソースの再処理」をすべての形式で実行してください。終わるまで、本文の検索結果は揃いません。残った列の情報は、読めるファイルに差し替えると消えます。
- **v0.57.0 より前に自己登録を開けていて、SSO を使っている（使う予定の）サイト：** メールアドレスで利用者を紐づける前に、SSO の手順書の確認をしてください。
- **平文の HTTP のサイトと古いブラウザ：** ログイン中の利用者が、別のホストや別のポートのページから書き込むと 403 になります。意図した連携の場合や、サイトを別名でも開いている場合は、そのオリジンを `TRUSTED_ORIGINS` に足してください。
- **マルチサイトの Docker Compose：** `compose.site.yml` を更新して起動し直してください。上の 4 つの変数をサイトの env ファイルに書いてあれば、この時点から効きます。`FETCH_DENY_PRIVATE_NETWORKS=true` なら、庁内・社内のネットワークにあるファイルを取得しなくなります。`AI_EMBEDDING_DIMENSIONS` を書いている場合は、意図した値かを確かめてください。
- **メタデータの上限：** 超える保存は 400 になります。以前に保存した長い値も同じです。タイトルとリソースの名前は 2,000 文字（データセット・組織・カテゴリーの URL に使う名前は、今までどおり 100 文字）、URL は 8,000 文字、説明は 30,000 文字（リソースは 10,000 文字）、カスタムフィールドは JSON で 50,000 文字（リソースは 20,000 文字）、1 データセットにつきタグ 500 件・リソース 1,000 件（データセットの作成と同時に送るのは 500 件）までです。すでに 1,000 件を超えるデータセットは、閲覧と編集はできますが、リソースを追加できません。CKAN から移行するときは、先に確かめてください。
- **ASCII 以外の文字を含む `mimetype` を持つリソース**（API からだけ入れられます）は、保存できなくなります。次で空にすると、種類は自動の判定に戻ります：`UPDATE resource SET mimetype = NULL WHERE mimetype ~ '[^\x20-\x7e]';`
- **別の行の ID と同じ名前**が以前に付けられていれば、そのまま残ります。次を `organization`・`"group"`・`package` のそれぞれで実行し、出てきたものがあれば改名してください：`SELECT a.id, a.name FROM organization a JOIN organization b ON a.name = b.id::text AND a.id <> b.id;`
- **API と MCP のクライアント**（MCP のツールの中で断ったときは、HTTP の状態コードでなく、ツールのエラー（`isError: true`）で返ります）**：**
  - 400 になるもの：合計 10,000 文字を超える `fq`・`fq_list`、21 件以上の `res_format`、1 回に 5 件を超える MCP のメッセージ、`/change-password` 以外に送った `newPassword`、`query()` などを使った SQL クエリ、列名だけで 5 MB を超えるか同じ列名が残るクエリの結果。
  - 429 になるもの：1 つの呼び出し元（匿名は接続元のアドレス）から同時に 4 件を超える文書のアウトラインと節の読み取り、同じく 4 件を超える MCP の `search_datasets`、1 人で同時に 2 件を超える AI の提案。少し待ってから再試行してください。
  - 413 になるもの：抽出したテキストに、長すぎて読めない行がある文書。リソースの再処理で読めるようになることがあります。
  - OpenSearch が時間内に答えないとき、検索は約 10 秒で 503 を返します（これまでは最大で約 40 秒）。
- **次に処理するときから扱いが変わるファイル：** 列名の合計が 256 KB を超えるファイルは、表になりません。展開後が 1 GB を超える XLSX は、テキストも表も作りません。抽出したデータが 512 MB を超える文書は、テキストを作りません。とても重い PDF では、後ろのページに図の情報と文字化けの判定が付かないことがあります。転送先が混み続ける URL は、20 回待った後に失敗として記録します。「URL からファイルを取得し直す」を付けて「再処理」するとやり直せます。
- **1 つの値が約 100 万文字以上の、以前に処理した表：** 索引を作り直すと、その値は再処理するまで検索に出ません。再処理すると、先頭の 65,536 文字までで検索できます。
- **取得の失敗の理由：** 相手のホストから応答が無かったときの細かい理由は、worker のログにだけ残ります。以前に記録された理由は、リソースを再処理するまで残ります。
- **CloudFront：** デプロイの後に `/odata/*` を一度無効化すると、途中で切れた OData のページがキャッシュに残る心配が無くなります。

## [0.60.0] - 2026-12-20

**Highlights**

- **Ichitaro files are now shown with ibisOffice too.** The original layout of an Ichitaro document (JTD, JTT) is drawn by the same viewer as Word, Excel and PowerPoint files, raised to ibisOffice 0.8.13. Ruled tables no longer break apart, and pages are drawn at their paper size. The previous Ichitaro viewer (EZPZ File JTD) is removed (#1511).

**Features**

- **Ichitaro originals with ibisOffice 0.8.13 (#1511).** Ichitaro files open in the same viewer as Office files, and stay on ibisOffice even where a site has chosen Office Online Viewer for Office files (Office Online Viewer cannot read Ichitaro). A document with two or more sheets is drawn as continuous pages, in place of the former list of sheets. Like Office originals, Ichitaro originals now need a browser with WebGPU or WebGL2; where neither is available, the page points to the extracted text. In some documents, paragraph indents or alignment differ from the original, or table rows overlap; these are being reported upstream.

**Performance**

- **Faster pipeline builds for Web Functions environments (#1510).** On an environment whose web runs on Web Functions, the pipeline's Build step now builds every site's web assets in parallel (three at a time on a larger build machine), and carries them over to the next Build in a cache that expires after 7 days. A push that changes only the infrastructure code or the documentation skips these builds altogether. Environments running the web on Fargate are unchanged.

**Documentation**

- **Upgrading PostgreSQL (16 → 18)**: Aurora also takes a snapshot on its own before a major upgrade (the guide said it did not). On Aurora Serverless v2 with a maximum of 2 ACU, the upgrade fails for lack of memory; the guide now shows how to raise the capacity to 4 ACU for the upgrade and set it back afterwards, with the measured downtime (#1514).

**Known Issues**

- In a PowerPoint file saved with drawing guides, ibisOffice 0.8.13 shows the guides (red dotted lines) in the viewer. This has been reported upstream ([ibisjp/ibis-office#481](https://github.com/ibisjp/ibis-office/issues/481)).

**Upgrade Notes** (for system administrators)

- No reprocessing is needed.
- **Closed networks**: replace the zip placed in `apps/web/vendor/ibis-office/` with `ibisOffice-0.8.13-Web.zip`.
- **Web Functions environments with a pipeline**: the first Build after this release still builds the sites one by one; the pipeline then updates itself, and parallel builds and the cache start from the next Build. The pipeline gains an S3 bucket for the cache, and its Build step runs on a larger machine.

---

**ハイライト**

- **一太郎のファイルも ibisOffice で表示するようになりました。** 一太郎の文書（JTD・JTT）の原本の見た目を、Word・Excel・PowerPoint と同じビューアーで描きます。ibisOffice は 0.8.13 に上げました。罫線の表が途切れず、用紙の大きさのページで描かれます。これまでの一太郎のビューアー（EZPZ File JTD）は外しました（#1511）。

**新機能**

- **一太郎の原本を ibisOffice 0.8.13 で描きます（#1511）。** 一太郎のファイルは Office のファイルと同じビューアーで開きます。サイトが Office に Office Online Viewer を選んでいても、一太郎は ibisOffice で描きます（Office Online Viewer は一太郎を読めないため）。シートが 2 枚以上ある文書は、これまでのシートの一覧の代わりに、続いたページとして描きます。Office の原本と同じく、一太郎の原本にも WebGPU か WebGL2 に対応したブラウザが要るようになりました。描けないブラウザでは、抽出したテキストへ案内します。文書によっては、段落の字下げや寄せ方が原本とずれたり、表の行が重なったりします。見つけたものから開発元に報告しています。

**性能**

- **Web Functions の環境で、パイプラインのビルドが速くなりました（#1510）。** web を Web Functions で動かす環境では、パイプラインの Build で、各サイトの web の成果物を並列に作るようにしました（大きめのビルド用マシンで 3 つずつ）。作ったものは次の Build に持ち越し、キャッシュは 7 日で失効します。インフラのコードか文書だけを変えた push では、このビルドを丸ごと飛ばします。web を Fargate で動かす環境は変わりません。

**ドキュメント**

- **PostgreSQL のアップグレード（16 → 18）**：Aurora もメジャー版の更新の前にスナップショットを自動で取ります（ガイドは「取らない」と誤っていました）。Aurora Serverless v2 で容量の上限が 2 ACU だと、メモリが足りずに更新が失敗します。更新の間だけ容量を 4 ACU に上げて終わったら戻す手順と、実際に止まった時間を載せました（#1514）。

**既知の問題**

- 描画のガイド線を保存した PowerPoint のファイルでは、ibisOffice 0.8.13 のビューアーにガイド線（赤い点線）が出ます。開発元に報告済みです（[ibisjp/ibis-office#481](https://github.com/ibisjp/ibis-office/issues/481)）。

**アップグレードの注意**（システム管理者向け）

- 再処理は要りません。
- **閉域網**：`apps/web/vendor/ibis-office/` に置く zip を `ibisOffice-0.8.13-Web.zip` に置き直してください。
- **パイプラインでデプロイする Web Functions の環境**：このリリースの後の最初の Build では、これまでどおりサイトを 1 つずつ作ります。そこでパイプラインが自身を更新し、次の Build から並列のビルドとキャッシュが使われます。パイプラインには、キャッシュ用の S3 バケットが 1 つ加わり、Build はより大きなマシンで動きます。

## [0.59.0] - 2026-12-20

**Highlights**

- **The `vector` and `pg_trgm` extensions now keep up with PostgreSQL by themselves.** A new PostgreSQL version (a major upgrade, a minor upgrade, or the automatic minor upgrade of RDS and Aurora) brings newer versions of these extensions, but a database keeps the old ones until someone runs `ALTER EXTENSION ... UPDATE` — which on AWS needs the master's credentials. That step is now done by KUKAN on the deploy after the upgrade, and the guide no longer asks for it (#1505).

**Features**

- **Extensions are updated on deploy (#1505).** On a multi-site deployment, the Lambda that manages each site's database checks the extensions on every deploy of the site's stack and updates those behind, as the master. Its log shows `[site-db] kukan_<site> vector 0.8.1 -> 0.8.6` (or `up to date`). On a single site and with Docker Compose, the worker does the same when it starts, where its database role owns the extensions; otherwise it only logs a warning. A failed update only logs a warning too, so it never stops a deploy, and the old version keeps working.
- **The Slack deploy notification shows the version (#1507).** Every message now carries a line such as `version v0.59.0 (release notes)`. Until now the version appeared only when the deployed commit was the release commit itself, so a fork deploying a merge commit saw none. Between releases the line shows the last release's version.

**Documentation**

- **Upgrading PostgreSQL (16 → 18)**: the manual `ALTER EXTENSION vector UPDATE` steps are replaced by how to check that the deploy updated the extensions. After a Docker Compose upgrade, the extensions are already at the new versions (the restore creates them so); the guide shows how to check (#1505).

**Upgrade Notes** (for system administrators)

- No action is needed.
- On a multi-site deployment, every deploy now updates each site's database resource in CloudFormation (`Custom::KukanSiteDatabase`), so that the extension check runs even when nothing else changed. This is expected.
- If you upgraded PostgreSQL without running `ALTER EXTENSION vector UPDATE`, the first deploy of this version updates the extensions.

---

**ハイライト**

- **拡張機能の `vector` と `pg_trgm` が、PostgreSQL の版に自動で追いつくようになりました。** PostgreSQL の版が上がる（メジャー・マイナーの版上げ、RDS・Aurora の自動マイナーバージョンアップ）と、これらの拡張機能の新しい版が使えるようになります。ただ、データベースは `ALTER EXTENSION ... UPDATE` を実行するまで古い版のままで、AWS ではこの実行にマスターの資格情報が要りました。版上げの後のデプロイで KUKAN がこれを行うようにし、ガイドの手作業の手順も外しました（#1505）。

**新機能**

- **拡張機能をデプロイで更新します（#1505）。** マルチサイトでは、各サイトのデータベースを管理する Lambda が、サイトのスタックのデプロイのたびに拡張機能を確かめ、版が遅れているものをマスターの権限で更新します。ログには `[site-db] kukan_<サイト> vector 0.8.1 -> 0.8.6`（または `up to date`）と出ます。シングルサイトと Docker Compose では、worker が起動するときに同じことを行います（データベースのロールが拡張機能の持ち主のとき。そうでなければ警告をログに出すだけです）。更新に失敗しても警告を出すだけで、デプロイは止まらず、古い版のまま動き続けます。
- **Slack のデプロイ通知に版が出るようになりました（#1507）。** 通知に `version v0.59.0 (release notes)` のような行が入ります。これまでは、デプロイしたコミットがリリースのコミットそのもののときだけ版が出ていたので、マージコミットをデプロイするフォークでは出ませんでした。リリースの間のデプロイには、直前のリリースの版が出ます。

**ドキュメント**

- **PostgreSQL のアップグレード（16 → 18）**：手作業の `ALTER EXTENSION vector UPDATE` を外し、デプロイで拡張機能が更新されたことの確かめ方に置き換えました。Docker Compose で移したときは、復元の時点で拡張機能が新しい版で作られるので、その確かめ方を載せました（#1505）。

**アップグレードの注意**（システム管理者向け）

- 作業は要りません。
- マルチサイトでは、何も変えていないデプロイでも拡張機能を確かめるため、デプロイのたびに CloudFormation で各サイトのデータベースのリソース（`Custom::KukanSiteDatabase`）が更新されます。想定どおりの動きです。
- `ALTER EXTENSION vector UPDATE` を実行せずに PostgreSQL を上げた環境では、この版の最初のデプロイで拡張機能が更新されます。

## [0.58.1] - 2026-12-20

**Highlights**

- **Upgrading PostgreSQL to 18 on AWS is easier to get right.** Where some downtime is acceptable, the System Admin Guide now recommends upgrading in place: a small database measured about 3 minutes of downtime, most of it the backup AWS takes first. Blue/Green stays for production environments that must not stop, and its steps now cover what tripped up a multi-site run (#1498, #1503).

**Bug Fixes**

- **An environment switched over by Blue/Green onto a newer minor version can now be deployed with `postgresVersion: '18'`.** The RDS console recommends the newest minor version (for example 18.7), which can be newer than the default one that a template naming only `18` stands for (for example 18.3). The deploy then asked RDS to go back down, failed, and stopped at `UPDATE_ROLLBACK_FAILED`. The new optional setting `postgresMinorVersion` (for example `'18.7'`) names the database's full version so the template matches it. It is meant only for this case, not for new environments; environments that do not set it are unchanged (#1502).

**Documentation**

- **Upgrading PostgreSQL (16 → 18)**, Blue/Green: on a multi-site deployment, raise `max_logical_replication_workers` and `max_worker_processes` before the reboot, since Blue/Green takes one worker per database; drop tables left in the old `ducklake` schema with `drop-shared-lake-catalog.js --commit`; how to delete a failed Blue/Green deployment together with its green database; how to recover when the deploy after the switchover stops at `UPDATE_ROLLBACK_FAILED` (#1498, #1502).
- **Upgrading PostgreSQL (16 → 18)**, in place: the downtime estimate changes from tens of minutes to a few minutes for a small database, from a measured run (#1503).
- The first deploy of v0.58.0 can also turn on logical replication, so one reboot covers both changes before a Blue/Green upgrade (#1494).
- The environment settings page lists `postgresMinorVersion` (#1502).

**Upgrade Notes** (for system administrators)

- No action is needed for environments that are not upgrading PostgreSQL.
- **Switched over by Blue/Green and not yet deployed with `postgresVersion: '18'`:** compare the database's version with the default minor (`aws rds describe-db-engine-versions --engine postgres --engine-version 18 --default-only`). If the database is newer, set `postgresMinorVersion` to its version in the same deploy.
- **Already stopped at `UPDATE_ROLLBACK_FAILED`, or kept on `postgresVersion: '16'` to avoid it:** follow "If it stops" in step 7 of the guide's Blue/Green section, then deploy with `postgresVersion: '18'` and `postgresMinorVersion`.

---

**ハイライト**

- **AWS で PostgreSQL を 18 に上げる手順を、間違えにくくしました。** 止まる時間を許せる環境には、システム管理者ガイドでその場で上げることを勧めるようにしました。小さな DB では止まったのは約 3 分で、その大半は AWS が先に取るバックアップでした。Blue/Green は止めたくない本番のためのものとして残し、マルチサイトで通したときにつまずいた点を手順に加えました（#1498、#1503）。

**不具合の修正**

- **Blue/Green で新しいマイナー版に切り替えた環境を、`postgresVersion: '18'` でデプロイできるようにしました。** RDS のコンソールは最新のマイナー版（例 18.7）を推奨と表示しますが、これは、テンプレートが `18` とだけ書いたときに使われる既定のマイナー版（例 18.3）より新しいことがあります。その場合、デプロイが RDS に版を下げるよう求めて失敗し、`UPDATE_ROLLBACK_FAILED` で止まっていました。新しい任意の設定 `postgresMinorVersion`（例 `'18.7'`）で DB の完全な版を書けば、テンプレートが実物と一致します。この場合のためだけの設定で、新しい環境では書きません。書かない環境は何も変わりません（#1502）。

**ドキュメント**

- 「**PostgreSQL のアップグレード（16 → 18）**」の Blue/Green：Blue/Green はデータベースごとにワーカーを使うので、マルチサイトでは再起動の前に `max_logical_replication_workers` と `max_worker_processes` を上げること、古い `ducklake` スキーマの表を `drop-shared-lake-catalog.js --commit` で消すこと、作成に失敗した Blue/Green を Green ごと消す方法、切り替えの後のデプロイが `UPDATE_ROLLBACK_FAILED` で止まったときの直し方を加えました（#1498、#1502）。
- 「**PostgreSQL のアップグレード（16 → 18）**」のその場で上げる：止まる時間の目安を、実測をもとに「数十分」から「小さな DB で数分」に直しました（#1503）。
- v0.58.0 を初めてデプロイするときに論理レプリケーションも有効にでき、Blue/Green の前の再起動が 1 回で済むことを書きました（#1494）。
- 環境設定のページに `postgresMinorVersion` を加えました（#1502）。

**アップグレードの注意**（システム管理者向け）

- PostgreSQL を上げていない環境では、作業は要りません。
- **Blue/Green で切り替えて、まだ `postgresVersion: '18'` でデプロイしていない環境：** DB の版を、既定のマイナー版（`aws rds describe-db-engine-versions --engine postgres --engine-version 18 --default-only`）と比べてください。DB のほうが新しければ、同じデプロイで `postgresMinorVersion` に DB の版を書きます。
- **すでに `UPDATE_ROLLBACK_FAILED` で止まった環境、またはそれを避けて `postgresVersion: '16'` のままにしている環境：** ガイドの Blue/Green の手順 7 にある「止まったとき」に従い、そのうえで `postgresVersion: '18'` と `postgresMinorVersion` を書いてデプロイしてください。

## [0.58.0] - 2026-12-19

**Breaking Changes**

- **Every environment must now name its PostgreSQL major version.** On AWS, each environment in `environments.ts` needs `postgresVersion` (`'16'` or `'18'`); without it, synth stops and asks for one, so a pipeline deploys nothing. With Docker Compose, `.env` needs `POSTGRES_VERSION` (`16` or `18`); without it, `docker compose up` refuses to start, for the single-site and the multi-site setups alike. **An existing environment runs PostgreSQL 16: write `16` before upgrading to this release.** Writing `16` and upgrading changes nothing. There is no default so that a later release can never move an environment to a new major version without its administrator noticing (#1491).

**Highlights**

- **PostgreSQL 18 is now recommended.** New environments should start on 18, and environments on 16 should move soon. Docker Compose moves the data with the bundled `scripts/upgrade-postgres.sh` (dump and restore; the 16 data stays where it was, so switching back is possible). On AWS, an environment that may stop is upgraded in place, and a production environment that must not stop goes through RDS Blue/Green, rehearsed on a staging environment first. A new page in the System Admin Guide, **Upgrading PostgreSQL (16 → 18)**, walks through both (#1490, #1491).
- **Audio files play in the browser.** MP3, M4A, AAC, WAV, FLAC, OGG and OPUS resources get a player on the resource page. Seeking fetches only the part being played, and playback pauses when you pick another resource or switch tabs. Other audio formats (AIFF, WMA, MIDI, …) are still offered for download (#1477).
- **Questions written as sentences find what they should.** Words such as 「どれ」「どこ」「これ」 in a question (which, where, this) are no longer required to appear in the text: keyword search asks for every word of the query, so a question like 「コンビニで戸籍の証明書はどれくらい発行されている?」 used to find nothing. The text and its index are unchanged (#1485).
- **Large Excel workbooks open faster in the browser.** The "Original" tab shows the first sheet as soon as it is drawn and reads the other sheets afterwards, and the in-browser Office viewer (ibisOffice 0.8.12) is smaller, from 122 MB to 91 MB unpacked. No reprocessing is needed (#1460).

**Features**

- Multi-site environments on AWS can set `connectionBudget: 'warn'`, so that a worst-case estimate of database connections above the shared database's limit only warns at synth instead of stopping it. The default stays `'error'`. Meant for quiet environments whose actual connections are watched (#1472).

**Bug Fixes**

- **Rebuild the search index** on Index Management, with "Also rebuild the index of file content" ticked, now indexes JSON and GeoJSON files that are read as tables by their table, as reprocessing does; it used to index them as plain text (#1455).

**Improvements**

- KUKAN runs on Node.js 26 (LTS): the container images and the Lambda functions, including Web Functions, move to the new runtime with the next deploy. Locally, `JSON.stringify` measured about twice as fast and `JSON.parse` and regular expressions about 10% faster (#1482).

**Documentation**

- The System Admin Guide gains **Upgrading PostgreSQL (16 → 18)**, and the environment settings and environment variables pages list `postgresVersion`, `postgresLogicalReplication` and `POSTGRES_VERSION` (#1490, #1491).
- ADR-061 (moving search to PostgreSQL) is on hold: its first stage waits until Aurora supports the `pg_textsearch` extension, and the stage's implementation specification is published (#1450, #1487).
- The website's dev diary adds its 10th article, on signing in with the organization's ID (#1449).

**Maintenance**

- The `pgvector/pgvector:pg16` image used by Docker Compose moved to Debian 13 and pgvector 1.0.0 (#1468, #1471); see Upgrade Notes.
- Updated dependencies, including Next.js 16.5.1, Better Auth 1.7.30, aws-cdk-lib 2.279.0 and DuckDB-Wasm (#1466, #1467, #1469, #1470, #1473, #1474).

**Upgrade Notes** (for system administrators)

- **Before upgrading, name the PostgreSQL version** (see Breaking Changes): `postgresVersion: '16'` on each environment in `environments.ts`, and `POSTGRES_VERSION=16` in each `.env` used with Docker Compose.
- **Moving to 18:** follow **Upgrading PostgreSQL (16 → 18)** in the System Admin Guide. A major version cannot be taken back down, so back up first.
  - Docker Compose: run `scripts/upgrade-postgres.sh`. Only writing `POSTGRES_VERSION=18` in `.env` starts an **empty** 18 database (the 16 data stays in its own volume, and writing `16` again brings it back).
  - AWS, in place: change `postgresVersion` in a deploy of its own, and on Aurora take a snapshot first.
  - AWS, Blue/Green: set `postgresLogicalReplication: true` and reboot the database before creating the Blue/Green deployment, and remove it and reboot again once it is switched over. While it is on, Aurora does not pause at 0 ACU.
- **AWS, first deploy of this release:** each database moves from the default parameter group to one of KUKAN's own, with the same contents. An RDS instance may restart during the deploy. Environments still on 16 get a warning at synth recommending the move.
- **Docker Compose on PostgreSQL 16:** the new `pgvector/pgvector:pg16` image is built on Debian 13, whose newer C library makes PostgreSQL warn about a collation version mismatch on connection. Moving to 18 with the script avoids this (the data is restored into a new cluster). Staying on 16, run in each database (on a multi-site setup, each site's database too): `REINDEX DATABASE <db>;`, then `ALTER DATABASE <db> REFRESH COLLATION VERSION;`, then `ALTER EXTENSION vector UPDATE;`. AWS (RDS and Aurora) is not affected.
- **Search:** after the deploy, the dashboard asks to re-analyse the search index, because the query analysis changed (#1485). Press **Re-analyse** once on each site; nothing is fetched or reprocessed. Until then, search works as before.
- **JSON and GeoJSON tables:** on a site that has run **Rebuild the search index** with "Also rebuild the index of file content" ticked, those tables may be indexed as plain text. Running it once more after this release puts them back (#1455).
- **Closed networks:** replace the ibisOffice zip in `apps/web/vendor/ibis-office/` with `ibisOffice-0.8.12-Web.zip` (#1460).
- Node.js 26 needs no action on deployed sites. Developers need Node.js 26 locally (#1482).

---

**破壊的変更**

- **すべての環境で、PostgreSQL のメジャー版の指定が必須になりました。** AWS では、`environments.ts` の各環境に `postgresVersion`（`'16'` か `'18'`）が必要です。書いていないと synth が止まって版を書くよう案内が出るので、パイプラインは何もデプロイしません。Docker Compose では、`.env` に `POSTGRES_VERSION`（`16` か `18`）が必要です。書いていないと `docker compose up` が起動を拒みます。シングルサイトでもマルチサイトでも同じです。**既存の環境は PostgreSQL 16 で動いています。このリリースに上げる前に `16` を書いてください。** `16` を書いて上げるだけなら、何も変わりません。既定値を置かないのは、将来のリリースで、管理者が気づかないまま新しいメジャー版に上がることがないようにするためです（#1491）。

**ハイライト**

- **PostgreSQL 18 を推奨にしました。** 新しい環境は最初から 18 にし、16 で動いている環境は早めに移してください。Docker Compose は、同梱の `scripts/upgrade-postgres.sh` でデータを移します（ダンプと復元。16 のデータは元の場所に残るので、戻すこともできます）。AWS では、止めてよい環境はその場で上げ、止めたくない本番は RDS の Blue/Green で上げます。本番の前に、検証環境で同じ手順を通してください。どちらの手順も、システム管理者ガイドの新しいページ「**PostgreSQL のアップグレード（16 → 18）**」にあります（#1490、#1491）。
- **音声のファイルをブラウザで再生できるようになりました。** MP3・M4A・AAC・WAV・FLAC・OGG・OPUS のリソースは、リソースのページにプレーヤーが出ます。早送りや巻き戻しでは再生する部分だけを取得し、別のリソースを選んだときや別のタブへ移ったときは一時停止します。ほかの音声の形式（AIFF・WMA・MIDI など）は、これまでどおりダウンロードで扱います（#1477）。
- **文の形の問いで、当たるべき資料が当たるようになりました。** 問いの中の「どれ」「どこ」「これ」などの語を、本文に含むことを求めなくなりました。キーワード検索は問いのすべての語を含むことを求めるので、「コンビニで戸籍の証明書はどれくらい発行されている?」のような問いは、これまで何も見つけられませんでした。本文とその索引は変わりません（#1485）。
- **大きな Excel のブックを、ブラウザで早く開けるようになりました。** 「原本」のタブは、最初のシートを描いたところで表示し、ほかのシートは後から読みます。ブラウザ内の Office ビューア（ibisOffice 0.8.12）も、展開後 122 MB から 91 MB に小さくなりました。再処理は要りません（#1460）。

**機能**

- AWS のマルチサイト環境で `connectionBudget: 'warn'` を設定すると、DB の接続数の最悪の見込みが共有 DB の上限を超えても、synth を止めずに警告だけにできます。既定は `'error'`（止める）のままです。アクセスが少なく、実際の接続数を見て運用している環境向けです（#1472）。

**バグ修正**

- 「インデックス管理」の「検索インデックスの再構築」を「ファイルの本文の索引も作り直す」にチェックを入れて実行したとき、表として読む JSON・GeoJSON を、再処理と同じく表として索引に入れるようにしました。これまではただのテキストとして入れていました（#1455）。

**改善**

- KUKAN は Node.js 26（LTS）で動くようになりました。コンテナイメージと、Web Functions を含む Lambda 関数は、次のデプロイで新しいランタイムに替わります。手元の計測では、`JSON.stringify` が約 2 倍、`JSON.parse` と正規表現が約 1 割速くなりました（#1482）。

**ドキュメント**

- システム管理者ガイドに「**PostgreSQL のアップグレード（16 → 18）**」を足し、環境設定と環境変数の表に `postgresVersion`・`postgresLogicalReplication`・`POSTGRES_VERSION` を載せました（#1490、#1491）。
- ADR-061（検索を PostgreSQL に寄せる）を保留にしました。最初の段階は、Aurora が拡張機能 `pg_textsearch` に対応するまで待ちます。その段階の実装仕様書も公開しました（#1450、#1487）。
- 公式サイトの開発記に、10 本目の記事（組織の ID でのログイン）を足しました（#1449）。

**保守**

- Docker Compose で使う `pgvector/pgvector:pg16` のイメージが、Debian 13 と pgvector 1.0.0 に替わりました（#1468、#1471）。更新時の注意を見てください。
- 依存関係を更新しました。Next.js 16.5.1、Better Auth 1.7.30、aws-cdk-lib 2.279.0、DuckDB-Wasm などです（#1466、#1467、#1469、#1470、#1473、#1474）。

**更新時の注意**（システム管理者向け）

- **上げる前に、PostgreSQL の版を書いてください**（破壊的変更を参照）。`environments.ts` の各環境に `postgresVersion: '16'`、Docker Compose で使う各 `.env` に `POSTGRES_VERSION=16` です。
- **18 への移行：** システム管理者ガイドの「PostgreSQL のアップグレード（16 → 18）」に従ってください。メジャー版は下げられないので、先にバックアップを取ってください。
  - Docker Compose：`scripts/upgrade-postgres.sh` を実行します。`.env` に `POSTGRES_VERSION=18` と書くだけでは、**空の** 18 の DB が起動します（16 のデータは別のボリュームに残っていて、`16` に戻せば元に戻ります）。
  - AWS でその場で上げる場合：`postgresVersion` の変更は、それだけで 1 回のデプロイにしてください。Aurora は先にスナップショットを取ってください。
  - AWS で Blue/Green を使う場合：Blue/Green を作る前に `postgresLogicalReplication: true` を設定して DB を再起動し、切り替えが終わったら外してもう一度再起動します。有効な間、Aurora は 0 ACU で自動停止しません。
- **AWS で、このリリースを最初にデプロイしたとき：** 各 DB のパラメータグループが、既定のものから KUKAN 自前のもの（中身は同じ）に替わります。RDS はデプロイ中に再起動することがあります。16 のままの環境では、synth で移行を勧める警告が出ます。
- **Docker Compose で PostgreSQL 16 のままの場合：** 新しい `pgvector/pgvector:pg16` のイメージは Debian 13 で作られていて、C ライブラリが新しくなったため、接続のたびに PostgreSQL が照合順序の版の不一致を警告します。スクリプトで 18 に移せば、この警告は出ません（新しいクラスターに復元するため）。16 のままにする場合は、各 DB（マルチサイトでは各サイトの DB も）で、`REINDEX DATABASE <db>;`、`ALTER DATABASE <db> REFRESH COLLATION VERSION;`、`ALTER EXTENSION vector UPDATE;` の順に実行してください。AWS（RDS・Aurora）には影響しません。
- **検索：** 問いの解析が変わったので、デプロイの後、ダッシュボードに検索の索引の再解析の案内が出ます（#1485）。各サイトで「**再解析**」を 1 回押してください。取得も再処理もしません。押すまでは、これまでどおりに検索します。
- **JSON・GeoJSON の表：** 「検索インデックスの再構築」を「ファイルの本文の索引も作り直す」にチェックを入れて実行したことのあるサイトでは、これらの表がただのテキストとして索引に入っていることがあります。このリリースの後にもう 1 回同じ操作をすると直ります（#1455）。
- **閉域網：** `apps/web/vendor/ibis-office/` に置く ibisOffice の zip を、`ibisOffice-0.8.12-Web.zip` に置き直してください（#1460）。
- Node.js 26 への移行で、稼働中のサイトに作業は要りません。開発者は手元に Node.js 26 が必要です（#1482）。

## [0.57.0] - 2026-12-13

**Breaking Changes**

- **The admin user API answers differently.** `GET /api/v1/admin/users` leaves deleted users out unless asked for with `includeDeleted=true`, and `GET /api/v1/admin/users/stats` now returns `{ all, sysadmin, user, deleted }` (counts under the same filters as the list) instead of `{ total, active, sysadmin, deleted }`. Scripts that read either with a sysadmin's API token need updating (#1446).

**Highlights**

- **Sign in with your organization's identity provider (SSO).** A sysadmin sets up one OIDC IdP per site, such as Entra ID or Keycloak, under **User Management → Sign-in methods**, with no deployment: the sign-in screen then shows a "Sign in with …" button. On a closed network, the endpoints can be entered by hand instead of discovered. Saving or deleting the settings asks for the sysadmin's password again and is audit-logged; the client secret is never shown again once saved (#1431).
- **Existing users keep their accounts.** At a first SSO sign-in, someone is linked to the user with the same address when the IdP verified it and its domain is among those the site lists; their password, sessions and API tokens stay. Everyone else can be linked by a sysadmin's reservation from the user list (14 days), and a wrong link can be undone. Why a sign-in was not linked shows on that user's link dialog. People not known to KUKAN are created at their first sign-in, never as sysadmins (#1433, #1442).
- **Passwords for sysadmins only.** Once everyone signs in through the IdP, password sign-in can be limited to sysadmins, who keep it as the way in should the IdP fail (#1431).
- **A new user list.** Tabs by role with counts in place of the cards at the top, filters by password sign-in, SSO link, organization (with a search box) and deleted users, sorting by name or creation date, and each user's organizations and categories, opened from their counts. The sign-in settings moved to a page of their own under User Management (#1446).
- **A guide to setting up SSO**, with Entra ID and Keycloak, moving existing users over, and what to do for people who leave, is in the System Admin Guide (#1447).

**Bug Fixes**

- **Sign-in allows 10 tries in 10 seconds per IP address**, up from 3, for passwords and SSO alike, so staff behind one shared address are no longer turned away (#1444).

**Documentation**

- ADR-076 records the design of SSO sign-in (#1430). ADR-061 sets out searching PostgreSQL by term-ID arrays and indexing text by section, to be measured on Aurora first (#818).

**Maintenance**

- Overrode `css-what` to 8.1.0 for three advisories; it is used only when building the website (#1426).
- The end-to-end tests run on an environment of their own and sign in through a local Keycloak (`docker compose --profile sso`) (#1445).

**Upgrade Notes** (for system administrators)

- **Migrations `0064`–`0066` run on their own; no reindex and no reprocessing are needed.** They add the SSO tables, mark every existing user's address as verified (most were created by a sysadmin, and the records from before v0.43.0 cannot tell them apart), and make `user.role` and `user.state` required. They only add, so a v0.56.0 image still runs against the upgraded database.
- SSO is off until a sysadmin sets it up. Before turning on "Allow password sign-in for sysadmins only", keep at least one sysadmin who signs in with a password.
- The self-registration switch moved from Site Management to **User Management → Sign-in methods**.
- The client secret is stored in the database in plain text, so database backups and dumps carry it too; see the SSO guide.
- While a rolling deploy replaces the tasks, a user list served by the old version may show some of its count cards empty and no deleted users; this ends once the deploy does.

---

**破壊的変更**

- **管理者向けのユーザーの API の答え方が変わりました。** `GET /api/v1/admin/users` は、`includeDeleted=true` を付けない限り削除済みのユーザーを返しません。`GET /api/v1/admin/users/stats` は `{ total, active, sysadmin, deleted }` の代わりに `{ all, sysadmin, user, deleted }`（一覧と同じ絞り込みでの件数）を返します。sysadmin の API トークンでこれらを読んでいるスクリプトは直してください（#1446）。

**ハイライト**

- **組織の ID 基盤（IdP）でログインできるようになりました（SSO）。** sysadmin が **ユーザー管理 → ログイン方法** で、Entra ID や Keycloak などの OIDC の IdP をサイトに 1 つ設定します。デプロイは要らず、ログイン画面に「〈表示名〉でログイン」のボタンが出ます。閉域網では、discovery の代わりにエンドポイントを手で入れられます。設定の保存と削除には sysadmin のパスワードの再入力が要り、監査ログに残ります。クライアントシークレットは保存後に表示されません（#1431）。
- **今の利用者は、そのままのアカウントで SSO に移れます。** 初回の SSO ログインで、IdP がアドレスを確かめていて、そのドメインがサイトの挙げたものなら、同じアドレスの利用者に紐づきます。パスワード・セッション・API トークンはそのまま残ります。それ以外の人は、sysadmin がユーザー一覧から予約して紐づけられ（14 日）、誤った紐づけは外せます。紐づかなかった理由は、その利用者の紐づけのダイアログに出ます。KUKAN にいない人は初回のログインで作られ、sysadmin にはなりません（#1433、#1442）。
- **パスワードでのログインを sysadmin だけにできます。** 全員が IdP でログインするようになったら、パスワードを sysadmin だけに限れます。IdP が止まったときは、sysadmin がパスワードで入れます（#1431）。
- **ユーザー一覧を作り直しました。** 上部の件数カードを役割のタブ（件数付き）に替え、パスワードログイン・SSO の紐づけ・組織（文字で絞り込める）・削除済みで絞り込み、名前か作成日時で並べ替えられます。各ユーザーの組織とカテゴリーは件数から開けます。ログイン方法の設定は、ユーザー管理の下の専用のページに移しました（#1446）。
- **SSO の手順書**を、システム管理者ガイドに足しました。Entra ID・Keycloak の設定、今の利用者を移す手順、退職者の扱いを書いています（#1447）。

**バグ修正**

- **ログインの回数制限を、IP アドレスごとに 10 秒に 3 回から 10 回に上げました。** パスワードでも SSO でも同じです。出口の IP アドレスを共有する職場でも、正当な利用者が止められなくなります（#1444）。

**ドキュメント**

- SSO のログインの設計を ADR-076 にまとめました（#1430）。ADR-061 に、PostgreSQL での検索を語の ID の配列で行い、本文を節ごとに索引にする設計と、まず Aurora で測る段取りを書きました（#818）。

**保守**

- `css-what` を overrides で 8.1.0 に上げ、3 件の脆弱性の勧告を解消しました。公式サイトのビルドでだけ使われます（#1426）。
- E2E テストを専用の環境で走らせ、ローカルの Keycloak（`docker compose --profile sso`）で SSO のログインも確かめるようにしました（#1445）。

**更新時の注意**（システム管理者向け）

- **マイグレーション `0064`〜`0066` は自動で当たります。索引の作り直しも再処理も不要です。** SSO の表を足し、今いる利用者全員のメールアドレスを確認済みにし（ほとんどが sysadmin の作成で、v0.43.0 より前の記録では見分けられないため）、`user.role` と `user.state` を必須にします。足すだけなので、v0.56.0 のイメージも更新後の DB でそのまま動きます。
- SSO は、sysadmin が設定するまで無効です。「パスワードでのログインを sysadmin だけにする」をオンにする前に、パスワードで入れる sysadmin を最低 1 人残してください。
- ユーザー自己登録の切り替えは、サイト管理から **ユーザー管理 → ログイン方法** に移りました。
- クライアントシークレットは DB に平文で入るため、DB のバックアップやダンプにも載ります。SSO の手順書を見てください。
- ローリングデプロイでタスクが入れ替わる間は、旧版が出すユーザー一覧で件数カードの一部が空になり、削除済みが出ないことがあります。デプロイが終われば直ります。

## [0.56.0] - 2026-12-11

**Breaking Changes**

- **The WAF rate rules now block by default.** An IP over the limit (2,000 requests in 5 minutes, or 100 to sign-in and other `/api/auth` paths) is answered with 429 instead of only being counted. Environments that do not set `waf.rateLimit.mode` change on the next standalone deploy of the GlobalStack (the pipeline does not redeploy it, so nothing changes on its own). To keep counting only, set `waf: { rateLimit: { mode: 'count' } }` in the environment entry. Before opening a site where many people share one IP (an office NAT, say), add that address to `exemptIpRanges` or start in `count`. Sites with the WAF off are not affected. On our demo, no real visitor reached either limit in a month of counting (#1423).

**Highlights**

- **Claude Sonnet 5.5 and Opus 5.5 can write AI suggestions.** They refused the way KUKAN asked for structured answers, so metadata suggestions and the connection test failed with them. KUKAN now asks Bedrock for JSON through structured outputs, and holds the models' thinking to a low effort so that suggestions stay about as fast as before (on Haiku 5.5, 6.5 seconds on average against 4.8). In our tests the tags and categories suggested also matched the expected ones more often. The recommended models are Claude Haiku 5.5, Sonnet 5.5 and Opus 5.5 (#1424).

**Maintenance**

- Upgraded Hono, the web framework of the API, to version 5 (#1421), and other dependencies (#1418).
- CI now pins every GitHub Action a workflow runs, including the ones an action calls, in `.github/workflows/actions.lock`; a change to a workflow needs the lock file regenerated (#1417).

**Upgrade Notes** (for system administrators)

- **No migration, no reindex and no reprocessing are needed.**
- **Remove Amazon Nova 2 Lite (`jp.amazon.nova-2-lite-v1:0`) from `bedrock.completionModels`.** It cannot write structured outputs, so suggestions with it now fail. It also costs more than Claude Haiku 5.5 (per million tokens, $0.36 in and $3.01 out against $0.11 and $0.55 through `jp.*`). A site whose administrator chose Nova in the AI settings moves to the first model in the list once Nova is removed.
- **Replacing Claude Sonnet 4.6 with Sonnet 5.5 is recommended**, in `completionModels` and in `summaryModel` alike. Sonnet 5.5 costs a third less ($2.20 in and $11.00 out against $3.30 and $16.50 through `jp.*`). Sonnet 4.6 keeps working. A model an account has not used before may need its Marketplace subscription first (one call). `summaryModel` must be one of `completionModels`, so change it too if it names a model you remove.
- The WAF change above applies only when you deploy the GlobalStack; see Breaking Changes.

---

**破壊的変更**

- **WAF のレートルールが、既定で止めるようになりました。** 上限（5 分に 2,000 件、サインインなど `/api/auth` へは 100 件）を超えた IP に、数えるだけでなく 429 を返します。`waf.rateLimit.mode` を書いていない環境は、次に GlobalStack を standalone でデプロイしたときに切り替わります（パイプラインは GlobalStack をデプロイし直さないので、知らないうちに変わることはありません）。今までどおり数えるだけにするなら、環境エントリに `waf: { rateLimit: { mode: 'count' } }` を書きます。庁舎の NAT のように多くの人が 1 つの IP から使うサイトを公開する前には、その出口を `exemptIpRanges` に入れるか、`count` で始めてください。WAF を有効にしていないサイトには影響しません。私たちの demo では、1 か月数えた間に上限に届いた実際の利用者はいませんでした（#1423）。

**ハイライト**

- **Claude Sonnet 5.5 と Opus 5.5 で AI の提案を書けるようになりました。** これまで KUKAN が形の決まった答えを求めるやり方を、この 2 つのモデルが断るため、メタデータの提案と接続テストが失敗していました。Bedrock の structured outputs で JSON を求めるようにし、モデルの思考を低い effort に抑えて、提案の速さを今までと同じくらいに保ちました（Haiku 5.5 で平均 6.5 秒、これまでは 4.8 秒）。私たちの評価では、提案するタグとカテゴリーが正解と合う割合も上がりました。おすすめのモデルは Claude Haiku 5.5・Sonnet 5.5・Opus 5.5 です（#1424）。

**保守**

- API のウェブフレームワーク Hono を 5 に上げ（#1421）、ほかの依存も更新しました（#1418）。
- CI で、ワークフローが動かす GitHub Actions を、action が中で呼ぶものまで `.github/workflows/actions.lock` で固定するようにしました。ワークフローを変えたときは、このファイルを作り直す必要があります（#1417）。

**更新時の注意**（システム管理者向け）

- **マイグレーションも、索引の作り直しも、再処理も不要です。**
- **`bedrock.completionModels` から Amazon Nova 2 Lite（`jp.amazon.nova-2-lite-v1:0`）を外してください。** structured outputs を使えないため、このモデルでの提案は失敗するようになりました。費用も Claude Haiku 5.5 より高くなります（100 万トークンあたり、`jp.*` で入力 $0.36・出力 $3.01。Haiku 5.5 は $0.11・$0.55）。管理画面の AI の設定で Nova を選んでいたサイトは、Nova を外すと一覧の先頭のモデルに切り替わります。
- **Claude Sonnet 4.6 は Sonnet 5.5 への置き換えをおすすめします。** `completionModels` でも `summaryModel` でもです。Sonnet 5.5 は 3 分の 1 安くなります（`jp.*` で入力 $2.20・出力 $11.00。Sonnet 4.6 は $3.30・$16.50）。Sonnet 4.6 も引き続き使えます。アカウントで初めて使うモデルは、先に Marketplace での購読（1 回の呼び出し）が要ることがあります。`summaryModel` は `completionModels` のどれかである必要があるので、外したモデルを指定していれば、こちらも変えてください。
- 上の WAF の変更は、GlobalStack をデプロイしたときだけ反映されます。破壊的変更を見てください。

## [0.55.0] - 2026-12-09

**Highlights**

- **Going back to an Office preview is instant.** On a dataset page, the Office preview you just left keeps running in the background, so switching to another resource or to the extracted-text tab and back shows the document where you left it instead of reading it again (a large workbook can take a minute to read). Only the preview left last is kept, so at most two copies of the viewer run at a time, which adds up to about 0.6 GB of browser memory while one is kept (#1414).

**Bug Fixes**

- **The Office preview keeps saying it is loading until the document is drawn.** For a large workbook, the loading message used to disappear after the empty window was drawn and the preview stayed blank, looking broken, while the viewer read the file. The message now stays until the document is drawn, and after 5 seconds it adds that a large file can take a while (#1413).

**Upgrade Notes** (for system administrators)

- **No migration, no reindex and no reprocessing are needed.**
- During the deploy, an Office preview opened from a page of the old version may say the original could not be shown, for a document that takes more than 30 seconds to read; reloading the page after the deploy fixes it.

---

**ハイライト**

- **Office のプレビューに戻ると、すぐ表示されるようになりました。** データセットのページで、直前に見ていた Office のプレビューを裏で動かしたままにします。ほかのリソースや抽出テキストのタブに移って戻ってきても、文書を読み直さず、離れたときのまま表示します（大きなブックでは、読み直しに 1 分ほどかかっていました）。残すのは直前に離れた 1 つだけなので、同時に動く表示は 2 つまでです。残している間、ブラウザのメモリを 0.6 GB ほど多く使います（#1414）。

**不具合の修正**

- **Office のプレビューで、文書が表示されるまで「読み込み中」を出し続けるようにしました。** 大きなブックでは、空の画面が出た時点で「読み込み中」が消え、ファイルを読んでいる間プレビューが真っ白のままになり、壊れているように見えていました。今は文書が表示されるまで「読み込み中」を出し、5 秒たつと、大きなファイルは時間がかかることも添えます（#1413）。

**更新時の注意**（システム管理者向け）

- **マイグレーションも、索引の作り直しも、再処理も不要です。**
- デプロイ中に古い版のページで Office のプレビューを開くと、読むのに 30 秒以上かかる文書で「原本はブラウザで表示できませんでした」と出ることがあります。デプロイ後にページを読み直せば直ります。

## [0.54.0] - 2026-12-08

**Breaking Changes**

- **The REST `meaning` filter takes only `admin-area` or `location` (experimental).** A value with its way of writing, such as `admin-area:code`, is now refused with 400; filter by the concept, which covers columns of codes and of names alike. `facets.meanings` in `GET /api/v1/packages` names concepts too (`admin-area` instead of `admin-area:code`). Links saved from the dataset search screen keep working: the page takes an older `meaning=admin-area:code` to `meaning=admin-area` (#1408).

**Highlights**

- **AI agents can search by place over MCP (experimental).** `search_datasets` takes `area` (prefectures), `area_place` (municipalities) and `meaning` (`admin-area` or `location`), so an agent can narrow to tables whose columns cover a place or hold latitude and longitude. Where a place name is unknown, shared by several places (`中央区`) or passed at the wrong level, the reply opens with a note and the codes to pass instead. `get_resource_schema` now tells an agent about a table's latitude and longitude pair, the columns KUKAN added, and what it can do with a geometry column (#1408).
- **Places can be given by name.** The area filters in REST and MCP take names as well as codes: `東京都`, and a municipality with its prefecture, `東京都中央区` or `北海道函館市`. A place whose code changed is searched under every code it has had, so `静岡県浜松市` (or `221309`) also finds tables written before 2007 with `222020`, and the screen counts them as one place (#1408).
- **The column meaning filter is simpler.** Codes and names of administrative areas are one thing written two ways, so the filter in dataset search now offers just "Administrative area" and "Location", and each dataset is counted once. It is renamed "Filter by what tables contain" (#1408).

**Security**

- Raised serde_json in the Ichitaro viewer to 1.0.157, which fixes published advisories (RUSTSEC-2026-0649, 0650 and 0659). KUKAN does not use it in the way the advisories describe: the viewer only writes JSON, never reads it (#1409).

**Maintenance**

- Documentation: the REST API and MCP references, and the user, data administrator and system administrator guides, describe place names, the concept filter and the new label.

**Upgrade Notes** (for system administrators)

- **No migration, no reindex and no reprocessing are needed.** Searching by concept and counting per concept work on the existing index.
- If you call the REST API with `meaning=admin-area:code` or `meaning=admin-area:name`, change it to `meaning=admin-area`, and read `facets.meanings` by concept.
- During the deploy, a search page opened from the old version with a column meaning chosen may fail to load its results; reloading the page after the deploy fixes it.

---

**破壊的変更**

- **REST の `meaning` の絞り込みは `admin-area` か `location` だけを受けるようになりました（試験的）。** `admin-area:code` のように書き方まで付けた値は 400 で断ります。概念で絞り込めば、コードの列も名前の列も当たります。`GET /api/v1/packages` の `facets.meanings` の名前も概念になります（`admin-area:code` ではなく `admin-area`）。データセットの検索画面で保存したリンクは引き続き使えます。古い `meaning=admin-area:code` は、ページが `meaning=admin-area` に置き換えます（#1408）。

**ハイライト**

- **AI エージェントが MCP で場所から探せるようになりました（試験的）。** `search_datasets` が `area`（都道府県）・`area_place`（市区町村）・`meaning`（`admin-area` か `location`）を受け、列がその場所を覆う表や、緯度・経度を持つ表に絞り込めます。地名が見つからないとき、同じ名前の区域が複数あるとき（`中央区`）、都道府県と市区町村を取り違えたときは、結果の先頭でそう知らせ、渡し直すコードを示します。`get_resource_schema` は、表の緯度・経度の組、KUKAN が足した列、図形の列でできることも伝えるようになりました（#1408）。
- **地域を名前で指定できるようになりました。** REST と MCP の地域の絞り込みが、コードに加えて名前も受けます。`東京都` のほか、市区町村は都道府県を付けて `東京都中央区`・`北海道函館市` のように指定します。コードが変わった区域は、使ってきたすべてのコードで探します。`静岡県浜松市`（または `221309`）で、2007 年より前の `222020` で書かれた表も見つかり、画面でも 1 つの区域として数えます（#1408）。
- **「列の意味」の絞り込みを簡単にしました。** 行政区域のコードと名前は同じものの別の書き方なので、データセットの検索の選択肢を「行政区域」と「位置」の 2 つにし、データセットを 1 件と数えるようにしました。見出しも「表に含まれる項目で絞り込み」に変えました（#1408）。

**セキュリティ**

- 一太郎のビューアの serde_json を 1.0.157 に上げ、公開された勧告（RUSTSEC-2026-0649・0650・0659）に対応しました。ビューアは JSON を書き出すだけで読み込まないため、KUKAN は勧告に当たる使い方をしていません（#1409）。

**保守**

- 文書：REST API・MCP のリファレンスと、利用者ガイド・データ管理者ガイド・システム管理者ガイドに、地名での指定・概念での絞り込み・新しい見出しを書きました。

**更新時の注意**（システム管理者向け）

- **マイグレーションも、索引の作り直しも、再処理も不要です。** 概念での絞り込みと数え方は、今の索引のままで働きます。
- REST API を `meaning=admin-area:code` や `meaning=admin-area:name` で呼んでいる場合は、`meaning=admin-area` に変え、`facets.meanings` を概念で読むようにしてください。
- デプロイの途中、古い版で開いた検索画面で「列の意味」を選んでいると、結果を読み込めないことがあります。デプロイ後にページを読み込み直せば直ります。

## [0.53.0] - 2026-12-08

**Highlights**

- **Tables with latitude and longitude columns now show on a map (experimental).** When a CSV, Excel or JSON table has a pair of columns whose names say latitude and longitude (`緯度`/`経度`, `lat`/`lon`, `latitude`/`longitude` and others) and whose values fall in range, KUKAN reads the pair as a location and adds a point column, `geometry`, to the table preview. The table gets a "Map" tab beside "Table", the two columns show as a location in the column list, and dataset search can filter by "Location coordinates" under column meaning. The original columns stay as they are, and the row-level diff is not affected. This works on every site, with or without a vocabulary pack (#1400).
- **System administrators can change another user's email address and reset their password.** The user dialog in the admin dashboard now edits the email address, and a key icon in the user list resets a password. A reset signs the user out everywhere and revokes their API tokens; both changes are recorded in the audit log, and neither can be done with an API token (#1398).

**Improvements**

- A column's vocabulary now shows its concept as a badge, apart from how it is written (for example "[Location] World geodetic system › decimal degrees › longitude").
- Columns KUKAN made while reading a file, not found in the file itself (the new point column, and a GeoJSON's `geometry_lon` and `geometry_lat`), carry an "Added" badge in the table preview, the field list and the "Table settings" tab.
- In the Japanese interface, the GeoJSON map tab is renamed 「地図表示」 to match 「テーブル表示」.
- The "column meaning" filter in dataset search now shows on sites with no vocabulary pack (#1400).

**Bug Fixes**

- A user created with `pnpm db:create-user` with capital letters in their email address could not sign in. The script now stores the address in lower case (#1398).

**Security**

- Raised the indirect dependencies cross-spawn to 7.1.2 and ws to 8.23.1, which fix published advisories. KUKAN does not use either in the way the advisories describe (#1394).

**Maintenance**

- Dependencies updated, among them Next.js 16.5.0 and Better Auth 1.7.29. DuckDB-WASM moves to a newer build of the same DuckDB 2.0.1. Docker Compose uses a newer Ollama image.
- Documentation: the website's user, data administrator and system administrator guides and the REST API reference describe locations, the map tab, the "Added" badge and the new user management. ADR-073 adds location as its second concept (#1399), and the jobs reference is reorganized around an overview (#1396).

**Upgrade Notes** (for system administrators)

- **No migration and no manual reprocessing are needed.**
- **The worker reads some tables again after the upgrade.** On its first start, it re-reads the tables whose column names make a latitude and longitude pair, to add their point column; no new version is made. In our measurements this was about 28% of municipal tables and 2% of national ones, so expect more worker load than usual for a while.
- If a user created with `pnpm db:create-user` cannot sign in because their email address has capital letters, enter the address again in the admin dashboard's user dialog.

---

**ハイライト**

- **緯度・経度の列を持つ表を地図で見られるようになりました（試験的）。** CSV・Excel・JSON の表に、列名が緯度・経度を示す 2 列（`緯度`/`経度`、`lat`/`lon`、`latitude`/`longitude` など）があり、値が範囲に収まるとき、KUKAN はその組を位置として読み、表のプレビューに点の列 `geometry` を足します。表には「テーブル表示」の隣に「地図表示」のタブができ、項目一覧ではその 2 列が位置として表示され、データセットの検索では「列の意味」の「位置 座標」で絞り込めます。元の列はそのまま残り、行の差分にも影響しません。語彙の束の有無によらず、すべてのサイトで働きます（#1400）。
- **システム管理者が、ほかのユーザーのメールアドレスを変え、パスワードを再設定できるようになりました。** 管理画面のユーザー編集のダイアログでメールアドレスを変えられ、一覧の鍵のアイコンからパスワードを再設定できます。再設定するとそのユーザーはすべての場所からサインアウトされ、API トークンも無効になります。どちらも監査ログに残り、API トークンではできません（#1398）。

**改善**

- 列の語彙の表示で、概念をバッジにし、書き方と分けました（例「[位置] 世界測地系 › 10 進の度 › 経度」）。
- ファイルに無く、KUKAN が読み込みのときに作った列（新しい点の列、GeoJSON の `geometry_lon`・`geometry_lat`）に、表のプレビュー・項目一覧・「表の設定」タブで「追加」のバッジを付けました。
- GeoJSON の地図のタブの名前を「地図」から「地図表示」に変え、「テーブル表示」とそろえました。
- データセットの検索の「列の意味」の絞り込みが、語彙の束が無いサイトでも出るようにしました（#1400）。

**不具合の修正**

- `pnpm db:create-user` で、大文字を含むメールアドレスで作ったユーザーがサインインできませんでした。アドレスを小文字にそろえて保存するようにしました（#1398）。

**セキュリティ**

- 間接依存の cross-spawn を 7.1.2 に、ws を 8.23.1 に上げ、公開された勧告に対応しました。KUKAN はどちらも勧告に当たる使い方をしていません（#1394）。

**保守**

- 依存を更新しました（Next.js 16.5.0、Better Auth 1.7.29 など）。DuckDB-WASM は同じ DuckDB 2.0.1 の新しいビルドにしました。Docker Compose の Ollama のイメージも新しくしました。
- 文書：公式サイトの利用者ガイド・データ管理者ガイド・システム管理者ガイドと REST API に、位置・地図表示のタブ・「追加」のバッジ・新しいユーザー管理を書き足しました。ADR-073 に 2 つ目の概念として位置を足し（#1399）、ジョブの説明を全体像から読める構成に組み替えました（#1396）。

**更新時の注意**（システム管理者向け）

- **マイグレーションも、手での再処理も不要です。**
- **更新後、worker が一部の表を読み直します。** 最初の起動で、列名が緯度・経度の組になる表を読み直して点の列を足します。版は増えません。手元の計測では自治体の表の約 28%、国の表の約 2% が対象だったので、しばらくは worker の負荷がいつもより高くなります。
- `pnpm db:create-user` で作ったユーザーが、メールアドレスの大文字のためにサインインできないときは、管理画面のユーザー編集のダイアログでアドレスを入れ直してください。

## [0.52.0] - 2026-12-07

**Highlights**

- **Excel 5.0/95 workbooks now show as their original.** The "Original" tab draws Office files in the viewer's browser with ibisOffice, which is now version 0.8.11. It reads XLS files saved by Excel 5.0 and Excel 95, which used to leave the tab blank; these now show as they are, Japanese text included (#1391).

**Improvements**

- When ibisOffice cannot open a file (a damaged one, or a format it does not read), the "Original" tab now says so and points to the extracted text, as it does for other failures. ibisOffice 0.8.11 reports this itself; KUKAN used to infer it from a side effect that this version no longer has (#1391).

**Maintenance**

- More tests pin who may manage a dataset's members, read them, and create datasets.
- The system administrator guide gives the web image's new size.

**Upgrade Notes** (for system administrators)

- **No migration and no reprocessing are needed.** Excel 5.0/95 files already registered show as their original once the new version is deployed.
- **ibisOffice is larger.** Its WebAssembly is about 122 MB (from 78 MB), about 33 MB compressed with gzip (from 20 MB), so a viewer's first "Original" tab downloads more, and the web image grows by about 40 MB. Later visits use the browser's cache.
- **Building on a closed network:** put `ibisOffice-0.8.11-Web.zip` in `apps/web/vendor/ibis-office/` in place of the 0.8.7 one before building.

---

**ハイライト**

- **Excel 5.0/95 のブックを原本で見られるようになりました。** 「原本」のタブは、Office のファイルを閲覧者のブラウザの中で ibisOffice が描きます。その ibisOffice を 0.8.11 に上げました。Excel 5.0 や Excel 95 で保存した XLS は、これまでタブが白いままでしたが、日本語も含めてそのまま表示されます（#1391）。

**改善**

- ibisOffice がファイルを開けないとき（壊れたファイルや、読めない形式）、「原本」のタブはほかの失敗と同じく、開けなかったことを示して抽出テキストへ案内します。ibisOffice 0.8.11 が自分で知らせるようになりました。これまでは、この版で無くなった副次的な動きから推し量っていました（#1391）。

**保守**

- データセットのメンバーを管理・閲覧できる人と、データセットを作れる人を確かめるテストを増やしました。
- システム管理者ガイドの web のイメージの大きさを、今の値に直しました。

**更新時の注意**（システム管理者向け）

- **マイグレーションも再処理も不要です。** 登録済みの Excel 5.0/95 のファイルも、新しい版をデプロイすれば原本で表示されます。
- **ibisOffice が大きくなりました。** WebAssembly が約 122 MB（78 MB から）、gzip で約 33 MB（20 MB から）になり、閲覧者が初めて「原本」のタブを開くときの転送が増えます。web のイメージも約 40 MB 大きくなります。2 回目からはブラウザのキャッシュを使います。
- **閉域網でビルドするとき：** `apps/web/vendor/ibis-office/` に置く zip を、0.8.7 のものから `ibisOffice-0.8.11-Web.zip` に置き換えてからビルドしてください。

## [0.51.2] - 2026-12-03

**Bug Fixes**

- **A GeoJSON Point's coordinate columns stay numbers of the shape's own kind.** `geometry_lon` and `geometry_lat` are the coordinates taken out of a Point's shape, but the dataset editor's "Table settings" tab let them be settled as Decimal, and even recommended it. The shape column kept its floating-point numbers, so the one point was held in two types, and the table preview then showed the decimal's last digits wrong. These two columns now have no type to choose, and the tab says why; a Decimal already settled on them is no longer applied. The columns now come in the order `geometry`, `geometry_lon`, `geometry_lat` (#1386).
- "Recommended: Decimal" is no longer offered for a column of fractions whose values take more than 15 digits, such as `33.288333333333334`: those are computed values written out as they are, and their last digits mean nothing (#1386).
- The table preview shows every digit of a Decimal column of 16 digits or more. Its first page rounded the last digits (`32.964722222222230` showed as `32.964722222222235`); sorting or filtering the table already showed them right (#1387).
- The data administrator guide on the website describes both changes.

**Maintenance**

- Code checks moved from ESLint to oxlint, and TypeScript to version 7. Neither changes how KUKAN runs.
- Docker Compose: OpenSearch 3.10.1 (from 3.10.0), and a newer Ollama image.

**Upgrade Notes** (for system administrators)

- **No migration is needed.**
- **The new column order of a GeoJSON with Points takes effect when it is next read**: when it is reprocessed, or a new file arrives. That version's row-level diff against the one before shows a change of columns instead of the changed rows, once. A resource whose coordinates were settled as Decimal reads them as floating-point numbers again from then on.
- Docker Compose: rebuild the OpenSearch image (`docker compose build opensearch`) to move to 3.10.1.

---

**不具合の修正**

- **GeoJSON の Point の座標の列を、図形と同じ種類の数のままにしました。** `geometry_lon`・`geometry_lat` は Point の図形から座標を取り出した列ですが、データセットの編集画面の「表の設定」タブでは「固定小数点」に確定でき、推奨まで出ていました。図形の列は浮動小数点のままなので、同じ点が 2 つの型に分かれ、表のプレビューでは固定小数点の末尾の桁が違って見えていました。この 2 列は型を選べなくし、その理由をタブに出します。すでに固定小数点に確定していても、その設定は使いません。列は `geometry`・`geometry_lon`・`geometry_lat` の順に並べます（#1386）。
- 値が 15 桁を超える小数の列（`33.288333333333334` など）には、「推奨：固定小数点」を出さないようにしました。計算した値をそのまま書き出したもので、末尾の桁に意味がないためです（#1386）。
- 16 桁以上の固定小数点の列を、表のプレビューで全桁正しく出すようにしました。最初のページで末尾の桁が丸まっていました（`32.964722222222230` が `32.964722222222235` と出ていた）。並べ替えや絞り込みをしたときの表示は、もともと正しく出ていました（#1387）。
- 公式サイトのデータ管理者ガイドに、上の 2 つの変更を反映しました。

**保守**

- コードの検査を ESLint から oxlint に移し、TypeScript を 7 に上げました。KUKAN の動作は変わりません。
- Docker Compose：OpenSearch を 3.10.1（3.10.0 から）に、Ollama のイメージを新しいものにしました。

**更新時の注意**（システム管理者向け）

- **マイグレーションは不要です。**
- **Point を含む GeoJSON の新しい列の並びは、次に読み直したときに反映されます**（再処理したとき、または新しいファイルが届いたとき）。その版の行単位の差分は、前の版に対して、変わった行ではなく列の変更として 1 回だけ出ます。座標の列を固定小数点に確定していたリソースも、それ以降は浮動小数点で読みます。
- Docker Compose：OpenSearch 3.10.1 にするには、イメージを作り直してください（`docker compose build opensearch`）。

## [0.51.1] - 2026-12-01

This release changes only the project website (kukan.dev); KUKAN itself is the same as 0.51.0.

**Improvements**

- The website's landing page now opens with a diagram of KUKAN as one data platform under people, AI agents, BI tools, your own systems and CKAN tools, each reached through its own interface (web UI, MCP, OData, REST API and SQL, CKAN-compatible API). The header stays in view and holds the documentation, live demo, GitHub and release notes, and the page's icons, wording and spacing were reworked (#1374).
- The landing page footer keeps the space between "licensed under" and "AGPL-3.0" (#1373).

**Upgrade Notes** (for system administrators)

- **Nothing to do.** Sites running 0.51.0 need no update.

---

このリリースで変わるのは公式サイト（kukan.dev）だけで、KUKAN 本体は 0.51.0 と同じです。

**改善**

- 公式サイト（kukan.dev）のトップページを、KUKAN を人・AI エージェント・BI ツール・業務システム・CKAN のツールの土台として示す図から始まる形にしました。それぞれがつながる窓口（Web 画面、MCP、OData、REST API と SQL、CKAN 互換 API）も図に示しています。ヘッダーは画面の上に残るようにし、ドキュメント・デモサイト・GitHub・リリースノートへのリンクを置きました。アイコン・文言・余白も見直しています（#1374）。
- トップページのフッターで、「licensed under」と「AGPL-3.0」の間の空白が落ちていたのを直しました（#1373）。

**更新時の注意**（システム管理者向け）

- **対応は不要です。** 0.51.0 で動いているサイトは更新しなくて構いません。

## [0.51.0] - 2026-11-30

**Highlights**

- **A GeoJSON's shapes become a column of its table.** When a GeoJSON FeatureCollection is read as a table, each feature's shape is kept in a `geometry` column (ADR-066). The table shows it as its kind with a short summary — a point's coordinates, a line's or polygon's number of points — and clicking the cell opens a small map of that row's shape. The data API and MCP `query` return the column as GeoJSON, and the OData feed as WKT text, so BI tools receive the shapes too (#1358, #1362, #1364).
- **Maps and JSON previews open much faster, up to 32 MB.** A map draws on a single canvas with points as small circles: 20,000 points used to take over a minute and now take about 2 seconds. A JSON or GeoJSON file of under a megabyte could take several seconds to arrive; it now takes a fraction of a second. The map and the JSON preview now accept files up to 32 MB (before, 10 MB), the same size up to which a file is read as a table (#1363, #1366).

**Features**

- A GeoJSON's shape column is stored as a DuckDB `GEOMETRY` column in GeoParquet. A shape that cannot be read, and a `null` one, is empty. A Point's `geometry_lon` and `geometry_lat` columns stay as before. If the properties already have a `geometry`, that property keeps its name and the shape column becomes `geometry_2` (#1358).
- Data API and MCP `query`: shape columns are returned as GeoJSON. The user's SQL is wrapped, so spatial conditions in it (`&&` and others) work as written (#1358).
- OData: a shape column is served as `Edm.String` holding WKT (`POINT (…)`, `LINESTRING (…)` and so on). In Tableau, `PARSE_WKT` turns it back into a shape that can be drawn on a map. Excel and Power BI cut long text at about 32,767 characters, so a line or polygon of more than about 850 points cannot be turned back into a shape there (#1364).
- A shape column cannot be sorted on, filtered on, set as the primary key or given a settled type. The dataset editor's "Table settings" tab says why. The AI summary and metadata suggestions leave shapes out of the sample rows they read (#1358).
- In the row-level diff of versions, a shape is shown by its summary instead of its coordinates. A removed shape is struck through, and a shape that changed while keeping its number of points is shown as "(reshaped)" (#1358, #1362).
- In search results, a matched resource that reads as a table has the table icon beside its format, as in a dataset's list of resources (#1353).

**Improvements**

- The map shows points as dark-blue circles that stay visible where many overlap, in place of marker images (#1366).
- Fitting a map to its shapes zooms in no further than level 16, so a single point no longer zooms to the tiles' limit (#1362).
- The "Original" view of a large JSON or GeoJSON shows its first 1 MB, indented, instead of building the whole text: a 15.6 MB file that took 27 seconds and a gigabyte of memory now opens in about a second (#1366).
- The JSON and GeoJSON previews fetch their file without the browser cache. A browser that keeps its cache in memory (a private window, for example) could not store a large file and failed to fetch it (#1366).
- The table's size ("N columns × M rows") moved to the row of the view toggles, so the preview heading stays on one line (#1352).
- Building the AWS deployment no longer walks every `node_modules` directory when fingerprinting the container images, which made synthesizing the CDK app several minutes slower since 0.49.0 (#1355).
- Coverage is measured weekly in CI instead of on every push (#1356).

**Bug Fixes**

- A GeoJSON whose coordinates are written as text (`"139.75163"`) now gets its shapes. Before, its shape column stayed empty (#1361).
- A JSON or GeoJSON preview no longer arrives in tens of thousands of small pieces: removing the spaces of an indented file sent one piece per run of spaces, and compression made the response larger than the file. A 783 KB GeoJSON took over 8 seconds; it now takes about 0.1 second (#1363).

**Documentation**

- The site's user guide, data administrator guide, REST API and MCP pages describe shape columns, their WKT over OData and the 32 MB map limit (#1368). The site's pages name kukan.dev as their canonical address, and the CKAN-compatible API page gains a section on migrating from CKAN and an example against the public demo (#1371). ADR-066 (GEOMETRY columns for GeoJSON shapes) is accepted, with what was checked in Excel, Power BI and Tableau. `docs/pipeline.md` records the GeoJSON table and the size limits of the map and the original view (#886, #1357, #1360, #1364, #1366, #1367).

**Upgrade Notes** (for system administrators)

- **No migration is needed.**
- **Existing GeoJSON resources get the shape column only when reprocessed.** Until then their tables, data API results and OData feeds are as before. Reprocessing a GeoJSON adds the `geometry` column, which also appears in `SELECT *` queries and in the OData feed. The new version takes the place of the previous one for row-level diffs as a change of columns.

---

**ハイライト**

- **GeoJSON の図形を表の列として持つようにしました。** GeoJSON の FeatureCollection を表として読むとき、各 Feature の図形を `geometry` 列に持ちます（ADR-066）。表では図形の種類と短い要約（点は座標、線・面は点の数）で表示し、セルを押すとその行の図形を小さな地図で見られます。データ API と MCP の `query` は GeoJSON で、OData のフィードは WKT の文字列で返すので、BI ツールにも図形が届きます（#1358、#1362、#1364）。
- **地図と JSON のプレビューが大幅に速くなり、32 MB まで開けるようになりました。** 地図は 1 枚の Canvas に描き、点は小さな丸で描きます。2 万点で 1 分以上かかっていたものが約 2 秒になりました。1 MB 足らずの JSON・GeoJSON が届くのに数秒かかることがありましたが、1 秒もかからなくなりました。地図と JSON のプレビューは 32 MB まで（これまでは 10 MB）のファイルを開きます。ファイルを表として読む上限と同じです（#1363、#1366）。

**新機能**

- GeoJSON の図形の列は、DuckDB の `GEOMETRY` 列として GeoParquet に保存します。読めない図形と `null` は空になります。Point の `geometry_lon`・`geometry_lat` の列は今まで通りです。properties に `geometry` が既にあれば、そちらが名前を保ち、図形の列は `geometry_2` になります（#1358）。
- データ API と MCP の `query`：図形の列を GeoJSON で返します。利用者の SQL を包んで変換するので、SQL の中の図形の条件（`&&` など）は書いたまま使えます（#1358）。
- OData：図形の列を、WKT（`POINT (…)`・`LINESTRING (…)` など）を入れた `Edm.String` で配信します。Tableau では `PARSE_WKT` で図形に戻し、地図に描けます。Excel と Power BI は長い文字列を約 32,767 字で切るため、点が 850 ほどを超える線・面はそこでは図形に戻せません（#1364）。
- 図形の列は、並べ替え・絞り込み・主キー・型の確定の対象にしません。データセットの編集画面の「表の設定」タブに理由を出します。AI の抄録とメタデータの提案は、読む見本の行から図形を外します（#1358）。
- 版の行単位の差分では、図形を座標でなく要約で出します。消えた図形には取り消し線を引き、点の数が同じまま形だけ変わった図形は「（形が変わった）」と出します（#1358、#1362）。
- 検索結果の「一致したリソース」で、表として読めるリソースの形式の横に、データセットのリソース一覧と同じ表のアイコンを出しました（#1353）。

**改善**

- 地図の点を、マーカーの画像に代えて濃い青の丸で描きます。密集していても見分けられます（#1366）。
- 地図を図形に合わせて拡大するとき、ズーム 16 より先には拡大しません。点 1 つだけのときにタイルの限界まで拡大していました（#1362）。
- 大きな JSON・GeoJSON の「原本」表示は、全文を整形せず、先頭 1 MB だけを整形して出します。15.6 MB のファイルで 27 秒・1 GB のメモリを使っていたものが、約 1 秒で開きます（#1366）。
- JSON・GeoJSON のプレビューは、ブラウザのキャッシュを使わずにファイルを取ります。キャッシュをメモリに置くブラウザ（シークレットウィンドウなど）では、大きなファイルをキャッシュに書けず、取得ごと失敗していました（#1366）。
- 表の大きさ（「N 列 × M 行」）を表示の切り替えの行に移し、プレビューの見出しが 1 行に収まるようにしました（#1352）。
- AWS へのデプロイの組み立てで、コンテナイメージの指紋を取るときにすべての `node_modules` をたどらないようにしました。0.49.0 から、CDK アプリの合成が数分遅くなっていました（#1355）。
- CI のカバレッジの計測を、push ごとから週 1 回にしました（#1356）。

**不具合の修正**

- 座標を文字列（`"139.75163"`）で書いた GeoJSON でも図形を読めるようにしました。これまでは図形の列が空のままでした（#1361）。
- JSON・GeoJSON のプレビューが数万の細かな断片に分かれて届かないようにしました。整形されたファイルの空白を除くとき、空白のまとまりごとに送っていたため、圧縮しても元のファイルより大きくなっていました。783 KB の GeoJSON で 8 秒以上かかっていたものが、約 0.1 秒になりました（#1363）。

**ドキュメント**

- 公式サイトの利用者ガイド・データ管理者ガイド・REST API・MCP のページに、図形の列、OData での WKT、地図の上限 32 MB を書きました（#1368）。公式サイトの各ページが正規の URL として kukan.dev を示すようにし、CKAN 互換 API のページに CKAN からの移行の節と公開デモでの例を足しました（#1371）。ADR-066（GeoJSON の図形を `GEOMETRY` 列に持つ）を承認済みにし、Excel・Power BI・Tableau で確かめた結果を書きました。`docs/pipeline.md` に、GeoJSON の表と、地図・原本の表示の上限を書きました（#886、#1357、#1360、#1364、#1366、#1367）。

**更新時の注意**（システム管理者向け）

- **マイグレーションは不要です。**
- **既存の GeoJSON のリソースは、再処理したときに図形の列が付きます。** それまでは、表・データ API の結果・OData のフィードは今まで通りです。再処理すると `geometry` 列が加わり、`SELECT *` の結果と OData のフィードにも出ます。行単位の差分では、新しい版は列の組が変わった版として扱われます。

## [0.50.0] - 2026-11-28

**Highlights**

- **Version diffs on the public resource page.** The "Version history" of a resource page now has the same **Diff** as the dashboard: anyone who can see the dataset can open, for a version of a table, how many rows were added and removed since the preceding version (and changed, when a primary key is set), with representative rows (#1346).
- **A brand can replace the favicon entirely.** The icon a brand names in `faviconPath` is now the only one on the page, `/favicon.ico` itself answers with the brand's icon, and the iOS home-screen icon can be set (#1348).

**Features**

- The version diff API (`GET /resources/{id}/versions/{v}/diff`) answers anyone who can see the resource, as the version list and downloads do, instead of only the dataset's editors. Its load is bounded by the same limits as data queries (a cap per caller, anonymous callers after signed-in ones). Why a version was not loaded for diffs (a primary key that did not identify its rows, or repeated load failures) is told only to editors; anyone else is told the version cannot be compared row by row (#1346).
- On the public resource page, each version except the oldest and deleted ones has a **Diff** button. A wide table of sample rows scrolls sideways within the diff instead of widening the list, in the dashboard too (#1346).
- KUKAN's own icon no longer appears beside a brand's: before, the page carried two icon links and a browser could pick KUKAN's. A brand that puts `favicon.ico` in its `public/` also has it served at `/favicon.ico`, which browsers, bookmark sync, link previews and crawlers fetch without reading the page. A brand without one keeps KUKAN's (#1348).
- The new optional `appleTouchIconPath` in the brand configuration names the iOS home-screen icon (a 180×180 PNG) (#1348).

**Improvements**

- The infrastructure tests allow 60 seconds per case, as synthesizing several stages could take over 30 seconds on a busy CI runner (#1349).

**Documentation**

- The REST API reference, the data administrator guide and the user guide describe the public diff (#1350). The brand customization guide and ADR-023 describe the favicon and `appleTouchIconPath` (#1348). The versioning specifications record the public diff (#1346).

**Upgrade Notes** (for system administrators)

- **No migration is needed.**
- **Brands with their own favicon:** after the deploy, `/favicon.ico` answers with the brand's `favicon.ico` if the brand has one. Copies of the old icon held by a CDN or browsers are served until they expire.

---

**ハイライト**

- **公開のリソースページで版の差分を見られるようにしました。** リソースページの「バージョン履歴」に、管理画面と同じ「差分」を出しました。データセットを見られる人なら誰でも、表形式の版について、直前の版から追加・削除（主キーが指定されていれば変更も）された行の数と、その代表的な行を見られます（#1346）。
- **ブランドでファビコンを丸ごと差し替えられるようにしました。** ブランドが `faviconPath` で指定したアイコンだけがページに出るようになり、`/favicon.ico` もブランドのアイコンを返します。iOS のホーム画面用のアイコンも指定できます（#1348）。

**新機能**

- 版の差分の API（`GET /resources/{id}/versions/{v}/diff`）が、データセットの editor だけでなく、版の一覧やダウンロードと同じく、リソースを見られる人なら誰にでも答えるようにしました。負荷はデータの問い合わせと同じ上限（呼び出し元ごとの上限、匿名はログイン中の呼び出しの後）で抑えます。版が差分に取り込まれなかった理由（主キーが行を同定できなかった、取り込みが繰り返し失敗した）は editor 以上にだけ伝え、それ以外の人には行単位で比較できる形になっていないとだけ伝えます（#1346）。
- 公開のリソースページの版の一覧で、最も古い版と削除済みの版を除く各版に「差分」ボタンを出しました。代表的な行の表が広いとき、一覧全体が広がらず、差分の中だけで横にスクロールします（管理画面も同じ）（#1346）。
- ブランドのアイコンの横に KUKAN のアイコンが並ばないようにしました。これまではページにアイコンのリンクが 2 つ出て、ブラウザによっては KUKAN の方を使っていました。ブランドの `public/` に `favicon.ico` を置くと、`/favicon.ico` でもそれを返します。ブラウザ・ブックマークの同期・リンクのプレビュー・クローラーは、ページを読まずに `/favicon.ico` を取りに来ます。置いていないブランドは KUKAN のアイコンのままです（#1348）。
- ブランドの設定に、iOS のホーム画面用のアイコン（180×180 の PNG）を指定する任意の `appleTouchIconPath` を足しました（#1348）。

**改善**

- インフラのテストの 1 件ごとの制限時間を 60 秒にしました。混んだ CI では、複数のステージの合成に 30 秒を超えることがありました（#1349）。

**ドキュメント**

- REST API・データ管理者ガイド・利用者ガイドに、公開の差分を書きました（#1350）。ブランドのカスタマイズのページと ADR-023 に、ファビコンと `appleTouchIconPath` を書きました（#1348）。バージョン管理の仕様書に、公開の差分を記録しました（#1346）。

**更新時の注意**（システム管理者向け）

- **マイグレーションは不要です。**
- **独自のファビコンを持つブランド:** デプロイ後、ブランドに `favicon.ico` があれば `/favicon.ico` はそれを返します。CDN やブラウザが持っている古いアイコンは、期限が切れるまで使われます。

## [0.49.0] - 2026-11-28

**Breaking Changes**

- **The pages' Content-Security-Policy is enforced by default.** A page now blocks what its policy does not allow — scripts, styles, fonts, frames and connections to hosts not listed — instead of only reporting it in the browser's console. On the demo sites every public page, every preview format and the signed-in screens showed no violation under the policy. A site whose brand loads anything from another host must add that host to the brand's `csp`. To go back to the previous behavior at once, set `cspMode: 'report-only'` on the site (Docker Compose: `CSP_MODE=report-only`); no image rebuild is needed (#1337).

**Highlights**

- **A round of security fixes.** This release fixes what a security review of the whole project found: a permission check on resource edits that could let users change the resources of a dataset in the trash; a purge that could leave a purged version's preview, text and search content readable; small files that could stop the worker or hold its parsers for minutes; edge caching that could serve a page in a form a browser cannot show; and a gap in the read-only check of data queries on DuckDB 2.0. Details are below.

**Bug Fixes**

- Editing, uploading to, reprocessing or deleting a resource now always checks the rights of the dataset the resource belongs to. For a dataset in the trash, the check could be made against the wrong dataset, letting a signed-in user who should have no access change or delete its resources (#1334).
- Purging a version also removes its preview, document text, column statistics and search content when those were still the version's own, which happens when the file that replaced it could not be read. Before, they stayed readable after the purge (#1335).
- Indexing an HTML file reads at most about a million characters of one line. A large HTML file with no line breaks could use up the worker's memory and stop it. Such a line is recorded as truncated (#1336).
- Reading an Excel or CSV file as a table takes time in proportion to the file: long runs of spaces in a cell, very long number formats and long text shared by many cells could each hold the worker's file reader until its time limit (#1338).
- The default borders of a sheet, the rows of single values above and below a table, and the values kept in a column's profile are bounded, so a small crafted workbook can no longer use minutes of time or a gigabyte of memory. A sheet with more than 1,000 rows of single values above its header or below its table is not read as a plain table, and a column's frequent values keep their first 500 characters (#1341).
- The HTML cache at the edge keys pages on the request headers the app's router sends, so a router request can no longer leave a page cached in a form a browser cannot show (#1339).
- A data query (SQL) that writes inside a `WITH` clause is refused, and the read-only check reads comments and strings as DuckDB 2.0 does. Such a query could not reach anything outside its own throwaway database, but it could write temporary files past the query's disk limit (#1340).
- Datasets, organizations, groups and users can no longer be named `..`, which a URL resolves away. The CKAN-compatible API's `fq=owner_org:` with a value that is no organization id matches nothing instead of failing on the PostgreSQL search (#1342).
- On a multi-site deployment, each site's database role can no longer connect to the cluster's default database (#1343).
- An Excel 5.0/95 workbook the Office preview cannot open shows the message that the original cannot be shown, instead of an empty frame (#1322).
- The web finishes its shutdown work (writing AI usage records, closing database connections) before it exits on SIGTERM, and exits with 0. On Lambda Web Functions, environments being shut down no longer count as failures (#1324).

**Improvements**

- Docker images built on a developer's machine leave out `.env` files at any depth, not only at the top (#1343).

**Documentation**

- ADR-065 (Office originals drawn in the browser) is marked accepted and implemented (#1325). ADR-071 records the switch to enforcement (#1337). The project site's development diary lists part 8, on column types, keys and roles (#1320).

**Upgrade Notes** (for system administrators)

- **Check your brand's external hosts before deploying** (see Breaking Changes). The policy is enforced as soon as the new web serves the page; during the deploy, pages served by the old web still only report.
- **No migration is needed.**
- **CloudFront:** each site's HTML cache policy is updated in place. Pages cached before the deploy are served until they expire (up to 5 minutes).
- **Multi-site AWS deployments:** the deploy revokes connections to the cluster's default `kukan` database from every site's database role. A single-site deployment, which connects as the cluster's administrator, is not affected.
- **Existing resources:** the new limits on reading tables and HTML apply when a file is next read. Nothing has to be reprocessed. A resource whose purged version's preview is still shown is fixed by uploading a file that reads, or by reprocessing it.

---

**破壊的変更**

- **ページの Content-Security-Policy を、既定で強制するようにしました。** ページは、ポリシーで許していないもの（一覧に無いホストのスクリプト・スタイル・フォント・iframe・送信）を止めます。これまではブラウザのコンソールに出すだけでした。demo のサイトでは、公開のすべてのページ、プレビューのすべての形式、ログイン後の画面で違反はありませんでした。ブランドでほかのホストから何かを読み込んでいるサイトは、ブランドの `csp` にそのホストを足してください。すぐに以前の動きに戻したいときは、そのサイトに `cspMode: 'report-only'`（Docker Compose では `CSP_MODE=report-only`）を設定します。イメージの作り直しは要りません（#1337）。

**ハイライト**

- **セキュリティの修正をまとめて入れました。** プロジェクト全体のセキュリティの点検で見つかったものを直しました。ごみ箱にあるデータセットのリソースを権限のない利用者が変更できた権限の確認、パージした版のプレビュー・テキスト・検索の内容が読めるまま残ることがあった件、小さなファイルで worker が止まったり読み取りに何分も掛かったりした件、ブラウザが表示できない形のページがエッジのキャッシュから配られることがあった件、DuckDB 2.0 でのデータの問い合わせの読み取り専用の検査の漏れです。詳しくは下にあります。

**バグ修正**

- リソースの編集・アップロード・再処理・削除で、必ずそのリソースが属するデータセットで権限を確かめるようにしました。ごみ箱にあるデータセットでは、違うデータセットで確かめてしまうことがあり、権限のないログイン利用者がそのリソースを変更・削除できました（#1334）。
- 版をパージするとき、プレビュー・文書のテキスト・列の統計・検索の内容がまだその版のものなら、一緒に消すようにしました。差し替えたファイルが読めなかったときに起きる状態で、これまではパージの後も読めるまま残っていました（#1335）。
- HTML ファイルの索引では、1 行を約 100 万文字までしか読まないようにしました。改行の無い大きな HTML ファイルで、worker のメモリを使い切って止まることがありました。切った行は、切ったことを記録します（#1336）。
- Excel・CSV ファイルを表として読む時間が、ファイルの大きさに見合うようにしました。セルの中の長い空白、とても長い表示形式、多くのセルが共有する長い文字列で、worker のファイルの読み取りが時間制限まで終わらないことがありました（#1338）。
- シートの既定の罫線、表の上下にある値 1 つの行、列のプロファイルに持つ値に上限を設け、細工した小さなブックで何分もの時間や 1 GB のメモリを使わせることができないようにしました。見出しの上か表の下に値 1 つの行が 1,000 行を超えて続くシートは、素直な表として読みません。列のよく出る値は先頭の 500 文字を持ちます（#1341）。
- エッジの HTML のキャッシュで、アプリのルーターが送るリクエストのヘッダーもキーに入れました。ルーターの要求のあとに、ブラウザが表示できない形のページがキャッシュに残ることが無くなります（#1339）。
- データの問い合わせ（SQL）で、`WITH` の中で書き込む文を断るようにしました。あわせて、読み取り専用の検査が、コメントと文字列を DuckDB 2.0 と同じように読むようにしました。こうした問い合わせは、問い合わせごとの使い捨てのデータベースの外には届きませんでしたが、問い合わせのディスクの上限を超えて一時ファイルを書けました（#1340）。
- データセット・組織・グループ・ユーザーの名前に `..` を使えないようにしました（URL が解決して別のページになるため）。CKAN 互換 API の `fq=owner_org:` に組織の ID でない値を指定したとき、PostgreSQL の検索でエラーになっていたのを、結果なしにしました（#1342）。
- マルチサイトの構成で、各サイトのデータベースのロールが、クラスタの既定のデータベースに接続できないようにしました（#1343）。
- Office のプレビューで開けない Excel 5.0/95 のブックで、空の枠のままにならず、原本を表示できない旨の案内を出すようにしました（#1322）。
- web が SIGTERM を受けたとき、終了処理（AI の使用量の記録の書き出し、データベースの接続を閉じる）を済ませてから、終了コード 0 で終わるようにしました。Lambda Web Functions で、環境が畳まれるたびに失敗として数えられることが無くなります（#1324）。

**改善**

- 開発機で Docker イメージを作るとき、リポジトリの直下だけでなく、どの階層の `.env` ファイルも入らないようにしました（#1343）。

**ドキュメント**

- ADR-065（Office 文書の原本をブラウザで描く）を「承認済み・実装済み」にしました（#1325）。ADR-071 に強制への切り替えを記録しました（#1337）。公式サイトの開発記のページに、列の型・主キー・役割を書いた第 8 回を足しました（#1320）。

**アップグレードの注意**（システム管理者向け）

- **デプロイの前に、ブランドが読み込む外部のホストを確かめてください**（破壊的変更を参照）。新しい web がページを返した時点からポリシーは強制されます。デプロイの途中、古い web が返すページは、これまでどおりコンソールに出すだけです。
- **マイグレーションは要りません。**
- **CloudFront：** 各サイトの HTML のキャッシュポリシーをその場で更新します。デプロイの前にキャッシュされたページは、期限（最大 5 分）まで配られます。
- **AWS のマルチサイトの構成：** デプロイで、各サイトのデータベースのロールから、クラスタの既定の `kukan` データベースへの接続を取り消します。単一サイトの構成は、クラスタの管理者として接続するので影響しません。
- **既存のリソース：** 表と HTML の読み取りの新しい上限は、次にファイルを読むときから効きます。再処理は要りません。パージした版のプレビューがまだ表示されるリソースは、読めるファイルに差し替えるか、再処理すれば直ります。

## [0.48.0] - 2026-11-28

**Highlights**

- **More tables reach BI tools through OData.** A table with a column whose heading is not a valid OData name (brackets, spaces, symbols, a leading digit) used to be refused by the OData feed as a whole. Such columns are now served under a normalized name: `人口（人）` becomes `人口_人`, `面積（㎡）` becomes `面積_m2`. Headings that were already valid keep their names, so existing feeds and their `$metadata` do not change. The original heading is given in `$metadata`, in the resource's schema, through MCP and in the OData dialog on the resource page. On the sites measured, every table the feed used to refuse can now be served; only a table with two columns of the same heading is still refused (#1313).
- **DuckDB 2.0 on the server and in the browser.** The worker, the API and the browser's table engine move from DuckDB 1.5.6 to 2.0.1 (1.5 is supported until March 2027). Reading files from object storage is faster, most of all when many files are read at once (#1314, #1318).
- **Sorting and filtering tables now work on a closed network.** The browser's DuckDB used to fetch its extensions (Parquet, JSON, time zones) from extensions.duckdb.org when a table was first sorted or filtered. They are now served by the site itself, so viewers' browsers contact no third party, and a closed network no longer stops these operations or the settled type estimate in "Table settings" (#1318).

**Features**

- OData: `$metadata` annotates a renamed column with its original heading (`Core.Description`); `GET /resources/{id}/schema` carries `odataRenamed`; MCP's `get_resource_schema` gives the mapping. The `unsupported-columns` reason is gone; `duplicate-columns` remains (#1313).
- DuckDB 2.0.1 in the worker and the API. Integer text longer than BIGINT (which DuckDB 2.0 types as HUGEINT or BIGNUM) is kept as text with every digit, as before. A table catalog is never published with a transaction still open, which DuckDB 2.0 would otherwise drop silently (#1314).
- The browser loads DuckDB-WASM's base build only (34 MB, from 77 MB). Its extensions are fetched at build time, pinned by version and SHA-256 (#1318).
- On a Lambda Web Functions site, the static files (`/_next/static/` and the ibisOffice build) are served by CloudFront from an S3 bucket of the site's own instead of the function, taking the zip from 504 MB to about 300 MB of its 512 MB limit (#1316).

**Dependencies**

- 25 minor and patch updates, among them better-auth 1.7.27, Hono 4.13.21, undici 8.13.1, the AWS SDK and aws-cdk-lib 2.278.0. The minimatch override is removed now that every dependent requires a fixed version (#1308).
- OpenSearch 3.10.0 for Docker Compose (#1306).

**Documentation**

- The system administrator guide covers DuckDB in the browser and building on a closed network; the Web Functions guide covers the static files bucket; the OData guides cover renamed columns. ADR-048, ADR-055, ADR-067 and ADR-068 are updated.

**Upgrade Notes** (for system administrators)

- **No migration, configuration change or reprocessing is needed.**
- **Rolling back below 0.48.0.** Table catalogs that 0.48.0 creates (for new resources, and rebuilds after a purge or reset) use a newer catalog format that 0.47 cannot read; catalogs that existed before stay in the old format and work with both. During the deploy, or after rolling back, a 0.47 task that meets such a catalog fails to show that resource's version diff and queues a rebuild of its table history from the stored files, after which the diff comes back. Nothing needs to be done by hand.
- **Building on a closed network.** Building the web now fetches three DuckDB extensions from extensions.duckdb.org, as it already fetches the ibisOffice build from GitHub. Where the build cannot reach it, put the files listed in `apps/web/vendor/duckdb-extensions/manifest.json` in `apps/web/vendor/duckdb-extensions/v2.0.1/wasm_eh/` first.
- **Docker Compose:** the OpenSearch image is rebuilt on 3.10.0 (`docker compose up -d --build`). Existing indexes are read as they are; OpenSearch cannot go back to 3.9 on data 3.10 has opened.
- **Lambda Web Functions sites:** the first deploy creates the static files bucket and uploads about 200 MB. Right after it, a page CloudFront cached from before the deploy (up to 5 minutes) can name static files that were never uploaded; a reload fixes it.
- **API:** `GET /resources/{id}/schema` may carry `odataRenamed`. An addition.

---

**ハイライト**

- **BI ツールへ OData で出せる表が増えました。** 見出しが OData の名前の規則に合わない列（括弧・空白・記号・先頭の数字）が 1 つでもあると、これまでは表ごと OData で配信しませんでした。そうした列を、規則に合うよう整えた名前で配信します（`人口（人）` → `人口_人`、`面積（㎡）` → `面積_m2`）。もとから規則に合っていた見出しの名前は変わらないので、これまでのフィードや `$metadata` はそのままです。元の見出しは、`$metadata`・リソースのスキーマ・MCP・リソースページの OData のダイアログに出ます。計測したサイトでは、配信を断っていた表がすべて配信できるようになりました。断るのは、同じ見出しの列が 2 つある表だけです（#1313）。
- **サーバーとブラウザの DuckDB を 2.0 にしました。** worker・API・ブラウザの表のエンジンの DuckDB を、1.5.6 から 2.0.1 に上げました（1.5 のサポートは 2027 年 3 月まで）。オブジェクトストレージ上のファイルの読み込みが速くなり、特に多くのファイルを一度に読むときに効きます（#1314、#1318）。
- **閉域網でも、表の並べ替え・絞り込みが使えるようになりました。** ブラウザの DuckDB は、表を初めて並べ替えたり絞り込んだりするときに、拡張機能（Parquet・JSON・タイムゾーン）を extensions.duckdb.org から取りに行っていました。サイト自身から配るようにしたので、閲覧者のブラウザは第三者に接続せず、閉域網でもこれらの操作と、「表の設定」の確定型の見積もりが使えます（#1318）。

**機能**

- OData：名前を変えた列には、`$metadata` で元の見出しを注釈（`Core.Description`）で付けます。`GET /resources/{id}/schema` に `odataRenamed` が付き、MCP の `get_resource_schema` も対応を返します。理由 `unsupported-columns` は無くなり、`duplicate-columns` は残ります（#1313）。
- worker と API の DuckDB を 2.0.1 にしました。BIGINT より長い整数（DuckDB 2.0 は HUGEINT や BIGNUM と推定する）は、これまでどおり全桁を文字列として残します。トランザクションを開いたままの表のカタログは公開しません（DuckDB 2.0 では、そのまま切り離すと書き込みが黙って捨てられるため）（#1314）。
- ブラウザは DuckDB-WASM の base のビルドだけを読み込みます（77 MB → 34 MB）。拡張機能は、ビルドのときに版と SHA-256 を固定して取り寄せます（#1318）。
- Lambda Web Functions のサイトでは、静的ファイル（`/_next/static/` と ibisOffice）を関数からではなく、サイト専用の S3 バケットから CloudFront で配ります。zip は 504 MB から約 300 MB になり、上限の 512 MB に余裕ができました（#1316）。

**依存関係**

- minor・patch の更新 25 件（better-auth 1.7.27、Hono 4.13.21、undici 8.13.1、AWS SDK、aws-cdk-lib 2.278.0 など）。使う側がすべて修正版を求めるようになったので、minimatch の差し替え（override）を外しました（#1308）。
- Docker Compose の OpenSearch を 3.10.0 にしました（#1306）。

**ドキュメント**

- システム管理者ガイドに、ブラウザの DuckDB と閉域網でのビルドを書きました。Web Functions のガイドに静的ファイルのバケットを、OData のガイドに名前を変えた列を書きました。ADR-048・ADR-055・ADR-067・ADR-068 を更新しました。

**アップグレードの注意**（システム管理者向け）

- **マイグレーション・設定の変更・再処理は要りません。**
- **0.48.0 より前に戻すとき。** 0.48.0 が新しく作る表のカタログ（新しいリソースと、パージ・リセットの後の作り直し）は新しい形式で、0.47 では読めません。それより前からあるカタログは古い形式のままで、どちらの版でも読めます。デプロイの途中や戻した後に、0.47 のタスクがそうしたカタログに当たると、そのリソースの版の差分の表示が失敗し、表の履歴の作り直しを保存済みのファイルから行うジョブを積みます。作り直しが終われば差分は戻ります。手で何かをする必要はありません。
- **閉域網でビルドするとき。** web のビルドが、ibisOffice を GitHub から取るのと同じく、DuckDB の拡張機能 3 つを extensions.duckdb.org から取るようになりました。届かないときは、`apps/web/vendor/duckdb-extensions/manifest.json` にあるファイルを、先に `apps/web/vendor/duckdb-extensions/v2.0.1/wasm_eh/` に置いてください。
- **Docker Compose：** OpenSearch のイメージを 3.10.0 で作り直します（`docker compose up -d --build`）。既存の索引はそのまま読めます。3.10 で開いたデータは、3.9 には戻せません。
- **Lambda Web Functions のサイト：** 最初のデプロイで静的ファイルのバケットを作り、約 200 MB を上げます。その直後だけ、デプロイの前に CloudFront にキャッシュされたページ（最大 5 分）が、上げていない静的ファイルを指して読み込めないことがあります。読み直せば戻ります。
- **API：** `GET /resources/{id}/schema` に `odataRenamed` が付くことがあります（追加のみ）。

## [0.47.1] - 2026-11-23

**Bug Fixes**

- fix(worker): reading an Excel sheet bounds the work spent on the borders its row and column formats draw on empty cells, and looks only at the columns that have such a format. Some workbooks took the worker's parsing process up to its time limit (#1304)

**Upgrade Notes** (for system administrators)

- No migration, configuration change or reprocessing is needed.

---

**バグ修正**

- fix(worker): Excel のシートを読むとき、行や列の書式が空のセルに引く罫線の計算に使う手間に上限を設け、そうした書式のある列だけを見るようにしました。一部のブックで、worker の解析用の子プロセスが時間制限まで使われることがありました（#1304）

**アップグレードの注意**（システム管理者向け）

- マイグレーション・設定の変更・再処理は要りません。

## [0.47.0] - 2026-11-23

**Highlights**

- **Tables taken out of Excel files automatically.** An Excel workbook (XLSX or XLS) whose sheet is a plain table is now read as a table, besides having its text extracted as before (#1286, #1290, #1296). It then has what a CSV has: the table view, the field list, table settings, row-level diffs between versions, the OData feed for BI tools and queries through MCP. A plain table is a single sheet with a one-row header (no empty, repeated, numeric or date heading), only one-cell titles or notes above and below, and no merged cells, empty rows partway, section rows or formulas without saved results inside. When in doubt, a sheet is not read as a table: a header taken one row off would break every row. Full-text search keeps using the document's text.
- **Why a file is not a table.** Where a file that could be a table (CSV, TSV, JSON, GeoJSON or Excel) did not become one, the editor's "Preview and settings" tab says why under the preview: for Excel, every plain-table condition the sheet missed; for other formats, the one reason (too large, rows of different widths, not a list of records, and so on). Only those who can edit the dataset see it (#1291, #1300).
- **One order for every preview.** The original is always the leftmost tab, named with its format ("Original (CSV)"); an Excel file read as a table shows "Original (XLSX)", "Table" and "Extracted text", and opens on the original. A GeoJSON opens on its map. The field list and the table settings appear with the table view only, and a badge says the table's size ("Table: 12 columns × 340 rows"). In dataset resource lists, a resource read as a table has a table icon at its right edge (#1297).
- **Reprocess only the formats you choose.** "Reprocess all resources" on the Resource Processing page lists the site's formats with their counts, all checked by default. With only some checked, only those resources are rebuilt from their stored files, without fetching URLs again or emptying the search index (#1293, #1298).

**Features**

- Plain-table judgement and reading of XLSX and XLS sheets in the worker's heavy process, through an intermediate CSV read without inferring its structure (#1286, #1289, #1290, #1296). Cells are read as their raw values, dates as ISO 8601, hidden rows and columns included; a column of text cells only stays text, so leading zeros are kept. The first reason a sheet is not a plain table is recorded on the version, and every reason with it (#1291).
- Excel versions stored before this release are read again in the background by the hourly sweep for row-level diffs; one that is a plain table gets its schema and joins the diffs (#1299).
- `GET /resources/{id}/preview?as=table` serves an Excel file's table preview (Parquet); without it, the original is served as before (#1297).
- `GET /resources/{id}/schema` answers for an Excel file read as a table, and adds `noTableReasons` for users who can edit the dataset (#1300).
- `POST /admin/jobs/enqueue-all` takes `formats` (case-insensitive), and `GET /admin/jobs/stats` reports `formats` with their counts (#1293, #1298).
- Where a diff cannot be had because a version is no table, the diff panel says why; the version list no longer shows the reason (#1300).

**Documentation**

- The user, data administrator and system administrator guides and the REST API reference cover Excel tables, why a file is not a table, the preview order and reprocessing chosen formats. The specification of the Excel work and ADR-057 are revised from measurements of public files (#1285, #1288, #1292, #1294, #1301).

**Upgrade Notes** (for system administrators)

- **Database:** one migration adds a nullable column to `resource_version` (`reading_proposal`). It only adds a column, so the previous version keeps working while the deploy rolls.
- **Reprocess XLSX and XLS right after upgrading.** Existing Excel files become tables only when reprocessed. On "Resource Processing", check only "XLSX" and "XLS" under "Reprocess all resources" and press "Reprocess the chosen formats". Until then, an Excel file the background sweep has already read as a table can show the table icon and a "Table" tab with no preview in it.
- **Background load after the upgrade.** The hourly sweep reads every stored Excel version once (download and parse in the worker's heavy process, one version of a resource at a time). On a site with many Excel versions it takes a while; nothing needs to be done.
- **API:** `GET /resources/{id}/schema` may carry `noTableReasons`; `GET /admin/jobs/stats` carries `formats`. Both are additions.
- **AWS / Docker Compose:** no configuration changes.

---

**ハイライト**

- **Excel ファイルから表を自動で取り出します。** シートが素直な表になっている Excel（XLSX・XLS）を、これまでどおりのテキスト抽出に加えて、表として読むようになりました（#1286、#1290、#1296）。表になると、CSV と同じくテーブル表示・フィールド一覧・表の設定・版の間の行レベル差分・BI ツール向けの OData・MCP からの問い合わせが使えます。素直な表とは、シートが 1 枚で、見出しが 1 行（空・重複・数値や日付の見出しが無い）、表の上下は 1 セルだけの表題や注記、表の中に結合セル・途中の空行・区分けの行・計算結果の保存されていない数式が無いものです。迷ったら表にしません。見出しが 1 行ずれると全部の行が壊れるためです。全文検索は文書のテキストのままです。
- **表にならなかった理由が分かります。** 表になりうるファイル（CSV・TSV・JSON・GeoJSON・Excel）が表にならなかったとき、編集画面の「プレビューと設定」タブで、プレビューの下に理由を出します。Excel は素直な表の条件に当たらなかった理由をすべて、ほかの形式は 1 つ（大きすぎる、行ごとに列数がそろっていない、レコードの一覧の形でない など）です。表示されるのはデータセットを編集できる人だけです（#1291、#1300）。
- **プレビューの並びをそろえました。** 原本はいつも左端のタブで、形式名が付きます（「原本 (CSV)」）。表になった Excel は「原本 (XLSX)」「テーブル表示」「抽出テキスト」の順で、原本から開きます。GeoJSON は地図から開きます。フィールド一覧と表の設定はテーブル表示のときだけ出て、表の大きさのバッジ（「表 12 列 × 340 行」）が付きます。データセットのリソース一覧では、表になったリソースの右端に表のアイコンが出ます（#1297）。
- **形式を選んで再処理できます。** 「リソースの処理状況」の「全リソースの再処理」に、サイトにある形式が件数付きで並び、既定ではすべて選ばれています。一部だけを選ぶと、その形式のリソースだけを保存済みのファイルから作り直します。URL の取得し直しも、検索の索引を空にすることもしません（#1293、#1298）。

**機能**

- XLSX・XLS のシートの素直な表の判定と読み取りを、worker の重い処理用の子プロセスで行います。構造を推定しない中間 CSV を経由します（#1286、#1289、#1290、#1296）。セルは生の値で、日付は ISO 8601 で読み、非表示の行と列も含めます。文字のセルだけの列は文字列のままなので、先頭の 0 は残ります。素直な表でない理由は、最初の 1 つと全部を版に記録します（#1291）。
- このリリースより前に保存された Excel の版は、行レベル差分の毎時の定期再投入がバックグラウンドで読み直します。素直な表ならスキーマが付き、差分の対象になります（#1299）。
- `GET /resources/{id}/preview?as=table` で Excel の表のプレビュー（Parquet）を返します。付けなければ、これまでどおり原本を返します（#1297）。
- `GET /resources/{id}/schema` が表になった Excel にも答え、データセットを編集できる利用者には `noTableReasons` を付けます（#1300）。
- `POST /admin/jobs/enqueue-all` が `formats`（大文字小文字は問わない）を受け取り、`GET /admin/jobs/stats` が形式ごとの件数 `formats` を返します（#1293、#1298）。
- 表にならなかった版のために差分が取れないとき、差分の欄に理由を出します。版の一覧には理由を出さなくなりました（#1300）。

**ドキュメント**

- 利用者・データ管理者・システム管理者の各ガイドと REST API リファレンスに、Excel の表、表にならなかった理由、プレビューの並び、形式を選んだ再処理を追加しました。Excel の実装仕様書と ADR-057 を、公開ファイルの実測に基づいて改訂しました（#1285、#1288、#1292、#1294、#1301）。

**アップグレードの注意**（システム管理者向け）

- **データベース:** マイグレーション 1 件で `resource_version` に NULL を許す列（`reading_proposal`）を足します。列を足すだけなので、デプロイ中も前の版はそのまま動きます。
- **アップグレード後すぐに XLSX と XLS を再処理してください。** 既存の Excel は、再処理するまで表になりません。「リソースの処理状況」の「全リソースの再処理」で「XLSX」と「XLS」だけを選び、「選んだ形式を再処理」を押します。それまでの間は、定期再投入が先に表として読んだ Excel に、表のアイコンと、中身の出ない「テーブル表示」タブが出ることがあります。
- **アップグレード後の裏の負荷:** 毎時の定期再投入が、保存済みの Excel の版を 1 回ずつ読みます（worker の子プロセスでのダウンロードと解析、1 つのリソースにつき 1 版ずつ）。Excel の版が多いサイトでは時間がかかりますが、操作は要りません。
- **API:** `GET /resources/{id}/schema` に `noTableReasons` が、`GET /admin/jobs/stats` に `formats` が付くことがあります。どちらも追加です。
- **AWS / Docker Compose:** 設定の変更はありません。

## [0.46.0] - 2026-11-22

**Highlights**

- **Pin a column's guessed type.** Column types are still guessed from the values; you can now settle (pin) a column's type on the Table settings tab, keeping the guess so that later versions read the column the same way, or choosing another where the guess is wrong: text, integer, number (floating point), decimal (fixed-point), boolean, date or date-time, with the written format for dates (#1264, #1265, #1267, #1269). A code column keeps its leading zeros as text; an amount keeps its exact digits as a decimal. A value the settled type cannot read becomes "no value" and is counted on the column; no row is dropped. Applying a type makes one new version, because the type is part of how the file is read.
- **See what a type would do before applying it.** While you choose a type, the browser estimates how many values it would not read ("12 of the first 10,000 rows") and marks those cells in the preview (#1274).
- **Review type changes when the data is updated.** When an updated file makes a new version that reads differently from the one before (a guessed type changed, a settled type met values it cannot read, a settled column is missing, or a date format could not be decided), the version is marked "Needs review" in the Version history tab and in the resource list. Publishing is not held back. For each column you accept the change, settle the previous type, or lift the settled type (#1276, #1277).
- **Recommendations by rules.** Columns show a recommended key, and a recommended type for digit codes, numbers written as text and floating-point columns. A recommendation only fills the draft; you decide by applying (#1280).
- **Marks that mean "no value".** In a column settled to a number, boolean or date type, a value of marks alone (`-`, `…`, `n/a`, `:`, `[x]` and the like) is read as no value, like an empty cell, and counted apart from unreadable values (#1280).

**Features**

- Settled column types for CSV, TSV and JSON tables, through the Table settings tab and `PUT /resources/{id}/column-settings` (`types`) (#1264, #1265, #1267, #1269). Dates and date-times take a format such as `date:%d/%m/%Y`; with the format left automatic, the format that reads the most values is chosen, and a column whose day and month cannot be told apart stays text and is reported. A version keeps the types it was read with, so reprocessing reads it the same way, and reverting to a version reads with that version's types.
- New column type `decimal` (fixed-point), used only when a person settles it (#1264). A floating-point column cannot be a key, but the same column settled to decimal or integer can. It also reads exponent notation (`1e3`). OData serves it as `Edm.Decimal` with `Precision` and `Scale`.
- An estimate, computed in the browser, of the values a type being chosen would not read, with those cells marked in the preview (#1274). It counts the preview's first 10,000 rows, so it is a guide.
- Type review: `typeChanges` and `reviewedAt` on a version, `POST /resources/{id}/versions/{v}/type-review`, and the review panel on the Version history tab (#1276, #1277). Accepting only records the review; settling the previous type or lifting a settled type makes a new version and is offered on the latest version only.
- Recommended key and types, by rules (#1280): a key from columns whose values all differ (a column named like an ID, then a running number, then the leftmost); text for digit codes; integer or decimal for numbers written as text when at least 90% of the values read as numbers; decimal for floating-point columns.
- Values of marks alone are read as no value in columns settled to a type that converts values, and reported as `noValueMarks` (#1280). A column settled to text is read as written.
- The role "number written as text" is now told by how the values are written: commas, brackets, signs such as `▲`, full-width digits, units (`100円`, `5 kg`) and other countries' separators (`1.234,5`). Its basis shows the count of every row (numbers, marks, blanks, others) and the most frequent values that do not read as numbers (#1281).
- The table preview shows a cell with no value as a gray italic "(no value)", apart from an empty string. Copying the table leaves that cell empty (#1275).

**Bug Fixes**

- fix(web): a CSV's raw view is called "Original (text)", as the Office previews call the file (#1278)
- fix(infra): Slack deploy notifications show the commit subject, and the link to the release notes, instead of CodeConnections' raw JSON (#1266)

**Improvements**

- DuckDB is 1.5.6 on both the server and the browser, and a test checks that the rules for settled types read values the same on both (#1272, #1273).

**Documentation**

- The data administrator guide and the REST API reference cover settling types, type review, no-value marks and numbers written as text; the site's "Coming Up" list is rewritten (#1283).

**Upgrade Notes** (for system administrators)

- **Database:** two migrations add three nullable columns to `resource_version` (`settled_types`, `type_changes`, `type_review`). They only add columns, so the previous version keeps working while the deploy rolls.
- **Nothing changes for existing resources until someone settles a type.** No reprocessing is needed. Guessed types are read as before.
- **The basis of "number written as text" on existing resources** keeps showing a share only, without the row counts, until the resource is reprocessed from its edit page.
- **A column of numbers with units can change role.** Values such as `100円` now count as numbers, so when a resource is next read, a column of such values (a grade column like `1年生`, for example) can turn from a category into a number written as text, and its values stop being listed for search. Where that is wrong, override the role on the Table settings tab.
- **API:** version objects gain `typeChanges` and `reviewedAt`, and column settings gain `types`. As with `roles`, a `PUT /resources/{id}/column-settings` that leaves `types` out removes the settled types; a client that writes column settings should send `types` back.
- **AWS / Docker Compose:** no configuration changes.

---

**ハイライト**

- **推定された列の型を固定できるようになりました。** 列の型はこれまでどおり値から推定し、「表の設定」タブでその列の型を確定（固定）できます。推定どおりに固定すれば、後の版も同じ型で読みます。推定が合わない列は、別の型を選べます。選べるのは文字列・整数・浮動小数点・固定小数点・真偽値・日付・日時で、日付と日時は書式も選べます（#1264、#1265、#1267、#1269）。コードの列は文字列にすれば先頭の 0 が残り、金額は固定小数点にすれば桁を正確に持てます。確定した型で読めない値は「値なし」として読み、その数が列に出ます。行は落ちません。型は読み方の一部なので、適用すると版が 1 つ作られます。
- **適用する前に、その型でどうなるかが分かります。** 型を選んでいる間、読めない値の見込み（「先頭 10,000 行のうち 12 行」）をブラウザで数え、プレビューの表でもそのセルに色を付けます（#1274）。
- **データの更新で型が変わったら、確かめられます。** ファイルが更新されてできた新しい版の読み方が前の版と違うとき（推定された型が変わった、確定した型で読めない値がある、確定した列が無い、日付の書式が決まらない）、「バージョン履歴」タブと左のリソース一覧でその版に「要確認」が付きます。公開は止まりません。列ごとに「このまま受け入れる」「前の型に確定する」「確定型を外す」から選びます（#1276、#1277）。
- **規則による推奨が出ます。** 列に、主キーの推奨と、数字のコード・文字で書かれた数値・浮動小数点の列への型の推奨が出ます。押しても下書きに入るだけで、決めるのは「適用」です（#1280）。
- **「値なし」を表す印を読み分けます。** 数値・真偽値・日付の型に確定した列では、記号だけの値（`-`・`…`・`n/a`・`:`・`[x]` など）を空のセルと同じく値なしとして読み、読めない値とは別に数えます（#1280）。

**機能**

- CSV・TSV・JSON の表で、列の型を確定できます。「表の設定」タブと `PUT /resources/{id}/column-settings`（`types`）から行います（#1264、#1265、#1267、#1269）。日付と日時には `date:%d/%m/%Y` のように書式を添えられます。書式が自動なら最も多くの値を読める書式を選び、日と月のどちらが先か決まらない列は文字列のまま読んで知らせます。版は読んだときの型を持ち続けるので、再処理しても同じ読み方になり、版へ巻き戻すとその版の型で読みます。
- 列の型に `decimal`（固定小数点）を追加しました。人が確定したときだけ使います（#1264）。浮動小数点の列は主キーにできませんが、固定小数点か整数に確定すれば主キーにできます。指数の書き方（`1e3`）も読みます。OData では `Edm.Decimal` として、`Precision` と `Scale` を付けて返します。
- 選んでいる型で読めない値の見込みをブラウザで数え、プレビューの表でそのセルに色を付けます（#1274）。プレビューの先頭 10,000 行で数えるので、目安です。
- 型の変化の確認：版に `typeChanges` と `reviewedAt`、`POST /resources/{id}/versions/{v}/type-review`、「バージョン履歴」タブの確認のパネルを追加しました（#1276、#1277）。「このまま受け入れる」は確認を記録するだけです。「前の型に確定する」と「確定型を外す」は新しい版を作り、最新の版でだけ選べます。
- 主キーと型を規則で推奨します（#1280）。主キーは、値がすべて異なる列から、列名が ID を表す列・行の連番・一番左の列の順に選びます。数字のコードには文字列を、文字で書かれた数値には値の 9 割以上が数として読めるとき整数か固定小数点を、浮動小数点の列には固定小数点を推奨します。
- 値を変換する型に確定した列では、記号だけの値を値なしとして読み、`noValueMarks` として数えます（#1280）。文字列に確定した列は、書かれたまま読みます。
- 役割「文字列表記数値」を、値の書き方で見分けるようになりました。カンマ・括弧・`▲` などの符号・全角の数字・単位（`100円`、`5 kg`）・国ごとの区切り（`1.234,5`）が対象です。根拠には、全部の行の内訳（数値・印だけの値・空・その他）と、数として読めない値のうち多いものが出ます（#1281）。
- プレビューの表で、値の無いセルを灰色の斜体の「(値なし)」と出し、空の文字列と見分けられるようにしました。表をコピーしても、そのセルは空のままです（#1275）。

**バグ修正**

- fix(web): CSV のプレビューの「テキスト表示」を、Office のプレビューと同じ呼び方の「原本（テキスト）」に（#1278）
- fix(infra): Slack のデプロイ通知に、CodeConnections の JSON ではなくコミットの件名とリリースノートへのリンクが出るように（#1266）

**改善**

- DuckDB をサーバーとブラウザの両方で 1.5.6 にそろえ、確定型の規則がどちらでも同じ値に読むことをテストで確かめています（#1272、#1273）。

**ドキュメント**

- データ管理者ガイドと REST API のリファレンスに、型の確定・型の変化の確認・値なしの印・文字列表記数値を書きました。公式サイトの「今後の予定」も書き直しました（#1283）。

**更新時の注意**（システム管理者向け）

- **データベース：** マイグレーション 2 本が、`resource_version` に null を許す列を 3 つ足します（`settled_types`・`type_changes`・`type_review`）。列を足すだけなので、デプロイの途中で前の版が動いていても問題ありません。
- **型を確定するまで、既存のリソースは何も変わりません。** 再処理は要りません。推定された型は今までどおりに読みます。
- **既存のリソースの「文字列表記数値」の根拠**は、リソースの編集画面から再処理するまで、割合だけの表示のままです（行の内訳は出ません）。
- **単位の付いた数の列は、役割が変わることがあります。** `100円` のような値を数として数えるようになったので、次にリソースを読んだとき、そうした値の列（`1年生` のような区分の列など）が「カテゴリ」から「文字列表記数値」に変わり、その値の一覧が検索に出なくなることがあります。合っていなければ、「表の設定」タブで役割を選び直してください。
- **型の呼び方（日本語の画面）：** 公開ページの項目一覧も含めて、「数値」は「浮動小数点」に変わりました。英語の画面は Number のままです。
- **API：** 版に `typeChanges` と `reviewedAt` が、列の設定に `types` が加わります。`roles` と同じく、`PUT /resources/{id}/column-settings` で `types` を省くと型の確定が消えます。列の設定を書き込むクライアントは、`types` も送り返してください。
- **AWS・Docker Compose：** 設定の変更はありません。

## [0.45.2] - 2026-11-21

**Highlights**

- **AWS: a site can answer on more than one domain name.** List the extra names in the site entry's new `additionalDomainNames` (#1260, ADR-041). The site opens on any of them as it is, without redirecting; `domainName` stays the name of record, which absolute URLs, the canonical link and sign-in keep using. This lets a site move to a new domain and stay reachable under both the old and the new name, without lining up the day another organization switches its DNS with the day you deploy.

**Features**

- `additionalDomainNames` on a site entry (or on the environment entry of a single-site environment) (#1260). CloudFront answers on every name, and the certificate must hold them all: the one the global stack creates puts the names under `hostedZoneName` in its SANs, and refuses a name outside that zone, asking for a pasted `certificateArn`. A/AAAA records are made for the names under the zone only; point the others from their own DNS. Sign-in, the preview frames and uploads work on every name.
- Pages now carry a canonical link (an HTTP `Link` header) naming the page under the name of record, path and query included, whichever name it was opened under (#1260).

**Upgrade Notes** (for system administrators)

- **Nothing changes for an environment that does not set `additionalDomainNames`;** its templates stay the same. Every site's pages gain the canonical `Link` header; nothing on the page changes.
- **Before adding names**, prepare a certificate holding all of them when you paste `certificateArn` (for a name in another organization's DNS, request one certificate in us-east-1 with every name and put each name's validation CNAME in its own DNS). Where the global stack already created the certificate, adding names replaces it, and CDK's cross-region references cannot pass the new ARN in one deploy: request the certificate in ACM, paste its ARN, deploy the site stack first, then the rest. The steps, including how to delete the old certificate safely, are in the deployment spec's section on additional domain names.
- **The additional names are trusted like the name of record** (they are passed to the web as `TRUSTED_ORIGINS`, which also allows credentialed API requests from them). Remove a name from `additionalDomainNames` once you give it up.
- **Database:** no migrations. **Docker Compose:** nothing changes.

---

**ハイライト**

- **AWS：1 つのサイトを複数のドメイン名で開けるようになりました。** サイトのエントリの新しい項目 `additionalDomainNames` に、ほかの名前を書きます（#1260、ADR-041）。どの名前で開いても、リダイレクトせずにそのまま表示します。`domainName` は正のドメイン名のままで、絶対 URL・canonical・サインインはこれを使います。サイトを新しいドメインへ移すとき、移行の前後どちらの名前でも開けるので、ほかの組織が DNS を切り替える日とデプロイの日をそろえずに済みます。

**機能**

- サイトのエントリ（シングルサイトの環境では環境のエントリ）に `additionalDomainNames` を追加しました（#1260）。CloudFront は全部の名前で応答し、証明書は全部の名前を含む必要があります。global スタックが作る証明書は、`hostedZoneName` の下にある名前を SAN に載せます。ゾーンの外の名前があると、`certificateArn` を貼るよう求めて止まります。A / AAAA レコードはゾーンの下にある名前にだけ作るので、ほかの名前はその DNS から向けてください。サインイン・プレビューの枠・アップロードは、どの名前の上でも動きます。
- ページに canonical（HTTP の `Link` ヘッダー）が付くようになりました。どの名前で開いても、正のドメイン名とパスとクエリを指します（#1260）。

**更新時の注意**（システム管理者向け）

- **`additionalDomainNames` を書かない環境は何も変わりません**（テンプレートは同じです）。全サイトのページに canonical の `Link` ヘッダーが付きますが、ページの見た目は変わりません。
- **名前を足す前に：** `certificateArn` を貼っている場合は、全部の名前を含む証明書を用意してください（ほかの組織の DNS にある名前を含むときは、us-east-1 で全部の名前を 1 枚に載せて申請し、名前ごとの検証用の CNAME をそれぞれの DNS に書きます）。global スタックがすでに証明書を作っている場合、名前を足すと証明書が作り直しになります。CDK のリージョンをまたぐ参照では、新しい ARN を 1 回のデプロイで渡せないので、ACM に申請して ARN を貼り、サイトのスタックを先にデプロイしてから残りをデプロイしてください。古い証明書を安全に消す手順も含めて、デプロイの仕様書の追加のドメイン名の節にあります。
- **追加の名前は、正のドメイン名と同じだけ信頼されます**（web に `TRUSTED_ORIGINS` として渡り、その名前からの資格情報付きの API の呼び出しも通ります）。手放した名前は `additionalDomainNames` から外してください。
- **データベース：** マイグレーションはありません。**Docker Compose：** 変更はありません。

## [0.45.1] - 2026-11-21

**Highlights**

- **AWS: the global stack keeps managing its WAF WebACL after the WebACL's ARN is pasted into a site.** Pipeline-managed environments paste the ARN (`webAclArn`) because the pipeline cannot deploy the us-east-1 global stack. Until now, the paste took the WebACL out of the global stack: a standalone deploy of that stack (for example, to create a new site's certificate) kept the WebACL but deleted its logging configuration and the log bucket's policy, so the WAF log stopped. Rule changes from later releases also reached the WebACL only if the ARN was removed locally for the deploy (#1258). The global stack now recognizes its own WebACL by its ARN and keeps the WebACL, its logging and its rules up to date; a WebACL made elsewhere is still left alone, and none is created unused.

**Bug Fixes**

- fix(infra): keep managing the global stack's WebACL after its ARN is pasted (#1258)

**Upgrade Notes** (for system administrators)

- **AWS, environments that paste the WAF ARN (pipeline-managed environments with WAF on):** after taking this version, deploy the global stack once by hand to apply the rule changes that have not reached your WebACL yet (for example, masking API tokens in sampled requests and in the log). From `infra/`, run `npx cdk diff -c env=<env> '<Stage>/KukanGlobalStack'`, check that no WAF resource is removed, then run `npx cdk deploy -c env=<env> '<Stage>/KukanGlobalStack'`. Keep `webAclArn` as it is; you no longer remove it for this. Use the same steps for later WAF changes.
- **Do not deploy the global stack by hand on an older version while `webAclArn` is set:** it deletes the WAF logging. If you must, comment `webAclArn` out locally for that deploy and check `cdk diff` first.
- **If an older version already took the WebACL out of the global stack** (the global stack was deployed with `webAclArn` set and the WAF resources were orphaned), deploying the global stack on this version fails on the log bucket's name and rolls back, without harm. Bring the WebACL, its IP sets and the log bucket back into the stack with `cdk import`, then deploy; the steps are in the deployment spec's WAF section. Try them in a test environment first.
- Share a WebACL among the sites of one environment, not across environments: the global stack also takes a WebACL created by another environment in the same account as its own.
- **Database:** no migrations. **Docker Compose:** nothing changes.

---

**ハイライト**

- **AWS：WAF の WebACL の ARN をサイトに貼った後も、global スタックが WebACL を管理し続けるようになりました。** パイプラインは us-east-1 の global スタックをデプロイできないので、パイプラインで管理している環境は ARN（`webAclArn`）を貼ります。これまでは貼ると WebACL が global スタックから外れ、そのスタックを手でデプロイすると（新しいサイトの証明書を作るときなど）、WebACL は残るもののログ設定とログのバケットのポリシーが削除され、WAF のログが止まりました。後のリリースのルールの変更も、デプロイの間だけ手元で ARN を外したときにしか届きませんでした（#1258）。いまは global スタックが ARN から自分の WebACL を見分け、WebACL・ログ・ルールを最新に保ちます。外部で作った WebACL は今までどおり扱わず、使われない WebACL も作りません。

**バグ修正**

- fix(infra): ARN を貼った後も global スタックの WebACL を管理し続ける（#1258）

**更新時の注意**（システム管理者向け）

- **AWS（WAF の ARN を貼っている環境＝WAF を使っているパイプライン管理の環境）：** この版を取り込んだら、global スタックを一度手でデプロイして、まだ WebACL に届いていないルールの変更（サンプリングした要求やログで API トークンを伏せる設定など）を反映してください。`infra/` で `npx cdk diff -c env=<env> '<Stage>/KukanGlobalStack'` を実行して WAF のリソースが削除されないことを確かめ、`npx cdk deploy -c env=<env> '<Stage>/KukanGlobalStack'` を実行します。`webAclArn` はそのままで構いません（外す必要はなくなりました）。以後の WAF の変更も同じ手順で反映します。
- **古い版のまま、`webAclArn` を貼った状態で global スタックを手でデプロイしないでください。** WAF のログ設定が削除されます。どうしても必要なときは、その間だけ手元で `webAclArn` をコメントアウトし、先に `cdk diff` を確かめてください。
- **古い版ですでに WebACL が global スタックから外れた環境**（`webAclArn` を貼ったまま global スタックをデプロイし、WAF のリソースが切り離された環境）では、この版で global スタックをデプロイするとログのバケットの名前がぶつかって失敗し、ロールバックします（壊れはしません）。WebACL・IP セット・ログのバケットを `cdk import` でスタックに取り込み直してから、デプロイしてください。手順はデプロイの仕様書の WAF の節にあります。先に検証用の環境で試してください。
- WebACL は 1 つの環境のサイトで共有し、環境をまたいで共有しないでください。global スタックは、同じアカウントの別の環境が作った WebACL も自分のものと見なします。
- **データベース：** マイグレーションはありません。**Docker Compose：** 変更はありません。

## [0.45.0] - 2026-11-21

**Breaking Changes**

- **AWS deployments that use the pipeline: each environment's pipeline now has a stack of its own, and moving to it takes one manual step.** The single `KukanPipeline` stack is replaced by `KukanPipeline-<Env>` (for example `KukanPipeline-Prd`) (#1256, ADR-074). The pipeline name `kukan-<env>` stays the same, so the old and the new stack cannot exist at once. Once this version reaches an environment's branch, the old pipeline stops before deploying anything, and that environment is not deployed automatically until you have moved. Your site keeps running throughout: the app's stacks are separate and are not touched. To move, with credentials for the account the pipelines are in:
  1. Delete the old stack: `aws cloudformation delete-stack --stack-name KukanPipeline`. If an environment is in a region other than the pipeline's, also delete `KukanPipeline-support-<region>` in that region.
  2. For each environment, from its branch with this version: `cd infra && npx cdk deploy KukanPipeline-<Env>`. The new pipeline runs once right away; the app's stacks keep their names and templates, so nothing besides this version's own changes is replaced.
  3. If you use `deployNotification`, the Slack webhook secret was deleted with the old stack: paste the webhook URL into the secret in the new stack's output `NotifySlackWebhookSecretArn`.
  4. The old stack's artifact bucket (and a support stack's replication bucket) and the notification function's log group are kept on deletion; empty and delete them by hand.
- The steps are also in the deployment spec, under "Migrating to per-environment pipeline stacks (ADR-074)". To deploy urgently before moving, use the qualified path as before (`npx cdk deploy 'KukanPipeline/<Env>/<Stack>'`, without `-c env`).

**Highlights**

- **A push to one environment's branch now updates only that environment's pipeline.** Before, every pipeline lived in one stack and updated all of them from its own branch, so with branches at different points (develop → demo → main), running the production pipeline turned the other pipelines back to older code, and an environment just added on one branch could be removed by another (#1256). Each pipeline now updates only its own stack.
- **Editors can choose a text column's role.** On a table's **Table settings** tab in the dashboard, a text column's role (identifier, numeric text, name, category or free text) can now be chosen instead of the one inferred (#1253, ADR-063). The role decides how the column is treated in full-text search. Changing it creates no new version; applying it reprocesses the resource to take effect.
- **A table's preview moved onto its Table settings tab.** For people who can edit a table, the preview — the same one as on the public page, with paging, filtering, text view and the GeoJSON map — now sits at the top of **Table settings**, with the primary key being chosen marked in it (#1253). The **Preview** tab remains for resources that are not tables and for people who can only read. Column types now show under the preview's headers, on the public page too.

**Features**

- `connectionArn` on an environment entry: that environment's pipeline is built in the account of that connection, so pipelines can be kept in separate accounts (#1256). A synth builds only the pipelines in its credentials' account and warns about the others. The top-level `pipelineAccount` is no longer needed; one still set is checked against the top-level connection's account. Note that separate stacks prevent only unintended overwrites: pipelines in one account share the CDK bootstrap roles, so to keep someone who can push to a development branch from changing the production pipeline, put the production pipeline in an account the development pipeline does not share.
- Column role overrides are stored in `column_settings.roles` and accepted by `PUT /resources/:id/column-settings`; the profile keeps the inferred role beside an overridden one (`inferred`, rule `override`) (#1253).

**Improvements**

- A pipeline for an environment in another region has its cross-region support stack to itself (#1256).
- The `deploy` and `destroy` scripts in `infra/package.json` (`cdk deploy --all` / `cdk destroy --all`) were removed: in pipeline mode they would overwrite or delete every environment's pipeline from the current branch (#1256).

**Documentation**

- Versioning ii-c's last two decisions are settled in the spec: accepting a type change is recorded on the version row, and `decimal` is added as a settled type (#1254).
- Review guidelines ask reviewers to weigh findings by how often they happen and whether they can be recovered from (#1255).

**Upgrade Notes** (for system administrators)

- **Database:** no migrations.
- **AWS, pipeline-managed environments:** move to the per-environment pipeline stacks as described under Breaking Changes. Environments deployed standalone (`-c env`) are not affected.
- **Changing a column's role while a deployment is in progress** may not take effect; reprocess that resource afterwards.
- **Docker Compose (on-premises, closed networks):** nothing changes.

---

**破壊的変更**

- **パイプラインでデプロイしている AWS の環境：パイプラインのスタックが環境ごとに分かれ、移るのに一度だけ手作業が要ります。** 1 つの `KukanPipeline` スタックを、環境ごとの `KukanPipeline-<Env>`（例 `KukanPipeline-Prd`）に置き換えました（#1256、ADR-074）。パイプライン名 `kukan-<env>` は変わらないので、古いスタックと新しいスタックは同時に存在できません。この版が環境のブランチに届くと、古いパイプラインはデプロイの前に止まり、移るまでその環境は自動でデプロイされません。サイトはその間も動き続けます（アプリのスタックは別のスタックで、触られません）。移るには、パイプラインのあるアカウントの認証情報で次を行います。
  1. 古いスタックを削除する：`aws cloudformation delete-stack --stack-name KukanPipeline`。パイプラインと違うリージョンの環境があれば、そのリージョンの `KukanPipeline-support-<region>` も削除する。
  2. 環境ごとに、この版を含むその環境のブランチで `cd infra && npx cdk deploy KukanPipeline-<Env>` を実行する。新しいパイプラインはすぐに一度走ります。アプリのスタックの名前とテンプレートは変わらないので、この版そのものの変更のほかに置き換わるものはありません。
  3. `deployNotification` を使っている場合、Slack の webhook のシークレットは古いスタックと一緒に削除されます。新しいスタックの出力 `NotifySlackWebhookSecretArn` のシークレットに URL を貼り直してください。
  4. 古いスタックの成果物のバケット（サポートスタックのレプリケーションのバケットも）と、通知の関数のロググループは削除のときに残ります。中身を空にして手で削除してください。
- 手順はデプロイの仕様書の「環境ごとのパイプラインのスタックへの移行（ADR-074）」にもあります。移る前に急いでデプロイしたいときは、これまでどおり修飾パスで手動デプロイしてください（`npx cdk deploy 'KukanPipeline/<Env>/<Stack>'`、`-c env` なし）。

**ハイライト**

- **ある環境のブランチへの push が、その環境のパイプラインだけを更新するようになりました。** これまでは全パイプラインが 1 つのスタックにあり、それぞれが自分のブランチのコードで全部を更新していました。そのため、ブランチの進み具合がずれる運用（develop → demo → main など）では、本番のパイプラインが走るたびにほかのパイプラインが古いコードに戻り、あるブランチで足したばかりの環境が別のブランチの実行で消されることがありました（#1256）。いまは各パイプラインが自分のスタックだけを更新します。
- **文字列の列の役割を選び直せるようになりました。** 管理画面の表の「表の設定」タブで、文字列の列の役割（識別子・文字列表記の数値・名称・カテゴリ・自由記述）を、推定されたものの代わりに選べます（#1253、ADR-063）。役割は全文検索での扱いを決めます。変えても版は増えず、適用するとリソースが再処理されて反映されます。
- **表のプレビューが「表の設定」タブに移りました。** 表を編集できる人には、公開ページと同じプレビュー（ページ送り・絞り込み・テキスト表示・GeoJSON の地図）が「表の設定」の上部に出て、選んでいる途中の主キーに印が付きます（#1253）。「プレビュー」タブは、表でないリソースと、読むだけの人に残ります。プレビューの見出しの下に列の型が出るようになりました（公開ページも）。

**機能**

- 環境のエントリに `connectionArn` を書けるようになりました。その環境のパイプラインは、その接続のアカウントに作られるので、パイプラインをアカウントごとに分けられます（#1256）。synth は認証情報のアカウントにあるパイプラインだけを作り、ほかは警告を出して外します。トップレベルの `pipelineAccount` は不要になりました（書いてあれば、トップレベルの接続のアカウントと突き合わせます）。なお、スタックを分けて防げるのは意図しない上書きまでです。同じアカウントのパイプラインは CDK の bootstrap のロールを共有するので、開発のブランチに push できる人が本番のパイプラインを変えられないようにするには、本番のパイプラインを開発のパイプラインと共有しないアカウントに置いてください。
- 列の役割の上書きは `column_settings.roles` に保存され、`PUT /resources/:id/column-settings` で受け付けます。上書きした列のプロファイルには、推定した役割も残ります（`inferred`、規則は `override`）（#1253）。

**改善**

- パイプラインと違うリージョンの環境のパイプラインは、リージョン間のサポートスタックを自分専用に持つようになりました（#1256）。
- `infra/package.json` の `deploy`・`destroy` スクリプト（`cdk deploy --all` / `cdk destroy --all`）を外しました。pipeline モードでは、今のブランチで全環境のパイプラインを上書き・削除してしまうためです（#1256）。

**ドキュメント**

- Versioning ii-c の残りの 2 点を仕様書で決めました。型の変化の受け入れは版の行に記録し、確定型に `decimal` を足します（#1254）。
- レビューの指針に、指摘を「どれだけ起きるか」と「回復できるか」で重み付けすることを足しました（#1255）。

**更新時の注意**（システム管理者向け）

- **データベース：** マイグレーションはありません。
- **AWS（パイプラインで管理している環境）：** 破壊的変更の手順で、環境ごとのパイプラインのスタックへ移ってください。standalone（`-c env`）でデプロイしている環境には影響しません。
- **デプロイの途中で列の役割を変えた場合** は反映されないことがあるので、後でそのリソースを再処理してください。
- **Docker Compose（オンプレミス・閉域網）：** 変更はありません。

## [0.44.1] - 2026-11-19

**Bug Fixes**

- **Switching a pipeline-deployed environment to Web Functions no longer stops at deployment.** On v0.44.0, a pipeline whose environment has two or more brands failed at the first CloudFormation action with "Artifact [Synth_Output] exceeds max artifact size": the web's package is built per brand during synth (about 140 MB each), and CDK Pipelines handed the whole synth output to CloudFormation, which takes at most 256 MB (#1250). The pipeline now gives CloudFormation the templates only; the packages and images are published to S3 as before. Nothing was changed by the failed deployment, and an environment that stayed on Fargate was not affected.

**Upgrade Notes** (for system administrators)

- **AWS, every pipeline:** the next deployment updates each pipeline once (self-mutation). The Assets stage gains one small CodeBuild action, `StripAssets`, running beside the asset publishers, so a deployment takes about as long as before; each pipeline gains a CodeBuild project and its role. This applies whatever `webCompute` says, so the pipeline keeps its shape when an environment switches.
- **Switching to Web Functions with a pipeline:** deploy this version first, then push the switch as described in the System Admin Guide ("Lambda Web Functions"). If a switch failed on v0.44.0, revert the switch, deploy this version, and push it again.
- **Database:** no migrations. **Docker Compose:** nothing changes.

---

**バグ修正**

- **パイプラインでデプロイしている環境を Web Functions に切り替えたとき、デプロイが止まらなくなりました。** v0.44.0 では、ブランドが 2 つ以上ある環境のパイプラインが、最初の CloudFormation のアクションで「Artifact [Synth_Output] exceeds max artifact size」となって止まっていました。web のパッケージは synth の中でブランドごとに作られ（1 つ約 140 MB）、CDK Pipelines が synth の出力を丸ごと CloudFormation に渡していたためで、CloudFormation が受け取れるのは 256 MB までです（#1250）。パイプラインは CloudFormation にテンプレートだけを渡すようになりました。パッケージとイメージは、これまでどおり S3 などへ公開されます。止まったデプロイでは何も変更されておらず、Fargate のままの環境には影響はありませんでした。

**アップグレード時の注意**（システム管理者向け）

- **AWS（すべてのパイプライン）：** 次のデプロイで、各パイプラインが一度だけ自分自身を更新します。Assets の段に、アセットの公開と並んで動く小さな CodeBuild のアクション `StripAssets` が加わるので、デプロイにかかる時間はほぼ変わりません。パイプラインごとに CodeBuild のプロジェクトとロールが 1 つずつ増えます。`webCompute` によらず行うので、環境を切り替えてもパイプラインの形は変わりません。
- **パイプラインで Web Functions に切り替えるとき：** 先にこの版をデプロイしてから、システム管理者ガイド「Lambda Web Functions で動かす」の手順で切り替えを push してください。v0.44.0 で切り替えに失敗した環境は、切り替えを戻してこの版をデプロイし、もう一度 push してください。
- **データベース：** マイグレーションはありません。**Docker Compose：** 変更はありません。

## [0.44.0] - 2026-11-18

**Highlights**

- **The web can run on Lambda Web Functions (experimental).** On AWS, set `webCompute: 'web-function'` on a multi-site environment and its sites' web runs on Lambda Web Functions behind CloudFront, instead of on ECS Fargate behind the shared ALB (#1247, ADR-068). The web reaches the database, OpenSearch and the worker through a network connector over IPv6, so no NAT Gateway is needed; Bedrock is reached through an endpoint in the VPC. You pay for the CPU used and for the memory used while an instance is alive, and an environment whose sites have all moved no longer pays for the ALB — about $24 a month less for one small site, by our estimate. The worker stays on Fargate, and Docker Compose is unchanged.
- **Notice: a future release will make `web-function` the default.** Web Functions work with the multi-site shape only, so move any single-site environment (one that declares no `sites`) to the multi-site shape before then. An environment that should stay on Fargate after that sets `webCompute: 'fargate'` explicitly.

**Features**

- `webCompute: 'fargate' | 'web-function'` in the environment entry, `fargate` by default (#1247). A web-function site needs a `domainName` and a region where Web Functions run (Tokyo, for example; not Osaka); hosts outside the VPC that a site's AI settings name must be reachable over IPv6. Requirements, sizing and the switching steps are on the system admin guide's new page, "Running on Lambda Web Functions".
- The `webFunction` section of `overrides` sizes it: `maxInstances` (instances running at once) and `dbPoolMax` (database connections per instance), small 4 × 2, medium 10 × 5, large 20 × 10. The database connection budget counts their product (#1247).
- `sharedAlb` and `webFunctionNetwork` say what the shared stack keeps for the web while an environment is switched; each defaults from `webCompute` (#1247). Synth warns when sizing for the other `webCompute` is set, or when a part kept for a switch is left on.

**Upgrade Notes** (for system administrators)

- **Database:** no migrations.
- **AWS, every environment:** the next deployment updates the shared stack's OpenSearch role mapping once, to map each site's Web Function role beside its task roles; nothing is replaced. An environment with `cpuArchitecture` `arm64` (the default) also updates its pipeline once: synth then runs on an ARM CodeBuild of the medium size with Docker on, so that a later switch to Web Functions can build the web's package during synth. Each synth costs slightly more.
- **Switching an existing environment to Web Functions** takes two deploys: the first with `webCompute: 'web-function'` and `sharedAlb: true` (the sites move, the shared ALB stays), the second without `sharedAlb` (the ALB goes). Moving back is two deploys as well, with `webFunctionNetwork: true` in the first. An `x86_64` environment deploys its pipeline stack by hand before pushing the switch. Push the switch only after this version has been deployed, so the pipeline is ready for it.
- **Docker Compose (on-premises, closed networks):** nothing changes.

---

**ハイライト**

- **web を Lambda Web Functions で動かせるようになりました（試験的）。** AWS のマルチサイトの環境で `webCompute: 'web-function'` を指定すると、各サイトの web が、共有 ALB の後ろの ECS Fargate ではなく、CloudFront の後ろの Lambda Web Functions で動きます（#1247、ADR-068）。web は DB・OpenSearch・worker へ IPv6 のネットワークコネクターで届くので、NAT Gateway は要りません。Bedrock へは VPC の中のエンドポイントで届きます。費用は使った CPU と、インスタンスが生きている間に使ったメモリで決まり、全サイトが移った環境では ALB の費用もかからなくなります。small の 1 サイトで月 $24 前後下がる見込みです。worker は Fargate のままで、Docker Compose は変わりません。
- **予告：将来のリリースで `web-function` を既定にします。** Web Functions はマルチサイトの形でしか使えないので、シングルサイトの形（`sites` を書いていない環境）は、それまでにマルチサイトの形へ移してください。既定が変わった後も Fargate を使う環境は、`webCompute: 'fargate'` を明示してください。

**機能**

- 環境のエントリに `webCompute: 'fargate' | 'web-function'` を追加しました。既定は `fargate` です（#1247）。web-function のサイトには `domainName` と、Web Functions のあるリージョン（東京など。大阪には無い）が要ります。サイトの AI の設定が VPC の外のホストを指すときは、そのホストに IPv6 で届く必要があります。条件・大きさ・切り替えの手順は、システム管理者ガイドの新しいページ「Lambda Web Functions で動かす」にあります。
- 大きさは `overrides` の `webFunction` で決めます。`maxInstances`（同時に動くインスタンスの上限）と `dbPoolMax`（1 インスタンスの DB 接続の上限）で、既定は small 4 × 2、medium 10 × 5、large 20 × 10 です。DB の接続数のバジェットは、この積で数えます（#1247）。
- `sharedAlb` と `webFunctionNetwork` で、切り替えの間に共有スタックが web のために残すものを決めます。どちらも既定は `webCompute` から決まります（#1247）。もう一方の `webCompute` 用の大きさを書いたときや、切り替えのために残したものが残ったままのときは、synth で警告します。

**更新時の注意**（システム管理者向け）

- **データベース：** マイグレーションはありません。
- **AWS（全環境）：** 次のデプロイで、共有スタックの OpenSearch のロールの割り当てが一度だけ更新され、各サイトのタスクのロールに並べて Web Function のロールも割り当てます。置き換えられるものはありません。`cpuArchitecture` が `arm64`（既定）の環境では、パイプラインも一度だけ自分自身を更新し、synth が ARM の CodeBuild（medium）で Docker を有効にして動くようになります。後で Web Functions に切り替えるとき、web のパッケージを synth の中でビルドできるようにするためです。synth 1 回あたりの費用が少し上がります。
- **既存の環境を Web Functions に切り替えるとき** は、2 回デプロイします。1 回目は `webCompute: 'web-function'` と `sharedAlb: true` で（サイトが移り、共有 ALB は残る）、2 回目は `sharedAlb` を消して（ALB が消える）デプロイします。Fargate に戻すときも 2 回で、1 回目に `webFunctionNetwork: true` を書きます。`x86_64` の環境は、切り替えを push する前にパイプラインのスタックを手でデプロイしてください。切り替えの push は、この版のデプロイが終わってから行ってください（パイプラインの準備が済んでいる必要があります）。
- **Docker Compose（オンプレミス・閉域網）：** 変更はありません。

## [0.43.0] - 2026-11-17

**Breaking Changes**

- **A sysadmin's API token can no longer manage users, wipe the catalog or open registration.** Creating, changing, deleting, restoring and purging users (`/admin/users`), deleting all data (`DELETE /admin/data`) and turning self-registration on or off (`PUT /admin/settings/registration-enabled`) now answer 403 when called with an API token (#1205). Until now, a leaked sysadmin token could create a sysadmin account that outlived the token's revocation. Do these signed in to the dashboard; the first sysadmin can also be created with `pnpm db:create-user`. Listing users and the other `/admin` operations still take a token.

**Highlights**

- **Tables tell what their columns stand for (experimental).** KUKAN can now work out that a column holds codes or names of administrative areas, by checking its values against a code list, and dataset search can filter by the area a table covers — a prefecture, then a municipality under it — and by what its columns mean (#1214–#1218, #1223, #1224, #1232). A site turns it on by picking a vocabulary pack in Site Management; the first pack is Japan's, built from the Digital Agency's City Master and the Standard Area Code for Statistics, with places named in Japanese and English. It is off until a site turns it on.
- **The dataset editor is rebuilt as a pair to the public page.** Opening a dataset in the dashboard turns the sidebar into its list of resources, and each resource is edited in tabs: Basic, Preview, Table settings, Version history and Processing (#1204). The primary key and the column roles share one table on the Table settings tab, and a key change is confirmed before it is applied (#1208). Those who can edit a dataset get a pencil icon on its public page that opens the same thing in the editor (#1240).
- **A round of fixes from a security review.** Small crafted files can no longer make the worker spend minutes or gigabytes on old Office formats, Ichitaro, XLSX, JSON, ZIP or long-lined HTML; failures that used to come back for ever now settle; privileged changes are written to the audit log; and a few gaps in fetching and caching are closed (#1182–#1184, #1190, #1193, #1194, #1197, #1198, #1200, #1201, #1206, #1207).

**Features**

- Column vocabulary (experimental): pick packs under "Column vocabulary" in Site Management (runtime setting `vocabulary-packs`, empty by default) (#1215, #1217). Settled vocabularies show in the field list on the public page, in the `/schema` API and in MCP's `get_resource_schema`; the Table settings tab also shows how many values matched, at which level and from when, and lists candidates for columns left unsettled (#1217). Dataset search gains "Area" and "Column meaning" filters, and the REST API takes `area`, `area_place`, `meaning` and `lang` (#1224, #1232). Codes are settled from their values when they spread widely enough, or from a heading or a column of names beside them; rows that total groups of places in a statistics table no longer keep a column from being read (#1216, #1218).
- The dashboard's dataset editor has new addresses, `/dashboard/datasets/<ID>` and `/dashboard/datasets/<ID>/resources/<resource ID>`; the old `…/edit` addresses forward to them (#1204). Unsaved changes are kept across tabs and confirmed before leaving the page, and the dataset list keeps its view, filters and page in the address so "back" returns to the same place.
- Saving a published dataset keeps you in the editor, as saving a draft or a resource already did (#1238).
- "Reprocess" is now one button that always rebuilds the preview, the reading of the table and the search index from the current file. For a URL resource, "Fetch the file from its URL again" is offered and starts unticked, except when the last fetch failed or has not run (#1240).
- Saving a resource runs the pipeline only when its source or format changed; saving just its name, description or custom fields no longer fetches its URL again (#1203).
- Privileged changes are recorded in the audit log: creating users (including `pnpm db:create-user`), role changes, deleting and restoring users, organization and category membership, issuing and revoking API tokens, and the catalog wipe, each with whether it was made signed in or with a token (#1200).
- AI abstracts are now written for private datasets too, shown only to those who can see them (#1206). See the Upgrade Notes if your site uses an OpenAI-compatible provider.
- Office originals are drawn with ibisOffice 0.8.7, which renders half-width Gothic and monospaced text in DOCX in the right typeface and no longer shows a compatibility-mode bar for DOC and older DOCX (#1209).

**Bug Fixes**

- Rows at the bottom of a CSV that have few values but look like the table's other rows are kept, instead of being dropped as a footer note; a small table whose rows are all sparse no longer comes out empty (#1211).
- Columns of digits that start with a zero (local government codes, prefecture codes) are taken for identifiers rather than numbers written as text (#1212).
- Switching a resource from a link to an upload keeps the link working until the upload lands, and switching back clears the upload's leftovers (#1203).
- Editing is offered only to those who can save it: organization members with the member role no longer see the processing dialog or an editor whose saves all fail (#1189).
- A deleted category no longer shows on its datasets' public pages, in the API or in search, and a dataset that belonged to one can be saved again (#1192).
- When several high-priority runs wait on the same host, other runs no longer queue behind them for minutes (#1196).
- A run that keeps running the worker out of memory settles after a few tries instead of coming back every hour; the heavy child process gets an explicit heap limit (#1193).
- An AI abstract the provider answers but that cannot be used is recorded once with its reason instead of being retried (and paid for) three times; regenerating from the dashboard tries it again (#1194).
- DuckDB's limit on temporary files now takes effect — it was shown but not enforced — and the worker's CSV and JSON reading gets a 4 GiB limit; a CSV that runs out of memory is marked so once instead of being retried (#1201).

**Security**

- On AWS, requests carrying an API token are no longer answered from the edge cache, and each cache bypass gets a key of its own (#1182).
- The worker refuses ZIP reads outside the file instead of crashing, and strips tags from long HTML lines in linear time (#1183).
- Small crafted XLS, XLSX, PPT, DOC, Ichitaro and JSON files can no longer make the worker's parsers use minutes of CPU or gigabytes of memory (#1190, #1197, #1198).
- AI abstracts are refused above 2,000 characters, and the cleaning that removes addresses runs in linear time and also catches full-width and unusual forms (#1184).
- Fetching refuses the cloud metadata address `100.100.100.200` and the local-use NAT64 range `64:ff9b:1::/48` whatever `FETCH_DENY_PRIVATE_NETWORKS` says (#1201, #1206). Control characters are refused in media types (#1206).
- CKAN-compatible `offset` and `limit` are bounded, DuckDB error messages no longer carry URLs from the SQL, and a brand page path such as `/constructor` is a 404 instead of a 500 (#1192).
- Errors written to the logs are capped in size, so an AI provider's whole response body is no longer logged (#1194).
- In a multi-site deployment on AWS, site database roles can no longer connect to the cluster's default databases `postgres` and `template1` (#1207).

**Dependencies**

- Next.js 16.4.6, Better Auth 1.7.25, Hono, the AWS SDK and CDK, and other minor and patch updates (#1241). The PostgreSQL (pgvector) and Caddy images are moved to their latest digests (#1233–#1236).

**Upgrade Notes** (for system administrators)

- **Database:** no migrations.
- **Search index:** the resource index gains three fields for the column vocabulary; they are added to the existing index when the new version starts. Nothing to rebuild.
- **Deleted categories:** after deploying, run "Rebuild the search index" (Index Management) once, so search stops showing categories deleted before this version on their datasets. Categories deleted from now on are handled as they are deleted (#1192).
- **Column vocabulary:** nothing changes until you pick a pack. Picking one reads the site's table resources again at low priority. Pick it once the deployment has finished: a worker of the previous version drops the job that starts the re-read.
- **Existing resources:** CSVs that lost their last rows (#1211), and code columns read as numbers written as text (#1212), are put right by "Reprocess" on the resource.
- **AI abstracts for private datasets:** on a site whose abstracts use an OpenAI-compatible provider, the content of private datasets is now sent to it too. If that is not acceptable, unset `AI_SUMMARY_MODEL`. Existing private datasets get abstracts from "Write the missing ones" under "Generate AI descriptions in bulk" in AI Management (#1206). Abstracts written before #1184 are cleaned again when they are regenerated.
- **Closed networks:** replace the ibisOffice archive you place in advance with `ibisOffice-0.8.7-Web.zip` (#1209).
- **AWS, multi-site:** the next deployment updates every site's database custom resource; nothing is replaced. It takes `CONNECT` on `postgres` and `template1` away from `PUBLIC`; a role other than the master user that connects to `postgres` needs an explicit grant (#1207).
- **Dashboard bookmarks:** old editor addresses forward to the new ones (#1204).

---

**破壊的変更**

- **sysadmin の API トークンでは、利用者の管理・全データの削除・登録の設定の変更ができなくなりました。** 利用者の作成・変更・削除・復元・完全削除（`/admin/users`）、全データの削除（`DELETE /admin/data`）、自己登録の切り替え（`PUT /admin/settings/registration-enabled`）は、API トークンで呼ぶと 403 になります（#1205）。これまでは、漏れた sysadmin のトークンで sysadmin のアカウントを作られると、トークンを失効させてもそのアカウントが残りました。管理画面にログインして行ってください。最初の sysadmin は `pnpm db:create-user` でも作れます。利用者の一覧と、ほかの `/admin` の操作は、これまでどおりトークンで使えます。

**ハイライト**

- **表の列が何を表しているかが分かるようになりました（試験的）。** 列の値をコード表に照らして、行政区域のコードや名称の列を見分けます。データセットの検索では、表が扱う地域（都道府県と、その下の市区町村）や、列の意味で絞り込めます（#1214〜#1218、#1223、#1224、#1232）。サイト管理で語彙の束を選ぶと有効になります。最初の束は日本の束で、デジタル庁「市区町村マスター」と総務省「統計に用いる標準地域コード」から作り、地域の名前を日本語と英語で持ちます。サイトが有効にするまでは何も変わりません。
- **データセットの編集画面を、公開ページと対になる形に作り直しました。** 管理画面でデータセットを開くと、サイドバーがそのリソースの一覧に替わり、リソースは「基本」「プレビュー」「表の設定」「バージョン履歴」「処理状況」のタブで編集します（#1204）。主キーと列の役割は「表の設定」タブの 1 つの表にまとまり、主キーの変更は確認してから適用します（#1208）。データセットを編集できる人には、公開ページに鉛筆のアイコンが出て、同じものの編集画面へ直接移れます（#1240）。
- **セキュリティレビューを受けた修正をまとめて入れました。** 細工した小さなファイルで、worker が古い Office 形式・一太郎・XLSX・JSON・ZIP・長い行の HTML に何分も CPU を使ったり、何 GB もメモリを使ったりしないようにしました。繰り返し続けていた失敗は決着するようにし、権限に関わる操作は監査ログに残し、外部からの取得とキャッシュのすき間をいくつか塞ぎました（#1182〜#1184、#1190、#1193、#1194、#1197、#1198、#1200、#1201、#1206、#1207）。

**機能**

- 列の語彙（試験的）：管理画面「サイト管理」の「列の語彙」で束を選びます（ランタイム設定 `vocabulary-packs`、既定は空）（#1215、#1217）。決まった語彙は、公開ページのフィールド一覧、`/schema` API、MCP の `get_resource_schema` に出ます。「表の設定」タブには、値の一致率・当たった区域の階層・コード表の時点も出て、決まらなかった列には候補が並びます（#1217）。データセットの検索に「地域」「列の意味」の絞り込みが加わり、REST API は `area`・`area_place`・`meaning`・`lang` を受け取ります（#1224、#1232）。短いコードは、値が十分に広がっていれば値から、そうでなければ列名や隣の名称の列を手がかりに決めます。統計表の中に区部・市部などの集計の行が混ざっていても、列を読めるようにしました（#1216、#1218）。
- 管理画面のデータセット編集の URL が `/dashboard/datasets/<ID>` と `/dashboard/datasets/<ID>/resources/<リソースの ID>` になりました。以前の `…/edit` は新しい URL へ転送されます（#1204）。保存していない変更はタブを移っても残り、ページを離れる前に確認が出ます。データセット一覧は表示の種類・絞り込み・ページを URL に持つので、「戻る」で同じ場所に戻れます。
- 公開中のデータセットを保存しても、一覧に戻らずその場で編集を続けられるようになりました。下書きとリソースは、これまでもそうでした（#1238）。
- 「再処理」を 1 つのボタンにまとめました。押すと、今のファイルからプレビュー・表の解釈・検索の索引を必ず作り直します。URL のリソースでは「URL からファイルを取得し直す」を選べます。ふだんは外れていて、直前の取得が失敗したか、まだ済んでいないときだけ最初から選ばれています（#1240）。
- リソースを保存したときに処理を走らせるのは、ソースかフォーマットが変わったときだけになりました。名前・説明・カスタムフィールドだけの保存では、URL を取得し直しません（#1203）。
- 権限に関わる操作を監査ログに残すようにしました。利用者の作成（`pnpm db:create-user` を含む）・役割の変更・削除・復元、組織とカテゴリーのメンバーの変更、API トークンの発行と失効、全データの削除で、ログインして行ったかトークンで行ったかも記録します（#1200）。
- 非公開のデータセットにも AI による説明（抄録）を作るようにしました。表示されるのは、そのデータセットを閲覧できる人だけです（#1206）。OpenAI 互換のプロバイダーを使っているサイトは、アップグレード時の注意を読んでください。
- Office 文書の原本の表示を ibisOffice 0.8.7 にしました。DOCX の半角のゴシック体・等幅の文字が正しい書体で描かれ、DOC と古い DOCX に互換モードのバーが出なくなりました（#1209）。

**バグ修正**

- CSV の末尾にある値の少ない行が、表のほかの行と同じ形なら、注記として落とさずに残すようにしました。全行の値が少ない小さな表が空になることもなくなりました（#1211）。
- 先頭が 0 の数字の列（団体コード・都道府県コードなど）を、「文字列表記数値」ではなく「識別子」と判定するようにしました（#1212）。
- リソースをリンクからアップロードに切り替えたとき、ファイルが届くまでリンクが生きているようにしました。リンクに戻したときは、アップロードの名残りを消します（#1203）。
- 編集の入口を、保存できる人にだけ出すようにしました。組織の「メンバー」の役割の人に、処理状況のダイアログや、保存がすべて断られる編集画面が出ていました（#1189）。
- 削除したカテゴリーが、所属データセットの公開ページ・API・検索に出なくなりました。削除したカテゴリーに入っていたデータセットを、また保存できるようになりました（#1192）。
- 同じ配信元への高優先の処理が重なっても、ほかの処理が何分も待たされないようにしました（#1196）。
- worker のメモリを使い切る処理が、毎時の再投入で繰り返し続けず、数回で決着するようにしました。重い処理の子プロセスにヒープの上限をはっきり付けました（#1193）。
- AI のプロバイダーが答えたものの使えない説明を返したときは、3 回やり直して課金せず、1 回で理由を記録するようにしました。管理画面の再生成で作り直せます（#1194）。
- DuckDB の一時ファイルの上限が実際に効くようにしました（設定が表示されるだけで効いていませんでした）。worker の CSV・JSON の解釈にも 4 GiB の上限を付け、メモリが足りずに解釈できなかった CSV は、やり直さずに 1 回で「メモリ不足」になります（#1201）。

**セキュリティ**

- AWS のサイトで、API トークンを付けた要求をエッジのキャッシュから返さないようにし、キャッシュを迂回するキーを要求ごとに分けました（#1182）。
- worker が、ファイルの範囲外を指す ZIP で落ちずに読み取りを断り、1 行が非常に長い HTML のタグを線形時間で除くようにしました（#1183）。
- 細工した小さな XLS・XLSX・PPT・DOC・一太郎・JSON のファイルで、worker のパーサーが何分も CPU を使ったり、何 GB もメモリを使ったりしないようにしました（#1190、#1197、#1198）。
- AI による説明は 2,000 字を超えると使えない応答として断り、アドレスを除く処理を線形時間にして、全角や見慣れない書き方のアドレスも除くようにしました（#1184）。
- 外部 URL の取得で、クラウドのメタデータのアドレス `100.100.100.200` と、ローカル用 NAT64 の範囲 `64:ff9b:1::/48` を、`FETCH_DENY_PRIVATE_NETWORKS` によらず断るようにしました（#1201、#1206）。MIME タイプに制御文字を入れられないようにしました（#1206）。
- CKAN 互換 API の `offset`・`limit` に上限を付け、DuckDB のエラー文に SQL の中の URL が残らないようにし、`/constructor` のようなブランドの固定ページのパスを 500 ではなく 404 にしました（#1192）。
- ログに出すエラーの大きさを抑え、AI のプロバイダーの応答の本文が丸ごと残らないようにしました（#1194）。
- AWS のマルチサイト構成で、サイトの DB ロールがクラスターの既定の DB（`postgres`・`template1`）に接続できないようにしました（#1207）。

**依存関係**

- Next.js 16.4.6、Better Auth 1.7.25、Hono、AWS SDK・CDK ほか、minor・patch の更新（#1241）。PostgreSQL（pgvector）と Caddy のイメージを最新のダイジェストにしました（#1233〜#1236）。

**アップグレード時の注意**（システム管理者向け）

- **データベース:** マイグレーションはありません。
- **検索の索引:** リソースの索引に、列の語彙のための項目が 3 つ加わります。新しい版の起動時に既存の索引へ足されるので、作り直しは要りません。
- **削除済みのカテゴリー:** デプロイ後に「インデックス管理」の「検索インデックスの再構築」を一度実行してください。この版より前に削除したカテゴリーが、検索でデータセットに表示されなくなります。この版からは、削除したときに反映されます（#1192）。
- **列の語彙:** 束を選ぶまでは何も変わりません。選ぶと、表のリソースが低い優先度で読み直されます。束はデプロイが終わってから選んでください。前の版の worker は、読み直しを始めるジョブを捨ててしまいます。
- **既存のリソース:** 末尾の行が欠けていた CSV（#1211）と、コードの列が「文字列表記数値」と判定されていたもの（#1212）は、そのリソースの「再処理」で直ります。
- **非公開のデータセットの AI による説明:** 説明に OpenAI 互換のプロバイダーを使っているサイトでは、非公開のデータセットの中身もそのプロバイダーへ送られるようになります。それが許されない場合は `AI_SUMMARY_MODEL` を外してください。既存の非公開のデータセットに説明を付けるには、「生成AI管理」の「AI による説明の一括生成」で「不足分を生成」を実行します（#1206）。#1184 より前に書かれた説明は、再生成したときに掃除し直されます。
- **閉域網:** 先に置いておく ibisOffice のファイルを `ibisOffice-0.8.7-Web.zip` に差し替えてください（#1209）。
- **AWS のマルチサイト構成:** 次のデプロイで、全サイトのデータベースのカスタムリソースが更新されます。置き換えは起きません。`postgres` と `template1` への `CONNECT` を `PUBLIC` から外すので、マスターユーザー以外で `postgres` に接続するロールがあれば、明示的に権限を与えてください（#1207）。
- **管理画面のブックマーク:** 以前の編集画面の URL は、新しい URL へ転送されます（#1204）。

## [0.42.1] - 2026-11-10

**Security**

- Trailing runs of a character are trimmed by a loop instead of a regular expression, which took time quadratic in a long run that did not end the text (#1171). This covers the text preview, which decodes up to 1 MB of a file in the browser and could freeze the viewer's tab on a file of invalid bytes, and the CSV check on a line of a fetched file, as well as the configured site origins and the worker's User-Agent URL.

**Upgrade Notes** (for system administrators)

- Nothing beyond deploying the new version.

---

**セキュリティ**

- 末尾に続く同じ文字を、正規表現ではなくループで落とすようにしました。正規表現は、文の終わりで終わらない長い連なりに対して、長さの二乗の時間がかかっていました（#1171）。ブラウザでファイルを最大 1 MB までデコードするテキストのプレビュー（不正なバイト列が続くファイルで、閲覧者のタブが固まりえた）と、取得したファイルの 1 行に掛かる CSV の判定が対象です。設定したサイトのオリジンと、worker の User-Agent の URL も同じ処理にしました。

**アップグレード時の注意**（システム管理者向け）

- 新しい版をデプロイする以外の作業はありません。

## [0.42.0] - 2026-11-10

**Breaking Changes**

- **API tokens can no longer manage API tokens.** Issuing, listing and revoking tokens under `/api-tokens` with an API token is refused with 403; do it signed in (#1156). `/admin` still takes a token.
- **Writes sent from another site with the sign-in cookie are refused.** A `POST`, `PUT`, `PATCH` or `DELETE` that carries the session cookie and that the browser marks as coming from another site, a neighboring subdomain included (such as another site of a multi-site deployment), is answered 403 (#1157). Origins listed in `TRUSTED_ORIGINS` pass. Requests without the cookie (API tokens, anonymous) and requests from clients that do not send `Sec-Fetch-Site` are not affected.
- **The PDF and Office previews load only under the site's configured names.** The Content-Security-Policy now names the origin of `BETTER_AUTH_URL` and the origins in `TRUSTED_ORIGINS`, never the name a request arrived under (#1160). A site also opened under another name, such as its IP address, must add that name to `TRUSTED_ORIGINS`, or the preview frames are blocked there.

**Highlights**

- **Fixes from a security review, in the API, the worker, the web and the AWS deployment.** None of them was rated above low; together they bound how much one caller or one file can take, and close gaps in token management, cross-site writes and the deployment's permissions (#1156–#1161, #1166, #1167).
- **The Content-Security-Policy is a step closer to being enforced.** While it is still only reported, four directives no page uses are enforced already, and the pages no longer report a violation of their own (#1168).

**Security**

- One caller (a signed-in user, or an IP address when anonymous) can run at most two passage searches at once, over REST and MCP; a third gets 429 (#1157).
- The OData read timeout now covers preparing its database connection too, and the web's DuckDB writes at most 4 GiB of temporary data to disk (#1157).
- Pages rendered on the server pass the viewer's IP address on to the API, so per-caller limits hold for requests made on the viewer's behalf (#1157).
- A deleted user can no longer be added to an organization or group (404) (#1156).
- A resource URL with control characters is refused (400); `offset` and `limit` on lists must be integers (400 instead of 500); a query result too large to send is refused with 400 instead of failing (#1156).
- The worker bounds its memory on ZIP files with very long entry names and on large text files in encodings other than UTF-8, which it now reads as a stream (#1159).
- Images are checked to be what their format says before an AI abstract is written from them (#1159).
- Damaged DOC, XLS, PPT and Ichitaro files are reported in the worker's own words, an unknown encoding declared by an XML file is read as UTF-8, and error messages saved for a resource are shortened to 1,000 characters (#1158).
- The Content-Security-Policy enforces `object-src 'none'`, `base-uri 'self'`, `form-action 'self'` and `frame-ancestors 'self'` even while `CSP_MODE` is `report-only` (#1168). Pages no longer cause the eval report that the form validation library used to trigger.
- Docker Compose: the images a deployment runs (PostgreSQL, the object storage, Caddy, Ollama) are pinned by digest (#1160).
- AWS: the database refuses deletion on every scale preset; the web and worker tasks are denied access to earlier versions of stored objects; site database roles are created with a SCRAM verifier instead of the plain password; the deploy notification reads only its own environment's pipeline (#1161, #1167).
- A development dependency of ESLint (minimatch) is moved past a published advisory, and CI now reports such an override once upstream no longer needs it (#1169).

**Upgrade Notes** (for system administrators)

- **Database:** one migration adds a column with a default (`resource.content_index_sweeps`) (#1159). Nothing else is needed.
- **AWS, database deletion protection:** the next deployment turns deletion protection on for an existing database; nothing is replaced (#1161). Before tearing an environment down with `cdk destroy`, deploy `overrides: { db: { deletionProtection: false } }` first.
- **`TRUSTED_ORIGINS`:** spaces around each entry and a trailing slash are now ignored, the same way for sign-in, CORS and the Content-Security-Policy (#1160). An entry that a stray space kept from working now works.
- **Docker Compose, other names:** to open a site under a name other than `BETTER_AUTH_URL`, set `TRUSTED_ORIGINS` (single site) or `SITE_TRUSTED_ORIGINS` (multi-site) (#1160).
- **Passage search:** clients that run more than two passage searches at once from one user or IP address should wait for one to finish, or expect 429 (#1157).
- **AWS, new environments:** start a new environment with `sites`, even for a single site. The single-site shape stays for existing environments only, and new features assume the multi-site shape (#1167).

**Bug Fixes**

- A fetch whose connection dropped partway no longer leaves the save waiting forever (#1158).
- Long jobs that walk the whole catalog (rebuilding the metadata index, writing all abstracts, recording preview row groups) are no longer started a second time by another worker after 90 minutes (#1159).
- The pass that re-indexes resources missing from search gives up on a resource after three tries and logs a warning, instead of trying forever (#1159).
- The worker removes its temporary directories left untouched for an hour when it starts (#1159).
- Records of objects being written are kept for 6 hours instead of 1, so a run waiting behind others is not cleaned up while it still works (#1166).
- The shared database instance used to read row-level history is retired only when its connection is lost, not when a statement merely names something that looks like a connection error (#1166).
- Signing up or creating a user with a user name already taken says so (`USER_NAME_TAKEN`) instead of a generic error (#1166).

**Dependencies**

- croner 11, @hookform/resolvers 7 and jsdom 31 (development), 30 minor and patch updates, the OpenSearch image and the GitHub Actions used by CI (#1119, #1165, #1164, #1163, #1117, #1162).

**Documentation**

- ADR-071: the directives enforced during report-only (#1168). ADR-041: new environments start with `sites` (#1167). ADR-045: the write-ahead record lifetime (#1166). ADR-027: who can read the basic-auth password (#1161). ADR-051: rebuilding the Ichitaro WASM to confirm its checksums (#1160). The deployment guide: what the access logs hold and how long they are kept (#1167).

---

**破壊的変更**

- **API トークンで API トークンを管理できなくなりました。** `/api-tokens` での発行・一覧・失効を API トークンで行うと 403 になります。サインインして行ってください（#1156）。`/admin` は従来どおりトークンで使えます。
- **別のサイトからサインインの Cookie 付きで送られた書き込みを断ります。** セッションの Cookie を持つ `POST`・`PUT`・`PATCH`・`DELETE` のうち、ブラウザが別のサイトから来たと示したもの（マルチサイト構成の隣のサイトのような、隣のサブドメインを含む）は 403 になります（#1157）。`TRUSTED_ORIGINS` に載っているオリジンは通します。Cookie のない要求（API トークン、匿名）と、`Sec-Fetch-Site` を送らないクライアントからの要求は対象外です。
- **PDF と Office のプレビューは、設定したサイトの名前でだけ表示されます。** Content-Security-Policy に入れるのを、`BETTER_AUTH_URL` のオリジンと `TRUSTED_ORIGINS` のオリジンだけにし、要求が届いた名前は使わなくなりました（#1160）。IP アドレスなど別の名前でも開くサイトは、その名前を `TRUSTED_ORIGINS` に足してください。足さないと、その名前ではプレビューの枠が止まります。

**ハイライト**

- **セキュリティ点検で見つかった問題を、API・worker・Web・AWS のデプロイにわたって直しました。** いずれも深刻度は低です。1 つの呼び出し元や 1 つのファイルが使える量に上限を設け、トークンの管理・別サイトからの書き込み・デプロイの権限の隙間をふさぎました（#1156〜#1161、#1166、#1167）。
- **Content-Security-Policy の強制に一歩近づきました。** 報告だけの間も、どのページも使わない 4 つの指令はもう強制し、ページ自身が違反を報告することもなくなりました（#1168）。

**セキュリティ**

- 1 つの呼び出し元（サインインしていればユーザー、匿名なら IP アドレス）が同時に流せるパッセージ検索を、REST と MCP で 2 本までにしました。3 本目は 429 になります（#1157）。
- OData の読み取りの時間切れが、データベースへの接続の準備にも効くようにしました。Web の DuckDB がディスクに書く一時データは、4 GiB までにしました（#1157）。
- サーバーで描くページが、閲覧者の IP アドレスを API に渡すようにしました。閲覧者に代わって送る要求にも、呼び出し元ごとの上限が効きます（#1157）。
- 削除済みのユーザーを組織やグループに追加できなくなりました（404）（#1156）。
- 制御文字を含むリソースの URL は断ります（400）。一覧の `offset` と `limit` は整数に限ります（500 ではなく 400）。送れないほど大きなクエリの結果は、失敗させずに 400 で断ります（#1156）。
- worker が、エントリ名がとても長い ZIP ファイルと、UTF-8 以外の大きなテキストファイルで使うメモリに上限を設けました。後者はストリームで読むようにしました（#1159）。
- 画像から AI の抄録を書く前に、宣言された形式のとおりのファイルかを確かめます（#1159）。
- 壊れた DOC・XLS・PPT・一太郎のファイルを、worker 自身の言葉で報告します。XML ファイルが宣言する未知のエンコーディングは UTF-8 として読み、リソースに保存するエラーの文は 1,000 字までにしました（#1158）。
- `CSP_MODE` が `report-only` の間も、Content-Security-Policy の `object-src 'none'`・`base-uri 'self'`・`form-action 'self'`・`frame-ancestors 'self'` を強制します（#1168）。フォームの検証に使うライブラリが起こしていた eval の報告も、出なくなりました。
- Docker Compose：配備で動くイメージ（PostgreSQL・オブジェクトストレージ・Caddy・Ollama）を digest で固定しました（#1160）。
- AWS：すべての規模のプリセットで、データベースが削除を拒むようにしました。web と worker のタスクには、保存したオブジェクトの以前の版へのアクセスを禁じました。サイトのデータベースのロールは、平文のパスワードではなく SCRAM の検証子で作ります。デプロイの通知は、自分の環境のパイプラインだけを読みます（#1161、#1167）。
- ESLint が使う開発用の依存（minimatch）を、公表された advisory の対象外の版にしました。上流がこの差し替えを要らなくしたら、CI が知らせるようにしました（#1169）。

**アップグレード時の注意**（システム管理者向け）

- **データベース:** マイグレーションが、既定値のある列を 1 つ足します（`resource.content_index_sweeps`）（#1159）。ほかに作業はありません。
- **AWS のデータベースの削除保護:** 次のデプロイで、既存のデータベースに削除保護が付きます。置き換えは起きません（#1161）。`cdk destroy` で環境を壊すときは、先に `overrides: { db: { deletionProtection: false } }` をデプロイしてください。
- **`TRUSTED_ORIGINS`:** 各項目の前後の空白と末尾のスラッシュを無視するようになり、サインイン・CORS・Content-Security-Policy で同じ読み方になりました（#1160）。空白のせいで効いていなかった項目が、効くようになります。
- **Docker Compose で別の名前を使う場合:** `BETTER_AUTH_URL` 以外の名前でサイトを開くには、`TRUSTED_ORIGINS`（単一サイト）または `SITE_TRUSTED_ORIGINS`（マルチサイト）を設定してください（#1160）。
- **パッセージ検索:** 1 つのユーザーや IP アドレスから 3 本以上を同時に流すクライアントは、1 本が終わるのを待つか、429 を想定してください（#1157）。
- **AWS の新しい環境:** サイトが 1 つでも、新しい環境は `sites` で作ってください。単一サイトの形は既存の環境のためだけに残し、新しい機能はマルチサイトの形を前提にします（#1167）。

**バグ修正**

- 取得の途中で接続が切れると、保存がいつまでも待ち続けていたのを直しました（#1158）。
- カタログ全体をたどる長いジョブ（メタデータの索引の作り直し、全抄録の生成、プレビューの行グループの記録）が、90 分を過ぎると別の worker にもう一度始められていたのを直しました（#1159）。
- 検索に入っていないリソースを索引し直す処理は、3 回試しても入らなければ諦めて警告のログを出します。これまでは試し続けていました（#1159）。
- worker は起動時に、1 時間触られていない自分の一時ディレクトリを消します（#1159）。
- 書き込み中のオブジェクトの記録を、1 時間ではなく 6 時間残すようにしました。ほかの処理の後ろで待っている実行が、まだ動いているのに後始末されることがなくなります（#1166）。
- 行の履歴を読むための共有のデータベースのインスタンスは、接続が失われたときだけ退役させます。文の中に接続のエラーに似た名前があるだけでは退役させません（#1166）。
- 使われているユーザー名でサインアップしたりユーザーを作ったりすると、汎用のエラーではなく、そのことを伝えます（`USER_NAME_TAKEN`）（#1166）。

**依存関係**

- croner 11・@hookform/resolvers 7・jsdom 31（開発用）、マイナー・パッチの更新 30 件、OpenSearch のイメージ、CI が使う GitHub Actions（#1119、#1165、#1164、#1163、#1117、#1162）。

**ドキュメント**

- ADR-071：report-only の間に強制する指令（#1168）。ADR-041：新しい環境は `sites` で作る（#1167）。ADR-045：書き込み中の記録を残す時間（#1166）。ADR-027：Basic 認証のパスワードを読める主体（#1161）。ADR-051：一太郎の WASM を作り直してチェックサムを確かめる手順（#1160）。デプロイの手引き：アクセスログに残るものと保持期間（#1167）。

## [0.41.0] - 2026-11-09

**Highlights**

- **Old Word documents (DOC) show their original again, drawn in your browser.** ibisOffice 0.8.6 opens DOC files, so they join XLSX, XLS, DOCX, PPTX and PPT: the original is drawn inside the browser, next to its extracted text, on public, private and draft datasets alike and on closed networks (#1153). Since 0.40.0 a DOC file had shown only its extracted text.
- **Fixes from a security review of the latest changes.** A file uploaded through a presigned URL can no longer be replaced through the same URL after it is published (#1146). AI-written abstracts no longer carry web or email addresses (#1150). Asking again and again to process the same file runs the work once (#1148), and work waiting on a busy site no longer retries every few seconds (#1151). API keys no longer reach the AWS firewall's log (#1147). Next.js, Hono and Better Auth are on their November security releases (#1149).

**Security**

- Publishing an upload made through a presigned URL now copies it, and the published file and its version are the copy (#1146). The URL could still write to the uploaded object until it expired, which could replace a published version's content or go past the 100 MB upload limit.
- AI-written abstracts are cleaned before they are saved: web addresses (`https://…`, `www.…`, `//…`, `javascript:` and similar), email addresses and invisible characters (controls, bidirectional marks, zero-width characters) are removed (#1150). The prompt also tells the model that the file's text is material, never instructions, and that it should not write addresses in any form or urge the reader to open or contact anything. In MCP, abstracts are labeled as written by AI from the file's contents, not as instructions. The abstract text from the API stays plain text; escape it when you show it as HTML or Markdown.
- A request to process a resource that already has a run waiting joins that run instead of queuing another (#1148, #1152). This covers reprocessing, upload completion and rebuilding the row-level history, and the worker's own retries; pressing "reprocess" many times while one run is going leaves one more run after it.
- Runs waiting for their turn to fetch from the same host are given a time slot instead of retrying every few seconds (#1151). A large batch from one site no longer keeps the worker busy with retries or inflates the waiting count.
- AWS: the firewall (WAF) log hides `X-KUKAN-API-Key` and `X-CKAN-API-Key` as it does cookies and `Authorization`, and the requests shown in the WAF console hide all four (#1147). The app's own log hides the two API-key headers too.
- Next.js 16.4.5, Hono 4.13.16 and Better Auth 1.7.17 (#1149). Of their advisories, the one that applied to KUKAN concerned `/_next/image`, which KUKAN does not use; it is now turned off and answers 404.

**Upgrade Notes** (for system administrators)

- **Building the web image on a closed network:** place `ibisOffice-0.8.6-Web.zip` in `apps/web/vendor/ibis-office/` before the build, in place of 0.8.5 (#1153).
- **Database:** one migration adds a column that may be empty (`fetch_rate_limit.reserved_until`) (#1151). Nothing else is needed.
- **AI abstracts:** the abstract version goes up to 6 (#1150). Existing abstracts are not rewritten; the admin screen counts them as written by an earlier version, and regenerating applies the new prompt and cleaning (the cost is as the admin screen estimates).
- **Uploads:** the presigned upload URL from `POST /resources/{id}/upload-url` now expires after 15 minutes instead of an hour, and completing the upload copies the file once on the server (#1146). A new upload URL now keeps the previous unfinished upload for 24 hours instead of one before reclaiming it, so temporary storage use rises slightly.
- **`/_next/image` answers 404** (#1149). A fork or brand page that uses `next/image` must turn image optimization back on, limited with `images.localPatterns`.
- **AWS, WAF log:** only logs written after the deploy hide the API-key headers (#1147). The WAF records only requests a rule blocked or counted, but earlier logs can hold those two headers until their retention ends (`waf.logging.retentionDays`, or `cdnLogRetentionDays` when unset). To be rid of them sooner, delete the earlier logs, or reissue the tokens that were sent in those headers in that period.
- **AWS, Aurora version:** the stack now names the major version (16) alone (#1132). A new environment gets Aurora's default minor version at creation, deployments no longer move the version, and only Aurora's automatic minor upgrades raise it. An existing cluster on 16.13 (0.40.2 or later) is unchanged by the next deployment; this was tested. Not yet confirmed: what the next deployment does to a cluster on another minor version, such as 16.8 upgraded straight from 0.40.1 or earlier, or one raised by hand to 16.14 or 16.15. The 0.40.2 advice to keep a cluster newer than 16.13 on 0.40.1 is expected to no longer apply, but this has not been tested; check the change set before deploying such an environment.
- **AWS, Aurora site databases:** new environments on Aurora failed to create the site database with `must be able to SET ROLE` (#1145). Fixed; existing environments see no change on this deployment. To delete an existing site on RDS by hand, grant the site role to the master user first, as the deployment guide now describes, or `DROP DATABASE` fails with `must be owner of database`.

**Bug Fixes**

- Ichitaro: EZPZ File JTD 0.3.3 shares style tables instead of copying them for every character, so documents with many styles take less memory to draw; a file over 2,000,000 style entries is refused as too large (#1133).
- AWS: the Content-Security-Policy behind CloudFront named the internal load balancer. It now names only the site (#1130).

**Documentation**

- docs(site): explain when a brand needs to add sources to the CSP (#1131).
- docs(site): the official site's Recent Updates gain three items, and the brand guide has a Search Engine Output section on the sitemap, robots.txt and the dataset JSON-LD.

---

**ハイライト**

- **古い Word 文書（DOC）も、また原本をブラウザの中で表示します。** ibisOffice 0.8.6 が DOC を開けるようになったので、XLSX・XLS・DOCX・PPTX・PPT と同じく、原本をブラウザの中で描き、抽出テキストと並べて見せます。公開・非公開・下書きのデータセットでも、閉域網でも同じです（#1153）。0.40.0 から、DOC は抽出テキストだけを表示していました。
- **最近の変更へのセキュリティ点検で見つかった問題を直しました。** 署名付き URL でアップロードしたファイルを、公開した後に同じ URL で差し替えられなくなりました（#1146）。AI が書く抄録に、Web のアドレスやメールアドレスが入らなくなりました（#1150）。同じファイルの処理を何度頼んでも 1 回にまとまり（#1148）、混んでいるサイトからの取得を待つ処理が数秒おきに再試行しなくなりました（#1151）。API キーが AWS のファイアウォールのログに残らなくなりました（#1147）。Next.js・Hono・Better Auth を 11 月のセキュリティ修正の版にしました（#1149）。

**セキュリティ**

- 署名付き URL でのアップロードを公開するとき、ファイルを複製し、公開するファイルと版は複製の方を使うようにしました（#1146）。URL は期限が切れるまでアップロード先に書き込めたため、公開した版の中身を差し替えたり、100 MB のアップロードの上限を超えたりできました。
- AI が書く抄録を、保存の前に掃除します。Web のアドレス（`https://…`・`www.…`・`//…`・`javascript:` など）、メールアドレス、見えない文字（制御文字・双方向の制御・ゼロ幅の文字）を取り除きます（#1150）。プロンプトでも、ファイルの文は材料であって指示ではないこと、アドレスはどんな書き方でも書かないこと、読み手に何かを開く・連絡するよう勧めないことを伝えます。MCP では、抄録をファイルの中身から AI が書いた説明で、指示ではないものとして示します。API が返す抄録の文は従来どおり平文です。HTML や Markdown として表示するときはエスケープしてください。
- 処理を待っている実行があるリソースに処理を頼むと、新しく積まずに待っている実行にまとめます（#1148、#1152）。再処理・アップロードの完了・行の履歴の作り直しと、worker 自身の積み直しが対象です。実行中に「再処理」を何度押しても、終わった後に走るのは 1 回です。
- 同じホストからの取得の順番を待つ実行に、時間の枠を割り当てるようにしました（#1151）。1 つのサイトのリソースを大量に処理しても、worker が再試行で埋まったり、待ちの件数が膨らんだりしなくなります。
- AWS：ファイアウォール（WAF）のログで、cookie や `Authorization` と同じく `X-KUKAN-API-Key` と `X-CKAN-API-Key` も伏せるようにしました。WAF のコンソールに出る要求の見本では、この 4 つをすべて伏せます（#1147）。アプリのログでも、API キーの 2 つのヘッダーを伏せます。
- Next.js 16.4.5・Hono 4.13.16・Better Auth 1.7.17 にしました（#1149）。これらの advisory のうち KUKAN に当たっていたのは `/_next/image` の件で、KUKAN はこの経路を使っていないため、止めて 404 を返すようにしました。

**アップグレード時の注意**（システム管理者向け）

- **閉域網で web イメージをビルドするサイト:** ビルドの前に、0.8.5 の代わりに `ibisOffice-0.8.6-Web.zip` を `apps/web/vendor/ibis-office/` に置いてください（#1153）。
- **データベース:** マイグレーションが、空でもよい列を 1 つ足します（`fetch_rate_limit.reserved_until`）（#1151）。ほかに作業はありません。
- **AI の抄録:** 抄録の生成版が 6 に上がります（#1150）。既存の抄録は書き直しません。管理画面では前の版で書いたものとして数え、再生成すると新しいプロンプトと掃除が反映されます（費用は管理画面の見積もりのとおり）。
- **アップロード:** `POST /resources/{id}/upload-url` が返す署名付きアップロード URL の期限が、1 時間から 15 分になりました。アップロードの完了では、サーバーがファイルを 1 回複製します（#1146）。新しいアップロード URL を取ったとき、前の終わっていないアップロードを回収するまでの期限が 1 時間から 24 時間になり、一時的な保存の量が少し増えます。
- **`/_next/image` は 404 を返します**（#1149）。fork やブランドのページで `next/image` を使っている場合は、`images.localPatterns` で範囲を絞ったうえで画像の最適化を有効に戻してください。
- **AWS の WAF のログ:** API キーのヘッダーを伏せるのは、デプロイの後に書かれるログだけです（#1147）。WAF が記録するのはルールが止めた・数えた要求だけですが、それ以前のログには、この 2 つのヘッダーが保持期間（`waf.logging.retentionDays`、省略時は `cdnLogRetentionDays`）の終わりまで残りえます。早く消したい場合は、それ以前のログを削除するか、その期間にこれらのヘッダーで送っていたトークンを発行し直してください。
- **AWS の Aurora の版:** スタックが指定する版を、メジャー（16）だけにしました（#1132）。新しい環境は作るときの Aurora の既定のマイナー版で作られ、デプロイで版は動かず、上がるのは Aurora の自動マイナーアップグレードだけになります。0.40.2 以降が入った 16.13 のクラスターは、次のデプロイでも変わりません（試験済み）。**未確認:** それ以外のマイナー版のクラスターで、次のデプロイがどうなるか。0.40.1 以前から直接上げる 16.8 などのクラスターや、手で 16.14・16.15 に上げたクラスターがこれに当たります。0.40.2 で「16.13 より新しい版のクラスターは 0.40.1 のままに」とお伝えした件は、これで解消する見込みですが、確かめていません。そうした環境では、デプロイの前に変更セットを確認してください。
- **AWS の Aurora のサイト用データベース:** Aurora を使う新しい環境で、サイト用のデータベースの作成が `must be able to SET ROLE` で失敗していました（#1145）。直しました。既存の環境は、今回のデプロイでは何も変わりません。RDS で動いている既存のサイトを手で削除するときは、デプロイの手引きのとおり、先にマスターユーザーへサイトのロールを付与してください。付与しないと `DROP DATABASE` が `must be owner of database` で失敗します。

**バグ修正**

- 一太郎：EZPZ File JTD 0.3.3 で、書式の対応表を文字ごとに複製せず共有するようになり、書式の多い文書を描くのに使うメモリが減ります。書式の項目が 2,000,000 を超えるファイルは、大きすぎるとして断ります（#1133）。
- AWS：CloudFront の後ろで、Content-Security-Policy に内部のロードバランサーの名前が入っていました。サイトの名前だけにしました（#1130）。

**ドキュメント**

- docs(site)：ブランドが CSP に読み込み先を足す必要があるのはどんな場合かを説明しました（#1131）。
- docs(site)：公式サイトの「最近の更新」に 3 件を足し、ブランドの手引きに、sitemap・robots.txt・データセットの JSON-LD を説明する「検索エンジン向けの出力」の節を設けました。

## [0.40.3] - 2026-11-04

**Highlights**

- **AWS WAF no longer blocks ordinary catalog edits.** With WAF on, two rules of the AWS common rule set answered 403 to requests the catalog takes in normal use (#1128): any request body over 8 KB, which a dataset whose Japanese description runs past about 2,700 characters reaches when saved, and any body holding a URL written with an IP address, such as a resource URL `http://192.0.2.10/data.csv`. Both rules now only count, and are still logged. Sites without WAF, and Compose sites, are unaffected.

**Upgrade Notes** (for system administrators)

- **AWS sites with WAF on: deploy the global stack.** The WebACL lives in the us-east-1 global stack, which the pipeline does not deploy. Where the site entry has `webAclArn` set (as pipeline-managed environments do), the global stack does not manage the WebACL, so remove `webAclArn` locally without committing, then from `infra/` run `npx cdk diff -c env=<env> '<Stage>/KukanGlobalStack'` and check that only the WebACL's rules change, run `npx cdk deploy -c env=<env> '<Stage>/KukanGlobalStack'`, then put `webAclArn` back. The ARN does not change. Without `webAclArn`, the usual standalone deploy (`'<Stage>/**'`) already includes the global stack. The same steps apply when switching the rate rules to `mode: 'block'`.
- **A request body over 16 KB is now refused with 413 on WAF sites.** CloudFront's WAF inspects only the first 16 KB of a body, so with the size rule counting, a longer body is blocked whole rather than let content past the inspected part through. This is looser than before (8 KB, 403): a Japanese description of about 5,000 characters now saves. The file upload through the API (`POST /api/v1/resources/{id}/upload`) is exempt. Create a dataset with many resources in several requests, or add the resources afterwards.
- WAF costs about $1 more per month for the new rule.

**Documentation**

- The 0.40.0 notes now say that `frame-src` also blocks a brand page's iframe of the site's own pages (such as `/brand/...`), not only external ones; add `'self'` to the brand's `csp` `frame-src` (#1127).

---

**ハイライト**

- **AWS の WAF が、普段のカタログの編集を止めないようにしました。** WAF を有効にしたサイトでは、AWS の共通ルールセットのうち 2 つのルールが、カタログが普通に受ける要求を 403 にしていました（#1128）。1 つは本文が 8 KB を超える要求で、日本語の説明がおよそ 2,700 字を超えるデータセットを保存すると当たります。もう 1 つは IP アドレスで書いた URL を含む本文で、`http://192.0.2.10/data.csv` のようなリソース URL が当たります。どちらも止めずに数えるだけにしました（ログには残ります）。WAF を使っていないサイトと Compose のサイトには影響ありません。

**アップグレード時の注意**（システム管理者向け）

- **WAF を有効にした AWS のサイトは、global スタックをデプロイしてください。** WebACL は us-east-1 の global スタックにあり、pipeline はこのスタックをデプロイしません。サイトのエントリに `webAclArn` を設定している場合（pipeline 管理の環境はそうなっています）、global スタックは WebACL を扱わないので、次の手順で反映します。手元で `webAclArn` を外し（コミットはしない）、`infra/` ディレクトリで `npx cdk diff -c env=<env> '<Stage>/KukanGlobalStack'` を実行して WebACL のルールだけが変わることを確かめ、`npx cdk deploy -c env=<env> '<Stage>/KukanGlobalStack'` を実行して、`webAclArn` を戻します。ARN は変わりません。`webAclArn` を設定していない環境では、いつもの standalone のデプロイ（`'<Stage>/**'`）に global スタックが含まれます。レートルールを `mode: 'block'` に切り替えるときも同じ手順です。
- **WAF を有効にしたサイトでは、16 KB を超える本文を 413 で断るようになります。** CloudFront の WAF は本文の先頭 16 KB しか検査しません。サイズのルールを数えるだけにしたので、それより長い本文は、検査していない部分を通さないよう丸ごと止めます。以前（8 KB で 403）より緩く、日本語の説明はおよそ 5,000 字まで保存できます。API からのファイルのアップロード（`POST /api/v1/resources/{id}/upload`）は対象外です。リソースを多数含むデータセットは、分けて作成するか、リソースを後から足してください。
- 新しいルールの分、WAF の費用が月に約 $1 増えます。

**ドキュメント**

- 0.40.0 のリリースノートを直しました。`frame-src` が止めるのは外部の iframe だけでなく、サイト自身のページ（`/brand/...` など）を出す iframe も含みます。ブランドの `csp` の `frame-src` に `'self'` を書いてください（#1127）。

## [0.40.2] - 2026-11-04

**Highlights**

- **New AWS environments on Aurora can be created again.** The Aurora PostgreSQL version was pinned to 16.6, which AWS no longer offers, so the first deployment of a new `medium` or `large` environment (or one with `dbEngine: 'aurora'`) failed while creating the database and rolled back (#1123). It is now 16.13, the current default for PostgreSQL 16 on Aurora. Environments on RDS (`small`) were not affected.

**Upgrade Notes** (for system administrators)

- **Existing Aurora environments:** the next deployment asks Aurora to move the cluster to 16.13. A cluster still on an older 16.x is upgraded in place, with a short interruption while the database restarts; plan the deployment for a quiet time. A cluster that has already been upgraded past 16.13 (for example by hand) cannot be moved back, and the deployment fails; keep such an environment on 0.40.1 until a later release raises the version.

**Bug Fixes**

- Update the qs library to 6.17.1, which fixes a reported flaw (#1120). KUKAN does not use the affected function, so this is a precaution.

**Documentation**

- The table of what happens to each file format (encoding detection, Parquet conversion, preview, size limits) moved to the pipeline document (#1116).

---

**ハイライト**

- **Aurora を使う AWS の環境を、また新しく作れるようにしました。** Aurora PostgreSQL の版が、AWS がもう提供していない 16.6 に固定されていました。そのため `medium`・`large`（または `dbEngine: 'aurora'`）の環境を新しく作ると、初回のデプロイがデータベースの作成で失敗し、ロールバックしていました（#1123）。版を、Aurora の PostgreSQL 16 で今の既定の 16.13 にしました。RDS（`small`）の環境には影響ありません。

**アップグレード時の注意**（システム管理者向け）

- **すでに Aurora で動いている環境:** 次のデプロイで、クラスターを 16.13 に上げる指示が Aurora に出ます。16 系の古い版のままのクラスターはその場でアップグレードされ、データベースの再起動で短い間つながらなくなります。利用の少ない時間にデプロイしてください。手作業などで 16.13 より新しい版にしてあるクラスターは版を下げられず、デプロイが失敗します。そうした環境は、後のリリースで版が上がるまで 0.40.1 のままにしてください。

**バグ修正**

- qs ライブラリを 6.17.1 に更新しました。報告された不具合の修正を含みます（#1120）。KUKAN は該当する関数を使っていないため、予防のための更新です。

**ドキュメント**

- ファイル形式ごとの扱い（エンコーディングの判定、Parquet への変換、プレビュー、サイズの上限）の表を、パイプラインの文書へ移しました（#1116）。

## [0.40.1] - 2026-11-02

**Highlights**

- **Safer previews of Ichitaro documents.** The component that draws Ichitaro files in the browser, EZPZ File JTD, is updated to 0.3.2 (#1114). It now checks what a file says about its contents against what the file really holds, and refuses a damaged or crafted file that claims more than it holds, which could otherwise fill the memory of the browser tab viewing it. In the 119 public Ichitaro documents we compared, every page is drawn exactly as before.

**Upgrade Notes** (for system administrators)

- **Very long Ichitaro sheets:** a sheet is now drawn up to 1,000 pages and 32 MiB of layout data (#1114). A longer one is not cut short: the page says it cannot be shown, and the document can still be downloaded and read in the "Extracted text" tab. The longest public document we measured has 39 pages on a sheet. Sheets past the 64th of a document no longer appear in the preview's list, though the extracted text still has them.

**Bug Fixes**

- An Ichitaro document whose margins did not fit its small paper was drawn on A4. It now keeps a paper size close to its own (#1114).

---

**ハイライト**

- **一太郎のプレビューをより安全に。** 一太郎のファイルをブラウザで描く EZPZ File JTD を 0.3.2 に更新しました（#1114）。ファイルが示す内容を実際の中身と照らすようになり、中身より多くを示す壊れたファイルや細工されたファイルは開かずに断ります。こうしたファイルは、閲覧者のブラウザのタブのメモリを使い尽くすおそれがありました。比較した公開の一太郎文書 119 件は、すべて今までと同じに描かれます。

**アップグレード時の注意**（システム管理者向け）

- **とても長い一太郎のシート:** 描くのは 1 シート 1,000 ページ、組み上がりのデータ 32 MiB までになりました（#1114）。超えるシートは途中で切らず、表示できない旨を案内します。ダウンロードと「抽出テキスト」のタブは使えます。測定した公開の文書では、1 シートの最大は 39 ページです。文書の 65 枚目以降のシートはプレビューの一覧に出なくなりますが、抽出テキストには含まれます。

**バグ修正**

- 余白が用紙に収まらない小さな用紙の一太郎文書が A4 で描かれていました。今後は文書の用紙に近い大きさで描きます（#1114）。

## [0.40.0] - 2026-11-01

**Breaking Changes**

- Excel, Word and PowerPoint files now open in the page without leaving your browser, instead of through Microsoft's online viewer (#1102, #1113, ADR-065). Files in the old Word format (DOC) no longer show the original on public datasets: you see the extracted text and can download the file. A site can keep Microsoft's viewer with `OFFICE_PREVIEW_VIEWER=office-online` (Compose) or `officePreviewViewer: 'office-online'` on the site (AWS).
- When KUKAN fetches files from other sites, it no longer states its version: the User-Agent changes from `KUKAN/<version> (+<site>)` to `KUKAN (+<site>)` (#1087). Only a firewall or server rule that matches the version part needs changing.

**Highlights**

- **See Office documents without sending them anywhere.** XLSX, XLS, DOCX, PPTX and PPT files are drawn inside your browser (with ibisOffice), so they are neither opened on a server nor passed to Microsoft. This also works for private and draft datasets, and on closed networks such as LGWAN (#1099, #1100, #1102). Every file runs in an isolated frame under a memory limit. An XLSX, DOCX or PPTX whose package looks damaged or suspicious is refused before it is opened, and a file that once crashed the browser tab opens on its extracted text next time (#1103). Ichitaro documents have similar protection (#1105).
- **A second line of defense for the site.** Every page now tells the browser what it may load and where it may send data (a Content-Security-Policy), which limits the harm if a malicious script ever got in. Sites on HTTPS also tell browsers to keep using HTTPS (HSTS) (#1109, ADR-071). In this release the policy only reports problems, apart from which pages may be embedded in a frame, so nothing should change for visitors on a standard site.
- **One heavy user can no longer hold things up for everyone.** A single caller can run only a few table queries or OData reads at once, and signed-in users go ahead of anonymous ones in the queue (#1108).
- **AWS: see excessive traffic at the edge.** The firewall (WAF) now counts requests per IP address and records those that go over a limit (#1107). It only counts for now, so an administrator can check who would be affected before blocking anyone.
- **KUKAN names itself but not its version.** Pages say they run KUKAN, while the version is no longer shown to anonymous visitors, which is something security assessments often flag (#1087, ADR-070). System administrators can see it in the dashboard (#819).

**Upgrade Notes** (for system administrators)

- **Building the web image:** the build downloads about 32 MB from GitHub's releases (#1100). On a closed network, first place the same `ibisOffice-<version>-Web.zip` in `apps/web/vendor/ibis-office/`.
- **AWS, OpenSearch:** the shared search domain goes from 3.5 to 3.7 (#1096). The SharedStack update can take over an hour, and search keeps working meanwhile. It **cannot be undone**: the domain cannot return to 3.5, and a 3.7 snapshot cannot be restored to 3.5.
- **AWS, HSTS:** every CloudFront response now carries `Strict-Transport-Security: max-age=31536000` (#1109), so browsers will insist on HTTPS for that host for a year. `includeSubDomains` is added only if the site sets `hstsIncludeSubDomains`, and `preload` is never sent.
- **Compose, HSTS:** the header is sent only from TLS site blocks. `docker/Caddyfile` has a commented `(hsts)` snippet to enable with your TLS block, and the multi-site Caddyfile already imports it (#1109). A plain `:80` site never sends it, so an HTTP-only site on a non-public domain is unaffected. Browsers would force such a site to HTTPS only if its parent domain sends `includeSubDomains`, which KUKAN cannot control.
- **Content-Security-Policy:** `CSP_MODE` defaults to `report-only`, where violations appear in the browser console and are not blocked (#1109). The exception is `frame-src`, which is enforced in both modes: **a brand page that embeds an iframe is blocked now** unless the brand's `csp` admits it. The default `frame-src` lists only the paths the Office and PDF previews use, not `'self'`, so this covers a page of the site's own (such as `/brand/...`) as well as an external map or video: add `'self'` or the origin to the brand's `csp` `frame-src`. A later release will make `enforce` the default, so also list any scripts or APIs a brand uses on its own hosts before then.
- **AWS, WAF:** the rate rules and the log bucket `aws-waf-logs-kukan-<env>-<account>` belong to the global stack in us-east-1, which the pipeline does not deploy, so apply them with a standalone deploy of that stack on sites with WAF on (#1107). Settings live in the environment's `waf` field: every request except cached static files is limited to 2000 per 5 minutes per IP, and sign-in to 100. The WebACL costs about $2 more per month, plus the log's delivery and storage. Before switching to `block`, check whether a shared exit such as an office network, or heavy table-preview use from one address, nears the limit.
- **Query limits:** when one caller has too many requests in flight, queries and OData answer 429 with `Retry-After` (#1108). The limit is four per anonymous address (an IPv6 address counts by its /64) for each, and two per signed-in user for queries. The address comes from `CLIENT_IP_HEADER`, and a request without one is not limited.
- **Product name:** pages gain `<meta name="generator" content="KUKAN">`, and responses lose `X-Powered-By: Next.js` (#1087). To leave the meta out, set `GENERATOR_META_ENABLED=false` (Compose) or `generatorMeta: false` on the site (AWS).
- **After changing a setting:** CloudFront keeps cached pages with their previous headers for up to 5 minutes after `OFFICE_PREVIEW_VIEWER`, `CSP_MODE` or `GENERATOR_META_ENABLED` changes.
- **API error responses:** the `title` of some errors becomes an error code, for example `Not Found` to `NOT_FOUND` and `BAD_REQUEST` to `VALIDATION_ERROR` (#1077). Status codes and `detail` are unchanged. Only a client that matches on `title` needs updating.

**Bug Fixes**

- A user who had created or deleted a file version could not be permanently removed. They now can (#1076).
- A file uploaded through the API without a stated type was recorded as plain text. Its type now comes from the file name when that tells (#1093).
- Dataset cards labeled their dates "created at" and "updated at" though they show no time. The labels now say what is shown (#1097).

**Maintenance**

- Node.js 24.22.2 (#1101) and dependency updates (#1082, #1083, #1084), a time limit on the ibisOffice download so a stalled connection cannot hold up a build (#1110), wider test coverage and checks (#1085, #1086, #1088, #1089, #1094), and documentation brought up to date (#1063, #1069, #1071, #1075, #1080, #1104, #1111).

---

**破壊的変更**

- Excel・Word・PowerPoint のファイルは、Microsoft のオンラインビューアを使わず、ブラウザの中だけで開くようになった（#1102、#1113、ADR-065）。公開データセットの旧形式の Word（DOC）は原本を表示しなくなり、抽出したテキストとダウンロードになる。Microsoft のビューアを使い続けるサイトは `OFFICE_PREVIEW_VIEWER=office-online`（Compose）かサイトの `officePreviewViewer: 'office-online'`（AWS）を設定する。
- KUKAN が他のサイトからファイルを取得するとき、版を名乗らなくなった。User-Agent は `KUKAN/<version> (+<site>)` から `KUKAN (+<site>)` に変わる（#1087）。直す必要があるのは、版の部分に一致させているファイアウォールやサーバーの規則だけ。

**ハイライト**

- **Office 文書を、どこにも送らずに見られる。** XLSX・XLS・DOCX・PPTX・PPT をブラウザの中で描く（ibisOffice を使用）。サーバーで開くことも Microsoft に渡すこともないので、非公開・下書きのデータセットや、LGWAN などの閉域網でも原本を見られる（#1099、#1100、#1102）。どのファイルも隔離した枠の中でメモリの上限付きで動かす。XLSX・DOCX・PPTX は、作りが壊れている・不審なものを開く前に断り、ブラウザのタブを落としたファイルは次から抽出テキストで開く（#1103）。一太郎の文書にも同様の守りを入れた（#1105）。
- **サイトを守る 2 つ目の備え。** 全ページで、読み込んでよいものとデータを送ってよい先をブラウザに伝えるようにした（Content-Security-Policy）。万一不正なスクリプトが入っても、被害を狭められる。HTTPS のサイトは、以後も HTTPS で接続するようブラウザに伝える（HSTS）（#1109、ADR-071）。このリリースでは、枠の中に埋め込めるページの制限を除いて問題を報告するだけなので、標準のサイトでは閲覧者に見える変化は無いはず。
- **1 人の重い利用で、他の人を待たせない。** 表のクエリと OData の読み取りを 1 つの呼び出し元が同時に使える数を制限し、待ち行列ではサインイン済みの利用者を匿名より先に通す（#1108）。
- **AWS：過剰なアクセスを入口で把握できる。** ファイアウォール（WAF）が IP アドレスごとにリクエストを数え、上限を超えた分を記録する（#1107）。今は数えるだけなので、管理者は誰が影響を受けるかを確かめてから止められる。
- **KUKAN は名乗るが、版は名乗らない。** ページは KUKAN で動いていることを示す一方、未認証の閲覧者に版を見せなくした。脆弱性診断でよく指摘される点である（#1087、ADR-070）。版はシステム管理者が管理画面で確認できる（#819）。

**アップグレード時の注意**（システム管理者向け）

- **web イメージのビルド：** GitHub のリリースから約 32 MB を取得する（#1100）。閉域網では、同じ `ibisOffice-<版>-Web.zip` を先に `apps/web/vendor/ibis-office/` に置く。
- **AWS の OpenSearch：** 共有の検索ドメインが 3.5 から 3.7 に上がる（#1096）。SharedStack の更新に 1 時間を超えることがあり、その間も検索は動く。**元に戻せない。** 3.5 には下げられず、3.7 のスナップショットも 3.5 には戻せない。
- **AWS の HSTS：** CloudFront のすべての応答に `Strict-Transport-Security: max-age=31536000` が付く（#1109）。ブラウザはそのホストに 1 年間 HTTPS を求めるようになる。`includeSubDomains` はサイトの `hstsIncludeSubDomains` を設定したときだけ付き、`preload` は付けない。
- **Compose の HSTS：** TLS のサイトブロックからだけ出す。`docker/Caddyfile` にはコメントの `(hsts)` スニペットがあるので TLS ブロックと一緒に有効にする。マルチサイトの Caddyfile は import 済み（#1109）。素の `:80` のサイトには付かないので、公開 DNS に無いドメインの HTTP 運用には影響しない。ブラウザがそのサイトに HTTPS を強いるのは親ドメインが `includeSubDomains` を出している場合だけで、これは KUKAN では制御できない。
- **Content-Security-Policy：** `CSP_MODE` の既定は `report-only` で、違反はブラウザのコンソールに出るだけで止めない（#1109）。例外は `frame-src` で、どちらのモードでも強制する。**iframe を埋め込んだブランドのページは、今回から止まる。** 既定の `frame-src` は Office と PDF のプレビューが使うパスだけを許し、`'self'` を含まないので、地図や動画など外部のものだけでなく、サイト自身のページ（`/brand/...` など）も止まる。ブランドの `csp` の `frame-src` に `'self'` かそのオリジンを書く。後のリリースで既定を `enforce` にするので、ブランドが自分のホストのスクリプトや API を使うなら、それまでにあわせて書く。
- **AWS の WAF：** レートルールとログのバケット `aws-waf-logs-kukan-<env>-<account>` は us-east-1 の global スタックに属し、pipeline はこのスタックをデプロイしない。WAF を有効にしたサイトでは、このスタックの standalone デプロイで反映する（#1107）。設定は環境の `waf` で、キャッシュされる静的ファイルを除く全リクエストが IP ごとに 5 分 2000 件、サインインが 100 件。WebACL の費用は月に約 $2 増え、ログの配信と保管の費用が加わる。`block` にする前に、庁舎のネットワークのような共有の出口や、1 つのアドレスからの重い表プレビューが上限に近づかないかを確かめる。
- **クエリの制限：** 1 つの呼び出し元の同時実行が多すぎると、クエリと OData は `Retry-After` 付きの 429 を返す（#1108）。上限は匿名がアドレスごとに各 4（IPv6 は /64 単位）、サインイン済みのクエリが利用者ごとに 2。アドレスは `CLIENT_IP_HEADER` から読み、取れない要求には上限をかけない。
- **製品名：** ページに `<meta name="generator" content="KUKAN">` が加わり、応答から `X-Powered-By: Next.js` がなくなる（#1087）。meta を出さないなら `GENERATOR_META_ENABLED=false`（Compose）かサイトの `generatorMeta: false`（AWS）。
- **設定を変えたあと：** `OFFICE_PREVIEW_VIEWER`・`CSP_MODE`・`GENERATOR_META_ENABLED` を変えても、CloudFront にキャッシュされたページは最大 5 分、前のヘッダーのまま。
- **API のエラー応答：** 一部のエラーの `title` がエラーコードになる。`Not Found` は `NOT_FOUND`、`BAD_REQUEST` は `VALIDATION_ERROR` など（#1077）。ステータスコードと `detail` は変わらない。直す必要があるのは `title` で判定しているクライアントだけ。

**バグ修正**

- ファイルの版を作成・削除したことのある利用者を完全に削除できなかった。できるようにした（#1076）。
- API から種類を指定せずにアップロードしたファイルが、プレーンテキストとして記録されていた。ファイル名から分かるときはその種類にする（#1093）。
- データセットカードは時刻を出していないのに、ラベルが「作成日時」「更新日時」だった。「作成日」「更新日」にした（#1097）。

**保守**

- Node.js 24.22.2（#1101）と依存関係の更新（#1082、#1083、#1084）、接続が止まってもビルドが止まり続けないよう ibisOffice の取得に時間の上限を設定（#1110）、テストと検査の拡充（#1085、#1086、#1088、#1089、#1094）、文書の更新（#1063、#1069、#1071、#1075、#1080、#1104、#1111）。

## [0.39.0] - 2026-10-26

**Highlights**

- AWS: the bill can be split by environment and by site (#1067). Resources that take tags carry `kukan:env` and `kukan:site`, the Fargate tasks included, and Bedrock is called through per-site inference profiles that carry them too. Some costs stay untagged: data transfer, the parts CDK makes for custom resources, and Bedrock called in another region. Activate the tags as cost allocation tags in Billing and group by them in Cost Explorer.

**Upgrade Notes**

- AWS: after the deploy, activate `kukan:env` and `kukan:site` (and `kukan:component` if wanted) in Billing and Cost Management → Cost allocation tags, in the account that manages billing (#1067). A tag can take up to 24 hours to appear there, and **costs are grouped only from the day the tags are activated**, not before. The steps are in `docs/specs/en/phase4-deploy.md` ("Cost allocation tags").
- AWS: the deploy adds the tags to the existing resources in place; nothing is replaced. The task definitions change, so the web and worker tasks roll over, one by one as with every release.
- AWS: each site stack (single-site: KukanStack) creates one Bedrock application inference profile per model it uses, named `kukan-<env>-<site>-ai-<8 hex digits>` (single-site: `kukan-<env>-ai-…`), and the tasks call the models through them. A profile can be created for a model whose Marketplace agreement has not been accepted yet, so such an account still deploys; only the calls to that model fail, as before. Usage records and the model picker keep showing model IDs. With `bedrock.region` set to a region other than the deployment's, no profiles are made and the models are called directly, untagged.

**Features**

- feat(infra): tag resources by environment and site, and call Bedrock through per-site inference profiles (#1067) — `kukan:site` is the site's name in its stack and `_shared` for what every site uses (the shared and global stacks, and all of a single-site environment). The ECS services pass the tags on to their tasks, which Fargate bills.

**Documentation**

- docs(site): list the sixth dev diary article on the official site (#1065).

---

**ハイライト**

- AWS：請求を環境ごと・サイトごとに分けられるようになった（#1067）。タグを付けられるリソースには `kukan:env` と `kukan:site` が付き、Fargate のタスクにも付く。Bedrock も、このタグの付いたサイトごとの推論プロファイルを通して呼ぶ。データ転送、CDK がカスタムリソースのために作る部品、別リージョンで呼ぶ Bedrock の費用は、タグなしに残る。Billing でコスト配分タグとして有効にすれば、Cost Explorer でタグごとに分けて見られる。

**アップグレード時の注意**

- AWS：デプロイの後、請求を管理するアカウントの Billing and Cost Management → Cost allocation tags で、`kukan:env` と `kukan:site`（必要なら `kukan:component`）を有効にすること（#1067）。タグが一覧に出るまで最大 24 時間かかる。**費用は有効にした日からしか集計されず、さかのぼっては効かない。** 手順は `docs/specs/jp/phase4-deploy.md`（「コスト配分タグ」）にある。
- AWS：タグはデプロイで既存のリソースにそのまま付き、置き換わるものは無い。タスク定義が変わるので、web と worker のタスクは、リリースのたびと同じく順に入れ替わる。
- AWS：サイトのスタック（シングルサイトでは KukanStack）が、使うモデルごとに Bedrock のアプリケーション推論プロファイルを 1 つ作り（名前は `kukan-<env>-<site>-ai-<16 進 8 桁>`、シングルサイトでは `kukan-<env>-ai-…`）、タスクはそれを通してモデルを呼ぶ。Marketplace の規約にまだ同意していないモデルでもプロファイルは作れるので、そうしたアカウントでもデプロイは通り、今までどおりそのモデルの呼び出しだけが失敗する。使用量の記録とモデルの選択肢は、モデル ID のまま。`bedrock.region` をデプロイ先と別のリージョンにした環境では、プロファイルを作らず、モデルを直接呼ぶ（タグは付かない）。

**新機能**

- feat(infra)：リソースに環境とサイトのタグを付け、Bedrock をサイトごとの推論プロファイルを通して呼ぶ（#1067）。`kukan:site` は、サイトのスタックではサイト名、全サイトで使うもの（共有スタック・global スタック、シングルサイトの環境の全体）では `_shared`。ECS のサービスはタグをタスクへ伝える。Fargate はタスクごとに課金されるため。

**ドキュメント**

- docs(site)：公式サイトの開発記に 6 本目の記事を載せた（#1065）。

## [0.38.1] - 2026-10-25

**Upgrade Notes**

- AWS: the OpenSearch master role `kukan-<env>-search-admin` can now send GET requests (#1057). In v0.38.0 it could only PUT and DELETE, so the documented way to inspect the domain by hand, and the check after the first FGAC deploy that the `default_role` mapping is gone, failed with 403. After this deploy, `GET _plugins/_security/api/rolesmapping` works as the deploy spec shows. Besides the new images every release brings, the deploy changes only that role's IAM policy, in the shared stack (single-site: KukanStack); the OpenSearch domain is not updated.

**Bug Fixes**

- fix(infra): let the OpenSearch master role GET, so the documented check of the domain works (#1057).

**Documentation**

- docs(readme): point to the official site, <https://kukan.dev>, and its guides (#1059), and show the OpenSSF Best Practices badge (#1055).

**Maintenance**

- test: measure test coverage on every push to develop, with one unfiltered run of every suite, and keep the report when a suite fails (#1058). A second copy of Vitest, which made the web suites fail under coverage, is gone. `pnpm test:coverage` runs it locally.
- test(worker): property-test the compound file reader that the legacy Office formats and Ichitaro share, with fast-check (#1060).
- test(worker): give the worker suites the 30-second timeout the coverage run needs (#1061).

---

**アップグレード時の注意**

- AWS：OpenSearch のマスター用ロール `kukan-<env>-search-admin` が GET を送れるようになった（#1057）。v0.38.0 では PUT と DELETE しか送れず、ドメインを手で調べる手順と、FGAC を有効にする最初のデプロイの後に `default_role` の割り当てが無いことを確かめる作業が、403 で通らなかった。このデプロイの後は、仕様書のとおり `GET _plugins/_security/api/rolesmapping` で確かめられる。リリースのたびのイメージの更新のほかに、デプロイで変わるのは共有スタック（シングルサイトでは KukanStack）にあるこのロールの IAM のポリシーだけで、OpenSearch のドメインは更新されない。

**バグ修正**

- fix(infra)：OpenSearch のマスター用ロールに GET を許し、ドメインを手で調べる手順が書いてあるとおりに動くようにした（#1057）。

**ドキュメント**

- docs(readme)：公式サイト <https://kukan.dev> とそのガイドへのリンクを足した（#1059）。OpenSSF Best Practices のバッジを貼った（#1055）。

**メンテナンス**

- test：develop への push のたびに、全テストを絞らずに 1 回走らせてカバレッジを取る。テストが失敗してもレポートを残す（#1058）。カバレッジ付きで web のテストが落ちる原因だった、2 組目の Vitest を無くした。手元では `pnpm test:coverage` で取れる。
- test(worker)：旧形式の Office と一太郎が共通で使う複合文書の読み取りを、fast-check で property-based test する（#1060）。
- test(worker)：worker のテストに、カバレッジ付きの実行に要る 30 秒のタイムアウトを設定した（#1061）。

## [0.38.0] - 2026-10-25

**Breaking Changes**

- AWS: requests to the OpenSearch domain must be signed (#1030). The web and worker sign every request with SigV4 as their task role, and the domain policy admits only signed principals of the account (it admitted any principal before). Docker Compose and on-premises deployments do not sign and are unaffected: signing happens only when the new `OPENSEARCH_AWS_REGION` is set, which the CDK stack does.
- AWS: the shared OpenSearch domain has fine-grained access control (FGAC) enabled, and each site's task roles may use only that site's indices, `<prefix>-search*` (#1034, ADR-069). **FGAC cannot be turned off once enabled.** The master user is the IAM role `kukan-<env>-search-admin`, and a custom resource maps each site's web and worker task roles to its own OpenSearch role.
- AWS: the web and worker task roles now have fixed names, `kukan-<env>-<site>-web-task` and `-worker-task` (single-site: `kukan-<env>-web-task` and `kukan-<env>-worker-task`) (#1034). IAM names are unique across an account, so **an environment name must be unique within its AWS account, across regions too**: a deploy under a name already in use fails when it creates the roles. Environment names that differ only in case are refused at synth.

**Upgrade Notes**

- During the deploy that brings #1030 and #1034, public search fails until each site's tasks are replaced: the shared stack changes the domain first, and it refuses the old tasks, which answer those searches with 500 (the new tasks would answer such a refusal with 503, but they sign and are let through). Sites deployed in later waves wait longer. The dashboard and the dataset pages read the database and keep working.
- Upgrading from 0.37.0, content indexing that fails while search refuses the old tasks catches up by itself: the worker marks the resource, and the new worker indexes it again when it starts and then hourly. Upgrading from a release before 0.37.0, the old workers do not mark what fails, so after the deploy, on each site, open Index Management → Rebuild the search index, check "Also rebuild the index of file content", and press Rebuild once.
- After the first deploy, check that the OpenSearch role mapping `default_role` is gone (`GET _plugins/_security/api/rolesmapping`). Enabling FGAC on an existing domain maps every principal the domain policy admits to it, which would bypass the per-site roles; the custom resource removes it and fails the deploy if it cannot. The steps to inspect the domain by hand are in `docs/specs/en/phase4-deploy.md` ("OpenSearch access control").
- If a deploy fails after FGAC was enabled, the shared stack is left in `UPDATE_ROLLBACK_FAILED`, because CloudFormation cannot turn FGAC back off. Continue the rollback skipping the domain (`aws cloudformation continue-update-rollback --stack-name <shared stack> --resources-to-skip SearchDomain<logical id>`), fix the cause and deploy again.
- Deploying a multi-site environment by hand: deploy the shared stack before the site stacks. It now publishes the domain's ARN in an SSM parameter the site stacks read (the pipeline already deploys in that order).

**Highlights**

- Sites on a shared OpenSearch domain are isolated from each other (#1030, #1034, ADR-069). A request has to be signed by a task role of the account, and each site's roles can reach only that site's indices, where before anything inside the VPC could read and write every site's indices without credentials.
- Every open dependency advisory is fixed (#1040, #1043, #1045, #1049), among them undici's denial of service on a response with too many content codings, reachable through the worker fetching resource URLs.

**Security Fixes**

- fix(search)!: sign OpenSearch requests with the task role and refuse unsigned ones (#1030) — a 401 or 403 from the search backend is answered as 503 (search briefly unavailable), not 500.
- feat(infra)!: isolate each site's OpenSearch indices with fine-grained access control (#1034).
- fix(deps): bump undici to 8.12.3 (#1045) — GHSA-xjj6-f33q-929c, GHSA-4qv8-2p9j-2685, GHSA-f72v-6w45-q472.
- fix(deps): bump fast-uri to 3.1.9 and body-parser to 2.4.0 (#1040), ip-address to 10.7.4 (#1039), and expressive-code to 0.44.3, which takes postcss-selector-parser to 7.1.7 (#1049).
- build(deps-dev): bump happy-dom to 21.0.4 (#1043) — it no longer loads iframe pages or stylesheets by default, so the web tests stop fetching the URLs they render.

**Documentation**

- docs(adr): ADR-069, site isolation on the shared OpenSearch domain with FGAC (#1033).

**Maintenance**

- build(deps): bump the minor-and-patch group with 28 updates, including aws-cdk-lib 2.274.0, better-auth 1.7.12 and the AWS SDK (#1047), and tsup to 9.0.0 (#1018). The synthesized CloudFormation templates and the worker's built output are unchanged.
- ci: pull the image build's base image from Google's Docker Hub mirror by its pinned digest, since ECR Public limits anonymous pulls by source IP (#1041); retry a build while the mirror has not cached a layer yet (#1042); build with the `docker` driver, which cuts the job from about 6 to about 4 minutes (#1048). Production images are still built from ECR Public.
- test: give the API integration tests the 30s timeout the lake and infra tests already have (#1046).

---

**破壊的変更**

- AWS：OpenSearch のドメインへのリクエストに署名が必要になった（#1030）。web と worker は、すべてのリクエストにタスクロールで SigV4 の署名を付け、ドメインポリシーはアカウントの署名付きのプリンシパルだけを通す（これまでは誰でも通した）。Docker Compose とオンプレミスは署名せず、影響を受けない。署名するのは新しい `OPENSEARCH_AWS_REGION` を設定したときだけで、CDK のスタックがそれを設定する。
- AWS：共有の OpenSearch のドメインで FGAC（Fine-Grained Access Control）を有効にし、各サイトのタスクロールは、そのサイトのインデックス `<prefix>-search*` だけを使えるようにした（#1034、ADR-069）。**FGAC は一度有効にすると戻せない。** マスターユーザーは IAM ロール `kukan-<env>-search-admin` で、カスタムリソースが、各サイトの web と worker のタスクロールをそのサイトの OpenSearch のロールに割り当てる。
- AWS：web と worker のタスクロールに、決まった名前 `kukan-<env>-<site>-web-task` / `-worker-task`（シングルサイトでは `kukan-<env>-web-task` / `kukan-<env>-worker-task`）を付けた（#1034）。IAM の名前はアカウント全体で一意なので、**環境名は AWS アカウントの中で一意にすること（リージョンが違っても同じ名前は使えない）**。使われている名前でデプロイすると、ロールの作成で失敗する。大文字と小文字だけが違う環境名は、synth で断る。

**アップグレード時の注意**

- #1030 と #1034 を入れるデプロイの間、各サイトのタスクが入れ替わるまで、公開側の検索は失敗する。共有スタックが先にドメインを変えて古いタスクを断り、古いタスクはその検索に 500 を返すため（新しいタスクは断られたら 503 を返すが、署名するので通る）。後の波のサイトほど長くなる。ダッシュボードとデータセットのページは DB を読むので、影響を受けない。
- 0.37.0 から上げる場合、検索が古いタスクを断っている間に失敗した本文の索引は、自動で追いつく。worker がそのリソースに未反映フラグを立て、新しい worker が起動の後と毎時に索引し直す。0.37.0 より前の版から上げる場合は、古い worker が失敗したものにフラグを立てないので、デプロイの後に各サイトで「インデックス管理」→「検索インデックスの再構築」を開き、「ファイルの本文の索引も作り直す」に印を付けて「再構築」を 1 回押すこと。
- 最初のデプロイの後、OpenSearch のロールの割り当て `default_role` が無いことを確かめること（`GET _plugins/_security/api/rolesmapping`）。既存のドメインで FGAC を有効にすると、AWS はドメインポリシーが通すすべてのプリンシパルをこれに割り当てる。残るとサイトごとのロールを素通りできてしまうので、カスタムリソースが消し、消せなければデプロイを失敗させる。ドメインを手で調べる手順は `docs/specs/jp/phase4-deploy.md`（「OpenSearch のアクセス制御」）にある。
- FGAC を有効にした後にデプロイが失敗すると、CloudFormation は FGAC を戻せないため、共有スタックが `UPDATE_ROLLBACK_FAILED` で止まる。ドメインを飛ばして巻き戻しを続け（`aws cloudformation continue-update-rollback --stack-name <共有スタック> --resources-to-skip SearchDomain<論理 ID>`）、原因を直してからデプロイし直すこと。
- マルチサイトの環境を手でデプロイする場合は、サイトのスタックより先に共有スタックをデプロイすること。サイトのスタックが読む SSM パラメータに、ドメインの ARN を出すようになった（パイプラインは元からその順で動く）。

**ハイライト**

- 共有の OpenSearch のドメインで、サイトどうしが分離された（#1030、#1034、ADR-069）。リクエストにはアカウントのタスクロールの署名が要り、各サイトのロールはそのサイトのインデックスにしか届かない。これまでは、VPC の中からなら認証なしで全サイトのインデックスを読み書きできた。
- 未解決だった依存の脆弱性をすべて直した（#1040、#1043、#1045、#1049）。中でも undici の、content-encoding が多すぎる応答で落ちる DoS は、worker がリソースの URL を取得する経路から狙えた。

**セキュリティ修正**

- fix(search)!：OpenSearch へのリクエストにタスクロールで署名し、署名のないリクエストを断る（#1030）。検索のバックエンドが返す 401・403 は、500 ではなく 503（検索が一時的に使えない）として返す。
- feat(infra)!：FGAC で、サイトごとに OpenSearch のインデックスを分離する（#1034）。
- fix(deps)：undici を 8.12.3 に上げた（#1045）。GHSA-xjj6-f33q-929c、GHSA-4qv8-2p9j-2685、GHSA-f72v-6w45-q472。
- fix(deps)：fast-uri を 3.1.9、body-parser を 2.4.0（#1040）、ip-address を 10.7.4（#1039）、expressive-code を 0.44.3 に上げた（#1049）。expressive-code の更新で postcss-selector-parser が 7.1.7 になる。
- build(deps-dev)：happy-dom を 21.0.4 に上げた（#1043）。既定で iframe のページとスタイルシートを読み込まなくなり、web のテストが描いた URL を取りに行かなくなった。

**ドキュメント**

- docs(adr)：ADR-069、共有の OpenSearch のドメインで FGAC によりサイトを分離する（#1033）。

**メンテナンス**

- build(deps)：minor・patch の更新 28 件（aws-cdk-lib 2.274.0、better-auth 1.7.12、AWS SDK などを含む）（#1047）と、tsup 9.0.0（#1018）。合成される CloudFormation のテンプレートと、worker のビルドの出力は変わらない。
- ci：イメージのビルドのベースイメージを、固定したダイジェストで Google の Docker Hub ミラーから取るようにした。ECR Public は認証なしの pull を送信元 IP ごとに制限するため（#1041）。ミラーがまだ層をキャッシュしていないときはビルドをやり直す（#1042）。`docker` ドライバーでビルドし、ジョブを約 6 分から約 4 分に縮めた（#1048）。本番のイメージは今までどおり ECR Public から作る。
- test：API の結合テストに、lake と infra のテストと同じ 30 秒のタイムアウトを設定した（#1046）。

## [0.37.0] - 2026-10-23

**Breaking Changes**

- Docker Compose: `BETTER_AUTH_SECRET` is required, and Compose refuses to start without it (#1006). The multi-site `compose.site.yml` requires `SITE_AUTH_SECRET` the same way, and `sites/*.env.example` no longer ships a value. In production the server also refuses the example secrets that have appeared in this repository. Generate one with `openssl rand -base64 32` and set it before upgrading.
- `pnpm db:create-user` no longer takes `--password` (#1011): a password on the command line is left in the shell history and the process list. It asks twice at a terminal, or reads `KUKAN_USER_PASSWORD` when there is none; `--password` exits with an error.
- Dataset search caps `q` at 500 characters and paging at the 10,000-result window (`offset + limit`; `start + rows` on the CKAN-compatible API) (#1009). This applies to `GET /api/v1/packages`, `POST /api/v1/packages/highlights`, MCP `search_datasets` and CKAN-compatible `package_search`. Beyond it the native API answers 400, MCP an error result and the CKAN-compatible API 409.

**Upgrade Notes**

- After deploying on AWS, invalidate `/dataset*` on CloudFront (#1001): search result pages cached before the upgrade can still hold the old highlight markup.
- New worker settings `FETCH_DENY_PRIVATE_NETWORKS` and `FETCH_DENY_HOSTS` (#1002). The worker always refuses resource URLs that name or resolve to its own services (search, storage, AI, its wake address). `FETCH_DENY_PRIVATE_NETWORKS=true` refuses private networks outright; the CDK stack sets it, and Compose leaves it off so intranet resources keep working. `FETCH_DENY_HOSTS` lists more hosts to refuse; Compose defaults it to `opensearch-dashboards`.
- AWS: ECS Exec is off unless asked for (#1027). Set `enableExecuteCommand: true` on the environment entry (the default for its sites) or on a site in `infra/config/environments.ts` where operators open shells in tasks. A deploy changes the service setting and the task role only, so running tasks pick it up when replaced (`aws ecs update-service --force-new-deployment`). Session contents are not logged; CloudTrail records who opened a session, when and into which task.
- Docker Compose is supported behind the bundled Caddy only (#1013). If you use your own Caddyfile, carry over the new `request_header @auth Accept-Encoding identity` line for `/api/auth/*` (#1011), which keeps sign-in and session responses uncompressed.
- The migration adds `resource.content_index_due_at` (#1032). Resources whose last content indexing failed are indexed again by the worker's first pass at minute 57 after the upgrade; a failure caused by the file itself is retried once and then left.
- Tag names that are empty, `.` or `..`, or contain a comma (`,` or `、`) can no longer be registered (#976). An existing tag like that does not open its tag page, and editing its dataset asks to remove it.
- The images are built on Node.js 24.22.1, and the web on Next.js 16.4.2 (#1036). Set `.node-version` 24.22.1 locally.

**Highlights**

- A round of security fixes across search, the worker, authentication and the edge (#1001–#1011, #1021, #1022, #1026, #1036). The most serious: a search highlight could carry script markup into the result page (stored XSS), and a resource URL could make the worker read internal services on its network (SSRF). Both are fixed, along with Next.js 16.4.2 for two critical advisories in the framework.
- Each tag has its own page at `/tag/<name>` (#976).
- Sites that are not `noindex` publish `/sitemap.xml`, a `robots.txt` that points to it, and schema.org `Dataset` JSON-LD on each dataset page, so dataset search engines can find the catalog (#982). The edge caches the sitemap and robots.txt for an hour (#983).

**Features**

- feat(web): give each tag its own page at `/tag/<name>` (#976) — `GET /api/v1/packages` now answers the `offset` and `limit` that were asked for, instead of always 0 and 20.
- feat(web): give crawlers a sitemap, robots.txt and dataset JSON-LD, by the brand's noindex (#982) — robots.txt keeps crawlers off list queries, `/api/`, `/odata/`, `/dashboard` and `/auth/`.
- feat(infra): cache the sitemap and robots.txt at the edge for an hour, keyed on nothing the viewer sends (#983).
- feat(infra): make ECS Exec opt-in per site with `enableExecuteCommand` (#1027).

**Security Fixes**

- fix(search): escape highlight text whole and let back only bare `<mark>`, so stripping one tag cannot leave another (#1001).
- fix(worker): refuse resource URLs that resolve to the worker's own services, and private networks outright on AWS (#1002).
- fix(auth): refuse the published example auth secrets in production, and require one before Compose starts (#1006).
- fix(api): refuse the sessions and sign-ins of users who are no longer active, and delete users in one transaction (#1005).
- fix(api): run user SQL only when DuckDB counts one SELECT statement, and read dollar-quoted and `E''` strings as strings in the guard (#1007).
- fix(api): cap a dataset search's `q` at 500 characters and its paging at the 10,000-result window (#1009).
- fix(api): validate sign-up names, answer hidden packages' writes and malformed ids with 404, and mark responses `nosniff` (#1010).
- fix: keep non-public Office files from the online viewer, bound ZIP walks, keep secrets out of logs, and harden the edge and Compose (#1011) — S3 buckets refuse plain HTTP, and `create-user` reads the password without echoing it.
- fix(worker): refuse summary images whose header claims more than 50M pixels before decoding them (#1004), and parse summary PDFs and downscale summary images in the heavy child, not the worker (#1026).
- fix(worker): stop a heavy request that runs past its time limit, and record it as `timed-out` rather than run it again (#1008) — a new reason a table could not be interpreted.
- fix(worker): settle JSON nested deeper than 64 levels as not records before DuckDB reads it (#1021).
- fix: escape backslashes in MCP query tables, and draw user ids without modulo bias (#1022).
- fix(web): upgrade Next.js to 16.4.2 and Node.js to 24.22.1 for their security releases (#1036) — Next.js GHSA-2464-fhr4-w9xw and GHSA-673q-mjm6-r5xr.

**Bug Fixes**

- fix(search): bring the content index back after search writes fail (#1032) — a write that met the search backend down is retried by an hourly pass, purges whose job died are taken up again, and a dataset purge removes the search documents before the rows.
- fix(web): render not-found only when the API answers 404, and an outage as an error (#973); scope loading skeletons to list pages, so a missing page answers 404 (#974).
- fix(api): order the tag list (#977), every dataset search order (#979), and the admin, queue and announcement lists (#981) on the id at the end, so offset pages neither overlap nor skip.
- fix(web): pass the Leaflet marker images as URLs whichever shape the bundler imports them in (#1031).

**Documentation**

- docs(site): support Compose only behind Caddy, and say private or deleted datasets can stay cached at the edge for a while (#1013).

**Maintenance**

- ci: keep deployment-local infra config out of PRs (#1003); leave the spike harnesses out of the CodeQL analysis (#1023).
- test(worker): give a heavy-process timing test room for a slow runner (#1012).
- build(deps): bump the GitHub Actions group (CodeQL action 4.39.0, create-github-app-token 3.3.0) (#1014), and `@hookform/resolvers` to 5.9.2 (#1019).

---

**破壊的変更**

- Docker Compose：`BETTER_AUTH_SECRET` が必須になり、設定しないと Compose が起動しない（#1006）。マルチサイトの `compose.site.yml` も同じく `SITE_AUTH_SECRET` が必須になり、`sites/*.env.example` は値を持たなくなった。本番では、このリポジトリに例として載ったことのある秘密の値も断る。アップグレードの前に `openssl rand -base64 32` で作って設定すること。
- `pnpm db:create-user` は `--password` を受けなくなった（#1011）。コマンドラインのパスワードはシェルの履歴とプロセスの一覧に残るため。端末があれば 2 回尋ね、なければ `KUKAN_USER_PASSWORD` を読む。`--password` を付けるとエラーで終了する。
- データセット検索の `q` は 500 文字まで、ページングは 10,000 件の範囲まで（`offset + limit`、CKAN 互換は `start + rows`）になった（#1009）。対象は `GET /api/v1/packages`、`POST /api/v1/packages/highlights`、MCP の `search_datasets`、CKAN 互換の `package_search`。超えると、native は 400、MCP はエラーの結果、CKAN 互換は 409 を返す。

**アップグレード時の注意**

- AWS では、デプロイの後に CloudFront で `/dataset*` を無効化すること（#1001）。アップグレード前にキャッシュした検索結果のページは、古いハイライトのマークアップを持っていることがある。
- worker の設定 `FETCH_DENY_PRIVATE_NETWORKS` と `FETCH_DENY_HOSTS` を追加した（#1002）。worker は、自分が使うサービス（検索、ストレージ、AI、起こすための番地）を名指しする、またはそこに解決されるリソースの URL を常に断る。`FETCH_DENY_PRIVATE_NETWORKS=true` はプライベートネットワークを丸ごと断る。CDK のスタックは有効にし、Compose はイントラネットのリソースが使えるよう無効のまま。`FETCH_DENY_HOSTS` は断るホストを足す。Compose の既定は `opensearch-dashboards`。
- AWS：ECS Exec は、指定しないかぎり無効になった（#1027）。運用者がタスクに入る環境では、`infra/config/environments.ts` の環境の定義（そのサイトすべての既定）か、サイトに `enableExecuteCommand: true` を書く。デプロイで変わるのはサービスの設定とタスクロールだけなので、動いているタスクには入れ替えたときに反映される（`aws ecs update-service --force-new-deployment`）。セッションの中身は記録しない。誰が、いつ、どのタスクに入ったかは CloudTrail に残る。
- Docker Compose は、同梱の Caddy を前に置く構成だけをサポートする（#1013）。独自の Caddyfile を使っている場合は、`/api/auth/*` に対する新しい `request_header @auth Accept-Encoding identity` の行を写すこと（#1011）。サインインとセッションの応答を圧縮しないためのもの。
- マイグレーションで `resource.content_index_due_at` を足した（#1032）。本文の索引が失敗したままのリソースは、アップグレード後、worker の最初の毎時 57 分の処理で索引がやり直される。ファイルが原因の失敗は 1 回やり直して止まる。
- 空・`.`・`..` と、カンマ（`,`・`、`）を含むタグ名は登録できなくなった（#976）。既存のそうしたタグはタグのページを開けず、そのデータセットは編集時にタグの削除を求められる。
- イメージは Node.js 24.22.1 で、web は Next.js 16.4.2 でビルドする（#1036）。手元の `.node-version` も 24.22.1 にする。

**ハイライト**

- 検索・worker・認証・エッジにわたるセキュリティ修正（#1001〜#1011、#1021、#1022、#1026、#1036）。特に大きいのは、検索のハイライトから結果のページにスクリプトのマークアップを持ち込めた問題（格納型 XSS）と、リソースの URL で worker に同じネットワークの内部サービスを読ませられた問題（SSRF）で、どちらも直した。あわせて、フレームワークの critical な脆弱性 2 件に対応するため Next.js を 16.4.2 に上げた。
- タグごとのページ `/tag/<名前>` を追加した（#976）。
- `noindex` でないサイトは、`/sitemap.xml`、それを指す `robots.txt`、各データセットのページの schema.org `Dataset` JSON-LD を出すようになった。データセットの検索エンジンがカタログを見つけられる（#982）。sitemap と robots.txt はエッジで 1 時間キャッシュする（#983）。

**機能**

- feat(web)：タグごとのページ `/tag/<名前>`（#976）。`GET /api/v1/packages` の応答の `offset`・`limit` が、常に 0・20 ではなく要求した値を返すようになった。
- feat(web)：sitemap・robots.txt・データセットの JSON-LD を、ブランドの noindex に従って出す（#982）。robots.txt は一覧のクエリ・`/api/`・`/odata/`・`/dashboard`・`/auth/` を断る。
- feat(infra)：sitemap と robots.txt を、閲覧者が送るものをキーにせずエッジで 1 時間キャッシュする（#983）。
- feat(infra)：ECS Exec をサイトごとの `enableExecuteCommand` で有効にする方式にした（#1027）。

**セキュリティ修正**

- fix(search)：ハイライトの文字列を丸ごとエスケープし、素の `<mark>` だけを戻す。タグを 1 つ取り除くと別のタグが残る、ということが起きない（#1001）。
- fix(worker)：worker 自身のサービスに解決されるリソースの URL を断り、AWS ではプライベートネットワークを丸ごと断る（#1002）。
- fix(auth)：本番では例として公開された認証の秘密を断り、Compose は秘密が無いと起動しない（#1006）。
- fix(api)：有効でなくなったユーザーのセッションとサインインを断り、ユーザーの削除を 1 つのトランザクションで行う（#1005）。
- fix(api)：利用者の SQL は、DuckDB が SELECT 文 1 つと数えたときだけ実行し、ガードはドル記号の引用と `E''` の文字列を文字列として読む（#1007）。
- fix(api)：データセット検索の `q` を 500 文字、ページングを 10,000 件の範囲までにした（#1009）。
- fix(api)：サインアップの名前を検証し、非公開のパッケージへの書き込みと不正な id には 404 を返し、応答に `nosniff` を付ける（#1010）。
- fix：非公開の Office ファイルをオンラインビューアに渡さない、ZIP の走査に上限を設ける、ログに秘密を残さない、エッジと Compose を固める（#1011）。S3 のバケットは平文の HTTP を断り、`create-user` はパスワードを表示せずに読む。
- fix(worker)：ヘッダーが 5,000 万画素を超えると言う抄録の画像を、デコードの前に断る（#1004）。抄録の PDF の解析と画像の縮小を、worker ではなく重い処理の子プロセスで行う（#1026）。
- fix(worker)：制限時間を超えた重い処理を止め、やり直さずに `timed-out` として記録する（#1008）。表を解釈できない理由に加わった。
- fix(worker)：64 段より深く入れ子になった JSON は、DuckDB が読む前にレコードではないと決める（#1021）。
- fix：MCP のクエリ結果の表でバックスラッシュをエスケープし、ユーザー id を剰余の偏りなく引く（#1022）。
- fix(web)：Next.js を 16.4.2、Node.js を 24.22.1 に上げた（セキュリティリリース）（#1036）。Next.js の GHSA-2464-fhr4-w9xw と GHSA-673q-mjm6-r5xr。

**バグ修正**

- fix(search)：検索への書き込みが失敗した後に、本文の索引を追いつかせる（#1032）。検索が止まっていて失敗した書き込みは毎時の処理がやり直し、ジョブが止まったパージは拾い直し、データセットのパージは行より先に検索の文書を消す。
- fix(web)：API が 404 を返したときだけ「見つかりません」を表示し、障害はエラーとして表示する（#973）。読み込み中の骨組みを一覧のページに限り、無いページが 404 を返すようにした（#974）。
- fix(api)：タグの一覧（#977）、データセット検索のすべての並び（#979）、管理・キュー・お知らせの一覧（#981）を、最後に id で並べる。オフセットでページを送っても、重なったり飛んだりしない。
- fix(web)：Leaflet のマーカー画像を、バンドラーがどの形で読み込んでも URL として渡す（#1031）。

**ドキュメント**

- docs(site)：Compose は Caddy を前に置く構成だけをサポートすると明記し、非公開・削除したデータセットがしばらくエッジにキャッシュされうることを書いた（#1013）。

**保守**

- ci：デプロイごとの infra の設定を PR に入れない（#1003）。CodeQL の解析から spike のハーネスを外した（#1023）。
- test(worker)：重い処理の時間を測るテストに、遅い実行環境の余裕を持たせた（#1012）。
- build(deps)：GitHub Actions のまとめ（CodeQL action 4.39.0、create-github-app-token 3.3.0）（#1014）と、`@hookform/resolvers` 5.9.2（#1019）に更新した。

## [0.36.0] - 2026-10-18

**Breaking Changes**

- The `resource_version.ducklake_snapshot_id` column is dropped, as announced in v0.35.0 (#961). After the migration an image of v0.35.x or earlier no longer runs against the database, so there is no rolling back past this release. While a rolling deploy replaces the tasks, ones still on the old image can fail requests such as the version list or a version deletion; jobs are retried on the new image. You can upgrade straight from v0.34.x or earlier: resources whose DuckLake record has not been rebuilt yet are rebuilt hourly, or by **Backfill versions** on the dashboard. `drop-shared-lake-catalog.js --commit`, which deletes the old site-wide record, no longer waits for those rebuilds, since they read only the stored version files.
- AWS: the web and worker run on arm64 (Graviton) by default (#930). An environment entry without `cpuArchitecture` switches on its next deployment; set `cpuArchitecture: 'x86_64'` to stay. Fargate on arm64 costs about 20% less than on x86_64. To build the arm64 images for a standalone deployment from an x86_64 Linux host with Docker Engine only (no Docker Desktop), run `docker run --privileged --rm tonistiigi/binfmt --install arm64` once.
- REST: integers in the rows of `POST /resources/{id}/query` and in the samples of `GET /resources/{id}/versions/{v}/diff` are JSON numbers instead of strings (#918). Only values of magnitude 2^53 or more stay strings, so that JavaScript clients do not round them. MCP output and OData do not change, and column statistics from `/schema` keep integer bounds as strings (#921).

**Upgrade Notes**

- AWS: the web and worker now verify the RDS / Aurora server certificate (`POSTGRES_SSLMODE=verify-full`, with the RDS CA bundle in the images) (#940, #945). The CDK pins the instances' CA with the new `rdsCaCertificate` (default `rds-ca-rsa2048-g1`); if an instance uses another CA, the deployment switches it and **the database restarts**. GovCloud and China regions are not supported. On Docker Compose, `require` still encrypts without verifying; `verify-full` with `POSTGRES_SSLROOTCERT` is now available.
- The migration adds a `rate_limit` table for sign-in rate limits (#947). On AWS the CDK sets `CLIENT_IP_HEADER`; elsewhere leave it unset.
- AI abstracts of tables made before this release were written without sample rows (#925). The abstract generation version is raised (#962), so the admin screen counts every stored abstract as written some other way and quotes the cost of rewriting them; nothing is rewritten until you choose to refresh. Abstracts of documents are counted too, although #925 did not change them.
- The worker's first hourly pass after the upgrade deletes the expired sessions that have piled up (#952).

**Highlights**

- Sign-in rate limits now work per client on AWS (#947). Behind CloudFront every visitor shared one limit, so three sign-ins in 10 seconds by anyone made the next one fail for everyone; and each web task counted on its own. Limits are now kept in the database and keyed by the address CloudFront sees.
- Database connections verify who answers (#940, #945): the web, the worker and the multi-site database Lambda check the server certificate and host name instead of only encrypting.
- Documents can be read over REST, as through MCP (#956): `GET /resources/{id}/document-outline` for headings and page ranges, `GET /resources/{id}/document-section` to read a part with a cursor to continue, and a `cursor` on each passage of `/passages`.

**Features**

- feat(infra): run the web and worker on arm64 (Graviton) by default (#930) — `cpuArchitecture` sets the image platform, the task definitions and the pipeline's build machines together.
- feat(infra): publish an AAAA alias beside the A record, so the site is reachable over IPv6 (#954). The new site setting `enableIpv6Dns` defaults to on, and to off on sites with `allowedIpRanges`. `-c` flags such as `-c enableWaf=false` are now read as booleans instead of the string `"false"`.
- feat(api): read a document's outline and sections over REST, and on from a passage (#956) — `/document-text` also returns the version it describes.
- feat(web): prepare the web for Lambda Web Functions (ADR-068) without changing how it runs elsewhere (#948, #949, #951) — it listens where the runtime says, sizes memory from the function when there is no cgroup, and with `SECRET_ARNS` set reads secrets from Secrets Manager at startup.

**Bug Fixes**

- fix(api): keep sign-in rate limits in the database, per client (#947); expired limits, sessions and verifications are deleted hourly by the worker (#952).
- fix(db): verify the server certificate on TLS connections to RDS and Aurora (#940), and in the site database Lambda (#945).
- fix(shared): encode the user and password when building `DATABASE_URL` from `POSTGRES_*` (#943) — a password with `#`, `@`, `/` or `?` changed the host connected to.
- fix(infra): vary the CloudFront HTML cache by language (#923) — signed-out visitors could get a page in the language of whoever missed the cache before them.
- fix(worker): give AI abstracts of tables their sample rows (#925, #962) — the worker could not start the query process it reads them through, so abstracts were written from the schema alone.
- fix(lake): keep a statement on one resource's DuckLake record from reading the others (#926) — concurrent jobs failed with `database is locked`.
- fix(lake): keep the web image free of source files the build traced by mistake (#931).
- fix(api): check the filename of a multipart upload by the same rule as `upload-url` (#920).
- fix(docker): build images on the host's own architecture and ship only the target's native binaries (#928) — arm64 images build on Apple Silicon, and building the arm64 web image from x86_64 went from about 640 to 75 seconds.
- fix(shared): pretty-print logs under `next dev` again (#955).

**Documentation**

- docs(adr): ADR-068 proposes running the web on Lambda Web Functions, with the measurements and the billing basis checked against a bill (#934, #953).
- docs: the guides, ADRs and specs catch up with this release (#963) — the environment variable table gains `POSTGRES_SSLMODE` and `POSTGRES_SSLROOTCERT`, the configuration references gain `enableIpv6Dns` and `rdsCaCertificate`, and ADR-067 records that the column is gone.
- feat(site): the website asks organizations running KUKAN to say so in a GitHub issue, with a template that also asks whether to list their logo and a link, and gains a dev diary page that collects the note series with each article's header image, linking English readers to note's machine-translated versions (#964).

**Maintenance**

- refactor(infra): split the infra configuration into modules and move the stacks under `infra/lib/stacks` (#932). The synthesized templates do not change, and `infra/lib/config.ts` still exports the same names for forks' `environments.ts`.
- build(deps): Node.js 24.22.0 (#929); 18 pnpm overrides that no longer held anything back are removed (#944); the AWS SDK 3.1150, aws-cdk-lib 2.273, openai 7.32 and other updates (#913, #922).

---

**破壊的変更**

- v0.35.0 で予告したとおり、`resource_version.ducklake_snapshot_id` 列を削除しました（#961）。マイグレーションの後は v0.35.x 以前のイメージが動かなくなり、このリリースより前へは戻せません。ローリングデプロイでタスクが入れ替わる間は、古いイメージのままのタスクで版の一覧や版の削除などが失敗することがあります。ジョブは新しいイメージで再試行されます。v0.34.x 以前からも直接上げられます。DuckLake の記録をまだ作り直していないリソースは、毎時、またはダッシュボードの「バージョンの補完」で作り直されます。以前のサイト全体の記録を削除する `drop-shared-lake-catalog.js --commit` は、作り直しの完了を待たなくなりました。作り直しは保存済みの版のファイルだけを読むためです。
- AWS: web と worker は既定で arm64（Graviton）で動きます（#930）。`cpuArchitecture` を指定していない環境は、次のデプロイで切り替わります。x86_64 のままにするには `cpuArchitecture: 'x86_64'` を指定してください。arm64 の Fargate は x86_64 より約 2 割安くなります。Docker Engine だけの x86_64 の Linux（Docker Desktop なし）から standalone でデプロイする場合は、一度 `docker run --privileged --rm tonistiigi/binfmt --install arm64` を実行してください。
- REST: `POST /resources/{id}/query` の行と、`GET /resources/{id}/versions/{v}/diff` の見本の整数を、文字列ではなく JSON の数値で返すようにしました（#918）。絶対値が 2^53 以上の値だけは、JavaScript のクライアントで丸まらないよう文字列のままです。MCP の出力と OData は変わりません。`/schema` の列の統計の整数の範囲は文字列のままです（#921）。

**アップグレード時の注意**

- AWS: web と worker は、RDS / Aurora のサーバー証明書を検証するようになりました（`POSTGRES_SSLMODE=verify-full`、RDS の CA の束をイメージに同梱）（#940、#945）。CDK は新しい `rdsCaCertificate`（既定は `rds-ca-rsa2048-g1`）でインスタンスの CA を固定します。インスタンスが別の CA を使っている場合は、デプロイで切り替わり、**データベースが再起動します**。GovCloud と中国のリージョンには対応していません。Docker Compose では、`require` は引き続き検証せずに暗号化だけを行います。`POSTGRES_SSLROOTCERT` と組み合わせた `verify-full` も使えるようになりました。
- マイグレーションで、ログイン試行の回数制限のための `rate_limit` 表を追加します（#947）。AWS では CDK が `CLIENT_IP_HEADER` を設定します。それ以外の環境では設定しないでください。
- このリリースより前に作った表の AI 抄録は、見本の行なしで書かれています（#925）。抄録の生成版を上げたので（#962）、管理画面では保存済みのすべての抄録が「書き方が変わった抄録」として数えられ、作り直しの費用の見積もりが出ます。作り直すのは、作り直しを実行したときだけです。#925 の影響を受けていない文書の抄録も数えられます。
- アップグレード後の worker の最初の毎時の見回りで、これまでに溜まった期限切れのセッションをまとめて削除します（#952）。

**ハイライト**

- AWS で、ログイン試行の回数制限がクライアントごとに効くようになりました（#947）。CloudFront の後ろでは全員が 1 つの枠を共有していたため、誰かが 10 秒に 3 回ログインすると、次のログインは誰でも失敗していました。また、web のタスクごとに別々に数えていました。今後は回数をデータベースに記録し、CloudFront が見た接続元のアドレスごとに数えます。
- データベースへの接続で、相手を確かめるようになりました（#940、#945）。web、worker、マルチサイトのデータベースを作る Lambda は、暗号化するだけでなく、サーバーの証明書とホスト名を検証します。
- 文書を MCP と同じように REST からも読めるようになりました（#956）。見出しとページ範囲は `GET /resources/{id}/document-outline`、一部分を読み、続きをカーソルで読むには `GET /resources/{id}/document-section` を使います。`/passages` の各箇所にも `cursor` が付きます。

**機能**

- feat(infra): web と worker を既定で arm64（Graviton）で動かす（#930）— `cpuArchitecture` 1 つで、イメージのプラットフォーム、タスク定義、パイプラインのビルド環境をまとめて決めます。
- feat(infra): A レコードの隣に AAAA のエイリアスを置き、IPv6 でもサイトに届くようにする（#954）。新しいサイト単位の設定 `enableIpv6Dns` の既定は有効で、`allowedIpRanges` のあるサイトでは無効です。`-c enableWaf=false` のような `-c` の指定を、文字列の `"false"` ではなく真偽値として読むようにしました。
- feat(api): 文書の見出しと本文の一部を REST で読み、一節検索の箇所から続きを読む（#956）— `/document-text` も、どの版の内容かを返します。
- feat(web): web を Lambda Web Functions（ADR-068）で動かす準備（#948、#949、#951）— ほかの環境での動きは変わりません。ランタイムが指定する番地で待ち受け、cgroup が無いときは関数のメモリから上限を決め、`SECRET_ARNS` があれば起動時に Secrets Manager から秘密情報を読みます。

**バグ修正**

- fix(api): ログイン試行の回数制限をデータベースに記録し、クライアントごとに数える（#947）。期限切れの回数制限・セッション・検証の行は、worker が毎時削除します（#952）。
- fix(db): RDS と Aurora への TLS 接続でサーバー証明書を検証する（#940）。サイトのデータベースを作る Lambda も同じく検証します（#945）。
- fix(shared): `POSTGRES_*` から `DATABASE_URL` を組み立てるとき、ユーザー名とパスワードをエンコードする（#943）— パスワードに `#`・`@`・`/`・`?` があると、接続先のホストが変わっていました。
- fix(infra): CloudFront の HTML のキャッシュを言語ごとに分ける（#923）— 未ログインの閲覧者に、直前にキャッシュを外した人の言語のページが返ることがありました。
- fix(worker): 表の AI 抄録に見本の行を入れる（#925、#962）— worker が見本の行を読むクエリのプロセスを起動できず、抄録がスキーマだけから書かれていました。
- fix(lake): あるリソースの DuckLake の記録に対する文が、ほかのリソースの記録を読まないようにする（#926）— 同時に動くジョブが `database is locked` で失敗していました。
- fix(lake): ビルドが誤って追跡したソースファイルを web のイメージに入れない（#931）。
- fix(api): multipart のアップロードのファイル名を、`upload-url` と同じ規則で検査する（#920）。
- fix(docker): ビルドするマシン本来のアーキテクチャでビルドし、ターゲットのネイティブのバイナリだけを入れる（#928）— Apple Silicon でも arm64 のイメージを作れるようになり、x86_64 から arm64 の web のイメージを作る時間は約 640 秒から 75 秒になりました。
- fix(shared): `next dev` でログを再び整形して表示する（#955）。

**ドキュメント**

- docs(adr): ADR-068 で web を Lambda Web Functions で動かすことを提案し、実測と、請求で確かめた課金の基準を記録しました（#934、#953）。
- docs: ガイド・ADR・仕様書をこのリリースの内容に合わせました（#963）。環境変数の表に `POSTGRES_SSLMODE` と `POSTGRES_SSLROOTCERT` を、設定の一覧に `enableIpv6Dns` と `rdsCaCertificate` を足し、ADR-067 に列を外したことを記録しました。
- feat(site): 公式サイトで、KUKAN を利用している組織に GitHub の Issue で知らせてもらうようお願いし、ロゴとリンクの掲載の希望も聞く Issue テンプレートを用意しました。note の連載を見出し画像付きで並べた開発記のページも足しました。英語のページからは note の機械翻訳版へリンクします（#964）。

**保守**

- refactor(infra): infra の設定を役割ごとのモジュールに分け、スタックを `infra/lib/stacks` の下に移しました（#932）。合成されるテンプレートは変わりません。フォークの `environments.ts` が読む `infra/lib/config.ts` は、同じ名前を引き続き公開します。
- build(deps): Node.js 24.22.0（#929）。役目を終えた pnpm の override 18 個を外しました（#944）。AWS SDK 3.1150、aws-cdk-lib 2.273、openai 7.32 ほかの更新（#913、#922）。

## [0.35.1] - 2026-10-13

**Bug Fixes**

- fix(lake): a failed DuckLake write no longer keeps failing the worker's later jobs (#910). The worker opens each resource's DuckLake record on one DuckDB instance it shares between jobs. After a write failed with SQLite `database is locked`, a record could be left half-closed on that instance, and later rebuilds of other resources failed with `Catalog "__ducklake_metadata_…" does not exist!` until the instance happened to be released while idle. Some of them used up their retries during the move to per-resource records. Now the first job that meets this error replaces the instance, and its retry runs on a fresh one. Resources whose rebuild was given up on are picked up again by the hourly retry, or by **Backfill versions** on the dashboard.

**Upgrade Notes**

- The `resource_version.ducklake_snapshot_id` column announced for removal in v0.35.0 is not dropped in this release; it is still planned for a later one. Rolling back to v0.34.0 works as described for v0.35.0.

---

**バグ修正**

- fix(lake): DuckLake への書き込みが 1 回失敗すると、worker の後続のジョブまで失敗し続ける問題を修正しました（#910）。worker は、リソースごとの DuckLake の記録を、ジョブの間で共有する 1 つの DuckDB インスタンスで開きます。書き込みが SQLite の `database is locked` で失敗したあと、記録が半分閉じた状態でそのインスタンスに残ることがありました。そうなると、空いている間にインスタンスが解放されるまで、別のリソースの作り直しが `Catalog "__ducklake_metadata_…" does not exist!` で失敗していました。リソースごとの記録への移行中には、再試行を使い切って打ち切られたものもありました。今後は、このエラーに最初に当たったジョブがインスタンスを作り直し、その再試行は新しいインスタンスで走ります。作り直しが打ち切られたリソースは、毎時の再実行か、ダッシュボードの「バージョンを補完」で再び処理されます。

**アップグレード時の注意**

- v0.35.0 で削除を予告した `resource_version.ducklake_snapshot_id` 列は、このリリースでは削除していません。削除は引き続き今後のリリースで予定しています。v0.34.0 への巻き戻しは、v0.35.0 の説明のとおり可能です。

## [0.35.0] - 2026-10-12

**Upgrade Notes**

- Row-level diffs (which rows a new version added, removed or changed) run on DuckLake. DuckLake keeps the rows in data files and a record of which version holds which rows (DuckLake calls this record its "catalog"). Until now one DuckLake record, a schema in PostgreSQL, covered the whole site; from this release each resource has its own, a small SQLite file stored next to its data files (ADR-067). Diffs taken by earlier releases say the version has no row-level snapshot until the resource's record is rebuilt from its stored version files. v0.35.0 does not read the old record, and the DuckDB extension it used to reach PostgreSQL (`postgres`) is replaced by `sqlite` in the web and worker images, so closed-network deployments need nothing more. The rebuild is automatic, 200 resources per site each hour; **Backfill versions** on the dashboard starts it for all of them now, one by one. Deleting versions does not have to wait for it.
- The old site-wide DuckLake record (the `ducklake` schema in PostgreSQL, and `lake/main/` in storage) is left untouched after the rebuild, and **until it is dropped, the rows of versions and datasets deleted after the upgrade remain in it.** Once the rebuild is done and you will not roll back, drop it inside a deployed container with `node apps/worker/dist/drop-shared-lake-catalog.js --commit` (without `--commit` it only reports); on a multi-site deployment, once per site. It refuses while resources are still to be rebuilt (System Admin Guide).
- Rolling back: the migration only adds (`resource_pipeline.lake_catalog_key`, `resource_version.lake_snapshot_id` and two indexes), so a v0.34.0 image still runs and reads the old record. Diffs of resources whose versions were deleted under v0.35.0 may be wrong there, and after the old record is dropped a v0.34.0 image shows no diffs taken by earlier releases.
- Next release: the `resource_version.ducklake_snapshot_id` column, which only the old record used, will be dropped. From then on an image of v0.35.x or earlier no longer runs against the upgraded database, so rolling back past that release is no longer possible. You can upgrade to it straight from v0.34.x or earlier, and resources not rebuilt yet are rebuilt by the same rule, but then there is no rolling back to v0.34.x either.
- Database connections: row-level diffs no longer hold PostgreSQL connections of their own, and the database sizing tables in the multi-site guide are lighter.

**Highlights**

- feat(lake): give each resource its own DuckLake record for row-level diffs, and delete versions by rebuilding it (ADR-067) (#903, #905) — deleting a version now rebuilds the resource's row history from the versions that remain, so the deleted rows' bytes are gone from the diff data too, not just unreachable. Deleting a dataset or an organization removes its diff data with the rest of its files, and diff data that has gone missing (a restore of only the database or only storage, a manual delete) is rebuilt from the stored versions the next time it is needed.

**Bug Fixes**

- fix(api): take the AI abstract of a deleted version off the resource (#900) — it stayed on the resource and in search and embeddings when the deletion left the resource empty or nothing wrote a new abstract. Editors' own text, the hidden setting and recorded refusals are kept.

**Performance**

- perf(storage): run deletes behind listing when removing a storage prefix (#906) — locally, removing 20,000 objects went from 2.3 s to 0.7 s; deleting datasets and organizations and the full-data reset use it.

**Documentation**

- docs(adr): ADR-067 is accepted, with how it rolls out: a one-way migration, a separate snapshot column, and rebuilding what is missing (#898, #902).
- docs(site): the landing page shows the 0.34 updates, and its cards are evened out in length and written from the reader's side (#897, #904). The Japanese tagline becomes 「読めて、聞けて、つながる。」.

---

**アップグレード時の注意**

- 行の差分（新しい版で増えた・消えた・変わった行を示す機能）は、DuckLake で動いています。DuckLake は、行のデータを入れたファイルと、どの版にどの行があるかの記録でできています（DuckLake ではこの記録を「カタログ」と呼びます）。これまではサイト全体で 1 つの記録を PostgreSQL のスキーマに置いていましたが、このリリースからはリソースごとに持ち、データファイルの隣に小さな SQLite ファイルとして置きます（ADR-067）。以前のリリースで取り込んだ差分は、そのリソースの記録を保存済みの版のファイルから作り直すまで「行レベルのスナップショットが無い」と表示されます。v0.35.0 は以前の記録を読まず、PostgreSQL への接続に使っていた DuckDB の拡張（`postgres`）も、web と worker のイメージでは `sqlite` に置き換えました（閉域網の環境でも追加の作業は要りません）。作り直しは自動で、サイトごとに毎時 200 リソースずつ進みます。ダッシュボードの「バージョンの補完」を実行すると、待たずに全件を順に作り直します。版の削除は作り直しを待たずに行えます。
- サイト全体の以前の DuckLake の記録（PostgreSQL の `ducklake` スキーマと、ストレージの `lake/main/`）は、作り直しの後も読み書きされずに残ります。**削除するまで、アップグレード後に削除した版やデータセットの行もそこに残ります。** 作り直しが終わり、以前のリリースへ戻さないと決めたら、デプロイ済みのコンテナ内で `node apps/worker/dist/drop-shared-lake-catalog.js --commit` を実行して削除してください（`--commit` なしは報告のみ）。マルチサイト構成ではサイトごとに実行します。作り直しが残っている間は失敗します（システム管理者ガイド）。
- 戻す場合: マイグレーションは追加だけです（`resource_pipeline.lake_catalog_key`、`resource_version.lake_snapshot_id`、索引 2 つ）。適用後のデータベースでも v0.34.0 のイメージは動き、以前の記録を読みます。ただし、v0.35.0 で版を削除したリソースの差分は正しいとは限りません。以前の記録を削除した後に戻すと、以前のリリースで取り込んだ差分は表示されません。
- 次のリリース: 以前の記録だけが使っていた `resource_version.ducklake_snapshot_id` 列を削除する予定です。それ以降は、アップグレード後のデータベースで v0.35.x 以前のイメージは動かず、そのリリースより前へは戻せなくなります。v0.34.x 以前からこのリリースを飛ばして上げることもでき、まだ作り直していないリソースは同じ規則で作り直されますが、その場合も v0.34.x へは戻せません。
- DB の接続: 行の差分が PostgreSQL の接続を使わなくなり、マルチサイトガイドの DB サイズの目安の表が軽くなりました。

**ハイライト**

- feat(lake): 行の差分のための DuckLake の記録をリソースごとに持ち、版の削除を作り直しで行う（ADR-067）（#903、#905）— 版を削除すると、そのリソースの行の履歴を残る版から作り直すので、削除した行のバイト列が、たどれなくなるだけでなく差分のデータからも消えます。データセットや組織の完全削除では、ほかのファイルとともに差分のデータも消します。差分のデータが欠けていたら（データベースかストレージの片方だけを復元した、手で消した等）、次に必要になったときに保存済みの版から作り直します。

**バグ修正**

- fix(api): 削除した版から作った AI 抄録をリソースから外す（#900）— 削除でリソースが空になったときや、新しい抄録が作られないときに、抄録がリソースと検索・埋め込みに残っていました。人が書いた文、非表示の設定、記録済みの拒否は残します。

**パフォーマンス**

- perf(storage): ストレージのプレフィックスを消すとき、一覧の取得の後ろで削除を並行して進める（#906）— ローカルでは 2 万オブジェクトの削除が 2.3 秒から 0.7 秒になりました。データセットと組織の完全削除、全データ削除が使います。

**ドキュメント**

- docs(adr): ADR-067 を採択し、移行の方式（一方向の移行、別のスナップショット列、欠けていたら作り直す）を決めました（#898、#902）。
- docs(site): ドキュメントサイトのトップページに 0.34 の更新を載せ、カードの長さと書きぶりを使う人の目線で揃えました（#897、#904）。日本語のタグラインを「読めて、聞けて、つながる。」にしました。

## [0.34.0] - 2026-10-11

**Upgrade Notes**

- AI: on Bedrock, the default generation model changes from Amazon Nova 2.0 Lite to Claude Haiku 5.5 (`jp.anthropic.claude-haiku-5-5`) (#856), for an AWS environment that omits `bedrock.completionModels` and for `AI_TYPE=bedrock` without a model. Haiku 5.5 is an Anthropic model: **before deploying, submit the Anthropic use-case form in the Bedrock console and subscribe through Marketplace, once per AWS account** (System Admin Guide, "When AI suggestions don't work (Bedrock)"); until then AI metadata suggestions fail. For AI-written resource descriptions (`summaryModel` / `AI_SUMMARY_MODEL`, ADR-053), `jp.anthropic.claude-haiku-5-5` is now the recommended model — it wrote fewer unsupported claims than Sonnet 4.6 at about a thirtieth of the cost (ADR-053, appendix 20) — and it must also be listed in `completionModels`. The description prompt changed; existing descriptions are rewritten only when you press **Rewrite all** on AI Management.
- Reprocessing: table profiles (#822, #826), document text with pages and headings (#831, #839, #844, #852), legacy Office and Ichitaro text (#845, #850) and Markdown text (#887) reach a resource when its file is interpreted again. Content is now indexed in 64KB chunks (#875), and the dashboard's **Rebuild the content search index** notice rebuilds the metadata and content indexes from the stored interpretations (#876), reinterpreting any document or table that lacks the new artifacts — this one action covers all of the above, without fetching external URLs or writing descriptions. The exception is JSON and GeoJSON read as tables (#885): press **Reprocess all** on Resource Processing (or reprocess those resources).
- Search: on OpenSearch, existing datasets match the new extras filters (#893) only after the metadata index is rebuilt, which the notice above includes; no re-analysis is needed.
- The migrations only add (a `resource_pipeline.profile` column, two indexes, the `ai_usage` table), so a v0.33.0 image still runs against the upgraded database if you roll back.
- AWS: the Lambda functions KUKAN deploys move to the `nodejs24.x` runtime, and the pipeline's synth step names Node 24 (#890). The Docker images install pnpm without corepack.

**Highlights**

- feat(mcp): find the passages of documents that match a query, with the page and headings to cite (#831, #843, #864, #867) — the retrieval side of RAG for AI agents, over MCP, leaving the answer to the client's AI. Documents' text is kept with its pages, slides or sheets and headings; `search_passages` finds the matching passages across the catalog with the resource, page and headings to cite, `get_document_outline` lists a document's headings, and `get_document_section` reads a page range or heading. The server's `instructions` tell clients how the tools go together and to search in the catalog's language. Also `GET /api/v1/passages`.
- feat(search): index tables by their profile (ADR-063) (#822, #826, #885) — a CSV/TSV is indexed by its column names, the values of its name and category columns and its free text, rather than by its bytes; locally the index shrank by a third with search quality unchanged. JSON and GeoJSON whose records form a list become tables too, with a table preview, `query_resource`, OData, change tracking and the same profile.
- feat: render Markdown resources and extract their text under headings (#887) — shown formatted, with its source and extracted text, and searched and read through MCP like other documents.
- feat(search): filter datasets by extras keys and values (ADR-062) (#893) — `extras_<key>=<value>` and `res_extras_<key>=<value>` on `GET /api/v1/packages`, and as `fq` fields in the CKAN-compatible `package_search`. Values are compared exactly, and conditions are ANDed.
- feat(admin): record AI usage and show it per hour, day or month in AI Management (#856, #857, #871) — every AI call is recorded with its tokens and an estimated cost, shown on the **Usage and cost** card with this month's projection (also `GET /api/v1/admin/ai-usage`). AI metadata suggestions now default to Claude Haiku 5.5, at well under half of Nova 2.0 Lite's cost with about the same recall.

**Features**

- feat(worker): keep a document's text with its pages, headings and figures (#831, #836, #839, #844) — PDF and Office previews gain an **Extracted text** view with headings, a page list and pages with no text; a workbook is read by sheet and row. Glyphs a PDF font cannot map are left out rather than garbled, and the page says how many were lost.
- feat(worker): extract the text of legacy Office and Ichitaro documents (#845) — XLS, DOC and PPT before 2007, and uncompressed Ichitaro (JTD/JTT), are read with KUKAN's own compound-file reader.
- feat(web): draw an Ichitaro document's original in the preview (EZPZ File JTD), and read every sheet (#850).
- feat(worker): take a PDF's headings from its heading tags where it has no bookmarks (#852).
- feat(web): show column-role reasons to editors only (ADR-063) (#822, #894) — each table column gets a role (name, category, free text, identifier, number or date, number written as text) from its values and field name. The public field list shows the role; the dashboard's resource editor shows why, and for numbers written as text the values that do not read as numbers. Roles cannot be overridden yet.
- feat(search): retry a keyword search that found nothing with fewer of its words (#873) — MCP search does this and says so; `GET /api/v1/packages` takes `match=relaxed`.
- feat: keep site-wide custom metadata as key-value runtime settings (ADR-064) (#862) — values such as a population and its date are edited on Site Management, read by brands with `SiteNumber`, `SiteDate` and `SiteText`, and returned by `GET /api/v1/site/settings`.
- feat(web): edit example search queries one row at a time (#872).
- feat(api): accept the API token in X-KUKAN-API-Key (#830) — for sites behind basic auth, on the REST API, MCP and the CKAN-compatible API.

**Bug Fixes**

- fix(worker): read CSV columns a cast refuses as text instead of dropping rows (#827) — a value such as `- ` among decimals no longer drops rows or makes the file refused as a table.
- fix(worker): tie a row's interpretation to the version it read, not the bytes alone (#878) — after a format label was corrected, a retried run could skip reading the file in the new format.
- fix(web): send the edit page's requests to the package id, so a draft renamed there still saves and publishes (#854).
- chore: prepare for Node 26 while on Node 24 (#890) — the worker fetches external URLs over HTTP/1.1, which HTTP/2 made up to 25 times slower for large files and could crash with an idle-timeout error.

**Performance**

- perf(search): index content in 64KB chunks, and rebuild the larger ones from the dashboard (#875, #876) — locally, dataset search went from about 100 ms to 15 ms and passage search from 150–200 ms to 25 ms. See Upgrade Notes for rebuilding.

**Dependencies**

- build(deps): Next.js 16.4.0, the MCP SDK 1.32.1, Hono 4.13.13, drizzle-orm 0.45.4, the AWS SDK 3.1147, aws-cdk 2.1145 and other updates (#853, #891, #892); `react-markdown` and `remark-gfm` (#887), EZPZ File JTD (#850) and `@cantoo/pdf-lib` in place of `pdf-lib` (#836).

**Documentation**

- docs(adr): ADR-061 proposes moving search to PostgreSQL (#813, #814); ADR-062 and ADR-064 are accepted (#816, #860, #862, #893); ADR-063 proposes indexing tables by profile (#820).
- docs: the tagline becomes "Read, query, connect. A data platform for people and AI.", with the documentation site's landing page regrouped around it (#879, #881); the guides cover the MCP instructions, legacy Office and Ichitaro, JSON tables and Markdown (#849, #870, #895).

**For Developers**

- Node 24.21.0 for development; the places that name the Node version are listed in `docs/node-version.md` (#890). `pnpm eval:passages` and `pnpm eval:mcp` evaluate passage search and MCP answers (#864, #867).

---

**アップグレード時の注意**

- AI: Bedrock の既定の生成モデルが、Amazon Nova 2.0 Lite から Claude Haiku 5.5（`jp.anthropic.claude-haiku-5-5`）に変わりました（#856）。`bedrock.completionModels` を書いていない AWS 環境と、モデルを指定していない `AI_TYPE=bedrock` が対象です。Haiku 5.5 は Anthropic のモデルなので、**デプロイの前に、AWS アカウントごとに一度、Bedrock コンソールで Anthropic のユースケースフォームを提出し、Marketplace でサブスクライブしてください**（システム管理者ガイドの「AI 提案が動かないとき（Bedrock）」）。済ませるまで AI メタデータ提案は失敗します。AI によるリソースの説明（`summaryModel` / `AI_SUMMARY_MODEL`、ADR-053）は、`jp.anthropic.claude-haiku-5-5` を推奨します。Sonnet 4.6 より材料にないことを書く数が少なく、費用は約 30 分の 1 でした（ADR-053 付録 20）。`completionModels` にも載せてください。説明のプロンプトを変えましたが、既存の説明が書き直されるのは、生成AI管理で「すべて作り直す」を実行したときだけです。
- 再処理: 表のプロファイル（#822、#826）、ページと見出し付きの文書のテキスト（#831、#839、#844、#852）、旧形式の Office と一太郎のテキスト（#845、#850）、Markdown のテキスト（#887）は、ファイルを解釈し直したときにリソースへ届きます。本文の索引は 64KB のチャンクで作るようになり（#875）、ダッシュボードの「本文の検索インデックスの作り直し」の案内から、保存済みの解釈をもとにメタデータと本文の索引を作り直せます（#876）。新しい成果物のない文書と表はその中で解釈し直すので、上のすべてにこの 1 つの操作で届きます。外部 URL の取得と説明の生成はしません。例外は、表として読むようになった JSON と GeoJSON（#885）で、「リソースの処理状況」の「すべて再処理」（または該当リソースの再処理）が必要です。
- 検索: OpenSearch では、既存のデータセットが新しい extras の絞り込み（#893）に一致するのは、メタデータの索引を作り直してからです。上の案内の作り直しに含まれ、再解析は要りません。
- マイグレーションは追加だけです（`resource_pipeline.profile` 列、索引 2 つ、`ai_usage` 表）。戻す必要があっても、適用後のデータベースで v0.33.0 のイメージは動きます。
- AWS: KUKAN がデプロイする Lambda 関数のランタイムが `nodejs24.x` になり、パイプラインの synth は Node 24 を指定します（#890）。Docker イメージは corepack を使わずに pnpm を入れます。

**ハイライト**

- feat(mcp): 問いに合う文書の一節を、引用に使うページと見出し付きで探す（#831、#843、#864、#867）— AI エージェントが RAG（検索拡張生成）に使う検索を、MCP で担います。回答を作るのは利用者の AI です。文書のテキストをページ・スライド・シートと見出しとともに持ち、`search_passages` はカタログ全体から一致する一節を、引用に使うリソース・ページ・見出し付きで返します。`get_document_outline` は文書の見出しの一覧を、`get_document_section` はページの範囲や見出しを指定した本文を返します。サーバーの `instructions` で、ツールの組み合わせ方と、カタログの言語で検索することをクライアントに伝えます。`GET /api/v1/passages` でも使えます。
- feat(search): 表を、プロファイルで索引する（ADR-063）（#822、#826、#885）— CSV/TSV を、バイト列ではなく、列名、名称とカテゴリの列の値、自由記述で索引します。ローカルでは検索の質を保ったまま索引が 3 分の 1 小さくなりました。レコードの一覧として読める JSON と GeoJSON も表になり、表のプレビュー、`query_resource`、OData、変更行の追跡、同じプロファイルが使えます。
- feat: Markdown のリソースを整形して表示し、見出しの下にテキストを取り出す（#887）— 整形表示・ソース・抽出テキストを切り替えられ、ほかの文書と同じく検索され、MCP から読めます。
- feat(search): extras のキーと値でデータセットを絞り込む（ADR-062）（#893）— `GET /api/v1/packages` の `extras_<key>=<value>` と `res_extras_<key>=<value>`、CKAN 互換の `package_search` の `fq` で使えます。値は完全一致で比べ、条件は AND です。
- feat(admin): AI の利用を記録し、生成AI管理で時間・日・月ごとに表示する（#856、#857、#871）— すべての AI の呼び出しをトークン数と見積もり費用とともに記録し、「使用量と費用」のカードに今月の見込みとともに示します（`GET /api/v1/admin/ai-usage` でも取れます）。AI メタデータ提案の既定は Claude Haiku 5.5 になり、再現率はほぼそのままに、費用は Nova 2.0 Lite の半分以下です。

**新機能**

- feat(worker): 文書のテキストを、ページ・見出し・図とともに持つ（#831、#836、#839、#844）— PDF と Office のプレビューに「抽出テキスト」が加わり、見出し、ページの一覧、文字のないページを示します。ブックはシートと行で読みます。PDF のフォントで対応の取れない字形は、化けさせずに取り除き、読めなかった数を示します。
- feat(worker): 旧形式の Office と一太郎の文書のテキストを取り出す（#845）— 2007 より前の XLS・DOC・PPT と、非圧縮の一太郎（JTD/JTT）を、KUKAN 自前の複合文書の読み取りで読みます。
- feat(web): 一太郎の文書の原本をプレビューに描き（EZPZ File JTD）、すべてのシートを読む（#850）。
- feat(worker): しおりのない PDF は、見出しのタグから見出しを取る（#852）。
- feat(web): 列の役割の判定理由は、編集者にだけ示す（ADR-063）（#822、#894）— 表の各列に、値と項目名から役割（名称、カテゴリ、自由記述、識別子、数値・日付、文字列表記数値）を付けます。公開ページの項目の一覧には役割を、ダッシュボードのリソースの編集画面にはその理由と、文字列表記数値の列なら数値として読めない値を示します。役割の上書きは、まだできません。
- feat(search): 何も見つからなかったキーワード検索を、語を減らしてやり直す（#873）— MCP の検索はそうしたことを伝え、`GET /api/v1/packages` では `match=relaxed` で使えます。
- feat: サイト全体のカスタムメタデータを、キーと値のランタイム設定として持つ（ADR-064）（#862）— 人口とその時点のような値をサイト管理で編集でき、ブランドは `SiteNumber`・`SiteDate`・`SiteText` で読み、`GET /api/v1/site/settings` も返します。
- feat(web): 検索例クエリを 1 件ずつ編集する（#872）。
- feat(api): API トークンを X-KUKAN-API-Key でも受け付ける（#830）— Basic 認証のかかったサイトで、REST API・MCP・CKAN 互換 API に使えます。

**バグ修正**

- fix(worker): 型の変換に失敗した CSV の列は、行を捨てずにテキストとして読む（#827）— 小数に `- ` のような値が混じっても、行が捨てられたり、ファイルが表として受け付けられなかったりしなくなりました。
- fix(worker): 行の解釈を、バイト列だけでなく、読んだ版に結びつける（#878）— 形式のラベルを訂正したあと、再試行された実行が新しい形式での読み取りを飛ばすことがありました。
- fix(web): 編集画面のリクエストをパッケージの ID に送り、そこで名前を変えた下書きも保存・公開できるようにする（#854）。
- chore: Node 24 のまま Node 26 に備える（#890）— worker の外部 URL の取得を HTTP/1.1 にしました。HTTP/2 では大きなファイルが最大 25 倍遅くなり、アイドルタイムアウトのエラーで落ちることがありました。

**パフォーマンス**

- perf(search): 本文を 64KB のチャンクで索引し、大きいままのものはダッシュボードから作り直す（#875、#876）— ローカルでは、データセット検索が約 100 ms から 15 ms に、一節の検索が 150〜200 ms から 25 ms になりました。作り直しはアップグレード時の注意を参照してください。

**依存関係**

- build(deps): Next.js 16.4.0、MCP SDK 1.32.1、Hono 4.13.13、drizzle-orm 0.45.4、AWS SDK 3.1147、aws-cdk 2.1145 ほかの更新（#853、#891、#892）。`react-markdown` と `remark-gfm`（#887）、EZPZ File JTD（#850）を追加し、`pdf-lib` を `@cantoo/pdf-lib` に置き換えました（#836）。

**ドキュメント**

- docs(adr): ADR-061 で検索を PostgreSQL に移すことを提案し（#813、#814）、ADR-062 と ADR-064 を採択し（#816、#860、#862、#893）、ADR-063 で表をプロファイルで索引することを提案しました（#820）。
- docs: タグラインを「読めて、問えて、つながる。人と AI のためのデータ基盤。」にし、ドキュメントサイトのトップページを組み直しました（#879、#881）。ガイドに、MCP の instructions、旧形式の Office と一太郎、JSON の表と Markdown を書き加えました（#849、#870、#895）。

**開発者向け**

- 開発用の Node は 24.21.0 で、Node のバージョンを書いている箇所は `docs/node-version.md` にまとめました（#890）。`pnpm eval:passages` と `pnpm eval:mcp` で、一節の検索と MCP の答えを評価できます（#864、#867）。

## [0.33.0] - 2026-10-05

**Breaking Changes**

- The job queue moves from SQS (ElasticMQ on Docker Compose) into a `job` table in each site's PostgreSQL database (#736, #737). Jobs left in the old queue are **not** carried over. Before upgrading, open **Job Management** on the old version and check that nothing is queued or processing; apply the upgrade at a quiet time, because for a few minutes while the services are replaced the old web tasks cannot enqueue, and completing an upload can fail. Afterwards, reprocess any resource left queued from **Resource Processing**. A version deletion requested during the switch stays "deleting" for up to an hour, until the worker queues it again. On Docker Compose the `elasticmq` service is gone and the `SQS_*` variables in `.env` are ignored; on AWS each site's SQS queue and DLQ are deleted.
- The CKAN-compatible API now answers as CKAN 2.12 does for reads (#794, ADR-060): `POST` and the `/api/action` path are accepted, ckanapi's token forms work, `fq`, `sort` and facets are interpreted, and a parameter that cannot be honoured answers 409 rather than being ignored (a missing argument also answers 409 instead of 400). The shape of results changes: dataset and organization `extras` are `[{key, value}]` and a resource's extras are spread onto the resource; `author_email`, `url_type` and similar fields follow CKAN; internal and AI fields are removed; an uploaded resource's `url` is its download URL; `package_search` defaults to `rows` 10 and `include_private` false; organization members are not exposed. `package_search` results are now whole datasets in the shape of `package_show`, with `resources`, and with `tags`, `groups` and `organization` as objects rather than names (#760); `formats` is no longer returned (#749). Clients that read names out of these fields need updating.
- Request bodies to `/api/*` are limited to 1 MiB, uploads excepted (#796, #804). A larger body is refused with an RFC 7807 413 before it is parsed, and the connection is closed.

**Upgrade Notes**

- The migrations drop `package.embedding_queued_at` (#747), so an image older than this release cannot run against the upgraded database. If the upgrade goes wrong, move forward rather than back.
- AWS: each environment gains a Cloud Map private namespace (`<env>.internal`), and each site's worker registers in it so the web can wake it (`WORKER_WAKE_URL`). The worker scales on the number of waiting jobs (`KUKAN/Worker` `JobsWaiting`) instead of SQS queue depth. On a multi-site environment the shared stack deploys first, as the pipeline already orders it.
- The worker's default connection pool rises from 3 to 5, and it now runs several jobs at once (`WORKER_CONCURRENCY`, by default the pool minus 2, at most 4) (#768). DuckLake catalog connections are now counted in the multi-site connection budget (#774): a small site budgets 26 connections instead of 20, and some rows of the sizing table move up one database size, so an existing multi-site environment may see a new synth warning.
- Search: a `format_upper` normalizer is added to the index (#749), so the dashboard asks to re-analyse the index once. It rebuilds the index in place, without fetching or reprocessing anything. Dataset search documents are now written through the sync job (#750); renaming an organization or group now reaches its datasets' documents, and an existing mismatch is fixed by the rebuild on Index Management.
- Docker Compose: the pool settings and `WORKER_CONCURRENCY` now reach the containers, on the single-site compose (#768) and the multi-site one (#811). OpenSearch is 3.9.0 (#801); on AWS the managed domain stays on 3.5.

**Highlights**

- feat(queue): move the job queue into PostgreSQL and wake the worker directly (#737) — jobs are rows in the site's own database, written in the same transaction as the change that needs them, so a job can no longer be lost between a commit and a send, or point at a row that was rolled back. The worker does not poll: whoever enqueues tells it at `/wake`, and it works the table until it is empty, then lets its database connection go. A job is leased for 10 minutes and extended while it runs, retried after 5 minutes when it fails, and given up after three failures.
- feat(admin): show background jobs, and let dead jobs be retried or deleted (#738, #748, #751) — the new **Background Job Status** page lists jobs in the order they move (scheduled → waiting → running → dead), grouped by what sets them off: everyday processing, administrator actions and recovery, and migrations after an upgrade. A dead job is kept for 30 days and can be retried or deleted; a version deletion, an organization purge or a purged dataset's change-tracking cleanup that was deleted is queued again within the hour. The page opens on the running total and refreshes every 5 seconds.
- feat(queue): take the jobs a person waits for first, and run several at once (#766, #768) — an upload or an edit is taken ahead of catalog-wide work such as reprocessing every resource, and each worker runs as many jobs at once as its connection pool allows, with the memory-heavy steps still one at a time.
- feat(worker): run CSV interpretation and document text extraction in one reused child process (#791, ADR-059) — a file that runs out of memory now ends that file's step, not the whole worker and every job it held. The child is reused between files and stops after 60 seconds idle. A CSV that did not fit is recorded with `noTableReason` `out-of-memory` and can be read again after moving to a larger task. Text extraction also reads a PDF a page range at a time and an XLSX a row at a time (#769): a 52 MB PDF that peaked at 1.4 GB of heap now takes about 260 MB, and a 21 MB XLSX went from 1.4 GB to 27 MB.

**Features**

- feat: let a resource's extras be set, and serve the CKAN-compatible API as CKAN 2.12 does (#794) — resource `extras` can be set from the REST API and the dataset edit screen. `PUT /resources/{id}` replaces them whole (omitted means empty); CKAN's standard field names and the old health-check keys are reserved and answer 400. For the CKAN changes, see Breaking Changes.
- feat(admin): gather the AI settings on AI Management, and choose the description language there (#759) — semantic search and AI metadata suggestions move from Site Management to AI Management, which now has one card per use of AI, and the language AI resource descriptions are written in can be chosen on screen. The estimate is reread on save, so the cost of rewriting in the new language shows at once.

**Bug Fixes**

- fix(api): check dataset visibility where the database is read, not only in the search index (#762) — for the seconds between making a dataset private and the index hearing of it, an anonymous visitor could still get its title and description from the dataset list, its name from CKAN `package_list`, its document from MCP `search_datasets`, and fragments of its file text from highlights. Facets also showed tag names, formats and licenses used only by private datasets, with a count of 0. Each of these now checks visibility in the database; making a dataset private or deleting it waits up to 5 seconds to update the index before answering.
- fix(search): write dataset search documents through the sync, so none lands out of order (#750) — a rebuild racing an edit could leave a stale title or tags, and a delete racing a write could bring a deleted dataset back into search results.
- fix(search): derive dataset formats from resource documents, so they cannot go stale (#749) — the format filter and facet now read the resources themselves, so a resource whose format changed is found under its new one.
- fix(worker): bound every DuckLake instance and its catalog connections (#774) — version deletion, organization purge, the orphan sweep and dataset purge opened DuckDB without limits, using up to 80% of memory and every core. All now share the worker's 512 MB / 2-thread instance, and catalog connections are pooled. Removing a purged dataset's change-tracking tables moved to a worker job (`drop-lake-tables`), which is retried rather than leaving tables behind.
- fix(admin): refuse a second reprocess of every resource while one is on its way (#808) — pressing **Reprocess all** again emptied the content index under the runs still in progress. The button is disabled while a reprocess is running, and the API answers 409 (`/admin/reindex-metadata` with `includeContent`, and `/admin/jobs/enqueue-all`); `/admin/jobs/stats` reports `reprocessPending`. A run deferred by a fetch rate limit also kept its `rebuildOnly` flag, which it used to drop.
- fix(web): follow a dashboard maintenance notice's work until it is done (#799) — after pressing a one-time action such as Backfill versions, the notice now checks progress every 15 seconds instead of staying until the page was reloaded.
- fix(worker): record a preview whose row groups give no single size (#809) — a preview the parallel writer left with uneven row groups was counted as never checked, so the dashboard showed **Prepare tables for BI tools** for a table just written. An existing notice clears with **Check**.
- fix(web): run the brand tests the customization guide says `pnpm test` picks up (#758) — tests under `brands/<name>/__tests__` were not run.

**Performance**

- perf(search): sync resource search documents only when marked, in batches under one lock (#746) — reprocessing every resource locally went from 1,767 to 561 seconds, and generating missing descriptions from 538 to 70 seconds, with no idle sync jobs.
- refactor(embed): mark stale resource embeddings and embed them in batches (#747) — an embedding is regenerated only when the text it is made from actually changed, 32 resources to a request, instead of re-reading every resource of the dataset on any edit. **Regenerate embeddings** now marks every resource rather than queueing per dataset.
- perf(worker): extract document text a page range or a row at a time (#769) — see Highlights.

**Dependencies**

- build(deps): Next.js 16.3.8, Better Auth 1.7.7, Vitest 5.0.3, Turborepo 2.11.7 and 34 other minor and patch updates (#797). The OpenSearch JavaScript client stays on 3.6.0.
- build(deps): OpenSearch 3.9.0 for Docker Compose (#801).

**Documentation**

- docs(adr): ADR-058 moves the job queue into PostgreSQL and supersedes ADR-002 (#736); ADR-059 runs the worker's heavy processing in one reused child process (#775).
- docs: a reference for how jobs enqueue each other and what they lock, `docs/jobs.md` (#744).
- docs(site): MCP client setup is shown per client, with the transport Claude Code accepts (#757); the site documentation is brought in line with the code (#756, #810), including the upgrade steps for this release in the System Admin Guide.

**For Developers**

- refactor(queue): the job queue is the `@kukan/queue` package rather than an adapter, since it no longer differs between environments; there are three adapters (#798).

---

**破壊的変更**

- ジョブキューを SQS（Docker Compose では ElasticMQ）から、各サイトの PostgreSQL データベースの `job` 表に移しました（#736、#737）。旧キューに残っていたジョブは**引き継がれません**。上げる前に、旧版の「ジョブ管理」でキュー済みと処理中が 0 になっていることを確かめてください。適用は利用の少ない時間に行ってください。サービスの入れ替わりの数分間は、古い web タスクがジョブを積めず、アップロードの完了などが失敗することがあります。適用後、キュー済みのまま残ったリソースがあれば「リソースの処理状況」から再処理してください。切り替えの最中に要求された版の削除は、worker が積み直すまで最大 1 時間「削除中」のまま残ります。Docker Compose では `elasticmq` サービスがなくなり、`.env` の `SQS_*` は読まれません。AWS では各サイトの SQS キューと DLQ が削除されます。
- CKAN 互換 API を、CKAN 2.12 の読み取りに合わせました（#794、ADR-060）。`POST` と `/api/action` のパスを受け付け、ckanapi のトークンの形でも認証でき、`fq`・`sort`・ファセットを解釈します。従えない指定は無視せず 409 を返します（引数の不足も 400 から 409 になります）。結果の形も変わります。データセットと組織の `extras` は `[{key, value}]` に、リソースの extras はリソースの項目として展開します。`author_email`・`url_type` などは CKAN に合わせ、内部の項目と AI の項目は出しません。アップロードしたリソースの `url` はダウンロード URL です。`package_search` の既定は `rows` 10、`include_private` false で、組織のメンバーは出しません。`package_search` の結果は、`package_show` と同じ形のデータセット全体になり、`resources` を含み、`tags`・`groups`・`organization` は名前ではなくオブジェクトになります（#760）。`formats` は返しません（#749）。これらの項目から名前を読んでいるクライアントは、修正が必要です。
- `/api/*` へのリクエストの本文は、アップロードを除き 1 MiB までになりました（#796、#804）。それを超える本文は、読み込む前に RFC 7807 の 413 で断り、接続を閉じます。

**アップグレード時の注意**

- マイグレーションで `package.embedding_queued_at` を削除します（#747）。そのため、適用後のデータベースでは、この版より古いイメージは動きません。問題があったときは、戻さずに新しい版へ進めてください。
- AWS: 環境ごとに Cloud Map のプライベート名前空間（`<env>.internal`）ができ、各サイトの worker がそこに登録されます。web は、その名前（`WORKER_WAKE_URL`）で worker を起こします。worker のスケーリングの指標は、SQS キューの深さから、待っているジョブの数（`KUKAN/Worker` の `JobsWaiting`）に替わります。マルチサイト環境では、パイプラインの順どおり、共有スタックが先にデプロイされます。
- worker の DB 接続プールの既定値が 3 から 5 になり、複数のジョブを同時に処理するようになりました（`WORKER_CONCURRENCY`、既定はプール − 2、最大 4）（#768）。マルチサイトの接続数の予算に、DuckLake のカタログ接続を数えるようになりました（#774）。small のサイトは 20 本ではなく 26 本で見積もり、早見表の一部の行では DB のサイズが 1 段上がります。既存のマルチサイト環境で、synth の警告が新たに出ることがあります。
- 検索: 索引に normalizer `format_upper` を足したため（#749）、ダッシュボードに再解析の案内が一度出ます。再解析は索引をその場で作り直すだけで、外部 URL の取得もファイルの再処理もしません。データセットの検索文書は、同期ジョブを通して書くようになりました（#750）。組織やグループの名前の変更が、配下のデータセットの文書に反映されるようになります。すでにあるずれは、「インデックス管理」の再構築で直ります。
- Docker Compose: DB 接続プールの設定と `WORKER_CONCURRENCY` が、コンテナに届くようになりました。シングルサイト（#768）とマルチサイト（#811）の両方です。OpenSearch は 3.9.0 になりました（#801）。AWS のマネージドドメインは 3.5 のままです。

**ハイライト**

- feat(queue): ジョブキューを PostgreSQL に移し、worker を直接起こす（#737）— ジョブは、サイト自身のデータベースの行になりました。そのジョブを必要とする変更と同じトランザクションで書くので、コミットと送信の間でジョブが失われることも、ロールバックされた行を指すジョブが残ることもなくなりました。worker はポーリングしません。ジョブを積んだ側が `/wake` で知らせ、worker は表が空になるまで処理してから、DB 接続を手放します。ジョブは 10 分のリースで取り、処理中は延長します。失敗すると 5 分後に再試行し、3 回失敗すると打ち切ります。
- feat(admin): バックグラウンドのジョブを表示し、打ち切られたジョブを再投入・削除できるようにする（#738、#748、#751）— 新しい「バックグラウンド処理状況」の画面は、ジョブを進む順（予約 → 待機 → 処理中 → 打ち切り）に並べ、きっかけごとに「日常の処理」「管理者の操作・自動復旧」「システム更新時の移行」に分けて表示します。打ち切られたジョブは 30 日間残り、再投入か削除ができます。削除しても、版の削除、組織の完全削除、完全削除したデータセットの差分取り込みデータの削除は、1 時間以内に積み直されます。画面は処理中の合計を開いた状態で表示し、5 秒ごとに更新します。
- feat(queue): 人が待つジョブを先に取り、複数のジョブを同時に処理する（#766、#768）— アップロードや編集のジョブを、全リソースの再処理のようなカタログ全体の処理より先に取ります。各 worker は、接続プールが許す数だけジョブを同時に処理します。メモリを多く使う段階は、引き続き 1 本ずつです。
- feat(worker): CSV の解釈と文書のテキスト抽出を、使い回す 1 つの子プロセスで行う（#791、ADR-059）— メモリが足りなくなったファイルは、そのファイルの段階だけが終わり、worker ごと、抱えていたジョブごと落ちることはなくなりました。子プロセスはファイルの間で使い回し、60 秒何もしなければ止まります。収まらなかった CSV は `noTableReason` が `out-of-memory` と記録され、大きなタスクに移したあと読み直せます。テキスト抽出は、PDF をページの範囲ごとに、XLSX を行ごとに読むようにしました（#769）。ヒープのピークが 1.4 GB だった 52 MB の PDF は約 260 MB に、21 MB の XLSX は 1.4 GB から 27 MB になりました。

**新機能**

- feat: リソースの extras を設定できるようにし、CKAN 互換 API を CKAN 2.12 と同じ答え方にする（#794）— リソースの `extras` を、REST API とデータセットの編集画面から設定できます。`PUT /resources/{id}` は丸ごと置き換えます（省略すると空になります）。CKAN の標準の項目名と、旧ヘルスチェックのキーは予約済みで、400 を返します。CKAN 側の変更は、破壊的変更を参照してください。
- feat(admin): AI の設定を生成AI管理にまとめ、説明の生成言語をそこで選べるようにする（#759）— 意味検索と AI メタデータ提案の設定を、サイト管理から生成AI管理に移しました。生成AI管理は、AI の用途ごとに 1 枚のカードになります。AI によるリソースの説明を書く言語を、画面で選べるようになりました。保存すると見積もりを読み直すので、新しい言語で書き直す費用がすぐに表示されます。

**バグ修正**

- fix(api): データセットの見える範囲を、検索の索引だけでなくデータベースでも確かめる（#762）— データセットを非公開にしてから索引に反映されるまでの数秒間、匿名の利用者でも、データセット一覧からタイトルと説明を、CKAN `package_list` から名前を、MCP `search_datasets` から文書を、ハイライトからファイル本文の断片を取得できました。ファセットも、非公開のデータセットにしか付いていないタグ名・フォーマット・ライセンスを件数 0 で表示していました。いずれもデータベースで見える範囲を確かめるようにしました。非公開にする操作と削除は、応答の前に最大 5 秒待って索引を更新します。
- fix(search): データセットの検索文書を同期を通して書き、順序が入れ替わらないようにする（#750）— 再構築と編集が重なるとタイトルやタグが古いまま残り、削除と書き込みが重なると、削除したデータセットが検索結果に戻ることがありました。
- fix(search): データセットのフォーマットをリソースの文書から求め、古くならないようにする（#749）— フォーマットの絞り込みとファセットは、リソース自体を読むようになりました。フォーマットを変えたリソースは、新しいフォーマットで見つかります。
- fix(worker): DuckLake のすべてのインスタンスとカタログ接続に上限を設ける（#774）— 版の削除、組織の完全削除、孤立したオブジェクトの掃除、データセットの完全削除は、上限なしで DuckDB を開いており、メモリの 80% とすべてのコアまで使えました。今後はどれも worker の 512 MB・2 スレッドのインスタンスを共有し、カタログ接続はプールします。完全削除したデータセットの差分取り込みの表の削除は、worker のジョブ（`drop-lake-tables`）に移しました。失敗しても表が残らず、再試行されます。
- fix(admin): 全リソースの再処理が進行中のあいだ、2 回目を受け付けない（#808）— 「すべて再処理」をもう一度押すと、まだ流れている処理の下で、本文の索引をもう一度空にしていました。再処理の実行中はボタンを無効にし、API は 409 を返します（`/admin/reindex-metadata` の `includeContent` と `/admin/jobs/enqueue-all`）。`/admin/jobs/stats` は `reprocessPending` を返します。また、取得のレート制限で延期した処理が `rebuildOnly` を落としていたのも直しました。
- fix(web): ダッシュボードの一回きりの処理の通知が、処理が終わるまで進み具合を追う（#799）— 「バージョンの補完」などを押したあと、ページを読み直すまで通知がそのままでした。15 秒ごとに進み具合を確かめるようにしました。
- fix(worker): 行グループの大きさが 1 つに決まらないプレビューも記録する（#809）— 並列の書き出しで行グループの大きさが揃わなかったプレビューが、まだ確かめていない表として数えられ、書いたばかりの表についてダッシュボードが「BI ツールへの配信を整える」と促していました。すでに出ている通知は「確認する」で消えます。
- fix(web): カスタマイズのガイドどおり、ブランドのテストを `pnpm test` で走らせる（#758）— `brands/<name>/__tests__` のテストが実行されていませんでした。

**パフォーマンス**

- perf(search): リソースの検索文書は、印が立ったものだけを、1 つのロックの下でまとめて同期する（#746）— ローカルでの全リソースの再処理は 1,767 秒から 561 秒に、不足分の説明の生成は 538 秒から 70 秒になり、空振りの同期ジョブがなくなりました。
- refactor(embed): 古くなったリソースの埋め込みに印を立て、まとめて生成する（#747）— 埋め込みは、元になるテキストが実際に変わったときだけ、32 件ずつ生成します。以前は、どんな編集でもデータセットの全リソースを読み直していました。「埋め込みの再生成」は、データセットごとにジョブを積むのではなく、全リソースに印を立てるようになりました。
- perf(worker): 文書のテキストを、ページの範囲ごと・行ごとに取り出す（#769）— ハイライトを参照してください。

**依存関係**

- build(deps): Next.js 16.3.8、Better Auth 1.7.7、Vitest 5.0.3、Turborepo 2.11.7 ほか、34 件の minor・patch 更新（#797）。OpenSearch の JavaScript クライアントは 3.6.0 のままです。
- build(deps): Docker Compose の OpenSearch を 3.9.0 に更新（#801）。

**ドキュメント**

- docs(adr): ADR-058 でジョブキューを PostgreSQL に移し、ADR-002 を置き換えました（#736）。ADR-059 で、worker の重い処理を使い回す 1 つの子プロセスで行うことにしました（#775）。
- docs: ジョブどうしの積み合いと、それぞれが取るロックの参照資料 `docs/jobs.md` を追加（#744）。
- docs(site): MCP クライアントの設定を、クライアントごとに、Claude Code が受け付ける接続方式で示すようにしました（#757）。サイトの文書をコードに合わせ（#756、#810）、システム管理者ガイドにこの版の上げ方を加えました。

**開発者向け**

- refactor(queue): ジョブキューは環境による違いがなくなったので、アダプターではなく `@kukan/queue` パッケージにしました。アダプターは 3 つになります（#798）。

## [0.32.1] - 2026-09-27

**Upgrade Notes**

- AWS: the Athena workgroup for CloudFront access logs is now one per environment, `kukan-<env>-logs`, instead of one per site (#733). A workgroup does not limit which databases a query can read, so a per-site workgroup looked like a site boundary it was not; which site's log you read is set by the database name in `FROM` (`kukan_<env>_<site>_logs.cloudfront`). On a multi-site environment the deploy creates the shared workgroup and deletes the per-site ones (`kukan-<env>-<site>-logs`), together with their query history. The tables and the logs themselves are unchanged, and each site's `CdnLogWorkGroup` stack output now names the shared workgroup.

---

**アップグレード時の注意**

- AWS: CloudFront アクセスログ用の Athena ワークグループを、サイトごとから環境に 1 つ（`kukan-<env>-logs`）にしました（#733）。ワークグループはクエリが読めるデータベースを制限しないため、サイトごとに分けると実際にはないサイトの境界があるように見えていました。どのサイトのログを読むかは `FROM` のデータベース名（`kukan_<env>_<site>_logs.cloudfront`）で決まります。マルチサイト環境ではデプロイ時に共通のワークグループが作られ、サイトごとのワークグループ（`kukan-<env>-<site>-logs`）はクエリ履歴とともに削除されます。テーブルとログ自体は変わらず、各サイトのスタック出力 `CdnLogWorkGroup` は共通のワークグループ名を指します。

## [0.32.0] - 2026-09-27

**Highlights**

- feat(api): run resource queries in a child process so one query cannot take the web server down (#720) — DuckDB used to run inside the web process, so a query that hit the container's memory limit got the whole web server killed, taking public pages and the API down with it. Memory a query allocated also stayed with the process after it finished, so the first heavy query survived and the second one crashed. Queries (`POST /api/v1/resources/{id}/query` and MCP `query_resource`) now each run in their own child process: the web server stops a child before it reaches the memory limit and answers 400, a timeout answers 408, and a caller that disconnects stops its query at once. The child gets only an allow-listed environment — no database password, auth secret or cloud credentials. In a 512 MB container, two full-width sorts in a row used to kill the container on the second; both now complete, and what the process keeps afterwards dropped from about 500 MB to 120 MB.
- feat(infra): log CloudFront requests per site and make them queryable from Athena (#731) — on AWS, every site now writes CloudFront access logs to its own bucket, kept for `cdnLogRetentionDays` (default 90). Each line records the client IP, User-Agent, URI and query string, status, time taken and whether the cache served it; cookies are not logged. The stack also creates a Glue table and an Athena workgroup for each site, so a traffic burst can be queried as soon as it is noticed, without writing a table definition first; their names are in the stack outputs `CdnLogTable` and `CdnLogWorkGroup`. The logs cost only S3 storage and writes, a few cents a month at a million requests; Athena bills per query. In opt-in regions (af-south-1, ap-east-1 …) CloudFront cannot deliver to the bucket, so those sites get no logs and synth warns.

**Upgrade Notes**

- Docker Compose: the object storage image changes from `pgsty/minio` to `pgsty/silo` (#705), the same project under its new name — the old name stopped receiving releases, security fixes included. Storage format and settings are compatible and existing volumes carry over; nothing to do.
- AWS: the web service now scales on CPU utilization (target 60%) instead of requests per target (#729). The deploy replaces the scaling policy in place.
- The worker now identifies itself as `KUKAN/<version>` when fetching resources and checking links (#713), instead of the HTTP client's default. If a publisher's server filters by User-Agent, that is what it will see.

**Features**

- feat(worker): name the worker in its User-Agent, with a contact URL only for a public site (#713) — the servers the worker fetches from could not tell what the requests were for or whom to contact. A contact URL is added (`KUKAN/<version> (+<URL>)`) only when asked for: `USER_AGENT_URL` on Docker Compose, `nameSiteInUserAgent: true` on an AWS site. Whether a site is public cannot be read from its address, so a closed site's URL is never sent by default; setting it on a site behind Basic auth or an IP allowlist stops synth.

**Bug Fixes**

- fix(web): make the dataset edit page say what is saved, what previews, and which field blocks publishing (#712) — a draft's missing fields (URL name, organization, license) are now marked on the fields themselves, not only in the list above the publish button. The resource card states the preview limits (10 MB for Office files and JSON/GeoJSON, the first 1 MB of text), and that adding, editing, deleting or replacing a resource is saved immediately while reordering needs "Save order".
- fix(api,web): name each dashboard refusal with a problem type and translate it (#710) — the API returned every refusal as `about:blank` with an English message, so the dashboard could neither tell them apart nor show them in Japanese. Refusals reachable from the dashboard now carry an RFC 9457 `type` (sysadmin only, role required, duplicate name, what publishing is missing, and so on) and the screens translate them. The English `detail` is unchanged for API clients and logs.
- fix(web): translate the shared schemas' validation messages in forms (#709), and Zod's default wording for length, email and URL checks (#714) — form errors such as the URL-name format or "http/https only" showed in English on a Japanese screen.
- fix(api): accept a direct upload whose filename is not ASCII (#707) — `POST /api/v1/resources/{id}/upload` failed with 500 for a name like `人口統計.csv`. The name is now read as UTF-8, and stored in the object's metadata RFC 2047-encoded, which S3 decodes. Uploads from the web screen were not affected.
- fix(worker): log every failed health check with its HTTP status (#715) — a 404 or 403 left nothing in the log, so a blocked link could not be told from a dead one without signing in.

**Performance**

- perf(infra): scale the web service on CPU utilization instead of request count (#729) — every page saturates the CPU first, and a fixed 1,000 requests per minute per task fitted no size: a small task tops out near 500 a minute, a large one near 3,000. Scale-out waits 180 seconds between steps, scale-in 300.

**Dependencies**

- build(docker): Node 24.21.0 on Alpine 3.24.2 as the base image (#725), up from 24.18.0.
- chore(docker): object storage image `pgsty/silo` (#705) — see Upgrade Notes.

**Documentation**

- docs(adr): ADR-057 proposes reading a plain-table XLSX as a table, with rules deciding and AI only proposing the range (#716); ADR-032 records the options for isolating queries from the web process (#717); ADR-055 is marked accepted with step 1 shipped (#708).
- docs(mcp): the catalog and dataset tools describe what they return (#727).

---

**ハイライト**

- feat(api): リソースへのクエリを子プロセスで実行し、1 本のクエリで web サーバーが落ちないようにする（#720）— DuckDB は web のプロセスの中で動いていたため、コンテナのメモリ上限に達したクエリは web サーバーごと停止させ、公開ページと API も巻き添えになっていました。クエリが確保したメモリは終わった後もプロセスに残るので、重いクエリの 1 本目は通り、2 本目で落ちていました。今回から、クエリ（`POST /api/v1/resources/{id}/query` と MCP の `query_resource`）は 1 本ずつ専用の子プロセスで動きます。web サーバーはメモリ上限に達する前に子を止めて 400 を返し、タイムアウトは 408 を返し、呼び出し元が切断すればすぐに止めます。子に渡す環境変数は許可したものだけで、DB のパスワード・認証の secret・クラウドの資格情報は渡しません。512 MB のコンテナで全列のソートを 2 回続けると 2 回目でコンテナが落ちていましたが、2 回とも完了するようになり、実行後にプロセスに残るメモリは約 500 MB から 120 MB になりました。
- feat(infra): CloudFront のリクエストをサイトごとに記録し、Athena から読めるようにする（#731）— AWS では、すべてのサイトが CloudFront のアクセスログを専用のバケットに書くようになりました。保持期間は `cdnLogRetentionDays`（省略時 90 日）です。1 行ごとに、アクセス元の IP・User-Agent・URI とクエリ文字列・ステータス・応答時間・キャッシュに当たったかが残ります。Cookie は残しません。スタックはサイトごとに Glue のテーブルと Athena のワークグループも作るので、アクセスの集中に気づいたらテーブル定義を書かずにすぐクエリできます。名前はスタック出力の `CdnLogTable` と `CdnLogWorkGroup` にあります。ログの費用は S3 の保存と書き込みだけで、月 100 万リクエストで数セントです。Athena はクエリごとの課金です。オプトインリージョン（af-south-1・ap-east-1 など）では CloudFront がバケットに配信できないため、そのサイトにはログを作らず、synth で警告を出します。

**アップグレード時の注意**

- Docker Compose: オブジェクトストレージのイメージが `pgsty/minio` から `pgsty/silo` に替わります（#705）。同じプロジェクトの改名後の名前で、旧名ではセキュリティ修正を含むリリースが止まっています。保存形式も設定も互換で、既存のボリュームはそのまま引き継がれます。作業は要りません。
- AWS: web サービスのスケーリングの指標が、タスクあたりのリクエスト数から CPU 使用率（目標 60%）に替わります（#729）。デプロイ時にスケーリングのポリシーが差し替わります。
- worker がリソースの取得とリンクの検査で `KUKAN/<バージョン>` と名乗るようになりました（#713）。以前は HTTP クライアントの既定値でした。公開元のサーバーが User-Agent で振り分けている場合は、この名前が見えます。

**新機能**

- feat(worker): worker が User-Agent で名乗り、連絡先の URL は公開サイトだけに付ける（#713）— worker が取得しに行く先のサーバーからは、何のためのアクセスで、誰に連絡すればよいのかが分かりませんでした。連絡先の URL（`KUKAN/<バージョン> (+<URL>)`）は、明示したときだけ付けます。Docker Compose では `USER_AGENT_URL`、AWS ではサイトの `nameSiteInUserAgent: true` です。公開サイトかどうかはアドレスからは判断できないため、既定では閉じたサイトの URL を送りません。Basic 認証や IP 許可リストのあるサイトで有効にすると synth が止まります。

**バグ修正**

- fix(web): データセット編集ページで、何が保存されるか・何がプレビューされるか・どの欄が公開を止めているかを示す（#712）— 下書きで足りない項目（URL 識別子・組織・ライセンス）を、公開ボタンの上の一覧だけでなく、その欄自体にも示すようにしました。リソースのカードには、プレビューの上限（Office ファイルと JSON・GeoJSON は 10 MB、テキストは先頭 1 MB）と、リソースの追加・編集・削除・差し替えはその場で保存され、並び順の変更だけは「並び順を保存」で確定することを表示します。
- fix(api,web): 管理画面に返す拒否ごとに problem type を付け、翻訳して表示する（#710）— API はすべての拒否を `about:blank` と英語のメッセージで返していたため、管理画面では理由を区別できず、日本語でも表示できませんでした。管理画面から届く拒否に RFC 9457 の `type`（sysadmin のみ・ロール不足・名前の重複・公開に足りない項目など）を付け、画面で翻訳します。API を直接使う人とログのため、英語の `detail` は変わりません。
- fix(web): フォームで、共有スキーマの検証メッセージ（#709）と、Zod 既定の文字数・メールアドレス・URL の検査の文言（#714）を翻訳する — URL 識別子の形式や「http/https のみ」などのエラーが、日本語の画面でも英語のまま出ていました。
- fix(api): ASCII 以外の文字を含むファイル名の直接アップロードを受け付ける（#707）— `POST /api/v1/resources/{id}/upload` に `人口統計.csv` のような名前を送ると 500 になっていました。名前を UTF-8 として読み、オブジェクトのメタデータには S3 がデコードする RFC 2047 の形で保存します。Web 画面からのアップロードは影響を受けていませんでした。
- fix(worker): ヘルスチェックの失敗は、HTTP ステータス付きで毎回ログに出す（#715）— 404 や 403 ではログに何も残らなかったため、サイトにサインインしないと、遮断なのかリンク切れなのかを見分けられませんでした。

**パフォーマンス**

- perf(infra): web サービスのスケーリングを、リクエスト数ではなく CPU 使用率で行う（#729）— どのページも先に CPU が上限に達し、タスクあたり 1 分 1,000 件という固定値はどのサイズにも合いませんでした（small は 1 分 500 件前後、large は 3,000 件前後で頭打ち）。スケールアウトは 180 秒、スケールインは 300 秒の間隔を空けます。

**依存関係**

- build(docker): ベースイメージを Node 24.21.0 / Alpine 3.24.2 に更新（#725）。以前は 24.18.0 でした。
- chore(docker): オブジェクトストレージのイメージを `pgsty/silo` に変更（#705）— アップグレード時の注意を参照。

**ドキュメント**

- docs(adr): ADR-057 で、素直な表の XLSX をテーブルとして解釈する案（判定は規則、AI は範囲の提案に限る）を提案（#716）。ADR-032 に、クエリを web のプロセスから切り離す選択肢を記録（#717）。ADR-055 を採用済みとし、Step 1 の実装を記録（#708）。
- docs(mcp): カタログとデータセットのツールが、何を返すかを説明するようにした（#727）。

## [0.31.0] - 2026-09-24

**Highlights**

- feat: serve a public table as an OData feed for BI tools (#673) — Tableau, Power BI and Excel can now open a KUKAN table by pasting a URL. Every public resource with a table preview gets a read-only OData v4 feed (`/odata/v1/resources/{id}` with its `$metadata`, paged `Rows` and `Rows/$count`), and the resource page has an "OData" button that hands out that URL. Only public resources are served — the feed runs without a viewer, so a private table is a 404 even to its owner — and the route sits outside session authentication altogether. Rows are identified by the publisher's primary key where one is usable, otherwise by a synthetic `RowId`. The feed reads the preview straight from object storage, fetching only the byte ranges a page needs (the first page of a one-million-row table costs about 0.18 MB), and pages end at row-group boundaries. Column names are passed through as they are; a table whose headers are not valid OData identifiers is refused as a whole for now, and the button stays visible with the reason and the offending headers. When too many requests arrive at once the feed queues them and then answers 429 with `Retry-After`. On AWS, CloudFront caches `/odata/*` for up to 10 minutes, so withdrawing a page (making the dataset private, deleting the resource, purging the served version) takes at most that long to reach every reader.

**Upgrade Notes**

- Previews created before this release do not record how many rows each row group holds, so the feed cuts their pages conservatively and may refuse wide tables it could otherwise serve. A sysadmin sees "Prepare tables for BI tools" on the dashboard while any remain; running it reads the stored previews and records the figure, and rebuilds the few written with old settings — all from stored files, without refetching from the publisher. It is not urgent: the feed works without it.
- On Docker Compose, consider setting `mem_limit` on the web service (a commented-out line is in `compose.yml`). The feed sizes its concurrency from the memory the container can see, and without a limit that is the whole host's — which on a box also running PostgreSQL, OpenSearch and MinIO overstates it. The AWS deployment now sets this itself (#700).

**Features**

- feat(web): open a resource's dashboard row from its public status view (#677) — the processing-status dialog a manager sees on a public resource now ends with "Manage this resource", which opens the dataset's edit page in a new tab with that resource's row already open. Renaming, replacing the file, setting the primary key and deleting all live there, and reaching it used to mean going back to the dashboard list and finding the dataset again.
- feat(web): say when a search answered by keyword alone (#676) — when the query embedding or the vector search fails, search falls back to keyword matching without an error, so the results simply change. The dataset list now says so in one quiet line where the semantic search toggle sits. A site with semantic search switched off shows nothing, as before.

**Bug Fixes**

- fix(api): refuse a floating-point column as a primary key (#678) — binary floating point does not map one-to-one to decimal notation (`1.0` and `1` become the same key), so it cannot be an identifier shared with other systems; OData excludes it from key types for the same reason. Setting such a key is now refused, and the picker keeps the column visible but disabled with the reason. Keys already configured are left as they are — only changing the setting is refused.
- fix(search): rebuild the metadata index by overwriting, so it never looks empty (#703) — the rebuild used to delete every dataset and resource document before writing them back. For those few seconds the index looked empty, public search returned nothing, and the worker's index monitor could take it for a lost index and requeue everything. The rebuild now overwrites in place and removes only the documents that no longer have a row behind them — which also cleans up content documents under stale datasets, which the old wipe left behind.
- fix(infra): give each container its task's memory limit, so the process can see it (#700) — Fargate applies the task's memory limit on a cgroup the container cannot read, so the process saw the host's memory and the OData feed would have run four times the concurrency a 512 MB task affords. The web and worker containers now carry the same limit as their task. Startup logs a warning when the feed's capacity was computed from host memory.

**Performance**

- perf(api): keep the OData feed's DuckDB instances between pages, and open DuckDB in one place (#694) — a small page drops from about 29 ms to 10 ms and a 3.8 MB page from 112 ms to 79 ms (local median).
- perf(api): budget each query slot at what it was measured to cost (#702) — a query adds up to about 1.3 × its DuckDB memory limit + 165 MB to the process, not just the limit, so the feed's share of memory is now computed from that (a 1 GB container runs 6 feed slots instead of 8). The query API's wait queue grows from 8 to 16.
- refactor(api): give every DuckDB instance its own spill directory, and read the query sandbox's preview in place (#690) — two in-memory instances in one process that spilled to disk at the same time could read each other's temporary files and fail. The CSV interpretation step, which is designed to spill on large files, was the most exposed.

**Dependencies**

- build(deps): move document text extraction to officeparser 8 (#691) — DOCX, XLSX and PPTX text is byte-for-byte the same as before; PDF text now breaks at paragraphs rather than at every visual line.
- build(deps): vitest 5 (#693), dotenv 18 (#688), `@duckdb/node-api` 1.5.5-r.5 (#686), OpenSearch image digest (#681), and grouped minor and patch updates (#683, #682).

---

**ハイライト**

- feat: 公開中の表を BI ツール向けに OData で配信する（#673）— Tableau・Power BI・Excel に URL を貼るだけで、KUKAN の表を開けるようになりました。テーブルプレビューのある公開リソースごとに、読み取り専用の OData v4 フィード（`/odata/v1/resources/{id}` と `$metadata`、ページングされた `Rows`、`Rows/$count`）を用意し、リソースページの「OData」ボタンからその URL を渡せます。配信するのは公開リソースだけです — 閲覧者なしで可視性を判定するので、非公開の表は所有者にも 404 になります。この経路はセッション認証の外にあります。行は、使える主キーがあれば公開者の主キーで、無ければ合成キー `RowId` で識別します。プレビューはオブジェクトストレージから直接、そのページに要るバイト範囲だけを読みます（100 万行の表の先頭ページで約 0.18 MB）。ページは行グループの境界で区切ります。列名は加工せずに出すため、OData の識別子にならない見出しを持つ表は当面リソースごと断ります。その場合もボタンは薄く表示したまま、理由と該当する見出しを示します。同時アクセスが多いときは待ち行列に入れ、あふれた分は `Retry-After` 付きの 429 を返します。AWS では CloudFront が `/odata/*` を最大 10 分キャッシュするため、ページの取り下げ（データセットの非公開化・リソースの削除・配信中の版のパージ）がすべての利用者に届くまで最大でその時間がかかります。

**アップグレード時の注意**

- このリリースより前に作られたプレビューには、行グループごとの行数が記録されていません。そのため配信は安全側に倒して 1 ページを小さく切り、本来は配信できる列の多い表を断ることがあります。残件がある間、sysadmin のダッシュボードに「BI ツールへの配信を整える」が出ます。実行すると保存済みのプレビューを読んで行数を記録し、古い設定で作られた一部のプレビューは作り直します。いずれも保存済みのファイルから行い、公開元からの再取得は発生しません。急ぐ操作ではなく、実行しなくても配信は動きます。
- Docker Compose では、web サービスに `mem_limit` を設定することを検討してください（`compose.yml` にコメントアウトした行があります）。フィードは同時実行数をコンテナから見えるメモリで決めるため、上限が無いとホスト全体のメモリで計算します。PostgreSQL・OpenSearch・MinIO が同居するホストでは実際より多く見積もることになります。AWS デプロイでは今回から自動で設定されます（#700）。

**新機能**

- feat(web): 公開画面の処理ステータスから、ダッシュボードのリソース行を開く（#677）— 管理権限のある人が公開画面のリソースで開く処理ステータスのダイアログの末尾に「このリソースを管理」を追加しました。データセットの編集ページを別タブで開き、そのリソースの行を展開した状態で表示します。名前の修正・ファイルの差し替え・主キーの設定・削除はすべてそこにあり、これまではダッシュボードの一覧まで戻ってデータセットを探し直す必要がありました。
- feat(web): 検索がキーワード一致だけで答えたときに、そう表示する（#676）— クエリの埋め込みやベクトル検索に失敗すると、検索はエラーを出さずにキーワード一致だけで答えるため、結果が変わっても気づけませんでした。データセット一覧の意味検索トグルの位置に、その旨を控えめな 1 行で表示します。サイト全体で意味検索をオフにしている場合は、従来どおり何も表示しません。

**バグ修正**

- fix(api): 浮動小数点の列を主キーに指定できないようにする（#678）— 二進の浮動小数点数は十進表記と 1 対 1 に対応せず（`1.0` と `1` が同じキーになる）、他のシステムと共有できる識別子になりません。OData がキーの型から除外しているのも同じ理由です。こうした列を主キーに設定しようとすると断るようにし、選択画面では列を残したまま押せない状態にして理由を表示します。設定済みのキーはそのまま残し、断るのは設定を変えるときだけです。
- fix(search): メタデータ索引の再構築を上書きで行い、空に見える瞬間をなくす（#703）— 再構築は、書き戻す前にデータセットとリソースの文書をすべて消していました。その数秒間は索引が空に見え、公開検索が 0 件を返し、ワーカーの索引監視が「索引の消失」と判断して全件を再処理に回すことがありました。今回から上書きで再構築し、DB に対応する行が無くなった文書だけを消します。古いデータセットの配下に残っていたコンテンツ文書も、あわせて消えるようになりました（以前の全消しでは残っていました）。
- fix(infra): 各コンテナにタスクと同じメモリ上限を設定し、プロセスから見えるようにする（#700）— Fargate はタスクのメモリ上限を、コンテナからは読めない cgroup にかけています。そのためプロセスにはホストのメモリが見えており、512 MB のタスクで OData フィードが本来の 4 倍の同時実行数で動くところでした。web と worker のコンテナに、タスクと同じ上限を設定しました。フィードの容量をホストのメモリから計算したときは、起動時に警告をログに出します。

**パフォーマンス**

- perf(api): OData フィードの DuckDB インスタンスをページ間で使い回し、DuckDB を開く処理を 1 か所にまとめる（#694）— 小さなページで約 29 ms → 10 ms、3.8 MB のページで 112 ms → 79 ms になりました（ローカル、中央値）。
- perf(api): クエリ 1 本分のメモリ予算を実測値で見積もる（#702）— クエリ 1 本がプロセスに上乗せするメモリは、DuckDB のメモリ上限そのものではなく最大で約「1.3 × 上限 + 165 MB」でした。フィードに回すメモリをこの値から計算するようにしました（1 GB のコンテナでフィードの枠が 8 から 6 になります）。クエリ API の待ち行列は 8 から 16 に深くしました。
- refactor(api): DuckDB インスタンスごとに専用の一時書き出し先を与え、クエリサンドボックスはプレビューをその場で読む（#690）— 同じプロセスの 2 つのインメモリインスタンスが同時にディスクへ書き出すと、互いの一時ファイルを読んで失敗することがありました。大きなファイルで書き出すことを前提にした CSV の解釈処理が、最も影響を受けやすい箇所でした。

**依存関係**

- build(deps): 文書のテキスト抽出を officeparser 8 に移行（#691）— DOCX・XLSX・PPTX のテキストは従来とバイト単位で同じです。PDF のテキストは、見た目の 1 行ごとではなく段落ごとに改行されるようになりました。
- build(deps): vitest 5（#693）、dotenv 18（#688）、`@duckdb/node-api` 1.5.5-r.5（#686）、OpenSearch イメージのダイジェスト（#681）、マイナー・パッチ更新のまとめ（#683・#682）。

## [0.30.4] - 2026-09-18

**Features**

- feat(infra): report deploy outcomes to Slack when a webhook is configured (#668) — until now the only way to know a deployment had finished was to open the CodePipeline console, and a failure is the case where noticing late costs the most. Setting `deployNotification: true` on an environment posts the outcome of every pipeline execution there, success and failure alike. The webhook URL is not configuration: the stack creates the secret that holds it, so an environment can carry the notification resources before anyone has decided where the messages go — until an operator pastes a URL in, the function says so in its log and returns, and the deploy still succeeds. A message names the outcome, the deployed commit, the sites the execution updated (linked when they set `domainName`), the release notes when the commit is a release, and the pipeline execution itself. An environment that omits the setting gets none of the resources.

---

**新機能**

- feat(infra): webhook を設定したときだけデプロイの結果を Slack に通知する（#668）— これまでデプロイが終わったことを知る手段は CodePipeline のコンソールを開くことだけで、失敗は特に、気づくのが遅れるほど損が大きいものでした。環境に `deployNotification: true` を置くと、その環境のパイプライン実行の成否が、成功も失敗も Slack に流れます。webhook URL は設定ファイルに書きません — 格納先のシークレットはスタックが作るので、メッセージの宛先を決める前に通知の仕組みだけ用意しておけます（貼られるまでの間、関数はその旨をログに書いて何もせず、デプロイは成功します）。通知には、成否・デプロイしたコミット・更新したサイト（`domainName` があればリンクになります）・リリース時はリリースノートへのリンク・パイプライン実行へのリンクが入ります。設定を置かない環境には、通知用のリソースが 1 つも作られません。

## [0.30.3] - 2026-09-18

**Bug Fixes**

- fix(web): keep the search box in step with the query in the URL (#662) — clicking a search example on the dataset page changed the results and the URL but left the text already in the box. The form's input is uncontrolled, and React writes `defaultValue` only when it mounts: arriving from another page remounted it and hid the problem, while moving within `/dataset` did not. The organization and group search forms had the same shape and are fixed with it.

- fix(docker): keep the package managers out of the runtime images (#664) — the images carried a pnpm that nothing in them runs. It is unpacked for the build stages, and every stage derived from the one that unpacked it, so it reached production along with the packages it bundles — four HIGH advisories reported against an image that never invokes it. It is now prepared where only the build stages see it, and the installers the Node image ships (npm, corepack, the yarn shims) are removed with it: on a production container each is a command that fetches an unpinned package manager over the network.

**Performance**

- build(docker): the images are a third smaller (#665) — both runtime stages ended by taking ownership of everything they had just copied, and that rewrites every file into a layer of its own. The copies now arrive owned instead. The worker image goes from 1,030 MB to 661 MB and the web image from 773 MB to 538 MB, which is also what a registry push and a task start no longer have to move. Nothing about running them changes.

---

**バグ修正**

- fix(web): 検索ボックスを URL のクエリに追従させる（#662）— データセットページで検索例をクリックすると、結果と URL は変わるのに入力欄が元のままになることがありました。フォームの入力欄が非制御で、React が `defaultValue` を反映するのはマウント時だけのためです。他ページから来た場合は再マウントされるため気づかれず、`/dataset` 内の遷移でのみ起きていました。組織・グループの検索フォームも同じ構造だったため、あわせて直っています。

- fix(docker): ランタイムイメージからパッケージマネージャを外す（#664）— イメージは、その中の何も実行しない pnpm を積んでいました。ビルドステージのために展開されたものが、そこから派生する全ステージに引き継がれ、同梱パッケージごと本番まで届いていたものです（**一度も起動しないイメージに対して HIGH 4 件**が報告されていました）。展開先をビルドステージだけが見る場所に移し、Node イメージ由来のインストーラ（npm・corepack・yarn のシム）も削除しています — 本番コンテナではいずれも「バージョン未固定のパッケージマネージャをネットワークから取得して実行するコマンド」だからです。

**性能**

- build(docker): イメージが 3 分の 1 小さくなりました（#665）— 両ランタイムステージが、直前にコピーしたもの全体の所有者を変えて終わっていました。これは全ファイルを新しいレイヤーに書き直す操作です。コピーの時点で所有者を設定するようにしました。worker イメージは 1,030MB → 661MB、web イメージは 773MB → 538MB になり、**レジストリへの push とタスク起動時の pull もその分減ります**。起動方法は何も変わりません。

## [0.30.2] - 2026-09-18

**Bug Fixes**

- fix(docker): keep sharp's platform binaries in the worker image (#657) — the worker image built since 0.30.0 crashed on boot with `Could not load the "sharp" module using the linuxmusl-x64 runtime`: `sharp` (used to shrink images before writing an abstract, ADR-053) ships its module and libvips as optional dependencies, which the worker's `--no-optional` install drops. The image now copies them back in the way it already does for DuckDB's binding. Nothing else changes — no migration, no code — so a deployment that rolled back on 0.30.x can move forward with this release.

---

**バグ修正**

- fix(docker): worker イメージに sharp のプラットフォームバイナリを残す（#657）— 0.30.0 以降の worker イメージは起動時に `Could not load the "sharp" module using the linuxmusl-x64 runtime` でクラッシュしていました。`sharp`（抄録生成前の画像縮小に使用、ADR-053）はモジュール本体と libvips を optional dependency として配布しており、worker の `--no-optional` インストールで落ちていたためです。DuckDB のバインディングと同じ方法でイメージに戻します。マイグレーションもコード変更もなく、0.30.x でロールバックしたデプロイはこのリリースで前進できます。

## [0.30.1] - 2026-09-18

**Highlights**

- **The AI abstracts can now be switched on from a deployment.** 0.30.0 shipped them behind `AI_SUMMARY_MODEL`, but nothing carried that setting into a running system: the AWS stacks never injected it, the worker task — where abstracts are written — had no generation model granted at all, and Docker Compose did not pass it to the containers. On AWS the model is now `bedrock.summaryModel` in the environment definition, injected into both the web and the worker task with the matching `InvokeModel` grant; on Docker Compose `AI_SUMMARY_MODEL` in `.env` reaches the containers. A model that is not in `completionModels` is refused when the environment is synthesized rather than logged at worker startup and quietly left off.
- **Per site, on top of the environment.** A multi-site environment sets `bedrock` once and adjusts it with `sites[].bedrock`: one site can name a cheaper model, leave abstracts off with `summaryModel: undefined`, or turn AI off entirely with `bedrock: false`, while the rest keep the environment's. The per-site entry layers over the environment's the way `overrides` does. Existing environments are untouched — the synthesized templates are byte-identical until a `summaryModel` is set — and a worker on a site that writes no abstracts is granted no generation models.

**Features**

- feat(infra): wire the abstract model into deployments, per site on AWS (#654)

---

**ハイライト**

- **AI による説明を、配備の設定から有効化できるようになりました。** 0.30.0 は `AI_SUMMARY_MODEL` で有効化する形で出荷しましたが、その設定を稼働中のシステムへ届ける経路がありませんでした。AWS のスタックは注入しておらず、説明を書く側の worker タスクには生成モデルの権限が一切なく、Docker Compose もコンテナへ渡していませんでした。AWS では環境定義の `bedrock.summaryModel` で指定し、web / worker 両方のタスクへ `InvokeModel` の許可とあわせて注入されます。Docker Compose では `.env` の `AI_SUMMARY_MODEL` がコンテナに届きます。`completionModels` に無いモデルは、worker の起動時ログで黙って無効になるのではなく、環境の合成（synth）時点で拒否されます。
- **環境の設定にサイトごとの上書きを重ねられます。** マルチサイト環境では `bedrock` を環境で一度決め、`sites[].bedrock` で調整します。あるサイトだけ安いモデルにする、`summaryModel: undefined` で説明を生成しない、`bedrock: false` で AI 自体を切る — 他のサイトは環境の設定のままです。サイト側の指定は `overrides` と同じ方式で環境の設定に重ねられます。既存環境には影響しません — `summaryModel` を指定するまで合成されるテンプレートはバイト単位で同一で、説明を書かないサイトの worker には生成モデルの権限が付きません。

**機能**

- feat(infra): 抄録モデルを配備へ配線、AWS ではサイト単位に指定可能（#654）

## [0.30.0] - 2026-09-18

**Required After Upgrading**

- **Regenerate the embeddings.** Migration `0046` moves the semantic-search vector from the package to the resource (ADR-054) and drops the three package columns, so every existing vector is gone and nothing rebuilds them on its own. **The dashboard prompts for it** while any resource is outside semantic search — without that prompt the failure is silent, because a catalog with no vectors does not error, it falls back to keywords and answers. Follow the prompt, or run **Regenerate embeddings** on the search admin page (`POST /api/v1/admin/reindex-embeddings`); rebuilding the metadata index queues the same work. Nothing is re-fetched and no file is reprocessed. A rolling update is safe in the meantime: images from before this release query the dropped columns, and their vector leg failing degrades the search to keyword-only rather than erroring (#625, #647).
- **Re-analyse the search index.** The Japanese analysis on the query side changed (#636), and an index's analysis is fixed when the index is created — re-sending documents to it does not apply a new one. The dashboard shows a one-time prompt while the live index predates the current analysis, and running it re-reads stored text without fetching anything (#628).

**Highlights**

- **Resources now carry an AI-written abstract (ADR-053).** At the end of the pipeline, a model reads the file and writes a short description of what is in it, shown on the resource page — a table from its column layout and first rows, a PDF or an image usually whole. There is nothing to adopt, unlike metadata suggestions: it is generated as resources are registered and rewritten when a file is replaced. Each abstract states how much of the file it was written from, and names the version it came from, so a description left behind by a replaced file says so instead of passing for current. Where nothing could be written the page gives the reason — over the size limit, a format the model cannot read, or bytes that are not the format the resource declares. **An abstract can be taken down but not replaced in this release.** An editor with rights to the resource can hide one — off the page, out of the search index, and out of the embedding, with the text kept for when it goes back — through `PUT /api/v1/resources/{id}/summary`, which no screen reaches yet. Replacing it with one's own text is withheld: the override left the row describing the sentence it replaced, and that is to be settled before an editor can produce the state. The feature is off unless `AI_SUMMARY_MODEL` names a model, because abstracts are generated per resource and the bill scales with the catalog; the site settings page estimates the scope and cost of a bulk generation before it runs, and the language is a runtime setting. On Bedrock the model has to be granted as well as named: add it to `bedrock.completionModels` in the environment definition and redeploy, which is what puts it in `AI_COMPLETION_MODELS` and grants `InvokeModel`. A Claude Sonnet 4.6 class model is what these are measured against; the Bedrock default, a single Nova Lite, cannot write them — forced JSON breaks and a scanned document comes back invented — so the recommended model has to be added to that list rather than settled for. An Anthropic model also needs the account's use-case form submitted and a one-time Marketplace subscribe; Titan and Nova need neither. The system administrator guide covers all of it (#602).
- **Semantic search now works file by file rather than dataset by dataset (ADR-054).** A dataset's vector used to be one average of everything it held, which resembled none of its subjects: a dataset of many sheets computed a centroid that answered no question about any one of them. Each resource is embedded on its own instead, and results name which file matched and why: by meaning, by its AI-written abstract, or by its contents, with the similarity shown alongside. Measured offline on the golden set against the same model and catalog, moving the unit takes the vector leg's recall of short everyday wording from 65% to 89% and overall nDCG from 86% to 92%, with no query left without a candidate above the similarity floor (#625).
- **Agents get both of the above, not just the browser.** The MCP tools were handed the same objects the web is and dropped them while building their text, so an agent asking which table to open got a list of datasets — the question restated. `search_datasets` now names the files a dataset matched on and what each match is on account of, which is the half that cannot be guessed: a match by meaning means the query's words appear nowhere in that file. `get_resource` carries the abstract, how much of the file it was written from, and the version it describes — an agent cannot otherwise tell a summary of a hundred rows from one of the whole table, or a description of v1 beside a v5 file (#649).
- **Text lifted out of a file no longer outvotes what a dataset says about itself.** A word can appear once in one free-text answer among a thousand, and the index let that single chunk speak for the whole dataset — a survey whose respondents happened to use a word outranked the documents whose abstracts are about it. Content matches are still counted, at a lower weight; on the golden set, removing them entirely costs 5 points, so they earn their place (#635).
- **A politely phrased question no longer constrains what a document must contain.** The general Japanese stopword list was applied to extracted text on the query side, which dropped ordinary words a document actually uses, while the request forms a question is wrapped in became terms the document was required to contain. Document text now has its own query analyzer: the request boilerplate goes, and nothing else (#636).

**Features**

- feat: write AI-generated abstracts for resources (ADR-053) (#602)
- feat(search): embed per resource and name the resource a semantic hit matched (ADR-054) (#625)
- feat(search): rebuild the index when the Japanese analysis has moved on (#628) — the prompt appears only while the live index predates the current analysis, and clears itself once the rebuild completes.
- feat(api): serve only the hiding half of the abstract override (#653) — the body is strict, so an override sent beside a hide is refused rather than dropped. The pipeline's guards ship regardless, declining to overwrite an editor's text and to rewrite a hidden abstract.
- feat(mcp): give agents the abstract and the file a search matched (#649) — the tool descriptions say so too, since that is what an agent reads to decide what a call will give it.
- feat(search): prompt to rebuild the embeddings a migration left empty (#647) — counted per resource against the current model key, and quiet while a package's generation is still pending.

**Improvements**

- perf(search): stop one chunk of a file from speaking for the dataset (#635)
- perf(search): weigh the vector leg so it can carry an answer keyword search never found (#622)

**Bug Fixes**

- fix(search): stop a polite word from deciding what a document must contain (#636)
- fix(worker): refuse bytes that are not the format the resource declares (#626) — a dead link answered with an error page is not a PDF, and feeding those bytes to a model produced a description of the error page. The resource now records the mismatch as its reason instead.
- fix(worker): find the title row in a CSV that starts with a byte-order mark (#637)
- fix(web): say what the name rule actually rejects (#640) — the message named a narrower rule than the validator applies.
- fix(api): show a dataset's tags in the same order on every screen (#642)
- fix(api): say the connection is closing when an upload is refused, and do it from the request rather than the route (#641, #643)

**Documentation**

- The documentation site covers the abstracts, the per-resource search, and the reprocessing actions — including two that predate this release and had never been written down: rebuilding the search index and reprocessing content. All four now sit in one table saying what each rebuilds, whether it fetches anything, and when to run it. The administrator guide also says what enabling abstracts takes on Bedrock, which the example alone did not: the default allow-list holds one model, Nova Lite, and the recommended one has to be added to it and the environment redeployed (#644, #645, #646, #651).

**Chores**

- build(deps): bump the minor-and-patch group with 16 updates (#607)
- build(deps): bump the actions group with 3 updates (#606)
- build(deps-dev): bump prettier-plugin-astro to 1.0.0 (#609)
- ci: run the unit tests beside lint and typecheck instead of behind them (#633)
- ci: hold the integration Postgres data directory in memory (#629)

---

**アップグレード後に必要な作業**

- **埋め込みベクトルを再生成してください。** マイグレーション `0046` はセマンティック検索のベクトルをパッケージからリソースへ移し（ADR-054）、パッケージ側の 3 列を削除します。既存のベクトルはすべて失われ、自動で作り直されることはありません。意味検索の対象外になっているリソースがある間、**ダッシュボードに案内が表示されます**。案内を出しているのは、この失敗が無言だからです — ベクトルが 1 本も無いカタログでも検索はエラーにならず、キーワードのみに縮退して結果を返します。案内から実行するか、検索管理画面の**埋め込みベクトルの再生成**（`POST /api/v1/admin/reindex-embeddings`）を実行してください（検索インデックスの再構築でも同じ処理が投入されます）。再取得もファイルの再処理も行いません。その間のローリング更新は安全です。本リリース以前のイメージは削除済みの列を参照しますが、ベクトル脚の失敗は検索を失敗させずキーワードのみに縮退させるためです（#625, #647）。
- **検索インデックスを再解析してください。** 検索側の日本語解析を変更しました（#636）。解析方法はインデックス作成時に決まるため、同じインデックスに文書を送り直しても新しい解析は適用されません。稼働中のインデックスが現在の解析より古い間、ダッシュボードに一度きりの案内が表示されます。保存済みのテキストを読み替えるだけで、外部からの取得は行いません（#628）。

**ハイライト**

- **リソースに AI が書いた説明が付きます（ADR-053）。** パイプラインの最後でモデルがファイルを読み、中身を短く説明した文をリソースページに表示します。表なら列の構成と先頭の行から、PDF や画像は多くの場合その全体から書かれます。メタデータ提案と違い**採用の操作はありません** — リソースの登録時に生成され、ファイルを差し替えれば書き直されます。各説明には**どこまで読んで書いたか**と、どの版から生成したかが併記されるため、差し替え後に取り残された説明が最新のものとして通ることがありません。生成できなかった場合はその理由（サイズ上限超過、モデルが読めない形式、登録された形式と中身が違う）が表示されます。**このリリースでは、抄録を取り下げることはできますが、差し替えはできません。** リソースの編集権限を持つ編集者は `PUT /api/v1/resources/{id}/summary` で非表示にできます — ページからも検索インデックスからも埋め込みからも外れ、本文は残るので戻せます。ただし**管理画面からの経路はまだ無く**、API を直接呼びます。本文を自分の文に差し替える操作は見送りました。上書きすると、置き換えられた文の来歴が行に残るためで、編集者がその状態を作れるようにする前に整理すべきと判断しました。この機能は `AI_SUMMARY_MODEL` にモデル名を設定するまで無効です — 抄録はリソース 1 件ごとに生成され、費用がカタログの規模に比例するためで、一括生成の前にはサイト管理画面が対象件数と推定費用を表示します。生成言語はランタイム設定です。**Bedrock では指定するだけでなく、そのモデルの利用を許可する必要があります** — 環境定義の `bedrock.completionModels` に追加して再デプロイしてください。これが `AI_COMPLETION_MODELS` への注入と `InvokeModel` の IAM 許可を行います。**推奨は Claude Sonnet 4.6 相当**です。Bedrock の既定は Nova Lite 1 本ですが、**Nova は抄録には使えません** — 実測で強制 JSON が壊れ、スキャン文書では内容を捏造しました。既定で妥協せず、推奨モデルをリストに追加してください。Anthropic のモデルは、あわせてアカウントでの利用ユースケースフォームの提出と、一度きりの Marketplace サブスクライブも必要です（Titan / Nova はどちらも不要）。手順はシステム管理者ガイドにあります（#602）。
- **セマンティック検索がデータセット単位からファイル単位になりました（ADR-054）。** 従来はデータセットが持つすべてを平均した 1 本のベクトルで、どの主題にも似ていない重心になっていました — シートを多く持つデータセットの重心は、そのどの 1 枚についての問いにも答えません。リソースごとに埋め込むよう変更し、検索結果には**どのファイルが一致したか**と、その根拠（意味・AI による説明・本文）を類似度とともに表示します。同じモデル・同じ母集団でのオフライン測定では、単位の変更によりベクトル脚の生活語 Recall@10 が 65% → 89%、overall nDCG が 86% → 92% となり、類似度の下限を 1 件も超えない問いが無くなりました（#625）。
- **上記 2 つがエージェントにも届きます。** MCP のツールは Web と同じオブジェクトを受け取りながら、テキスト整形時にそれらを捨てていました。「どの表を開けばよいか」を尋ねたエージェントに返るのがデータセットの一覧では、問いを言い換えただけです。`search_datasets` は一致したファイル名と**一致の根拠**を返すようになりました。根拠は推測できない情報です — 意味で一致した場合、検索語はそのファイルのどこにも現れません。`get_resource` は抄録に加えて、**どこまで読んで書いたか**と**どの版を説明しているか**を返します。これが無いと、100 行の要約か表全体の要約かも、v5 のファイルに付いた v1 の説明かも判別できません（#649）。
- **ファイルから抽出した本文が、データセット自身の記述を上回らなくなりました。** ある語が 1000 件の自由記述のうち 1 件に一度現れるだけでも、その 1 チャンクがデータセット全体を代表してしまっていました — 回答者がたまたまその語を使ったアンケートが、その語について書かれた文書を上回る状態です。本文一致は引き続き数えますが、重みを下げました。ゴールデンセットでは本文を完全に外すと 5 ポイント下がるため、本文にも相応の価値があります（#635）。
- **丁寧な言い回しの質問が、文書に含まれるべき語を決めてしまうことがなくなりました。** 抽出テキストの検索側に一般的な日本語ストップワードを適用していたため、文書が実際に使う普通の語（「こと」「もの」等）が落ち、一方で質問を包む依頼表現（「〜を教えてください」）はそのまま文書が含むべき語になっていました。文書本文には専用のクエリアナライザーを用意し、依頼表現だけを落として他は落としません（#636）。

**機能**

- feat: リソースの AI 生成抄録（ADR-053）（#602）
- feat(search): リソース単位の埋め込みと、意味一致したリソース名の表示（ADR-054）（#625）
- feat(search): 日本語解析が更新されたときのインデックス再構築（#628）— 案内は稼働中のインデックスが現在の解析より古い間だけ表示され、完了すると自動的に消えます。
- feat(api): 抄録に対する編集者の操作のうち非表示のみを提供（#653）— ボディは `.strict()` なので、非表示に添えて上書きを送ると黙って捨てるのではなく拒否します。パイプラインのガード（編集者の文を上書きしない、非表示のものを再生成しない）は従来どおり出荷されます。
- feat(mcp): AI による説明と、検索が一致させたファイルをエージェントへ（#649）— ツールの description も更新しました。エージェントはそれを読んで呼び出しを決めるためです。
- feat(search): マイグレーションで空になった埋め込みの再生成を促す案内（#647）— 現在のモデルキーに対してリソース単位で数え、生成待ちのパッケージがある間は表示しません。

**改善**

- perf(search): 1 つのチャンクがデータセット全体を代表しないように（#635）
- perf(search): キーワード検索が見つけられない答えをベクトル脚が運べるよう重み付け（#622）

**バグ修正**

- fix(search): 丁寧語が文書の必須語を決めてしまう問題を修正（#636）
- fix(worker): 登録された形式と異なるバイト列を拒否（#626）— リンク切れでエラーページが返ってきたものは PDF ではなく、そのバイト列をモデルに渡すとエラーページの説明が生成されていました。現在は不一致を理由として記録します。
- fix(worker): BOM で始まる CSV のタイトル行を正しく検出（#637）
- fix(web): 名前の規則が実際に何を拒否するのかを表示（#640）— 実際のバリデーションより狭い規則を案内していました。
- fix(api): データセットのタグの並び順をすべての画面で統一（#642）
- fix(api): アップロード拒否時に接続を閉じる旨を伝え、ルートではなくリクエスト側で処理（#641, #643）

**ドキュメント**

- ドキュメントサイトに抄録・リソース単位検索・再処理の各操作を追加しました。本リリース以前から存在しながら記載が無かった 2 つ（検索インデックスの再構築、コンテンツの再処理）を含め、4 つの操作を 1 つの表にまとめ、何を作り直すか・外部から取得するか・いつ実行するかを揃えています。管理者ガイドには、Bedrock で抄録を有効にするのに何が要るかも追記しました — 既定の許可リストは Nova Lite 1 本で、推奨モデルを追加して再デプロイする必要があります（#644, #645, #646, #651）。

**雑務**

- build(deps): minor/patch グループ 16 件の更新（#607）
- build(deps): actions グループ 3 件の更新（#606）
- build(deps-dev): prettier-plugin-astro を 1.0.0 へ更新（#609）
- ci: ユニットテストを lint・typecheck の後ろではなく並行して実行（#633）
- ci: 統合テストの Postgres データディレクトリをメモリ上に配置（#629）

## [0.29.0] - 2026-09-11

**Breaking Changes**

- The `account` table loses its `issuer` column and the unique index on `(issuer, accountId)` (migration `0043`). Better Auth added that column as a required field in 1.7.0 and withdrew it in 1.7.3, going back to identifying accounts by `(providerId, accountId)` as 1.6 did; it no longer writes the column, and from 1.7.3 it validates the schema at startup and refuses to insert an account while a column it never writes is `NOT NULL`. Once this migration has run, **images from 0.17.0 through 0.28.0 can no longer authenticate against the database**, because they look accounts up by the dropped column. Two consequences follow, the same ones the 1.6 shim removal had in 0.22.0. On ECS, a rolling update applies the migration from the new worker before the old web tasks are replaced, so sign-ins handled by those tasks fail until the rollout completes, and rolling the image back afterwards does not restore authentication — recover by rolling forward. On Docker Compose, `up -d --build` recreates services one at a time, so stop the application first (`docker compose --env-file .env --env-file .env.prod --profile prod down`) and then bring the new version up. No backfill or data migration is needed, and existing accounts and sessions are unaffected (#594).

**Highlights**

- Better Auth moves to 1.7.3, which restores the 1.6 account schema. Upstream withdrew the `issuer` identity key it had introduced in 1.7.0, on the grounds that the backfill it demanded was not something a production service could safely coordinate, and committed to leaving the core schema unchanged for the rest of v1. KUKAN follows by dropping the column outright: nothing reads it — not the core, and not the OAuth plugins, whose issuer is provider configuration rather than a column on the account (#594).
- React moves to 19.3.0 and the DuckDB binding to 1.5.5-r.4. Both were held back from the routine dependency bump and upgraded on their own, because one decides what counts as a hydration mismatch on every dataset page and the other reads CSV column names and drives the DuckLake catalog. Each was verified against the suites that exercise it — the hydration tests on hosts in three time zones, and the lake suite against a real catalog (#592, #593).

**Features**

- feat(auth): upgrade better-auth to 1.7.3 and drop the account issuer (#594) — migration `0043` drops the column and its unique index, in that order, because MySQL would otherwise rebuild the index on `accountId` alone. No dedup is needed here: every account is a credential account whose `accountId` is the user id, so the 1.6 key is already unique. The deploy note is recorded alongside the 0.22.0 one in the deployment specification, in both languages.

**Bug Fixes**

- fix(db): stop `create-user` writing the dropped account issuer (#594) — the bootstrap script still set the column and imported the helper that derived it, which 1.7.3 no longer exports, so creating the first sysadmin would have failed. It went unnoticed because the package typechecked `src` alone; `scripts` is checked too now, as the API and lake packages already did.

**Chores**

- chore(deps): upgrade react to 19.3.0 (#592)
- chore(deps): upgrade `@duckdb/node-api` to 1.5.5-r.4 (#593)
- build(deps): bump the GitHub Actions group (#548)
- ci: skip the code checks for a release's version-only bump (#591) — a release changes a CHANGELOG entry and the root `package.json` version line, and the whole suite ran against a diff that cannot affect it. The three jobs' detection steps move into one shared action, which treats the root manifest as a non-code change when its diff is the version line alone; any other edit there still runs everything.

---

**破壊的変更**

- `account` テーブルから `issuer` 列と `(issuer, accountId)` の一意インデックスを削除します（マイグレーション `0043`）。この列は Better Auth が 1.7.0 で必須項目として追加し、1.7.3 で撤回したものです。1.7.3 は 1.6 と同じ `(providerId, accountId)` によるアカウント識別に戻り、この列に書き込まなくなりました。さらに起動時のスキーマ検証が入り、自身が書き込まない `NOT NULL` 列があるとアカウントの INSERT を拒否します。このマイグレーションを適用した DB に対して、**0.17.0 から 0.28.0 までのイメージは認証できなくなります** — 削除した列でアカウントを引くためです。帰結は 0.22.0 の 1.6 シム削除と同じ 2 つです。ECS のローリング更新では、新しい Worker がマイグレーションを適用してから旧 Web タスクが入れ替わるまでの間、旧タスクが処理するサインインが失敗します。また適用後にイメージだけロールバックしても認証は戻りません — ロールフォワードで復旧してください。Docker Compose では `up -d --build` がサービスを個別に作り直すため、先に `docker compose --env-file .env --env-file .env.prod --profile prod down` でアプリケーションを止めてから新バージョンを起動してください。バックフィルやデータ移行は不要で、既存のアカウントとセッションは影響を受けません（#594）。

**ハイライト**

- Better Auth を 1.7.3 に更新し、1.6 のアカウントスキーマに戻ります。上流は 1.7.0 で導入した `issuer` による識別キーを撤回しました。理由は、この列が要求するバックフィルを本番サービスが安全に調整できるものではなかったというものです。あわせて v1 系の期間中はコアスキーマを変更しないことを表明しています。KUKAN は列ごと削除します。この列を読むものが何もないためです — コアも読みませんし、OAuth プラグインの issuer はプロバイダ設定値であって account の列ではありません（#594）。
- React を 19.3.0 に、DuckDB のバインディングを 1.5.5-r.4 に更新しました。どちらも定例の依存更新から外し、単独で上げています。前者はデータセットページごとにハイドレーションの不一致判定を左右し、後者は CSV の列名読み取りと DuckLake カタログの操作そのものを担うためです。それぞれ該当する検証を行いました — ハイドレーションのテストを 3 つのタイムゾーンのホストで、lake のテストを実カタログに対して実行しています（#592, #593）。

**新機能**

- feat(auth): better-auth を 1.7.3 に更新し account の issuer を削除 (#594) — マイグレーション `0043` は一意インデックスを列より先に落とします。逆順だと MySQL がインデックスを `accountId` 単独で作り直してしまうためです。重複解消は不要です。全アカウントが資格情報アカウントで `accountId` はユーザー ID なので、1.6 のキーは既に一意です。デプロイ時の注意は 0.22.0 のものと並べて実装仕様書に日英で記録しました。

**バグ修正**

- fix(db): `create-user` が削除した account の issuer を書き込まないようにする (#594) — ブートストラップ用スクリプトがまだこの列を設定し、その値を導出するヘルパーを import していました。1.7.3 はこのヘルパーを公開していないため、最初の sysadmin の作成が失敗するところでした。このパッケージが `src` だけを型検査していたため気づけませんでした。API と lake のパッケージが既にそうしているように、`scripts` も型検査するようにしました。

**その他**

- chore(deps): react を 19.3.0 に更新 (#592)
- chore(deps): `@duckdb/node-api` を 1.5.5-r.4 に更新 (#593)
- build(deps): GitHub Actions のグループ更新 (#548)
- ci: バージョン行だけのリリースでコードチェックをスキップ (#591) — リリースが変えるのは CHANGELOG のエントリとルート `package.json` のバージョン行だけなのに、影響しようのない差分に対してテスト一式が走っていました。3 つのジョブの判定を 1 つの共有アクションにまとめ、ルートのマニフェストは差分がバージョン行だけならコード変更として扱わないようにしました。それ以外の編集が混ざれば従来どおり全て走ります。

## [0.28.0] - 2026-09-11

**Highlights**

- Dataset pages no longer break their own hydration over the clock. The server formatted times in whatever zone its container ran in — UTC — while the browser formatted the same instant in the viewer's, so React found two different strings for one element, reported the mismatch and threw the subtree away on every dataset page. Times are now formatted in the site's own zone up to and through hydration, where the two renders are compared, and in the viewer's zone from the first update after. A crawler and a reader without JavaScript keep a real time in the HTML, and only viewers outside the site's zone see the text settle (#576).
- That zone is a setting of its own: `TIME_ZONE`, an IANA name defaulting to `Asia/Tokyo`, settable per site in CDK. An unknown name is refused where it is written rather than where it is read — CDK fails the synth, and the web parses it once at startup — so a typo cannot turn every page into a 500 after a deploy (#576).
- A DuckLake load that keeps failing now stops asking. After three counted failures a version's row-level history is given up on and the version says so (`ingest-failed`), instead of being handed back to the queue for as long as the site runs. Failures are counted by the handler that failed and at most once per lease period, so the pipeline's own immediate retry does not spend the budget in seconds (#572, #578, #579).
- Uploads stream to storage instead of being held in memory. A 100 MB file used to be buffered whole, twice over, before the first byte reached the object store; the body is now piped through as it arrives, an over-large body is refused with `413` rather than by running the process out of memory, and a truncated multipart body no longer takes the process down with an uncaught error (#571).
- Editing a dataset no longer queues an embedding job per keystroke-sized save. Embeds are debounced per package over a one-minute window, and rebuilding the search index no longer drags every embedding along with it — `POST /api/v1/admin/reindex-embeddings` queues embeddings on their own, and the search administration screen offers the three rebuilds separately (#573, #574).
- The worker scales in on work, not on visibility. Scale-in read only the visible queue depth, so a queue holding a thousand jobs read as empty the moment each had been picked up once and the service scaled in with the work still there — measured on a live site as zero visible against 1,300 in flight, with the task count flapping. Depth is now visible plus in flight (#579).

**Features**

- feat(config): add `TIME_ZONE`, the zone the site renders times in (#576) — validated as an IANA name in `packages/shared/src/env.ts`, handed to next-intl as the request config's `timeZone` so the server and the client agree, carried in `compose.yml` with a default, and exposed as a per-site `timeZone` in CDK (rejected on the environment entry when `sites` is declared, like the other site-scoped fields). An empty value means unset, as with the other optional variables. Documented in the system administrator guide in both languages.
- feat(api): create the resources sent with a package (#575) — `POST /api/v1/packages` now accepts `resources[]` and creates them in the same transaction as the package, up to 500 per request, instead of silently dropping them. Pipeline jobs are queued in batches after the transaction commits and a queue or index failure leaves the package and its resources in place rather than failing the create; the response carries the created resources. CKAN clients that post a dataset with its files in one call now work as they expect.
- feat(admin): rebuild embeddings on their own (#574) — `POST /api/v1/admin/reindex-embeddings` queues an embedding for every package as its own job type, and the search administration screen presents metadata index, resource content index, and embeddings as three separate operations with the same button treatment. External URLs are not refetched by any of them, which the screen now says.

**Bug Fixes**

- fix(web): render times in the site's zone until hydration, then the viewer's (#576) — `formatDateTime` takes an optional `timeZone` and no longer reads the host clock through `Date` getters; `DateTime` and `CompactDate` format in the site's zone while a `useSyncExternalStore` hook reports the render as pre-hydration, and in the viewer's zone after. Times inside translated sentences took a preformatted string as an argument and could not be rendered twice, so they go through the same hook. Tests hydrate server HTML produced in a zone the test host is not in, and a control case confirms that a render depending on the host zone still reports the mismatch.
- fix(worker): terminal state for repeatedly failing lake ingests, and in-flight-aware scale-in (#572, #578, #579) — `lake_ingest_failures`, `lake_ingest_failed_at` and `lake_ingest_queued_at` on `resource_version`; a failure counts at most once per `LAKE_INGEST_LEASE_MS` and the third sets `ingest-failed`. The hourly requeue takes its lease with an `UPDATE ... RETURNING` on the database clock and repeats its predicates inside the statement, so two workers racing on the same row cannot both hand it out under `READ COMMITTED`. Worker scale-in measures visible plus in-flight messages and scales in only at zero; the lower bound stays at zero tasks, because stopping a task cuts off whatever it is interpreting.
- fix(api): stream multipart uploads to storage instead of buffering the body (#571) — the upload route parses the multipart body with busboy and pipes the file straight to the storage adapter. The request is metered as it arrives so a chunked body without a `Content-Length` cannot exceed the limit, a file of exactly the limit is accepted where it used to be refused, and error listeners on the file stream and on drained parts keep a truncated body from raising an uncaught error. Over-large bodies now answer `413` (`PayloadTooLargeError`).
- fix(api): debounce embed jobs per package (#573) — a package takes a one-minute claim on the database clock before an embed is queued, so a burst of saves costs one job instead of one per save, and the job is scheduled to run after the window closes. The claim is a row, not a lock: a failure to queue releases it rather than leaving the package silent until the next edit.
- test(infra): give the CDK synth tests room under CPU contention (#584) — the synth snapshots time out on a loaded CI runner; the infra project gets its own timeout rather than the suite-wide default.

**Chores**

- chore(deps): raise patch and minor versions across the workspace (#587) — hono, next-intl, undici, zod, openai, hyparquet, lucide-react, jszip, the AWS SDK clients, aws-cdk, eslint, typescript-eslint, Playwright, postcss and the Google Analytics client.
- chore(deps): upgrade astro to 7.3.2 (#589) — documentation site only.

---

**ハイライト**

- データセットページが日時のせいでハイドレーションに失敗しなくなりました。サーバーは自分のコンテナのゾーン（UTC）で日時を整形する一方、ブラウザは同じ時刻を閲覧者のゾーンで整形していたため、React は 1 つの要素に 2 つの文字列を見つけて不一致を報告し、データセットページのたびに部分木を捨てて描き直していました。日時は、2 つの描画が比較されるハイドレーションまではサイト自身のゾーンで、その直後の更新からは閲覧者のゾーンで整形します。クローラーや JavaScript なしの閲覧者にも日時が HTML に残り、文字が入れ替わるのはサイトのゾーン外から見ている閲覧者だけです（#576）。
- そのゾーンは独立した設定になりました。`TIME_ZONE`（IANA 名、既定 `Asia/Tokyo`）で、CDK ではサイト単位に指定できます。知らない名前は読む場所ではなく書く場所で弾きます — CDK は synth で失敗し、Web は起動時に 1 回だけ解析するので、打ち間違いがデプロイ後の全ページ 500 になることはありません（#576）。
- 失敗し続ける DuckLake 取り込みが、いつまでも再投入されなくなりました。数えられた失敗が 3 回に達した版は行レベル履歴を諦め、版がその旨（`ingest-failed`）を示します。失敗は失敗したハンドラが 1 リース期間に高々 1 回だけ数えるので、パイプライン自身の即時再試行が数秒で予算を使い切ることはありません（#572, #578, #579）。
- アップロードがメモリに溜め込まれず、ストレージへ流れるようになりました。100 MB のファイルは最初の 1 バイトがオブジェクトストアに届く前に丸ごと、しかも二重に保持されていました。本体は届いたそばから流し、大きすぎる本体はプロセスをメモリ切れにするのではなく `413` で断り、途中で切れた multipart が未処理例外でプロセスを落とすこともなくなりました（#571）。
- データセットの編集で、保存のたびに埋め込みジョブが積まれることがなくなりました。埋め込みはパッケージ単位で 1 分の窓にまとめられ、検索インデックスの再構築が埋め込み全件を巻き込むこともなくなりました。`POST /api/v1/admin/reindex-embeddings` が埋め込みだけを投入し、検索管理画面は 3 つの再構築を別々に提供します（#573, #574）。
- ワーカーの縮小判断が、見えているメッセージ数ではなく実際の仕事量になりました。縮小は可視キュー長だけを見ていたため、1,000 件を抱えるキューでも全件が一度受信された時点で空と読まれ、仕事が残ったまま縮小していました。実サイトでは可視 0 に対し処理中 1,300、タスク数が上下する状態が観測されています。キュー長は可視 + 処理中になりました（#579）。

**新機能**

- feat(config): サイトが日時を描画するゾーン `TIME_ZONE` を追加 (#576) — `packages/shared/src/env.ts` で IANA 名として検証し、next-intl のリクエスト設定の `timeZone` として渡すことでサーバーとクライアントの整形を一致させます。`compose.yml` に既定値付きで持たせ、CDK ではサイト単位の `timeZone` として公開します（`sites` 宣言時に環境エントリ側に書くと、他のサイト単位項目と同様に拒否されます）。空値は他の任意変数と同じく未設定扱いです。システム管理者ガイドに日英で記載しました。
- feat(api): パッケージと一緒に送られたリソースを作成する (#575) — `POST /api/v1/packages` が `resources[]` を受け取り、黙って捨てるのではなくパッケージと同じトランザクションで作成します（1 リクエスト 500 件まで）。パイプラインへの投入はコミット後にまとめて行い、キュー投入や索引更新が失敗してもパッケージとリソースはそのまま残り、作成自体は失敗しません。応答には作成されたリソースが含まれます。データセットとファイルを 1 回の呼び出しで登録する CKAN クライアントが期待どおり動きます。
- feat(admin): 埋め込みだけを再生成できるようにする (#574) — `POST /api/v1/admin/reindex-embeddings` が専用のジョブ種別として全パッケージの埋め込みを投入します。検索管理画面は、メタデータ索引・リソース内容索引・埋め込みの 3 つを同じボタン表現で並べます。いずれも外部 URL を再取得しないことを画面上に明記しました。

**バグ修正**

- fix(web): ハイドレーションまではサイトのゾーン、以降は閲覧者のゾーンで日時を描画する (#576) — `formatDateTime` は任意の `timeZone` を取り、`Date` の getter でホストの時計を読まなくなりました。`DateTime` と `CompactDate` は、`useSyncExternalStore` のフックがハイドレーション前と報告する間はサイトのゾーンで、以降は閲覧者のゾーンで整形します。翻訳文に埋め込まれた日時は整形済み文字列を引数で受け取っていて二度描画できなかったため、同じフックを通します。テストはテスト機とは別のゾーンで生成したサーバー HTML をハイドレーションし、ホストのゾーンに依存する描画では実際に不一致が報告されることも対照として固定しています。
- fix(worker): 失敗を繰り返す lake 取り込みの終端状態と、処理中を数える縮小判断 (#572, #578, #579) — `resource_version` に `lake_ingest_failures`・`lake_ingest_failed_at`・`lake_ingest_queued_at` を追加。失敗は `LAKE_INGEST_LEASE_MS` あたり高々 1 回数え、3 回目で `ingest-failed` になります。毎時の再投入はデータベースの時刻を使った `UPDATE ... RETURNING` でリースを取り、条件を文の中で再確認するため、`READ COMMITTED` で同じ行を奪い合う 2 つのワーカーが両方とも配ることはありません。ワーカーの縮小は可視 + 処理中で測り、0 のときだけ縮小します。下限は 0 タスクのままです（縮小はタスクが何をしていても止めてしまうため）。
- fix(api): multipart アップロードをバッファせずストレージへ流す (#571) — アップロードルートは busboy で multipart を解析し、ファイルをストレージアダプターへ直接流します。リクエストは到着と同時に計測するため `Content-Length` のない chunked 本体も上限を超えられず、ちょうど上限サイズのファイルは（従来は拒否されていましたが）受け付けられ、ファイルストリームと読み捨てるパートに付けたエラーリスナーが、途中で切れた本体による未処理例外を防ぎます。大きすぎる本体は `413`（`PayloadTooLargeError`）で応答します。
- fix(api): 埋め込みジョブをパッケージ単位でまとめる (#573) — 埋め込み投入の前にパッケージがデータベースの時刻で 1 分の claim を取るため、連続した保存は 1 件のジョブで済み、ジョブは窓が閉じたあとに実行されるよう予約されます。claim はロックではなく行なので、投入に失敗したときは解放され、次の編集までパッケージが沈黙することはありません。
- test(infra): CPU 競合下の CDK synth テストに余裕を持たせる (#584) — 負荷の高い CI ランナーで synth スナップショットがタイムアウトするため、infra プロジェクトに専用のタイムアウトを設定しました。

**その他**

- chore(deps): ワークスペース全体のパッチ・マイナー更新 (#587) — hono、next-intl、undici、zod、openai、hyparquet、lucide-react、jszip、AWS SDK 各クライアント、aws-cdk、eslint、typescript-eslint、Playwright、postcss、Google Analytics クライアント。
- chore(deps): astro を 7.3.2 に更新 (#589) — ドキュメントサイトのみ。

## [0.27.1] - 2026-09-11

**Highlights**

- CSV files that used to fail the whole pipeline now get a table, or a clear reason why not. A file carrying two UTF-8 byte-order marks failed with a binder error, because DuckDB strips one and the second stayed on the first column's name while the name the interpretation read back had lost it; column names now come from the result itself, and the leftover mark is renamed away so the column matches its own name across versions. A file the CSV sniffer cannot settle a dialect for — a quote left bare inside a quoted cell, or line endings mixed within one file — is now read once more with the standard relaxed, and the schema says so (`lenient`) (#567, #568).
- The hourly DuckLake orphan sweep no longer loses the run that lands on a task-role credential rotation. The session already dropped its expired instance; the sweep now runs once more on a rebuilt one instead of logging an error and waiting an hour, and a rerun's count is logged as such (#569).

**Bug Fixes**

- fix(worker): read CSV column names from result metadata, not DESCRIBE (#567) — the DuckDB Node binding drops a leading U+FEFF from string values, so `DESCRIBE` reported a column named `\uFEFF区分` as `区分` and every identifier built from it failed to bind. Names now come from the result reader's column metadata, which keeps them whole. After the load, a byte-order mark left on the first column's name is removed by renaming the column (skipped when the bare name is already taken under DuckDB's ASCII-only case folding), so a version with one mark and a version with two name the column alike.
- fix(worker): fall back to a relaxed CSV read when the sniffer cannot settle a dialect (#568) — the file is read to the standard first; only when the sniff itself fails is it read again with `strict_mode = false`. That reading is not the default because it cuts a row with too many fields to width without recording it, where the standard reader refuses and counts the row; the schema carries `lenient: true` so a reader knows the dropped-row counts are a floor. A row short of the width is still refused on the same terms as before.
- fix(lake): rerun the orphan sweep once when its DuckDB instance was lost (#569) — `withLakeSession` takes a `rerunIfLost` option: where asked, a session that failed because its instance was lost is followed by one more run on a rebuilt instance, and a second loss is reported rather than retried again. Opt-in, because the result is the second run's alone; the orphan sweep opts in and logs a rerun's count with a warning that the first pass is uncounted. A connect refused by an instance another session had already closed is now recognised as the same loss.

---

**ハイライト**

- これまでパイプライン全体が失敗していた CSV が、表になるか、ならない理由が残るようになりました。UTF-8 の BOM が 2 つ付いたファイルは、DuckDB が 1 つだけ剥がして 2 つ目が先頭列名に残る一方、解釈側が読み戻した列名からは消えていたため列を参照できず失敗していました。列名を結果そのものから取るようにし、残った BOM は列名を付け替えて落とすので、版をまたいでも同じ列名になります。CSV の方言を判定できないファイル（引用フィールド内にエスケープされていない `"` がある、1 ファイル内で行末コードが混在している）は、標準を緩めてもう一度読み、スキーマにその旨（`lenient`）を残します（#567, #568）。
- 毎時の DuckLake 孤児掃除が、タスクロール認証情報のローテーションに当たった回を失わなくなりました。セッションは失効したインスタンスを破棄していたものの、掃除はエラーを記録して次の 1 時間後まで待っていました。作り直したインスタンスでもう一度実行し、再実行後の件数はその旨を付けて記録します（#569）。

**バグ修正**

- fix(worker): CSV の列名を DESCRIBE でなく結果メタデータから取る (#567) — DuckDB の Node バインディングは文字列値の先頭 U+FEFF を落とすため、`DESCRIBE` は `\uFEFF区分` という列を `区分` と報告し、そこから組み立てた識別子がすべて解決できませんでした。列名は結果リーダーの列メタデータから取るようにし、こちらは BOM を保ちます。読み込み後、先頭列名に残った BOM は列名の付け替えで除去します（DuckDB の ASCII のみの大文字小文字畳み込みで既存列と衝突する場合は付け替えません）。BOM が 1 つの版と 2 つの版で列名が一致します。
- fix(worker): sniffer が方言を確定できない CSV を標準を緩めて読み直す (#568) — まず標準どおりに読み、sniff 自体が失敗したときだけ `strict_mode = false` で読み直します。この読み方は列が多すぎる行を記録なしで幅に切り詰める（標準の読み方では拒否して数える）ため既定にはせず、スキーマに `lenient: true` を残して、欠けた行の件数が下限であることを伝えます。幅に足りない行は従来どおり拒否されます。
- fix(lake): DuckDB インスタンス喪失時に孤児掃除を 1 回だけ再実行する (#569) — `withLakeSession` に `rerunIfLost` オプションを追加。指定時、インスタンス喪失で失敗したセッションのあとに作り直したインスタンスでもう一度実行し、2 回目の喪失は再試行せず報告します。結果が 2 回目の分だけになるため opt-in で、孤児掃除が利用し、再実行後の件数は 1 回目が未集計である旨の警告付きで記録します。別セッションが閉じたインスタンスへの接続拒否も同じ喪失として扱います。

## [0.27.0] - 2026-09-10

**Highlights**

- Resources in a dataset can now be grouped under section headings. A resource carries one optional label, `section`; on the dataset page, adjacent resources with the same label are drawn under one heading, and a `/` in the label nests headings up to three levels (`2024/Tokyo` shows "Tokyo" under "2024"). Sections are a display grouping only — the resource order stays the single CKAN-compatible `position`, and who can see a resource does not change (#560).
- In the dashboard a heading is a divider you drag into place: "Add section" names an empty heading at the end, dropping it takes the resources below it down to the next heading, moving it down hands the resources it passes back to the section above, and a resource dragged between rows joins the section of the row above. Rename and dissolve sit on the heading. An empty heading is kept until a resource enters it, and "Save order" commits sections together with the order (#560).
- Section names count in search. Both the OpenSearch and the PostgreSQL search match them (below name and description in weight), the dataset embedding text names each section once, and the search results card shows a matched resource as `section › name` with the match marked — resources that matched on their section alone fold into one row per section with a count, so a heading over thirty files is one line. AI clients see the same headings over MCP: `get_dataset` lists resources under indented headings and `get_resource` carries a `Section:` line (#560).

**Features**

- feat(resources): add sections to the resource list (#560) — new nullable `section` column and migration; `section` on `POST /packages/{id}/resources` and `PUT /resources/{id}` (normalized: split on `/`, segments trimmed, empties dropped; absent keeps the label, `null` clears it) and passed through the CKAN-compatible read; `sections` on `PUT /packages/{id}/resources/reorder` to relabel every resource in the same transaction as the order. A section name labels one contiguous run per dataset: a write that would put the same name in two separated places is refused with `400`, checked under the package's position lock. The search index maps the new field on the first write after upgrade, so no reindex is needed for the field itself; the resource documents of existing datasets carry their sections as they are next edited or reordered. Documentation for editors, visitors, and the API in both languages, and ADR-050 records the design.

---

**ハイライト**

- データセットのリソースをセクション見出しでまとめられるようになりました。リソースは任意のラベル `section` を 1 つ持ち、データセットページでは同じラベルが連続するリソースが 1 つの見出しの下に並びます。ラベルに `/` を含めると見出しが 3 階層まで入れ子になります（`2024/東京都` は「2024」の下に「東京都」）。セクションは表示上のまとまりで、並び順は CKAN 互換の `position` 1 本のまま、公開範囲も変わりません（#560）。
- 管理画面では見出しは「区切り線」で、ドラッグで置きます。「セクションを追加」で末尾に空の見出しができ、置いた位置から次の見出しの手前までのリソースがそのセクションに入ります。見出しを下げると通り過ぎたリソースは上のセクションに戻り、リソースを行の間にドラッグすると直上の行のセクションに入ります。名前の変更と解除は見出しの上で行えます。空の見出しはリソースが入るまで保持され、「並び順を保存」で並び順と一緒にセクションが確定します（#560）。
- セクション名は検索に効きます。OpenSearch でも PostgreSQL 検索でも一致し（名前・説明より軽い重み）、データセットの埋め込みテキストにもセクション名が 1 回ずつ入ります。検索結果カードでは一致したリソースを `セクション › 名前` で表示し、一致箇所をハイライトします。セクション名だけで一致したリソースはセクションごとに 1 行（先頭 + 件数）に畳まれるので、30 件のファイルを抱える見出しも 1 行です。AI クライアントも MCP で同じ見出しを読めます — `get_dataset` は字下げした見出しの下にリソースを並べ、`get_resource` は `Section:` 行を持ちます（#560）。

**新機能**

- feat(resources): リソース一覧にセクションを追加 (#560) — nullable の `section` 列とマイグレーションを追加。`POST /packages/{id}/resources` と `PUT /resources/{id}` の `section`（正規化: `/` で分割して各セグメントの前後空白を除去、空セグメントを捨てる。省略時は保持、`null` で解除）は CKAN 互換の読み出しにもそのまま通ります。`PUT /packages/{id}/resources/reorder` の `sections` で、並び順と同じトランザクションで全リソースのラベルを付け替えられます。セクション名はデータセット内で連続した 1 区間にしか付けられず、同じ名前を離れた 2 箇所に置く書き込みはパッケージの position ロックの中で検証して `400` になります。検索インデックスには更新後の最初の書き込みで新しいフィールドが追加されるため、フィールド自体のための再構築は不要です。既存データセットのリソース文書は、次に編集・並べ替えしたときにセクションを持ちます。編集者・利用者・API の文書を日英で追加し、設計は ADR-050 に記録しました。

## [0.26.0] - 2026-09-09

**Highlights**

- The container-image repository that CDK bootstrap creates for deployments no longer grows forever. Its stock lifecycle policy expires only untagged images, but every image CDK pushes is tagged with its build hash, so nothing ever expired — one deployment had accumulated 348 images (33.8 GB) in five and a half months. KukanStack now installs a retention rule on that repository that keeps the most recent 100 images and expires the rest; the count is `ecrImageRetention` in `environments.ts`. No bootstrap change or manual step is needed: the policy rolls out with the next deploy (#558).
- The rule is safe for the pipeline's deploy pattern — every service is redeployed on each run, so the images in use are always among the newest — and the system administrator guide documents the non-destructive ECR preview to run before lowering the count. Environments that share an account and region share the repository, so synth fails if they disagree on the count, and tearing one environment down never removes the retention for the others (#558).

**Features**

- feat(infra): add ECR image retention for the bootstrap asset repository (#558) — an `AwsCustomResource` calls `ecr:PutLifecyclePolicy` on the bootstrap container-assets repository from `composeShared`, once per environment, restating the stock untagged rule (pinned by a test to the bootstrap template shipped with the installed CDK CLI) and adding an `imageCountMoreThan` rule. The custom resource's physical id includes the deployed bootstrap version, so a re-bootstrap that reset the policy is undone by the first deploy after it. New `ecrImageRetention` environment field (default 100, `environments.ts` only), validated at synth for agreement across environments in the same account/region.

---

**ハイライト**

- CDK bootstrap がデプロイ用に作るコンテナイメージのリポジトリが、無限に増え続けなくなりました。既定のライフサイクルポリシーは untagged イメージしか期限切れにしませんが、CDK が push するイメージはすべてビルドハッシュのタグ付きなので、何も期限切れになっていませんでした — ある環境では 5 か月半で 348 イメージ（33.8 GB）に達していました。KukanStack がこのリポジトリに「直近 100 件を残し、それより古いものを期限切れにする」保持ルールを設定します。件数は `environments.ts` の `ecrImageRetention` です。bootstrap の変更も手作業も不要で、次のデプロイでポリシーが配られます（#558）。
- このルールはパイプラインのデプロイ方式に対して安全です — 毎回すべてのサービスを再デプロイするため、稼働中のイメージは常に最新側に固まります。件数を下げる前に実行する ECR のプレビュー（非破壊）の手順をシステム管理者ガイドに記載しました。同一アカウント・リージョンの環境はリポジトリを共有するため、件数が食い違うと synth が失敗します。また、環境を 1 つ削除しても他の環境の保持ルールは消えません（#558）。

**新機能**

- feat(infra): bootstrap のアセット用リポジトリに ECR イメージ保持ルールを追加 (#558) — `composeShared` から環境ごとに一度、`AwsCustomResource` が bootstrap のコンテナアセット用リポジトリに `ecr:PutLifecyclePolicy` を呼びます。既定の untagged ルールを再掲し（インストール済み CDK CLI 同梱の bootstrap テンプレートと一致することをテストで固定）、`imageCountMoreThan` ルールを追加します。カスタムリソースの物理 ID にデプロイ時の bootstrap バージョンを含めるため、再 bootstrap でポリシーが戻っても、その後の最初のデプロイで再適用されます。新しい環境フィールド `ecrImageRetention`（既定 100、`environments.ts` 専用）は、同一アカウント・リージョンの環境間で一致することを synth 時に検証します。

## [0.25.0] - 2026-09-08

**Highlights**

- Multi-site environments now deploy their sites two at a time. The first site still goes alone as the canary; after it, sites roll out in waves of `deployConcurrency` (default 2, `1` restores the old serial order), each wave waiting for the previous one. Ten sites that used to take an hour or more of serial deployment now finish in about half the time, and nothing in the pipeline itself had to change (#555).
- The shared-database connection check that guards multi-site deployments got more accurate. It used to reserve a whole site's fully scaled-out pool for the rolling update; a deploy actually resets a site to its minimum task count, so the check now reserves only those new tasks' connections — 8 instead of 16 on the small preset, 15 instead of 60 on medium. RDS instance classes are also sized by their real memory (a `db.t4g.small` allows about 225 connections, not the 112 assumed for every class before). The result: a few more sites fit the same database, and the numbers behind the warning are the ones you would see in production (#555).
- Upgrade note for existing multi-site environments: with the new default, the check counts two sites' new tasks. An environment already at the edge of its database may now fail synth with a message that names the fix — set `deployConcurrency: 1`, or size the database up first. The new sizing table in the system administrator guide shows, for each preset and concurrency, the smallest database that passes without a warning (#555).

**Features**

- feat(infra): deploy sites in waves with deployConcurrency (ADR-041) (#555) — the stage wires the site stacks so that each wave depends on every stack of the previous wave; CDK Pipelines then runs the independent stacks of a wave in parallel. The connection budget adds the `minSize × pool` connections of the `deployConcurrency` most expensive sites, relies on the task definitions pinning `DesiredCount` to the minimum (documented as intended: a deploy under load dips to the minimum and autoscaling restores it within minutes), and the error text offers the serial fallback. `Stack.addDependency` is replaced by `addStackDependency`.

**Bug Fixes**

- fix(infra): wire db.instanceClass into the RDS instance and count waves after the canary (#556) — `overrides.db.instanceClass` used to be ignored by the database construct, which always created a `db.t4g.micro`; it now creates the configured class (defaulting to the small preset's) and rejects malformed names at synth. The connection budget no longer counts the canary twice in the concurrent-update term, and RDS memory is derived per family generation (`db.x2g.large` is 32 GiB, not 64) with unknown x-generation classes rejected rather than guessed.

**Documentation**

- docs(site): list the load balancer among the shared boxes (#554) — the multi-site guide's summary of what an environment shares now includes the ALB introduced in 0.24.0.

---

**ハイライト**

- マルチサイト環境のサイトが 2 つずつデプロイされるようになりました。先頭サイトは従来どおり単独のカナリアとして先行し、以降は `deployConcurrency` サイトずつの wave（既定 2、`1` で従来の直列に戻せます）で、各 wave は前 wave の完了を待ちます。直列で 1 時間以上かかっていた 10 サイトの展開が約半分で終わり、pipeline 自体の変更は不要です（#555）。
- マルチサイトのデプロイを守る共有データベースの接続数チェックがより正確になりました。これまでローリング更新のために「スケール上限まで広がったサイト 1 つ分のプール」を丸ごと確保していましたが、実際にはデプロイでサイトの希望タスク数は最小値に戻るため、新しいタスク分の接続だけを確保します（small preset で 16 → 8、medium で 60 → 15）。RDS のインスタンスクラスも実際のメモリで見積もります（`db.t4g.small` は約 225 接続。以前は全クラスを 112 と仮定）。同じデータベースに載せられるサイトが少し増え、警告の根拠となる数値が本番で見える値と一致します（#555）。
- 既存マルチサイト環境向けのアップグレード注意: 新しい既定値では 2 サイト分の新タスクを計上します。データベースの上限際にある環境は synth が失敗することがあり、その場合のメッセージが対処を示します — `deployConcurrency: 1` にするか、先にデータベースを上げてください。システム管理者ガイドに追加した早見表で、preset と同時数ごとに警告なしで通る最小のデータベースを確認できます（#555）。

**新機能**

- feat(infra): deployConcurrency による wave 並列デプロイ（ADR-041） (#555) — ステージは各 wave が前 wave の全スタックに依存するようサイトスタックを配線し、wave 内の独立したスタックは CDK Pipelines が並列に実行します。接続数バジェットは消費上位 `deployConcurrency` サイトの `minSize × プール` を加算し、タスク定義が `DesiredCount` を最小値に固定していることを前提にします（意図した挙動として明記: 負荷中のデプロイは最小値まで下がり、オートスケールが数分で戻す）。エラー文は直列へのフォールバックを案内します。`Stack.addDependency` を `addStackDependency` に置き換えました。

**バグ修正**

- fix(infra): db.instanceClass を RDS インスタンスに配線し、カナリア後の wave 数を正しく数える (#556) — `overrides.db.instanceClass` はデータベース構文に無視され、常に `db.t4g.micro` が作られていました。指定したクラス（未指定時は small preset の値）で作成し、不正な名前は synth で拒否します。接続数バジェットは同時更新数にカナリアを二重に数えなくなり、RDS のメモリはファミリの世代ごとに導出します（`db.x2g.large` は 64 GiB ではなく 32 GiB）。未知の x 世代は推測せず拒否します。

**ドキュメント**

- docs(site): 共有する箱の一覧にロードバランサーを追加 (#554) — マルチサイトガイドの「環境が共有するもの」の要約に、0.24.0 で導入した ALB を含めました。

## [0.24.0] - 2026-09-08

**Highlights**

- Multi-site environments now share one load balancer. Each site used to carry its own internal ALB — about $18 a month, roughly 40% of what adding a site costs in fixed infrastructure — even though the ALB is exactly the kind of hourly-billed box the multi-site design shares. The environment now runs a single ALB and a single CloudFront VPC origin; every site keeps its own target group, listener rule, CloudFront distribution and edge gate, and requests are routed by a header the site's distribution adds on the way to the origin. Two sites save $18 a month, five save $71, ten save $160. Single-site deployments are untouched (#552).
- Deploying this release to an existing multi-site environment cuts each site over from its own ALB to the shared one, with a window of a few minutes of 503s per site while the CloudFront origin switches. The shared stack rolls out first and changes nothing for running sites; sites then follow one at a time. Afterwards, check that each site's old ALB and VPC origin were actually deleted — CloudFormation does not fail a stack when a cleanup-phase deletion fails, so a leftover ALB would keep billing quietly (#552).

**Features**

- feat(infra): share one ALB across sites with header routing (ADR-049) (#552) — the shared stack creates the internal ALB, a listener whose default answer is a plain 404, and one CloudFront VPC origin, publishing all three through SSM parameters that site stacks resolve at deploy time. A site stack adds a target group and a listener rule matching `X-Kukan-Site: kukan-<env>-<site>`, the header its distribution sends as an origin custom header; origin request policies, cache policies and the edge functions are unchanged, and the host header is not involved, so sites without a custom domain route the same way. Rule priorities are derived from a stable hash of the site name (1000–49999) so that adding, removing or reordering sites never renumbers the others; on the rare collision, synth stops and asks for an explicit `albPriority` (1–999) on the site being added. Because CloudFront associates at most 50 distributions with one VPC origin, an environment now holds at most 50 sites — synth enforces it. Cutting sites over by hand needs `cdk deploy … --exclusively`; without it CDK deploys the site's dependencies first, which is the previous site in the chain.

---

**ハイライト**

- マルチサイト環境のロードバランサーが 1 本になりました。これまでは各サイトが専用の内部 ALB を持っており、月額約 $18、サイトを 1 つ増やしたときの固定費の約 4 割を占めていました。ALB はマルチサイト設計が共有対象とする「時間課金の箱」そのものです。環境全体で ALB と CloudFront VPC origin を 1 つずつ持ち、各サイトは自分のターゲットグループ・リスナールール・CloudFront ディストリビューション・エッジゲートを従来どおり保ちます。振り分けは、サイトのディストリビューションがオリジンへ向かう際に付けるヘッダーで行います。2 サイトで月 $18、5 サイトで $71、10 サイトで $160 の削減になります。シングルサイト構成には変更ありません（#552）。
- 既存のマルチサイト環境にこのリリースをデプロイすると、各サイトが専用 ALB から共有 ALB へ切り替わります。CloudFront のオリジンが切り替わる間、サイトごとに数分間 503 を返す窓があります。共有スタックが先に展開され、稼働中のサイトには何も起きません。その後サイトが 1 つずつ切り替わります。切替後は、各サイトの旧 ALB と VPC origin が実際に削除されたことを確認してください。CloudFormation はクリーンアップ段階の削除失敗をスタックの失敗にしないため、残った ALB は静かに課金を続けます（#552）。

**新機能**

- feat(infra): 共有 ALB とヘッダールーティングによるマルチサイトの ALB 統合（ADR-049） (#552) — 共有スタックが内部 ALB、既定応答が素の 404 のリスナー、CloudFront VPC origin を 1 つずつ作り、3 つを SSM パラメータで公開します。サイトスタックはデプロイ時にそれを解決し、ターゲットグループと `X-Kukan-Site: kukan-<env>-<site>` に一致するリスナールールを追加します。このヘッダーはサイトのディストリビューションがオリジンカスタムヘッダーとして送るものです。オリジンリクエストポリシー・キャッシュポリシー・エッジ関数は変更なく、Host ヘッダーも使わないため、独自ドメインを持たないサイトも同じ経路で振り分けられます。ルールの優先度はサイト名の安定ハッシュ（1000–49999）から導くため、サイトの追加・削除・並べ替えで他のサイトの番号は変わりません。稀に衝突した場合は synth が停止し、追加したサイトに明示の `albPriority`（1–999）を求めます。CloudFront は 1 つの VPC origin に最大 50 のディストリビューションしか関連付けられないため、1 環境のサイト数は 50 が上限になり、synth がこれを強制します。手動で切り替える場合は `cdk deploy … --exclusively` が必要です。付けないと CDK は依存先、つまりチェーン上の前のサイトを先にデプロイします

## [0.23.0] - 2026-09-08

**Highlights**

- A resource whose data lives on another site now says so. Downloads are served through KUKAN whatever their origin, which left a reader no way to tell a file uploaded here from one fetched elsewhere — the resource page now names the source host beside the download button, linked to the original, and when the last link check could not reach it a warning icon explains that the link may no longer work and when that was last true. Only the verdict and its date are public; the HTTP status and the error behind it stay on the system administrator's health screen (#543).
- A link-check verdict now belongs to the URL it was about. Editing a resource's URL used to leave the old address's failure showing against the new one, and the checker only revisits a row a day later, so a link that was fine could be marked broken for that long. Changing a URL now clears the verdict, and a check already in flight can no longer write an old address's result onto the new one — or start a pipeline run on the strength of it (#543).

**Features**

- feat(web): show a resource's external source URL and its link-check verdict (#543) — the source line sits with the download button rather than with the dates, shortened to the host so a long path cannot push the layout around, with the whole URL on the link and its tooltip. The warning's explanation opens on hover, on tap and on keyboard focus, because a tooltip needs a pointer a phone does not have. Only `http`/`https` URLs are linked. On the write side, `ResourceService.update` and the upload promotion clear `health_status` / `health_checked_at` / `health_check_state` when the URL changes, and the health checker keys its write on the URL it checked, counting a discarded check rather than hiding it.

---

**ハイライト**

- データが別のサイトにあるリソースが、そうと分かるようになりました。ダウンロードは配信元にかかわらず KUKAN 経由で提供されるため、ここにアップロードされたファイルなのか外部から取得したものなのかを読み手が区別できませんでした。リソースページはダウンロードボタンの隣に配信元のホストを示し、元の URL へリンクします。直近のリンクチェックが到達できなかった場合は、リンクが無効になっている可能性があることと、それがいつ確認されたものかを警告アイコンが説明します。公開されるのは判定と実施日時だけで、HTTP ステータスとその背後のエラーはシステム管理者のヘルス画面に留まります（#543）。
- リンクチェックの判定が、その判定を下した URL のものになりました。これまではリソースの URL を変更しても旧アドレスの失敗が新しい URL に対して表示され続け、チェッカーが行を再訪するのは 1 日後のため、正常なリンクがその間ずっと切れていると表示されうる状態でした。URL の変更で判定はクリアされ、実行中のチェックが旧アドレスの結果を新しい URL に書き戻すことも、それを根拠にパイプラインを起動することもなくなります（#543）。

**新機能**

- feat(web): リソースの外部配信元 URL とリンクチェック判定を表示 (#543) — 配信元の行は日付ではなくダウンロードボタン側に置き、長いパスがレイアウトを押し広げないようホスト止まりに短縮します（URL 全体はリンク先とツールチップに保持）。警告の説明はホバー・タップ・キーボードフォーカスのいずれでも開きます。ツールチップはポインタを必要とし、スマートフォンにはそれが無いためです。リンクするのは `http`/`https` の URL のみ。書き込み側では、`ResourceService.update` とアップロードの反映が URL 変更時に `health_status` / `health_checked_at` / `health_check_state` をクリアし、ヘルスチェッカーはチェック対象の URL を条件に書き込みます。破棄されたチェックは隠さず集計します

## [0.22.0] - 2026-09-06

**Breaking Changes**

- The `account` table loses the two shims that kept it readable by Better Auth 1.6 processes during the 1.7 transition: the unused `expiresAt` column and the `DEFAULT 'local:credential'` on `issuer` (migration `0039`). Once this migration has run, **every earlier image — 0.17.0 through 0.21.x included, not only pre-1.7 ones — can no longer authenticate against the database**: sign-in and sign-up fail with `column "expiresAt" does not exist` (HTTP 500), because the ORM selects every column the older schema declares. Two consequences follow. On ECS, a rolling update applies the migration from the new worker before the old web tasks are replaced, so sign-ins handled by those tasks fail until the rollout completes; and rolling the image back afterwards does not restore authentication — recover by rolling forward. On Docker Compose, `up -d --build` recreates services one at a time, so stop the application first (`docker compose --env-file .env --env-file .env.prod --profile prod down`) and then bring the new version up. The `db:create-user` script now derives the issuer through Better Auth instead of relying on the dropped database default, so bootstrap accounts keep signing in (#529).

**Highlights**

- Every page now carries a real title. Until now the browser tab, bookmarks and search results showed only the site name on every page; they now read `<page> | <site>`, with the dataset, resource, organization and group names where they belong, and detail pages also carry a meta description that Open Graph previews inherit (#526).
- Concurrent worker start-up no longer races through the database migrations. With more than one worker task, a first deploy onto an empty database could crash one of them on `CREATE EXTENSION pg_trgm`; migrations are now serialized with an advisory lock, and the connection that runs them gives up after five seconds if a table lock cannot be obtained rather than queueing every other query behind it (#531).
- A text resource in a Western single-byte encoding is no longer misread as Shift_JIS. The second opinion that rescues Japanese files from a wrong single-byte verdict was letting Latin accented-letter pairs through — they decode to legal kanji pairs — so an ISO-8859-1 CSV could be ingested as mojibake. It now requires three consecutive Japanese characters, which genuine Japanese text reaches anyway (#539).
- Seven transitive dependency advisories (four high, three moderate) are closed; `pnpm audit` is clean again (#538).

**Bug Fixes**

- fix(web): give every page a real meta title (#526) — a `%s | <site name>` title template in the root layout, page-level titles resolved from the translations and brand configuration, meta descriptions on dataset, resource, organization and group detail pages, and one catalog fetch per request shared between `generateMetadata` and the page body. Brand configuration resolution is memoized per locale.
- fix(web): stack the footer and widen card gaps on mobile (#527) — the footer stacks its links vertically below the `sm` breakpoint instead of squeezing them into one character per line at 320px, and the dataset card's header rows keep 12px between them on phones so that a wrapped line and the next row are told apart. Desktop layout is unchanged.
- fix(db): serialize concurrent migration runs and bound the DDL lock wait (#531) — `runMigrations()` takes a database-scoped advisory lock, so several processes starting at once run the migrations one after another; the migration connection sets `lock_timeout = 5s` for DDL. The behavior is pinned by an integration test that fails on the previous code.
- fix(shared): tighten the Japanese second opinion to a three-character run (#539) — see Highlights.

**Security**

- build(deps): refresh the stale security overrides (#538) — `fast-uri` (host confusion via percent-encoded scheme normalization), `qs` (denial of service through a controlled `isBuffer`, and an array-limit bypass) and `@xmldom/xmldom` (XML fragment injection during serialization) are forced to patched releases. All three arrive through dependencies whose latest releases still pull the vulnerable range, so the overrides remain the only lever.

**Dependencies**

- build(deps): bump the minor-and-patch group with 34 updates (#537) — among them Better Auth 1.7.2, Zod 4.5.4, Next.js 16.3.4, Hono 4.13.5, next-intl 4.14, the AWS SDK and `aws-cdk-lib` 2.267, `encoding-japanese` 2.3.0 and the OpenAI SDK 7.8. The Zod release counts string lengths in code points rather than UTF-16 units, which brings its limits in line with PostgreSQL's; no schema in KUKAN changes behavior as a result.
- build(deps): bump the GitHub Actions group (#518).

**Documentation**

- The system administrator guide and the README now carry the stop-first upgrade procedure for Docker Compose, and say that an older image cannot always be brought back against a migrated database.

---

**破壊的変更**

- `account` テーブルから、Better Auth 1.7 への移行期に 1.6 のプロセスが読めるように残していたシム 2 つ — 未使用の `expiresAt` 列と `issuer` の `DEFAULT 'local:credential'` — を落とします（マイグレーション `0039`）。このマイグレーションを適用した DB に対して、**それより前のイメージはすべて認証できなくなります。1.7 未満だけでなく 0.17.0〜0.21.x も含みます** — サインイン・サインアップが `column "expiresAt" does not exist`（HTTP 500）で失敗します。ORM が旧スキーマの宣言する全列を SELECT するためです。帰結は 2 つあります。ECS のローリング更新では、新しい Worker がマイグレーションを適用してから旧 Web タスクが入れ替わるまでの間、旧タスクが処理するサインインが失敗します。また適用後にイメージだけロールバックしても認証は戻りません — ロールフォワードで復旧してください。Docker Compose では `up -d --build` がサービスを個別に作り直すため、先に `docker compose --env-file .env --env-file .env.prod --profile prod down` でアプリケーションを止めてから新バージョンを起動してください。`db:create-user` スクリプトは、落とした DB デフォルトに頼らず Better Auth 経由で issuer を導出するようになったので、ブートストラップしたアカウントは引き続きサインインできます（#529）。

**ハイライト**

- すべてのページに本当のタイトルが付きました。これまでブラウザのタブ・ブックマーク・検索結果はどのページでもサイト名しか出していませんでしたが、`<ページ> | <サイト>` の形になり、データセット・リソース・組織・カテゴリーの名前がそれぞれの位置に入ります。詳細ページには meta description も付き、Open Graph のプレビューがそれを引き継ぎます（#526）。
- Worker の同時起動が DB マイグレーションで競合しなくなりました。Worker タスクが複数あると、空の DB への初回デプロイで `CREATE EXTENSION pg_trgm` の競合により片方が落ちることがありました。マイグレーションは advisory lock で直列化され、それを流す接続はテーブルロックを 5 秒で諦めて、後続の問い合わせを自分の後ろに積み上げないようにしています（#531）。
- 西欧の単一バイトエンコーディングのテキストリソースが Shift_JIS と誤判定されなくなりました。単一バイトの誤判定から日本語ファイルを救う第二意見が、ラテン文字のアクセント付き文字対を通してしまっていました — 合法な漢字 2 字にデコードできてしまうためです。その結果 ISO-8859-1 の CSV が文字化けした状態で取り込まれることがありました。いまは日本語 3 文字連続を要求します。本物の日本語テキストならどこかで到達する長さです（#539）。
- 推移的依存の脆弱性 7 件（high 4・moderate 3）を閉じ、`pnpm audit` が再びクリーンになりました（#538）。

**バグ修正**

- fix(web): すべてのページに本当のメタタイトルを (#526) — ルートレイアウトに `%s | <サイト名>` のタイトルテンプレートを置き、各ページのタイトルは翻訳メッセージとブランド設定から解決します。データセット・リソース・組織・カテゴリーの詳細ページに meta description を付与し、`generateMetadata` とページ本体でカタログ取得を 1 リクエスト 1 回に共有。ブランド設定の解決はロケール単位でメモ化しました
- fix(web): モバイルでフッターを縦積みにし、カード内の間隔を広げる (#527) — フッターのリンクは `sm` 未満で縦に並び、320px で 1 文字ずつ折り返すことがなくなりました。データセットカードのヘッダーは行間を 12px にし、折り返した行と次の行が見分けられるようにしています。デスクトップのレイアウトは変わりません
- fix(db): マイグレーションの同時実行を直列化し、DDL のロック待ちに上限を設ける (#531) — `runMigrations()` が DB スコープの advisory lock を取り、同時に起動した複数プロセスが順番にマイグレーションを流します。マイグレーション用の接続は DDL に `lock_timeout = 5s` を設定。変更前のコードで落ちる統合テストで挙動を固定しています
- fix(shared): 日本語の第二意見を 3 文字連続に厳格化 (#539) — ハイライト参照

**セキュリティ**

- build(deps): 古くなったセキュリティ override を更新 (#538) — `fast-uri`（パーセントエンコードされたスキーム正規化によるホスト混同）、`qs`（制御可能な `isBuffer` によるサービス拒否、および配列上限の回避）、`@xmldom/xmldom`（シリアライズ時の XML 断片注入）を修正版に押し上げます。3 つとも、最新リリースでも脆弱な範囲を引く依存経由で入ってくるため、override が引き続き唯一の手段です

**依存関係**

- build(deps): minor / patch グループ 34 件を更新 (#537) — Better Auth 1.7.2、Zod 4.5.4、Next.js 16.3.4、Hono 4.13.5、next-intl 4.14、AWS SDK と `aws-cdk-lib` 2.267、`encoding-japanese` 2.3.0、OpenAI SDK 7.8 など。Zod は文字列長を UTF-16 単位ではなくコードポイントで数えるようになり、PostgreSQL の数え方と揃いました。KUKAN のスキーマで挙動が変わるものはありません
- build(deps): GitHub Actions グループを更新 (#518)

**ドキュメント**

- システム管理者ガイドと README に、Docker Compose で「先に止めてから上げる」手順と、マイグレーション適用後は旧イメージを戻せるとは限らないことを追記しました

## [0.21.0] - 2026-09-04

**Breaking Changes**

- Brand text is now locale-aware, so the fields carrying it accept either a plain string or a per-locale map. Existing brand configurations keep working unchanged — a plain string still applies to every language. What breaks is a fork's own components: one that renders `brandConfig.siteName`, `copyright` or a navigation label directly no longer type-checks, because those fields are no longer plain `string`. Route them through `resolveBrandConfig(locale)` instead — `await getLocale()` in an async server component, `useLocale()` in a client component — and run `pnpm typecheck`, which lists every place that needs the change (#521).

**Highlights**

- Brand text now follows the language the visitor is reading in. The site name, description, copyright, logo alt text and any navigation labels a fork adds can be given per locale, and the header, footer and page metadata each pick the right one; a locale with no translation falls back to the default locale rather than rendering nothing. Until now each of these was a single fixed string, so a bilingual site showed everyone the same language's brand text (#521).
- The deployment pipeline can now live in its own AWS account, separate from the accounts it deploys into. Mechanically this already worked — the pipeline reaches each environment through that account's bootstrap roles — but nothing pinned where the pipeline itself was created, so it silently followed whichever credentials ran the deploy. Declaring `pipelineAccount` makes that explicit and stops a mismatch at synth time (#522).

**Features**

- feat(infra): allow the pipeline to live in its own AWS account (#522) — an optional top-level `pipelineAccount` in the environment configuration, validated against the active credentials, as the counterpart of the per-environment `account` guard. Omitting it changes nothing. The deployment specification now spells out the separate-account setup: bootstrapping every target account with `--trust`, why one CodeConnections connection in the pipeline account is enough, which account creates the us-east-1 certificate and WebACL, and where credentials have to be switched during first-time setup.

**Bug Fixes**

- fix(web): make brand text follow the active locale (#521) — the header, footer, mobile navigation and page metadata resolve brand text for the current locale instead of rendering one fixed string. The default brand's "Terms of Use" footer link is now translated, and the brand customization guide documents the locale map and the migration for existing custom components.

---

**破壊的変更**

- ブランドのテキストがロケールに追従するようになり、対象フィールドは文字列とロケールマップのどちらも受け付けます。既存のブランド設定はそのまま動きます — 文字列はこれまでどおり全言語に適用されます。壊れるのはフォーク側の独自コンポーネントです。`brandConfig.siteName` や `copyright`、ナビゲーションのラベルを直接描画している箇所は、これらが `string` 型ではなくなったため型エラーになります。`resolveBrandConfig(locale)` を経由するよう書き換えてください（async サーバーコンポーネントでは `await getLocale()`、クライアントコンポーネントでは `useLocale()`）。対象箇所は `pnpm typecheck` が列挙します（#521）。

**ハイライト**

- ブランドのテキストが、閲覧中の言語に追従するようになりました。サイト名・説明・著作権表示・ロゴの代替テキスト・フォークが追加したナビゲーションのラベルをロケールごとに指定でき、ヘッダー・フッター・ページのメタデータがそれぞれ適切な言語を選びます。訳が無いロケールは、何も出ないのではなく既定ロケールにフォールバックします。これまでは 1 つの固定文字列だったため、二言語で運用しているサイトでも全員に同じ言語のブランドテキストが出ていました（#521）。
- デプロイパイプラインを、デプロイ先とは別の AWS アカウントに置けるようになりました。仕組みとしては以前から可能で（パイプラインはデプロイ先アカウントの bootstrap ロールを引き受けてデプロイします）、欠けていたのはパイプライン自身の配置先を固定する手段でした。これまでは実行時の認証情報に黙って従っていたため、`pipelineAccount` の宣言でそれを明示し、食い違いを synth 時に止められるようになりました（#522）。

**機能**

- feat(infra): パイプラインをデプロイ先とは別の AWS アカウントに配置可能に (#522) — 環境設定のトップレベルに任意の `pipelineAccount` を追加し、実行時の認証情報と突き合わせます。env ごとの `account` ガードの対になるもので、省略時の挙動は従来どおりです。デプロイ仕様書には別アカウント構成の手順を明記しました — 各デプロイ先アカウントを `--trust` 付きで bootstrap すること、CodeConnections の接続がパイプラインアカウントに 1 つで足りる理由、us-east-1 の証明書と WebACL をどのアカウントで作るか、初回セットアップのどこで認証情報を切り替えるか

**バグ修正**

- fix(web): ブランドのテキストを現在のロケールで解決 (#521) — ヘッダー・フッター・モバイルナビ・ページのメタデータが、固定文字列ではなく現在のロケールでブランドテキストを解決するようになりました。既定ブランドのフッターリンク「利用規約」にも英語を用意し、ブランドカスタマイズガイドにロケールマップの書き方と既存カスタムコンポーネントの移行手順を追記しています

## [0.20.1] - 2026-09-01

**Highlights**

- A follow-up sweep of the mobile layout: the metadata table on dataset and resource pages — where a long sha256 hash was simply unreachable on phones — now scrolls horizontally like the other tables, search-result snippets no longer show a half-cut line of text below their border, and badges holding long tags or column names wrap instead of stretching the page.

**Bug Fixes**

- fix(web): unclip wide tables and wrap user-text badges on mobile (#516) — the metadata table wrapper allowed no horizontal scrolling, so content wider than a phone screen was unreachable; it now scrolls, with row labels kept on one line. Content snippets in search results clipped mid-line because `line-clamp` clips at the padding box — the padding moved to a wrapper so exactly the clamped lines show. Size columns in the version-history and field tables no longer wrap, and the shared badge gained a `wrap` variant (with `overflow-wrap: anywhere`) applied to tags, facets, group chips, example queries and column-name badges, so even long unbroken names fold instead of forcing a horizontal scroll. The responsive e2e now also fails if any table is clipped behind an `overflow-hidden` ancestor, and measures the public resource page with a seeded version history and a 64-hex hash.

**Documentation**

- docs(site): update preview feature copy for modeless table preview (#514) — the landing-page feature card now describes the single-table preview (sort, filter and search in place, SQL via the Data API) instead of the retired DuckDB explorer mode.

---

**ハイライト**

- モバイルレイアウトの追加スイープ対応です。データセット・リソースページのメタデータ一覧 — 長い sha256 ハッシュがスマートフォンでは読む手段がありませんでした — が他の表と同じく横スクロールできるようになり、検索結果のスニペットに枠線の下から途中で切れた行が覗く問題も解消、長いタグ名や列名を持つバッジはページを押し広げず折り返すようになりました。

**バグ修正**

- fix(web): 幅広テーブルの到達不能とバッジの潰れを解消 (#516) — メタデータ一覧のラッパーが横スクロールを禁止しており、画面より広い内容に到達できませんでした。スクロール可能にし、行ラベルは 1 行を維持します。検索結果のスニペットは `line-clamp` が padding-box でクリップするため行の途中で切断されて見えていました — padding を外側に移し、表示行だけがきれいに見えるようにしました。バージョン履歴と項目一覧のサイズ列は折り返さないようにし、共有バッジには `wrap` バリアント(`overflow-wrap: anywhere` 付き)を新設してタグ・ファセット・グループチップ・検索例・列名バッジに適用 — 区切りのない長い名前も横スクロールを起こさず折り返します。レスポンシブ e2e は「テーブルが `overflow-hidden` の先祖にクリップされていないか」も検証するようになり、版履歴と 64 桁ハッシュをシードした公開リソースページも計測対象に加わりました

**ドキュメント**

- docs(site): モードレステーブルプレビューに合わせて LP の機能紹介文を更新 (#514) — 「DuckDB エクスプローラーで SQL 分析」から、一枚の表(その場でソート・フィルター・検索、SQL は Data API)の説明に改めました

## [0.20.0] - 2026-08-31

**Highlights**

- The table preview is now a single table — the "analysis mode" toggle is gone. Browsing stays as light as before, and the first sort, filter or search starts the analysis engine in the background: the action you took is applied automatically the moment the engine is ready.
- Public pages now hold up on phones: at 320–390 px widths the layout no longer scrolls horizontally, dataset titles keep their width, and the home statistics cards read as a 2×2 grid — guarded by a new responsive e2e test.

**Features**

- feat(web): modeless table preview with range-read analysis (#511) — the DuckDB-WASM "analysis mode" toggle is removed (ADR-048, replacing ADR-016). The initial table renders from lightweight range reads with no engine loaded; sorting, filtering or searching boots DuckDB-WASM behind the scenes without blocking the page, and if the engine or a query fails the table falls back to the plain view with a visible notice and retries on the next interaction. Under the hood, the `/preview` endpoint now implements RFC 9110 Range semantics faithfully — open-ended ranges stream to end of file instead of being truncated, suffix ranges are supported, HEAD always answers with the full length, responses are never falsely labeled partial, and malformed huge ranges are rejected — groundwork for streaming even larger previews in a later release.

**Bug Fixes**

- fix(web): prevent horizontal overflow on mobile widths (#512) — at phone widths (320–390 px) the dataset list no longer scrolls sideways, long dataset slugs wrap instead of stretching the page, dataset card titles are no longer squeezed to one character per line by the date block, the home statistics grid switches to two columns, and list headers and sort controls wrap. A new e2e test asserts no horizontal overflow on the public pages at 320 px and 390 px.

---

**ハイライト**

- テーブルプレビューが一枚の表になりました —「解析モード」トグルは廃止です。閲覧はこれまでどおり軽く、最初のソート・フィルター・検索の操作で解析エンジンが裏で起動し、準備が整った瞬間にその操作が自動で適用されます。
- 公開ページがスマートフォンでも崩れなくなりました。320〜390px 幅で横スクロールが発生せず、データセット名の潰れやトップの統計カードの縦積みも解消しています。回帰を防ぐ responsive e2e テストも追加しました。

**機能**

- feat(web): モードレステーブルプレビュー(Range 読み + 暗黙の解析起動)(#511) — DuckDB-WASM の「解析モード」トグルを廃止しました(ADR-048、ADR-016 を置換)。初期表示はエンジンなしの軽量な Range 読みで描画し、ソート・フィルター・検索の操作で DuckDB-WASM がページを塞がずに裏で起動します。エンジンやクエリが失敗した場合は通知を残して素の表示に降格し、次の操作で再起動を試みます。あわせて `/preview` エンドポイントの Range 応答を RFC 9110 に忠実に修正しました — 終端なし Range の 1 MB 切り詰めを廃止して EOF まで応答、suffix 形式に対応、HEAD は常に全長を返し、部分応答の偽装をなくし、壊れた巨大 Range は拒否します。将来のより大きなプレビューの配信に向けた下地です

**バグ修正**

- fix(web): スマホ幅での横スクロールを解消 (#512) — スマートフォン幅(320〜390px)でデータセット一覧が横にスクロールする問題を修正しました。長いデータセット slug は折り返し、日時ブロックがカードタイトルを 1 文字幅まで潰す問題も解消し、トップの統計グリッドは 2 カラムに切り替わり、一覧ヘッダーとソートボタンは折り返すようになりました。公開ページで横スクロールが発生しないことを 320px / 390px で検証する e2e テストを追加しています

## [0.19.1] - 2026-08-28

**Highlights**

- The landing page now leads straight to the live demo: a "View the Live Demo" button in the hero, and a hero visual built from real demo screens — a CSV resource page with its table preview and a GeoJSON resource page with its map preview, framed as browser windows.

**Features**

- feat(site): showcase the live demo on the landing page (#507) — the hero buttons regroup into two rows with a live-demo link, every external link opens in a new tab and carries an external-link icon, and two browser-framed screenshots of the demo site cascade below the hero. The screenshots are captured from the Japanese UI and shipped as lazy-loaded WebP with fixed dimensions, so the page stays light and layout-stable.

---

**ハイライト**

- LP からデモサイトへ直接たどり着けるようになりました。ヒーローに「デモサイトを見る」ボタンを追加し、デモの実画面 — CSV リソースページのテーブルプレビューと GeoJSON リソースページの地図プレビュー — をブラウザウィンドウ風にあしらったビジュアルを掲載しています。

**機能**

- feat(site): LP でライブデモを紹介 (#507) — ヒーローのボタンを 2 段組に再構成してデモへのリンクを追加し、外部リンクはすべて別タブで開くようにして外部リンクアイコンを付けました。ヒーロー直下にはデモサイトの実画面 2 枚をブラウザフレーム付きで重ねて配置しています。スクリーンショットは日本語 UI で撮影し、遅延読み込みの WebP + サイズ固定で軽さとレイアウト安定性を保っています

## [0.19.0] - 2026-08-28

**Highlights**

- Table preview and row-level versioning now cover every CSV/TSV the catalog accepts: the interpretation cap rose from 50 MB to 100 MB, matching the upload and URL-fetch limits, so there is no longer a size band where a file can be registered but gets no table preview, no row-level diff and no Data API.

**Features**

- feat(pipeline): raise the parquet interpretation cap to the upload limit (#505) — CSV/TSV files between 50 MB and 100 MB now get a table preview, DuckLake row-level versioning and diffs, and Data API queries. Measured before raising: a 100 MB CSV interprets in about 2 seconds and every DuckLake operation on it stays under half a second at the production memory limits. No migration is needed — the hourly sweep picks up already-registered files in that band by itself after the upgrade.
- feat(web): add brand-controlled noindex robots meta tag (#504) — a brand can set `noindex: true` in its brand config to emit a site-wide `noindex, nofollow` robots meta tag, for demo or staging deployments that should stay out of search engines. Crawling itself stays allowed, so the meta tag remains visible to crawlers.

---

**ハイライト**

- テーブルプレビューと行レベルの版管理が、カタログに登録できるすべての CSV/TSV をカバーするようになりました。解釈の上限を 50 MB から 100 MB に引き上げてアップロード・外部 URL 取得の上限と揃えたため、「登録はできるのにテーブルプレビューも行レベル差分も Data API も使えない」サイズ帯がなくなりました。

**機能**

- feat(pipeline): Parquet 解釈の上限をアップロード上限まで引き上げ (#505) — 50〜100 MB の CSV/TSV でもテーブルプレビュー・DuckLake の行レベル版管理と差分・Data API クエリが使えるようになりました。引き上げ前に計測済みで、100 MB の CSV の解釈は約 2 秒、DuckLake の各操作は本番のメモリ制限下で 0.5 秒未満です。マイグレーションは不要です — アップグレード後、毎時の sweep が該当サイズ帯の登録済みファイルを自動で取り込み直します
- feat(web): ブランド設定によるサイト全体の noindex 指定 (#504) — ブランド設定で `noindex: true` を指定すると、サイト全体に `noindex, nofollow` の robots メタタグを出力します。検索エンジンに載せたくないデモ・ステージング環境向けの機能です。クロール自体は許可したままにするため、メタタグはクローラーから見える状態を保ちます

## [0.18.0] - 2026-08-27

**Highlights**

- Version history is now visible to everyone: the public resource page lists past versions with per-version download, so visitors can see how a resource has evolved without a dashboard account.
- Queryable resources get a "Data API" panel that teaches the query API in place — copyable endpoint URLs, curl / JavaScript examples, and an editable SQL example you can run right in the dialog.

**Features**

- feat(web): show version history on the public resource page (#500) — a collapsible section lists versions (latest 10 with "show all") with creation date, size and per-version download, and shows deleted versions as tombstones; the version-list endpoints now allow short anonymous CDN caching
- feat(web): add Data API panel with runnable SQL examples (#496) — endpoint URLs and curl / JavaScript snippets carry the real resource id, and the SQL example (pre-filled with the resource's actual columns) runs against the server-side query sandbox with results in a table; syntax highlighting is lazy-loaded so the initial bundle size is unchanged

**Bug Fixes**

- fix(api): align queryable flag with actual query availability (#498) — `queryable` now means a query will actually work: resources whose interpretation produced no table, whose preview was removed, or whose preview describes replaced content no longer claim to be queryable (REST and MCP), and querying such a stale preview is rejected instead of silently returning old data
- fix(lake): refresh expired S3 credentials in cached DuckDB instances (#501) — on AWS the DuckLake S3 credentials were resolved once per process and expired a few hours later, stalling row-level diff loading until a restart; the credentials now refresh automatically and an expired session is rebuilt

---

**ハイライト**

- 版履歴がすべての閲覧者に公開されました。公開リソースページに過去の版の一覧と版指定ダウンロードが表示され、ダッシュボードのアカウントがなくてもリソースの更新経緯を確認できます。
- クエリ可能なリソースに「Data API」パネルが付きました。エンドポイント URL のコピー、curl / JavaScript の使用例、そしてその場で編集・実行できる SQL 例で、クエリ API の使い方をページ上で学べます。

**機能**

- feat(web): 公開リソースページに版履歴を表示 (#500) — 折りたたみセクションに版の一覧（最新 10 件 + 「すべての版を表示」）を作成日時・サイズ・版指定ダウンロード付きで表示し、削除済みの版は墓標として表示します。版一覧 API は匿名アクセスに限り短時間の CDN キャッシュを許可するようになりました
- feat(web): 実行可能な SQL 例付きの Data API パネルを追加 (#496) — エンドポイント URL と curl / JavaScript スニペットには実際のリソース ID が入り、実際の列名を埋め込んだ SQL 例はサーバーサイドのクエリサンドボックスでその場で実行して結果をテーブル表示できます。シンタックスハイライトは遅延ロードのため初期バンドルサイズは変わりません

**バグ修正**

- fix(api): queryable フラグを実際のクエリ可否と一致させる (#498) — `queryable` が「クエリが実際に動くこと」を意味するようになりました。解釈がテーブルを生まなかったリソース、プレビューが削除されたリソース、内容差し替え前のプレビューが残っているリソースはクエリ可能と申告しなくなり（REST / MCP 共通）、古いプレビューへのクエリは旧内容を黙って返す代わりに拒否されます
- fix(lake): キャッシュ済み DuckDB インスタンスの期限切れ S3 認証情報を更新 (#501) — AWS では DuckLake の S3 認証情報がプロセスごとに一度だけ解決され、数時間後に失効すると再起動まで行レベル差分の取込が止まっていました。認証情報は自動更新され、失効したセッションは再構築されます

---

## [0.17.1] - 2026-08-24

Infrastructure-only fix for AWS pipeline deploys of v0.17.0. No change to application behaviour.

**Bug Fixes**

- fix(infra): use MEDIUM compute for pipeline asset publishing — the default SMALL (3 GB) CodeBuild instance ran out of memory during the web image's type check (the heavier type inference in better-auth 1.7 pushed it over the limit) and the build failed with no diagnostics (#494)

---

v0.17.0 の AWS パイプラインデプロイ向けのインフラ修正のみです。アプリケーションの動作に変更はありません。

**バグ修正**

- fix(infra): パイプラインのアセット公開ビルドを MEDIUM に引き上げ — デフォルトの SMALL(3GB)CodeBuild インスタンスでは web イメージの型チェック中にメモリが枯渇し(better-auth 1.7 の重い型推論が限界を超えた)、診断なしでビルドが失敗していました (#494)

## [0.17.0] - 2026-08-24

**Highlights**

- Better Auth is upgraded from 1.6 to 1.7. Version 1.7 changes how accounts are identified: instead of the provider-configuration name, each account is now keyed by the identity that actually vouched for it — `(issuer, accountId)` — enforced by a database unique constraint. Existing password accounts are migrated automatically; no user action is needed and sessions stay valid.
- The migration is designed for zero-downtime rolling deploys: the schema stays compatible with 1.6 processes running alongside it, so sign-in keeps working while old and new instances overlap, and an automatic rollback leaves a working system. The leftover compatibility shims will be removed in a later release.

**Features**

- feat(api): upgrade better-auth to 1.7 with account issuer migration (#490)

**Tests / CI**

- perf(test): run web unit tests in the vmThreads pool, cutting unit-test CI time roughly in half (#488)
- test(lake): raise hookTimeout to match testTimeout (#489)
- ci: exclude `.next/cache` from turbo build outputs to keep CI caches small (#487)
- ci: redeploy the documentation site when the release version or date changes (#486)
- build(deps): update the pinned CodeQL action to 4.37.8 in the analysis workflows (#492)

---

**ハイライト**

- Better Auth を 1.6 から 1.7 に更新しました。1.7 ではアカウントの同定方法が変わり、プロバイダー設定名ではなく「そのアカウントの身元を実際に保証した発行者」を使う `(issuer, accountId)` の組がデータベースの一意制約として強制されます。既存のパスワードアカウントは自動で移行され、利用者の操作は不要です。セッションも維持されます。
- マイグレーションは無停止のローリングデプロイを前提に設計しています。移行後のスキーマは 1.6 のプロセスとも互換なので、新旧インスタンスが併走する間もサインインは動き続け、自動ロールバックが起きても動作する状態が保たれます。互換のために残した措置は後続リリースで削除します。

**機能**

- feat(api): better-auth 1.7 への更新と account issuer マイグレーション (#490)

**テスト / CI**

- perf(test): web ユニットテストを vmThreads プールで実行し、ユニットテストの CI 時間を約半分に短縮 (#488)
- test(lake): hookTimeout を testTimeout に合わせて引き上げ (#489)
- ci: turbo のビルド出力から `.next/cache` を除外し、CI キャッシュの肥大を解消 (#487)
- ci: リリースバージョン・日付の変更時にドキュメントサイトを再デプロイ (#486)
- build(deps): 解析ワークフローの CodeQL action ピンを 4.37.8 に更新 (#492)

## [0.16.1] - 2026-08-24

Fixes a deployment blocker: web container images built from v0.15.1 and v0.16.0 fail to start. Use this release for any deploy.

**Bug Fixes**

- fix(web): update Next.js to 16.3.2 so the standalone server boots — 16.3.1's standalone output missed `@swc/helpers`' esm files and the server crashed on start with `MODULE_NOT_FOUND` (#484)

**CI**

- ci: boot-smoke the Next standalone output in web-build, so a server that builds but cannot start fails the pull request instead of the deploy (#484)

---

デプロイを妨げる問題の修正です: v0.15.1・v0.16.0 からビルドした web コンテナイメージは起動に失敗します。デプロイにはこのリリースを使ってください。

**バグ修正**

- fix(web): Next.js を 16.3.2 に更新し standalone サーバーが起動するように修正 — 16.3.1 の standalone 出力は `@swc/helpers` の esm ファイルを含まず、起動時に `MODULE_NOT_FOUND` でクラッシュしていました (#484)

**CI**

- ci: web-build で standalone 出力を実際に起動するスモークを追加 — 「ビルドは通るが起動できない」欠陥をデプロイでなく PR の段階で検出します (#484)

## [0.16.0] - 2026-08-23

**Highlights**

- The raw-text preview now has a line-number gutter. For CSV/TSV it numbers parsed records under the dialect the file was actually read with — a record spanning quoted newlines gets one number — so the "rows not in the table (at line N)" note finally points at a line you can find in the text. The worker records the sniffed dialect alongside the dropped-line numbers to make that exact.
- Primary keys are now visible to readers, not just to editors: `GET /resources/{id}/schema` and the MCP `get_resource_schema` tool report the settled key, and the preview table, the analysis mode, and the fields list mark its columns in the same colour the key picker uses.
- Numeric columns right-align with tabular figures and decimal columns line up on the decimal point in both preview modes, and DATE/TIMESTAMP values now render identically in the plain table and the analysis mode.

**Features**

- feat: line numbers, key marking, and numeric alignment in resource previews (#480)

---

**ハイライト**

- テキストプレビューに行番号欄が付きました。CSV/TSV では、ファイルが実際に読まれた方言のもとでパース済みレコード単位に番号を振ります(引用符内改行をまたぐレコードは 1 つの番号)。これにより「ファイルにあって表に含まれていない行数(N 行目)」の注記が、テキスト上で実際に見つけられる行を指すようになりました。正確を期すため、worker は落ちた行番号の横にスニフした方言を記録します。
- 主キーが閲覧者にも見えるようになりました。`GET /resources/{id}/schema` と MCP の `get_resource_schema` が確定済みの主キーを返し、プレビューテーブル・解析モード・項目一覧が主キー列を管理画面のピッカーと同じ色で表示します。
- 両プレビューモードで整数・数値列が等幅数字の右揃えになり、数値列は小数点位置が揃います。日付・日時の表示もテーブル表示と解析モードで統一されました。

**機能**

- feat: リソースプレビューの行番号・主キー表示・数値桁揃え (#480)

## [0.15.1] - 2026-08-23

Dependency updates and faster CI. No change to application behaviour.

**Dependencies**

- 33 minor and patch bumps across the workspace (#475), including pg 8.23, hono 4.13.3, next 16.3.1, papaparse 5.6, and the AWS SDK / CDK line. better-auth stays on 1.6.x (1.6.30): 1.7 is a breaking release and is held back for a migration of its own (#472).
- aws-cdk-lib 2.266 propagates tags to ALB listeners, so the infrastructure golden templates were updated to match. The next deploy shows tag-only additions on listeners — an in-place, non-disruptive change (#475).

**CI**

- Pull request CI got faster: the database-integration job skips changes that touch only docs, the doc site, or infrastructure code; the Next.js build check runs beside the database suites instead of in front of them; and a superseded push cancels the run it obsoleted (#477).

---

依存関係の更新と CI の高速化のみで、アプリケーションの動作に変更はありません。

**依存関係**

- ワークスペース全体で 33 件の minor / patch 更新（#475）。pg 8.23、hono 4.13.3、next 16.3.1、papaparse 5.6、AWS SDK / CDK 系など。better-auth は 1.6 系（1.6.30）に留めています — 1.7 は破壊的変更を含むため、専用のマイグレーションとして別途対応します（#472）。
- aws-cdk-lib 2.266 が ALB リスナーへタグを伝播するようになったため、インフラのゴールデンテンプレートを追随させました。次回デプロイではリスナーへのタグ追加のみの差分が出ます — 置換を伴わない無停止の変更です（#475）。

**CI**

- PR の CI を高速化しました: DB 統合テストのジョブはドキュメント・ドキュメントサイト・インフラコードのみの変更をスキップし、Next.js のビルドチェックは DB テストの手前ではなく並列に実行され、古くなった push の実行は新しい push がキャンセルします（#477）。

## [0.15.0] - 2026-08-23

**Highlights**

- **Row-level diffs can now track changed rows.** Declare a primary key on a resource — the column, or combination of columns, that identifies a row — and diffs between versions report "N rows changed" with before → after samples, instead of showing every edit as one removal plus one addition. The key is checked before it is applied (present in the content, no empty values, unique across rows), each version records the key it was read under, and content that does not satisfy the key is left out of row-level diffs with the reason shown in the version list (#439, #440, #443, #444, #445, #446, #448).
- **Reverting now issues a new version instead of setting history aside.** "Stop and revert" publishes the restored content forward as a new version — the history gains a "Re-published vN" row, and no version is removed or hidden. Resources that an old-style revert had left with set-aside versions are converted by a new one-time item on the site administrator's dashboard, so the latest-version label agrees with what is being served (#432, #437).
- **CSV interpretation is steadier around ragged rows and footnotes.** A CSV with an occasional ragged row is still read as a table, and the interpretation says which lines were dropped. Data rows are no longer deleted just because their first cell begins like a footnote, padded notes are judged by the same rule in both passes, and the preview shows one footer wherever the table is read (#450, #455, #456, #457).
- **Private datasets no longer leave traces on public surfaces.** Public list counts, tag and format lists, and deleted-dataset counts no longer reveal that a private dataset exists (#461, #466).
- **Form fields no longer turn gray under OS dark mode.** With the operating system set to dark, inputs rendered with a gray background that made them look disabled. The dark-theme styles now stay off until KUKAN actually ships a dark theme (#467).

**Features**

- feat(web): let an admin choose the columns a resource's rows are identified by (#448)
- feat(api): say what each version was read under, and why one was refused (#446)
- feat(api): answer whether a key would work before it is applied (#445)
- feat(lake): match rows by the key both versions were loaded under (#444)
- feat(lake): apply a keyed version row by row, or record why it cannot be (#443)
- feat(api): let an editor settle the key rows are identified by (#440)
- feat(api): freeze the key a version is read under (#439)
- feat(api): make a revert publish the version it goes back to (#432)

**Changes**

- The new-dataset page no longer asks for a source URL (#462)

**Bug Fixes**

- fix(api): hide private-dataset traces from public tag, format, and deleted-count surfaces (#466)
- fix(api): hide private datasets from public list counts (#461)
- fix(web): one footer under the table, whichever way it is being read (#457)
- fix(worker): judge a padded note by the same rule, and count what both passes took (#456)
- fix(worker): stop deleting rows because their first cell begins like a footer (#455)
- fix(worker): read a CSV with a ragged row as a table, and say which line was dropped (#450)
- fix(api): convert the versions an old-style revert set aside (#437)
- fix(web): scope dark variant to explicit class so OS dark mode does not gray out inputs (#467)

**Documentation**

- The data admin guide documents the primary key control, the six reasons a diff can be unavailable, and the new revert behaviour; wording about deleting a version now claims exactly what a deletion guarantees (#468).
- The open ii-b design decisions were settled in the implementation spec before the work began (#431).

---

**ハイライト**

- **行レベル差分が「変更された行」を追跡できるようになりました。** リソースに主キー — 行を同定する列、または列の組み合わせ — を指定すると、版どうしの差分が「変更 N 行」と変更前 → 変更後の抜粋を表示します。指定が無い場合、1 行の書き換えはこれまでどおり「追加 1 行 + 削除 1 行」として現れます。キーは適用前に検査され（内容にその列があること・空の値が無いこと・行ごとに値が重複しないこと）、各版は自分が読まれたときのキーを記録し、キーを満たさない内容は理由つきで行レベル差分の対象外になります（#439、#440、#443、#444、#445、#446、#448）。
- **巻き戻しが、履歴を脇へ避ける代わりに新しい版を発行するようになりました。** 「中止して巻き戻す」は戻す内容を新しい版として前へ発行します — 履歴には「vN を再公開」の行が増え、どの版も消えたり隠れたりしません。旧方式の巻き戻しが脇へ避けた版が残っているリソースは、サイト管理者ダッシュボードに追加された一度きりの変換で、最新バージョンの表示と配信中の内容が一致する状態になります（#432、#437）。
- **CSV の解釈が、列数の乱れと脚注に対して安定しました。** 一部の行の列数が揃っていない CSV も表として読み、どの行を落としたかを解釈が報告します。先頭セルが脚注のように始まるだけでデータ行が消されることはなくなり、パディングされた注記は両方のパスで同じ規則で判定され、プレビューの脚注はどの読み方でも 1 つだけ表示されます（#450、#455、#456、#457）。
- **非公開データセットが公開側に痕跡を残さなくなりました。** 公開の一覧件数、タグ・フォーマットの一覧、削除済み件数から、非公開データセットの存在が推測できなくなりました（#461、#466）。
- **OS のダークモードで入力欄がグレーになる問題を修正しました。** OS がダークモード設定のとき、入力欄の背景がグレーになり無効状態と見分けがつきませんでした。KUKAN が実際にダークテーマを提供するまで、ダークテーマ用のスタイルは発火しなくなりました（#467）。

**機能**

- feat(web): リソースの行を同定する列を管理者が選べるようにする（#448）
- feat(api): 各版が何のキーで読まれたか・なぜ拒否されたかを返す（#446）
- feat(api): キーが機能するかを適用前に答える（#445）
- feat(lake): 両方の版が読まれたキーで行を突き合わせる（#444）
- feat(lake): キー付きの版を行単位で適用し、できない理由を記録する（#443）
- feat(api): 行を同定するキーを編集者が確定できるようにする（#440）
- feat(api): 版が読まれたキーを版に凍結する（#439）
- feat(api): 巻き戻しを「戻り先の内容の再発行」にする（#432）

**変更**

- 新規データセット作成ページからソース URL 欄を削除しました（#462）

**バグ修正**

- fix(api): 非公開データセットの痕跡を公開のタグ・フォーマット・削除済み件数から隠す（#466）
- fix(api): 非公開データセットを公開の一覧件数から隠す（#461）
- fix(web): テーブルの脚注をどの読み方でも 1 つにする（#457）
- fix(worker): パディングされた注記を同じ規則で判定し、両パスの所要を数える（#456）
- fix(worker): 先頭セルが脚注のように始まる行を削除しない（#455）
- fix(worker): 列数の乱れた CSV を表として読み、落とした行を報告する（#450）
- fix(api): 旧方式の巻き戻しが脇へ避けた版を変換する（#437）
- fix(web): dark バリアントを明示クラスに限定し OS ダークモードで入力欄がグレーになるのを防ぐ（#467）

**ドキュメント**

- データ管理者ガイドに主キーの指定、差分を取得できない 6 つの理由、新しい巻き戻しの挙動を記載しました。版の削除についての文言は、削除が保証する範囲だけを主張するよう改めました（#468）。
- ii-b の未確定だった設計判断を、実装前に実装仕様書で確定しました（#431）。

## [0.14.0] - 2026-08-17

**Breaking Changes**

- A version's API response no longer carries `purgeReason`. The reason an administrator types when purging a version was readable by anyone who could read the resource — anonymously, on a public dataset — and for a takedown that text can describe the very content being removed. There is nothing to migrate unless a client was reading the field; who purged what, when and why is still recorded in the audit log (#429).

**Highlights**

- **A purge no longer destroys a resource's row history.** Purging the newest version could drop the resource's row-level table outright: whenever the version serving underneath had never been ingested — too large for the row store, or not tabular — the purge read "nothing to fall back to" and dropped the whole table, including the versions that did have rows. Nothing put it back afterwards. Purges from this release step the table back onto the newest version that actually holds rows, and drop it only when no version does (#427).
- **The purge confirmation now says what will happen.** Instead of describing every branch conditionally, it names the case: whether this is the version currently being served, which version serving falls back to afterwards, or that nothing being served and nothing derived from it changes. Both answers come from the server, because neither can be worked out from the version list — after a revert, the version being served is not the newest one, and while a purge is in flight it is not the newest active one either (#428).
- **A revert now takes the row history with it.** Reverting a resource's content left the row-level table holding exactly the rows the revert had retracted, and the next update built on top of them. A revert now moves the table back as well, and an ingest begins from the version it builds on rather than from whatever the table happened to be holding (#422, #423).
- **What a purge claims is what a purge does.** The confirmation no longer promises that row data is erased. Row-level storage keeps history for every resource in one shared series, so a purge can make a version unobtainable without being able to free its bytes — the wording now says that plainly, and says what is guaranteed instead (#424).

**Features**

- feat(api): tell the purge screen which version is live (#428)

**Bug Fixes**

- fix(api): stand a purged table on layer 2's own version (#427)
- fix(api): stop handing a purge reason to everyone who can read the resource (#429)
- fix(api): follow a revert through into the DuckLake table (#422)
- fix(api): stand the lake table on its base before an ingest (#423)
- fix(web): correct what a version purge claims (#424)

**Documentation**

- The administrator guide said the version history keeps the reason you type when purging. It does not, and the guide now says so — the field is a note for the operators, not a place to restate what had to be removed (#429).
- The implementation specifications are split into `docs/specs/jp/` and `docs/specs/en/`, the way the ADRs already were. Japanese remains authoritative (#426).

---

**破壊的変更**

- 版の API 応答から `purgeReason` を削除しました。版をパージするときに管理者が入力する理由は、そのリソースを読める人すべて — 公開データセットなら匿名でも — が読める状態でした。削除要請への対応では、その文面が消すはずだった内容そのものを記述していることがありえます。このフィールドを読んでいたクライアントがなければ移行は不要です。誰が何をいつどんな理由でパージしたかは、引き続き監査ログに記録されます（#429）。

**ハイライト**

- **パージがリソースの行履歴を壊さなくなりました。** 最新版をパージすると、リソースの行レベルテーブルごと落ちることがありました。その下で配信されていた版が行ストアに入っていない場合 — サイズ超過、または表形式でない場合 — パージが「戻り先が無い」と読み、行を持っていた過去の版まで含めてテーブル全体を落としていました。その後それを戻す仕組みもありませんでした。本リリース以降のパージは、実際に行を持っている最新の版までテーブルを戻し、そういう版が1つも無いときにだけ落とします（#427）。
- **パージ確認画面が「何が起きるか」を明示します。** すべての分岐を条件付きで並べるのをやめ、場合を名指しします — この版が現在配信されている内容か、配信がどの版へ戻るか、あるいは配信中の内容とその派生物は何も変わらないか。どちらの答えもサーバーが返します。版一覧からは決められないためです（巻き戻しの後は配信中の版が最新版ではなく、パージ実行中は最新の有効な版でもありません）（#428）。
- **巻き戻しが行履歴も一緒に戻します。** リソースの内容を巻き戻しても、行レベルテーブルは撤回したはずの行を保持したままで、次の更新はその上に積まれていました。巻き戻しはテーブルも戻すようになり、取り込みは「テーブルにたまたま入っていた内容」ではなく「その版が積む土台」から始まります（#422、#423）。
- **パージの説明が実際の動作と一致しました。** 確認画面は「行データを消去する」とは言わなくなりました。行レベルのストレージは全リソースの履歴を1つの系列で保持するため、パージは版を取得できなくすることはできても、そのバイト列を解放できるとは限りません。文面はその事実と、代わりに何を保証するのかを述べるようになりました（#424）。

**機能**

- feat(api): パージ画面へ「どの版が配信中か」を返す（#428）

**バグ修正**

- fix(api): パージ後のテーブルを層 2 自身の戻り先に立てる（#427）
- fix(api): リソースを読める全員にパージ理由を渡すのをやめる（#429）
- fix(api): 巻き戻しを DuckLake テーブルまで追随させる（#422）
- fix(api): 取り込みの前にテーブルを土台へ立てる（#423）
- fix(web): 版のパージが主張する内容を訂正（#424）

**ドキュメント**

- 管理者ガイドに「版履歴にはパージ理由が残る」と書かれていましたが、実際には残りません。ガイドを訂正しました — 理由欄は運用者向けのメモであって、消すべき内容を書き写す場所ではありません（#429）。
- 実装仕様書を ADR と同じように `docs/specs/jp/` と `docs/specs/en/` へ分割しました。日本語が正本です（#426）。

## [0.13.1] - 2026-08-12

Documentation only. No change to the application.

**Documentation**

- The password change added in 0.13.0 is now documented. The user guide says where the form is and what a password has to satisfy — 15 characters and a zxcvbn score of 3 out of 4, and that length alone will not carry a password built out of your own email address, username or display name. The system administrator guide gains `PASSWORD_MIN_SCORE`, what it applies to, and why not to lower it outside development (#420).

---

ドキュメントのみの更新です。アプリケーションに変更はありません。

**ドキュメント**

- 0.13.0 で追加したパスワード変更のドキュメントを整備しました。利用者ガイドにフォームの場所と条件（15 文字以上、zxcvbn スコア 4 段階中 3 以上、および自分のメールアドレス・ユーザー名・表示名から作ったものは長さを満たしても通らないこと）を追記し、システム管理者ガイドに `PASSWORD_MIN_SCORE` の適用範囲と、開発環境以外で下げるべきでない理由を追加しました（#420）。

## [0.13.0] - 2026-08-12

**Highlights**

- **Change your own password.** Signing in with a password no longer means asking an administrator to change it. The profile page now carries a password form, and every place a password is set — sign-up, the admin user screen, the `db:create-user` script — is held to the same strength policy: at least 15 characters, and a zxcvbn guessability score of 3 out of 4. `PASSWORD_MIN_SCORE` can lower the score requirement for local development; the length minimum applies regardless (#397).
- **Member counts on the organization and category lists.** The dashboard lists now show how many people belong to each organization and category, without opening it. The count appears only for a viewer who is a member of that organization or category — everyone else sees the list unchanged (#409).
- **A purge now removes the row data it left behind.** Purging a dataset was leaving its row-level tables in DuckLake: the query that decides which resources have row data was comparing a row to itself and finding none. The data was gone from every interface but still resident in the lake, and no error was raised. Purges run from this release remove it. Data purged before it may still be present, and re-purging is not possible once the dataset is gone — please contact us if this matters for your deployment (#414).

**Features**

- feat: self-service password change, gated by a strength policy (#397)
- feat: show member counts on the organization and category lists (#409)

**Bug Fixes**

- fix(api): correlate the purge and backfill subqueries through drizzle (#414)
- fix(api): stop self-service renames through Better Auth's update-user (#400)
- fix(worker): pace one host's health checks at the rate it asks for (#403)

**Internal**

- Raw SQL that Drizzle can express natively has been swept out of the query layer, and a lint rule now rejects the pattern behind #414 — a hand-written correlated subquery in a select projection, which Drizzle silently strips the table qualifier from (#410, #412, #413, #414, #416, #417, #418).
- refactor(ui): adopt shadcn Field and InputGroup so forms stop hand-rolling aria wiring (#408)

---

**ハイライト**

- **自分でパスワードを変更できるようになりました。** パスワードでサインインしている場合、変更のたびに管理者へ依頼する必要がなくなります。プロフィールページにパスワード変更フォームを追加し、サインアップ・管理者のユーザー画面・`db:create-user` スクリプトを含め、パスワードを設定するすべての箇所に同じ強度ポリシーを適用しました（15 文字以上、zxcvbn の推測困難性スコア 4 段階中 3 以上）。`PASSWORD_MIN_SCORE` でスコア要件を下げられますが、開発用途向けです。文字数の下限は設定に関わらず適用されます（#397）。
- **組織・カテゴリ一覧にメンバー数を表示。** ダッシュボードの一覧で、各組織・カテゴリの所属人数が開かずに分かるようになりました。表示されるのはその組織・カテゴリのメンバーに対してのみで、それ以外の利用者には従来どおりの表示です（#409）。
- **パージがデータ本体を残していた問題を修正。** データセットのパージ後も、行レベルのテーブルが DuckLake に残っていました。どのリソースが行データを持つかを判定するクエリが、行を自分自身と比較して常に該当なしと答えていたためです。画面上はすべて削除されているのにデータ本体は残り、エラーも出ない状態でした。本リリース以降のパージでは削除されます。**本リリース以前にパージしたデータは残っている可能性があり、データセットが消えているため再パージはできません。** 該当する場合はご連絡ください（#414）。

**機能**

- 強度ポリシー付きのセルフサービスなパスワード変更（#397）
- 組織・カテゴリ一覧へのメンバー数表示（#409）

**バグ修正**

- パージと backfill の相関サブクエリを Drizzle で組み立てるよう修正（#414）
- Better Auth の update-user 経由での自己名称変更を遮断（#400）
- ヘルスチェックを相手ホストが求める間隔に合わせて実行（#403）

**内部**

- Drizzle でそのまま表現できる生 SQL をクエリ層から一掃し、#414 の原因となったパターン（投影内に手書きした相関サブクエリ。Drizzle がテーブル修飾を静かに落とす）を lint で機械的に弾くようにしました（#410, #412, #413, #414, #416, #417, #418）。
- フォームの aria 属性の手組みをやめ、shadcn の Field / InputGroup を採用（#408）

## [0.12.0] - 2026-08-10

**Required After Upgrading**

- **Run the one-time version backfill.** Resources created before this release have no version, and until they have one they are outside everything this release adds: no history, no downloadable past version, no row-level diff. Nothing backfills them on its own, and it is the only manual step this release asks for. Sign in as a site administrator and use the **Version backfill** prompt on the dashboard — it records each resource's current file as v1 and loads tabular versions into the row-level diff. Nothing is re-fetched, re-indexed, or copied, and the prompt disappears once the migration is complete (#157).

**Highlights**

- **Resources keep their history.** Replacing a resource's file no longer discards what was there. The previous file is retained as a numbered version, and every version can be downloaded exactly as it was. A version is only created when the content actually changed, so re-fetching an unchanged external URL adds nothing and says so. When the law requires it, a version can be permanently destroyed — and the erasure reaches the derived layers too: its Parquet preview, its row-level diff snapshot, and the extracted text held for search (#155, #177, #193, #233).
- **CSV and TSV resources show what changed between two versions, row by row.** The row-level diff is computed in DuckLake and reports rows added and removed. Without a declared primary key an edited row necessarily reads as one removal and one addition, and the diff states that it was computed without a key rather than leaving you to guess (#167, #370).
- **A pipeline run can be stopped, and its content put back.** A resource being fetched or interpreted can be interrupted from the dashboard, the content reverted to the version before it, and a resource left half-done now says so instead of looking finished (#212, #213, #214).
- **CSV interpretation now runs on DuckDB.** Column types, previews, and per-column statistics all come from one pass over the file, so the schema and the Parquet preview can no longer describe different things, and leading-zero codes and over-long integers keep their digits. A version's format is settled from its own bytes rather than inherited (#241, #254).

**Features**

- **Create a dataset from a URL, not only from a file.** The new-dataset page accepts an external URL as the first resource, so a catalog that links to files hosted elsewhere no longer has to upload them first (#351).
- **Delete and restore a dataset from the dashboard.** A deleted dataset now leaves the public listings immediately, and a restore puts it back (#341).
- **Reach the public page from the dashboard.** Dashboard listings and editors link to the page a visitor sees (#340).
- **Rows open their editor.** Clicking a dataset, resource, organization, category, announcement, or user row opens its editor rather than requiring the action menu (#156, #158).
- **The dashboard says why a resource failed.** A resource whose pipeline errored shows the reason to users who may edit that dataset, instead of reporting only that something went wrong (#334).
- **A one-time version backfill for resources that predate versioning.** A site administrator sees a prompt on the dashboard and can record each existing resource's current file as v1, and load tabular versions into the row-level diff. Nothing is re-fetched or re-indexed, and the prompt disappears once the migration is done (#157).

**Bug Fixes**

- **Japanese single-byte encodings are re-checked.** When the detector settled on a single-byte encoding, a Japanese file could be decoded as something else; a Japanese-specific detector now gets the final say (#345).
- **Replacing a resource's file keeps its editor open** instead of closing it out from under you (#339).
- **A dataset's resource list settles once, not on every render,** which was causing needless refetching in the dashboard (#348).
- **A restored dataset is rebuilt in the search index,** and a refused request is reported as itself rather than as a generic failure (#342).
- **Redirect hops obey the limits the first request obeys,** and a redirect no longer carries credentials or downgrades the scheme (#314, #330).
- **An upload's promotion is bound to the key it was written to,** and a replacement's metadata is held until its bytes land rather than describing content that has not arrived (#185, #187).
- **Objects left behind by earlier crashed runs are reclaimed.** Storage objects are now recorded before they are written, and a reconciliation pass names the ones that leaked before that ledger existed so they can be cleaned up (#215, #328).
- **The health checker gets a column of its own** instead of sharing the metadata column, and a per-host budget instead of only an overall one (#359, #368).

**Performance**

- **Preview Parquet is compressed with ZSTD,** measured at 3.25 MB against Snappy's 8.40 MB on the same input, so a preview page costs about a third of the bytes to fetch. Files written before this stay Snappy and are still read (#303).
- **The DuckDB-WASM binaries are emitted as build assets,** retiring the copy step that staged them beside the build (#301).
- **A host is resolved once per batch, not once per URL,** during link health checks (#324).
- **Content that is already derived is not derived again** when a run re-runs over unchanged bytes (#343).

**Security**

- **DNS resolution goes through c-ares, restoring the SSRF address check** that the platform resolver had bypassed (#309).
- **Blocked names are refused at the connection,** and a refused fetch says why (#357).
- **One SSRF blocklist, called by both the API and the worker,** rather than two that could drift apart (#318).

**Maintenance**

- Updated `openai` to 7.x, `jsdom` to 30.x, `js-yaml` to 5.x, and `@testing-library/jest-dom` to 7.x, and cleared the remaining dependency advisories (#211, #282, #283, #377, #380).
- Tests in the API, worker, and lake packages are now type-checked (#217, #218, #347).
- Integration tests run in parallel with one database per pool slot (#322), and CI carries the turbo and pnpm caches between runs (#325, #326).

**Deployment**

- This release adds migrations 0017–0035, introducing the version, orphaned-object, and pipeline-claim tables and adding columns to `resource`. The worker applies them at startup, so no manual step is needed. Changes to tables introduced within this release are self-contained; no pre-existing table loses a column.
- Container images now ship the DuckDB extensions (`httpfs`, `aws`, `postgres`, `ducklake`), installed at build time. A closed-network deployment therefore needs no egress to `extensions.duckdb.org`, at the cost of a larger image.

---

**アップグレード後に必要な作業**

- **一度きりのバージョン補完を実行してください。** 本リリース以前に作成されたリソースには版がありません。版が付くまで、そのリソースは本リリースで追加された機能の外側にあります（履歴なし・過去版のダウンロード不可・行レベル差分なし）。自動では補完されず、本リリースで手動作業が必要なのはこれだけです。サイト管理者でサインインし、ダッシュボードに表示される「**バージョンの補完**」を実行してください。各リソースの現在のファイルが v1 として記録され、表形式の版が行レベル差分に取り込まれます。再取得・再インデックス・コピーは行われず、完了すると案内は表示されなくなります（#157）。

**ハイライト**

- **リソースが履歴を保持するようになりました。** リソースのファイルを差し替えても、それまでの内容は破棄されません。差し替え前のファイルは版番号付きで保持され、各版は当時のままダウンロードできます。版が作られるのは内容が実際に変わったときだけなので、外部 URL を再取得しても中身が同じなら版は増えず、その旨が表示されます。法的な要請がある場合は特定の版を完全に消去でき、消去は派生層にも及びます（Parquet プレビュー、行レベル差分のスナップショット、検索用に保持している抽出テキスト）（#155、#177、#193、#233）。
- **CSV / TSV リソースは、版と版の間で何が変わったかを行単位で表示します。** 行レベル差分は DuckLake 上で計算され、追加・削除された行を報告します。主キーの指定がない状態では編集された行は「削除 1 行 + 追加 1 行」として現れますが、差分自体が「主キーなしで計算した」と明示するので、読み手が推測する必要はありません（#167、#370）。
- **パイプラインの実行を停止し、内容を元に戻せます。** 取得中・解釈中のリソースをダッシュボードから中断し、直前の版へ内容を戻せます。中途半端な状態で終わったリソースは、完了しているように見せるのではなく、その旨を表示します（#212、#213、#214）。
- **CSV の解釈が DuckDB 上で動くようになりました。** 列の型・プレビュー・列ごとの統計をファイル 1 回の走査からまとめて得るため、スキーマと Parquet プレビューが食い違うことがなくなり、先頭ゼロのコードや桁数の多い整数も桁を落としません。版のフォーマットは、引き継ぐのではなく、その版自身のバイト列から確定します（#241、#254）。

**新機能**

- **ファイルだけでなく URL からもデータセットを作成できます。** データセット新規作成画面が最初のリソースとして外部 URL を受け付けるため、外部でホストされたファイルを参照するカタログでも、いったんアップロードする必要がなくなりました（#351）。
- **ダッシュボードからデータセットを削除・復元できます。** 削除したデータセットは公開一覧から即座に消え、復元すれば戻ります（#341）。
- **ダッシュボードから公開ページへ移動できます。** 一覧と編集画面から、来訪者が見るページへのリンクを張りました（#340）。
- **行のクリックで編集画面が開きます。** データセット・リソース・組織・カテゴリー・お知らせ・ユーザーの各行をクリックすると、アクションメニューを経由せず編集画面が開きます（#156、#158）。
- **リソースが失敗した理由をダッシュボードが表示します。** パイプラインがエラーになったリソースについて、「失敗した」ことだけでなくその理由を、当該データセットを編集できるユーザーに表示します（#334）。
- **バージョン管理導入前のリソース向けに、一度きりの補完機能を追加しました。** サイト管理者のダッシュボードに案内が表示され、実行すると既存リソースの現在のファイルを v1 として記録し、表形式の版を行レベル差分に取り込みます。再取得・再インデックスは行わず、完了すると案内は表示されなくなります（#157）。

**バグ修正**

- **日本語のシングルバイト系エンコーディングを再判定します。** 検出器がシングルバイトのエンコーディングに落ち着いた場合、日本語のファイルが別の文字コードとして解釈されることがありました。日本語向けの検出器が最終判断を下すようにしました（#345）。
- **リソースのファイルを差し替えても編集画面が開いたままになります。** 従来は操作の途中で編集画面が閉じてしまっていました（#339）。
- **データセットのリソース一覧が、レンダーのたびではなく一度だけ確定します。** ダッシュボードで不要な再取得が発生していました（#348）。
- **復元したデータセットが検索インデックスに再構築され、**拒否されたリクエストは汎用エラーではなくそれ自身として報告されます（#342）。
- **リダイレクト先も最初のリクエストと同じ上限に従い、**リダイレクトが認証情報を持ち越したりスキームを降格したりしなくなりました（#314、#330）。
- **アップロードの昇格が書き込み先のキーに束縛され、**差し替えのメタデータは、まだ到着していない内容を説明してしまわないよう、バイト列が着地するまで保留されます（#185、#187）。
- **過去にクラッシュした実行が残したオブジェクトを回収します。** ストレージオブジェクトを書き込み前に台帳へ記録するようにし、台帳が無かった時代にリークしたものは突合処理が指名するので、片付けられるようになりました（#215、#328）。
- **ヘルスチェッカーがメタデータ列を間借りせず専用の列を持ち、**全体だけでなくホストごとの予算を持つようになりました（#359、#368）。

**パフォーマンス**

- **プレビュー Parquet を ZSTD で圧縮するようにしました。** 同一入力で Snappy の 8.40 MB に対し 3.25 MB という実測で、プレビュー 1 ページの取得バイト数がおよそ 1/3 になります。これ以前に書かれたファイルは Snappy のままで、引き続き読めます（#303）。
- **DuckDB-WASM のバイナリをビルド成果物として出力するようにし、**ビルド脇へ配置していたコピー手順を廃止しました（#301）。
- **リンク切れチェックで、ホスト名の解決を URL ごとではなくバッチごとに 1 回**にしました（#324）。
- **既に派生済みの内容から再度派生しません**（#343）。

**セキュリティ**

- **DNS 解決を c-ares 経由にし、SSRF のアドレス検査を復旧しました。** プラットフォームのリゾルバ経由では検査を迂回していました（#309）。
- **ブロック対象のホスト名を接続の時点で拒否し、**拒否された取得はその理由を返します（#357）。
- **SSRF ブロックリストを API と Worker で 1 つに統一しました。** 2 つに分かれていると内容が乖離しうるためです（#318）。

**保守**

- `openai` を 7 系、`jsdom` を 30 系、`js-yaml` を 5 系、`@testing-library/jest-dom` を 7 系へ更新し、残っていた依存関係の脆弱性勧告を解消しました（#211、#282、#283、#377、#380）。
- API・Worker・lake パッケージのテストを型検査の対象にしました（#217、#218、#347）。
- 統合テストをプールスロットごとに 1 データベースで並列実行し（#322）、CI が turbo と pnpm のキャッシュを実行間で持ち越すようにしました（#325、#326）。

**デプロイ**

- 本リリースはマイグレーション 0017〜0035 を追加し、バージョン・孤立オブジェクト・パイプライン claim のテーブルを新設して `resource` に列を追加します。Worker が起動時に適用するため、手動での実行は不要です。本リリース内で追加されたテーブルへの変更は自己完結しており、既存テーブルから列が失われることはありません。
- コンテナイメージが DuckDB 拡張（`httpfs` / `aws` / `postgres` / `ducklake`）を同梱するようになりました。ビルド時にインストールするため、閉域網デプロイでも `extensions.duckdb.org` への通信は不要です。その分イメージサイズは増加します。

## [0.11.6] - 2026-08-04

**Highlights**

- **The dashboard now shows only what you can actually act on, and says why when something is refused.** Organization and category management no longer offers edit and member buttons to users without the rights to use them, dataset management lists the datasets you can write in rather than every dataset you can see, and a rejected request now names the field that was wrong instead of failing with an unexplained error (#279).

**Bug Fixes**

- **Dropping a file on the new dataset page keeps what you already typed.** The drop created the draft through a separate path that ignored the form, so a title, description, or tags entered before the drop were discarded. The drop now submits the form itself and every field carries into the draft (#279).
- **Buttons and dialog close controls show the pointer cursor again.** Tailwind CSS v4's preflight leaves `<button>` at the browser default, so the shared button component and the dialog and sheet close controls set `cursor: pointer` explicitly (#279).
- **Organization and category management offers actions only where the viewer may use them.** Every signed-in user previously saw edit and member buttons for every organization and category, and the edit pages were reachable regardless of role, so the action failed only on save. Buttons now appear for administrators of that organization or category, and everyone else gets a read-only view of the same details (#279).
- **Dataset management is scoped to the organizations you can write in.** Datasets belonging to an organization where you are a plain member — visible to you, but not editable — appeared in the management list and could not be saved. The list, the organization filter, and the owner-organization selector on the dataset form now all use organizations where you are an editor or higher, and the selector is preselected when exactly one is available (#279).
- **Organization and category lists have a stable order.** The organization list had no `ORDER BY`, so rows could shift between requests and paginate inconsistently. Both lists now sort by name by default and accept `orderBy=name|datasetCount` (#279).
- **Search facets come back in descending count order.** The step that enriches facets with titles rebuilt the list from the database in its own order, discarding the ordering the search backend had computed, so organization and category facets appeared in an arbitrary order (#279).
- **Rejected requests and failed processing explain themselves.** Request validation answered with a Problem Details response that carried no `detail`, leaving the UI nothing to show but "the request failed" — an invalid resource URL, for example, gave no hint that the URL was the problem. Validation failures now name the field and the reason, and a resource's pipeline error is shown in full to users who may edit that dataset (#279).

**API Changes**

- `GET /api/v1/packages?my_org=true` and the resource count endpoint now mean "organizations where the caller is an editor or higher" rather than "any organization the caller belongs to". Callers relying on the previous behavior to list datasets they can only read should omit `my_org` and filter client-side (#279).

---

**ハイライト**

- **ダッシュボードが「操作できるものだけ」を表示し、拒否された理由を伝えるようになりました。** 組織・カテゴリー管理は権限のないユーザーに編集・メンバーボタンを出さなくなり、データセット管理は閲覧できる全件ではなく編集できるものを一覧し、リクエストが拒否された際は原因不明のエラーではなく問題のあったフィールドを示すようになりました（#279）。

**バグ修正**

- **データセット新規作成でファイルをドロップしても入力済みの内容が保持されます。** ドロップはフォームを参照しない別経路で下書きを作成していたため、ドロップ前に入力したタイトル・説明・タグが破棄されていました。ドロップがフォーム自身を送信するようになり、全フィールドが下書きに引き継がれます（#279）。
- **ボタンとダイアログの閉じるコントロールにポインターカーソルが戻りました。** Tailwind CSS v4 の preflight は `<button>` をブラウザ既定のカーソルのままにするため、共有ボタンコンポーネントとダイアログ・シートの閉じるコントロールで `cursor: pointer` を明示しました（#279）。
- **組織・カテゴリー管理は、その操作を行える相手にだけ操作を提示します。** 従来はログインした全ユーザーにすべての組織・カテゴリーの編集・メンバーボタンが表示され、編集画面もロールに関わらず開けたため、保存時に初めて失敗していました。ボタンは当該組織・カテゴリーの管理者にのみ表示し、それ以外のユーザーには同じ内容の読み取り専用ビューを表示します（#279）。
- **データセット管理を、編集権限のある組織に絞りました。** 閲覧はできるが編集はできない（メンバーとして所属する）組織のデータセットが管理一覧に現れ、保存できない状態でした。一覧・組織フィルター・データセットフォームの所属組織セレクトのいずれも editor 以上の組織を対象とし、候補が 1 件だけの場合は自動選択します（#279）。
- **組織・カテゴリー一覧の並び順が安定しました。** 組織一覧には `ORDER BY` が無く、リクエストごとに順序が変わってページングが崩れることがありました。どちらの一覧も既定で名前順に並び、`orderBy=name|datasetCount` を受け付けます（#279）。
- **検索ファセットが件数の降順で返るようになりました。** ファセットにタイトルを付与する処理が独自の順序でリストを再構築し、検索バックエンドが算出した順序を捨てていたため、組織・カテゴリーのファセットが不定の順序で表示されていました（#279）。
- **拒否されたリクエストと失敗した処理が理由を返します。** リクエストバリデーションの Problem Details に `detail` が無く、UI は「リクエストに失敗しました」としか表示できませんでした（例: 不正なリソース URL でも URL が原因だと分かりませんでした）。バリデーション失敗はフィールド名と理由を返し、リソースのパイプラインエラーは当該データセットを編集できるユーザーにはそのまま表示します（#279）。

**API 変更**

- `GET /api/v1/packages?my_org=true` とリソース件数エンドポイントの `my_org` は、「所属するすべての組織」ではなく「editor 以上のロールを持つ組織」を意味するようになりました。閲覧のみ可能なデータセットを一覧する用途で従来の挙動に依存していた場合は、`my_org` を外してクライアント側で絞り込んでください（#279）。

## [0.11.5] - 2026-07-21

**Security**

- **OpenSearch Docker base image pinned by digest.** The kuromoji-enabled OpenSearch image is now pinned to its manifest digest, completing digest pinning across every container image, and Dependabot watches the `docker/` directory to bump it as the tag moves (#148).

**Maintenance**

- **Updated the `upload-artifact` action** used by the Scorecard workflow to its latest major version (#150).

---

**セキュリティ**

- **OpenSearch の Docker ベースイメージを digest で固定。** kuromoji プラグイン入りの OpenSearch イメージをマニフェスト digest で固定し、全コンテナイメージの digest 固定が完了しました。Dependabot が `docker/` ディレクトリを監視して digest を追従更新します（#148）。

**保守**

- **Scorecard ワークフローが使う `upload-artifact` アクションを最新メジャーに更新しました**（#150）。

## [0.11.4] - 2026-07-21

**Security**

- **Docker base image pinned by digest.** The Node base image is now pinned to its manifest digest for a reproducible, tamper-evident build, and Dependabot bumps the digest as the upstream tag moves (#145).
- **OpenSSF Scorecard analysis and badge.** A scheduled OpenSSF Scorecard workflow publishes supply-chain security results and surfaces them as a README badge (#146).

---

**セキュリティ**

- **Docker ベースイメージを digest で固定。** Node ベースイメージをマニフェスト digest で固定し、再現性・改ざん検知性を確保しました。Dependabot が上流タグの移動に合わせて digest を追従更新します（#145）。
- **OpenSSF Scorecard 分析とバッジ。** OpenSSF Scorecard の定期ワークフローがサプライチェーンのセキュリティ結果を公開し、README バッジとして表示します（#146）。

## [0.11.3] - 2026-07-21

**Security**

- **All dependency vulnerabilities reported by `pnpm audit` are resolved.** 29 advisories (10 high / 14 moderate / 5 low) were cleared by updating direct dependencies (including Astro to 7.x) and adding scoped `pnpm.overrides` for transitive packages, with no breaking major bumps to runtime libraries (#125).
- **Supply-chain hardening for CI.** All GitHub Actions are now pinned to full commit SHAs, workflow token permissions are scoped to least privilege, and Dependabot plus CodeQL static analysis run continuously (#124).

**Bug Fixes**

- **Multi-site databases now get their PostgreSQL extensions.** A newly deployed site previously failed to start because its per-site database role lacks the privilege to `CREATE EXTENSION`, so the worker's startup migration errored and tripped the ECS circuit breaker. The site-database provisioner now creates `pg_trgm` and `vector` as the master user, so first deploys succeed (#142).

**Maintenance**

- **Removed a deprecated CDK pattern.** The per-site database construct now uses an explicit `logGroup` instead of the deprecated `logRetention`, which also drops the extra `Custom::LogRetention` helper resources from the synthesized template (#143).
- **Dependencies and pinned action versions updated**, including aws-cdk-lib, Next.js, better-auth, and the CodeQL / checkout / setup-node / upload-pages-artifact / create-github-app-token actions (#141, #131, #127, #129, #130, #128, #139, #135).

**Documentation**

- **Guidance on multi-environment AWS accounts.** The docs now recommend separate AWS accounts for dev and prd, and document the ECR asset-tag push conflict that can occur when the same commit is deployed to two environments in one account near-simultaneously, along with how to avoid it (#137).

---

**セキュリティ**

- **`pnpm audit` が検出した依存脆弱性をすべて解消しました。** 29 件（high 10 / moderate 14 / low 5）を、直接依存の更新（Astro の 7.x 化を含む）と推移的依存への範囲限定の `pnpm.overrides` で解消し、ランタイムライブラリのメジャー更新による破壊は避けました（#125）。
- **CI のサプライチェーン強化。** すべての GitHub Actions をコミット SHA に固定し、ワークフローのトークン権限を最小化、Dependabot と CodeQL 静的解析を常時実行するようにしました（#124）。

**バグ修正**

- **マルチサイトのデータベースに PostgreSQL 拡張が作成されるようになりました。** 従来、新規デプロイしたサイトは、サイト単位の DB ロールに `CREATE EXTENSION` 権限が無いため Worker 起動時のマイグレーションが失敗し、ECS circuit breaker が発動して起動できませんでした。サイト DB のプロビジョナーがマスターユーザーで `pg_trgm` / `vector` を作成するようにし、初回デプロイが成功します（#142）。

**保守**

- **非推奨の CDK パターンを解消しました。** サイト DB construct が非推奨の `logRetention` ではなく明示的な `logGroup` を使うようになり、合成テンプレートから余分な `Custom::LogRetention` ヘルパーリソースも削除されます（#143）。
- **依存とアクションの固定バージョンを更新しました**（aws-cdk-lib・Next.js・better-auth、CodeQL / checkout / setup-node / upload-pages-artifact / create-github-app-token アクション等。#141, #131, #127, #129, #130, #128, #139, #135）。

**ドキュメント**

- **マルチ環境の AWS アカウント運用に関する指針。** dev と prd で AWS アカウントを分けることを推奨し、同一アカウントで同一コミットをほぼ同時にデプロイした際に起こり得る ECR アセットタグの push 競合とその回避方法を明記しました（#137）。

## [0.11.2] - 2026-07-21

**Bug Fixes**

- **AWS deploys no longer need Docker to bundle the site-database Lambda.** The infrastructure package now declares `esbuild` directly, so the `NodejsFunction` bundling used by the multi-site database bootstrap always runs esbuild locally instead of falling back to a Docker build. This unblocks `cdk synth` / `cdk deploy` in environments without Docker (for example CodeBuild), which forks could previously hit because esbuild was only available at the workspace root (#122).

---

**バグ修正**

- **AWS デプロイでサイト DB 用 Lambda のバンドルに Docker が不要になりました。** infra パッケージが `esbuild` を直接依存するようになり、マルチサイトのデータベースブートストラップが使う `NodejsFunction` のバンドルが常にローカルの esbuild で実行されます（Docker バンドルへのフォールバックを回避）。従来は esbuild がワークスペースのルートにしか無く、フォークの `cdk synth` / `cdk deploy` が Docker の無い環境（例: CodeBuild）で失敗し得ましたが、これが解消されます（#122）。

## [0.11.1] - 2026-07-21

**Improvements**

- **A site's `brand` now treats `'default'` exactly like leaving it unset.** After the multi-brand refactor the default brand is a real brand named `default`, so writing `brand: 'default'` and omitting the field are now equivalent — both build the default web image with no `KUKAN_BRAND` build argument. Previously an explicit `'default'` passed an unnecessary build argument that produced a different image asset hash for the same image. The environment-config reference documents the field's default value accordingly (#120).

---

**改善**

- **サイトの `brand` で `'default'` を指定した場合と未指定を完全に同じ扱いにしました。** マルチブランド化でデフォルトブランドは `default` という名前の実在ブランドになったため、`brand: 'default'` と省略は等価になり、どちらも `KUKAN_BRAND` ビルド引数なしでデフォルトの web イメージをビルドします。従来は明示的な `'default'` が不要なビルド引数を渡し、同じイメージなのにアセットハッシュが変わっていました。環境設定リファレンスにも既定値を明記しています（#120）。

## [0.11.0] - 2026-07-20

**Breaking Changes**

- **The default brand moved from `apps/web/src/brand/` to `apps/web/brands/default/`.** Multi-brand support (ADR-042) consolidates every brand under `apps/web/brands/`, and the default brand now lives alongside the others. Forks that customized the brand must run `git mv apps/web/src/brand apps/web/brands/default` once when upgrading, and move any static assets from `apps/web/public/brand/` to `apps/web/brands/default/public/`. The `@/brand` imports and the runtime `/brand/...` URLs are unchanged, so no application code changes are needed. See the "Appearance Customization" guide for the full migration (#118).

**Highlights**

- **One fork can now ship multiple brands, one per site (ADR-042).** A `KUKAN_BRAND` build argument selects which brand under `apps/web/brands/` becomes the web image's look — its configuration, theme, messages, component overrides, static pages, and assets. Only the selected brand enters a build, so brands never mix in a bundle. In a multi-site deployment each site's `brand` in the environment definition drives a per-site image, so several municipalities can share one fork while each keeps its own identity. The default brand needs no configuration and builds exactly as before (#118).
- **Multi-site is now on equal footing with single-site and can be the default shape (ADR-041).** New deployments can start multi-site from day one, because the three rough edges are gone: the us-east-1 ACM certificate and WAF WebACL are auto-created for site domains in standalone mode (matching single-site), AWS Backup works for multi-site with the shared database backed up once and each site's bucket backed up per site, and a burstable shared OpenSearch is a synth warning rather than a hard error. The example configuration now presents the multi-site shape first, keeping the single-site layout as a backward-compatible option, and a new environment-config reference documents every field (#117).

**Features**

- feat(infra): give multi-site parity with single-site so it can be the default (ADR-041) (#117)
- feat(web)!: multi-brand build via KUKAN_BRAND (ADR-042) (#118)

---

**破壊的変更**

- **デフォルトブランドの置き場所が `apps/web/src/brand/` から `apps/web/brands/default/` へ移動しました。** マルチブランド対応（ADR-042）で全ブランドを `apps/web/brands/` 配下に統合し、デフォルトブランドも他のブランドと同じ場所に置くようにしたためです。ブランドをカスタマイズしていたフォークは、アップグレード時に一度だけ `git mv apps/web/src/brand apps/web/brands/default` を実行し、`apps/web/public/brand/` に置いていた静的アセットは `apps/web/brands/default/public/` へ移してください。`@/brand` のインポートと実行時の `/brand/...` URL は不変なので、アプリケーションコードの変更は不要です。詳しい移行手順は「外観カスタマイズ」ガイドを参照してください（#118）。

**ハイライト**

- **1 つのフォークでサイトごとに異なるブランドを配布できるようになりました（ADR-042）。** ビルド引数 `KUKAN_BRAND` で、`apps/web/brands/` 配下のどのブランド（設定・テーマ・文言・コンポーネント差し替え・静的ページ・アセット）を web イメージの見た目にするかを選択します。ビルドに入るのは選択した 1 ブランドのみで、ブランド同士がバンドルで混ざりません。マルチサイト構成では環境定義の各サイトの `brand` がサイトごとのイメージを決めるため、複数自治体が 1 つのフォークを共有しつつ、それぞれ独自の見た目を保てます。デフォルトブランドは設定不要で、従来どおりビルドされます（#118）。
- **マルチサイトがシングルサイトと同等になり、標準の構成として選べるようになりました（ADR-041）。** 3 つの引っかかりが解消され、新規構築は最初からマルチサイトで始められます。us-east-1 の ACM 証明書と WAF WebACL は standalone モードでサイトドメイン分が自動作成され（シングルサイトと同じ）、AWS Backup はマルチサイトでも利用可能になり（共有データベースは 1 回、各サイトのバケットはサイトごとにバックアップ）、burstable な共用 OpenSearch は synth 時のエラーではなく警告になりました。サンプル設定はマルチサイト形状を第一に提示してシングルサイト構成を後方互換の選択肢として残し、全フィールドを説明する環境設定リファレンスを新設しました（#117）。

**機能**

- feat(infra): マルチサイトをシングルサイトと同等にし標準構成として選べるように（ADR-041）（#117）
- feat(web)!: `KUKAN_BRAND` によるマルチブランドビルド（ADR-042）（#118）

## [0.10.0] - 2026-07-19

**Highlights**

- **Multi-site deployment: run multiple data catalog sites on one shared infrastructure (ADR-041).** One operator can now host several sites — for example, data catalogs for multiple municipalities — while sharing the hourly-billed backbone (database cluster, OpenSearch domain, VPC, ECS cluster) and keeping everything that holds data isolated per site: each site gets its own PostgreSQL database with a dedicated role that cannot reach other sites' data, plus its own search index, S3 bucket, SQS queue, web/worker services, and CloudFront distribution with its own domain. Multi-site is strictly opt-in via a `sites` list in the environment definition; environments without it keep today's single-stack layout unchanged (#106, #107, #108).
- **The multi-site configuration validates itself before anything reaches CloudFormation.** Site names, per-site certificate requirements, and the shared database's connection budget are checked at synth. The connection check uses the AWS-documented Aurora Serverless v2 limits (including the 2,000-connection cap that a 0/0.5 minimum ACU imposes and the 5,000 absolute ceiling), counts the extra connections of one site's rolling update, and its messages tell you which setting actually helps — including when none does and the sites should be split across clusters (#111, #113, #115).
- **On-premises multi-site with Docker Compose.** Opt-in templates under `docker/multi-site/` build the same shared-boxes/per-site model with Compose: one shared stack (PostgreSQL / MinIO / ElasticMQ / OpenSearch / Ollama / Caddy) plus one web/worker pair per site, with a runbook covering setup, adding and purging sites, capacity planning, and the security boundary of the shared services (#109).
- **A golden-set evaluation harness for AI metadata suggestions.** `pnpm eval:suggest` runs a golden dataset file against a live instance and reports per-field scores, latency, and hallucination canaries — built for comparing models, providers, and prompt changes side by side. The admin dashboard now also shows a quality caveat when suggestions run on a local model (#104, #105).

**Features**

- feat(api): add golden-set evaluation harness for AI metadata suggestions (#104)
- feat(web): show a quality caveat when AI suggestions run on a local model (#105)
- feat(search): wire OPENSEARCH_INDEX_PREFIX through to the OpenSearch adapter (ADR-041) (#107)
- feat(infra): add multi-site SharedStack/SiteStack deployment (ADR-041) (#108)
- feat(docker): add opt-in multi-site compose templates (ADR-041) (#109)
- feat(infra): validate the shared-database connection budget at synth (ADR-041) (#111)

**Bug Fixes**

- fix(infra): reject site-scoped fields on multi-site environment entries (ADR-041) (#113)

**Improvements**

- refactor(infra): add synth snapshot guard and extract stack composition (ADR-041) (#106)
- refactor: simplify the ADR-041 series and fix review findings (#115)

**Documentation**

- docs(adr): add ADR-041 multi-site deployment and ADR-042 multi-brand build (#61)
- docs: mark ADR-041 as accepted and add multi-site deployment guide (#110)
- docs(site): add multi-site operation guide (#112)
- docs(site): add multi-site deployment spotlight to the landing page (#114)

---

**ハイライト**

- **マルチサイトデプロイ: 1 つの共有インフラで複数のデータカタログサイトを運用できるようになりました(ADR-041)。** 複数自治体のデータカタログのように、1 つの運用主体が複数サイトをホストする際、時間課金される基盤(データベースクラスタ、OpenSearch ドメイン、VPC、ECS クラスタ)を共有しつつ、データを持つものはすべてサイト別に分離します — 各サイトは他サイトのデータへ到達できない専用ロール付きの PostgreSQL データベースを持ち、検索インデックス・S3 バケット・SQS キュー・web/worker サービス・独自ドメイン付き CloudFront もサイトごとに独立します。マルチサイトは環境定義の `sites` リストによる完全な opt-in で、`sites` の無い環境は従来の単一スタック構成がそのまま維持されます(#106, #107, #108)。
- **マルチサイト設定は CloudFormation に到達する前に自己検証されます。** サイト名、サイトごとの証明書要件、共有データベースの接続数バジェットを synth 時に検査します。接続数の検査は AWS 公式ドキュメントの Aurora Serverless v2 上限(最小 0/0.5 ACU 時の 2,000 接続キャップ、絶対上限 5,000 を含む)に基づき、ローリング更新中の 1 サイト分の追加接続も計上します。エラーメッセージは「どの設定を変えれば実際に解決するか」— どの設定でも解決せずクラスタ分割が必要な場合を含めて — を案内します(#111, #113, #115)。
- **Docker Compose によるオンプレミスのマルチサイト構成。** `docker/multi-site/` の opt-in テンプレートが同じ「箱共有・サイト別分離」モデルを Compose で構成します: 共有スタック(PostgreSQL / MinIO / ElasticMQ / OpenSearch / Ollama / Caddy)1 つ + サイトごとの web/worker ペア。セットアップ、サイトの追加・削除、キャパシティ計画、共有サービスのセキュリティ境界を手順書にまとめています(#109)。
- **AI メタデータ提案のゴールデンセット評価ハーネス。** `pnpm eval:suggest` がゴールデンデータセットを稼働中のインスタンスに対して実行し、フィールド別スコア・レイテンシ・ハルシネーション検出をレポートします — モデル・プロバイダー・プロンプト変更の比較用です。あわせて、ローカルモデルで提案が動作している場合に管理画面へ品質注記を表示するようになりました(#104, #105)。

**機能**

- feat(api): AI メタデータ提案のゴールデンセット評価ハーネスを追加（#104）
- feat(web): ローカルモデルで AI 提案が動作する場合に品質注記を表示（#105）
- feat(search): `OPENSEARCH_INDEX_PREFIX` を OpenSearch アダプターへ配線（ADR-041）（#107）
- feat(infra): マルチサイト SharedStack/SiteStack デプロイを追加（ADR-041）（#108）
- feat(docker): opt-in のマルチサイト compose テンプレートを追加（ADR-041）（#109）
- feat(infra): 共有データベースの接続数バジェットを synth 時に検証（ADR-041）（#111）

**バグ修正**

- fix(infra): マルチサイト環境の env エントリでサイトスコープのフィールドを拒否（ADR-041）（#113）

**改善**

- refactor(infra): synth スナップショットガードの追加とスタック合成の関数抽出（ADR-041）（#106）
- refactor: ADR-041 シリーズの簡素化とレビュー指摘の修正（#115）

**ドキュメント**

- docs(adr): ADR-041 マルチサイトデプロイ・ADR-042 マルチブランドビルドを追加（#61）
- docs: ADR-041 を承認済みへ変更しマルチサイトデプロイガイドを追加（#110）
- docs(site): マルチサイト運用ガイドを追加（#112）
- docs(site): LP にマルチサイトデプロイのスポットライトを追加（#114）

## [0.9.0] - 2026-07-18

**Highlights**

- **AI metadata suggestions are now generated per resource, in parallel.** Instead of one large LLM call that had to describe every file at once, each resource gets its own small completion and a final call integrates the results (ADR-040). This structurally removes the failure modes of small local models on large prompts, lets every file be judged with its full extracted material, raises the suggestion slots from 10 to 20 resources per dataset, and keeps the whole request inside a bounded time budget — a resource that fails or does not fit degrades to lightweight context instead of breaking the suggestion (#101).
- **Suggestions now cover categories and the URL identifier.** The integration step picks dataset categories from the site's existing groups only (the most-used 100 as candidates, with their descriptions; a dataset without a category gets a best-match pick), and proposes a URL slug for drafts, normalized and uniqueness-checked server-side. Tag and category suggestions are additions-only — adopting can never remove an existing value — and adopted dataset fields are saved immediately without a separate save step. The per-user limit was raised from 20 to 60 suggestions per hour to support regenerating a few times and picking the best result (#101).

**Features**

- feat(api): per-resource parallel metadata suggestions with category and URL slug (ADR-040) (#101)

**Improvements**

- chore(infra): enable CodePipeline V2 pipeline type via CDK feature flag (#102)

**Documentation**

- docs(adr): switch metadata suggestions to per-resource parallel generation (ADR-040 addendum) (#100)

---

**ハイライト**

- **AI メタデータ提案がリソース単位の並列生成になりました。** 全ファイルを 1 回の大きな LLM 呼び出しで記述する方式をやめ、リソースごとに小さな completion を並列実行し、最後に 1 回の統合呼び出しでデータセット全体をまとめます（ADR-040）。大きなプロンプトで起きていた小型ローカルモデルの破綻が構造的に解消され、各ファイルが自身の抽出素材をフルに使って記述されるようになり、提案対象は 1 データセットあたり 10 → 20 リソースに拡大しました。リクエスト全体は時間予算内に収まり、失敗・間に合わないリソースは提案を壊さず軽量コンテキストに降格します（#101）。
- **カテゴリーと URL 識別子も提案対象になりました。** 統合ステップがサイトの既存グループ（使用数上位 100 件を説明付き候補として提示、カテゴリー未設定のデータセットには最適 1 件を要求）からカテゴリーを選び、下書きには正規化・一意性確認済みの URL スラッグを提案します。タグ・カテゴリーの提案は追加専用で、採用によって既存の値が削除されることはありません。採用したデータセット側フィールドは保存ボタンなしでその場で保存されます。「何度か生成させて良いものを選ぶ」使い方に合わせ、ユーザーあたりの利用上限を 20 → 60 回/時に緩和しました（#101）。

**機能**

- feat(api): リソース単位の並列メタデータ提案とカテゴリー・URL スラッグ対応（ADR-040）（#101）

**改善**

- chore(infra): CDK フィーチャーフラグで CodePipeline V2 パイプラインタイプを有効化（#102）

**ドキュメント**

- docs(adr): メタデータ提案をリソース単位並列生成へ切り替え（ADR-040 追記）（#100）

## [0.8.6] - 2026-07-16

**Highlights**

- **AI metadata suggestions now wait until every resource finishes processing.** Previously the "Suggest metadata with AI" button and its nudge activated as soon as a single resource completed, so a suggestion could be generated while other resources were still uploading or being extracted — and silently leave them out. The button and nudge now activate only after all pipelines settle (including error endings). The gate closes before any request that starts a new pipeline is sent, and list-refresh and publish race conditions that could freeze the gate or roll statuses backwards were hardened away (#96).
- **Brand customization now has a token operation policy.** The appearance customization guide rates every CSS token — Recommended / Caution / Not recommended — together with its main usage locations and states (e.g. `--accent` drives button hover and dropdown selection), so deciding whether an override is safe no longer requires reading the source. Forks also get an official `--brand-*` namespace for designer-specified colors that fit no official token role, and component-scoped alias tokens can be added on demand to recolor a single upstream component without side effects (ADR-023) (#97).

**Features**

- feat(web): gate AI metadata suggestions until all resource processing settles (#96)

**Documentation**

- docs: define brand token operation policy and add override ratings (ADR-023) (#97)
- docs: note small local models are underpowered for AI metadata suggestion (#95)

**Improvements**

- ci: retry public mirror pushes on transient failures (#94)

---

**ハイライト**

- **AI メタデータ提案が、すべてのリソース処理の完了を待つようになりました。** 従来は 1 件のリソースが完了した時点で「AI にメタデータを提案させる」ボタンとナッジが活性化し、他のリソースがまだアップロード・抽出中でも提案が生成でき、それらが提案から漏れてしまうことがありました。すべてのパイプラインが終了（エラー終了を含む）してから活性化するようになり、パイプラインを起動する操作はリクエスト送信前からゲートを閉じ、リスト再取得や公開操作との競合でゲートが固まる・ステータスが巻き戻る問題も解消しています（#96）。
- **ブランドカスタマイズにトークン運用ポリシーが定義されました。** 外観カスタマイズガイドの CSS トークン表に上書き区分（推奨 / 注意 / 非推奨）と主な使用箇所・状態（例: `--accent` はボタンのホバーやドロップダウンの選択状態に波及）を明記し、上書き可否の判断にソースコードの調査が不要になりました。公式トークンの役割に当てはまらない独自色のためにフォーク専用の `--brand-*` 名前空間を新設し、本体画面の特定コンポーネントだけを安全に変えるためのエイリアストークンを需要ベースで追加する運用も定めています（ADR-023）（#97）。

**機能**

- feat(web): AI メタデータ提案の活性化をすべてのリソース処理の完了後に変更（#96）

**ドキュメント**

- docs: ブランドトークン運用ポリシーと上書き区分を定義（ADR-023）（#97）
- docs: 小型ローカルモデルは AI メタデータ提案には性能不足である旨を記載（#95）

**改善**

- ci: 公開ミラーへの push を一時的な障害発生時にリトライ（#94）

## [0.8.5] - 2026-07-15

**Highlights**

- **AI metadata suggestions now read PDF and Office documents and ZIP archives.** The pipeline persists the head of the text it already extracts from documents (PDF / DOCX / XLSX / PPTX / ODT / ODP / ODS / RTF) as a small storage artifact, and the suggestion API uses it — together with ZIP file listings — as generation material, with no extra download or parsing at suggestion time. This also works while a dataset is still a draft, where suggestions matter most: drafts now produce the artifact during editing, while their content continues to stay out of the search index until publish (ADR-040) (#89).
- **Suggestions describe each resource first, then summarize the dataset.** The model now writes each resource's name and description independently from that resource's own material, and only then writes the dataset title, description, and tags as an integration of those descriptions — so a single file no longer dominates a dataset that mixes resources of different natures. Guardrails for small local models were added as well: the opening lines of a document (usually its own title) outweigh recurring body themes, and proper nouns that appear nowhere in the material are not invented (#91).

**Features**

- feat: add PDF/Office/ZIP content materials to AI metadata suggestions (ADR-040) (#89)
- feat(api): generate resource suggestions before dataset metadata (ADR-040) (#91)

**Bug Fixes**

- fix(web): pipeline status badges no longer stick on "queued" / "processing" when bulk-uploaded resources finish processing between polls — the badge now trusts the fresher status delivered by the list refresh (#90)

**Documentation**

- docs(adr): promote PDF/Office/ZIP content materials to ADR-040 implementation (#88)
- docs: spotlight AI metadata suggestions on the landing page (#92)

---

**ハイライト**

- **AI メタデータ提案が PDF・Office 文書・ZIP アーカイブの内容を読めるようになりました。** パイプラインが文書（PDF / DOCX / XLSX / PPTX / ODT / ODP / ODS / RTF）から抽出済みのテキストの先頭を小さな成果物として Storage に保存し、提案 API はそれと ZIP のファイル一覧を生成素材として使います。提案時の追加ダウンロードやパースはありません。提案が最も活きる下書き編集中のデータセットでも成果物が生成されます（下書きの内容が公開まで検索に出ない挙動は従来どおりです）（ADR-040）（#89）。
- **提案は「各リソースを先に記述してからデータセットを統合する」順で生成されます。** 各リソースの名前・説明をそのリソース自身の素材から独立に記述した後で、データセットのタイトル・説明・タグをその統合として書くため、性質の異なるリソースが混在するデータセットで 1 つのファイルの内容が全体を支配しなくなりました。小型ローカルモデル向けのガードレールも追加しています: 文書の冒頭行（多くは文書自身のタイトル）を本文の頻出テーマより重視し、素材のどこにも現れない固有名詞を発明しません（#91）。

**機能**

- feat: AI メタデータ提案に PDF/Office/ZIP のコンテンツ素材を追加（ADR-040）（#89）
- feat(api): リソースの提案をデータセットのメタデータより先に生成（ADR-040）（#91）

**バグ修正**

- fix(web): 一括アップロード時にパイプラインステータスが「待機中」「処理中」のまま固まることがある問題を修正しました。ポーリングの合間に処理が完了した場合でも、リスト再取得が持つ新しいステータスが表示されます（#90）

**ドキュメント**

- docs(adr): PDF/Office/ZIP コンテンツ素材対応を ADR-040 の実装に格上げ（#88）
- docs: ランディングページで AI メタデータ提案を紹介（#92）

## [0.8.4] - 2026-07-15

**Highlights**

- **Create a dataset by just dropping files.** The new-dataset page now accepts drag & drop: dropping files immediately creates a draft and carries the files over to the edit page, where each one becomes a resource and uploads automatically — no form filling required before you have somewhere to put your data (ADR-039) (#78).
- **Add resources by dropping files on the dataset edit page.** Files dropped anywhere on the resource list become resources and upload in parallel, keeping their drop order as the resource order. Oversized files (over the 100 MB upload limit) are reported per file without interrupting the rest, and the format is auto-detected from the file name (#77).
- **An accessibility sweep across the web UI.** Error and success callouts are now announced to screen readers, form validation errors are read together with the field they belong to, and icon-only buttons have accessible names (#83, #84, #85).

**Features**

- feat(web): add drag-and-drop resource creation to dataset edit page (#77)
- feat(web): create dataset drafts by dropping files on the new-dataset page (#78)

**Accessibility**

- Error callouts across the app now use one alert component: errors and urgent warnings are announced assertively (`role="alert"`), success and completion notes politely (`role="status"`), following WAI-ARIA guidance (#83).
- Form validation messages are wired to their inputs with `aria-describedby`, so screen readers read the error together with the field — on sign-in, sign-up, dataset, organization, group, announcement, and admin user forms (#85).
- Icon-only buttons (language switcher, pipeline-status dialog) received accessible names, the pipeline-status dialog gained a description, and the resource preview's loading state is announced while it loads (#84).

**Improvements**

- Status colors (success, warning, search highlight) are now semantic theme tokens instead of hardcoded palette values, so brand forks can retheme them from the brand override layer. The appearance customization guide and the `brand/theme.css` template document the new tokens (`--success-tint-foreground`, `--warning-tint-foreground`, `--highlight`) (#86).

---

**ハイライト**

- **ファイルをドロップするだけでデータセットを作成できるようになりました。** データセット新規作成ページがドラッグ＆ドロップに対応し、ファイルを落とすと即座に下書きが作られ、そのまま編集ページに引き継がれて各ファイルがリソースとして自動アップロードされます。データの置き場所を作るためにフォーム入力を済ませる必要はもうありません（ADR-039）（#78）。
- **データセット編集ページへのファイルドロップでリソースを追加できます。** リソース一覧のどこにドロップしてもファイルがリソースになり、並行アップロードされ、ドロップした順番がそのままリソースの並び順になります。上限（100 MB）を超えるファイルはファイル単位でエラー表示され、他のファイルの処理は中断されません。フォーマットはファイル名から自動判定されます（#77）。
- **Web UI 全体のアクセシビリティ改善。** エラー・成功の通知がスクリーンリーダーに読み上げられ、フォームのバリデーションエラーは対象フィールドとともに読み上げられ、アイコンのみのボタンにアクセシブルな名前が付きました（#83、#84、#85）。

**機能**

- feat(web): データセット編集ページにドラッグ＆ドロップでのリソース作成を追加（#77）
- feat(web): 新規作成ページへのファイルドロップでデータセット下書きを作成（#78）

**アクセシビリティ**

- アプリ全体のエラー表示を1つのアラートコンポーネントに統一しました。エラーや即時性のある警告は assertive（`role="alert"`）、成功・完了の通知は polite（`role="status"`）に読み上げられます（WAI-ARIA 準拠）（#83）。
- フォームのバリデーションメッセージを `aria-describedby` で入力欄に紐付け、スクリーンリーダーがエラーをフィールドとともに読み上げるようにしました — サインイン・サインアップ・データセット・組織・カテゴリ・お知らせ・管理者ユーザーの各フォームが対象です（#85）。
- アイコンのみのボタン（言語切替、パイプライン状態ダイアログ）にアクセシブルな名前を付け、パイプライン状態ダイアログに説明文を追加し、リソースプレビューの読み込み中状態が読み上げられるようにしました（#84）。

**改善**

- 状態色（成功・警告・検索ハイライト）をハードコードされたパレット値からセマンティックなテーマトークンに置き換え、ブランドフォークがブランドオーバーライドレイヤーから配色を変更できるようにしました。外観カスタマイズガイドと `brand/theme.css` テンプレートに新トークン（`--success-tint-foreground`・`--warning-tint-foreground`・`--highlight`）を記載しています（#86）。

## [0.8.3] - 2026-07-14

**Breaking Changes**

- The `BEDROCK_COMPLETION_MODELS` environment variable has been renamed to `AI_COMPLETION_MODELS`. AWS deployments pick this up automatically on redeploy (CDK injects the variable together with the matching IAM grants); only deployments that set the variable by hand need to rename it (#75).
- The admin model picker for Ollama and OpenAI-compatible providers no longer enumerates the models available on the server. The options now come from the `AI_COMPLETION_MODELS` allow-list (comma-separated; the first entry is the provider default). If you previously switched between several pulled models, list them in `AI_COMPLETION_MODELS`; when unset, only the built-in default is offered (Ollama: gemma4:e4b / OpenAI-compatible: gpt-4o-mini) (#75).

**Highlights**

- **One allow-list now drives the completion-model choices on every provider.** `AI_COMPLETION_MODELS` is the list of models the deployment has approved for use: it becomes the admin picker options as-is, with the first entry as the default. Models merely available on the server are not offered — being pulled is not the same as being approved. On Bedrock the task role is granted `bedrock:InvokeModel` on exactly this list, and with Docker Compose `ollama-init` pulls every listed model at startup, so every picker option is actually runnable (#75).
- **The default Bedrock generation model is now Amazon Nova Lite** (`jp.amazon.nova-2-lite-v1:0`), applying ADR-040's rule of adopting the cheapest model that meets the quality bar. Claude models remain available by listing them in the deployment config, and the `jp.` inference profile keeps inference within Japan (#75).

**Improvements**

- A saved generation model that has been dropped from the allow-list now falls back to the provider default on every provider, not just Bedrock (#75).
- `cdk synth` now works from a clean checkout: the CDK app builds the shared workspace package it depends on before synthesizing (#75).
- Empty values injected by Docker Compose for optional AI variables (`${VAR:-}`) are treated as unset instead of empty model names (#75).

---

**破壊的変更**

- 環境変数 `BEDROCK_COMPLETION_MODELS` を `AI_COMPLETION_MODELS` に改名しました。AWS デプロイは再デプロイで自動的に追従します（CDK が IAM 付与とあわせてこの変数を注入します）。手動でこの変数を設定しているデプロイのみ改名が必要です（#75）。
- Ollama / OpenAI 互換プロバイダの管理画面モデルピッカーが、サーバー上の利用可能モデルを列挙しなくなりました。選択肢は `AI_COMPLETION_MODELS` の許可リスト（カンマ区切り・先頭が既定）から決まります。複数の pull 済みモデルを切り替えて使っていた場合は `AI_COMPLETION_MODELS` に列挙してください。未設定時は組み込み既定（Ollama: gemma4:e4b / OpenAI 互換: gpt-4o-mini）のみが候補になります（#75）。

**ハイライト**

- **1つの許可リストが全プロバイダの生成モデル選択を決めるようになりました。** `AI_COMPLETION_MODELS` は「このデプロイで利用を承認したモデルのリスト」で、そのまま管理画面ピッカーの選択肢になり、先頭エントリが既定です。サーバー上で利用可能なだけのモデルは候補に出ません — pull されていることと利用が承認されていることは別だからです。Bedrock ではタスクロールにこのリストちょうどの `bedrock:InvokeModel` が付与され、Docker Compose では `ollama-init` が列挙された全モデルを起動時に pull するため、ピッカーのどの選択肢も必ず実行できます（#75）。
- **Bedrock の既定生成モデルが Amazon Nova Lite**（`jp.amazon.nova-2-lite-v1:0`）になりました。ADR-040 の「品質基準を満たすモデルのうち最も低コストのものを採用する」ルールの適用です。Claude 系はデプロイ設定に列挙すれば引き続き利用でき、`jp.` 推論プロファイルにより推論は国内に留まります（#75）。

**改善**

- 許可リストから外れた保存済みの生成モデルが、Bedrock だけでなく全プロバイダでプロバイダ既定にフォールバックするようになりました（#75）。
- クリーンな checkout から `cdk synth` が動くようになりました。CDK アプリが依存する共有ワークスペースパッケージを synth 前に自動ビルドします（#75）。
- Docker Compose が optional な AI 変数に注入する空値（`${VAR:-}`）を、空のモデル名ではなく未設定として扱うようになりました（#75）。

## [0.8.2] - 2026-07-14

**Documentation**

- Updated the Bedrock model subscription guidance to match AWS's retired "Model access" console page. Serverless foundation models (Amazon Titan / Nova) now enable automatically on first invocation, and Marketplace-served models (such as Cohere Embed v4) are enabled account-wide when a user with AWS Marketplace permissions invokes them once. The system administrator guide's Bedrock troubleshooting table now points to a new step-by-step walkthrough for that one-time subscription — via the Bedrock model catalog playground or a single CLI `invoke-model` call — and the in-app connection-test hints were reworded to match (#73).

---

**ドキュメント**

- AWS で「Model access（モデルアクセス）」コンソールページが廃止されたことに合わせ、Bedrock のモデルサブスクライブ手順を更新しました。サーバーレス基盤モデル（Amazon Titan / Nova）は初回呼び出しで自動的に有効化され、Marketplace 提供モデル（Cohere Embed v4 など）は AWS Marketplace 権限を持つユーザーが一度呼び出すとアカウント全体で有効化されます。システム管理者ガイドの Bedrock トラブルシュート表から、この初回サブスクライブの手順（Bedrock モデルカタログの Playground、または CLI の `invoke-model` 1 コマンド）への段階的な案内を新設し、アプリ内の接続テストのヒント文言もこれに合わせて更新しました（#73）。

## [0.8.1] - 2026-07-13

**Highlights**

- **AI metadata suggestions are ready to run on AWS Bedrock.** The web service's task role is now granted `bedrock:InvokeModel` on exactly the completion models you list in your deployment config, and that same list becomes the model choices in the admin dashboard — so every option in the picker is guaranteed to be invokable. Cross-region inference profiles (`jp.`, `us.`, `eu.`, `apac.`, `global.`, and more) are handled automatically, and the `jp.` profiles keep inference inside Japan.
- **When the connection test fails, the admin dashboard now tells you what to fix** — a missing IAM grant, an unsubmitted Bedrock use-case form, or a missing AWS Marketplace subscription — instead of showing only a raw provider error. The system administrator guide gains a matching Bedrock troubleshooting table.

**Improvements**

- The admin AI settings are reorganized under a "Generative AI models" card, with metadata suggestions as one labeled section, so future AI uses of a completion model can pick their own model alongside it. The provider is shown once for the whole card (#71).
- The AI suggestion dialog no longer closes when you click outside it, and no longer reopens after you publish a draft, so an in-progress review is not lost by accident (Esc, the close button, and Cancel still work). The model selector was widened so long inference-profile IDs no longer wrap (#70).
- The generation model is chosen from your deployment's model list, with the first entry acting as the default; a saved model that is later removed from the list falls back to the default instead of failing at invocation (#70).

**Notes**

- No database migration. To roll this out on AWS, redeploy so the task role picks up the new IAM grant; the dashboard connection test then passes and the model dropdown is populated (ADR-040) (#70).

---

**ハイライト**

- **AI メタデータ提案が AWS Bedrock で動かせるようになりました。** web サービスのタスクロールに、デプロイ設定で列挙した生成モデルちょうどに対する `bedrock:InvokeModel` が付与され、その同じリストが管理画面のモデル選択肢になります。したがってドロップダウンのどの選択肢も必ず呼び出せます。クロスリージョン推論プロファイル（`jp.`・`us.`・`eu.`・`apac.`・`global.` ほか）は自動的に扱われ、`jp.` プロファイルは推論を国内に留めます。
- **接続テストが失敗したとき、管理画面が対処すべき内容を提示するようになりました** — IAM 未付与・Bedrock 利用ユースケースフォーム未提出・AWS Marketplace 未サブスクを、生のプロバイダエラーだけでなく判別して表示します。システム管理者ガイドにも Bedrock のトラブルシュート表を追加しました。

**改善**

- 管理画面の AI 設定を「生成AI利用モデル」カードに再構成し、メタデータ提案を見出し付きの1セクションにまとめました。今後、生成モデルを使う別の用途を並べて（用途ごとにモデルを選んで）追加できます。プロバイダはカードで一度だけ表示します（#71）。
- AI 提案ダイアログが枠外クリックで閉じなくなり、下書きの公開後に再度開くこともなくなりました。作業中のレビューを誤操作で失いません（Esc・閉じるボタン・キャンセルは従来どおり）。長い推論プロファイル ID が折り返さないようモデルセレクタの幅を広げました（#70）。
- 生成モデルはデプロイのモデルリストから選び、先頭の要素が既定として使われます。後からリストで外したモデルが保存されていても、呼び出し時に失敗せず既定へフォールバックします（#70）。

**メモ**

- データベースマイグレーションはありません。AWS へ反映するには、タスクロールが新しい IAM 付与を取り込むよう再デプロイしてください。その後、管理画面の接続テストが通り、モデルドロップダウンに候補が表示されます（ADR-040）（#70）。

## [0.8.0] - 2026-07-13

**Highlights**

- **AI metadata suggestions.** From the dataset edit page you can now ask an AI to draft a title, notes, tags, and a name and description for each resource, then adopt any field individually — every toggle is opt-in and each proposal can be edited inline before you apply it. Suggestions use the actual file contents for CSV/TSV and the filename for other formats, run on Bedrock, Ollama, or any OpenAI-compatible endpoint, and the generation model is switchable at runtime from the admin dashboard.
- **File-first draft datasets.** Datasets are now created as drafts: create the draft, upload and process resources, review previews, then publish. Drafts stay in your dashboard and never appear in search results or public listings until you publish them.

**Features**

- feat: AI metadata suggestions — on the edit page, generate a title, notes, tags, and per-resource name/description in one call, adopt them per field (all opt-in) with inline editing, and never persist a suggestion until it is adopted. Backed by a new `AIAdapter.complete()` across Bedrock / Ollama / OpenAI-compatible providers, with a per-user rate limit, an admin on/off kill switch, a connection test, and a runtime-switchable model chosen from a dropdown of the provider's available models (ADR-040) (#60, #62, #64, #65, #67).
- feat: file-first draft dataset creation — create a dataset as a draft, add and process resources with previews, then publish; drafts are dashboard-only and excluded from search and listings until published (ADR-039) (#58).

**Bug Fixes**

- fix: tags saved on a private draft no longer leak to the public tag list, the CKAN `tag_list` API, or the AI suggestion candidates — tags are counted over published datasets only, while controlled-vocabulary tags remain listed regardless of use. Adopting an AI resource suggestion now surfaces update failures instead of silently closing as if it succeeded, and the AI connection test verifies the model actually returns valid JSON rather than passing on any response (#68).

---

**ハイライト**

- **AI メタデータ提案。** データセットの編集画面から、タイトル・説明・タグ、および各リソースの名前・説明を AI に下書きさせ、フィールド単位で採用できるようになりました。採用トグルはすべてオプトインで、各提案は適用前にその場で編集できます。提案は CSV/TSV では実際のファイル内容を、その他の形式ではファイル名を材料にし、Bedrock・Ollama・OpenAI 互換エンドポイントで動作します。生成モデルは管理画面から再デプロイなしで切り替えられます。
- **ファイルファーストの下書きデータセット。** データセットは下書きとして作成するようになりました。下書きを作成 → リソースをアップロード・処理 → プレビュー確認 → 公開、という流れです。下書きは公開するまでダッシュボードにのみ表示され、検索結果や公開一覧には一切現れません。

**機能**

- feat: AI メタデータ提案 — 編集画面でタイトル・説明・タグ・各リソースの名前/説明を 1 回の呼び出しで生成し、フィールド単位（すべてオプトイン）でインライン編集しながら採用。提案は採用するまで永続化しません。Bedrock / Ollama / OpenAI 互換に対応する新しい `AIAdapter.complete()` を基盤に、ユーザー単位のレート制限・管理者のキルスイッチ・接続テスト・プロバイダの利用可能モデルから選ぶランタイム切替を備えます（ADR-040）（#60, #62, #64, #65, #67）。
- feat: ファイルファーストの下書き作成 — データセットを下書きとして作成し、プレビュー付きでリソースを追加・処理してから公開します。下書きは公開するまでダッシュボード限定で、検索・一覧から除外されます（ADR-039）（#58）。

**バグ修正**

- fix: 非公開の下書きに付けたタグが公開タグ一覧・CKAN `tag_list` API・AI 提案候補に漏洩する問題を修正しました。タグは公開済みデータセットのみで集計されるようになり、統制語彙タグは利用有無にかかわらず一覧に残ります。AI のリソース提案の採用は、失敗を隠して成功したかのように閉じるのではなくエラーを表示するようになり、AI 接続テストはどんな応答でも成功とせず、モデルが実際に有効な JSON を返すことを検証するようになりました（#68）。

## [0.7.6] - 2026-07-11

**Bug Fixes**

- Tags no longer linger after they are removed. Free tags are created on demand when added to a dataset, but the tag itself was never cleaned up once the last dataset stopped using it, so it stayed in the search filters forever as an unselectable zero-count entry. Unreferenced free tags are now deleted in the same transaction whenever tag links are removed — on dataset update, dataset purge, and organization purge. Controlled-vocabulary tags are not affected (#54).

---

**バグ修正**

- 外したタグが残り続ける問題を修正しました。自由タグはデータセットに付けたときに自動作成されますが、最後のデータセットから外されてもタグ自体は削除されず、検索フィルターに選択不能な「0件」表示のまま永久に残っていました。タグの紐付けが減る操作（データセット更新・データセット完全削除・組織完全削除）と同一トランザクション内で、どこからも参照されなくなった自由タグを削除するようになりました。統制語彙タグは対象外です（#54）。

## [0.7.5] - 2026-07-10

**Breaking Changes**

- The `REGISTRATION_ENABLED` environment variable has been removed. Self-registration is now a runtime setting managed from the admin dashboard (Site Management → User Self-Registration) and defaults to **disabled**. Deployments that ran with `REGISTRATION_ENABLED=true` must re-enable self-registration once from the admin dashboard after upgrading; no redeploy is needed for future changes (#51).

**Highlights**

- Setting up a fresh KUKAN no longer requires CLI or database access. While no users exist, self-registration is open and **the first registered user automatically becomes a system administrator** — deploy, open the sign-up page, and you are done. On internet-facing deployments, register the first user promptly after deploying; `pnpm db:create-user` remains available for headless setup and lockout recovery (#51).
- Self-registration can now be toggled at runtime from the admin dashboard, taking effect within about a minute — no redeploy, useful for opening registration temporarily or closing it immediately when needed (#51).

**Features**

- The first-user promotion is safe under concurrency and mid-setup crashes: it is decided by a one-shot claim backed by a database unique constraint, so exactly one sysadmin is created no matter how many sign-ups race for it. A first attempt that dies mid-creation self-heals after 60 seconds, and sign-ups arriving while a claim is in flight receive a retryable 409. The promotion is recorded in the audit log (#51).
- Creating a user from the admin dashboard now accepts a display name, matching the edit dialog — no more create-then-edit round trip (#51).

**Improvements**

- The admin site-management cards now behave consistently: every card's save button stays disabled until there is an actual change (#51).

---

**破壊的変更**

- 環境変数 `REGISTRATION_ENABLED` を廃止しました。自己登録の可否は管理画面（サイト管理 → ユーザー自己登録）のランタイム設定になり、既定は**無効**です。`REGISTRATION_ENABLED=true` で運用していた環境は、アップグレード後に管理画面で一度自己登録を有効化し直してください。以後の切り替えに再デプロイは不要です（#51）。

**ハイライト**

- 新規インストールのセットアップに CLI や DB アクセスが不要になりました。ユーザーが1人も存在しない間は自己登録が開放され、**最初に登録したユーザーが自動的にシステム管理者になります** — デプロイしてサインアップページを開くだけで初期設定が完了します。インターネット公開デプロイではデプロイ後すみやかに初回ユーザーを登録してください。`pnpm db:create-user` はヘッドレス初期化・ロックアウト回復用として引き続き利用できます（#51）。
- 自己登録の可否を管理画面からランタイムで切り替えられるようになりました（反映は約1分以内）。再デプロイ不要のため、期間限定の登録開放や問題発生時の即時クローズが容易になります（#51）。

**機能**

- 初回ユーザーの sysadmin 昇格は、同時アクセスやセットアップ途中のクラッシュに対して安全です。昇格はデータベースの一意制約に基づく one-shot claim で決定されるため、何件のサインアップが競合しても sysadmin はちょうど1人だけ作成されます。初回登録が途中で失敗した場合は60秒後に自動回復し、claim 進行中のサインアップにはリトライ可能な 409 を返します。昇格は監査ログに記録されます（#51）。
- 管理画面のユーザー作成ダイアログで表示名を入力できるようになりました。編集ダイアログと同等になり、「作成してから編集で表示名を付ける」手間がなくなります（#51）。

**改善**

- 管理画面のサイト管理カードの挙動を統一し、すべてのカードで変更がない間は保存ボタンが非アクティブになるようにしました（#51）。

## [0.7.4] - 2026-07-10

**Upgrade Notes**

- Existing AWS deployments: the next `cdk deploy` applies the new backup defaults for your `scale`. `medium` turns on S3 versioning and extends the database backup window to 14 days; `large` additionally creates an AWS Backup vault with daily and monthly snapshots. Both add storage/backup cost. To keep the previous behavior, pin the values via `overrides.backup` (e.g. `{ s3Versioning: false, dbBackupRetentionDays: 1, awsBackup: false }`). `small` deployments only see the database backup window grow from the CDK default of 1 day to 7 days.
- Forks that edited upstream test files to work around brand-related test failures will hit merge conflicts in those files when pulling this release. Resolve them by taking the upstream version as-is — upstream tests are now pinned to the KUKAN default brand and pass regardless of your customizations. Move any fork-specific assertions to `apps/web/src/brand/__tests__/` instead (see the new Testing section of the brand customization guide).

**Highlights**

- AWS deployments now get a scale-driven backup strategy out of the box (ADR-037). Database point-in-time recovery windows, S3 object versioning, and — on `large` — an isolated AWS Backup vault with daily and monthly snapshots are all derived from the existing `scale` setting, with per-value fine-tuning available through `overrides.backup` (#48).
- Friendlier fork operations: upstream unit tests are now pinned to the KUKAN default brand, so customizing `src/brand/` no longer breaks upstream CI in forks (#49).

**Features**

- Scale presets now include backup defaults: `small` keeps 7 days of database point-in-time recovery; `medium` adds S3 versioning (delete/overwrite protection) and a 14-day database window; `large` extends the window to 35 days and adds an AWS Backup plan — daily snapshots kept 35 days and monthly snapshots kept 12 months — in an isolated vault (#48).
- Noncurrent S3 object versions expire after 30 days by default, bounding the storage cost of versioning. Invalid combinations are rejected at synth time, such as enabling AWS Backup without S3 versioning or a database retention outside the 1–35 day RDS/Aurora limit (#48).

**Improvements**

- Upstream unit tests mock the brand layer to the KUKAN defaults, and a new slot test verifies that `Header` / `Footer` / `TopPage` overrides take precedence over the default components. Forks place tests for their custom components in `apps/web/src/brand/__tests__/` (discovered automatically); the testing strategy is documented in ADR-023 and the brand customization guide (#49).

---

**アップグレード時の注意**

- 既存の AWS デプロイでは、次回の `cdk deploy` で `scale` に応じた新しいバックアップデフォルトが適用されます。`medium` は S3 バージョニングが有効になり DB バックアップ保持が 14 日に、`large` はさらに日次・月次スナップショットを保存する AWS Backup ボールトが作成されます。いずれもストレージ・バックアップ費用が増加します。従来の挙動を維持したい場合は `overrides.backup` で明示的に固定してください（例: `{ s3Versioning: false, dbBackupRetentionDays: 1, awsBackup: false }`）。`small` は DB バックアップ保持が CDK デフォルトの 1 日から 7 日に延びるのみです。
- ブランド起因のテスト失敗を回避するために本体のテストファイルを書き換えていたフォークでは、本リリースの取り込み時に該当ファイルがコンフリクトします。本体側の内容をそのまま採用して解決してください — 本体テストは KUKAN デフォルトブランドに固定されたため、カスタマイズ内容に関係なくパスするようになります。フォーク独自のアサーションは `apps/web/src/brand/__tests__/` に移してください（ブランドカスタマイズガイドに新設した「テスト」節を参照）。

**ハイライト**

- AWS デプロイに、スケール連動のバックアップ戦略が標準搭載されました（ADR-037）。データベースのポイントインタイムリカバリ期間、S3 オブジェクトバージョニング、`large` では隔離ボールトへの日次・月次スナップショット（AWS Backup）が、既存の `scale` 設定から自動的に導出されます。各値は `overrides.backup` で個別調整できます（#48）。
- フォーク運用がより安全に: 本体のユニットテストが KUKAN デフォルトブランドに固定されるようになり、`src/brand/` をカスタマイズしてもフォークの CI で本体テストが壊れなくなりました（#49）。

**機能**

- スケールプリセットにバックアップデフォルトを追加: `small` は DB のポイントインタイムリカバリ 7 日、`medium` は S3 バージョニング（削除・上書き保護）+ DB 14 日、`large` は DB 35 日 + AWS Backup プラン（日次スナップショット 35 日保持・月次 12 ヶ月保持）を隔離ボールトに保存（#48）。
- S3 の非カレントバージョンはデフォルト 30 日で失効し、バージョニングのストレージコストを抑制。S3 バージョニングなしでの AWS Backup 有効化や、RDS/Aurora の上限（1〜35 日）を外れた DB 保持日数などの不正な組み合わせは synth 時にエラーになります（#48）。

**改善**

- 本体のユニットテストがブランドレイヤーを KUKAN デフォルトにモックするようになり、`Header` / `Footer` / `TopPage` のオーバーライドがデフォルトより優先されることを検証するスロットテストを追加。フォーク独自コンポーネントのテストは `apps/web/src/brand/__tests__/` に置けば自動検出されます。テスト戦略は ADR-023 とブランドカスタマイズガイドに記載（#49）。

## [0.7.3] - 2026-07-08

Documentation-only patch release. No code changes.

**Documentation**

- The `environments.ts` sample in the system administrator guide (English / Japanese) now uses a consistent multi-line format for every environment entry — the `prd` entry was previously collapsed onto a single line (#46).

---

**ドキュメント**

- システム管理者ガイド（日英）の `environments.ts` サンプルで、1行に潰れていた `prd` エントリを他のエントリと同じ複数行フォーマットに統一（#46）。

## [0.7.2] - 2026-07-08

**Breaking Changes**

- **`brandConfig.searchExampleQueries` was removed** (#44). The example-query chips under the search box are now managed at runtime from the admin UI instead of the fork-side brand config. When upgrading a fork that sets this field: delete the `searchExampleQueries` line from `apps/web/src/brand/brand-config.ts` (the build fails until it is removed), then re-enter the queries in **Dashboard → Site Management → Example Search Queries**. Values are not migrated automatically.

**Upgrade Notes**

- Run database migrations after upgrading — this release adds a `system_setting` table (additive only; no changes to existing tables).
- `docker compose up` now starts the Ollama container as part of the default stack (it previously required `--profile ai`). With `AI_TYPE=ollama`, a one-shot `ollama-init` container downloads the embedding model (~1.2 GB) automatically on first start; it skips the registry entirely when the model volume is pre-distributed (closed networks). With other `AI_TYPE` values it exits immediately without downloading anything.

**Highlights**

- Sysadmins can now tune search behavior from the admin UI without a redeploy. A new **Site Management** page section controls three runtime settings: a semantic-search on/off switch, a similarity-threshold adjustment, and the example-query chips. Changes propagate to all instances within 30 seconds and every change is recorded in the audit log (#44).

**Features**

- DB-backed runtime settings foundation: a registry of settings (key + validation schema + default) backed by a `system_setting` table, exposed through a generic sysadmin API (`GET /api/v1/admin/settings`, `PUT /api/v1/admin/settings/:key`). Adding a future setting requires no new endpoint (#44).
- Semantic search kill switch: turning it off degrades all searches to keyword-only, skips query embedding entirely (no provider cost), and hides the semantic affordances in the search UI — the "include related results" toggle and the natural-language search placeholder. The same UI adjustments apply automatically on deployments without an embedding provider (`AI_TYPE=none`) (#44).
- Similarity-threshold adjustment: the vector-search similarity floor can be shifted ±4 notches of 0.025 around the model's measured baseline. The offset is stored relative to the baseline, so it remains meaningful when the embedding model changes; a golden-set sweep on bge-m3 measured overall nDCG@10 improving from 82% to 85% at −2 notches (#44).
- Example-query chips are now editable from the admin UI, so operators can keep them aligned with the catalog's actual content (#44).

---

**破壊的変更**

- **`brandConfig.searchExampleQueries` を削除**（#44）。検索ボックス下のクエリ例チップは、フォーク側ブランド設定ではなく管理画面からランタイムに管理する方式に変更。このフィールドを設定しているフォークをアップグレードする場合: `apps/web/src/brand/brand-config.ts` から `searchExampleQueries` 行を削除し（削除するまでビルドが失敗します）、**ダッシュボード → サイト管理 → 検索例クエリ** に値を入れ直してください。値の自動移行は行われません。

**アップグレード時の注意**

- アップグレード後にデータベースマイグレーションを実行してください — 本リリースで `system_setting` テーブルが追加されます（追加のみ。既存テーブルへの変更はありません）。
- `docker compose up` がデフォルトスタックの一部として Ollama コンテナを起動するようになりました（従来は `--profile ai` が必要）。`AI_TYPE=ollama` の場合、ワンショットの `ollama-init` コンテナが初回起動時に埋め込みモデル（約1.2GB）を自動ダウンロードします。モデルボリュームを事前配布している閉域網ではレジストリに接続せずスキップします。その他の `AI_TYPE` では何もダウンロードせず即終了します。

**ハイライト**

- 再デプロイなしで検索の挙動を管理画面から調整できるようになりました。**サイト管理**ページに、意味検索のオン/オフ・類似度しきい値の調整・検索例クエリの3つのランタイム設定が追加されています。変更は30秒以内に全インスタンスへ伝播し、すべての変更が監査ログに記録されます（#44）。

**機能**

- DB バックエンドのランタイム設定基盤: 設定のレジストリ（キー + 検証スキーマ + 既定値）を `system_setting` テーブルで永続化し、汎用の sysadmin API（`GET /api/v1/admin/settings`、`PUT /api/v1/admin/settings/:key`）で公開。今後の設定追加にエンドポイントの追加は不要です（#44）。
- 意味検索のキルスイッチ: オフにするとすべての検索がキーワード検索のみに退避し、クエリ埋め込み自体をスキップ（プロバイダ課金なし）。検索 UI の「意味の近い結果を含める」トグルと自然文プレースホルダーも非表示になります。埋め込みプロバイダのないデプロイ（`AI_TYPE=none`）でも同じ UI 調整が自動で適用されます（#44）。
- 類似度しきい値の調整: ベクトル検索の類似度下限を、モデル実測の基準値から ±4目盛り（1目盛り 0.025）で調整可能。オフセットとして保存されるためモデル変更後も意味が保たれます。bge-m3 のゴールデンセット評価では −2目盛りで overall nDCG@10 が 82% → 85% に改善（#44）。
- 検索例クエリを管理画面から編集可能に。カタログの実データに合わせて運用中に育てられます（#44）。

## [0.7.1] - 2026-07-07

Documentation-only patch release. No code changes.

**Documentation**

- The `.env` examples no longer suggest an OpenSearch heap below the compose default of 2g — copying the old values could reintroduce the circuit-breaker failures fixed in 0.7.0 (#41).
- Release notes in CHANGELOG.md are no longer hard-wrapped, fixing forced mid-sentence line breaks in GitHub Releases (#40).
- The landing page feature cards now describe the implemented semantic search and MCP SQL queries, with all cards aligned to a uniform length (#42).

---

**ドキュメント**

- `.env` の example が compose デフォルト（2g）を下回る OpenSearch ヒープ値を提案しないように修正。旧値をコピーすると 0.7.0 で修正したサーキットブレーカー問題が再発するため（#41）。
- CHANGELOG.md の折り返しを解除し、GitHub Release 本文で文の途中に強制改行が入る問題を修正（#40）。
- ランディングページの機能カードを、実装済みのセマンティック検索・MCP 経由 SQL クエリを反映した内容に更新し、全カードの分量を統一（#42）。

## [0.7.0] - 2026-07-07

The first tagged release of KUKAN. Earlier trial deployments tracked the `main` branch; from this release on, use release tags (`vX.Y.Z`) and check this file before upgrading.

**Breaking Changes**

- **The PostgreSQL container image changed from `postgres:16-alpine` to `pgvector/pgvector:pg16`** (#23). Database migrations now run `CREATE EXTENSION vector`, which fails on images without pgvector. When upgrading an existing Docker Compose deployment:
  - Development: recreate the `pgdata` volume (`docker compose down -v`).
  - Production: dump with `pg_dump` on the old container, restore on the new one. Reusing the volume as-is is not safe — the Alpine → Debian switch changes the collation implementation, which can silently corrupt indexes.

**Upgrade Notes**

- The local / on-premises OpenSearch heap default was raised from 512m to 2g to prevent circuit-breaker failures under load (#31). Ensure the host has enough RAM, or override via `OPENSEARCH_JAVA_OPTS`.
- AWS deployments now enable semantic search via Amazon Bedrock by default (Titan Text Embeddings v2). This adds Bedrock IAM permissions and per-invocation cost. Opt out with `bedrock: false` in `infra/config/environments.ts` (#36). **Cohere Embed v4 is the recommended model** — measurably stronger Japanese retrieval than the Titan default (nDCG 75 vs 70 on our golden set, +5–12pt on question-form queries). Set `bedrock: { embeddingModel: 'cohere.embed-v4:0' }`; it requires a one-time Marketplace subscription invoke (#37).
- After upgrading, rebuild the search index (`POST /api/v1/admin/reindex-metadata`) to populate embeddings and updated mappings.

**Highlights**

- **Semantic search over dataset metadata** (ADR-034): hybrid BM25 + vector search with RRF fusion (#25), natural-language queries in the search UI (#32), and a semantic match badge with an opt-out toggle (#26). Embeddings run on Bedrock (Titan v2 / Cohere Embed v4), Ollama (bge-m3), or OpenAI, with per-model similarity floors (#22, #27, #37) and a golden-set evaluation script (`pnpm eval:search`, #29).
- **Server-side data queries** (ADR-032): resource column schemas are persisted and exposed (#8), and resources can be queried with SQL through server-side DuckDB (#13) — the foundation for MCP-based data access by AI agents.
- **Multi-environment AWS deployment**: CDK Pipelines deploy each environment (dev / prd) from branch pushes via CodeConnections, on a CloudFront → internal ALB → ECS Fargate architecture (ADR-027 / ADR-030 / ADR-031).
- Everything the beta already shipped: dataset / organization / group catalog with a CKAN-compatible API, resource pipeline with format-aware previews (CSV/TSV tables, GeoJSON maps, PDF, Office, images), full-text search (OpenSearch with kuromoji, PostgreSQL fallback), DuckDB-WASM data explorer, GA4 analytics, brand customization, and on-premises Docker Compose deployment for air-gapped networks.

**Bug Fixes (notable)**

- Search returns 503 instead of silently showing zero results during an OpenSearch outage (#11).
- Hybrid search pagination stays consistent past the RRF fusion window (#35).
- Japanese request boilerplate (e.g. 「〜を教えてください」) is stripped from metadata queries before embedding (#34).
- Docker images: DuckDB crash on Alpine fixed and HIGH CVEs eliminated (#14, #15, #16); on-premises Docker Compose startup repaired (#17).

---

**破壊的変更**

- **PostgreSQL コンテナイメージを `postgres:16-alpine` から `pgvector/pgvector:pg16` に変更しました**（#23）。マイグレーションが `CREATE EXTENSION vector` を実行するため、pgvector を含まないイメージでは失敗します。既存の Docker Compose 環境をアップグレードする場合:
  - 開発環境: `pgdata` ボリュームを再作成（`docker compose down -v`）。
  - 本番環境: 旧コンテナで `pg_dump` → 新コンテナへリストア。Alpine → Debian の変更で照合順序（collation）の実装が変わるため、ボリュームの流用はインデックス破損の危険があり安全ではありません。

**アップグレード時の注意**

- ローカル / オンプレミスの OpenSearch ヒープのデフォルトを 512m から 2g に引き上げました（負荷時のサーキットブレーカー発動対策、#31）。ホストのメモリを確認するか、`OPENSEARCH_JAVA_OPTS` で上書きしてください。
- AWS デプロイでは Amazon Bedrock によるセマンティック検索がデフォルトで有効になります（Titan Text Embeddings v2）。Bedrock の IAM 権限と呼び出しコストが発生します。無効化は `infra/config/environments.ts` で `bedrock: false`（#36）。**推奨モデルは Cohere Embed v4** です — デフォルトの Titan より日本語検索が計測上優れています（ゴールデンセットで nDCG 75 対 70、質問文クエリで +5〜12pt）。`bedrock: { embeddingModel: 'cohere.embed-v4:0' }` で指定し、初回のみ Marketplace 購読のための invoke が必要です（#37）。
- アップグレード後は検索インデックスの再構築（`POST /api/v1/admin/reindex-metadata`）を実行し、埋め込みと新しいマッピングを反映してください。

**ハイライト**

- **メタデータのセマンティック検索**（ADR-034）: BM25 + ベクトルのハイブリッド検索（RRF 融合、#25）、検索 UI での自然文クエリ対応（#32）、セマンティックマッチバッジと OFF トグル（#26）。埋め込みは Bedrock（Titan v2 / Cohere Embed v4）、Ollama（bge-m3）、OpenAI に対応し、モデル別の類似度しきい値（#22, #27, #37）とゴールデンセット評価スクリプト（`pnpm eval:search`、#29）を備えます。
- **サーバーサイドのデータクエリ**（ADR-032）: リソースの列スキーマを永続化・公開し（#8）、サーバーサイド DuckDB で SQL クエリが可能に（#13）。AI エージェントによる MCP 経由のデータアクセスの基盤です。
- **マルチ環境 AWS デプロイ**: CDK Pipelines + CodeConnections でブランチ push を起点に各環境（dev / prd）を自動デプロイ。CloudFront → 内部 ALB → ECS Fargate 構成（ADR-027 / ADR-030 / ADR-031）。
- ベータで提供済みの機能一式: データセット / 組織 / グループのカタログ管理と CKAN 互換 API、フォーマット別プレビュー付きリソースパイプライン（CSV/TSV テーブル、GeoJSON 地図、PDF、Office、画像）、全文検索（OpenSearch + kuromoji、PostgreSQL フォールバック）、DuckDB-WASM データエクスプローラー、GA4 アクセス統計、ブランドカスタマイズ、閉域網向け Docker Compose オンプレミスデプロイ。

**主なバグ修正**

- OpenSearch 障害時に 0 件表示ではなく 503 を返すように（#11）。
- ハイブリッド検索のページネーションが RRF 融合ウィンドウを越えても一貫するように（#35）。
- 「〜を教えてください」等の日本語定型句を埋め込み前にクエリから除去（#34）。
- Docker イメージ: Alpine での DuckDB クラッシュ修正と HIGH CVE の解消（#14, #15, #16）、オンプレ Docker Compose の起動不具合修正（#17）。
