# Scraper Agents

Guidance in this file applies to `src/**` unless a deeper `AGENTS.md` overrides it.

## Pipeline Responsibilities

1. RSS parsing (`src/rss.ts`)
   - fetch KVV RSS (`RSS_URL`)
   - parse feed items
2. Relevance and workflow (`src/relevance.ts`, `src/workflow.ts`)
   - score/filter relevant items (relevance no longer vetoes by cause; construction-only notices are kept)
   - fetch detail pages
3. Detail parsing (`src/parser/**`)
   - extract structured trip cancellations
   - handle known text/format variants
   - classify the article-level cause (`src/cause.ts`) and stamp it on every cancellation
4. Storage and indices (`src/storage.ts`, `src/site-index.ts`)
   - write `docs/<fahrplan-year>/<line>.json`
   - regenerate root/year HTML+JSON indices
5. Publication (`src/publication.ts`)
   - every tool that writes line files ends with `publishDataDirectory`, which derives `tripId` and
     `articlePath` and rebuilds the indices; `loadExistingCancellations` drops the derived fields

## Domain Rules

- Use Fahrplan years (`src/fahrplan.ts`) for storage/mapping, not calendar years.
- Keep parser behavior resilient:
  - transient article issues should not corrupt stored data
  - hard parser regressions should remain visible
- Relevance should avoid non-cancellation noise while preserving true cancellation notices. It does not filter by cause — every true cancellation is kept and tagged with a `cause` (`CancellationCause`, see `src/types.ts` / `src/cause.ts`).
- Cause classification (`classifyCauseWithEvidence` in `src/cause.ts`, with `classifyCause` a
  thin category accessor) is an ordered first-match scan over
  `CANCELLATION_CAUSE_DEFINITIONS`. Those definitions are the single source for classification
  priority and the public root-index taxonomy; never maintain a second category list. The
  classifier returns the category plus the most-specific (longest) matching `causeKeyword`
  within that category. Priority is: strike → weather → emergency → obstruction → vehicle →
  infrastructure → technical → personnel → operational → disruption → event → construction →
  unknown.
  - **`betriebsbedingt` is a euphemism, not a personnel signal.** `personnel` requires named
    staffing/sickness evidence (`personalmangel`, `krankheit…`, `fahrpersonal`); the bare phrase
    remains `operational`.
  - The technical family identifies what broke: `vehicle` for rolling stock,
    `infrastructure` for track/signals/power, and `technical` for a generic named fault.
  - `emergency` is a named emergency-services intervention (incl. `Personenunfall`).
    `obstruction` is an outside party blocking the route (Falschparker, Verkehrsunfall, Personen
    or Tiere im Gleis, behördliche Anordnung). `disruption` is the otherwise unspecified
    `Betriebsstörung`. `event` is a planned Veranstaltung/Umzug that closes the route.
  - Keywords must not collide with lower-priority wording: check a candidate against the whole
    text archive before adding it (e.g. `im gleis` alone also matches construction's "Arbeiten im
    Gleisbereich"; `behinderung` also matches accessibility wording).
  - Extension rule: add normalized keywords or a deliberately positioned category. A rising
    share of `unknown` indicates missing classification rules.
  - An `unknown` cause becomes a notice only when the article _states_ a reason (`statesCause`:
    `wegen`, `aufgrund`, `infolge`, `…bedingt`, …) that no category matched. Notices that announce
    cancellations with no reason at all are stored as `unknown` without one — no keyword can
    classify them.
- `normalizeGermanText` (`src/utils/normalization.ts`) is the canonical normalizer for German-text keyword matching, used by both `relevance.ts` and `cause.ts`. It lowercases and expands umlauts (ä→ae, ö→oe, ü→ue, ß→ss) **before** NFD diacritic stripping, then strips non-alphanumerics — so keywords spelled `ae/oe/ue` match source spellings with umlauts. Always route German keyword matching through it.
- Reconciliation (`reconcileBucket` in `src/storage.ts`) is forward-looking only. Prune a stored
  trip whose article no longer lists it **only while its departure is still ahead** — KVV's pages
  are rolling "still upcoming" lists, so dropping a departed trip is garbage collection, not a
  retraction, and pruning on it destroys the only record of that cancellation. A departed trip is
  never pruned; each retention is logged so the rule is auditable in a run's output.
  Compare trip times with `getBerlinWallClockMs` (`src/utils/berlin-time.ts`): KVV publishes
  Europe/Berlin wall clock with no offset, so a naive `new Date()` would resolve in the runner's
  zone. Any tool that rewrites stored trips must apply the same rule.
- `DEFAULT_LINE` (`UNKNOWN`) is a last resort, not a bucket. An article naming no line resolves
  from the train number (`resolveLinesWithoutMentions`); a trip that still lands on `UNKNOWN` is
  published and reported as a notice so the number gets mapped.
- `judgeRun` (`src/run-verdict.ts`) decides what fails a run. **System failures** lose data or hit
  every article (empty feed, all pages failing, no article parsing, an unexpected error, a withheld
  trip, missing definitions for the current Fahrplan year) and exit non-zero, after good data was
  saved. Problems of a single article are **notices**, written to `NOTICES_FILE` and collected in a
  GitHub issue. Do not make a single odd article fail the run: that hides real outages.
- A trip dated outside every known Fahrplan year is withheld by `saveCancellations` and returned;
  the other trips are stored.
- Storage treats `cause` and `causeKeyword` as one classification. A refetch must update both
  when either changes. Use `compareCancellationsBySchedule` anywhere cancellation files are
  rewritten so output ordering remains consistent.

## Runtime Configuration

- `RSS_URL` (default: `https://www.kvv.de/ticker_rss.xml`)
- `DATA_DIR` (default: `docs`)
- `FETCH_TIMEOUT_MS` (default: `15000`)
- `NOTICES_FILE` (default: unset) — JSON file the run's notices are written to

## Validation By Change Type

1. Any `src/**` change:
   - `npm run type-check`
   - `npm run format:check`
2. Parser/relevance/workflow changes (`src/parser/**`, `src/relevance.ts`, `src/workflow.ts`):
   - `npm run test:parser`
   - `npm run test:unit`
3. Train-line mapping changes (`src/train-line-definitions/**`, `src/train-lines.ts`, `src/fahrplan.ts`):
   - `npm run test:train-lines`
   - `npm run test:unit`
