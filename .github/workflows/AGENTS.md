# Workflow Agents

Guidance in this file applies to `.github/workflows/**`.
This is the most specific guidance for workflow files.

## Purpose

Three workflows:

- `.github/workflows/update-data.yml` — the primary automation agent: runs the scraper on a
  schedule and publishes new data.
- `.github/workflows/ci.yml` — lint + tests + build on pull requests and on pushes to `main`
  that touch anything outside `docs/`. Data-only commits are skipped here because the scraper
  workflow audits them itself (below).
- `.github/workflows/seed-train-lines.yml` — merges the current NVBW GTFS feed into
  `docs/<year>/train-line-definitions/` and opens a pull request (branch
  `automation/seed-train-lines`). Runs monthly, and daily from 8 to 16 December. It needs "Allow
  GitHub Actions to create and approve pull requests" in the repository's Actions settings. Such a
  pull request does not trigger `ci.yml`, so the workflow tests it and states the result.

## Where The Suite Runs

The archive audits (`tests/audit/archive-corpus.test.ts`, `archive-relevance.test.ts`) read
`docs/`, so **committed data can turn the suite red without any code change** — this is not
hypothetical, it has happened. That means the suite belongs in both places:

- `ci.yml` covers code changes.
- `update-data.yml` runs both suites _after_ committing and uploading the Pages artifact, so newly
  archived articles are audited on the run that produced them while the good data still publishes.
  `npm run test:unit` fails the run. `npm run test:audit` fails for single articles, so its failures
  go to the notice issue instead.

Never move the scraper workflow's test step ahead of the commit/deploy steps: failing there
would withhold data that is already valid.

## Schedule

- Frequency: every 4 hours (6 runs/day)
- UTC times: `00:00`, `04:00`, `08:00`, `12:00`, `16:00`, `20:00`
- Trigger: scheduled + manual dispatch

## Expected Workflow Steps

1. Environment setup:
   - checkout
   - Node.js 26 via `node-version-file: .nvmrc`
   - `npm ci`
2. Build and execute:
   - `npm run build`
   - `npm start`
   - `npm run format`
3. Data publication:
   - `npm run validate-data` checks `docs/` against `docs/schemas/v1`. On a violation the data is still
     committed, but not deployed: the last valid state stays online and the run is red
   - stage `docs/`
   - commit message: `Update KVV cancellations (docs)`
   - push only if changes exist
4. GitHub Pages deploy:
   - `build-and-run` job: `actions/configure-pages` → `actions/upload-pages-artifact` (path `docs`), both guarded by `if: ${{ !cancelled() }}`; the artifact id is exported as the job output `pages-artifact-id`
   - separate `deploy` job (`needs: build-and-run`): `actions/deploy-pages`. Keep it in its own job: `deploy-pages` finds the artifact by name through a listing API that can lag a fresh upload, and running it in the upload job failed with "No artifacts named github-pages" (actions/deploy-pages#451)
   - `deploy` runs on `!cancelled() && needs.build-and-run.outputs.pages-artifact-id != ''`, not on `build-and-run` succeeding, so committed data still publishes when the scraper reported errors or the audit failed
   - `docs/` stays committed to git regardless — it is the single source of truth the scraper re-reads for reconciliation; the Pages artifact is just a copy of it
5. Post-publish audit:
   - `npm run test:unit`, then `npm run test:audit` (`continue-on-error`), against the just-committed `docs/`; both in `build-and-run` after the Pages upload
   - `npm run report-notices` appends new notices to the open issue labeled `scraper-notice`, or opens one. Each notice is posted once. Close the issue when everything in it is handled
6. Scraper verdict:
   - `Fail if scraper had errors` re-raises the `continue-on-error` scraper step's outcome

## Step Guards

Every step after `npm start` runs on a job that may already be failing, so each one states its
guard deliberately. An `if:` naming no status function (`always()`, `!cancelled()`, `failure()`)
carries an implicit `success()` and is therefore **skipped once any earlier step has failed** —
which is how the scraper's parse-error verdict went missing on runs where the post-publish audit
turned red first. A step whose only job is to report a condition must say `!cancelled() && <the
condition>`, never the bare condition.

## Failure Behavior

- Network issues are bounded by `FETCH_TIMEOUT_MS`.
- A run is red only for system failures (`src/run-verdict.ts`), failing unit tests or an undeliverable
  notice. A single unclear article becomes a notice.
- No changes: skip commit/push.
- Build/test failures should fail the workflow visibly.

## Required Permissions

- `contents: write` for commit/push.
- `issues: write` for the notice issue (`build-and-run`); `pull-requests: write` for seeding.
- `pages: write` + `id-token: write` for the GitHub Pages deploy (on the `deploy` job only).
- `environment: github-pages` on the `deploy` job.
- default `GITHUB_TOKEN` from Actions runtime.

## Repo Setting

Pages source must be **GitHub Actions** (Settings → Pages → Build and deployment → Source), not "Deploy from a branch". The workflow is the sole publisher.

## Validation Checklist For Workflow Changes

1. Run locally: `npm run dev`
2. Parser tests: `npm run test:parser`
3. Type check: `npm run type-check`
4. Formatting check: `npm run format:check`
5. Manual workflow dispatch before merge
