# Test Agents

Guidance in this file applies to `tests/**`.
This is the most specific guidance for test code.

## Test Layout

- Unit tests: `tests/unit/**`
- Integration tests: `tests/integration/**`
- Shared helpers: `tests/helpers/**`

## Expectations

- Parser and relevance logic changes should add/adjust unit tests.
- Cause classification (`src/cause.ts`) and `normalizeGermanText` umlaut handling have dedicated unit tests; update them when extending keyword lists or normalization.
- Construction-only notices are now expected to be relevant (kept, tagged `cause: 'construction'`), not filtered out.
- Keep tests deterministic and fast in `tests/unit/**`.
- `tests/audit/archive-corpus.test.ts` audits every preserved archive for GTFS-known and explicit
  train-number rows. Parser changes must keep this corpus audit green, not only fixture tests.
  It skips diversion statements via the parser's own `isDiversionRow` — a rerouted train produces
  no trip. Keep using the shared predicate: a second copy here would drift from the scraper.
  Year-shaped numbers count as trains only when leading a row or labeled (`Zug 2027`), because
  GTFS has trains numbered like calendar years.
  Because it reads `docs/`, newly archived articles can turn it red with no code change, which is
  why it lives in `tests/audit/`: after each scrape, `update-data.yml` reports its failures as
  notices instead of failing the run. `ci.yml` still fails on them.
- `tests/audit/archive-relevance.test.ts` audits the same corpus for relevance recall: archives are
  written before either gate runs, so any archive that parses into trips must pass both
  `analyzeRssItem` (scored on a headline + lead-sentence reconstruction of the ticker item) and
  `analyzeDetailPage`. A gate rejecting one is silent data loss. Keyword or threshold changes in
  `src/relevance.ts` must keep it green, including its trip-less-notice precision guard.
- `tests/unit/article-archive.test.ts` verifies byte-stable archives and HTML/archive reparse
  fidelity.
- `tests/audit/archive-store-consistency.test.ts` fails while stored trips are not reproducible
  from the archive — exactly what `npm run reparse-archives -- --write-trips` would change. A
  parser, train-line or classifier fix that lands after a notice left the feed never reaches its
  stored trips otherwise (`Nettro_CMS_279494` lost five trips that way). Land the fix and its
  backfill (`--write` / `--write-dates` / `--write-trips`) in the same change.
- `tests/unit/published-data-contract.test.ts` audits every published record, including
  pre-archive ones: HH:MM times, ISO dates in the directory's Fahrplan year, `line` matching the
  file, a cause from the taxonomy, one identity per file and per year. Stop-name hygiene is held
  on parser output instead (`archive-corpus.test.ts`, "parsed archive field hygiene"), because
  some pre-archive records have no source left to repair them from.
- `tests/unit/storage.test.ts` pins the forward-looking reconciliation rule: a future trip KVV
  un-lists is pruned, a departed one is kept. Pass an explicit `nowMs` to `saveCancellations` so
  the fixtures' departures are judged against a fixed clock instead of the wall clock, which
  would flip these assertions as the fixture dates age.
- Integration tests may be slower or interact with real files; document side effects clearly.

## Useful Commands

- `npm test`
- `npm run test:unit`
- `npm run test:audit`
- `npm run test:parser`
- `npm run test:train-lines`
- `npm run test:integration`
