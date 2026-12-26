import JSZip from 'jszip'

export interface Sheet {
  name: string
  /** Column widths in characters */
  widths: number[]
  rows: string[][]
  /** The first row is a header: filled, frozen, filterable and repeated in print */
  headerRow?: boolean
  /** The first row is the document's title */
  titleRow?: boolean
}

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006'
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

const escape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// Cell styles, by index into cellXfs below
const BODY = 0
const HEADER = 1
const TITLE = 2

const STYLES = `${XML}<styleSheet xmlns="${MAIN}"><fonts count="3"><font><sz val="10"/><name val="Yu Gothic"/></font><font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Yu Gothic"/></font><font><b/><sz val="14"/><name val="Yu Gothic"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F4E8C"/></patternFill></fill></fills><borders count="2"><border/><border><left style="thin"><color rgb="FFBFBFBF"/></left><right style="thin"><color rgb="FFBFBFBF"/></right><top style="thin"><color rgb="FFBFBFBF"/></top><bottom style="thin"><color rgb="FFBFBFBF"/></bottom></border></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="3"><xf fontId="0" borderId="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf fontId="1" fillId="2" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf fontId="2" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`

const column = (i: number) => String.fromCharCode(65 + i)

/** Lines a cell wraps to: a Japanese character is about two of the width's units */
function lines(text: string, width: number): number {
  return text.split('\n').reduce((sum, line) => {
    const units = [...line].reduce((n, c) => n + (c.charCodeAt(0) > 0xff ? 2 : 1), 0)
    return sum + Math.max(1, Math.ceil(units / (width - 2)))
  }, 0)
}

function sheetXml(sheet: Sheet): string {
  const last = `${column(sheet.widths.length - 1)}${sheet.rows.length}`
  const rows = sheet.rows.map((cells, r) => {
    const style = r > 0 ? BODY : sheet.headerRow ? HEADER : sheet.titleRow ? TITLE : BODY
    // Written out because a viewer other than Excel does not fit rows to wrapped text
    const height =
      style === TITLE ? 24 : 5 + 15 * Math.max(...cells.map((c, i) => lines(c, sheet.widths[i])))
    const xml = cells.map(
      (c, i) =>
        `<c r="${column(i)}${r + 1}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escape(c)}</t></is></c>`
    )
    return `<row r="${r + 1}" ht="${height}" customHeight="1">${xml.join('')}</row>`
  })
  const pane = sheet.headerRow
    ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
    : ''
  const cols = sheet.widths.map(
    (w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`
  )
  return `${XML}<worksheet xmlns="${MAIN}"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><sheetViews><sheetView workbookViewId="0">${pane}</sheetView></sheetViews><cols>${cols.join('')}</cols><sheetData>${rows.join('')}</sheetData>${sheet.headerRow ? `<autoFilter ref="A1:${last}"/>` : ''}<pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/></worksheet>`
}

/** A small text-only workbook. Enough for the checklists, without a spreadsheet library. */
export async function buildXlsx(sheets: Sheet[]): Promise<Uint8Array> {
  const zip = new JSZip()
  const type = 'application/vnd.openxmlformats-officedocument.spreadsheetml'
  zip.file(
    '[Content_Types].xml',
    `${XML}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${type}.worksheet+xml"/>`).join('')}</Types>`
  )
  zip.file(
    '_rels/.rels',
    `${XML}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`
  )
  const names = sheets.map((s, i) =>
    s.headerRow
      ? `<definedName name="_xlnm.Print_Titles" localSheetId="${i}">'${escape(s.name)}'!$1:$1</definedName>`
      : ''
  )
  zip.file(
    'xl/workbook.xml',
    `${XML}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets>${sheets.map((s, i) => `<sheet name="${escape(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets><definedNames>${names.join('')}</definedNames></workbook>`
  )
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `${XML}<Relationships xmlns="${PACKAGE}/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
  )
  zip.file('xl/styles.xml', STYLES)
  sheets.forEach((s, i) => zip.file(`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s)))
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}
