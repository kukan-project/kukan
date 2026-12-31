/**
 * KUKAN Worker — Configuration constants
 */

import { QUERY_PROCESS_BASE_MB, duckdbSlotRssMb } from '@kukan/api/config'
import { UPLOAD_WRITE_WINDOW_MS } from '@kukan/api/services/pipeline/storage-pointer'

/** Maximum file size for external URL fetches (100 MB) */
export const MAX_FETCH_SIZE = 100 * 1024 * 1024

/**
 * How large a redirect's own body may claim to be.
 *
 * {@link MAX_FETCH_SIZE} guards the response the caller keeps; a hop's body is
 * thrown away, so nothing was checking it and each one arrived in full until
 * the cancel landed. A 3xx carries a courtesy page at most — "Moved", with a
 * link — so anything approaching this is not a redirect being served, and
 * generous is the point: the bound has to be obviously above every honest use
 * before it is worth refusing on.
 */
export const MAX_REDIRECT_BODY = 256 * 1024

/** Timeout for fetching external URLs (30 s) */
export const FETCH_TIMEOUT_MS = 30_000

/**
 * How long name resolution may take before the fetch it belongs to gives up.
 *
 * c-ares doubles the timeout per try, so these two are a budget of roughly
 * `DNS_TIMEOUT_MS * (2^DNS_TRIES - 1)` — about six seconds. Kept here beside the
 * timeouts it has to stay under rather than beside the resolver that applies it:
 * six seconds only makes sense against {@link FETCH_TIMEOUT_MS} and
 * {@link HEALTH_CHECK_TIMEOUT_MS}, and a budget that outlives them turns a slow
 * name into a fetch that reports nothing rather than a failure.
 *
 * Left to itself c-ares is far more patient than the `getaddrinfo` it replaced:
 * measured against a real resolver, `.` took 25.8 s to give up where
 * `dns.lookup` took 10.0 s — and `http://./x` parses, so a resource URL can ask
 * for exactly that.
 */
export const DNS_TIMEOUT_MS = 2_000
export const DNS_TRIES = 2

/**
 * How long a name's addresses are reused before asking again.
 *
 * The link health check is the reason there is one. It reads a batch of
 * {@link HEALTH_CHECK_BATCH_SIZE} resource URLs that resolve to far fewer
 * hosts — measured at 458 URLs across 34 — so without this it asks the same
 * question about ten times per host, every five minutes, and the answers are
 * someone else's servers to give.
 *
 * No longer longer than a batch: once {@link HEALTH_CHECK_PER_HOST_INTERVAL_MS}
 * paces the requests, a crowded host takes minutes rather than the six seconds
 * this was sized against, so its name is asked again a few times on the way
 * through. Still a few rather than once per URL, which is what this is for, and
 * still short enough that a host which moves between runs is followed.
 *
 * Zero would not mean "do not cache": `lru-cache` reads it as no expiry at all,
 * which is a name pinned for the life of the process.
 */
export const DNS_CACHE_TTL_MS = 60_000

/**
 * How many names are held at once.
 *
 * Above the 34 distinct hosts a batch was measured to reach, with room for the
 * pipeline's own fetches alongside it — below that the entries evict each other
 * and the caching stops happening.
 */
export const RESOLUTION_CACHE_MAX = 256

/**
 * How many addresses are kept for one name.
 *
 * `net.connect` races the first few and never looks at the rest, so this costs
 * nothing real — and without it a hostile nameserver's answer is held for the
 * whole TTL: five thousand A records measured at 5 MB, times however many names
 * the attacker registers.
 */
export const MAX_ADDRESSES_PER_NAME = 16

/** Maximum number of columns a table preview may have, whatever read it (CSV/TSV, JSON records) */
export const MAX_TABLE_COLUMNS = 500

/**
 * Longest a table's column names may be together, in UTF-8, for the file to be
 * read as a table: `MAX_TABLE_COLUMNS` columns of about 170 Japanese characters.
 * The names go into the schema every version keeps and every reader of it loads,
 * and into the search document. No bound on one name: a CSV without headings is
 * read with its first record as them, whatever text that holds.
 */
export const MAX_COLUMN_NAMES_BYTES = 256 * 1024

/**
 * Largest JSON file that is one object an interpretation reads (ADR-063
 * extension): a GeoJSON FeatureCollection, or records under a single key. The
 * reader holds such a file whole while it reads it, where a top-level array is
 * read a record at a time under `MAX_PARQUET_SOURCE_SIZE`. Measured: a 26MB
 * FeatureCollection of 13,000 features read under the 512MB cap, a 76MB one of
 * 79,000 needed 1GB. Also the bound on one record of an array.
 */
export const MAX_JSON_OBJECT_SIZE = 32 * 1024 * 1024

/**
 * How deep a JSON file's arrays and objects may nest for an interpretation to
 * read it. Records are shallow: a GeoJSON MultiPolygon's coordinates sit 8
 * deep in a FeatureCollection, nested records a few levels more. DuckDB is not:
 * a thousand levels cost it minutes and gigabytes, a few thousand more its own
 * out-of-memory, and past that its stack. A file deeper than this is no table,
 * and is refused before DuckDB reads it.
 */
export const MAX_JSON_DEPTH = 64

/**
 * Rows examined at the end of a CSV when looking for footer rows (合計, 注 …).
 * A footer has to run to the bottom of the file to be one, so only the tail can
 * qualify — and reading the whole table back to check would cost more than the
 * interpretation itself.
 */
export const CSV_FOOTER_SCAN_ROWS = 100

/**
 * Bounds on the DuckDB instance that interprets a CSV (ADR-046). Well under the
 * task's memory so the rest of the run keeps its headroom: DuckDB spills to disk
 * rather than failing when a file needs more, and the read itself streams.
 */
export const INTERPRET_MEMORY_LIMIT_MB = 512
export const INTERPRET_THREADS = 2

/**
 * What that instance may spill. DuckDB's default is 90% of the free disk, which
 * on a task is the 20 GiB Fargate gives when the task asks for none (the stack
 * does not) — shared with the image, the jobs' downloads, Parquet outputs and
 * version files. Interpretations run one at a time in the heavy process, from a
 * source of at most `MAX_PARQUET_SOURCE_SIZE`, so this is forty times the
 * largest file: a table that needs more is not one to keep reading. Hitting it
 * settles the version as `out-of-memory`, like the memory bound.
 */
export const INTERPRET_MAX_SPILL_BYTES = 4 * 1024 ** 3

/**
 * The anonymous memory at which the parent kills the heavy process mid-request
 * (ADR-059) where the container has room for it: an interpretation's DuckDB at
 * its cap, by the rule the web's resource queries measured in RSS, on top of
 * their process's base — an upper bound, since RSS also counts the mapped
 * files. Borrowed: the heavy process also loads the document parsers, and its
 * own base is not measured yet (ADR-059 remaining issue 1).
 */
export const HEAVY_PROCESS_MB = duckdbSlotRssMb(INTERPRET_MEMORY_LIMIT_MB) + QUERY_PROCESS_BASE_MB

/**
 * What the heavy process leaves the worker of the container: the worker
 * measured at about 250 MB (ADR-059), and room for its other jobs. The process's
 * budget is the smaller of {@link HEAVY_PROCESS_MB} and the rest, so on a
 * small task its own bound, which holds the request to blame, is the one it
 * meets — not the container's, which the worker's jobs share in.
 */
export const HEAVY_PARENT_RESERVE_MB = 300

/**
 * How close to its limit, in anonymous memory, the container may get while the
 * heavy process works before it is killed. Twice the web's: the worker goes on
 * fetching and indexing for its other jobs between two reads.
 */
export const HEAVY_HEADROOM_MB = 64

/**
 * How far under its budget the heavy process's V8 heap is capped
 * (`--max-old-space-size`): what its anonymous memory holds besides the heap.
 */
export const HEAVY_HEAP_SLACK_MB = 100

/** How often the parent reads the heavy process's memory during a request (ms). */
export const HEAVY_POLL_MS = 100

/**
 * The anonymous memory past which the heavy process is stopped once a request
 * is done, and started afresh for the next. A process keeps what its largest
 * request took — measured, 377 MB after a 50 MB CSV, unchanged by the smaller
 * ones after it — and reuses it rather than adding to it, so this bounds what
 * an idle process holds, not what the next request costs. A restart costs 1.2–
 * 1.8 s on 0.25 vCPU, loading included, which is what makes this not lower.
 */
export const HEAVY_RESTART_MB = 400

/**
 * How long the heavy process waits for a request before it is stopped, giving
 * back what loading it took (ADR-059 §3). Long enough that a run of resources
 * shares one process.
 */
export const HEAVY_IDLE_MS = 60_000

/**
 * How often the parent checks, while the heavy process works, that the run it
 * works for still holds its resource (ADR-044): a run that has lost it has no
 * use for the answer.
 */
export const HEAVY_CLAIM_POLL_MS = 5_000

/**
 * How long one heavy request may run before the process is killed and the
 * request recorded as timed out (ADR-059 §3). Memory alone does not bound it:
 * a PDF can keep pdf.js busy for hours within its budget, and every heavy
 * request and lake ingest on the worker waits behind it. Far above what real
 * files take, so only content that stalls the parser meets it.
 */
export const HEAVY_EXTRACT_TIMEOUT_MS = 10 * 60_000
export const HEAVY_INTERPRET_TIMEOUT_MS = 15 * 60_000
/**
 * The abstract's PDF read (page count and cut) and image downscale (ADR-053):
 * seconds for any file inside their limits — 16 MB of PDF, 50M pixels — and
 * the abstract is best-effort, so a file that needs more is not worth the
 * queue behind it.
 */
export const HEAVY_SUMMARY_TIMEOUT_MS = 2 * 60_000

/**
 * How many columns one per-column statistics query covers (ADR-046).
 *
 * The bound above is on data, and the statistics pass does not spend it on
 * data: `count(DISTINCT ...)` costs DuckDB a hash table per aggregate, ~2.6MB
 * taken up front whatever the row count. Asking for every column at once
 * therefore fails on width alone — a 14KB, 21-row, 253-column CSV exhausted the
 * limit after 189 of them, and no amount of memory headroom fixes the shape,
 * only moves where it breaks. Batching pays the aggregate cost per batch.
 *
 * 32 keeps a batch under 100MB with room to spare. The extra round trips are
 * not the cost they look like: the table is already materialized, and the whole
 * 253-column pass measured 99ms this way.
 */
export const STATS_COLUMNS_PER_QUERY = 32

/**
 * Line numbers kept on the schema for rows `read_csv` refused (ADR-046).
 *
 * Enough to go and look: one is the ordinary case (a version line at the
 * bottom), and a handful covers a file with a few broken rows, which is what
 * someone would fix by hand. Beyond that the count says how big the problem is
 * and the list stops — the schema is a row in a database, and a file can be
 * wrong this way from end to end.
 */
export const DROPPED_LINE_SAMPLE = 20

/**
 * What makes a line the reader refused a sign-off rather than a row (ADR-046).
 *
 * A line that does not split into the table's columns is either a note the
 * publisher signed the file off with, or a row of theirs that did not survive.
 * Which it is cannot be known; `csv-sign-off.ts` argues why,
 * and settles for asking whether the line is *shaped* like a row that lost
 * fields. These two numbers are that shape; a line that has it is still a row
 * when the table has rows like it ({@link BODY_SHAPE_SHARE}).
 *
 * A note carries a sentence or two whatever the table is: it holds at most
 * {@link SIGN_OFF_MAX_CELLS} values. A truncated row usually keeps most of its
 * fields, so the further the line is from the table's width the less it can be
 * one — {@link SIGN_OFF_MIN_MISSING} is how many columns short it has to be
 * before that is worth believing.
 *
 * Both are needed. A count alone lets a two-cell line pass in a three-column
 * table, where losing one field is the ordinary way a row breaks; a distance
 * alone lets ninety cells pass in a hundred-column one. Together they say: a
 * short line in a table far wider than it.
 *
 * **Where they land is a trade-off, not a fact.** A row truncated to three of
 * six columns has this shape and is read as a note; tightening them costs the
 * files this exists for. What the guess dropped is recorded on the schema.
 */
export const SIGN_OFF_MAX_CELLS = 3
export const SIGN_OFF_MIN_MISSING = 3

/**
 * The share of a column's values a cell's shape must pass for the table to
 * vouch for a line shaped like a sign-off (`vouches`): more than half, so one
 * note left mid-table does not vouch for the notes below it, and a column split
 * evenly between numbers and text vouches for neither.
 */
export const BODY_SHAPE_SHARE = 0.5

/** Leading rows scanned for the title lines Japanese spreadsheets put above the header */
export const CSV_TITLE_SCAN_BYTES = 64 * 1024

/** Bytes collected once encoding detection finds its first non-ASCII byte (64 KB) */
export const ENCODING_SAMPLE_SIZE = 64 * 1024

/**
 * Ceiling on how far encoding detection reads looking for a non-ASCII byte (8 MB).
 *
 * A file with none by here is ASCII as far as anything cares — every candidate
 * encoding decodes it the same way. The bound is what keeps this from
 * transferring a 100MB text whole to answer a question it already has.
 */
export const ENCODING_SCAN_LIMIT = 8 * 1024 * 1024

/** Minimum interval between fetches to the same FQDN (5 s) */
export const FETCH_RATE_LIMIT_INTERVAL_S = 5

/**
 * How often a run comes back for a busy redirect target before it fails. The
 * two hosts keep separate lines, so a turn at one says nothing of the other,
 * and the target is the server's to change each time: nothing else ends it.
 * An ordinary run needs several when many hosts redirect to one and the workers
 * are slower than its turns: 14 at most in simulated imports of 2,000.
 */
export const MAX_REDIRECT_WAITS = 20

/**
 * How far apart turns on one host are (6 s): a second over the interval, since
 * a run comes back a little after its turn, and turns an interval apart would
 * collide with the fetch before them about half the time. Also the least a run
 * waits for a busy redirect target, as it must pass its registered host again.
 */
export const FETCH_TURN_SPACING_S = FETCH_RATE_LIMIT_INTERVAL_S + 1

// ── Content Indexing ──

/**
 * Bytes of a table indexed by its contents, when the interpretation made no
 * table of it to profile (ADR-063): its headings and first rows, not the codes
 * and counts that fill the rest.
 */
export const UNPROFILED_TABLE_HEAD_SIZE = 64 * 1024

/**
 * How much of a PDF officeparser reads at once, as the file's bytes over its
 * pages. Read whole, a document's pages leave their fonts and images in the
 * parser's caches: a 52 MB PDF of scans took 1.4 GB of heap for 0.5 MB of
 * text. A range at a time starts afresh each time, and returns the same text.
 *
 * Measured on that PDF and a 25 MB one of 8,000 text pages: pages heavy with
 * images want a few at a time (3 held 120 MB over the start, 21 held 250 MB),
 * pages of plain text many, since every range reads the document again (50 at
 * a time took 1.4 times as long as 200, for no less memory). Around 120 MB is
 * the floor either way — pdf.js reading the file itself.
 */
export const PDF_RANGE_BYTES = 1024 * 1024
export const PDF_RANGE_MIN_PAGES = 3
export const PDF_RANGE_MAX_PAGES = 200

/**
 * How long looking up a PDF's figures and fonts may take, ahead of its text:
 * the pages not reached by then are read without them. A PDF whose pages,
 * forms and fonts share what they name can ask for the same work any number
 * of times; one of 105 MB with 300 MB of drawing in it takes 3 seconds. A
 * tenth of {@link HEAVY_EXTRACT_TIMEOUT_MS}, which leaves the text its time.
 */
export const PDF_FACTS_MAX_MS = 60_000

/**
 * The largest part of an XLSX read for its text, uncompressed: the shared
 * strings are held whole, and a bomb's sheet would stream for as long as it
 * claimed. The limit officeparser applied.
 */
export const XLSX_MAX_PART_BYTES = 512 * 1024 * 1024

/**
 * Bytes all the parts read of one XLSX may expand to, together. A cell with no
 * value adds nothing to the text, so parts of them alone would be read until
 * the heavy process's time limit. The largest real workbook measured came to
 * 99 MB, from 11 MB, and none over 1 MB to more than 9 times its size: at that,
 * a file of the 100 MB upload limit is still within this.
 */
export const XLSX_MAX_EXPANDED_BYTES = 1024 * 1024 * 1024

/**
 * Entries an XLSX may have to be read: a crafted archive of millions would
 * hold that many in memory before a sheet was. officeparser's limit.
 */
export const XLSX_MAX_ENTRIES = 10_000

/**
 * Shared strings an XLSX may have to be read: a cell names one by its index,
 * so all are held while the sheets are read, at four bytes each over their
 * text. A short one is a few bytes of the compressed part: 8 million came
 * from a 1 MB file, and took 10 seconds to read.
 */
export const XLSX_MAX_SHARED_STRINGS = 8 * 1024 * 1024

/**
 * Uncompressed bytes an XLSX may come to for officeparser to read it, where
 * our own reader refused it. officeparser holds each cell as a node of over a
 * kilobyte: 4 MB of cells (224,000) took 380 MB, and under its own limits a
 * 1 MB file ran out of a 1.4 GB heap.
 */
export const XLSX_FALLBACK_MAX_BYTES = 4 * 1024 * 1024

/**
 * XML elements in that fallback (officeparser's own limit is 2 million). Its
 * styles and other parts are not shared strings or sheets, so our reader never
 * bounded them, and officeparser holds each element at about a kilobyte: a
 * million `<a/>` in the styles of a 5.5 KB workbook ran out of a 512 MB heap.
 */
export const XLSX_FALLBACK_MAX_XML_ELEMENTS = 200_000

/**
 * UTF-8 bytes of text a document may come to. A cell or a slide can name the
 * same text over and over — a shared string, a slide — so a small file can
 * make text thousands of times its size for the index to take. The largest
 * any real file here came to was 68 MB, from a 13 MB workbook.
 */
export const DOCUMENT_TEXT_MAX_BYTES = 256 * 1024 * 1024

/**
 * Bytes a document's text artifact may come to, uncompressed: its lines whole,
 * with the headings, places and figures of every block, which a file can repeat
 * without adding to its text. Twice the text's limit: that 68 MB workbook,
 * with its escaped tabs and row numbers, stays under 200 MB.
 */
export const DOCUMENT_ARTIFACT_MAX_BYTES = 512 * 1024 * 1024

// ── Semantic Search Embedding (ADR-034) ──

/** Maximum characters of the embedding source text — conservative bound for the
 *  8K-token input limit of the provisional models (Titan v2 / bge-m3) */
export const MAX_EMBED_TEXT_LENGTH = 8_000

/**
 * Resources embedded per provider call. The OpenAI and Ollama adapters send
 * `embedBatch`'s whole array as one request, of up to MAX_EMBED_TEXT_LENGTH
 * per text — unbounded, a catalog-wide mark is a payload no retry can ever get
 * through. Each batch is written back, its marks cleared, before the next.
 */
export const EMBED_BATCH_SIZE = 32

/**
 * Batches one embed job builds before handing the rest to a job of its own.
 * A catalog-wide mark — a model change, a regenerate — is thousands of
 * resources: in one job, it would hold one of the worker's loops for all of
 * them, and the runs queued behind it would wait.
 */
export const EMBED_JOB_MAX_BATCHES = 8

/**
 * How long one batch's embed request may take before it is abandoned. A
 * runaway ceiling, not a service level: a local model on a CPU is the slow
 * case, and a request that never answers would otherwise hold the worker —
 * which, on a single-task site, is every job behind it (ADR-058 §5).
 */
export const EMBED_TIMEOUT_MS = 300_000

/**
 * Characters of MAX_EMBED_TEXT_LENGTH held for the resource's own text
 * (section, name, description, abstract) before the package's title and tags
 * take theirs. Neither title nor tags is bounded by the API, so without a
 * reserve a long enough package head leaves every resource of the package with
 * the same text and the same vector — the failure ADR-054 exists to remove.
 * Two thousand holds a name, an abstract and the head of a description.
 */
export const EMBED_RESOURCE_RESERVE_CHARS = 2_000

// ── Health Check ──

/** Number of resources to check per cron tick */
export const HEALTH_CHECK_BATCH_SIZE = 200

/** Maximum concurrent HEAD requests */
export const HEALTH_CHECK_CONCURRENCY = 10

/** Timeout for HEAD requests (10 s) */
export const HEALTH_CHECK_TIMEOUT_MS = 10_000

/**
 * How many of a batch's checks may be in flight against one host.
 *
 * {@link HEALTH_CHECK_CONCURRENCY} alone counts requests and not who they go
 * to, and a catalog's URLs are not spread evenly across hosts. Measured on a
 * live site: 477 of 481 external URLs were one host, and 305 of them were
 * recorded as dead links answering HTTP 403 — every one of which returned 200
 * when asked on its own, seconds apart. The batch was sending 200 requests to
 * that host in 3.4 seconds. On a second catalog, 452 URLs over 32 hosts, the
 * median host had 4 and the largest had 222; read in staleness order the first
 * 200 rows were 35% one host and 66% three.
 *
 * It also bounds what one unresponsive host can take from the batch. A host
 * that accepts connections and answers nothing holds a slot for
 * {@link HEALTH_CHECK_TIMEOUT_MS}; without this it can hold every slot, and the
 * URL is one any user can register.
 */
export const HEALTH_CHECK_PER_HOST_CONCURRENCY = 2

/**
 * The shortest gap between two of a batch's requests to one host.
 *
 * The concurrency cap above is not a rate: at the 170ms per request a batch was
 * measured at, two in flight is still around twelve requests a second to one
 * server. This is what makes it one.
 *
 * Two seconds rather than one, because one was measured against the same host
 * and still refused. Paced at a second, 121 of that batch's first 165 URLs were
 * served and the rest were not; the 305 that followed over the next ten minutes
 * were refused outright and written down as dead links, as they had been every
 * day before the pacing existed. The host states what it expects in
 * `robots.txt`: its server is configured at 1r/s, and the crawlers it names by
 * hand are asked for a two-second delay — the slower of the two. The checker
 * names itself (`user-agent.ts`), so an operator can put it in that group, and
 * it keeps to the group's delay before being asked to. Sitting exactly on a
 * limit also leaves nothing for the jitter either side.
 *
 * Affordable because the work is nothing like the budget: a day's staleness
 * window against a five-minute tick is 288 chances to check a few hundred URLs.
 * What it costs is that a batch whose rows are one host no longer fits inside
 * {@link HEALTH_CHECK_BATCH_BUDGET_MS} — two hundred rows want four hundred
 * seconds — so its tail is deferred rather than checked. Deferred rows keep the
 * `healthCheckedAt` they arrived with and the batch is read in that order, so
 * they are the front of the next tick rather than a set that starves. A row
 * asked without reaching a verdict goes behind them (`lastNoVerdictAt`).
 *
 * Not the pipeline's {@link FETCH_RATE_LIMIT_INTERVAL_S}, which is a row in the
 * database and holds across every process where this holds only within the
 * batch that made it. Sharing that row would put health checks and real fetches
 * in one 5s-per-host queue, where a large catalog's checks would crowd out the
 * fetches a user is waiting on.
 *
 * Which is the bound this does not have: the worker runs as more than one task
 * and each has a scheduler of its own, so the rate a host sees is this one
 * multiplied by however many are up. Ticks are not divided between them either
 * — that is a batch a task claims, and there is no claim yet.
 */
export const HEALTH_CHECK_PER_HOST_INTERVAL_MS = 2_000

/**
 * How long a batch may go on starting checks.
 *
 * The bounds above are per host, and a host that answers nothing turns its own
 * share into `ceil(n / concurrency) * timeout` — a thousand seconds for the
 * largest host measured.
 *
 * Inside the default five-minute tick, so a batch that spends the whole of it
 * still ends before the next would begin. `HEALTH_CHECK_CRON` can be set
 * tighter, and nothing checks the two against each other: overlap is refused
 * rather than queued (croner's `protect`), so a tick shorter than this budget
 * silently costs every tick it overlaps — which is why the
 * budget bounds the *turn* a row waits for rather than the wait itself. Tested
 * after the wait, every row the budget rejects would still cost an interval to
 * reject, and the batch would run past the tick precisely when it is behind.
 */
export const HEALTH_CHECK_BATCH_BUDGET_MS = 240_000

/**
 * How long a job waits before trying a resource someone else is holding.
 * Long enough that a run is not spun on, short enough that a replacement that
 * arrived mid-run is not left waiting out the whole staleness window.
 */
export const CLAIM_RETRY_DELAY_S = 30

/**
 * How long a dead job is kept for an administrator to retry or delete
 * (ADR-058). Long enough to span a holiday; past it, a job nobody acted on is
 * one nobody will.
 */
export const DEAD_JOB_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/**
 * How long a sign-in rate-limit counter is kept after its last request. Better
 * Auth's longest window is a minute; past an hour, no window counts it.
 */
export const RATE_LIMIT_RETENTION_MS = 60 * 60 * 1000

/** How often orphaned objects are swept (ADR-043); matches the retention. */
export const ORPHAN_CLEANUP_CRON = '17 * * * *'

/** How often what has been in the trash past its days is purged (ADR-082) */
export const TRASH_EXPIRY_CRON = '27 * * * *'

/**
 * How long a local catalog copy is left alone before the worker's start
 * removes it as one a killed process left (ADR-067 §2). A copy in use is
 * touched on every commit to it; the age spares one another process on the
 * same host — the web, in development — has open.
 */
export const LAKE_CATALOG_COPY_STALE_MS = 60 * 60 * 1000

/** How long a temporary directory of the worker's is left alone before its start removes it (`removeStaleWorkerTemp`). */
export const WORKER_TEMP_STALE_MS = 60 * 60 * 1000

/**
 * How long a maintenance job that walks the whole catalog may hold its job:
 * past the queue's own 90 minutes another worker would take it and run all of
 * it again beside the first.
 */
export const LONG_JOB_MAX_HOLD_MS = 12 * 60 * 60 * 1000

/**
 * How often versions that never reached DuckLake are swept back in (ADR-043
 * layer 2). Offset from the orphan sweep so the two do not contend for the
 * catalog, and hourly because it only catches what the queue dropped — the
 * normal path enqueues a retry immediately. The lease each hand-out takes
 * (`LAKE_INGEST_LEASE_MS`, in the API package) is sized against this interval:
 * shorter than it, or a sweep skips a version still on lease.
 */
export const LAKE_INGEST_SWEEP_CRON = '37 * * * *'

/**
 * Re-queue the search documents whose sync was never heard (ADR-053 §9.3).
 *
 * Off the hour like the others, and off *them*: three sweeps landing together
 * would contend for the same worker on the same minute.
 */
export const RESOURCE_DOC_SWEEP_CRON = '47 * * * *'

/** Re-queue the vectors whose embed was never heard (ADR-054); off the others, as above */
export const RESOURCE_EMBED_SWEEP_CRON = '52 * * * *'

/**
 * Index again, or remove, the content documents a failed write left disagreeing
 * with their rows; off the others, as above
 */
export const CONTENT_INDEX_SWEEP_CRON = '57 * * * *'

/**
 * When the mark sweeps run once after the worker starts. Long enough for a
 * rolling deploy to have stopped the previous version's tasks, which would
 * take a job of a type they do not know and delete it.
 */
export const START_SWEEP_DELAY_MS = 10 * 60_000

/**
 * How long an upload URL's object is kept before the sweep reclaims it. Bounds
 * a slow client rather than an in-flight read, so far longer than the orphan
 * retention: reclaiming an upload still in progress would break it. The window
 * the API gives the same URL once the row has let go of its object.
 */
export const PENDING_UPLOAD_TTL_MS = UPLOAD_WRITE_WINDOW_MS

/**
 * Keys deleted per sweep; the rest wait for the next one. A pipeline run parks
 * up to two objects (live content, preview), so this has to stay well above
 * the runs an hour the deployment does or the backlog never drains.
 */
export const ORPHAN_CLEANUP_BATCH_SIZE = 5000

/**
 * Resource bounds for the worker's DuckLake instance (ADR-043 layer 2), which
 * every session in the process shares — ingest, the heaviest, and the purges,
 * reclaims and sweeps beside it. Unset, DuckDB takes ~80% of container memory
 * and one thread per core, so a few concurrent ingests on a small task would
 * be an OOM kill rather than a slow ingest.
 */
export const LAKE_MEMORY_LIMIT_MB = 512
export const LAKE_THREADS = 2

// ── Resource abstracts (ADR-053) ──

/** Output cap for one abstract. 3–4 sentences measured 200–430 characters;
 *  this is the runaway ceiling, not the length control — the prompt is that,
 *  and cutting on tokens ends a sentence mid-way. */
export const SUMMARY_MAX_TOKENS = 700
/** One completion measured 3–11s; the ceiling covers a slow original. */
export const SUMMARY_TIMEOUT_MS = 120_000
/** Pixels an over-limit image may claim before it is downscaled in the heavy
 *  process. sharp's default (~268M) is about 1GB of RGBA for one PNG. */
export const SUMMARY_IMAGE_MAX_INPUT_PIXELS = 50_000_000
/** Bytes of the extracted-text artifact used as material. Matches the suggest
 *  read budget: the same head, read for the same purpose. */
export const SUMMARY_TEXT_HEAD_BYTES = 16 * 1024

// ── Embedded file metadata (ADR-081) ──

/** ExifTool measured 0.1–0.2s a file, and 3–4s for a PDF under AES-256. */
export const EXIFTOOL_TIMEOUT_MS = 30_000
/** Address space ExifTool may take, in KB. It measured 20–40 MB resident. */
export const EXIFTOOL_MAX_MEMORY_KB = 256 * 1024
/** Output past which a file is given up on. A photograph's is some 10 KB. */
export const EXIFTOOL_MAX_OUTPUT_BYTES = 8 * 1024 * 1024
/** What is kept of a file's metadata, which is a row in the database: fields
 *  in all, characters of one value, and characters in all. */
export const FILE_METADATA_MAX_FIELDS = 1_000
export const FILE_METADATA_MAX_VALUE_CHARS = 2_000
export const FILE_METADATA_MAX_CHARS = 200_000
/** Bytes, uncompressed, of the part an Office file keeps its custom properties in. */
export const FILE_METADATA_MAX_PART_BYTES = 1024 * 1024
/** Reading a legacy Office or Ichitaro file's properties, the file whole, or an
 *  Office file's custom properties. */
export const HEAVY_PROPERTIES_TIMEOUT_MS = 60_000

/** The gaps between asking a scanner for an answer it does not have yet (ADR-088): doubling, within these */
export const SCAN_RECHECK_MIN_S = 3
export const SCAN_RECHECK_MAX_S = 5 * 60

/** How long connecting to clamd may take; a host that drops the packets never refuses. */
export const CLAMAV_CONNECT_TIMEOUT_MS = 10_000

/** How long clamd may be silent. Past its own MaxScanTime (10 minutes in compose.yml). */
export const CLAMAV_TIMEOUT_MS = 11 * 60_000

/** How long a file may go without a result from GuardDuty before a scan is asked for */
export const GUARDDUTY_ASK_AFTER_S = 60

/** For GuardDuty to take that request in; it answers before it scans */
export const GUARDDUTY_REQUEST_TIMEOUT_MS = 30_000

// ── Webhook (ADR-089) ──

/** For the receiver to answer in; it is told to take the event and work later */
export const WEBHOOK_TIMEOUT_MS = 10_000
