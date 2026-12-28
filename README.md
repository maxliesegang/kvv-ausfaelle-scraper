# KVV Ausfälle Scraper

Live data index: https://maxliesegang.github.io/kvv-ausfaelle-scraper/

A TypeScript/Node.js scraper that reads public KVV cancellation notices, extracts affected
trips, classifies their reported cause, and publishes versioned JSON data through GitHub Pages.

## What it does

- Reads the KVV RSS ticker and selects cancellation notices.
- Fetches each relevant detail page and parses the supported human-written trip layouts.
- Resolves train numbers to lines using Fahrplan-year GTFS definitions, timing signatures, and
  narrowly scoped overrides for known source conflicts.
- Applies one article-level `cause` and its matching `causeKeyword` evidence to every parsed trip.
- Reconciles successfully refetched articles with stored data so updated classifications replace
  old ones and trips removed from an article do not survive as stale records.
- Archives stable, readable article text under `docs/<fahrplan-year>/articles/` for traceability
  and offline parser regression checks.
- Regenerates the JSON and HTML indices served by GitHub Pages.

## Published data

Cancellation data is organized by **Fahrplan year**, not calendar year. For example, a trip on
2024-12-16 belongs to the 2025 Fahrplan year.

```text
docs/
├── index.html
├── index.json
└── <fahrplan-year>/
    ├── index.html
    ├── index.json
    ├── <line>.json
    ├── articles/<detailID>.txt
    └── train-line-definitions/
        ├── <line>.json
        └── ambiguous-trips.json
```

- Root index JSON:
  `{ "schemaVersion": 1, "years": ["2025", ...], "causes": [...], "verificationStatuses": [...], "schemas": {...}, "generatedAt": "..." }`
- Fahrplan-year index JSON:
  `{ "year": "2025", "files": ["S1.json", ...], "generatedAt": "..." }`

### Using the data

Start at [`index.json`](https://maxliesegang.github.io/kvv-ausfaelle-scraper/index.json) and follow
`years`, then `files` in each year's index. The files are described by JSON Schemas, linked under
`schemas` in the root index; generate types from them instead of copying field lists.

- Within version 1, fields are only added. Ignore unknown fields and expect new `cause` and `status`
  ids. A breaking change would appear at a new path, with version 1 still available.
- A train that changes line on its way is listed under each line with the same `tripId`. Count
  distinct `tripId`s for totals across lines.
- `articlePath` leads to the archived notice text, relative to the root index.
- `train-line-definitions/` is internal and not part of the contract.

The ordered root `causes` array is the public cause taxonomy for consumers. Each entry has a
stable `id`, German `label`, and German `description`; its array position is the recommended
display order. `schemaVersion` changes only when the root contract changes incompatibly.

Each line file contains cancellation records:

```json
{
  "line": "S5",
  "date": "2025-11-11",
  "stand": "2025-11-11T08:00:00.000Z",
  "trainNumber": "84763",
  "fromStop": "Rheinbergstraße",
  "fromTime": "15:51",
  "toStop": "Söllingen",
  "toTime": "16:37",
  "sourceUrl": "https://www.kvv.de/…detailID=Nettro_CMS_256858",
  "capturedAt": "2025-11-11T17:33:38.985Z",
  "cause": "operational",
  "causeKeyword": "betriebsbedingt",
  "tripId": "2025-11-11_84763_1551"
}
```

`cause` is a best-effort article-level category:

`strike`, `weather`, `emergency`, `obstruction`, `vehicle`, `infrastructure`, `technical`,
`personnel`, `operational`, `disruption`, `event`, `construction`, or `unknown`.

`causeKeyword` is the normalized keyword that selected the category. It is `null` when no evidence
is available, including `unknown` classifications and legacy records that predate evidence
storage. The field preserves classifier evidence without requiring consumers to re-read the
archived article.

Records may also contain an advisory `verification` object after the separate back-verification
job has checked bahn.expert and, for provisional recent results, Transitous. Its `status` is `cancelled`, `ran`, `partial`,
`no-data`, or `unresolved`, with stop counts recording the evidence for the announced segment and
the whole journey. This does not change the cancellation record's meaning: the record says what
KVV announced, while `verification` describes what external realtime data later observed. The
selected result keeps its `source`; when both providers answer, optional `checks` preserve each
source independently and `agreement` records whether they corroborate or conflict. The field is
optional because the providers have short lookback windows and some trips cannot be resolved.
Transitous fallback data follows the attribution and source terms listed at
<https://transitous.org/sources/>.

## Running locally

Requirements: Node.js 26 or newer (see `.nvmrc`; run `nvm use` to switch).

```bash
npm ci
npm run dev
```

`npm run dev` builds and runs the scraper. By default it updates `docs/`; set `DATA_DIR` to use
another output directory.

To build and run separately:

```bash
npm run build
npm start
```

## Commands

### Development and validation

- `npm run dev` — build and run the scraper
- `npm run build` — compile TypeScript
- `npm run build:clean` — remove `dist/` and rebuild
- `npm run type-check` — type-check without emitting files
- `npm run format` / `npm run format:check` — write or verify Prettier formatting
- `npm run lint` — run type-check and formatting checks

### Tests

- `npm test` — run every test
- `npm run test:unit` — run the unit suite
- `npm run test:audit` — check that every archived article parses and matches the stored trips
- `npm run test:integration` — run integration tests
- `npm run test:parser` — run parser regression tests
- `npm run test:train-lines` — run train-line resolution tests
- `npm run test:watch` — rerun tests on changes
- `npm run test:coverage` — generate a coverage report

The unit suite includes real article fixtures, archive/reparse fidelity, cause classification, storage reconciliation, Fahrplan-year train-line resolution,
GTFS seeding, relevance, normalization, and site-index generation.

See [tests/README.md](tests/README.md) for test organization and
[test-data/README.md](test-data/README.md) for fixture conventions.

### Data maintenance

- `npm run validate-data` — check the published files against `docs/schemas/v1`
- `npm run fetch-html-fixture -- <url>` — create a raw-HTML fixture when a regression depends on
  markup or the notice has not entered the committed article archive
- `npm run seed-train-lines -- <gtfs.zip> [--year=N]` — merge a GTFS feed into the line
  definitions and ambiguous-trip timing sidecar; see [gtfs-data/README.md](gtfs-data/README.md)
- `npm run reparse-archives -- [--year=N] [--verbose]` — read-only comparison of archived
  articles against stored trips
- `npm run reparse-archives -- --write [--year=N]` — backfill only `cause` and `causeKeyword`
  for stored trips that reparse to the same identity
- `npm run reparse-archives -- --write-dates [--year=N]` — correct trip dates from successfully
  reparsed archives without otherwise reconciling trip fields
- `npm run reparse-archives -- --write-trips [--year=N]` — fully reconcile successfully parsed
  archived articles with stored trips
- `npm run verify-trips -- [--year=N] [--date=YYYY-MM-DD] [--verbose]` — read-only check of
  completed announced segments against bahn.expert with a recent-trip Transitous fallback; add `--write` to persist
  advisory `verification` results or `--recheck` to ignore normal retry limits

The three reparse write modes are mutually exclusive. Parse failures never authorize deletion:
only successfully parsed archives participate in reconciliation. Verification waits until the
announced segment has ended plus a settling grace period, never changes trip identity or cause,
and keeps stronger evidence when the feed's short-lived detail decays.

## Configuration

- `RSS_URL` — RSS source URL; default `https://www.kvv.de/ticker_rss.xml`
- `DATA_DIR` — data and publication root; default `docs`
- `FETCH_TIMEOUT_MS` — HTTP timeout in milliseconds; default `15000`
- `NOTICES_FILE` — JSON file for articles needing follow-up; unset by default

## Automation

`.github/workflows/update-data.yml` runs every four hours and on manual dispatch. It builds and
runs the scraper, formats generated files, commits changes under `docs/`, and deploys that same
directory to GitHub Pages. A run fails only for system failures, and only after safe data has been
committed and deployed. Single articles needing follow-up are collected in a GitHub issue labeled
`scraper-notice`.

`.github/workflows/seed-train-lines.yml` merges the current GTFS feed into the train-line
definitions monthly, and daily around the December timetable change, and opens a pull request.

## Repository guidance

Path-scoped `AGENTS.md` files document the invariants and validation commands for source,
parser, train-line definitions, scripts, tests, fixtures, workflows, and generated artifacts.
Start with [AGENTS.md](AGENTS.md).

## License

Released under the MIT License. See [LICENSE](LICENSE).
