/**
 * Splits what went wrong in a run into two classes:
 * - **System failures** lose data or hit every article. They fail the run.
 * - **Notices** concern a single article or upcoming maintenance. They are collected in a GitHub
 *   issue (`scripts/report-notices.ts`), because a run that is red for one odd notice hides the
 *   failures that matter.
 */

import type { FahrplanProblem } from './fahrplan-readiness.js';
import { DEFAULT_LINE } from './parser/patterns.js';
import type { Cancellation } from './types.js';
import { extractDetailId } from './utils/normalization.js';
import type { CollectTripsResult } from './workflow.js';

export type NoticeKind =
  'parse-error' | 'unknown-cause' | 'unresolved-line' | 'fahrplan' | 'archive-audit';

export interface RunNotice {
  readonly kind: NoticeKind;
  /** What the notice is about: an article's detailID or a problem id. */
  readonly subject: string;
  readonly message: string;
  readonly sourceUrl?: string;
}

export interface RunVerdict {
  readonly systemFailures: readonly string[];
  readonly notices: readonly RunNotice[];
}

export interface RunOutcome {
  readonly rssItemCount: number;
  readonly result: CollectTripsResult;
  /** Trips not stored because their date lies in no known Fahrplan year. */
  readonly withheldTrips: readonly Cancellation[];
  readonly fahrplanProblems: readonly FahrplanProblem[];
}

/** Below this many articles, "all of them failed" says little about the system. */
const MIN_ARTICLES_FOR_SYSTEM_FAILURE = 3;

function articleNotice(kind: NoticeKind, sourceUrl: string, message: string): RunNotice {
  return { kind, subject: extractDetailId(sourceUrl) ?? sourceUrl, message, sourceUrl };
}

function groupBySourceUrl(trips: readonly Cancellation[]): Map<string, Cancellation[]> {
  return Map.groupBy(trips, ({ sourceUrl }) => sourceUrl);
}

function findSystemFailures(outcome: RunOutcome): string[] {
  const { result, rssItemCount, withheldTrips, fahrplanProblems } = outcome;
  const failures = fahrplanProblems.filter(({ blocking }) => blocking).map((p) => p.message);

  if (rssItemCount === 0) failures.push('The RSS feed contained no items.');
  if (
    result.articlesRequested >= MIN_ARTICLES_FOR_SYSTEM_FAILURE &&
    result.articlesWithFetchErrors === result.articlesRequested
  ) {
    failures.push(`All ${result.articlesRequested} detail pages failed to load.`);
  }
  if (
    result.articlesParsed === 0 &&
    result.articlesWithParseErrors.length >= MIN_ARTICLES_FOR_SYSTEM_FAILURE
  ) {
    failures.push(
      `No article parsed and ${result.articlesWithParseErrors.length} failed; ` +
        'KVV has probably changed its page layout.',
    );
  }
  if (result.unexpectedErrors.length > 0) {
    failures.push(`Unexpected errors: ${result.unexpectedErrors.join('; ')}`);
  }
  if (withheldTrips.length > 0) {
    const trips = withheldTrips.map((t) => `${t.trainNumber} on ${t.date} (${t.sourceUrl})`);
    failures.push(
      `${withheldTrips.length} trip(s) not stored because their date is in no known Fahrplan ` +
        'year. Extend src/fahrplan.ts, or correct a typo in src/parser/article-corrections.ts: ' +
        trips.join(', '),
    );
  }
  return failures;
}

function findNotices({ result, fahrplanProblems }: RunOutcome): RunNotice[] {
  const parseErrors = result.articlesWithParseErrors.map(({ sourceUrl, error }) =>
    articleNotice('parse-error', sourceUrl, error.message),
  );

  // An article that states no reason cannot be fixed by a keyword, so it is not worth a notice.
  const unknownCauses = result.cancellations.filter(
    ({ cause, sourceUrl }) => cause === 'unknown' && !result.causeUnstatedSourceUrls.has(sourceUrl),
  );
  const unresolvedLines = result.cancellations.filter(({ line }) => line === DEFAULT_LINE);

  return [
    ...parseErrors,
    ...[...groupBySourceUrl(unknownCauses).keys()].map((sourceUrl) =>
      articleNotice(
        'unknown-cause',
        sourceUrl,
        'The article states a reason no category matches. Extend the keywords in src/cause.ts.',
      ),
    ),
    ...[...groupBySourceUrl(unresolvedLines)].map(([sourceUrl, trips]) =>
      articleNotice(
        'unresolved-line',
        sourceUrl,
        `No line known for train(s) ${trips.map((trip) => trip.trainNumber).join(', ')}; stored ` +
          'as UNKNOWN. Add an entry to src/train-line-definitions/overrides.ts.',
      ),
    ),
    ...fahrplanProblems
      .filter(({ blocking }) => !blocking)
      .map(({ id, message }): RunNotice => ({ kind: 'fahrplan', subject: id, message })),
  ];
}

export function judgeRun(outcome: RunOutcome): RunVerdict {
  return { systemFailures: findSystemFailures(outcome), notices: findNotices(outcome) };
}
