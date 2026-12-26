> **Note**: This is a machine-translated version of the original Japanese ADR for reference purposes. The authoritative version is [`jp/081-embedded-file-metadata.md`](../jp/081-embedded-file-metadata.md).

# ADR-081: Read the Metadata Embedded in Files So Editors Can Check It Before Publishing

## Status

**Accepted** — 2026-12-26. Reading and keeping are implemented; the screens are not yet.

## Context

Image, audio, video, Office and PDF files carry metadata written by the people and software that made them:
where a photo was taken, the names of the author and last editor, a company name, a device's serial number.
Anyone who downloads the file can read it, but the publisher does not notice unless they open the file in a
dedicated tool or the operating system's properties dialog.

The pipeline runs for draft datasets too (ADR-039), so what is read can be shown before publishing.

### How much of it public data carries (2026-12-26)

Counted over files from national bodies and others, available through the e-Gov data portal.

| Kind               | Files | With a person's or unit's name | With a company or organization name |
| ------------------ | ----: | -----------------------------: | ----------------------------------: |
| DOC                |    12 |                             11 |                                  10 |
| DOCX               |    16 |                              6 |                                   6 |
| XLSX               |    18 |                              8 |                                   4 |
| XLS                |    16 |                              0 |                                   0 |
| PPT, PPTX          |    13 |                              0 |                                   0 |
| PDF (author field) |    58 |                             31 |                                   - |

The PPT files were converted from PPTX by LibreOffice, so they do not show what originals carry.

## Options considered

### A) Use ExifTool — adopted

A command written in Perl that reads all of the kinds above. We tried the Alpine package (ExifTool 13.68) on
`node:26-alpine`, which the worker uses.

- **The image grows by 62 MB**, Perl included (180 MB → 243 MB). Reading DOCX, XLSX and PPTX also needs
  `perl-archive-zip`
- 0.1–0.2 seconds a file and about 40 MB of memory at most (four files, including a 17 MB video and an
  11 MB PDF)
- A PDF encrypted with AES-256 takes 3–4 seconds (13 of 58), which is short enough to wait for
- **Japanese text in DOC files comes out garbled**, as code page 932 (Shift_JIS) is not converted. It happened
  in all 11 files with Japanese names or similar values. A setting that reads it as Shift_JIS fixed all 11, but
  "①" and "髙" become other characters. The latter is used in people's names, so this is not enough

### B) Combine npm libraries by format

ExifReader for images, music-metadata for audio and video, and parts we already have for Office and PDF. The
image hardly grows.

- Of 113 images, 4 had a camera owner's name that only ExifTool read, from the maker's own area. ExifTool read
  a serial number field in 15, ExifReader in 6
- For location, there was no difference among images that had a value
- Of 331 audio and video files, it was the other way round: only music-metadata read an artist in 11, only
  ExifTool in 2
- What must not be missed is an owner's name or a serial number, not a song's artist. More parts also mean more
  updates and more differences in reading to look after

### C) Use Apache Tika

A Java library. We tried 3.4.0 on the same 581 samples (79 Office, 58 PDF, 113 images, 331 audio and video).
Besides ExifTool, it was the only candidate that reads every kind covered here.

- For authors, companies and titles in Office and PDF files, it read as many as ExifTool. Japanese in DOC files
  is not garbled either, so the reader of our own in decision 1 would not be needed
- It missed 1 owner's name, 2 serial numbers and 25 audio or video artists. Only Tika read the artist in 2
- **It is heavy.** The Java runtime and Tika itself add about 250 MB to the image (an estimate). It takes about
  200 MB of memory, and about 6 seconds a file when started for each one. Kept running, it reads a file in about
  0.1 seconds, but that memory is a burden on a small worker (1 GB)

If we no longer want to read the legacy Office formats ourselves, this is the next candidate.

### D) Use tools for particular kinds

- **Exiv2** (C++, images only): read the owners' names, but missed 4 of the 15 serial numbers ExifTool read
- **MediaInfo** (C++, audio and video only): only MediaInfo read an artist in 8 files, only ExifTool in 17
- **@woss/exiftool** (a TypeScript port of ExifTool, images only): results close to ExifTool's, but its developers
  describe it as early development
- **ExifTool on WebAssembly**: needs no Perl installed, but the Perl it bundles is about 50 MB, so the image hardly
  gets smaller. We did not try running it

Whatever the combination, Office and PDF would have to be read some other way.

### E) Read in the browser

This can read before the upload, but not files at external URLs or files registered through the API.

## Decision

### 1. Read with ExifTool, except the properties of DOC, XLS and PPT, which we read ourselves

- For the legacy Office formats, the compound file reader used for text extraction (`compound-file.ts`) reads
  SummaryInformation and DocumentSummaryInformation, and text is decoded as Windows-31J, "①" and "髙"
  included. Other code pages use what `TextDecoder` supports. The properties of embedded documents are read too
- The same reader reads who saved a DOC or PPT last, and for a DOC the path it was saved to
- The custom properties of DOCX, XLSX and PPTX files that ExifTool drops, for having no ASCII letter or digit in
  their names, are read by our own code and added
- Binary values, such as an image's embedded thumbnail, are not kept; only the fact that there is one is

### 2. Read within Interpret, and do not fail the step when reading fails

- This covers PDF, Office, images, audio and video. Interpret does not download images, audio or video today,
  so it will read them for this
- The result records either "read" or "could not be read". Whether a file is covered follows from its format, so no
  row is made for one that is not; a covered one with no row has not been read yet. **A failure is never shown as
  "no information".** Even after a successful read, the screen says that nothing was found, not that the file
  contains nothing: as the comparison in B shows, every tool misses some fields
- The files come from users, so reading runs in a process of its own. Its environment is an allowlist, as in
  ADR-059; it loads no configuration file (`-config ''`); the file gets a temporary name of ours; and time and
  output size are limited

### 3. Keep it per version, in a table of its own

- Not in `resource_pipeline.metadata` or a column of `resource_version`: public APIs read both rows, and a
  field added there could be exposed by accident
- Purging a version deletes it in the same operation. A version issued by a revert gets a copy of the result of
  the version it goes back to
- The fields and values read are what is kept. Whether something needs checking is decided by rules when it is
  shown, so changing the rules does not mean reading the files again

### 4. Only people who can edit the dataset can see it

A dedicated route checks for the right to edit, and its responses are not cached. Nothing is passed to the
public API, search, MCP, AI abstracts or metadata suggestions. Even information anyone can read by downloading
becomes a way of looking people up once it is collected and searchable.

### 5. Show "information to check" first, and do not block publishing

| Kind         | Information to check                                                           |
| ------------ | ------------------------------------------------------------------------------ |
| Image        | Location, photographer or owner, device serial number                          |
| Audio, video | Location, author, comments                                                     |
| Office       | Author, last editor, manager, company, custom properties                       |
| PDF          | Author, title (which may still hold the original file name or a working title) |

- It appears on the resource's edit screen, with the other fields collapsed
- On the dataset's edit screen, near the publish button, the number and names of the files with information to
  check are shown. It also says so when reading has not finished, or when all or part of a file could not be read,
  and when nothing was found, so that it is clear the files were checked. It is there on a published dataset too,
  where it is how anyone notices what files already public hold
- As measured above, many files carry names, and many of those, such as an organization's, are not a problem.
  Making the check mandatory would teach people to click through it without reading
- When the file of an already published resource is replaced, it is published before anyone checks. The check
  then comes afterwards

### 6. KUKAN does not rewrite files

To remove metadata, the editor removes it on their own computer and replaces the file. Removing it automatically
would change the original and invalidate a PDF's digital signature. The earlier version still carries it, so the
screen explains that the version has to be purged, which only a sysadmin can do.

## Consequences

- Locations and people's names can be noticed before publishing
- The worker's image grows by 62 MB and includes Perl. Fixes to ExifTool arrive through Alpine package updates
- Images, audio and video are also read from Storage each time they are processed
- Existing files have no result until they are reprocessed

## Known limits

Each of these leaves a field out or garbles it.

- "Information to check" goes by the names of the fields, so a field under a name not on the list is not shown at the
  top. Everything read can be seen in the collapsed list
- A custom property of an XLSX, DOCX or PPTX file whose name mixes Japanese with ASCII letters or digits keeps only
  the ASCII part of its name (`担当 Name` becomes `Name`). Its value is read. ExifTool drops those named only in
  Japanese, so KUKAN reads them itself
- The locations a GoPro or similar camera records throughout a video are not read. A warning that something was
  left unread is kept
- Text written in Shift_JIS, against the standard, in an image's EXIF or an audio file's ID3 comes out garbled
- An ODT, ODS or ODP under a password cannot be told to be encrypted, and looks like a file with no author

## Later steps

1. Reading and keeping properties, and showing them on the edit screen and before publishing (what this ADR
   decides)
2. Whether Office files have comments, tracked changes, hidden sheets or speaker notes, and how many
3. What to show publicly: only allowed fields, such as dimensions, duration, page count and codec

## Not verified

- Location in videos shot on smartphones (no sample video had a location)
- Properties of Ichitaro files (JTD, JTT)
- PPT files saved by PowerPoint

## Related

- ADR-028, ADR-043: purging and versions
- ADR-039: drafts
- ADR-059: the child process for heavy work
