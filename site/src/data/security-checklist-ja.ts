/**
 * The filled-in security checklists (Japanese). One source for the tables on
 * the site and the Excel file, so the two cannot disagree.
 *
 * `REVIEW` names the release the answers were checked against. It is written by
 * hand, not read from package.json: a new release does not mean anyone has
 * checked the answers again.
 */

export const REVIEW = { version: '0.67.0', date: '2026-12-31', edition: '第 3 版' }

export const STATUSES = {
  done: '対応',
  partial: '一部対応',
  config: '設定で対応',
  operator: '運用者の責任',
  none: '未対応',
  na: '対象外',
} as const

export type Status = keyof typeof STATUSES

export interface ChecklistItem {
  id: string
  /** Subject the row belongs to, e.g. a kind of vulnerability */
  group: string
  requirement: string
  status: Status
  answer: string
  /** What is left to whoever builds, runs or uses the site */
  remaining?: string
  /** Paths in the repository that back the answer */
  evidence?: string[]
}

export interface Checklist {
  key: string
  /** Excel sheet name (31 characters at most) */
  sheet: string
  title: string
  publisher: string
  edition: string
  url: string
  note: string
  items: ChecklistItem[]
}

const AUTH = 'packages/api/src/auth/auth.ts'
const WAF = 'infra/lib/constructs/waf.ts'
const CDN = 'infra/lib/constructs/cdn.ts'
const NETWORK = 'infra/lib/constructs/network.ts'
const AUDIT = 'packages/api/src/services/audit.ts'
const PERMISSIONS = 'packages/api/src/auth/permissions.ts'
const SCALE = 'infra/lib/config/scale.ts'
const CI = '.github/workflows/ci.yml'
const CSP_ADR = 'docs/adr/jp/071-csp-without-nonce-hsts-at-tls-edge.md'

const ipa: Checklist = {
  key: 'ipa',
  sheet: 'IPA ウェブサイト',
  title: '「安全なウェブサイトの作り方」セキュリティ実装',
  publisher: 'IPA（独立行政法人情報処理推進機構）',
  edition: '改訂第7版',
  url: 'https://www.ipa.go.jp/security/vuln/websecurity/about.html',
  note: '項番は IPA のチェックリストの「解説」欄の番号です。実施項目は要約しています。同じ番号に a・b の枝番がある項目は、いずれかを実施すれば対応済みとなる項目です。',
  items: [
    {
      id: '1-(i)',
      group: 'SQL インジェクション',
      requirement: 'SQL 文をプレースホルダで組み立てる',
      status: 'done',
      answer:
        'カタログのデータベースへの SQL は Drizzle ORM で組み立て、利用者の入力はパラメータとして渡します。',
      evidence: ['packages/db/src', 'packages/api/src/services'],
    },
    {
      id: '1-(ii)',
      group: 'SQL インジェクション',
      requirement: 'パラメータに SQL 文を直接指定しない',
      status: 'partial',
      answer:
        'カタログのデータベースに、利用者が書いた SQL を渡す経路はありません。表データを集計する機能では、利用者が書いた SQL を受け取り、対象の表だけを読み込んだ使い捨ての DuckDB で実行します。読み取りだけを許し、外部のファイル・通信への接続を止め、メモリ・時間・結果の量に上限を設けています。',
      evidence: [
        'packages/api/src/services/query/duckdb-sandbox.ts',
        'packages/api/src/services/query/sql-guard.ts',
      ],
    },
    {
      id: '1-(iii)',
      group: 'SQL インジェクション',
      requirement: 'エラーメッセージをそのままブラウザに表示しない',
      status: 'partial',
      answer:
        '想定外のエラーは内容をログにだけ残し、応答には定型の文面を返します。表データを SQL で集計する機能だけは、書いた SQL を直せるように、集計用の DuckDB のエラーの 1 行目を返します。',
      evidence: [
        'packages/api/src/middleware/error-handler.ts',
        'packages/api/src/services/query/duckdb-sandbox.ts',
      ],
    },
    {
      id: '1-(iv)',
      group: 'SQL インジェクション',
      requirement: 'データベースのアカウントに適切な権限を与える',
      status: 'partial',
      answer:
        'AWS で複数のサイトを置く構成（sites）では、サイトごとにデータベースと接続用のアカウントを分けます。sites を使わない AWS の構成と Docker Compose の既定では、データベースの管理者アカウントで接続します。',
      remaining:
        'AWS では sites を使う構成にします。Docker Compose では、管理者ガイドの手順で、権限を絞ったアカウントに切り替えます。',
      evidence: [
        'infra/lib/constructs/site-database.ts',
        'infra/lib/constructs/database.ts',
        'compose.yml',
      ],
    },
    {
      id: '2-(i)',
      group: 'OS コマンド・インジェクション',
      requirement: 'シェルを起動できる言語機能を避ける',
      status: 'done',
      answer:
        'シェルや外部コマンドを起動しません。子プロセスは、KUKAN 自身の決まったファイルを Node.js で起動する用途だけです。',
      evidence: ['packages/api/src/services/child/host.ts'],
    },
    {
      id: '2-(ii)',
      group: 'OS コマンド・インジェクション',
      requirement: 'シェルを使う場合は引数を検査し、許可した処理だけを実行する',
      status: 'na',
      answer: 'シェルを使いません。',
    },
    {
      id: '3-(i)',
      group: 'ディレクトリ・トラバーサル',
      requirement: 'パラメータでサーバー内のファイル名を直接指定しない',
      status: 'done',
      answer:
        'ファイルは ID で指定します。保存先の場所はサーバーが ID と乱数から決め、データベースに記録します。利用者が付けたファイル名は、保存先の場所には使いません。',
      evidence: ['packages/shared/src/formats.ts', 'packages/api/src/routes/resources.ts'],
    },
    {
      id: '3-(ii)',
      group: 'ディレクトリ・トラバーサル',
      requirement: 'ウェブサーバー内のファイルのアクセス権限を正しく管理する',
      status: 'done',
      answer:
        'web と worker のコンテナは、管理者（root）ではない専用のユーザーで動きます。web を Lambda Web Functions で動かすときは、プログラムの置き場所は読み取り専用です。登録されたファイルはその中ではなく、オブジェクトストレージに置きます。',
      evidence: ['Dockerfile', 'infra/lib/constructs/storage.ts'],
    },
    {
      id: '3-(iii)',
      group: 'ディレクトリ・トラバーサル',
      requirement: 'ファイル名のチェックを行う',
      status: 'partial',
      answer:
        'アップロードの受付時に検査するのは、ファイル名の長さだけです。ファイル名は保存先の場所に使わないため、ほかのファイルを指すことはできません。',
      evidence: ['packages/shared/src/validators/resource.ts'],
    },
    {
      id: '4-(i)',
      group: 'セッション管理の不備',
      requirement: 'セッション ID を推測が困難なものにする',
      status: 'done',
      answer: '認証ライブラリ Better Auth が乱数で発行し、Cookie には署名を付けます。',
      evidence: [AUTH],
    },
    {
      id: '4-(ii)',
      group: 'セッション管理の不備',
      requirement: 'セッション ID を URL に含めない',
      status: 'done',
      answer: 'Cookie だけで受け渡します。',
      evidence: ['packages/api/src/middleware/auth.ts'],
    },
    {
      id: '4-(iii)',
      group: 'セッション管理の不備',
      requirement: 'HTTPS で使う Cookie に Secure 属性を付ける',
      status: 'config',
      answer: 'サイトの URL（BETTER_AUTH_URL）が https:// で始まるとき、Secure 属性を付けます。',
      remaining: 'サイトを HTTPS で公開し、URL を https:// で設定します。',
      evidence: [AUTH, 'packages/shared/src/env.ts'],
    },
    {
      id: '4-(iv)',
      group: 'セッション管理の不備',
      requirement: 'ログイン成功後に、新しくセッションを開始する',
      status: 'done',
      answer: 'ログインのたびに新しいセッションを発行します。',
      evidence: [AUTH],
    },
    {
      id: '4-(v)',
      group: 'セッション管理の不備',
      requirement: 'セッション ID を固定値にしない',
      status: 'done',
      answer: 'ログインのたびに異なる値を発行します。',
      evidence: [AUTH],
    },
    {
      id: '4-(vi)',
      group: 'セッション管理の不備',
      requirement: 'セッション ID の Cookie の有効期限に注意する',
      status: 'partial',
      answer:
        'Cookie の有効期間はログインから 7 日で、使い続けても延びません。期限はサーバー側でも確かめます。サーバー側の期限は、使い続ける間は 1 日ごとに延びます。ログアウト、利用者の無効化、管理者によるパスワードの再設定で、セッションを失効させます。有効期間を変える設定項目はありません。',
      evidence: [AUTH, 'packages/api/src/services/user-service.ts'],
    },
    {
      id: '5-(i)',
      group: 'クロスサイト・スクリプティング',
      requirement: '出力する全ての要素をエスケープする',
      status: 'done',
      answer:
        '画面は React で描き、出力は既定でエスケープされます。HTML を直接差し込む箇所（検索語の強調表示、コードの色付け、構造化データ、地図の吹き出し）では、差し込む前にエスケープします。',
      evidence: [
        'packages/adapters/search/src/opensearch.ts',
        'apps/web/src/components/resource/code-block.tsx',
        'apps/web/src/lib/dataset-jsonld.ts',
        'apps/web/src/components/preview/geojson-map.tsx',
      ],
    },
    {
      id: '5-(ii)',
      group: 'クロスサイト・スクリプティング',
      requirement: 'URL を出力するときは http:// と https:// で始まるものだけを許可する',
      status: 'partial',
      answer:
        '利用者が入力した URL は、http・https・mailto とサイト内の相対 URL だけをリンクにします。',
      evidence: ['apps/web/src/lib/safe-url.ts'],
    },
    {
      id: '5-(iii)',
      group: 'クロスサイト・スクリプティング',
      requirement: 'script 要素の内容を動的に生成しない',
      status: 'partial',
      answer:
        'データセットの構造化データ（JSON-LD）と、画面の部品 Next.js が描画に使うデータを、script 要素に出力します。どちらも、タグとして解釈される文字を置き換えてから出力します。アクセス解析を使うサイトでは、その初期化のスクリプトも出力します。',
      evidence: ['apps/web/src/app/dataset/[nameOrId]/page.tsx', CSP_ADR],
    },
    {
      id: '5-(iv)',
      group: 'クロスサイト・スクリプティング',
      requirement: 'スタイルシートを任意のサイトから取り込めるようにしない',
      status: 'done',
      answer:
        '利用者がサイトのスタイルシートを指定する機能はありません。アップロードされた HTML ファイルの中のスタイルは、KUKAN のサイトから切り離した枠の中でだけ使い、ファイルの外のスタイルシートは読み込みません。',
      evidence: ['apps/web/src/lib/csp.ts', 'apps/web/src/lib/html-frame.ts'],
    },
    {
      id: '5-(v)',
      group: 'クロスサイト・スクリプティング',
      requirement: '入力値の内容チェックを行う',
      status: 'done',
      answer: 'API の主な入力は、型・長さ・形式をサーバー側で検査します。',
      evidence: ['packages/shared/src/validators'],
    },
    {
      id: '5-(vi)・(vii)',
      group: 'クロスサイト・スクリプティング',
      requirement: 'HTML の入力を許可する場合の対策',
      status: 'na',
      answer:
        'HTML の入力を許可していません。説明文では Markdown の一部の書き方を使えますが、中に書かれた HTML は文字として表示します。リソースとしてアップロードされた HTML ファイルは、スクリプトとフォームを動かさず、KUKAN のサイトから切り離した枠の中に表示します。',
      evidence: ['apps/web/src/lib/render-markdown.tsx', 'apps/web/src/lib/html-frame.ts'],
    },
    {
      id: '5-(viii)',
      group: 'クロスサイト・スクリプティング',
      requirement: 'Content-Type に文字コードを指定する',
      status: 'done',
      answer:
        '画面と、画面に表示するテキストに文字コードを付けます。ダウンロードするファイルには付けず、添付ファイルとして渡します。あわせて X-Content-Type-Options: nosniff を付け、ブラウザが形式を推測しないようにします。',
      evidence: ['packages/api/src/middleware/no-sniff.ts', 'packages/api/src/routes/resources.ts'],
    },
    {
      id: '5-(ix)',
      group: 'クロスサイト・スクリプティング',
      requirement: 'Cookie に HttpOnly 属性を付け、TRACE メソッドを無効にする',
      status: 'partial',
      answer:
        'セッションの Cookie に HttpOnly を付けます。AWS の標準構成では、CloudFront が TRACE を受け付けません。',
      remaining: 'Docker Compose で TRACE を明示的に止める場合は、Caddy に設定します。',
      evidence: [AUTH, CDN],
    },
    {
      id: '5-(x)',
      group: 'クロスサイト・スクリプティング',
      requirement: 'ブラウザの防御機能を有効にする応答ヘッダーを返す',
      status: 'partial',
      answer:
        'Content-Security-Policy を既定で強制します。ただし、画面の部品と CDN のキャッシュの都合で、ページ内に書かれたスクリプトの実行は許可しています。',
      evidence: ['apps/web/src/lib/csp.ts', CSP_ADR],
    },
    {
      id: '6-(i)',
      group: 'CSRF',
      requirement: '正規の画面からの操作であることを確かめてから処理する',
      status: 'done',
      answer:
        'Cookie でログインした利用者の書き込みは、送信元（Sec-Fetch-Site・Origin ヘッダー）を確かめ、別のサイトからのものを拒否します。セッションの Cookie には SameSite=Lax を付けます。',
      evidence: ['packages/api/src/middleware/cross-site.ts'],
    },
    {
      id: '6-(ii)',
      group: 'CSRF',
      requirement: '重要な操作を行ったことを、登録済みのメールアドレスに通知する',
      status: 'none',
      answer:
        'メールを送る機能はありません。利用者・メンバーの権限・トークン・サイトの設定・データセットなどの操作と、本人によるパスワードの変更は、監査ログに残します。',
      evidence: [AUDIT],
    },
    {
      id: '7-(i)',
      group: 'HTTP ヘッダ・インジェクション',
      requirement: 'ヘッダーの出力に、実行環境が用意する API を使う',
      status: 'done',
      answer:
        '標準の API で出力します。ダウンロード時のファイル名は、符号化してからヘッダーに入れます。',
      evidence: ['packages/api/src/routes/resources.ts'],
    },
    {
      id: '7-(ii)',
      group: 'HTTP ヘッダ・インジェクション',
      requirement: '外部からの入力の改行コードを削除する',
      status: 'partial',
      answer:
        '改行を含む値は、標準の API がヘッダーとして受け付けません。説明文のように改行が必要な項目があるため、全ての入力から一律に削除することはしていません。',
      evidence: ['packages/api/src/routes/resources.ts'],
    },
    {
      id: '8-(i)〜(iii)',
      group: 'メールヘッダ・インジェクション',
      requirement: 'メール送信時の対策',
      status: 'na',
      answer: 'メールを送る機能がありません。',
    },
    {
      id: '9-(i)',
      group: 'クリックジャッキング',
      requirement: 'X-Frame-Options で、他のサイトからのフレーム表示を制限する',
      status: 'done',
      answer:
        'X-Frame-Options: SAMEORIGIN と、Content-Security-Policy の frame-ancestors を付けます。',
      evidence: ['apps/web/next.config.ts', 'apps/web/src/lib/csp.ts'],
    },
    {
      id: '9-(ii)',
      group: 'クリックジャッキング',
      requirement: '重要な処理は、マウスだけで実行できないようにする',
      status: 'partial',
      answer:
        'ID 基盤の設定の保存・削除と、自分のパスワードの変更では、パスワードの入力を求めます。そのほかの操作には再入力を求めないものがあり、9-(i) のフレーム表示の制限で防ぎます。',
      evidence: ['packages/api/src/routes/admin-sso.ts'],
    },
    {
      id: '10-(i)',
      group: 'バッファオーバーフロー',
      requirement: '直接メモリにアクセスできない言語で書く',
      status: 'done',
      answer:
        'KUKAN は TypeScript で書いています。表データの処理に使う DuckDB など、一部の外部ライブラリは C++ などで書かれています。',
      evidence: ['package.json', 'packages/lake/src/duckdb.ts'],
    },
    {
      id: '10-(ii)',
      group: 'バッファオーバーフロー',
      requirement: '脆弱性が修正された版のライブラリを使う',
      status: 'done',
      answer:
        '依存ライブラリ・コンテナイメージ・CI の部品の更新を、Dependabot が毎週確かめます。Node.js の基になるイメージは、人が確かめます。修正は最新のリリースで提供します。',
      remaining: '最新のリリースへ更新します。',
      evidence: ['.github/dependabot.yml', 'SECURITY.md'],
    },
    {
      id: '11-(i)',
      group: 'アクセス制御や認可制御の欠落',
      requirement: 'アクセス制御が必要なサイトに、認証機能を設ける',
      status: 'done',
      answer:
        'パスワード、または組織の ID 基盤による SSO（OIDC）で認証します。公開データの閲覧にはログインが要りません。',
      evidence: [AUTH, 'docs/adr/jp/076-sso-oidc-sign-in.md'],
    },
    {
      id: '11-(ii)',
      group: 'アクセス制御や認可制御の欠落',
      requirement: '認可の処理を実装し、他人になりすましてアクセスできないようにする',
      status: 'done',
      answer:
        'データセットの閲覧・編集のたびに、所属する組織と役割をサーバー側で確かめます。検索結果・API・ファイルのダウンロードにも同じ条件を適用します。',
      evidence: [PERMISSIONS],
    },
  ],
}

const sbd: Checklist = {
  key: 'sbd',
  sheet: 'SBD マニュアル',
  title: '「情報システムに係る政府調達におけるセキュリティ要件策定マニュアル」付録A 対策要件',
  publisher: 'NCO（国家サイバー統括室）',
  edition: '2025年7月1日',
  url: 'https://www.cyber.go.jp/policy/group/general/sbd_sakutei.html',
  note: '求める実施レベル（低位・中位・高位）は、調達する組織がシステムごとに決めます。この表は、どのレベルに当たるかを判定するものではなく、KUKAN が持つ機能と、残る作業を示すものです。',
  items: [
    {
      id: 'AT-1-1',
      group: '侵害対策',
      requirement: '通信経路の分離',
      status: 'done',
      answer:
        'AWS の標準構成では、データベースと検索エンジンをインターネットにつながらないサブネットに置き、web、worker と、構築用の処理からの通信だけを許可します。ECS Fargate で動く web と worker は、外部へ通信するためにパブリック IP アドレスを持ちますが、受ける通信は必要なものだけに絞ります。Docker Compose では、同梱の Caddy だけがホストのポートを開きます。',
      remaining: '管理用の端末や庁内のネットワークの分離は、運用者が設計します。',
      evidence: [NETWORK, 'compose.yml'],
    },
    {
      id: 'AT-1-2',
      group: '侵害対策',
      requirement: '不正通信の遮断',
      status: 'config',
      answer:
        'AWS の標準構成では、AWS WAF のマネージドルールと IP アドレスごとの回数制限で遮断できます。接続元の IP アドレスの制限もできます。',
      remaining:
        'WAF が有効かどうかと、その記録を確かめます。設定ファイルの見本では無効にしています。Docker Compose では、WAF やファイアウォールを別に用意します。',
      evidence: [WAF],
    },
    {
      id: 'AT-1-3',
      group: '侵害対策',
      requirement: '通信のなりすまし防止',
      status: 'config',
      answer:
        'TLS のサーバー証明書で、接続先の正当性を確かめられます。AWS の標準構成では、web・worker からデータベースへの接続でも証明書を検証します。',
      remaining: 'ドメイン名と証明書を用意します。',
      evidence: [CDN, 'infra/lib/constructs/database.ts'],
    },
    {
      id: 'AT-1-4',
      group: '侵害対策',
      requirement: 'サービス不能化の防止',
      status: 'config',
      answer:
        'AWS の標準構成では、CloudFront のキャッシュ、WAF の回数制限、負荷に応じた台数の増減を使えます。アプリケーションでも、本文の大きさ、ログインの回数、集計の時間とメモリに上限があります。',
      remaining: '想定するアクセス量に合わせて規模と上限を決めます。',
      evidence: [WAF, 'infra/lib/constructs/web-service.ts', AUTH],
    },
    {
      id: 'AT-2-1',
      group: '侵害対策',
      requirement: '不正プログラムの感染防止',
      status: 'config',
      answer:
        '登録されたファイルをウイルス検査し、見つかったファイルの配信を止める設定にできます（既定はオフ）。アップロードされたファイルは、検査が終わるまで配信しません。1 時間たっても結果が出ないときと、中を検査できないファイルは配信します。AWS では GuardDuty、Docker Compose では ClamAV を使います。サーバーで、登録されたファイルをプログラムとして実行することはありません。',
      remaining:
        'ウイルス検査をオンにします。閉域網では、ClamAV の定義ファイルを定期的に更新します。',
      evidence: [
        'packages/api/src/services/malware-scan-service.ts',
        'apps/worker/src/malware/scanner.ts',
        'infra/lib/constructs/malware-scan.ts',
      ],
    },
    {
      id: 'AT-2-2',
      group: '侵害対策',
      requirement: '不正プログラム対策の管理',
      status: 'partial',
      answer:
        'ウイルス検査をオンにしたサイトでは、登録されたファイルごとの検査の結果を、管理画面で一覧できます。ClamAV では、使用中の定義ファイルの日付も出し、7 日以上古いときに警告します。サーバーや端末の対策の状況を管理する機能はありません。',
      remaining: 'サーバーと端末の対策は、採用した対策ソフトウェアやサービスの側で管理します。',
      evidence: [
        'packages/api/src/routes/admin-malware-scan.ts',
        'packages/api/src/services/clamd.ts',
      ],
    },
    {
      id: 'AT-3-1',
      group: '侵害対策',
      requirement: '構築時の脆弱性対策',
      status: 'partial',
      answer:
        '開発では、型検査・自動テスト・コードの検査（lint）・依存ライブラリの確認を行います。公開リポジトリでは、CodeQL による静的解析も行います。第三者による脆弱性診断は実施していません。',
      remaining: '構築した環境の脆弱性診断は、運用者が行います。',
      evidence: [CI, '.github/workflows/codeql.yml', '.github/dependabot.yml'],
    },
    {
      id: 'AT-3-2',
      group: '侵害対策',
      requirement: '運用時の脆弱性対策',
      status: 'partial',
      answer:
        '脆弱性の報告を受け付け、修正を最新のリリースで提供します。過去の版への修正の提供はありません。',
      remaining: 'リリースの情報を確かめ、最新の版へ更新します。',
      evidence: ['SECURITY.md', 'CHANGELOG.md'],
    },
    {
      id: 'AU-1-1',
      group: '不正監視・追跡',
      requirement: 'ログの蓄積・管理',
      status: 'partial',
      answer:
        '利用者・メンバーの権限・設定などの操作の監査ログ（既定 3 年）と、ログインの成功・失敗とログアウトの記録（既定 365 日）をデータベースに、処理の記録を構造化ログに残します。AWS の標準構成では、CDN のアクセスログ（既定 90 日。オプトインリージョンを除く）、WAF のログ（WAF とログの設定が有効なとき）、web と worker のログ（1 か月）も残します。監査ログには、データセット・リソース・組織・カテゴリー・お知らせの作成から削除までの操作と、本人によるパスワードの変更も含みます。編集は、変わった項目の名前だけを残し、変わる前と後の内容は残しません（所属の組織、公開・非公開、お知らせの公開日時を除く）。監査ログとログインの記録は、システム管理者が管理画面で見られます。',
      remaining: '必要な保存期間を決め、足りない分を別に保管します。',
      evidence: [
        AUDIT,
        'packages/api/src/auth/sign-in-log.ts',
        'packages/api/src/middleware/logger.ts',
        CDN,
      ],
    },
    {
      id: 'AU-1-2',
      group: '不正監視・追跡',
      requirement: 'ログの保護',
      status: 'partial',
      answer:
        '監査ログとログインの記録を変更・削除する機能は、画面にも API にもありません。利用者を完全に削除したときは、その人の操作の記録から、操作した人の ID を外します。データベースを直接操作できる人による変更は防げません。',
      remaining: 'データベースとログの保管場所に触れられる人を限ります。',
      evidence: [AUDIT, 'packages/api/src/services/user-service.ts'],
    },
    {
      id: 'AU-1-3',
      group: '不正監視・追跡',
      requirement: '時刻の正確性確保',
      status: 'operator',
      answer: '記録の時刻は、サーバーとデータベースの時刻に従います。',
      remaining: 'オンプレミスでは、ホストの時刻を同期します。',
    },
    {
      id: 'AU-2-1',
      group: '不正監視・追跡',
      requirement: '侵入検知',
      status: 'operator',
      answer:
        'KUKAN には侵入検知の機能はありません。AWS の標準構成では、WAF のログを調査に使えます。',
      remaining: '侵入検知のサービスや製品を組み合わせます。',
      evidence: [WAF],
    },
    {
      id: 'AU-2-2',
      group: '不正監視・追跡',
      requirement: 'サービス不能化の検知',
      status: 'operator',
      answer:
        '稼働を確かめるための応答（ヘルスチェック）を備えます。負荷や停止を知らせるアラームは、標準構成には含みません。',
      remaining: '監視と通知を設定します。',
      evidence: ['compose.yml', 'infra/lib/constructs/web-service.ts'],
    },
    {
      id: 'AC-1-1',
      group: 'アクセス・利用制限',
      requirement: '主体認証',
      status: 'config',
      answer:
        'パスワード（15 文字以上で、推測されやすいものは拒否）、または SSO（OIDC）で認証します。KUKAN 単体には多要素認証がありません。',
      remaining:
        '多要素認証が必要なときは、SSO を使い、組織の ID 基盤の側で求めます。あわせて、パスワードでのログインをシステム管理者だけに限る設定をします。システム管理者のパスワードでのログインは、緊急用に残ります。',
      evidence: ['packages/api/src/auth/password-policy.ts', 'docs/adr/jp/076-sso-oidc-sign-in.md'],
    },
    {
      id: 'AC-2-1',
      group: 'アクセス・利用制限',
      requirement: 'ライフサイクル管理',
      status: 'done',
      answer:
        '利用者の作成・無効化・復元・完全削除ができます。無効にすると、セッションと API トークンは使えなくなります。最初の管理者を除き、パスワードでの利用者登録はできません。SSO を使うサイトでは、ID 基盤で認証された人が初めてログインしたときに、組織の権限を持たない利用者を自動で作ります。管理者が予約した場合や、設定により確認済みのメールアドレスが一致した場合は、既存の利用者に紐づけ、その権限を引き継ぎます。',
      remaining:
        'SSO では、KUKAN を使える人を ID 基盤の側で絞ります。退職・異動のときに KUKAN の利用者を無効にします。ID 基盤で無効にしただけでは、すでにあるセッションと API トークンは止まりません。',
      evidence: [
        'packages/api/src/services/user-service.ts',
        'packages/api/src/services/sso-link-service.ts',
        'docs/adr/jp/079-close-self-registration.md',
      ],
    },
    {
      id: 'AC-2-2',
      group: 'アクセス・利用制限',
      requirement: 'アクセス権管理',
      status: 'done',
      answer:
        'システム管理者と、組織・カテゴリーごとの管理者・編集者・メンバーの役割があります。非公開と下書きのデータセットは、権限のある人だけに見せます。',
      remaining: '職務に合わせて役割を割り当て、定期的に見直します。',
      evidence: [PERMISSIONS],
    },
    {
      id: 'AC-2-3',
      group: 'アクセス・利用制限',
      requirement: '管理者権限の保護',
      status: 'partial',
      answer:
        'システム管理者だけが、全体の設定と利用者の管理をできます。API トークンでは、利用者の作成・変更・削除、本人のパスワードの変更、トークンの一覧・発行・取り消し、SSO の設定の変更、webhook の送信先の閲覧と変更、データの一括削除、ログインの記録と監査ログの閲覧はできません。そのほかの操作は、発行した人の権限の範囲でできます。複数人の承認を必要とする機能はありません。',
      remaining: 'システム管理者の人数を絞り、パスワードを厳重に管理します。',
      evidence: [
        'packages/api/src/middleware/auth.ts',
        'packages/api/src/routes/admin.ts',
        'packages/api/src/routes/admin-webhook.ts',
      ],
    },
    {
      id: 'PR-1-1',
      group: 'データ保護',
      requirement: '通信経路上の盗聴防止',
      status: 'config',
      answer:
        'AWS の標準構成では、利用者と CDN の間、web・worker とデータベース・検索エンジンの間を TLS で暗号化します。CDN と web の間は、ECS Fargate では AWS の VPC の中を HTTP で通り、Lambda Web Functions では HTTPS です。Docker Compose の既定は HTTP で、TLS は設定して使います。',
      remaining: 'Docker Compose では、Caddy に TLS を設定します。',
      evidence: [CDN, 'infra/lib/constructs/search.ts', 'docker/Caddyfile'],
    },
    {
      id: 'PR-1-2',
      group: 'データ保護',
      requirement: '保存情報の機密性確保',
      status: 'config',
      answer:
        'AWS の標準構成では、データベース・オブジェクトストレージ・検索エンジンの保存データを暗号化します。パスワードと API トークンは、元に戻せない形で保存します。SSO のクライアントシークレット、webhook の署名の鍵、ログインの状態を保つための情報は、アプリケーションでの追加の暗号化をせずにデータベースへ保存します。',
      remaining: 'オンプレミスでは、ディスクとバックアップの暗号化を運用者が用意します。',
      evidence: [
        'infra/lib/constructs/database.ts',
        'infra/lib/constructs/storage.ts',
        'packages/api/src/services/api-token-service.ts',
        'packages/db/src/schema/webhook-endpoint.ts',
      ],
    },
    {
      id: 'PR-1-3',
      group: 'データ保護',
      requirement: '保存情報の完全性確保',
      status: 'partial',
      answer:
        '登録されたファイルは版として残し、版ごとのハッシュ値と差し替えの経緯を確かめられます。電子署名による改ざん検知の機能はありません。',
      evidence: [
        'packages/db/src/schema/resource-version.ts',
        'packages/api/src/services/resource-version-service.ts',
      ],
    },
    {
      id: 'PH-1-1',
      group: '物理対策',
      requirement: '情報の物理的保護',
      status: 'operator',
      answer: 'ソフトウェアでは対応できません。',
      remaining: '端末と機器の管理は、運用者と利用する組織が行います。',
    },
    {
      id: 'PH-1-2',
      group: '物理対策',
      requirement: '侵入の物理的対策',
      status: 'operator',
      answer: 'ソフトウェアでは対応できません。',
      remaining:
        '設置場所の管理は運用者が行います。クラウドでは、クラウド事業者の公開資料で確かめます。',
    },
    {
      id: 'DA-1-1',
      group: '障害対策',
      requirement: 'システムの構成管理',
      status: 'done',
      answer:
        'AWS の構成は CDK、オンプレミスの構成は Docker Compose のファイルで、コードとして管理できます。依存ライブラリの版は lockfile に固定しています。',
      remaining: '導入した版と、環境ごとの設定を記録します。',
      evidence: ['infra', 'compose.yml', 'pnpm-lock.yaml'],
    },
    {
      id: 'DA-2-1',
      group: '障害対策',
      requirement: 'システムの可用性確保',
      status: 'config',
      answer:
        'AWS の標準構成では、規模の設定に応じて、データベースの自動バックアップ（7・14・35 日）、ファイルの旧版の保持、データベースの冗長化を使えます。Docker Compose は 1 台のホストで動く構成で、冗長化は含みません。バックアップのスクリプトを同梱しており、定期的な実行は運用者が設定します。',
      remaining: '目標とする復旧時間を決め、管理者ガイドの手順で復元を試します。',
      evidence: [SCALE, 'docs/adr/jp/037-backup-strategy.md', 'scripts/backup.sh'],
    },
    {
      id: 'SC-1-1',
      group: 'サプライチェーン・リスク対策',
      requirement: '委託先で不正プログラム等が組み込まれることへの対策',
      status: 'partial',
      answer:
        'KUKAN のソースコードと、リリースごとの変更点は公開しており、導入前に確かめられます。変更は、プルリクエストと自動検査を通します。開発元による変更は原則として、取り込む前に AI によるコードレビューも行います。別の人による承認は、必須にしていません。外部からの開発参加は招待制です。',
      remaining: '構築・運用を委託する事業者の体制は、調達する組織が確かめます。',
      evidence: ['CONTRIBUTING.md', CI],
    },
    {
      id: 'SC-2-1',
      group: 'サプライチェーン・リスク対策',
      requirement: '調達する機器等に不正プログラム等が組み込まれることへの対策',
      status: 'na',
      answer: 'KUKAN は機器を含みません。',
      remaining: 'オンプレミスの機器は、調達する組織が確かめます。',
    },
    {
      id: 'UP-1-1',
      group: '利用者保護',
      requirement: '情報セキュリティ水準低下の防止',
      status: 'done',
      answer:
        '主要なブラウザの標準機能だけで使え、追加のソフトウェアやブラウザの設定変更を求めません。画面の自動テストは Chromium で行っています。',
      evidence: ['playwright.config.ts'],
    },
    {
      id: 'UP-2-1',
      group: '利用者保護',
      requirement: 'プライバシー保護',
      status: 'partial',
      answer:
        'アクセス解析（Google アナリティクス）は、サイトが設定したときだけ動きます。地図の表示では、閲覧者のブラウザが地図の提供元から画像を読み込みます。これを止める設定はありません。組織・カテゴリーの画像に外部の URL を登録したときと、Microsoft の Office 表示サービスを使う設定にしたときも、閲覧者のブラウザが外部へ接続します。外部のウェブページを登録したリソースでは、相手のサイトが埋め込みを制限していないと、プレビューが画面に入ったときに閲覧者のブラウザがそのサイトへ接続します。これを止める設定はありません。',
      remaining: '利用する外部サービスを、サイトのプライバシーポリシーに書きます。',
      evidence: [
        'apps/web/src/lib/csp.ts',
        'apps/web/src/components/preview/geojson-map.tsx',
        'apps/web/src/components/entity-image.tsx',
        'packages/api/src/routes/resources.ts',
      ],
    },
  ],
}

const cyberInfra: Checklist = {
  key: 'cyber-infra',
  sheet: 'サイバーインフラ事業者',
  title: '「サイバーインフラ事業者に求められる役割等に関するガイドライン」要求事項',
  publisher: '経済産業省・NCO（国家サイバー統括室）',
  edition: '2026年3月',
  url: 'https://www.cyber.go.jp/pdf/council/cs/ciip/yakuwari/guideline-20260331.pdf',
  note: '21 の要求事項の単位で書いています。KUKAN の開発について、公開している情報から確かめられることを中心に書いています。S(6) は、ソフトウェアを利用する組織（顧客）に求められる事項です。',
  items: [
    {
      id: 'S(1)-1',
      group: 'セキュアな設計・開発・供給・運用',
      requirement: '設計時のリスク評価と対策の追跡',
      status: 'partial',
      answer:
        '設計の判断を ADR（設計判断の記録）に残し、安全に関わる選択肢とその理由を公開しています。',
      evidence: ['docs/adr/README.md'],
    },
    {
      id: 'S(1)-2',
      group: 'セキュアな設計・開発・供給・運用',
      requirement: 'セキュアなビルド',
      status: 'done',
      answer:
        '依存ライブラリは lockfile の版だけを使い、配布する構成のコンテナの基になるイメージと GitHub Actions はハッシュ値で固定しています。イメージを作るときに入れる OS のパッケージなどは、その時点の版です。型検査・コードの検査（lint）・自動テストを CI で行います。',
      evidence: ['Dockerfile', CI, '.github/workflows/actions.lock'],
    },
    {
      id: 'S(1)-3',
      group: 'セキュアな設計・開発・供給・運用',
      requirement: 'テスト',
      status: 'partial',
      answer:
        '単体・結合テストを行います。一部のファイル形式の読み取りでは、生成した入力による検査（ファジングに当たるもの）も行います。第三者による侵入テストは実施していません。',
      evidence: [
        CI,
        'apps/worker/src/__tests__/pipeline/interpret/document/legacy/readers.test.ts',
      ],
    },
    {
      id: 'S(1)-4',
      group: 'セキュアな設計・開発・供給・運用',
      requirement: 'サービスのモニタリング',
      status: 'operator',
      answer: '監視に使えるログとヘルスチェックを備えます。',
      remaining: '監視の体制と通知は、運用する事業者が用意します。',
      evidence: ['packages/api/src/middleware/logger.ts'],
    },
    {
      id: 'S(2)-1',
      group: 'ライフサイクル管理、透明性の確保',
      requirement: 'セキュアなコンポーネントの手配',
      status: 'partial',
      answer:
        '依存ライブラリの更新を毎週確かめます。公開されて間もない版は、1 日が過ぎるまで取り込みません。導入時のスクリプトの実行は、許可したものに限ります。既知の脆弱性は、GitHub の通知で確かめます。部品ごとのリスク評価とサポート期限の確認について、公開している手順はありません。',
      evidence: ['.github/dependabot.yml', 'pnpm-workspace.yaml', 'package.json'],
    },
    {
      id: 'S(2)-2',
      group: 'ライフサイクル管理、透明性の確保',
      requirement: 'リリースファイルやデータのセキュアなアーカイブ',
      status: 'done',
      answer:
        'リリースごとのソースコードと変更点を GitHub で公開しています。ソースコードと SBOM には、公開リポジトリのどのコミットから作ったかを示す署名付きの証明を付けており、改ざんされていないことを確かめられます。',
      remaining: '入手したファイルは、管理者ガイドの手順で確かめます。',
      evidence: ['CHANGELOG.md', '.github/workflows/release-assets.yml'],
    },
    {
      id: 'S(2)-3',
      group: 'ライフサイクル管理、透明性の確保',
      requirement: '関係者間のセキュリティ要件の確立',
      status: 'operator',
      answer: 'この文書とチェックシートを、要件を確かめる材料として使えます。',
      remaining: '個々の契約での要件と分担は、契約する当事者が決めます。',
    },
    {
      id: 'S(2)-4',
      group: 'ライフサイクル管理、透明性の確保',
      requirement: '利用者への適切な情報提供',
      status: 'partial',
      answer:
        '導入・設定・更新の手順、変更点、既知の制約を公開しています。SBOM（ソフトウェア部品表）は、npm の依存パッケージについて、SPDX と CycloneDX の形式でリリースに付けています。コンテナイメージの OS のパッケージは含みません。',
      remaining: 'OS のパッケージの一覧が必要なときは、構築したイメージから作ります。',
      evidence: ['CHANGELOG.md', 'pnpm-lock.yaml', '.github/workflows/release-assets.yml'],
    },
    {
      id: 'S(3)-1',
      group: '残存する脆弱性の速やかな対処',
      requirement: '継続的な脆弱性調査',
      status: 'partial',
      answer:
        '脆弱性の報告窓口を設けています。公開リポジトリでは、静的解析（CodeQL）と、OpenSSF Scorecard による開発の進め方の点検を続けています。依存ライブラリの既知の脆弱性は、GitHub の通知で確かめます。対応の体制と連絡の計画について、公開している情報はありません。',
      evidence: ['SECURITY.md', '.github/workflows/scorecard.yml', '.github/workflows/codeql.yml'],
    },
    {
      id: 'S(3)-2',
      group: '残存する脆弱性の速やかな対処',
      requirement: '検知した脆弱性への対処',
      status: 'partial',
      answer:
        '報告の受領を 3 営業日以内、最初の評価を 10 営業日以内に返します。修正の期限は、深刻度に応じて決めるため定めていません。',
      evidence: ['SECURITY.md'],
    },
    {
      id: 'S(3)-3',
      group: '残存する脆弱性の速やかな対処',
      requirement: '対処結果を組織のプロセス改善に活用',
      status: 'partial',
      answer:
        '修正には、再発を防ぐテストを合わせて加えることを基本にしています。改善の手順を定めた公開文書はありません。',
      evidence: ['CONTRIBUTING.md', CI],
    },
    {
      id: 'S(4)-1',
      group: '人材・プロセス・技術の整備',
      requirement: '経営層のコミットメントと人員の整備',
      status: 'none',
      answer: '公開している情報はありません。',
      remaining: '必要なときは、契約する事業者に確かめます。',
    },
    {
      id: 'S(4)-2',
      group: '人材・プロセス・技術の整備',
      requirement: '開発ポリシーの確立と法令遵守',
      status: 'partial',
      answer: '開発の進め方、ライセンス、貢献の条件を公開しています。',
      evidence: ['CONTRIBUTING.md', 'CLA.md', 'LICENSE'],
    },
    {
      id: 'S(4)-3',
      group: '人材・プロセス・技術の整備',
      requirement: '運用ポリシーの確立と法令遵守',
      status: 'operator',
      answer: 'KUKAN はソフトウェアで、サイトの運用は含みません。',
      remaining: '運用の方針は、運用する事業者と利用する組織が定めます。',
    },
    {
      id: 'S(4)-4',
      group: '人材・プロセス・技術の整備',
      requirement: '開発・運用基準の策定',
      status: 'partial',
      answer:
        '変更は、プルリクエストと自動検査を通してから取り込みます。開発元による変更は原則として、取り込む前に AI によるコードレビューも行います。別の人による承認は、必須にしていません。運用の基準は、運用する事業者が定めます。',
      evidence: ['CONTRIBUTING.md', CI],
    },
    {
      id: 'S(4)-5',
      group: '人材・プロセス・技術の整備',
      requirement: 'セキュアな開発ツールの整備',
      status: 'done',
      answer:
        '開発に使うツールの版を lockfile などで管理し、検査の設定をソースコードと一緒に公開しています。',
      evidence: ['package.json', 'pnpm-lock.yaml', '.node-version', CI],
    },
    {
      id: 'S(4)-6',
      group: '人材・プロセス・技術の整備',
      requirement: 'セキュアな開発環境の整備',
      status: 'partial',
      answer:
        '開発用のブランチへの変更は、プルリクエストを通します。公開リポジトリでは、GitHub の機能で秘密情報の混入を検査します。開発用の端末の管理について、公開している情報はありません。',
      evidence: ['CONTRIBUTING.md'],
    },
    {
      id: 'S(5)-1',
      group: '関係者間の関係強化',
      requirement: '情報連携のための組織体制',
      status: 'partial',
      answer: '脆弱性の報告窓口と開示の方針を公開しています。',
      evidence: ['SECURITY.md'],
    },
    {
      id: 'S(5)-2',
      group: '関係者間の関係強化',
      requirement: '協力体制の強化',
      status: 'none',
      answer: '公開している情報はありません。',
    },
    {
      id: 'S(6)-1',
      group: '顧客に求められる要求事項',
      requirement: '顧客経営層のリーダーシップによるリスク管理',
      status: 'operator',
      answer: '利用する組織に求められる事項です。',
      remaining: '扱う情報の重要度に応じて、リスクを評価します。',
    },
    {
      id: 'S(6)-2',
      group: '顧客に求められる要求事項',
      requirement: '顧客経営層のリーダーシップによるソフトウェアの調達、運用',
      status: 'operator',
      answer: '利用する組織に求められる事項です。',
      remaining: '更新を続けるための体制と予算を用意します。',
    },
  ],
}

export const CHECKLISTS: Checklist[] = [ipa, sbd, cyberInfra]
