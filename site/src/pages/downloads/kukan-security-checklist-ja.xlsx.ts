import type { APIRoute } from 'astro'
import { CHECKLISTS, REVIEW, STATUSES } from '../../data/security-checklist-ja'
import { buildXlsx } from '../../lib/xlsx'

/** The filled-in checklists as an Excel file, built with the site from the same data as its tables */
export const GET: APIRoute = async () => {
  const about = [
    ['KUKAN セキュリティチェックシート', ''],
    ['対象の版', `KUKAN v${REVIEW.version}`],
    ['確認日', REVIEW.date],
    ['文書の版', REVIEW.edition],
    ['発行', 'インフォ・ラウンジ株式会社'],
    ['説明の本文', 'https://kukan.dev/ja/security/'],
    [
      '根拠の場所',
      `https://github.com/kukan-project/kukan/tree/v${REVIEW.version} からの位置です。`,
    ],
    [
      '注意',
      'KUKAN のソフトウェアと標準の構成についての自己点検の結果です。第三者による認証や監査の結果ではありません。個々のサイトの設定と運用は含みません。',
    ],
    ['', ''],
    ['状態', '意味'],
    ['対応', '標準で備えています。設定は要りません。'],
    ['一部対応', '備えていますが、満たさない部分があります。'],
    ['設定で対応', '機能はあります。環境に合わせた設定や準備が要ります。'],
    ['運用者の責任', 'ソフトウェアの範囲の外で、構築・運用・利用する側が行います。'],
    ['未対応', '機能や公開している情報がありません。'],
    ['対象外', '当てはまる機能や機器がありません。'],
    ['', ''],
    ['シート', '出典と前提'],
    ...CHECKLISTS.map((c) => [
      c.sheet,
      `${c.publisher}${c.title}（${c.edition}） ${c.url}\n${c.note}`,
    ]),
  ]

  const body = await buildXlsx([
    { name: 'はじめに', widths: [24, 100], rows: about, titleRow: true },
    ...CHECKLISTS.map((c) => ({
      name: c.sheet,
      widths: [13, 26, 38, 14, 62, 46, 46],
      headerRow: true,
      rows: [
        ['項番', '分類', '項目', '状態', 'KUKAN の状況', '残る作業', '根拠（リポジトリ内の場所）'],
        ...c.items.map((i) => [
          i.id,
          i.group,
          i.requirement,
          STATUSES[i.status],
          i.answer,
          i.remaining ?? '',
          (i.evidence ?? []).join('\n'),
        ]),
      ],
    })),
  ])
  return new Response(new Uint8Array(body), {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    },
  })
}
