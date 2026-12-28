# Published Data Agents

Guidance in this file applies to `docs/**`.
This is the most specific guidance for published artifacts.

## Output Contract

`docs/` is the published artifact directory for GitHub Pages.

- Root:
  - `docs/index.html`
  - `docs/index.json` — root contract with `schemaVersion`, Fahrplan years, the ordered
    public cause taxonomy (`causes`), and the ordered verification status taxonomy
    (`verificationStatuses`)
- Per Fahrplan year:
  - `docs/<fahrplan-year>/index.html`
  - `docs/<fahrplan-year>/index.json` — file list plus a `verification` summary
    (`source`, `sources`, `checkedTrips`, `totalTrips`, `statusCounts`)
- Per line data:
  - `docs/<fahrplan-year>/<line>.json`
- Consumer contract:
  - `docs/schemas/v1/*.schema.json`
- Per year train mappings:
  - `docs/<fahrplan-year>/train-line-definitions/*.json`
- Per article text archive (traceability):
  - `docs/<fahrplan-year>/articles/<detailID>.txt`

## Consumer Contract

Other projects (e.g. `kvv-ausfaelle-viewer`) read this data at runtime, so they cannot be updated in
step with it. `docs/schemas/v1/*.schema.json` is the contract; everything it describes is public.

- **v1 is additive.** Allowed: new optional fields, new `cause` or `status` ids, new lines and
  years. Not allowed: removing or renaming a field, changing its type or meaning, making a required
  field optional, moving a file.
- A breaking change is published in parallel under `docs/v2/` with its own schemas, while v1 stays
  complete at today's URLs until known consumers have moved. Never raise `schemaVersion` in place:
  consumers reject an unknown version.
- Document a new field in the schema in the same change; `tests/unit/consumer-contract.test.ts` fails
  on undocumented fields.
- `tripId` and `articlePath` are derived in `src/publication.ts`, never by hand.
- **Not public:** `train-line-definitions/`, `AGENTS.md`, the HTML pages' markup and the header of
  archived articles. They may change at any time.

## Article Archive Contract

Each archive is a `Label: value` header (`Quelle:`, `Stand:`, `Titel:`, `Datum:`), a `=` rule, and
the article body. Every field is stable for an unchanged article, so a diff means KVV edited
something — never add a per-run value such as a capture timestamp.

- `Titel:` and `Datum:` are the RSS item's title and publication date, i.e. the inputs the
  relevance gates and the article-age gate judged the article by. The detail page does not contain
  them, so without them a gate decision cannot be replayed. `Titel:` is folded to a single line
  (the feed's `<title>` is multi-line); folding is lossless for relevance scoring, which matches
  normalized substrings.
- Both are `unbekannt` when the feed omitted them, and are absent entirely from archives written
  before the fields existed. Those articles have left the feed and cannot be backfilled, so
  consumers must tolerate their absence rather than assume every archive carries them.
- A re-worded ticker entry now diffs the header of a file whose body is unchanged. That is a real
  KVV edit, just a different one than a body edit — read the diff accordingly.

## Data Organization Rule

Use Fahrplan years, not calendar years. Example: a cancellation on `2024-12-16` belongs to Fahrplan year `2025`.

An archive is foldered by a date the **article** states, never by the run's clock: its `Stand:`
when the page carries one, otherwise its `Datum:` (RSS publication date). About half of KVV's
notices — the imported construction ones — carry no `Stand`, and foldering those by the current
Fahrplan year made the directory depend on when the scraper happened to run: across a rollover the
same article is rewritten under the new year while the old copy stays, so one notice occupies two
paths and neither diff means what it looks like. Ten archives had already landed a year out that
way and were moved to `docs/2025/articles/`.

## Cancellation Contract

- Per-line JSON files contain `Cancellation` records from `src/types.ts`.
- Root `index.json` is the machine-readable discovery contract for consumers. Its ordered
  `causes` array is generated from `CANCELLATION_CAUSE_DEFINITIONS`; array order is display
  order, and matching keywords remain an internal implementation detail.
- `cause` and `causeKeyword` are a paired article-level classification. `causeKeyword` is `null`
  when no evidence is available, either because no rule matched or because the stored record
  predates evidence capture.
- `verification` is optional, advisory evidence from external realtime sources. It records what
  they later observed; it never changes the record's primary meaning that KVV announced a
  cancellation. Consumers must tolerate its absence, including for trips outside the source's
  rolling lookback window. Keep its `source` provenance and segment/journey evidence intact, and
  never use a verdict to delete or rewrite cancellation identity.
- The top-level verification fields remain the selected backwards-compatible verdict. When several
  providers answered, `checks` keeps their evidence keyed by source and `agreement` is
  `single-source`, `corroborated`, or `conflicting`. Never add stop counts across providers: their
  stop scopes and observation semantics differ.
- A verdict's `status` is defined by the `verificationStatuses` taxonomy in the root `index.json`,
  and per-year `index.json` tallies the statuses stored in that year's line files. Both are
  generated, so the summary cannot be edited into agreement with anything but the data.
- `journeyId` names the source journey a verdict was computed from. It is what makes a verdict
  auditable after the lookback window closes, so preserve it verbatim; it is not a data-quality
  marker and says nothing about the verdict's strength.
- `cancelled` covers both an explicit flag from the source and an inference from silence. The two
  are distinguishable from the stored evidence: an inferred cancellation has no `journeyCancelled`
  flag and `segmentCancelledStops: 0`, resting instead on `trackedAdjacentStops` or on
  `trackedOutsideSegment` against the journey remainder.
- `stand` is the source article's Europe/Berlin timestamp represented as UTC ISO time.
- `date` is the source-local trip date and must not change because of a UTC date rollover.
- Keep `capturedAt` stable when offline reconciliation corrects an already stored trip. The same
  applies to `restoredFrom`: both are provenance a reparse cannot reconstruct from article text.
- `restoredFrom` is optional and present only on hand-recovered records — the git commit their
  bytes came back from. It is **not** a quality marker: the record is the scraper's own output,
  restored verbatim. What it does tell a consumer is that the trip is not reproducible from the
  text archive, because the source article was edited to drop it. Absent on all normal records.

## Recovered Data

- **2026-07-27, `Nettro_CMS_273340` (S5).** KVV rewrote this notice in place during the day,
  dropping the ten already-departed morning trips it had listed and keeping only the two still
  upcoming — without bumping `Stand`. Reconciliation read the shortened list as authoritative and
  deleted nine of them from `docs/2026/S5.json` in commit `cc1b28b` (the tenth, 84888, survived
  in `S51.json`, whose bucket was not loaded). They were restored verbatim from `372fdaba1a` and
  stamped `restoredFrom`. The archive text no longer contains them, so a rebuild from
  `docs/2026/articles/Nettro_CMS_273340.txt` will not regenerate them. The forward-looking
  reconciliation rule (`reconcileBucket`, `src/storage.ts`) was added in response so a departed
  trip is never pruned again.

## Change Expectations

- Most `docs/**` changes should be generated by scraper runs/workflow, not hand-edited.
- If editing manually, preserve existing JSON/HTML index structure and naming.
