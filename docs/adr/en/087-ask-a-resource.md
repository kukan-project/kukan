> **Note**: This is a machine-translated version of the original Japanese ADR for reference purposes. The authoritative version is [`jp/087-ask-a-resource.md`](../jp/087-ask-a-resource.md).

# ADR-087: Ask a Question of a Resource, Answered Only from SQL Results or Quotations of the Original

## Status

**Accepted** — 2026-12-30, not implemented

What is accepted is the direction and the shape of the design. Numbers such as the daily limits, the length of a question and how many days to keep things are only a guide, and are settled in the implementation issues along with the "Open questions". Builds on ADR-032 (the query layer) and widens the line drawn in decision 2 of ADR-053 (Decision 7).

## Context

Tables can be aggregated with SQL (ADR-032), and documents can be read as text with the page or heading each part came from. But only people with an MCP client can use this. Someone who comes to a catalog page cannot.

The thing to avoid most when answering on a page is presenting a guess as a fact. Much open data comes with no data dictionary. Asked "what does category code 3 mean?", a model makes up a plausible answer from the column names and values.

### What was measured

For 20 published CSV tables, three sets of question, SQL and conclusion were made per table (2026-12-29, with the `jp.` models on Bedrock). The model was given the column information, the data description and the "table quirks": what a program found about the table, such as total rows, empty rows, partial months at the ends of the period, and columns that have values only from some point on.

| Drafts (60 each) | As is | With a fix | Unusable | Of these, misleading | Cost per question |
| ---------------- | ----- | ---------- | -------- | -------------------- | ----------------- |
| Opus 5.5         | 52    | 7          | 1        | 5                    | about 2.9¢        |
| Sonnet 5.5       | 41    | 18         | 1        | 8                    | about 0.8¢        |
| Haiku 5.5        | 20    | 31         | 9        | 12                   | about 0.09¢       |

Most of the misleading drafts have the right figures. They fail to mention that the data description says the service has ended, or answer for a whole prefecture from a table that leaves out one of its cities. A check that only looks for the conclusion's figures in the SQL result flagged 9 of the 25, but caught the real cause in just 1. It also flagged 14 of the 52 Opus drafts that had no problem, mostly because a correct total or count was not itself in the result.

So a separate call was made to judge each draft, comparing the question, SQL, result and conclusion with the data description and the rest. The table below is for the same 140 drafts judged by all three models (19 misleading, 90 with no problem). "Flagged" counts every verdict other than "can be published as is".

| Judge      | Misleading drafts flagged | With the right reason | Good drafts flagged by mistake | Cost per draft |
| ---------- | ------------------------- | --------------------- | ------------------------------ | -------------- |
| Opus 5.5   | 16 / 19                   | 16                    | 17 / 90                        | about 2.3¢     |
| Sonnet 5.5 | 15 / 19                   | 10                    | 49 / 90                        | about 0.9¢     |
| Haiku 5.5  | 16 / 19                   | 11                    | 58 / 90                        | about 0.1¢     |

On the 60 drafts by Opus alone, Opus as the judge flagged 4 of the 5 misleading ones, and 8 of the 52 good ones by mistake. There is no sign that it goes easy on its own drafts, but the numbers are too small to be sure. Among the 23 drafts that all three models passed, 1 was misleading.

| Also measured                                       | Result                                                                                                                      |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Free questions, 5 tables, 30 questions (Haiku 5.5)  | All 30 right with the quirks. 27 without them; the 2 wrong answers added in the total row and counted the population twice  |
| Free questions, 1 newsletter, 12 questions (same)   | All 12 were a right answer or a right refusal. All 16 quotations matched the original, but only 7 had the right page number |
| 14 questions with no answer (part of the two above) | All refused                                                                                                                 |
| 10 English translations                             | No errors in figures or deadlines. Haiku misread names, such as place names, in 4; none were found with Opus                |

When Opus was given only the column information, without the quirks and the data description, 6 of 60 drafts were misleading. Those 60 have only the first grading, so they cannot be compared directly with the table above (in that same first grading, there were 4 with the material given).

**Limits of these figures.** Claude did the grading and also wrote the free questions and their expected answers; no person has checked them. The drafts were graded against the source tables with the model names hidden, but the grader was Opus 5.6, of the same family as the Opus 5.5 that drafted and judged. Everything was run once, so the variation is unknown. Misleading drafts are few, and a difference of a few means nothing. There was one document, and the tables were CSV only. The figures help choose a direction. They are not an accuracy rate to quote to others.

## Decision

### Direction

1. **The audience is residents; the first frequent users are expected to be staff**
2. **Start with prepared questions, and open free questions after that.** The answer is a card for each question, not a chat
3. **AI drafts the prepared questions, and staff check them before they are published.** Staff can add questions too
4. **Documents are covered as well as tables, and free questions are opened for documents too**
5. **On the demo site, people who are not signed in can try it as well**
6. **Whoever deploys the site lists the models it may use, site by site, and the site's administrator chooses from that list.** For a SaaS, that is the SaaS administrator. The defaults are Opus 5.5 for drafting and judging and Haiku 5.5 for free questions. Haiku was agreed on the condition that it is good enough, and the only basis is the 42 questions above (5 tables and 1 newsletter), so the demo site will be used to find out
7. **When the data is updated, a question on a table stays published with its table and chart updated automatically, and the conclusion is removed until staff have checked it.** A question on a document is taken down as a whole and waits for review
8. **For the number of free questions a day, whoever deploys the site sets a maximum, and the site's administrator sets the limit within it**

What follows is the design that gives shape to this direction.

### Decision 1. Answer within one resource, from SQL results or quotations of the original

The URL decides the resource; the model does not choose it. Only the current version is read, and questions about past versions are not answered.

| Basis             | What the card shows                                                                                        |
| ----------------- | ---------------------------------------------------------------------------------------------------------- |
| Table (SQL)       | The conclusion, a table or chart, the conditions of the aggregation, the version used, the SQL (collapsed) |
| Document (quotes) | The conclusion, the quotation with a link to where it is, cautions on conditions and dates, the version    |
| Neither           | That it cannot be answered, what is not written, and where to ask. No guessing                             |

A program checks the basis; the prompt's instructions are not relied on alone.

- **Tables**: if a figure in the conclusion is not in the SQL result, the answer is made again; if it is still missing, only the table is shown, without the conclusion. Totals and counts must be part of the SQL result too, so that correct answers are not flagged. The conclusion is also left out when a limit, such as the number of rows, cut the result short, and the table and chart are marked as showing only part. The same applies when the SQL is run again after an update
- **Figures written into the SQL are not a basis**: SQL that does not read the table, and values not computed from its columns (constants such as `SELECT 123`), are not used for the check even if they appear in the result, and are not shown in the table or chart either. If no result remains, the answer is "cannot be answered". Otherwise the model's guess would become its own basis
- **Documents**: the quotation is checked against the original, and if it is not there the answer is "cannot be answered". Text in columns can come out with consecutive sentences apart, so the check is done in short pieces
- **Where a quotation is** is not written by the model but found by a program from the quoted text. A PDF is given by page and a slide deck by slide. A DOCX has no pages, so it is given by heading. If the same text is in several places, all are shown
- The model is given the table quirks and the data description along with the column information. The meaning of a code value is answered only where the data or its description says it

The checks show only that a figure or quotation exists. They cannot tell whether the conditions of the aggregation fit the question, or whether conditions from another article were joined on. So the SQL and the original can be opened (see Decision 5 for when the malware scan holds the original back), and prepared questions also go through a judgement by AI and a check by a person, in the order in Decision 2.

### Decision 2. Keep prepared questions in the database with their basis, version and review state

What is kept: the question, the conclusion and cautions, the basis (SQL or quotations), the SQL result, the version used, the model that made it, the language, the review state, and who checked it and when. The shape of the tables is decided at implementation.

Prepared questions are checked in this order. **Staff decide what is published; the AI's judgement only helps them review.**

1. **The program's checks** (Decision 1). A draft that fails is made again
2. **A judgement by AI**, in a separate call from the draft, against the data description, the table quirks and the column information
3. **A check by staff**

The judgement is not shown as pass or fail. The review screen lists "points to look at" with the reasons. In the measurements, good drafts were flagged too, and one error got past every model. So a question can be published despite a flag, and having no flag does not remove the check by staff.

- The states are "waiting for review", "published", "published (conclusion waiting for review)" and "not used". An organization's editors and above can review, the same people who can publish a dataset. Publishing and withdrawing go into the audit log (ADR-085), without the text of the question or the answer
- The review screen shows how the answer will look, the conditions, the SQL or quotations, the results of the checks, the points raised by AI and **the data description beside them**. Leaving out "the service has ended" is an error that a reviewer can notice by comparing with the description
- Staff write only the question; AI makes the answer. To change it, they ask in words. A question without a basis cannot be published
- Free questions that could not be answered are kept for staff to see, without recording who asked. The text may still hold something personal, so only editors and above of the organization can see it, and it is deleted after a period (90 days is suggested). The input field says so

### Decision 3. Draft once, when the dataset is published and has been read

- Either can come first, so both publication and reading check whether the two are complete and then queue the job. It is separate from the pipeline, and its failure does not stop the data from being published. Each resource gets one to three questions
- The contents of an unpublished dataset (`draft`) are not sent to AI unless a person asks. Once published, a private one (`private`) is drafted for as well. Both follow the abstracts (ADR-053, decision 5)
- Existing resources are not all drafted at once. Staff start with the ones they choose

### Decision 4. When the version changes, do not show an old answer as the current one

When a table gets a new version, the saved SQL is run again and one of the following happens. No AI is used to decide.

| Result on the new version                                           | Table and chart       | Conclusion         |
| ------------------------------------------------------------------- | --------------------- | ------------------ |
| The result and the table quirks are both the same as before         | Kept                  | Kept               |
| The result or the table quirks changed (**this is the usual case**) | Updated to the result | Waiting for review |
| One of the cases under "taken down as a whole" below                | Taken down            | Taken down         |

The conclusion is not rewritten automatically, because that would publish text no person has checked. While it is missing, the card says which version the table is from and that the explanation is being checked. The cautions stay: without one such as "the service has ended", the table alone would mislead. For that reason, cautions must not contain figures from the result.

**A question is taken down as a whole in only three cases**, where an old table or a wrong total would look like the current answer.

- The SQL does not run, or the result has no rows
- A table quirk that the aggregation depends on changed: total rows or empty rows appeared, the same thing is now listed in several rows, and so on. More rows, more kinds of values or a longer period alone do not count
- The conditions in the SQL have a period written into them, the question does not name that period, and the table's period has grown

If the third case were common, the usual automatic update would rarely apply. So when drafting, the SQL for a question that does not name a period must work out "the latest year" from the table. If a period is written into it, the program's check has the draft made again. If the question names the period, as in "in fiscal 2020", a longer period does not change the answer, and it is not taken down.

When a document gets a new version, the question stays published only if the extracted text is the same as before. Otherwise the whole question waits for review, with the result of checking the quotations. A quotation that is still there is not enough: "applications are closed" can be added while the quoted sentence stays as it was.

When the meaning of a column or the data description changes, the question stays published, and staff are advised to look at it again.

For a question waiting for review, the earlier conclusion is not reused. When staff open the review screen, the conclusion is made again from the current version and checked in the order in Decision 2, so an update costs nothing in AI by itself. If another version arrives while the check is running, its result is not used.

Purging a version (ADR-043) deletes every question that was ever made from it: the question, SQL, quotations, result, conclusion, cautions and translations together, including one carried on to a later version and still published. The question and the conditions in its SQL can also hold values from the file, such as a person's name. Answers kept for reuse, described below, are deleted too where they are of that version.

### Decision 5. Check with the viewer's permissions every time

- Asking a question and returning a saved answer both go through `getByIdWithAccessCheck` first, with the permissions of the person asking. So does reusing an answer. When a published dataset is made private, its saved answers stop being visible too
- The SQL goes through ADR-032's read-only sandbox and concurrency limits as they are. For a document, only that resource's text is read. The entry point that the worker uses for drafts, which does not check permissions, stays out of reach of user requests
- `QueryService` now writes the beginning of the SQL to the log. The SQL of this feature can hold a person's name from the question or the file as a condition, so its text is not logged, only the time taken and the number of rows
- The question, table values, documents and descriptions are all treated as data, and instructions inside them are not followed. Even if the model did follow them, all it can do is read one resource that the person can already see
- Answers must not contain addresses either, and go through the same cleaning as the abstracts (ADR-053, decision 7)
- **When the malware scan (ADR-088) keeps the original from being opened, the card says so.** While the file is being scanned, the card only shows "being scanned" and questions keep working. Answers are made from the table and the extracted text, which ADR-088 does not hold back either
- **While the current version is withheld because it was found infected, prepared questions are not shown and free questions are not accepted.** The answers could not be checked against the original. The same goes for returning a saved answer. The confirmation status is not rewritten: whether serving is stopped is looked up every time. Once a new scan finds no problem, or a sysadmin resumes serving, the questions return to the state they were in, without waiting for staff to confirm them

### Decision 6. Choose the model for each use; have a language setting only for generating questions

**Model.** "Drafting questions" (with their answers and translations), "judging drafts" and "free questions" are chosen separately on the admin screen, only from the list set by whoever deploys the site (direction 6).

- **The list is today's `AI_COMPLETION_MODELS`.** On AWS, each site can override the environment's `bedrock.completionModels` (ADR-041), and each site is granted permission to call only the models on its list. With Docker Compose, it is set by each site's environment variables. Two things are missing
  - When it is not set, the list is Haiku 5.5 alone. A site that uses drafting and judging needs Opus 5.5 added by whoever deploys it. It goes at the end, because the first one is the default for the metadata suggestions
  - On a site without abstracts, the worker is now given neither the list nor permission to call the models. The worker makes the drafts, so this has to change
- **For free questions only, whoever deploys the site can set a narrower list.** Without one, the common list is used. A maximum number of questions does not cap the cost if an expensive model can be chosen. The table below assumes that every model uses the number of tokens that was measured; Opus then costs about 40 times as much as Haiku

| 200 questions a day for 30 days | Questions on a table | Questions on an 11-page document |
| ------------------------------- | -------------------- | -------------------------------- |
| Haiku 5.5                       | about $5             | about $24                        |
| Opus 5.5                        | about $190           | about $970                       |

- Opus is the default for judging because Sonnet and Haiku flagged more than half of the good drafts and more often gave a wrong reason. With too many flags, staff stop reading them. The basis is weak, though: only 5 of the Opus drafts were misleading. Nor can these numbers settle whether to avoid the model that wrote the draft
- **If the model to use is not on the list, it stops and the admin screen says so, rather than silently using another.** This holds both when the default is not on the list to begin with and when a chosen model is dropped later. It works again once an administrator chooses one from the list. For drafting or free questions, that feature is not shown. For judging, the step is skipped and the draft goes straight to staff
- Usage is recorded in `ai_usage` under new purposes

**The intention is to bring the other AI features into the same shape.** This ADR does not change them.

- The metadata suggestions already work almost this way. The difference is that when the chosen model is dropped from the list, the first model is used
- For the abstracts, `AI_SUMMARY_MODEL` both names the model and turns them on. It is an environment variable because the cost grows with the number of resources and falls on whoever deploys the site (ADR-053, decision 10). If the model moves to the admin screen, turning abstracts on has to stay with whoever deploys the site. A separate issue will cover this

**Language.** There is one setting for the language questions are generated in, separate from the abstracts' (`ai-summary-locale`). It starts as Japanese, and staff review in this language. Other languages are machine-translated from answers that have been checked, saved, and marked "machine translation", with the original answer available. When the original changes, they are translated again. Free questions are answered in the language they are asked in. Figures, SQL, column values and quotations stay as in the original in every language.

### Decision 7. Who can ask free questions, and the limits

There are three settings: closed, signed-in users only, and anyone. The default is closed. Only the demo site is set to "anyone" at first; other sites start with signed-in staff.

**The limits on number and size apply whoever can ask.** Where the limit is for each source address, signed-in users are counted by user.

- There are daily limits for each source address (30 as a guide) and for the whole site (200 as a guide). The web runs as several tasks, so the count is kept in the database rather than in memory. The prepared questions still work after a limit is reached
- Whoever deploys the site sets the maximum for the whole-site limit in an environment variable (200 as a guide for the default). The admin screen does not save a larger value. If the maximum is lowered later, the smaller of the two applies
- A question is up to 200 characters, with up to 3 model calls, and one at a time per source address (all as a guide). Only the parts of a document close to the question are passed on, not the whole

Opening to people who are not signed in also requires the following.

- It is open only on resources an administrator has chosen. Hiding the input field is not enough: the API checks both who may ask and whether the resource is one of them, also when it returns an earlier answer
- If the question, version, language, model and everything passed to the model (column information, table quirks, description) are the same, the earlier answer is returned. Column roles and descriptions can change without a new version

Sites other than the demo open to anonymous users only once there is a shared rate limit for the public API and a monthly budget for AI.

**The line in decision 2 of ADR-053.** The answer to a free question reaches residents without a person checking it. Decision 2 of ADR-053 said that "the only AI output a machine uses without human confirmation is the description and its embedding", and running SQL that a model wrote crosses that line. So the line is widened, in decision 2 of ADR-053 itself, to include "**an answer that only reads within one resource and shows its basis beside it**". For prepared questions too, the SQL is run for the checks and the judgement before staff review it. So "**reading within one resource to make a draft for staff to review**" is added as well, and applies from the first stage. AI alone still does not settle column types, primary keys, header-row positions or sheet structure.

### Order of work

1. Prepared questions, the answer card and the review screen for staff (tables and documents)
2. Free questions on the demo site only (tables and documents)
3. Free questions on other sites, starting with signed-in staff

The current `complete()` of `AIAdapter` is expected to be enough, without adding conversations or tool use. Sites with no model (NoOp) do not show the feature.

### Alternatives not taken

- **A chat over the whole catalog**: it overlaps with search (ADR-034). The model would choose the resource, which makes the cause of an error hard to isolate and the cost hard to cap
- **Prepared questions on every table without review**: even with the stronger model, 5 of 60 were misleading. Prepared questions are read as the catalog's own words
- **Publishing what passes the AI's judgement without review**: one error got past all three models. The judgement can save staff effort, not replace their check
- **Staff writing the answers by hand**: the text would not be tied to a basis, and a program could not check it when the version changes. What staff want to explain can go into the data description
- **A language for each document or table**: it cannot be decided for documents in several languages or tables of figures, and a wrong one has to be corrected. Whether to add a translation can be decided for each quotation
- **One language for the whole site**: the language staff review in and the language residents read are not always the same

## Consequences

- Aggregates of a table and the contents of a document can be checked on the catalog page, along with their basis
- Prepared questions take staff time to review, and are not published without it
- When a table is updated, most questions stay published with the new table and chart, but the conclusion is gone until it is reviewed. A question on a document leaves the page each time the text changes
- Free questions will have some errors that no person has checked. Even an answer that passes the checks can use conditions that do not fit the question
- As a guide, a draft costs about 3 cents per question, judging it about 2 cents (both with Opus 5.5), and a free question about 0.08 cents for a table and 0.4 cents for an 11-page document (both with Haiku 5.5). The median wait for a free question was 3 to 4 seconds (11 at most)
- The SQL for free questions uses the same slot as MCP and the data API. When it is busy, they wait for each other
- Remaining issue 7 of ADR-032 (limiting frequent and costly queries, and showing their cost) moves forward only for this feature. Limits for MCP and the data API remain

## Open questions

- The numbers, such as the daily limits (including the default maximum), the length of a question and the model calls for each; how many days to keep unanswered questions, and which resources to open on the demo site
- Whether people agree with the grading in the measurements
- Whether Haiku 5.5 is good enough for free questions, and what to look at on the demo site to decide
- The quality of answers for PDFs that are scanned or heavy with columns, for Excel tables, and in languages other than Japanese and English (not measured)
- Whether the first stage includes an evaluation harness

## Related

- ADR-032: the query layer and the SQL sandbox, remaining issue 7
- ADR-034: search and its golden set
- ADR-040: metadata suggestions and how their model is chosen
- ADR-043: versions and purging
- ADR-053: abstracts, where AI output is used without confirmation, the model setting
- ADR-058: the job queue
- ADR-063: the table profile, which finding table quirks builds on
- ADR-085: the audit log
- ADR-088: scanning registered files for malware, and holding or stopping their delivery
