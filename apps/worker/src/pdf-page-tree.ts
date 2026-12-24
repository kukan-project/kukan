import { PDFPageTree, type PDFArray, type PDFDocument } from '@cantoo/pdf-lib'

/**
 * Whether each node that has kids is reached once, as in a tree. To be
 * asked before pdf-lib's `getPages` and `getPageCount`, which walk every path:
 * nodes that share their kids come to a number of pages, and a time, that the
 * file's size does not bound. Throws where pdf-lib would, on a node it cannot
 * read.
 */
export function isPageTree(doc: PDFDocument): boolean {
  const seen = new Set<PDFArray>()
  const nodes = [doc.catalog.Pages()]
  for (let node = nodes.pop(); node; node = nodes.pop()) {
    const kids = node.Kids()
    if (seen.has(kids)) return false
    seen.add(kids)
    for (const ref of kids.asArray()) {
      const kid = doc.context.lookup(ref)
      if (kid instanceof PDFPageTree) nodes.push(kid)
    }
  }
  return true
}
