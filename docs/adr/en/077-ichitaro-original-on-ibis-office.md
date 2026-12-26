> **Note**: This is a machine-translated version of the original Japanese ADR for reference purposes. The authoritative version is [`jp/077-ichitaro-original-on-ibis-office.md`](../jp/077-ichitaro-original-on-ibis-office.md).

# ADR-077: Ichitaro Originals Are Drawn by ibisOffice Too

## Status

**Accepted** — 2026-12-20, implemented. Supersedes the part of ADR-051 decision 7 that draws the original
with EZPZ File JTD (showing the extracted text's preview stands).

## Context

Ichitaro (`.jtd` / `.jtt`) originals are drawn in the browser by EZPZ File JTD (Rust compiled to
WebAssembly), under ADR-051 decision 7. Office originals are drawn by ibisOffice under ADR-065, so there
are two ways of drawing an original.

ibisOffice reads Ichitaro since 0.8.10 (2026-11-27), in its Web build too (read-only). Since 0.8.11 it
also reads documents whose text is in a sheet, frames placed by the paper, and text inside layout frames.

24 Ichitaro forms published by Hokkaido, Saitama and Tokushima prefectures were viewed side by side in
0.8.13 and EZPZ.

- Both opened all 24
- ibisOffice draws pages of the paper's size and draws ruled tables without breaks. EZPZ leaves gaps
  between table rows in some documents, and draws no figures, vertical writing, headers or footers
- A document with two or more sheets (7 of the 24) is drawn by ibisOffice as consecutive pages. EZPZ
  switches between them with a sheet list in the preview
- In some documents ibisOffice places a paragraph's indent or alignment unlike the original (in the
  application for extending a construction period, the numbered items are centred and "(発注者) 殿" is
  right-aligned; Ichitaro Viewer and EZPZ align them left). 0.8.12 did the same
- In some documents ibisOffice overlaps table rows so that their text collides (the second sheet of a
  re-examination application)

Both of these were fixed in 0.8.14 (checked on 2026-12-26 by opening the same 24 documents).

On the whole ibisOffice is closer to the original. Where it departs differs from document to document,
so each one found is reported upstream on its own.

## Decision

### 1. Ichitaro originals are drawn by ibisOffice

They are drawn with the same parts as Office originals (ADR-065): the boot page, the sandboxed iframe,
the ceiling on WASM memory (1 GiB), the fetch limit, the check of the leading signature, the crash mark,
and starting when in view are all shared with Office. ibisOffice learns the format from the file name,
so an Ichitaro compound file is passed as `document.jtd` / `document.jtt`.

An Ichitaro compound file, like an Office one (DOC, XLS, PPT), gets no check beyond its size and
signature. The check kept for EZPZ that refused a file whose streams together claim more than the file
holds (`compound-budget.ts`) is removed. Tricks in the structure are caught by the WASM memory ceiling
(ADR-065 decision 3).

### 2. Ichitaro is drawn by ibisOffice even on sites that chose Office Online Viewer

On a site whose `officePreviewViewer` is `office-online`, Ichitaro is still drawn by ibisOffice. Office
Online Viewer does not read Ichitaro, so the setting applies to Office formats only.

### 3. EZPZ File JTD is removed

The EZPZ parts (`ichitaro-preview.tsx`, `ichitaro-paint.ts`, `ichitaro-viewer.ts`,
`ichitaro-viewer.worker.ts`), the wrapper crate (`apps/web/wasm/ezpzjtd-viewer/`) and the committed
build (`apps/web/public/vendor/ezpzjtd/`) are deleted. The sheet list in the preview and the
"Powered by EZPZ File" attribution go too. Sheets are drawn by ibisOffice as consecutive pages.

Compressed forms (`.jtdc` / `.jttc`) are still not drawn (ADR-051).

## Trade-offs

- **Heavier for a viewer who opens only Ichitaro.** The EZPZ WASM is about 320 KB; ibisOffice's is
  about 91 MB (uncompressed). It is the same file as for Office originals, so once either has been
  opened it comes from the cache
- **WebGPU or WebGL2 is needed.** EZPZ drew on a 2D canvas. In a browser with neither, as with Office,
  the tab says the original could not be drawn and points to the extracted text (ADR-065)
- **Ichitaro's fidelity is left to upstream.** Breakage such as the misplaced indents cannot be fixed in
  KUKAN. Each one found is reported upstream, and KUKAN moves to the version that fixes it. Even where a
  document is drawn wrongly, its text can be read in the extracted text tab
- **Ichitaro documents get Office's viewing chrome (ruler, status bar).** EZPZ drew the pages only

## Consequences

- One way of drawing originals: ibisOffice. Raising a version means comparing one renderer
- No Rust build, and no binary built on a developer's machine committed (the "distribution" of ADR-051
  decision 7). ibisOffice is fetched from the upstream release at build time and checked against its
  SHA-256 (ADR-065 decision 1)

## Related

- ADR-051 (text extraction for Ichitaro; this ADR supersedes the original part of decision 7)
- ADR-065 (Office originals drawn by ibisOffice)
