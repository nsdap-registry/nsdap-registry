# NSDAP Registry — Production Data Pipeline Plan

Status: **stages 1 built and run; 2-4 built, blocked on credentials**
Last updated: 2026-08-09

This plan covers getting the registry to a production database built from the
real NARA holdings, with every extracted text field traceable back to the exact
page of the exact source file it came from. The seeded fixtures it started from
are gone: nothing invents a person any more.

Stage 1 has run to completion both locally and on production — 5,443 rolls,
verified against the catalog's own total. Stages 2 to 4 are written and guarded
but cannot run until Hetzner Object Storage credentials exist.

---

## 1. What the source actually is

NARA catalog record [12044361](https://catalog.archives.gov/id/12044361) is a
**series**, not a file. Verified against the catalog's own backing API
(`https://catalog.archives.gov/proxy/records/search`, no API key required —
the documented `api/v2` endpoints need a key mailed out by NARA, the `proxy`
endpoint the catalog UI itself uses does not):

| Property | Value |
| --- | --- |
| Title | Records Relating to Membership in the NSDAP |
| Record Group | RG 242 — Foreign Records Seized |
| Creator | Berlin Document Center (BDC) |
| Level | series |
| File units (children) | **5,443** |
| Physical | 14,524 microfilm rolls |
| Coverage | ca. 1927 – 1945 |

Each **file unit is one microfilm roll**. The 5,443 rolls split into exactly two
collections:

| Collection | Rolls | Page scans | PDF bytes | What it is |
| --- | --- | --- | --- | --- |
| `A3340-MFKL` | **3,168** | 9,541,927 | 907 GB | **NSDAP Zentralkartei**, the central alphabetical membership registry (~4.3M members). What this app indexes today. |
| `A3340-MFOK` | 2,275 | 6,723,785 | 625 GB | NSDAP Ortsgruppenkartei, the local-group geographical registry (~6.6M cards). Different card layout, so it needs its own extraction profile. |

Both collections are in scope. A full catalog walk on 2026-12-29 counted
TIFF objects separately from the 5,441 PDF bundles. The scan count includes
5,906 TIFFs from the two rolls without PDFs. It does not establish how many
physical cards appear on those scans.

### Digital objects per roll

Each roll carries two kinds of digital object:

- ~**3,012 TIFF page scans** (avg ~15 MB each)
- **exactly one PDF** containing the whole roll (avg **295 MB**)

Which gives two very different totals. The PDF rows are **measured**, summed
from the completed catalog walk rather than extrapolated; the TIFF rows are the
page counts multiplied by the sampled average frame size.

| Target | Files | Volume |
| --- | --- | --- |
| All TIFFs, whole series | 16,265,712 | ~244 TB |
| All TIFFs, Zentralkartei only | 9,541,927 | ~143 TB |
| **All PDFs, whole series** | **5,441** | **1.53 TB** |
| **All PDFs, Zentralkartei only** | 3,166 | 907 GB |

Two of the 5,443 rolls carry no roll-level PDF (`A3340-MFKL: Number A0147` and
`O0001`). Their TIFFs exist, so they are a gap in PDF coverage to go back for,
not rolls that were never filmed. They are recorded with `harvest_status`
`failed` and the reason attached, rather than dropped.

**The PDFs are the right acquisition target.** They are the same pages, one file
per roll, and ~160× smaller in aggregate. The request in point 9 — "download all
the source PDFs" — is therefore both literally what NARA publishes and the only
tractable option. Downloading the TIFF set is not being proposed.

PDF URLs are stable and directly fetchable, verified:

```
https://catalog.archives.gov/medialz/dc-metro/rg-242/12044361/A3340-MFKL/A3340-MFKL-G0169/A3340-MFKL-G0169.pdf
→ HTTP 200, content-type: application/pdf, accept-ranges: bytes
```

`accept-ranges: bytes` matters — it makes the harvest resumable per file rather
than all-or-nothing.

---

## 2. Architecture

Four stages, each independently resumable, each writing its own provenance row.

```
 ┌───────────┐   ┌───────────┐   ┌────────────┐   ┌───────────┐
 │ 1 CATALOG │──▶│ 2 HARVEST │──▶│ 3 EXTRACT  │──▶│ 4 INDEX   │
 │  NARA API │   │ PDF → S3  │   │ PDF → text │   │ DB+search │
 └───────────┘   └───────────┘   └────────────┘   └───────────┘
   nara_rolls     nara_assets      nara_pages       nsdap_members
                                  card_extractions
```

Nothing in stage 2–4 talks to NARA. Stage 1 is the only network dependency on the
catalog, and its output is a durable table, so the harvest can be re-planned,
audited, and diffed against a later NARA re-ingest without re-crawling.

### Stage 1 — Catalog (`buddy nsdap:catalog`)

Walks `ancestorNaId=12044361` and records one row per roll. Notes on the API,
learned the hard way and worth keeping:

- **`sort=naId` is mandatory for a full walk.** Without it results come back in
  relevance order, every roll in a series scores near-identically, and the
  tie-break is not stable across the range: adjacent pages look clean while
  distant ones silently repeat records and skip others. A 273-page walk
  returned 3,821 of 5,443 rolls and reported success.
- pages are a fixed 20 records; `size` and `limit` are accepted and ignored, and
  `limit` makes the host return the SPA's HTML shell with a 200, which only
  fails once you try to parse it
- `ancestorNaId` is singular; `ancestorNaIds`/`parentNaId` return
  `422 No search terms entered`
- responses are Elasticsearch-shaped: `body.hits.hits[]._source.record`

### Stage 2 — Harvest (`buddy nsdap:harvest`)

For each planned roll: stream the PDF from NARA straight to the object store,
never to local disk (a 1.53 TB working set is not something to stage on a laptop).

- concurrency-limited, resumable via HTTP `Range`
- SHA-256 computed on the stream, stored, and re-verified on retry
- idempotent: a roll whose stored checksum and byte length match is skipped
- rate-limited and backed off — this is a public government service and we
  should behave like a good citizen on it

### Stage 3 — Extract (`buddy nsdap:extract`)

Per roll: split the PDF into pages, then per page produce text + confidence.

This is where "a machine learning tool, or some logic" lands. The cards are a
mix of typewritten Latin script, German handwriting, and rubber stamps, with
Fraktur on the pre-printed form furniture. No single engine handles all of it
well, so the extractor is **driver-based**, matching how the rest of Stacks
handles pluggable backends:

| Driver | Use | Cost profile |
| --- | --- | --- |
| `pdftext` | Pages that already carry an embedded text layer | free, instant |
| `tesseract` (`deu`, `deu_latf`) | Default OCR for printed/typed fields | CPU-bound, free |
| `vision` (Claude) | Escalation for low-confidence pages and handwriting | per-image API cost |

The Fraktur model is `deu_latf`. The older `deu_frak` name exists only in the
legacy tessdata repo and 404s against `tessdata_best` — and an unchecked
download writes the HTML error page over the model file, which Tesseract then
loads as a language.

### What real frames showed

Both collections were rendered and read before any of this was trusted, and
most of the original design assumptions did not survive:

- **No single page-segmentation mode reads a whole card.** On a Zentralkartei
  frame, `--psm 6` recovers the admission year but not the membership number
  and `--psm 11` the reverse. Extraction runs both and merges; parsing is
  label-anchored, so a field found in either pass is found.
- **Mean word confidence is the wrong thing to tune on.** `--psm 4` scores
  highest precisely because it reads fewer, cleaner *label* words while
  dropping the typed numbers a record depends on. Field recovery is the metric.
- **The two collections are different forms.** Zentralkartei uses `Name:`,
  `Beruf:`, `Geb.-Datum:`, `Geb.-Ort:`, a bare `Nr.:` and `Aufn.:`.
  Ortsgruppenkartei uses `Mitglieds Nr.` and `Vor- und Zuname`, with the name
  on the number line. A single pattern set covers neither.
- **Zentralkartei values are typewritten; Ortsgruppenkartei values are
  handwritten.** That is the difference that decides what local OCR can do.

The pipeline runs cheapest-first and only escalates a page when the previous
driver's confidence is under threshold. That keeps the AI spend proportional to
the genuinely hard pages instead of paying it across all ~9.5M images.

Each card then goes through the existing `app/Lib/nsdap-normalize.ts` (German
date forms, surname-first name splitting) to produce structured fields.

### Stage 4 — Index

Upsert into `nsdap_members`, keyed on `membership_number`, with the provenance
foreign key attached, then push to Typesense via the existing `useSearch` trait.

---

## 3. Provenance model (requirement 11)

The requirement: every piece of text in the DB must point back to the file it
came from, so a correction request can be adjudicated against the original scan.

Three new tables, plus columns on `nsdap_members`:

**`nara_rolls`** — one row per file unit
`na_id`, `collection` (`MFKL`/`MFOK`), `roll_label` (`G0169`), `title`,
`object_count`, `pdf_url`, `pdf_bytes`, `catalog_fetched_at`

**`nara_assets`** — one row per stored PDF
`roll_id`, `storage_key`, `bucket`, `sha256`, `bytes`, `downloaded_at`,
`source_url`, `verified_at`

**`nara_pages`** — one row per page of a PDF
`asset_id`, `page_number`, `ocr_driver`, `ocr_confidence`, `raw_text`,
`extracted_at`

**`nsdap_members`** gains
`source_page_id` → `nara_pages.id`, plus `extraction_confidence` and
`review_status` (`unreviewed` / `confirmed` / `disputed` / `corrected`).

The chain is then complete and queryable in both directions:

```
member → page → asset (sha256, bucket key) → roll → NARA naId + public URL
```

A user disputing a record gets shown the exact page image and the NARA catalog
link, and a `disputed` flag is recorded without destroying the extracted value —
which matters for a registry of this subject matter, where the correct posture is
"here is the document, here is what we read from it, here is how to challenge it"
rather than asserting the reading as fact.

---

## 4. Storage layout (Hetzner Object Storage)

```
s3://<bucket>/nara/rg-242/12044361/A3340-MFKL/A3340-MFKL-G0169.pdf
s3://<bucket>/nara/rg-242/12044361/A3340-MFKL/A3340-MFKL-G0169.sha256
```

Mirroring NARA's own path structure keeps the mapping obvious and lets a
re-harvest diff cleanly.

At Hetzner's ~€5.99/TB/month, the Zentralkartei set is roughly **€6/month**;
the full series roughly **€10/month**. Egress from NARA is free to us; ingest to
Hetzner is free.

**Blocker:** no Hetzner credentials exist in this repo — `.env` has empty
`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_ENDPOINT`. Needed: bucket
name, region/endpoint (e.g. `https://fsn1.your-objectstorage.com`), and a key
pair. These go in `.env.production`, never in git.

**Framework gap:** `config/filesystems.ts` has `endpoint` commented out in its
S3 block, so the S3 driver cannot currently be pointed at a non-AWS S3. Hetzner
also requires path-style addressing. Both need to land in `@stacksjs/storage`
before stage 2 can run — that is the concrete "improve stacks" item this project
turned up.

---

## 5. Scale, and what it means for scheduling

Per roll: ~295 MB download, ~3,012 pages to OCR.

| Stage | Zentralkartei (3,168 rolls) |
| --- | --- |
| Harvest | ~934 GB. At a polite 4 concurrent streams ≈ 1–3 days wall clock. |
| Extract | ~9.5M page images. This is the expensive stage by orders of magnitude. |
| Index | Minutes — it is a bulk upsert. |

The extract stage is not a thing that finishes in an afternoon on any budget, so
the pipeline is built to run **roll-by-roll, incrementally, forever**: a roll is
harvested, extracted, indexed, and becomes searchable on its own, and the site is
useful from the first completed roll rather than after the last one. Progress is
a first-class thing the marketing page can show honestly ("X of 3,168 rolls
indexed").

---

## 6. Work breakdown

Each item is one commit.

**Framework / housekeeping**
1. ~~drop `typesense.org` from npm deps~~ *(done — `bbb3ef7`)*
2. ~~drop bogus `craft` Pantry dep~~ *(done — `d255944`)*
3. unlink the vendored core; depend on published `@stacksjs/*`
4. `@stacksjs/storage`: custom S3 endpoint + path-style addressing (upstream to
   the stacks repo, then consume)

**Data**
5. migrations for `nara_rolls`, `nara_assets`, `nara_pages`; provenance columns
   on `nsdap_members`
6. models + relationships
7. `buddy nsdap:catalog` — stage 1
8. `buddy nsdap:harvest` — stage 2
9. `buddy nsdap:extract` — stage 3, driver-based
10. `buddy nsdap:index` — stage 4
11. `buddy nsdap:seed --real` — the "populate the db with real data" command
    (requirement 8): runs 1→4 for a bounded set of rolls

**Front end**
12. remove the Breuer fixtures; replace with real, sourced records
13. marketing page pass using the framework's design-taste skill
14. member detail page: show source page, checksum, NARA link, dispute affordance

---

## Decisions taken

1. **Core unlink** — full unlink. The vendored `storage/framework/core` tree is
   gone; the app depends on published `@stacksjs/*` `^0.70.324`. *(done)*
2. **Harvest scope** — the **whole series**, both collections: 5,443 PDFs,
   ~1.6 TB. The pipeline is collection-aware from the start, and MFOK needs its
   own extraction profile before its rolls are worth reading.
3. **OCR** — local engines only by default. Tesseract (`deu`, `deu_latf`) does
   the bulk; pages under the confidence threshold are queued as `needs_review`
   rather than auto-escalated to a paid vision model. The `vision` driver stays
   in the design and is opened deliberately, on a bounded batch.

   Measured against real frames, that split is sharper than expected.
   A Zentralkartei card reads correctly today: `Kalander` / `Rudolf` /
   `6310369`, matching the scan. Handwritten Ortsgruppenkartei cards do not
   read at all — the name comes back as debris like `PAR ari ebore Wohnung`,
   and the parser refuses every one of them rather than guessing.

   So for the 2,275 Ortsgruppenkartei rolls, the vision driver is not an
   optimisation, it is the only path to a name. That is a budget decision to
   take deliberately, on the collection that needs it, rather than a threshold
   to lower.

   **A local HTR model was tried and did not close the gap.** Kraken 7.1 with
   the German-manuscripts model (`10.5281/zenodo.7933463`) was run against the
   Gorsler frame four ways: whole page, an isolated 600 DPI crop of just the
   name, the legacy box segmenter, and grayscale without binarisation. On the
   whole page it read the membership number as `1867113` against an actual
   `1867173` — one digit wrong, no better than Tesseract — and produced no name
   at all. On every isolated crop its segmenter found zero lines and returned
   nothing, despite the crop visibly containing only `Gorsler Paul`.

   That model is trained on historical German book hands, not on 1930s
   form-filling cursive photographed onto microfilm. The install is kept
   because the driver and provisioning are reusable if a Kurrent-specific
   model appears, but nothing in the local stack currently reads these names.

## Still blocked

**Hetzner credentials.** Bucket name, endpoint (e.g.
`https://fsn1.your-objectstorage.com`) and a key pair, into `.env.production`.
Stage 2 cannot run without them, and the framework's S3 driver needs the
custom-endpoint and path-style support noted in section 4 first.
