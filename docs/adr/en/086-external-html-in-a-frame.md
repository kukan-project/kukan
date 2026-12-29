> **Note**: This is a machine-translated version of the original Japanese ADR for reference purposes. The authoritative version is [`jp/086-external-html-in-a-frame.md`](../jp/086-external-html-in-a-frame.md).

# ADR-086: Show an External HTML Resource's Original Page in a Frame, Through a Relay Page, Only Where Its Site Allows It

## Status

**Accepted** — 2026-12-29, implemented

## Context

An uploaded HTML file is drawn in an iframe that runs no scripts. An HTML file at an external URL cannot get its look back that way: its images, styles and scripts are on the other site, and KUKAN holds only the page itself. Showing it as it looks means loading the other site's own page in an iframe, which has three problems.

- **Many sites forbid being framed.** Where `X-Frame-Options` or the CSP's `frame-ancestors` refuses, the frame stays blank, and the browser does not tell the page that it was refused
- **The visit becomes known to the other site.** Merely opening the resource page would hand over the reader's IP address and more
- **The site-wide CSP's `frame-src` cannot take outside hosts.** That directive is what stops a document from being sent out of the iframe that draws Office originals (ADR-065 decision 2). Allowing `https:` would remove that protection

## Decision

### 1. The worker judges from the response headers whether a page may be framed, and records it

The worker judges both when it fetches the file (Fetch) and in the periodic check of external URLs (HEAD), and writes `framable` in `resource.health_check_state`. Because the periodic check writes it too, resources already registered get a verdict without being reprocessed. A change of URL clears it along with the other results of the check.

A page may be framed only when all of these hold.

- The last URL, after redirects, is `https:` (browsers block an `http:` page inside an `https:` one)
- It is HTML and carries no `Content-Disposition: attachment`
- `frame-ancestors`, where present, allows `*`; where absent, there is no `X-Frame-Options`

A site that names the origins it allows is taken as refusing, since KUKAN is unlikely to be among them.

### 2. Put a relay page in between, and leave the site-wide CSP as it is

`GET /api/v1/resources/:id/original-page` returns a small HTML page that does nothing but load the registered URL in an iframe. This path is already within today's `frame-src`. The relay page has a CSP of its own (`default-src 'none'; frame-src https:; frame-ancestors 'self'` and so on), and only inside it can an outside page be loaded.

All the relay page takes from the request is the resource's ID; the URL it opens is the one in the database. Even if the Office document's iframe were hijacked and moved to the relay page, it could not carry the document's content out in a URL.

With an outside page somewhere in the tab, an Office document's iframe in the same tab can hand it the document through `postMessage`, which neither the sandbox nor the CSP stops. The two are therefore kept from running at the same time.

- An Office document's iframe is of another origin, so if it moves itself to the relay page it gets a redirect to the original URL, as described next, and the site-wide `frame-src` stops that
- While the original page is displayed, the hidden Office document's iframe (ADR-065 decision 3 keeps one) is ended. The original page's own iframe is removed when hidden

The relay page is returned only to an iframe that a page of KUKAN opened (`Sec-Fetch-Site: same-origin` and `Sec-Fetch-Dest: iframe`). Any other request is redirected to the original URL, which also keeps another site's content from being shown under KUKAN's address when the relay page is opened directly in a tab.

### 3. Open on "Web view" where it can be shown, and load it once the preview is in sight

A reader who opens an external HTML link wants the page, not its source. Where the site allows it, the preview opens on "Web view", and the text KUKAN fetched is under "Original (HTML)".

The other site is contacted when the frame comes into sight. It does not learn of a reader who saw only the top of the page. Once the frame is in sight it does, with nothing pressed. The same goes for a dataset's page, which shows the preview of its first resource. The view names the other site's host, says the page is loaded directly from it, and has a link that opens the page in a new tab. No `Referer` is sent.

Where the site does not allow framing, "Web view" is not offered; the view says the page cannot be shown and has a link that opens it in a new tab.

### 4. Let the framed page behave as it does on its own site

The `sandbox` allows scripts, its own origin, forms, new tabs and downloads. The other page runs in its own origin and cannot reach KUKAN's cookies or API. It may not move the whole tab to another page, nor open dialogs.

### Alternatives not taken

- **Add outside hosts to `frame-src`**: removes the protection of Office documents
- **Load nothing until "Web view" is pressed**: the visit reaches the other site only when pressed, but the first thing seen is HTML source, and for many readers the way to the page is hard to find
- **Have KUKAN fetch the images and styles too and rebuild the page**: this makes a copy of the other site, and cannot rebuild a page drawn by scripts

## Consequences

- HTML on a site that allows it can be seen within KUKAN as it originally looks
- If the other site changes its settings after the verdict, the view opened first may be a blank frame until the next check (every 24 hours by default). A page that refuses frames by script is the same. Either can be seen through the link that opens a new tab, or as "Original (HTML)"
- Where the other page embeds social buttons and the like, their providers learn of the visit too, once the frame is in sight
- A KUKAN site served over `http:` does not offer "Web view", since browsers do not send `Sec-Fetch-Site` and the like to it (localhost aside)
- A site whose redirects go back from `https:` to `http:` gets no verdict, since fetching the file refuses that, and cannot be shown

## Related

- ADR-065: Office originals (decision 2 has the reason for `frame-src`)
- ADR-071: CSP
