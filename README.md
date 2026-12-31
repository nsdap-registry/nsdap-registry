![Social Card of Stacks](./public/images/social.png)

# Rapid App & Library Development

## NSDAP transcription workflow

Generate the deployed private family link with
`buddy nsdap:htr:invite --production --url https://nsdap.stacksjs.com`. Its
German page is `/transcribe`; changing that part to `/en/transcribe` keeps the
same invite in English. Each family member opens the link on their own phone,
tablet, or computer and enters a first name. The server gives every browser a private
45-minute lease, so devices opened at the same time cannot receive or overwrite
the same crop. Refreshing keeps the current crop. “Skip for now” returns it to
the queue after 15 minutes, while a bad crop opens a repair note. Visitors
without the private invite cannot claim or write training data.

The training loop is:

1. Configure the fields worth learning at `/labels`, then queue every harvested
   asset, page, and enabled field with `buddy nsdap:htr:samples --all`. The run
   is idempotent by crop key: if it stops, run it again and it resumes without
   duplicating completed work. Its corpus summary reports pending, confirmed,
   illegible, and bad-crop counts. Use `--asset`, `--pages`, and `--field` only
   for a bounded pilot.
2. Transcribe until the page reports no remaining work. Full name training
   requires complete lines. Machine readings, surname-only labels, illegible
   entries and bad crops are excluded from that training set.
3. Run `buddy nsdap:htr:train --dry-run` to export and audit the eligible pairs.
   The command refuses the first evaluation run below 500 pairs and reports
   missing crops or text. This is a checkpoint, not a promise that 500 is
   sufficient: train and compare again at 750 and 1,000 confirmed readings,
   and stop based on the measured validation error rather than a magic count.
   Training and `nsdap:htr:auto --eval` use the same `htr-roll-v1` split.
   Use the same `--validation` percentage for both. It targets a share of
   rolls, so the actual share of crops can vary. The collection and roll
   label determine the side for every page, position, field and recrop.
   Missing source links, missing readers and conflicting source checksums
   or linked card numbers across the split exclude affected examples.
   Check the exclusion count before comparing runs. Training requires
   usable crops on both sides. Start a new baseline after the change from
   crop-based splitting. Older models may already have seen these rolls.
   Review duplicate exposures and keep an independent test set outside
   both manifests before making an accuracy claim.
4. Run `buddy nsdap:htr:train --epochs 80` (optionally with `--base`).
   Each export, including a dry run, gets a private directory under
   `storage/htr/training`. Preprocessing errors stop the export. Use
   `--raw` only for an intentional run on original strips. The candidate
   `nsdap_best.safetensors` stays beside its manifests. Compare it with
   the current model on independent rolls before promotion. Only after
   approval, install the checkpoint in `storage/htr/models` and run
   `buddy nsdap:htr:read` to apply it to pending crops.
5. Correct those machine readings at `/review`, retrain, and repeat. Contributor
   names remain on human readings so the ground truth has provenance.

On both screens, open the image in a new tab for a closer look.
On `/review`, enter the complete line before expanding earlier readings.
The input starts empty. The Transcribed filter includes AI and human
readings. Active reservations and deferred samples stay out of the list.
If the record or image changes while the form is open, the server rejects
the save. Check the current image before trying again. Corrections to
completed readings keep the previous text and contributor in an applied note.

### Compare AI readings with name crops

Run `./buddy nsdap:htr:review --limit 50` for a JSON array of pending
strips without OCR guesses. Continue with `--after <last-sample-id>`.
To review one roll, pass `--asset <id>` when listing, validating and
applying. The command filters by roll before the limit and rejects the
entire file if any sample belongs to another roll. Use `--unlocated` at
each step to focus on strips without a recorded card position. This
matches the filter on the original page export. A file containing a
positioned strip will fail validation with this option.

Keep the files private. Read the image at each `crop_key` and preserve
the spelling and punctuation. Add `transcription` to each clear strip.
For a clipped or misplaced strip, add `bad_crop` with a short explanation
instead. Omit uncertain entries and leave the evidence fields unchanged.

For an original `<asset>-p<page>-name.png` strip with `card_position: null`,
check the PDF against `asset_sha256` and match the strip to the whole frame.
If the match is clear, add `observed_position` alongside `transcription`
(1 for upper or single, 2 for lower). Keep `card_position` unchanged.
Omit the observation for uncertain locations or rejected strips.

Expired reservations and deferrals return to the list automatically.
Saving a review clears their expired timestamps. An active claim or a
claim without a valid expiry still prevents a save.

Validate with `./buddy nsdap:htr:review --file reviewed.json`. Back up the
database and repeat with `--apply` to save. A changed image, source or
volunteer claim aborts the batch. The command preserves the original OCR
guess and records `htr:auto:visual-audit` as the reader. These labels stay
outside the human training and evaluation sets. Names alone never create
a membership record.

For local, vision and ensemble readings, `nsdap:htr:auto` requires a
known card position, OCR from that name field and support from nearby
cards on the same roll. The proposed spelling must occur in the raw
reading or in the field OCR. Both comparisons ignore a leading name label such as
`Vor- und Zuname` and preserve punctuation and every given name.
A different known surname, a changed first letter or more than one
edit to the surname keeps the strip pending for review.

For every provider, `nsdap:htr:auto` keeps a lone surname as a pending
suggestion, even at maximum confidence. Spacing between individual
letters and stray numbers do not establish that a given name is present.

Before automatically confirming a name, `nsdap:htr:auto` checks the
original strip for a surname typed with spaces between the letters.
When it detects that pattern, the name stays pending with a spaced
suggestion. For three-letter surnames, two gaps alone can also come
from connected handwriting. The check compares the ink in those gaps
with the space outside the word and verifies the given name at normal
typewriter spacing. For a faded initial, the strip check requires at
least five clear letters after it and a separate given name at normal
spacing. It also checks for a longer surname before accepting a shorter
sequence of letters. On original pages, the page and close-up readings
must also agree on the full name in order.

The strip check accepts one or two given names. If the first
word does not match the roll initial, the check looks for a matching
surname at the end and preserves the original name order.
When OCR already includes a comma after the surname, the check
requires a separate, narrow mark on the same typewriter grid.
It never adds punctuation. For strips that include an address,
a vertical rule marks the end of the name column. The check ignores ink
beyond that rule. If the name
sits above or below the center, the check also looks in
overlapping bands and verifies that the gaps stay open across the
height of the letters. Check the image for spelling and punctuation too.

For birth and married surnames, use `--field geborene` or
`--field verehelichte` throughout export, validation and apply. Check
the whole card, including the birth place and occupation lines. Preserve
the exported field and supply `observed_position` on unlocated strips.
When the card clearly has no surname in that field, use `absent` with
`blank`, `birth_place` or `occupation` to record what you found. This
stores the reason and image digests in an audit note and leaves the
transcription empty. Only pending optional surnames accept this decision.
Leave uncertain fields open. Use `bad_crop` without an observed position
if the crop misses a surname that is present on the card.

Use `--recheck` on the export, validation and apply commands to revisit
completed AI readings. Keep `revision_sha256` unchanged. It guards against
stale edits while hiding the earlier reading. Submit a clear transcription
only when correcting the text or adding a verified position. Position-only
updates keep the original reader and time. Each change records the previous
reading in an applied note. For vision and ensemble promotions, the
stored machine guess must still match the saved text. Volunteer readings
stay outside this mode. The names `visual-audit`, `htr:auto:*` and
`htr:ensemble:*` are reserved for machine readings. Contributor sessions
and ground truth imports reject these labels.

Use `./buddy nsdap:htr:review --complete-names` to check older contributor
readings that contain just a surname. The export requires a matching
surname and a given name on the same PDF, page and card position. It hides
both readings. Enter the complete visible line as `transcription`, preserving
letter spacing and punctuation. Omit clipped strips, uncertain spellings
and forms where the strip covers only the surname field.

Validate with `./buddy nsdap:htr:review --complete-names --file reviewed.json`.
The validator checks every letter and given name against the cited card.
Disputes, changed evidence or a different spelling stop the batch. Back
up the database before repeating with `--apply`. The previous surname,
contributor and timestamp remain in the audit note. The new full line is
attributed to `htr:auto:visual-audit` and excluded from human training.
This command leaves the card reading and membership record unchanged.

For a completed surname whose strip cuts off the given name, compare a
fresh image from the original PDF. Keep the preview and JSON private.

```sh
./buddy nsdap:htr:recrop --sample <id> --pdf /private/roll.pdf --preview /private/line.png > /private/line.json
```

The preview requires an undisputed card with the same surname, PDF,
page and position. Another sample at that position or an unlocated
sample on the page blocks replacement. The command verifies the PDF,
matches the old ink on the 200 dpi page and renders a 600 dpi line only
when the detected field extends past the matched strip. It creates a
new file, keeps the stored reading hidden and leaves the queue untouched.
Check the entire line, including the first and last strokes, against the
original page. Leave uncertain readings open.

If the new strip shows the full name, add only `transcription` to the
JSON object. Verify it against the original card before validating.

```sh
./buddy nsdap:htr:recrop --sample <id> --pdf /private/roll.pdf --file /private/line.json
```

Validation renders the strip again and checks both images, the card
revision and the full spelling. Use the same renderer and models. After
a database backup, repeat with `--apply` to publish a new strip and
record an applied geometry note. The old sample becomes `bad_crop` and
retains its original bytes, text, timestamp and contributor. The new
sample is attributed to `htr:auto:visual-audit` and excluded from human
training. Neither the card reading nor the membership record changes.

Use `--locate` throughout a position-only review of completed legacy strips.
This mode accepts only `observed_position` alongside the exported evidence.
It preserves the original transcription, reader and reading time, including
for volunteer work. Compare handwriting, adjacent lines and layout against
both cards on the verified frame. Omit any strip whose position is unclear.

When the position is clear and the text is uncertain, use `--locate-pending`
to export, validate and apply positions for pending legacy strips. Add only
`observed_position`. The strip stays pending with its original OCR guess.
Export it again before reviewing the text so the evidence includes the
verified position. The other card can now be sampled independently.

To retry rejected name strips after a layout change, run
`./buddy nsdap:htr:samples --asset <id> --repair-rejected --pages 0 --max-confidence 101 --allow-empty`.
Add `--field geborene` or `--field verehelichte` to retry only that surname
field. A recorded absence, an active claim or an existing reading keeps
its position. The command checks the PDF digest before any repair. When
a rejected legacy strip identifies only a frame, the detector can recover
both names. On wide forms, the sampler checks the printed divider on the
original page and extends the name strip when a low rule or a descending
stroke crosses the estimated bottom edge. The sampler and reader also
check above the printed “Vor- und Zuname” heading for a correction left
of the original surname. When only the initial crosses the left edge of
the name field, the reader checks for aligned strokes inside the field
and a clear margin before the initial. Existing readings and active
crops keep their positions.
Each replacement must differ from every earlier crop of that field on the frame.
The original images and notes remain available.
Use the blind review command to check the new strips before labeling them.

### Harvest and recover original PDFs

When a pending PDF moves in the catalog, check the change with
`./buddy nsdap:catalog --na-id <file-unit-id> --dry-run`. Repeat without
`--dry-run` to refresh only that file unit. The command checks the series,
collection and object count, and rejects claimed rolls or existing assets.

Run `./buddy nsdap:harvest --dry-run` to count available PDFs. Use
`--na-id <file-unit-id>` to select a specific catalog record. A title
can refer to multiple copies. Each PDF keeps its published filename.
For a bounded run, use `--limit 1`. The default is one transfer at a
time. Use `--concurrency` with an integer from 1 to 4.

Configure the archive bucket first. The worker checks for an existing
object, uses a conditional upload for a missing key and reads the stored
bytes back before recording an asset. For a PDF that reached storage
before registration stopped, use `--existing-only --na-id <file-unit-id>`.
This disables uploads and checks the stored length and SHA-256 against
a fresh NARA response. A mismatch leaves the object untouched.

For a PDF with a catalog length capped at 2,147,483,647 bytes, check the
original HTTP length and strong ETag against both the first and last
byte ranges. Use `--na-id`, `--source-bytes`, `--source-etag` (without
quotes) and `--upload-journal` together. Give the journal an absolute
path in a private directory outside the repository. Check `--dry-run`
first. Keep the same journal when resuming. The worker rereads the
original and checks the hash of each saved part before reusing it.
Completion requires conditional creation and a full stored PDF readback.

Each transfer holds a five-minute lease renewed every minute. An expired
lease is eligible on the next run. A download with no identifiable lease
needs investigation. Use `--retry` for failed transfers after checking the
failure reason.

### File units with only TIFFs

Preview up to 32 consecutive scans with
`./buddy nsdap:harvest:tiffs --na-id <file-unit-id> --limit 4 --dry-run`.
The preview checks the ordered object IDs, filenames, source URLs and
saved checkpoints. Use the same file unit and limit with
`--apply --manifest <sha256> --start <page>` to copy the batch.
Repeat the preview after each batch. If a worker stopped after saving
the last scan, `--start end` finalizes the roll once the lease expires.

The command preserves the original TIFF, checks the uncompressed
grayscale pixel layout and compares its SHA-256 with a readback from
the private bucket. Catalog sizes can differ from the actual files.
Each scan keeps both sizes. An unsupported image layout or a conflicting
object stops the batch at the affected page. Stored scans still need OCR.

### Extract a verified TIFF

Use `./buddy nsdap:extract:tiffs --object-id <scan-id> --dry-run` with the
individual catalog object ID on a partial or stored TIFF roll. Preview
reads the database only. Repeat with `--apply --expect <preview-token>`
in place of `--dry-run` to reserve the scan for ten minutes. For a failed
scan add `--retry` to both commands. A new preview can reclaim an expired
reservation. Harvest and OCR take turns on the same roll.

The command checks the bucket, byte count, TIFF layout and SHA-256 before
reading the original in memory. It links one private page to the scan
through `nara_tiff_extractions`. Every result needs review, including
empty readings. The PDF card tools still require a PDF asset. This step
does not classify cards, publish members or update search.

### Extract verified original pages

Use `./buddy nsdap:extract --asset <id> --dry-run` to check availability.
A worker reserves the whole PDF for ten minutes and renews its lease
while active. An expired lease can be reclaimed. Each completed page
is a checkpoint. The asset stays partial until all page numbers within
the PDF have an extraction timestamp and an accepted processing status.

For a bounded pass, use `--start <page> --pages <count> --batch 2 --threads 1`.
With Poppler, groups of two to four consecutive pages share one render
process. The worker checks each PNG checksum and the number of images.
It renders pages individually on a gap, a warning or incomplete output.
By default the worker downloads the stored PDF to a private directory.
For a verified local copy, add `--pdf <file>` with a single asset ID.
The worker checks the byte count and SHA-256 and leaves that file in place.
Set `NSDAP_EXTRACT_RESERVE_GIB` to reserve free space on the scratch volume
(default 4 GiB).

For CPU-bound Poppler workers, use `--ppm --batch 1 --threads 1` to
stream one full RGB raster at a time. This preserves the requested DPI,
page composition and OCR settings. Allow memory for the uncompressed frame
and native input buffer. The reader checks the raster length and checksum
and retries with a checked PNG for unsupported output or frames over 64 MiB.
The default range renderer continues to use PNG.

A failed render or OCR operation stops that asset. Check `extract_error`
and retry with `--retry` after resolving the failure. A successful render
that yields no text stays in the review queue. A completed extraction
does not establish a card reading or publish a membership.

### Run private PDF extraction on a second machine

Use a trusted operator account over SSH. The coordinator runs from the
deployed application and opens the shared database locally. The worker
needs the same application revision, packaged zig-ocr, both German models,
Poppler and a private local copy of one registered PDF. It receives page
numbers only. No SQLite file, bucket credentials or listening port are
required on the worker. Use a restricted SSH command for unattended access.

```sh
bun scripts/archive-offload.ts worker /private/roll.pdf 156 8 \
  ssh -T -o BatchMode=yes archive-host \
  'cd /srv/registry/current && bun scripts/archive-offload.ts coordinator /srv/registry/shared/database/stacks.sqlite --dry-run'
```

Replace the example paths, host, asset and limit (1 to 128 pages). Inspect
the preview, check other workers and verify a fresh backup before applying.
Repeat with `--apply TOKEN` instead of `--dry-run` on the coordinator. Capture
stderr in a private log for the model hashes, worker ID, render version,
source, checkpoint digests and timings. Never put the PDF or logs in git.

The coordinator rechecks the preview under the ordinary PDF lease. One
two-page request may be outstanding. Each page runs separately at 300 dpi
on one OCR thread. The pair commits together. An interruption leaves
committed pages in place. After release or expiry, preview again to resume.
Check render and OCR failures before retrying with `nsdap:extract --retry`.
A finished request confirms private OCR checkpoints only. Review physical
cards separately before indexing.

On Linux the coordinator refuses new work when memory or I/O full-stall
pressure reaches 40% over ten seconds. If pressure reaches that level after
a pair arrives, the coordinator holds the reply in memory without a database
transaction and waits for both measures to drop below 35%. It requests no
further pages while waiting. The scheduled delays total at most 90 seconds
per job. Each checkpoint logs its scheduled delay in `pressureDelayMs`.
The start event marks the current schedule with `pressureVersion` set to 2.
The coordinator checks again after one second, then two seconds, then
every four seconds. This catches brief recoveries between longer stalls.
The receipt check also accepts the previous unversioned schedule with
an eight-second cap. Both schedules limit the last interval to the
remaining budget. Scheduled delay is
worker telemetry. Wall-clock timestamps cannot independently prove how
long the process slept. Older logs without the field remain readable.
Low free memory, disk space or inodes still stop the job immediately.
After an interrupted run, check the stored receipts before resuming.

On a dedicated Linux operator, add `--readers=12` after the page limit
and before the SSH command in both the preview and the apply run. Start
small. Use at most 16 readers, fewer than the available CPUs, and allow
at least 1.5 GiB per reader plus 1.5 GiB in reserve. The default is one.
Each reader retains its own model pair. The coordinator sends the exact
missing page sequence only after claiming the roll. The worker may read
ahead by up to two pages per reader across that sequence, with at most one
active render or recognition per reader. Only the next requested pair can
be submitted. Discard any uncommitted work on interruption and use a new
preview. Receipt RSS measures the largest sampled reader, so monitor total
host memory and the renderers separately.

To check a completed batch, capture the worker's stderr alone in a new
private file (`umask 077`). Pipe that JSONL log back to the trusted host.

```sh
ssh -T -o BatchMode=yes archive-host \
  'cd /srv/registry/current && bun scripts/archive-receipts.ts /srv/registry/shared/database/stacks.sqlite' \
  < /private/batch.jsonl
```

The read-only check compares each checkpoint digest with its stored page
numbers, text and confidence in a single snapshot. It reports review and
empty counts, render and OCR timings in milliseconds, and sampled worker
RSS. The checkpoint window runs from lease acquisition to the last commit.
It excludes setup, preview and human verification. Use only trusted
logs because the check cannot establish authorship. Keep shell timing
output and SSH diagnostics separate. Investigate any truncated log or
changed row. Inspect the saved pages and preview again before resuming
an interrupted batch.

If a job ends early with a final `partial` event, preserve the original log.
Pass `--interrupted` after the database path to audit its JSONL events.
This requires at least one saved pair and checks every available digest.
The report marks the run as interrupted. It excludes up to two trailing
page timings from all totals and reports their count as
`uncommittedTimings`. If those pages are already stored, the status is
missing or a digest disagrees, inspect the live rows before retrying.
Always generate a fresh preview from the database to resume.

### Audit extraction and card evidence

Run `./buddy nsdap:quality:audit --after 0 --limit 100` against a migrated
database. Keep the JSON private. Each batch reads up to 1,000 registered
pages in ID order. Save the report before passing `nextAfter` to the next
call. The cursor advances over clean pages too. When `hasMore` is false,
keep the cursor for new pages. Periodically revisit older ranges for
amendments and start a new pass when the rule version changes. The coverage
command below checks for missing pages. Audit members separately to
catch records without a page link.

Group open findings by `key` within each rule version. A later clean run
does not resolve a finding. Recheck claims and the original before review.
The `claimed` flag includes page review claims and worker reservations
on the source, including those on neighboring pages in retake reports.
The audit, coverage and filing checks respect extraction or download in
progress and any remaining owner or expiry, even a past expiry. Wait for
the owning workflow to release the reservation before reviewing the page.

A critical finding means the source chain needs investigation. A missing
driver or text on an `ok` page says nothing about whether it was blank.
Short output (up to eight characters at confidence 90 or above) can come
from a fragment, date stamp or film number. Check the full frame.

On unreserved pages, `candidate-number-prefix` flags a staged five to
seven digit proposal that matches the beginning of a longer labeled
OCR sequence of up to eight digits. The check tolerates spaces, commas
and periods on one line. A bare `Nr.` must start the line. Inspect the
stamp, nearby numbers and other cards before deciding whether digits
were lost. The report omits the readings. Revisit earlier pages with
staged proposals when adopting this check.

For a possible repeat-filming notice, `context` lists registered pages
within eight PDF pages on either side. Use `nsdap:cards:frames` with the
verified PDF to inspect the entire interval, including gaps. A reference
slip can recur several pages later with unrelated cards in between.
Compare the actual exposures before linking anything. Neither a notice
nor matching names establish that two frames show the same cards.

### Audit indexed members

Run `./buddy nsdap:quality:members --after 0 --limit 100` on a migrated
database. This read-only audit walks up to 250 **member IDs** per batch.
Keep its private JSON and cursor separate from page reports. Save each
batch before resuming with its `nextAfter`. Revisit old IDs after changes.
Group findings by version and key. Check reservations again before review.

The audit checks for missing pages, incompatible frame dispositions and
missing primary cards. It reloads both card positions, including prior edit
checks, and compares the member with the primary reading for its number.
It reports differing normalized field names and checks the stored source
JSON separately. A broken second position can prevent validation of the
whole frame. A disagreement may reflect a legitimate correction. Inspect
the original and review history before acting. Agreement checks internal
consistency only. It cannot verify an original transcription or the live
search document.

### Reconcile source pages and physical readings

Run `./buddy nsdap:quality:coverage --na-id 42 --after 0 --limit 50`
with the actual NARA file unit ID. Save the JSON privately. Resume with
`nextPage` on the same inventory, including intervals with no page rows.
Each batch covers up to 250 consecutive ordinals. The denominator is the
verified asset's recorded PDF page count or the TIFF-only catalog count.
If the source, length or rule version changes, start a fresh pass.

An `unavailable` ordinal lacks a TIFF scan row. An `unregistered` ordinal
has a source but no page. Revisit `reserved` ordinals after claims clear.
Check `inconsistent` links against the original before review. These four
states are excluded from the registered totals. For registered pages,
`positioned` counts physical reading rows, including corroborating forms.
`members` counts index rows. Partial readings and other dispositions have
separate presence flags. Counts measure recorded coverage only. Run the
source audit as well and inspect whole frames for additional cards.

On pages without positioned readings or other card dispositions, two
different OCR headings can suggest a form (`form-without-reading`) or
an administrative field (`card-issuance`). On a page with one positioned
reading, `mixed-forms` suggests headings from two different layouts.
Group cues by rule version, file unit, ordinal, source digest and cue.
Inspect unflagged pages too. Neighboring fragments can supply headings
and OCR can miss them entirely. Keep issuance separate from application
and admission.
Never associate a reverse side with a person by proximity alone.

### Check how a roll code affects review proposals

The letter in a catalog roll code can differ from the first letter of
the surnames on its cards. The [NARA download guide](https://github.com/usnationalarchives/nsdap)
distinguishes the roll number from the name description. NARA describes
the latter as machine-assisted and staff-reviewed. Check the actual
exposure before interpreting either one.

Run `./buddy nsdap:quality:filing --asset 1 --after 0 --limit 50` on a
verified, unreserved PDF. It reads up to 250 registered pages in PDF
order and compares the raw index parser with and without the code letter.
Use the same `--min-confidence` as the index. Save the private JSON and
resume with `nextPage` on the same asset and digest. The command counts
reserved, previously documented and ineligible pages separately. Revisit
reserved pages when their claims clear.

`suppressed` means only the run without the letter proposed a reading.
`introduced` means only the run with it did. Check both the name order
and the number even if only one changed. A segment is an OCR split,
which may span several cards. Use the page, digest and OCR revision to
recheck the complete frame. A disagreement warrants review. Neither
reading is accepted, imported or published by this command.

### Compare two sets of field readings

Run `./buddy nsdap:quality:compare --file /private/pair.json` locally.
Use one field, sampling stratum and evidence tier per packet. Freeze
references before reading predictions. Keep the packet, manifest and
report private. The command needs no database or OCR model.

| JSON property | Contents |
| --- | --- |
| `tier` | `human-adjudicated`, `archival-corroborated`, `ai-assisted` or `synthetic` |
| `references` | Array of `{ key, cluster, expected }` |
| `before`, `after` | Each has a `digest` and a `predictions` array of `{ key, text, confidence }` |

Use lowercase SHA-256 digests. Derive each key from the original digest,
ordinal, physical position and field. Use the same key across crop changes.
Group related exposures under one cluster digest. Keep a private manifest
per run with the engine, platform, model, crop coordinates, input digests
and settings. Supply its digest with the predictions. The report hashes
the packet itself. Verify the declared tiers, clusters and manifests
independently. They cannot prove that a sample was held out.

Include every key once in each array. Use a literal string for a known
reading, `""` for a confirmed negative control and `null` for an unresolved
reference. Use `null` for both text and confidence on abstention. Otherwise
give nonblank text and a confidence from 0 to 100 or `null` if unavailable.
Limit packets to 4 MiB, 500 cases and 256 Unicode code points per field.

Divide exact and attempted counts by positive references. Abstentions
count as deletions. Divide character and word errors by characters and
words respectively, leaving rates undefined for empty denominators.
Character scoring preserves spacing and punctuation. Words split on
whitespace. Confidence bins count scored attempts on positives only,
with 100 included in the last bin. Check false positives on negatives
and attempts on unresolved fields separately. Inspect changed keys even
when totals tie. Related cases can share a failure, so avoid treating
them as independent trials.

#### Check confidence against exact matches

Add `--calibration` to the same comparison command to include a
`calibration` section. Use the score for the field under test. A page
average cannot tell you how confident the reader was in one number.

For each run, the reliability bins include only positive references
with a scored proposal. Bins are ten points wide, start at their stated
minimum and include 100 in the last bin. The report treats confidence
divided by 100 as a proposed probability of an exact match. `brier` is
the mean squared error of that probability against the binary result.
`ece` averages the absolute gap between mean probability and observed
accuracy in each bin, weighted by the bin's share of scored proposals.
Both are diagnostics. Check how the engine defines its scores before
interpreting them as probabilities.

Each threshold includes scores at its minimum. For positives, `coverage`
divides accepted proposals by **all** positive references. `risk` divides
errors by accepted proposals. Missing scores and abstentions never
qualify, even at zero. Empty denominators give `null`. Negative controls
and unresolved references have separate counts of qualifying proposals.
The main comparison still counts all attempts, including unscored ones.

Check `common` for exact matches lost and gained on positives that both
runs accepted at the same threshold. A fall in risk can accompany a loss
of coverage. Report both and inspect the changed keys. Scores weight
each field equally. Cluster counts indicate how many groups contributed.
For unequal sampling probabilities or related records, use the sampling
design for population estimates and uncertainty. No threshold here
changes the review or publication rules.

### Draw release and holdout candidates

Before viewing any images, freeze the sampling frame and run
`./buddy nsdap:quality:sample --file /private/plan.json`. The command
reads up to 4 MiB of local UTF-8 JSON. Keep the input, output, source
mapping and seed private. It reads no database and makes no reservations.

| Plan field | Meaning |
| --- | --- |
| `seed` | 32 random bytes as 64 lowercase hex characters, generated once for the study |
| `perArm` | Clusters per stratum for each of the two groups, 1 to 500 |
| `perCluster` | Maximum pages to draw per selected cluster, 1 to 100 |
| `clusters` | One object per group of related sources, at most 10,000 |

Group all copies and revisions of a roll together. Merge related groups
before sampling, including known links through other groups. Give each
cluster a unique `key` (a private SHA-256 digest in lowercase hex), one
integer `stratum` from 1 to 100 and a `pages` count from 1 to 10,000,000.
Freeze the mapping from one-based ordinals to original scans. Use a
stable order across file units and account for missing registrations.
Set `status` to `eligible`, `exposed`, `reserved` or `unknown`. Withhold
the entire cluster if any part is ineligible. Document the reasons and
how the strata were chosen. Include excluded clusters in the manifest.

The sampler ranks eligible clusters within each stratum using the seed.
It draws disjoint `release` and `holdout` groups, then samples ordinals
without replacement, taking every page of a short cluster. It rejects
underfilled strata and plans exceeding 10,000 requested pages in total.
The output includes a digest of the exact input bytes, denominators,
exclusion counts and the selected keys and ordinals. Keep both groups
apart throughout development. Never reroll the seed to replace a
difficult example. Record unresolved, unavailable and deferred draws.

For one group, the inclusion probability of an eligible page is
`perArm / eligible * min(1, perCluster / pages)`, using the stratum's
eligible cluster count and that cluster's page count. Account for the
sampling weights and clustering before estimating error rates. Excluded
sources are outside that estimate. Recheck claims, overlap, historical
use and original checksums before use. A draw alone cannot establish
independence or supply a verified answer.

### Check evaluation overlap

Before comparing recognition runs, use
`./buddy nsdap:quality:overlap --file /private/overlap.json`. The command
reads one local JSON object with two nonempty arrays, `exposed` and
`candidates`. Include every example used for training, exemplars, tuning
or development in the first array. Include the proposed evaluation set
in the second. Changing the validation percentage can move a previously
seen roll into evaluation. Keep the actual inputs and split settings
with each run.

Each example has five required properties. Use lowercase SHA-256 digests
and the same derivation on both sides. Keep identifiers and their mapping
private. Leave names, labels and predictions out of the manifest.

| Property | Digest input |
| --- | --- |
| `key` | Stable sample identifier across crop and label revisions |
| `source` | Original source file bytes |
| `roll` | Uppercase collection and roll label joined by a slash |
| `crop` | Actual crop bytes supplied to the reader |
| `families` | Array of up to 16 digests for related exposures, physical cards or reviewed duplicate groups. Use an empty array when unknown. |

Candidate keys must be unique. Include earlier revisions on the exposed
side even when they share a key. Use at most 8,000 rows in total and
4 MiB per manifest. Keep connected groups together. Independent checks
on chunks can miss links that span the chunks.

The report pins the input bytes with `packet`. Each overlap lists a
zero-based candidate index and its matching properties. A shared family
digest counts as one reason. The `direct` count includes each candidate
once. The `linked` count covers additional candidates connected through
other candidates, such as a revised crop shared across rolls. Withhold
both groups pending review. A match cannot establish a person's identity.
The `unlinked` count only covers the supplied evidence. Check manifest
completeness, near-duplicate images and usage history independently.

### Measure original frame review

On a private operator machine with room for an extra PNG and renderer,
run the serial and prefetched readers on the same frozen sample.

```sh
umask 077
bun scripts/archive-review-bench.ts /private/roll.pdf \
  < /private/cohort.json > /private/measurements.json
```

Supply a JSON object with the original PDF `sha256`, one reference `tier`
as above and a `positions` array. Each entry needs a PDF `page` starting
at 1, physical `position` (1 or 2), `cluster` digest, literal full `name`
and membership `number` as strings. Keep leading zeros. Use `null` for
unresolved and `""` for a verified absence. Include all sampled positions
and negative controls before running either reader. Keep each roll and
duplicate identity cluster in one evaluation split. The operator verifies
the split, labels and provenance. Use 2 to 64 distinct pages and up to
128 positions per run. Limit input to 256 KiB.

Both runs use the German models, 200 dpi whole pages and the original
name and number close-ups. Groups of up to four pages alternate which
reader runs first. The report compares the entire OCR result and PNG
digests. It scores the literal name and number proposals separately.
Ambiguous proposals count as abstentions. No proposal is approved.
Keep the report and the application revision with the private cohort.
The process exits unsuccessfully on changed evidence or a failed run.

Group wall times include rendering and recognition. CPU and sampled RSS
cover the Bun process alone. Measure renderer costs separately. Source
verification, setup and scoring are outside these times. Run on an idle
host for timing comparisons.

### Review physical cards before indexing

Two people on a single frame can have identical names. Inspect the whole
frame and keep each number, name and date on its own card. Preserve the
spelling on the image. Leave uncertain optional fields out. If the number
or name is ambiguous, keep the card open.

For a blind reading, start with the original PDF. This command verifies
the roll checksum and emits one link per page in film order. It works
without OCR or name strips and includes pages missed by extraction.

```sh
./buddy nsdap:cards:frames --asset 14 --pdf /private/rolls/14.pdf --start 31 --limit 10
```

Open each link in a local PDF viewer. For an image reader, add
`--images /private/frames-31` to write full pages to a new directory.
Keep this directory and the JSON lines private. A null `nara_page_id`
means the page has yet to be registered. Keep its reading separate until
extraction registers the page. Use the numeric position on the original
frame even when only the lower card is legible. Record your reading as in
step 3, then compare with the existing evidence before importing it.

When reading several frames with `--read-names` or `--read-numbers`, add
`--prefetch` on an operator machine with spare CPU and memory. It starts
one full-page PNG while the preceding frame is being read. The same PDF,
resolution, crop checks and output order apply, including repeat checks.
Allow space for an extra renderer and PNG. This option supports whole
pages up to 300 dpi. Close-ups retain their original resolutions. A changed
PDF, unexpected page or failed render stops the review.

Use `--missing-ocr` to inspect registered frames with a missing OCR driver
or empty text, including pages marked `ok`. A faint stamp or marginal note
can survive on an apparently blank back. The filter skips reserved frames,
keeps prior readings hidden and counts matches toward `--limit`. Resume at
one past the last page returned. Omit the filter to include unregistered
pages. Neither mode changes the extraction or review status.

Add `--check-repeats` to compare each rendered frame with the two PDF
pages on each side, even beyond the requested range or across gaps in a
pending queue. Extra pages render in memory for comparison only. They receive
no OCR, produce no images or output rows and do not count toward `--limit`.
`possibleRepeat` identifies an earlier exposure. `followingRepeat` identifies
a later one. Each gives the page number and an ink similarity score.
The check centers single cards surrounded by blank paper and allows
small shifts and tilts on each half of the frame. Both halves must
match in layout and detail. The score reflects the weaker layout match.
The check ignores scans with less than a quarter of the ink energy on
the left, where the name usually appears. This reduces false matches
between card backs with the same printed table.
Similar forms can still match, and faint or heavily shifted cards can
be missed. Inspect both originals before recording
a repeat in step 3. This check never skips pages or saves decisions.

When several pages were photographed again as a group, use
`--repeat-radius 8` to check up to eight pages on each side. This
option enables the comparison and accepts whole numbers from 1 to 32.
Wider searches take longer. Overlapping ranges share a single render
of each page, and only the selected pages appear in the output.

```sh
./buddy nsdap:cards:frames --asset 29 --pdf /private/rolls/29.pdf --start 306 --limit 3 --repeat-radius 8
```

Use `--single` to check for a missed second card without seeing the
first transcription. The reader walks the original PDF in page order
and lists unclaimed frames with one located reading. It skips partial
stamps, reference slips, repeats and crossed-out cards. Inspect the
whole page. `check_position` points to the upper (1) or lower (2) half
to check. It does not establish that another card exists.

```sh
./buddy nsdap:cards:frames --asset 28 --pdf /private/rolls/28.pdf --single --check-layout --start 1 --limit 20
```

Add `--check-layout` to estimate the layout of each original page from
its ink pattern. This works in memory without OCR or saved images.
Start with `inkLayout` values of `stacked` when looking for a second
card. Inspect `centered` and `unclear` pages too. Faint print, enlarged
forms and card backs can be misleading. The hint never removes a page
or changes the position of a reading.

To check completed names against cards that have no reading yet, run

```sh
./buddy nsdap:cards:frames --asset 27 --pdf /private/rolls/27.pdf --missing-readings --start 1 --limit 20
```

Each page appears once. `check_positions` lists the physical positions
with a completed name strip and no reading on that card. This includes
both contributor and machine labels. The list hides the text, skips
claimed pages, and leaves references, repeats and crossed-out cards to
their own queues. A partial number excludes only its own position. Read each name and number from
the original before comparing it to the stored label. Resume with
`--start` set to the last page number plus one.

For a separate pass over pages with unclaimed name strips, use `--pending-names`.
The reader opens the original PDF without reading the strip files or
showing previous guesses. It lists each page once, even if both cards
need review. `--start` is the first eligible page number to consider and
`--limit` counts matching pages. Continue from the last page number plus
one. This read-only list does not reserve work. Check for new claims
before saving a review.

Use `--recheck-names` for a blind second pass over completed AI readings.
This skips volunteer transcriptions. Both pending and recheck modes
default to the `name` field. Use `--field geborene`
for birth surnames or `--field verehelichte` for married surnames. Add
`--unlocated` to see only pages where an eligible strip for that field
still needs a card position. Compare the actual line with the original
page before assigning a position. Both cards can carry the same name.

Use `--complete-names` to see the original pages for the surname completion
queue. Check the entire name lies inside the matched strip on the cited
card before submitting a line to `nsdap:htr:review --complete-names`.

To find a stored line on the original page, add `--match-strips` to
any one name mode. This opt-in check reads the selected strip files
and renders the frame once in memory. It requires at least 100 dpi.
For example, to check the next five pages with unlocated names, run

```sh
./buddy nsdap:cards:frames --asset 5 --pdf /private/rolls/5.pdf --pending-names --unlocated --match-strips --limit 5
./buddy nsdap:cards:frames --asset 5 --pdf /private/rolls/5.pdf --recheck-names --match-strips --limit 5
```

Each `stripMatches` entry includes the sample ID, image digest, a
`review` object and a `match`. For each line you verify on the original,
copy its `review` object into a private JSON array for `nsdap:htr:review`.
It contains the same blind evidence as the separate export, including
the digest of the exact bytes compared. For `--recheck-names`, keep the
revision digest and use `nsdap:htr:review --recheck` for validation and
application. This protects any newer edits. Add your reading or verified
position as described above. The command checks for new claims after
rendering and stops if the page number or roll digest changed for a sample.

Use `match.bounds` in page pixels to inspect the corresponding
region. Bounds are approximate. The reader compares contrast across
the writing at 100 dpi. It considers both the strength of the contrast
and how many of the same strokes appear on the page. A dark patch can
outscore a faint line on contrast alone, so the reader checks the whole
strip around each candidate at half-pixel intervals. A second plausible
match or too many candidates leaves the position open. The similarity
score measures image agreement only. A null match can also mean faint ink
or a different scan scale. The check assumes
600 dpi samples. It never assigns positions, accepts text or saves images
unless you separately request full pages with `--images`.

Combine `--match-strips` and `--ocr` to check the edges of a stored name
against the field detected on the full page. Each `stripMatches` entry
then includes `nameCoverage`. Its `outside` values show how many page pixels
the detected field extends past each edge of the stored strip. Inspect
large gaps for missing letters. A gap can include blank space, and zero
does not guarantee a complete name. The detected `position` comes from
the page. Compare it with the recorded card using `samePosition`, which
is null for an unlocated strip. Coverage is null unless a unique field
overlaps more than half the shorter span on both axes. The comparison
never changes review evidence and does not apply to optional surnames.

For a second pass, add `--ocr` to the same command. It reads each full page
in memory without creating strips or writing to the database. The private
JSON includes `ocr.text`, all words with pixel coordinates and confidence,
and suggestions grouped by field. The default is 200 dpi. For faint stamps
or overlapping dates, try `--dpi 300` or `--dpi 400` with `--images` or
`--ocr`. Larger pages take more memory and can change the reading. Check
the original before accepting a suggestion. Each rendered frame records
its `dpi`, the PDF `renderer` and its version when available. With
`--images`, the saved image is the one OCR read.

Compare `pngSha256` on the frame and on individual name and number
readings when investigating a disagreement. Equal hashes identify the
same encoded input. Different hashes can reflect either a change in the
pixels or a difference in PNG encoding. The PDF checksum alone cannot
tell you whether two machines rendered a field the same way.

- `ocr.warning_cards` flags a possible `WARNUNGSKARTE` heading above
  a card's number column. Check the position on the scan. A name on
  such a card alone does not establish membership. The other card
  on a two-card frame can be a different form.
- `ocr.names` gives the position and bounds of each name. A null `text`
  means the reader located the field and left the page reading open.
  On a centered card with a damaged name heading, the reader can
  use the adjacent or repeated Wohnung labels to find the field.
  On wider or tilted forms it checks the spacing and sideways drift
  of three later address rows. If the first address is missing, all
  three labels and a clear Name heading must be present for this check.
  On paired cards, the reader can use the cancellation, address and
  monthly report rows to locate a name when the heading is damaged.
  It leaves the page reading empty and shows the close-up separately.
  Check above the printed line for a handwritten replacement.
  A high, hyphenated given name can run past the usual edge. The
  reader keeps both halves in view when the next address row confirms
  the column boundary. The page reading keeps its original limits.
  On short name rows in the left column, the reader and sampler follow
  faint strokes crossing the top edge up to a clear margin. If the
  raised name also starts with a loop over the printed heading, they
  follow the loop to the left until the paper is clear. When the
  reader extends a field, `initialBounds` gives the earlier window and
  `bounds` includes the extra ink. On short rows a loop below the edge
  needs a continuous stroke back into the name and a clear gap below.
  On taller rows a high printed Name label can reveal a misplaced
  field. If the surname crosses the upper edge and the given name is
  visible, the reader follows both capitals up to clear paper and
  stops just below the label. The review sample keeps its lower margin.
  On wide rows the close-up follows descending strokes below
  the printed rule until it reaches a gap. Check the scan even when
  the page text and close-up agree. Both can miss a replacement.
- `ocr.occupations` gives the text, position, bounds and confidence for
  single occupations on typed cards. The reader preserves abbreviations
  and skips ambiguous lines. Check the whole line for faint prefixes,
  handwritten replacements and birth surnames before using a suggestion.
- `ocr.numbers` gives the digits, position and bounds of membership
  numbers. Typed cards usually place the number beside the admission
  heading. On older forms, look for it between `Mitglieds Nr.` and
  `Vor- und Zuname` or `Zu- und Vorname` on the name line. For example,
  `9 590 857` appears as `9590857`. The confidence is the lowest OCR
  score among the words carrying the digits. A high score can still
  include a wrong digit. Check the original before recording a number.

Possible reference slips retain their page text and omit field
suggestions. An empty list leaves the field open for visual review.

Use `--read-numbers` to compare each located number against close-ups
from the original PDF at 300 and 600 dpi. It includes `--ocr` and uses
`pdftoppm` and the German `deu` model. It works alongside `--read-names`.
Set `--limit 1` to read one original page. A page can contain two cards.
The reader keeps their positions separate and renders the close-ups in
memory. You can leave the roll intact.

On compact typed forms the page reader can merge the printed membership
label with the number. If the result exceeds the registry range, the
reader checks the admission heading and application row before reading the
whole label and number again. Both close-ups must show the punctuated
label and the same seven digits found at the end of the page word.
The original word is preserved in `joinedLabel`.

When page OCR attaches a comma to seven digits, the reader keeps the
original token in `punctuatedWord`. It requests close-ups only if the
surrounding labels and application row locate the field. Conflicting
readings stay unresolved.

On a typed form, a printed rule through one thousands dot can look
like a plus sign. The reader checks the complete field between the
membership and admission headings. Both close-ups must show the
same seven digits with both dots intact. `groupedWord` keeps the
original page token, `digits` keeps its digits and `focusedDigits`
shows what both close-ups read. A difference remains a conflict.
Compare all three readings with the scan before entering a number.

For numbers split into three groups, a damaged admission heading can
still lead to a check when the full membership label, name and application
row align. Both close-ups cover all three groups together. If a weak grid starts
inside the admission heading to the right, `--ocr` records that overlap
and uses the checked number. A competing OCR word or a crossed stamp
still requires review.

```sh
./buddy nsdap:cards:frames --asset 22 --pdf /private/rolls/22.pdf --start 32 --limit 10 --read-numbers
```

Each `ocr.numbers[].check` keeps both readings with raw text, dpi,
confidence and parsed digits. The comparison is `conflict` if either
usable reading differs from the page, `agree` if both match, and
`inconclusive` otherwise. A reading below 90 confidence or without a
complete plausible number contributes no digits. Check the scan even
when both readings agree. The original page digits remain unchanged.

On typed cards with damaged headings, `requiresCheck: true` marks a
tentative number box. The stamp reader only counts that box as support
when the page and both close-ups agree. For a tentative number in three
dotted groups, the reader also looks for the birth date heading above
and the admission heading to the right. Check the entire row, especially
the first digit of a number typed in groups. The reader keeps the side
margins and can omit vertical padding when a neighboring row enters the
margin and both edges of the number box are clear.

For a wide seven-digit stamp with damaged number and admission labels,
`--read-numbers` can request close-ups using the split birth date heading
above and the application row below. Both must align with the same card.
The box remains tentative. Check any disagreement against the full frame,
even when both close-ups have high confidence.

On single-column portraits, the membership number sits halfway between
`Ortsgruppe` and `Ausgetreten`. The reader checks for the district,
membership and entry headings in order. It keeps the admission heading
as `portraitEntry` and checks the number at both resolutions. When a
weak grid lands on the admission row below a confirmed number,
`admissionOverlap` identifies that row. A disagreement with either
close-up still requires review.

On a small centered residence card, look for the number beside
`Mitgl.seit` below the address. The underlined number above it belongs
to a different field. When `includesNr` is true, the box includes the
printed `Nr.` and both close-ups must read that label. A grid on a
calendar date between the birth and place labels is reported in
`dateOverlap`. The separately checked number can then appear as
`source: "field"`.

To compare a second reading without saving crops, use `--read-names`.
It includes `--ocr` and requires `pdftoppm` and the German `deu` model.

```sh
./buddy nsdap:cards:frames --asset 12 --pdf /private/rolls/12.pdf --start 56 --limit 1 --read-names
```

For each located name it reads the same region directly from the PDF
at 600 dpi in memory. Compare `ocr.names[].text` from the whole page
with `ocr.names[].line.text` from the focused reading. The line also
includes raw text, confidence and dpi. A rejected region has a null
`line`. Neither suggestion changes the other or writes a transcription.

When the reader finds the field from the form layout but the close-up
returns only an initial or picks up the start of Wohnung, look for
`typedCheck`. A second 600 dpi read isolates two words aligned with
the heading. It uses no dictionary. Selection requires both words to
match the page at 95 confidence or higher on the second read. The
reader allows a leading underline and extra spaces in the raw output.
Without `--roll-context`, the result stays in `typedCheck.line`.

On a letter-spaced surname the page may read the final letter and
comma as a separate `1,`. If the 600 dpi line also reads a digit
before the comma, the reader checks the typewriter spacing and can
request a 300 dpi read without roll context. The full name, including
the comma, must match at 90 confidence or higher.

For cursive, add `--handwriting` with a local handwriting model.
It reads each located name directly from the original page, including
both positions on a two-card frame. The model loads once per command.

```sh
./buddy nsdap:cards:frames --asset 5 --pdf /private/rolls/5.pdf --start 591 --limit 1 --handwriting /private/models/handwriting.safetensors --roll-context
```

Compare `ocr.names[].handwriting.line` and, with `--roll-context`,
`ocr.names[].handwriting.contextText` against the scan. The handwriting
pass uses its own bounds at page scale and reads the line at 600 dpi.
It leaves the printed suggestions unchanged. A high confidence score
can still accompany an incorrect name. Inspect overwritten surnames,
the ends of long names and the row below before recording a reading.

Check `handwriting.headingCheck` for a raised word and its separate
readings at 300 and 600 dpi. The reader looks for words that extend
the left margin and for corrections entirely inside a tall name field.
Inside the field it requires clear space above a crossed-out line
and a strike through the same column. Check the original page for
touching letters or faint strokes the reader can miss.

Compare `rawText` and `cleaned.rawText` with the scan at
each scale. The cleaned pass runs without a dictionary. With
`--roll-context`, a spelling suggestion in `headingCheck.contextText`
requires agreement at both scales and support from at least six other
pages within 30 pages, including pages before and after this one.
This check leaves the main name line intact. A note may be a correction
or an alternative filing name.

On wide forms, the printed divider can reveal a clipped name. When
the reader finds the divider in at least six of eight sections and
adjusts the window, inspect `handwriting.dividerCheck`. Compare
`initialBounds` and `bounds` on the page. If `selected` is true,
`handwriting.line` uses the adjusted window. Otherwise it keeps the
first reading. In either case, `dividerCheck.alternate` holds the other
reading. If `overHeading` is true, check for handwriting above the
printed heading and for a crossed-out name below it. Neither reading
establishes which name to transcribe.

To check a spelling against printed surnames on the same roll, use
`--roll-context`. It includes `--read-names` and reads the registered
pages' OCR once per command. Each card keeps its own page and position.

```sh
./buddy nsdap:cards:frames --asset 11 --pdf /private/rolls/11.pdf --start 233 --limit 1 --roll-context
```

Some surnames, such as Albert, are also common given names. The
reader can recognize a family run when four separate pages pair the
surname with four different given names on the Name line. It checks
up to 180 pages on either side for those pairs and another surname
with the same first three filing letters. A page with conflicting
pairs for the same surname cannot supply a vote. These entries help
with spelling only. Check the given name on the individual card.

Compare `ocr.names[].contextText` with the scan. The reader first
checks whether both scales support the literal name on the card.
For example, when the family names match, the full page can supply
a given name if the close-up lost a few letters to OCR substitutions.
The reader can also join letters separated by spaces or a dotted
rule. For that repair it checks up to 60 pages on each side and
requires the spelling on at least four distinct pages, with support
on both sides. At least three quarters of the nearby pages with a
single surname must agree. Neither the current page nor pages with
competing spellings count toward this vote. A missing stroke or a
split final m needs six supporting pages. A competing spelling can
rule out the repair even if it appears on a mixed page.

On typed forms, a heading or occupation can obscure the name in the
first close-up. When a damaged reading has an aligned row of words,
the reader checks that row separately in memory. If present,
`ocr.names[].typedRow` records the row's bounds, printed OCR, close-up
and roll suggestion. Its `initialContextText` keeps the earlier
suggestion. `selected` tells you whether the narrower reading supplied
`contextText`. Check both against the scan, especially when a name
has a handwritten correction.

For some disagreements, `ocr.names[].typedCheck` records one more
reading from the original PDF without a dictionary. Check its `part`
before comparing the text.

- `pair` reads the aligned name. Check `line.dpi` for its resolution.
  A third scale can confirm a disputed surname at 300 dpi when the
  page used a different resolution. If the dictionary changed a long
  given name or dropped the final letter of a surname, the reader can
  also check the tighter row at 300 or 600 dpi. This requires a literal
  match for the complete pair and a confidence score of at least 95.
  If the wide line includes the heading and adds an umlaut to the
  initial vowel, the reader isolates both words on the heading's
  baseline. It keeps the plain vowel only when a 300 dpi reading
  confirms the full pair on the page at 95 confidence or higher.
  For digit-like initials, the 300 dpi reading must preserve the family
  and the ending of the given name and reach at least 90 confidence.
  When the page omits an initial and the wide line reads a lowercase
  letter, a printed J requires the same complete pair on the aligned
  row at both 600 and 300 dpi.
- `label` checks a printed heading attached to the surname. Compare the
  two `rawText` values at 600 and 300 dpi. Both must retain every letter
  after the heading. If a page reading exists it must match the pair
  exactly. Otherwise one close-up must supply the mixed-case spelling.
- `given` reads an isolated given name at 600 dpi to check its initial.
  If selected, the suggestion keeps the surname and replaces only the
  given name. The check's `line.text` contains just the word it read.
  If the page drops a J seen in the close-up and the dictionary uses I,
  all three surname readings must agree. The isolated word must confirm
  every letter including the J in both raw and cleaned output.

Use `initialContextText` and `selected` to see what changed. The original
page, focused line and handwriting readings remain available. None of
these comparisons writes a transcription or requires a saved crop.

The whole page and the close-up share the same pixels, so the same
error can appear in both. The print and handwriting models can also
agree on the same incorrect suggestion when they use roll context.
With both models and roll context, `ocr.names[].contextOnlyAgreement`
flags a shared suggestion when no full reading without the dictionary
matches it exactly. Check these names against the original first.
A value of `false` can also mean the two suggestions differ or are missing.
When both raw lines end with an isolated letter after the same name,
cleanup can hide a gap in the handwriting or print. For a disputed
shortened reading, `ocr.names[].trailingLetters` keeps both letters and
the two initial suggestions. Both `contextText` values are then null.
Compare the raw lines with the scan before filling in the missing text.

The two models can agree on the end of a rare name and still suggest
an unrelated common name. When both raw readings share at least four
final letters and differ by at most the initial, the reader checks
distant replacements against the page and focused readings. It restores
a literal spelling only when both models read the same final word and
the page and a raw reading support the full pair. Otherwise it withholds
unsupported replacements. `ocr.names[].endingCheck` preserves the shared
ending and both previous suggestions for review.

A common family spelling can displace a rarer one. The suggestion is
absent when the roll has no usable surname evidence or the reader
rejects the region. A null suggestion means the pass returned no name.

When the dictionary suggests I and the scan shows a hooked J,
`ocr.names[].initialCheck` retains the earlier suggestion alongside the
literal reading. The reader checks the upper bar and lower hook against
the typewriter spacing. If the page already reads J, the close-up must
also support the surname and the rest of the given name. When the
reader restores surname spacing, `spacingCheck.text` can also preserve a
printed J if the full page, close-up and raw letters confirm the pair.

For a spaced surname followed by a comma, compare `spacingCheck.text`
with `spacingCheck.initialContextText`. The printed suggestion can keep
the spelling on the page when both close-ups show the same surname and
the comma occupies its own typewriter cell. A lowercase fragment after
the comma still needs review. If only its last letter differs in the
wider close-up, the suggestion keeps the ending visible on both the
page and the tight row. Check the original for a faded initial.

When a suggestion takes the surname from one reading and the given
name from another, both may show a comma after the surname. The
reader keeps it if the two words align on the page and each spelling
matches one reading exactly and differs by at most one letter from
the other. Check `ocr.names[].commaCheck` for the change.

A final comma can disappear during cleanup. When the whole page and
the raw close-up agree on the given name and comma, check
`ocr.names[].commaCheck` for the earlier and revised suggestions.
When guide dots or a printed heading interfere, the reader also checks
for a narrow tail bending left below the comma in the last typewriter
cell. Compare it with the dots on the rest of the line.

For a typewritten name with a single extra character on the page,
`ocr.names[].markCheck` records the bounds of a visible cross after the
surname or given name. Compare the strokes with the scan. The print suggestion
keeps the literal `+`. The earlier suggestion remains in
`markCheck.initialContextText`. For a tilted row, the page can read a plus
while the close-up reads a final e. The reader checks the shape of the
mark when the two word boxes overlap vertically and their character
widths agree. The reader assigns no meaning to the mark.

If a shared suggestion changes the given name substantially, look for
`ocr.names[].givenCheck`. This alternative preserves the given name
from an unaltered handwriting reading when both print readings are
close to it and nearby pages support the surname. Neither suggestion
changes. The agreement flag still calls for visual review.

Near a change of surname on the roll, a handwriting retry can check
a single extra letter. This requires six uninterrupted supporting pages
with at least two on each side. The retry must read the expected surname
in its raw output, preserve the raw given name and score at least 95.
Compare `handwriting.surnameCheck.line.rawText` with the earlier reading.

If the dictionary splits a surname and adds a second given name,
`handwriting.surnameCheck` can compare that reading with a local
surname list. A selected retry must preserve the original two raw
words. When `handwriting.spacingCheck` is present, check the spaces
against the ink on the original page, including any faded letters.

For a disputed four-letter given name, `handwriting.unfilteredCheck`
shows two readings made without strip preprocessing. Compare `low`
at 300 dpi without a dictionary and `high` at 600 dpi with local
surnames and common given names. Both raw readings must agree on
the given name, and the last three letters must match the first
handwriting pass. The earlier suggestion remains in
`initialContextText`. Check `selected` before using the new reading.

1. Run `./buddy nsdap:index --reindex` to refresh proposals on unlocated
   pages. Page OCR stays in the review queue. The indexer only publishes
   identities with a located card reading.
2. Run `./buddy nsdap:cards:queue --limit 50` to see private JSON lines
   with PDF keys, checksums, page numbers, proposals and separate name
   crops. Continue with `--after <last-nara-page-id>`. Keep these files
   outside the web root and version control.
   Use `--single` to revisit frames with exactly one located card.
   Inspect the other half for a second person. Some frames only contain
   one centered card or show the back of a card.
   Use `--neighbors` to narrow this review to pages with an independent,
   completed name label at the opposite position. It skips partial stamps,
   which have their own queue. Check both numbers and birth dates on the
   original page even when the names match.
3. Verify the PDF checksum and open the indicated page. Build a JSON array
   with one object per legible card. Copy `nara_page_id`, `page_number`
   and `asset_sha256` from the frame. Set numeric `position` (1 for upper
   or single, 2 for lower), numeric `membership_number`, `surname`,
   `given_name` and `transcribed_by`. Use an `htr:auto:` actor for automated
   readings. Put any additional observed values in `fields` using
   `birth_date`, `birth_place`, `admission_date`, `application_date`,
   `profession`, `residence`, `local_group` or `remarks`.
   On a numbered or partial card, use the optional `literal_lines` array
   for lines read directly from that position, in order. Keep original
   spacing, diacritics, punctuation and abbreviations. Include only legible
   text. Use one string per line, up to 100 lines of 500 characters each.
   These lines stay with the source evidence and never supply search fields.
   Include retained lines when revising a reading. The previous version
   remains in its history.

   Review party event dates outside 1920-1945 before importing a numbered
   or partial card. Keep the text in `literal_lines` and omit the uncertain
   event field. For example, `1.1.46.` can describe an 1846 birth. As an
   admission date it requires review. A later death annotation can use an
   explicit four-digit year.

   When the writer strikes a value and enters a correction, keep each
   legible value on its own line in `literal_lines`. Use `source_edits`
   to identify the affected field and its one-based line numbers. For
   example, with `"literal_lines": ["Schneider", "Schlosser"]`, record
   `"source_edits": [{"field": "profession", "struck_line": 1, "replacement_line": 2}]`
   and set `fields.profession` to `Schlosser` separately. The replacement
   can appear above the struck entry. If only the struck value is legible,
   omit both `replacement_line` and the active field. A partial card can
   preserve a struck number while the new stamp is still incomplete.
   Use one edit per field on a numbered or partial card. Leave unclear
   changes for review. A struck value stays private across revisions.
   If an amendment differs from the struck text only in case or spacing,
   cite the distinct replacement line explicitly. Keep both spellings
   exactly as written.

   A residence or local group may have several crossed-out entries.
   Cite each one in the same edit with `"struck_lines": [1, 2]` in place
   of `struck_line`. If the current entry wraps across lines, use
   `"replacement_lines": [3, 4]` in place of `replacement_line`.
   List the lines in source order and use each line only once. Enter
   the active value separately with one space between lines. Keep
   the individual lines as written in `literal_lines`. If a later address
   or group combines earlier lines, including a crossed-out entry, cite
   the new replacement on the card before submitting the change.

   Check the lower lines of the same card for corrections and events.
   Record `readmission_requested_at`, `readmission_approved_at`,
   `resignation_date`, `membership_deleted_at`, `expulsion_date`,
   `annulled_at`, `withdrawn_at`, `wehrmacht_departure_at` and `died_at`
   only when the event and full calendar date are legible. Keep the
   original wording of `struck_off_reason` and `arrival_from`.

   Run `./buddy nsdap:cards:queue --slips` to find possible German and English
   reference slips, including frames with no name crop. The sampler skips
   frames with paired headings to keep both names together. Verify the
   entire frame and destination on the scan. If it is a "See under" slip, use
   `"kind": "cross_reference"` and copy the destination into `see_under`.
   Keep the source, names and actor. Omit position and membership number.
   Only birth date and place belong in `fields` for a slip. A personal
   slip can also have its own `literal_lines`, including each slip in a pair.
   Preserve slash dates there if the order is unclear. For slash dates in
   `fields`, the day must come first and exceed 12. Inspect these
   separately with `./buddy nsdap:cards:queue --references`.

   For a surname index with the personal fields deliberately struck out,
   use `"kind": "surname_reference"`. Keep the frame identifiers and
   `transcribed_by`. Copy all spelling variants into `surname` as written
   and the full destination into `see_under`. Omit `given_name` and `fields`.
   Leave a personal slip open if the given name is illegible.

   For two slips on the same frame, use one `"kind": "reference_pair"`
   object with the frame identifiers and `transcribed_by`. In its `slips`
   array, put the upper slip first (`position` 1) and the lower slip second
   (`position` 2). Give each its own `surname`, `given_name`, `see_under`
   and optional birth fields in `fields`. Leave the frame open if either
   name or destination is unclear.

   When the name and number of digit positions are clear but ink is
   missing, use `"kind": "partial"` and `"number_pattern": "123?567"`.
   Use one question mark per unreadable digit. Include the position,
   names, source, actor and legible fields. Omit `membership_number`.
   For an incorrect public parser entry, include its exact identity and
   `source_raw` in `replaces`. The original row moves into the private
   evidence for this position. Run `./buddy nsdap:search:sync --recreate`
   after moving public rows. A readable neighbor can be imported in the
   same batch as a separate card.

   Use `./buddy nsdap:cards:queue --partial` to inspect these stamps.
   Once you can read the entire number, submit a full reading with
   `resolves` set to the saved pattern. The position, source, names and
   all previously visible digits must agree. The full reading keeps the
   earlier partial transcription and any original parser evidence.

   For a single card with both the number and admission date struck
   through, check the entire frame for a replacement number or readmission.
   If neither exists and the cancellation note is legible, use
   `"kind": "crossed_out"` with the source, actor, names, `struck_number`,
   `struck_date` and the original wording in `annotation`. Omit position
   and membership number. A matching unreviewed OCR row can move to this
   archive only with its exact identity and `source_raw` in `replaces`.
   Inspect the original row and the reading with
   `./buddy nsdap:cards:queue --crossed`. After moving a public row, run
   `./buddy nsdap:search:sync --recreate` to remove the stale document.

   Two different forms on the same page can document one member. Read
   each independently. If the membership number, surname, given names,
   birth date and admission date all agree, choose the source for the
   index and submit it as a normal reading. On the other reading set
   `corroborates_position` to the position of that source. For example,
   if the lower form supplies the index entry, the upper form has
   `"position": 1` and `"corroborates_position": 2`. Include both dates
   on each reading. Keep addresses, occupations and other details with
   their own forms. The name and stamp comparisons use both positions.
   The index and page parser count the member once.

   Compare apparent repeat exposures side by side. If the entire pair or
   single card is identical, locate every card on one frame first. On the
   extra exposure use `"kind": "repeat"`, the frame identifiers, digest and
   actor, plus `original_page_id` and `original_page_number` from the
   frame with the readings. Include a `cards` array in position order.
   For each card supply `position`, `membership_number`, `surname`,
   `given_name` and the recorded `birth_date` when present. If one stamp
   is incomplete on both exposures, supply its exact `number_pattern`
   in place of `membership_number`. The other card must have a complete
   number. Resolving the stamp later flags the comparison for review.
   Both frames must belong to the same PDF. Run `./buddy nsdap:cards:queue --repeats`
   to recheck each comparison after corrections. A false `matches` value
   flags a discrepancy with the current readings.

   When a pair was photographed again as two separate cards, locate the
   single cards first. Record the paired exposure as a repeat with two
   entries in `cards`. Put `original_page_id` and `original_page_number`
   on each entry instead of the frame. Keep positions 1 and 2 in the
   order shown on the pair. Each entry must match the only card on its
   own page in the same PDF, including the full number, names and birth
   date.
4. For an existing unreviewed record, include its current `id`,
   `membership_number`, `surname` and `given_name` in `replaces`. Amending
   a located machine reading also requires the exact previous
   `nsdap_members.source_raw` string in `replaces.source_raw`. Include all
   retained fields in the new reading. Omitted fields will be cleared.
   The importer saves the prior evidence and rejects stale or disputed rows.
5. Back up the database and validate with
   `./buddy nsdap:cards:import --file cards.json --dry-run`. Repeat without
   `--dry-run` to commit the batch. Run `./buddy nsdap:search:sync` and check
   the published records against the database.

`./buddy nsdap:cards:eval` compares raw OCR with the located readings.
`numbers` counts unique number matches on the same frame. `identities`
also requires both names. Missing and ambiguous predictions count against
coverage. An unmatched proposal may refer to an unread second card.
Agreement with a machine reading still needs independent verification.

Run `./buddy nsdap:cards:names` to compare all completed name labels with
located readings. A crop with a known position can only match that card.
The separate `unpositioned` totals describe agreement anywhere on a frame.
`exact` requires the full surname-first line. `formatted` allows changes in
case, spacing, commas, Unicode composition and name order. A fully
letterspaced surname such as `B a u e r` can match `Bauer` in either
order. One pair of letters may be joined, as in `B a u er`, when at
least three other letters stand alone and the entire surname matches.
A group of three joined letters, as in `B e i s p iel Anna`, also needs
at least three isolated letters and the complete given name. Two separate
joined pairs stay flagged for review.
On a full name line with at least five surname letters, a single comma
can occupy a space between isolated letters, as in `B a,u e r Anna`.
The original spacing and punctuation stay in the label.
A period between letters can have an optional space after it,
so `Dr.Eugen` matches `Dr. Eugen`. The comparison preserves the period
and the boundaries between given names. For a surname like `von Bauer`,
the particle may also follow the surname or the complete given names,
as in `Bauer Anna von`. The abbreviation `v.` stays distinct from `von`.
Surnames alone,
multiple matching positions and missing readings have their own counts.
Use `--details` for private JSON lines with the crop ID and matching
positions. For disagreements, `readings` lists the names at eligible
positions. On a missing or different reading, `otherPositions` flags any
other card on the frame with the same full name. Check the original
page for a misplaced crop or two people with the same name. These hints
leave the counts, labels and review status unchanged.

Use `./buddy nsdap:cards:names --differences` for a shorter private review
file. It prints only `different` rows followed by the same full totals.
Each row cites the PDF asset, checksum and page. Each eligible reading
shows the differing span in `difference.strip` and `difference.card`
after Unicode composition and removal of a shared prefix and suffix.
An empty span on one side means the other side has extra text. When
present, `readings[].remarks` shows the note from that specific card,
including a partial reading. A title or suffix may be recorded there.
The comparison still counts a difference in the name line. Check
the original page for punctuation, initials and marks on the printed
guide line before changing either reading.

To compare number stamps on separate rolls, put the source PDFs in a
private directory as `<asset ID>.pdf`. Choose assets with located cards.
For example, to train on assets 1 and 2 and evaluate on 3 and 4, run

```sh
./buddy nsdap:cards:stamps --pdf-dir /private/rolls --train 1,2 --evaluate 3,4 --details
```

The command verifies each PDF checksum, rejects repeated rolls or files and renders
frames at 1550 pixels on the long edge. It compares the full number at each
card position. With `--details` each card gets a JSON line before the totals.
The score ranks candidates within a card. It is not a probability. An
`adjacent` flag means another digit may sit just outside the detected line.
Compare `fitted` (the original grid) with `digits` (after checking the two
edges). The adjusted span runs from `start` inclusive to `end` exclusive,
in cells relative to the fitted left edge. A negative start includes the
preceding cell.

On earlier forms, widely spaced digits in an admission date can outrank
the number above it. When both grids are weak and their ranks are close,
the reader compares a five-cell lower row with a row of at least seven
cells in the same column. The upper row must have clear digits, a
stronger reading and at least 50% more detector support. Its detector
score must reach three quarters of the training threshold.

A date can also overlap the last few cells of a stamp. The reader
estimates the baseline from a clear majority of digits on the left.
It separates a shared lower row when at least two trailing cells show
the same jump in ink, every fit improves, and two adjacent cuts give
the same digits. It keeps the original grid score for row selection.

If the date affects just the last digit, the reader checks for three
dense rows below a clear dip in ink. Two cuts above those rows must
give the same stronger reading. At least three distinct spacings higher
on the page must confirm the entire number. A competing reading at
that height prevents the change.

For short readings that could fit another digit, the reader checks the
same line at six other sampling pitches. A longer reading must preserve
the original digits in place and agree at two or more distinct digit
spacings. Repeated fits at the same spacing count once, even if the
row shifts slightly. A repeated competing span still blocks the
change, even at one spacing. When a complete grid and an inferred
endpoint agree at only one spacing, the reader checks the full span
again. Three distinct spacings must read every digit clearly and
agree with the proposed number.
If two distinct spacings infer the same extra digit in the margin but
the evidence is too weak to restore it, the reader keeps the short
reading and flags it for confirmation. A high score for the visible
digits alone cannot establish the length of a number.
If the reader drops a weak digit at either end, it checks whether
another spacing reads the original number in full. A clear match
at the same position flags the shorter result for confirmation.
Two additional spacings can also locate an extra digit without
agreeing on its value. If both grids preserve every fitted digit and
score at least 0.9, a disagreement in the same margin triggers a
warning. If they agree on the extra digit but disagree on the digit
touching it, one grid must preserve the entire original number and
the other must preserve all its remaining digits. Both cases leave
the proposed number unchanged and require confirmation.
If only an inferred outer digit differs, four distinct spacings must
fit every digit clearly with higher scores to change it. A competing
aligned reading or an overlapping longer number stops this correction.
If the same short reading repeatedly ends in a margin cell, the reader
fits a longer grid on that side of the stamp. Three distinct spacings
must separate every digit clearly and agree on the full number.
A competing longer reading blocks this extra step. If a retry itself
ends in the margin, a separate grid must already show the extra digit
before the reader tries a full fit. At least two of the three spacings
must fit every digit inside the grid. If the initial grid fits the short
number exactly but shows adjacent ink, two different spacings must
place the same endpoint in the margin before the reader looks farther.
A different reading of the same span or a margin on the opposite side
stops that search.
When a weak grid splits wide digits into runs of three or more ones,
the reader checks wider spacings on the same line. At least two distinct
wider pitches must agree on the complete number and its physical edges.
If a five-digit grid has just one clear, longer reading, the reader
searches again with that length as the minimum. A second spacing
must confirm the entire stamp. Any conflicting full fit stops the change.
This check also applies when a weak five-cell date gains an inferred
prefix. If no clear reading supports that row, the reader looks for
one tightly spaced grid above it ending near the start of the date.
Two wider fits must confirm the upper number. Crossed grids and
competing clear readings prevent the switch.

When zero nearly ties with a six or nine, a worn outline can still
identify the zero. The reader traces both sides through seven rows
between the top and bottom strokes. The center must stay clear, both
sides must remain visible and all four corners must be strong.
For a taller oval with a faint corner, the reader instead requires
a broad stroke across both ends and stronger sides along the entire
opening.

A zero with a break in one side can resemble a six or a nine.
When zero is the second choice by less than 0.03, the reader checks
for a wide oval with both caps intact and six rows of clear space
down the center. One side must stay dark at the outer edge across all
six rows. The other must have strong ink except for one internal gap.

A worn zero can lose one cap and two adjacent rows in the middle
of the curve. For this shape the score gap must be below 0.02.
With a suspected nine rotated to face the same way as a six,
the reader requires a faint top, a broad bottom stroke, an unbroken
left side and a clear center. The right curve must still show ink
above and below the break and on at least one row beside it.

For less distinct outlines, `checks[].brokenZero` flags an open center between
intact top and bottom strokes. One row of faint ink beside the break
is allowed on the same side. The opposite stroke must stay strong
throughout the gap. When the usual score comparison is
inconclusive, the reader can use that shape only if four aligned
fits repeat the same number. At least three distinct spacings must
favor zero before stroke correction, including the best fit, and
that fit must improve on the original score.

For a faint digit, even the two closest guesses can be wrong. To go
beyond them the reader requires four aligned grids at three or more
spacings to agree on the full number. Two different spacings must
separate every digit clearly and improve on the original score.
If the strongest grid infers an outer digit, three complete grids at
different spacings must meet those checks. No aligned grid can disagree,
and the strongest grid must directly cover the disputed digit. The
reader then uses the strongest complete grid.

Only one digit can change. Outside a near tie, the weakest digit
can change from zero to its runner-up (six or nine) if the original
lead is under 0.05. Every supporting grid must cover the full number,
read that six or nine directly and improve on the original score.
The strongest grid must also separate the disputed digit more clearly.

A date touching a 1 can make it look like a 4. When 1 is the runner-up,
the reader checks for five rows of straight stem with no crossbar on
the left. If two other spacings clearly read the entire number with a
1 in that position, the reader keeps the original digits and flags
the stamp as unstable. The number then needs independent confirmation.
For short numbers it first checks for missing digits at either end.
The same 4 versus 1 check applies if the length and digits stay unchanged.

A 1 with a visible second stroke and an enclosed gap can also be
resolved as a zero. If the top and bottom strokes
sit closer together, the gap must stay nearly blank for five consecutive
rows with stronger ink on both sides.

When a six sits high in the grid, its left stroke can look like a 1.
`checks[].raisedSix` marks a separate tip above a gap and two sides
of a lower loop. To change the 1 to a 6, four aligned fits at three
or more spacings must move up at least two rows and read every digit
directly with a margin of at least 0.05 and a grid score of at least 0.9.

A broken loop one row lower can be legible at the original height.
For a confident 1 marked `checks[].lowerSix`, the reader requires five
distinct spacings to fit the entire number with a 6 in that position.
Each supporting grid must beat the original score and read every digit
directly with a margin of at least 0.02. A competing complete fit
prevents the change.

A worn final six can leave a broad stem, a detached tip and faint
ink along the right side of the lower loop. For `checks[].wornSix`,
four other spacings must agree on the complete number with only the
last digit changed. At least two must beat the original score with a
margin of 0.05 or more on every digit. If four spacings agree but the
score test fails or another complete fit conflicts, the original
number stays in place and requires confirmation.

When a grid stops at five digits, two spacings may show a sixth
and two more may show all seven. If the six digits match the start
of the seven, the reader checks the full width again. Four distinct
spacings must clearly agree. The first four digits cannot change.
A changed fifth digit also requires wider grids and a higher score.

A changed prediction includes `resampled.original` and `resampled.support`.
Its coordinates and `fitted` describe the selected grid. The totals count
these changes in `resampled`. For `recovered` and `lost`, the comparison
uses `resampled.original` when present and `fitted` otherwise. Inspect both kinds against the source.
When one wheel remains uncertain, `prediction.alternative` records a
competing reading if at least two distinct fits support it and at least
as many fits repeat it as repeat the prediction. Its `position` counts
from 1 at the left of the adjusted number. The prediction stays unchanged.
The command never writes readings or changes review status.

Add `--ocr` to evaluate each page with both readers. The top-level totals
still measure stamps alone. In `combined`, each position counts once as
`exact`, `different`, `missing`, `conflict`, `reference`, `invalid` or `weak`.
Disagreement and possible reference slips take precedence. An `invalid`
stamp fails the membership number rules. Five digits are the shortest
grid the detector fits. Even a perfect score can miss wheels outside it,
so a five-digit stamp without a matching page reading counts as `weak`.
Other uncorroborated stamps count as `weak` if flagged `unstable` or if
they score below 0.80 for six digits or 0.70 for seven or eight.
The reader flags a stamp when a crowded edge leaves several digits
uncertain and separate grids repeat a different reading. It also flags
unresolved disagreement over three readings of one digit, or over the
value of an extra digit at the same end of a short number.
A repeated alternative can also leave the neighboring digit uncertain.
If stronger grids at two spacings repeat an alternative, no aligned grid
confirms the original and the neighboring digit has three readings with
the rest fixed, the stamp needs confirmation. The raw prediction stays
available for inspection. `fieldOnly` counts number fields located without a stamp.
`agreed` counts matching reader outputs and `agreedWrong` counts those
that differ from the stored transcription. Inspect the original to
resolve these cases. The two readers use the same source image.

To read stamps on an original roll without looking up its answers, replace
`--evaluate` with `--scan`. For example, after a blind visual pass, run

```sh
./buddy nsdap:cards:stamps --pdf-dir /private/rolls --train 2 --scan 14 --start 1492 --limit 6
```

The command walks the PDF in order, including blanks and unregistered pages.
Each private JSON line includes a page link and two possible stamp positions.
A centered card uses position 1. When a distinct stamp appears near the
top of a frame, the reader assigns grids from the midpoint down to
position 2. A null prediction means no run was found.
A prediction can come from a date or a form label, even on an empty half.
Check the digits and the name on the same physical card before importing.

Use `--scan 27 --missing-readings` to revisit the same original pages
as `nsdap:cards:frames --asset 27 --missing-readings` with the same start
and limit. Only the training rolls supply digit examples. A scan still
shows both stamp positions for comparison. Use `check_positions` to see
which cards need a reading. The filter is unavailable during evaluation.

Add `--ocr` to the scan command to include the same whole-page text, words
and field locations as `nsdap:cards:frames --ocr`. Both readers work in memory
on the original PDF. Match `ocr.names`, `ocr.occupations` and
`ocr.numbers` to `stamps` by `position`. A missing upper name can leave the lower name first in the
list. Stamp coordinates use `stampSize`. Whole-page OCR coordinates use
`ocr.size` at 200 dpi.

With `--ocr`, scan results and detailed evaluations include `evidence` for
each position. Its `source` identifies a stamp, a field, both, a conflict,
a possible reference slip, or a missing, invalid or weak reading. The `comparison` is also
available directly on each scanned stamp. It checks for one intact
number in the whole-page OCR at the adjusted stamp coordinates, even when
the printed labels have faded. A null comparison means there was no clear
second reading there. Inspect `comparison.digits` and its `bounds` on the
200 dpi page. The result is `agree` or `different`. For equal lengths,
`differences` lists the differing digit positions from 1 at the left.
For unequal lengths it is null. Check both ends on the original even
when the readings agree. Both readers can miss the same faint digit.
If a longer numeric word extends past a short grid and shares digits
with it, `longerWord` shows the original OCR word. The reader withholds
the number even for a high-scoring stamp. Check the ends on the scan
because the longer word can also contain recognition errors.
One letter in an otherwise numeric word can be a damaged digit.
If a separate digit sits within one stamp spacing of a matching short
word on the same line, `adjacentDigit` records it for review. The reader
leaves the number unresolved and never appends the extra character.

Sometimes OCR splits one disputed wheel into two characters. If the
page word shows both competing digits side by side and matches every
other digit, `splitWheel` records the word and the reader withholds
the number. Inspect that wheel on the original.

When a stamp has a competing reading, `--ocr` checks the whole adjusted
number at 300 and 600 dpi unless the page reader already checked the
field or withheld the number. `evidence.stampCheck` includes the box on
the 200 dpi page, the raw readings and their comparison with the stamp.
Either close-up can flag a conflict, even if a whole-page word agrees
with the stamp. In that case the combined number is withheld. Inspect
both ends and the disputed digit on the original before deciding.

When the N in "Nr." touches the first wheel, it can look like an extra
digit. The reader checks the short upright and diagonal against the
height, baseline and ink of the first two wheels. This check only
applies to a leading digit inferred outside the fitted stamp.

On older cards the final digit may touch the printed "Vor- und Zuname"
heading. The reader looks for two steps down in height from the last
digit to the V and then the o. If the pair looks too heavy for a
label, the reader discounts the edge of the o only when its stroke
continues through three rows of the sampled grid.
If the heading overlaps the last digit, `labelOverlap` shows the
first word and the reader withholds the number for inspection.

A stamp detector can mistake evenly spaced letters for digits. If the
stamp spans a word in the name field on the same card, the evidence
reports a conflict and includes the matching OCR word in `nameOverlap`.
A weak grid can cover only part of a spaced surname. If the printed
Name label and both name words align and both close-ups confirm a
separate seven-digit field below, the reader keeps the grid in the
report and returns the checked field with `nameOverlap`. A second
word over the grid or a crossed stamp still requires review.
Check the number row below the name on the original page.
When a calendar date covers the same stamp grid, `dateOverlap` shows
the conflicting OCR word. A second reading can lose the dots in a date.
When OCR separates a day and named month from the four-digit year,
`dateYear` shows the second word. Both boxes must align on the same
line, cover the grid together and form a valid calendar date.
On the admission line, a day and a four-digit year around a word
can also flag a short grid when OCR misspells the month. The reader
requires the admission label beside it and leaves the date unresolved.
On compact forms OCR can join the birth date to its printed label.
If a weak grid covers that word, the reader can return the seven digits
between the membership and admission labels immediately below it.
Both close-ups must confirm the number. The joined word stays in
`dateOverlap` for inspection. Its digits can be wrong.
Even when both readings lose the dots, a short grid can fall on a
date beside a separate membership row. In that case, `otherRow` shows
the label that located the number row or identified the entry date.
Check both rows on the original before accepting any digits.
An X or two diagonal strokes across a stamp flag a possible cancellation
in `prediction.crossed`. For nearly horizontal lines, the reader requires
two long strokes with a third between them. The middle stroke must be
visible in at least four gaps covering three quarters of the spaces
between digits. The raw stamp stays visible. Combined evidence
reports a conflict even when both readers agree on the crossed-out digits.
Check the surrounding page for a handwritten replacement.
For a heavy pen stroke over one digit, `prediction.crossedDigit` gives
its position in `prediction.fitted`, starting at 1. A corrected digit
at the end can fall outside the final span. Check above it for a
handwritten correction even when the shorter number looks plausible.

For either scan or evaluation, `--details` adds `prediction.checks` in
order of increasing margin. Inspect the closest calls first. Each
`position` inside this list counts digits from 1 at the left of the
final number. `first` and `second` are the two closest matches for
the whole digit cell. `margin` is the gap between their scores.
`digit` is the result after the reader also checks the center and
stroke shapes. A large margin can still accompany a wrong digit.

[![npm version](https://img.shields.io/npm/v/stacks?style=flat-square)](https://npmjs.com/package/stacks)
[![GitHub Actions](https://img.shields.io/github/actions/workflow/status/stacksjs/stacks/ci.yml?style=flat-square&branch=main)](https://github.com/stacksjs/stacks/actions?query=workflow%3Aci)
[![Commitizen friendly](https://img.shields.io/badge/commitizen-friendly-brightgreen.svg)](http://commitizen.github.io/cz-cli/)
[![npm downloads](https://img.shields.io/npm/dm/stacks?style=flat-square)](https://npmjs.com/package/stacks)
<!-- [![Codecov][codecov-src]][codecov-href] -->

> [!NOTE]
> Stacks is in active development and usable today — every section below
> is real, runnable functionality. Expect occasional breaking changes
> while we cut the official 1.0. Feedback and issue reports are welcome.

Stacks is a rapid development framework, where the goal is to _help you_ create & maintain frontends, backends, and clouds—without having to worry about the boilerplate. _An all-in-one toolkit that meets all your full stack needs._

- Web & Desktop Applications _(including system tray apps)_
- Serverless & Traditional APIs
- Cloud Infrastructure Creation & Maintenance
- Interactive CLIs
- Framework-agnostic Component & Function Libraries
- Deployment & Release Manager _(CI & CD)_

## Convention Over Configuration

As a developer, Stacks helps you every step along the way—in beginner & expert-friendly ways, allowing you to focus on the _what & why_ of your project, all while enabling you to stay in control & ownership of your _(& your users’)_ data.

> “It is the framework’s responsibility to remove patterns that lead to boilerplate code. And Stacks is really good at that.” _- Chris_

<!-- ![Atomic UI & FX Design](./docs/assets/diagram.png) -->

## Prerequisites

Stacks runs on [Bun](https://bun.sh). You'll need:

- **Bun ≥ 1.3.11** — install with `curl -fsSL https://bun.sh/install | bash`, or upgrade an existing install with `bun upgrade`.
- **macOS, Linux, or WSL** — Windows-native is on the roadmap; today the toolchain assumes a POSIX shell.
- **Node.js is NOT required.** Bun handles the JS/TS runtime, package management, and bundling.

That's it for the framework itself. Individual features (Postgres, Redis, AWS deploys, etc.) bring their own prereqs — each is called out where it matters in the docs.

## Get Started

The fastest path, assuming Bun is installed:

```bash
bunx buddy new my-project
```

A one-line installer (`curl -Ssf stacksjs.com/install | sh`) is also planned and will appear here once it lands; for now the `bunx` form above is the supported install path.

## Usage

Stacks ships with `buddy`, a single CLI for everything you'll do day to day. The handful below covers the common workflows; the full reference is collapsed underneath.

```bash
buddy dev          # start the dev server (frontend, API, dashboard, …)
buddy build        # build for production (CLI prompts for what to build)
buddy test         # run tests
buddy migrate      # run database migrations
buddy make:action UpdateUser   # scaffold a new Action (also: model, view, job, …)
buddy --help       # show every available command
```

For the full command reference, see the collapsible section below or the [Buddy CLI documentation](https://stacksjs.com/docs/cli).

<details>
<summary>View the complete Buddy Toolkit</summary>

```bash
buddy --version # get the Stacks version
buddy --help # view help menu
# please note: you may suffix any command with the
# `command --help` flag to review the help menu

buddy install # installs dependencies
buddy add # adds a stack or dependency
buddy fresh # fresh reinstall of all deps
buddy clean # removes all deps
buddy setup # sets up the project initially
buddy setup:oh-my-zsh # optional: sets up Oh My Zsh with auto-completions & "aliases"

buddy upgrade # upgrades all dependencies
buddy upgrade -i # prompts you to select which updates to apply (wip)
buddy upgrade:dependencies # auto-upgrades package.json deps
buddy upgrade:framework # auto-upgrades deps & the Stacks framework
buddy upgrade:search-engine # auto-upgrades configured search engine
buddy upgrade:shell # upgrades the shell integration
buddy upgrade:binary # upgrades the `stacks` binary
buddy upgrade:bun # upgrades to latest project-defined Bun version
buddy upgrade:all # auto-upgrades all of the above

# if you need any more info on any command listed here, you may suffix
# any of them via the "help option", i.e. `buddy ... --help`

buddy dev # starts the frontend dev server
buddy dev -i # prompts any of the dev servers (components, functions, views, docs, or api)
buddy dev:api # starts the API dev server
buddy dev:dashboard # starts the Admin/Dashboard dev server
buddy dev:desktop # starts the Desktop dev server
buddy dev:views # starts frontend dev server
buddy dev:components # starts component dev server
buddy dev:functions # stubs functions
buddy dev:docs # starts local docs dev server
buddy dev docs # also starts the local docs dev server (colon is optional for all commands)
buddy development # `buddy dev` alias

buddy share # creates a sharable link to your local project

# for Laravel folks, `serve` may ring more familiar than the `dev` name. Hence, we aliased it
buddy serve
buddy serve:components
buddy serve:desktop
buddy serve:views
buddy serve:functions
buddy serve:docs

# building for production (e.g. AWS, Google Cloud, npm, Vercel, Netlify, et al.)
buddy build # select a specific build (follow CLI prompts)
buddy build:views # builds SSG views
buddy build:desktop # builds Desktop application
buddy build:library # builds any or all libraries
buddy build:functions # builds function library
buddy build:components # builds Vue component library & Web Component library
buddy build:web-components # builds framework agnostic Web Component library (i.e. Custom Elements)
buddy build:all # builds all your code

# `buddy build` aliases
buddy prod
buddy prod:components
buddy prod:desktop
buddy prod:library
buddy prod:views
buddy prod:functions
buddy prod:web-components
buddy prod:all
buddy production # `buddy prod` alias

# sets your application key
buddy key:generate

buddy make:component HelloWorld # bootstraps a HelloWorld component
buddy make:function hello-world # bootstraps a hello-world function
buddy make:view hello-world # bootstraps a hello-word page
buddy make:model Car # bootstraps a Car model
buddy make:database cars # creates a cars database
buddy make:migration create_cars_table # creates a cars migration file
buddy make:factory cars # creates a Car factory file
buddy make:table cars # bootstraps a cars data table
buddy make:notification welcome-email # bootstraps a welcome-email notification
buddy make:lang de # bootstraps a lang/de.yml language file
buddy make:stack my-project # shares logic with `bunx --bun stacks new my-project`

buddy migrate # runs database migrations
buddy migrate:dns # sets the ./config/dns.ts file

buddy dns example.com # list all DNS records for example.com
buddy dns example.com --type MX # list MX records for example.com

buddy https example.com/api/hello
# http [flags] [METHOD] URL [ITEM [ITEM]]
buddy http --help
buddy http PUT example.com/api/put X-API-Token:123 name=John # Custom HTTP method, HTTP headers and JSON data
buddy http -v example.com/api/get # See the request that is being sent using one of the output options
buddy http POST example.com/api/post hello=World # submitting forms
buddy http -a USERNAME POST https://api.github.com/repos/user/repo/issues/83/comments body='Great feature! :heart:'
buddy http localhost:8000 Host:example.com

buddy lint # runs linter
buddy lint:fix # runs linter and fixes issues

buddy commit # follow CLI prompts for committing staged changes
buddy release # creates the releases for the stack & triggers the Release Action (workflow)
buddy changelog # generates CHANGELOG.md

# when deploying your app/s to a remote server or cloud provider
buddy deploy # select a specific deployment (follow CLI prompts)
# buddy deploy:docs # deploys docs to AWS (or other configured provider)
# buddy deploy:functions # deploys functions to AWS (or other configured provider)
# buddy deploy:views # deploys views to AWS (or other configured provider)
# buddy deploy:all # deploys all your code
buddy undeploy # be careful: "undeploys" removes/deletes your deployed resources

buddy cloud:remove # removes cloud setup
buddy cloud:cleanup # removes cloud setup & cleans up all potentially leftover resources
buddy cloud:add --jump-box # adds a jump box to your cloud setup

# select the example to run (follow CLI prompts)
buddy example # prompts you to select which example to run
buddy example:vue # runs the Vue example
buddy example:web-components # runs the Web Component example

# you likely won’t need to run these commands as they are auto-triggered, but they are available
buddy generate  # prompts you to select which generator to run
buddy generate:types # generates types for your components, functions, & views
buddy generate:entries # generates entry files for components, functions, & views
buddy generate:web-types # generates Web Component types
buddy generate:vscode-custom-data # generates VSCode custom data
buddy generate:ide-helpers # generates IDE helpers
buddy generate:component-meta # generates component meta
buddy generate:all # runs all generators

# generates your application key
buddy key:generate # generates your application key

# manage your environment variables
buddy env:get # get an environment variable
buddy env:set # set an environment variable
buddy env:encrypt # encrypt an environment variable
buddy env:decrypt # decrypt an environment variable
buddy env:keypair # generate a keypair
buddy env:rotate # rotate a keypair

# generate your TypeScript declarations
buddy types:generate # generates types for your components, functions, & views
buddy types:fix # auto-fixes types for your components, functions, & views

buddy domains # alias for `buddy domains:list`
buddy domains:add stacksjs.com # adds a domain
buddy domains:remove stacksjs.com # removes a domain
buddy domains:list # lists all domains
buddy domains:update # apply ./config/dns.ts updates
buddy domains:purchase stacksjs.com # purchase a new domain

# test your stack
buddy test # runs test suite (unit & e2e)
buddy test:coverage # runs test coverage
buddy test:types # runs typecheck

# the CLI may be triggered in any
# of the following syntax
stx fresh
buddy fresh
bud fresh
```

</details>

Read more about the Buddy CLI in the [official docs](https://stacksjs.com/docs/cli) — every command, every flag, every prompt explained.

## Features

The Stacks framework is a harmony of several “engines” to build any web and/or desktop application, in highly scalable & privacy-friendly ways. It consists of the following engines:

### Frontend Development

_Develop dynamic UIs with helpers for atomic design, and much more._

- 🧩 **Components** _primitive to develop user interfaces_
- 🤖 **Functions** _primitive to develop business logic (and grant your UI superpowers)_
- 🎨 **UI Kit** _modern & deeply-integrated components_
- 🌐 **Web** _“a routing & templating engine that makes sense”_
- 🖥️ **Desktop** _transforms your web app into a desktop app, plus more_
- 📝 **Documentation** _markdown-based documentation, auto-generated_
- 📚 **Library** _auto-builds & manages component & function libraries_
- ⚡️ Powered by Bun, Craft, Crosswind

### Backend Development

_Develop serverless (or server) functions with countless helpers to build scalable & fast APIs._

- 🪄 **AI** _deep AI integrations to simplify building agentic workflow_
- 🤖 **APIs** _scalability & maintainability built-in_
- 🏎️ **Cache** _unified caching for DynamoDB, Redis and more_
- ⚙️ **CLIs** _create beautiful CLIs for Linux, Windows, and Mac (dependency-free binaries)_
- 🛍️ **Commerce** _own & grow your own online business with ease (SaaS-optimized)_
- 📀 **Database** _DynamoDB, SQLite, MySQL, Postgres, and more_
- 👾 **Errors** _native type-safe error handling_
- 🗓️ **Events** _functional event (front & backend) communication_
- 📢 **Notifications** _emails, SMSs, direct, and push notifications & webhooks_
- 🗺️ **ORM** _automated schemas for scale & a pretty API_
- 💳 **Payments** _unified API for one-off & subscription billing methods for Stripe_
- ⚙️ **Queues** _run any heavy workload in the background_
- 🛠️ **Query Builder** _powerful, type-safe SQL query builder_
- 💬 **Realtime** _“everything you need to build dynamic real-time apps”_
- 🧭 **Router** _smart routing, file-based or Laravel-like_
- 🔎 **Search Engine** _smart searching, advanced filtering & sorting, pagination, headless UI_
- 💾 **Storage** _a secure-by-default File API that feels right_
- 🧪 **Tinker** _a powerful TypeScript REPL_
- 🌪️ **Validation** _e2e type-safety (true frontend & backend harmony)_
- 🎯 **X-Ray** _all you need to debug, log & analyze_

### Cloud Development

_Develop & maintain cloud infrastructure with ease. “Imagine Vercel, Vapor and Forge having been unified.”_

- ☁️ **Server** _local development server & production-ready servers out-of-the-box_
- ⛅️ **Serverless** _on-demand, auto-scaling, zero maintenance_
- ⏰ **Alarms** _built-in cloud infrastructure monitoring to avoid surprises_
- 🚏 **CDN** _zero-config, low-latency, request life-cycle hooks, optimized request compressions (Brotli & gzip)_
- 🔀 **Domain** _version-controlled & zero-config domain management (e.g. DNS management)_
- 🤖 **AI** _fine-tune a foundational model using your application data_
- 📧 **Email** _secure & zero-setup <easy-peasy@custom-domains.com> mailboxes_
- 🔐 **Firewall** _native web application firewall support_
- 📦 **Storage** _unlimited cloud storage & automatic backups_
- 🚜 **Maintenance** _maintain your cloud infrastructure with ease using Buddy & Stacks_
- 🚦 **Infrastructure as Code** _version-controlled cloud infrastructure (AWS, Google next?)_

### CI/CD

_Focus on coding, not publishing._

- 🚀 **Deployment Manager** _takes the sweat out of production deployments—zero-setup push-to-deploy_
- 0️⃣ **Zero Downtime** _deploy with confidence using a zero-downtime deployment strategy_
- 📫 **Release Manager** _libraries (component & function) auto-published to npm, git helpers, and more_

### Developer Experience (DX)

Convention over configuration, while staying wholly configurable. _No more boilerplate._

- 💎 **Automated Upgrades** _no need to worry about upgrading to the latest versions, Stacks upgrades you_
- 🦋 **Pretty Dev URLs** _your-project.localhost instead of localhost:3000_
- 💡 **IDE Integration** _auto-completions, inline docs & a powerful IDE setup_
- 🪄 **Zero-Config** _yet highly configurable—convention over configuration_
- 💅 **Linter & Formatter** _auto-configured & built into your IDE_
- 💪🏼 **Type Strong** _built-in e2e type-safety_
- ✨ **Git Workflows** _committing with ease_
- 🚗 **Auto Imports** _your components & functions, including date, string, array, & object helpers_
- ⏩ **Code Snippets** _goodbye to the boilerplate code—thank you Sarah Drasner_
- 🔤 **Spell Checker** _be notified once there are typos_
- 🛠️ **Essential Utilities** _powers at your fingertips. Collections, VueUse, and more_
- 👥 **Team Management** _manage your team & their permissions_
- 🧪 **Streamlined Testing** _unit & e2e tests powered by Bun, Vitest & Playwright_

No matter whether you are a beginner or an expert, the approachable Stacks design allows you to learn at your own pace, using our thorough documentation covering every aspect of the framework. Stacks is extremely beginner & expert-friendly.

Develop beautiful, reactive, composable UIs without learning a new set of languages. HTML, CSS, and minimal JavaScript—that’s all you need to dive in now! _Or TypeScript ✌🏼_

> _An actual rapid application development framework for all Full Stack needs. Next-level simplicity & DX._

## Testing

```bash
./buddy test
```

## Changelog

Please see our [releases](https://github.com/stacksjs/stacks/releases) page for more information on what has changed recently.

## Contributing

Please see the [Contributing Guide](https://github.com/stacksjs/contributing) for details.

## Community

For help, discussion about best practices, or any other conversation that would benefit from being searchable:

[Discussions on GitHub](https://github.com/stacksjs/stacks/discussions)

For casual chit-chat with others using this package:

[Join the Stacks Discord Server](https://stacksjs.com/discord)

## Postcardware

“Software that is free, but hopes for a postcard.” We love receiving postcards from around the world showing where Stacks is being used! We showcase them on our website too.

Our address: Stacks.js, 12665 Village Ln #2306, Playa Vista, CA 90094, United States 🌎

## Sponsors

We would like to extend our thanks to the following sponsors for funding Stacks development. If you are interested in becoming a sponsor, please reach out to us.

- [JetBrains](https://www.jetbrains.com/)
- [The Solana Foundation](https://solana.com/)

## Credits

- [Laravel](https://laravel.com) _many thanks to their community_
- [Chris Breuer](https://github.com/chrisbbreuer)
- [All Contributors](../../contributors)

And a special thanks to [Dan Scanlon](https://twitter.com/danscan) for donating the `stacks` name on npm ✨

## License

The MIT License (MIT). Please see [LICENSE](LICENSE.md) for more information.

Made with 💙

<!-- Badges -->
[npm-version-src]: https://img.shields.io/npm/v/stacks?style=flat-square
[npm-version-href]: https://npmjs.com/package/stacks

[npm-downloads-src]: https://img.shields.io/npm/dm/stacks?style=flat-square
[npm-downloads-href]: https://npmjs.com/package/stacks

[github-actions-src]: https://img.shields.io/github/actions/workflow/status/stacksjs/stacks/ci.yml?style=flat-square&branch=main
[github-actions-href]: https://github.com/stacksjs/stacks/actions?query=workflow%3Aci

<!-- [codecov-src]: https://img.shields.io/codecov/c/gh/stacksjs/stacks/main?style=flat-square
[codecov-href]: https://codecov.io/gh/stacksjs/buddy -->
