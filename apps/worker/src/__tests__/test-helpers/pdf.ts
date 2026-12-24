import { PDFDocument, PDFName, PDFPageTree } from '@cantoo/pdf-lib'

/**
 * A PDF whose page tree is none: `levels` nodes, each naming the next twice,
 * the last naming one page — 2^levels pages to a reader that walks every path.
 */
export async function pdfOfSharedNodes(levels: number): Promise<Buffer> {
  const doc = await PDFDocument.create()
  let kid = doc.addPage([200, 200]).ref
  for (let level = 1; level <= levels; level++) {
    const node = PDFPageTree.withContext(doc.context)
    node.set(PDFName.of('Kids'), doc.context.obj([kid, kid]))
    node.set(PDFName.of('Count'), doc.context.obj(2 ** level))
    kid = doc.context.register(node)
  }
  // Saving walks the tree too, unless told not to
  doc.catalog.set(PDFName.of('Pages'), kid)
  return Buffer.from(await doc.save({ useObjectStreams: false, addDefaultPage: false }))
}
