import type { Cancellation, Item } from './types.js';
import { DATA_DIR, RSS_URL } from './config.js';
import { archiveArticleText } from './article-archive.js';
import { fetchText, parseRss } from './rss.js';
import {
  findUnmappedTrainNumbersError,
  NoTripsFoundError,
  parseDetailPage,
  ParseError,
} from './parser/index.js';
import { findUnparsedTripLikeRows, leadingTrainNumber } from './parser/trip-parsing.js';
import { toArticleText } from './parser/article-corrections.js';
import { extractTripDateAnchor } from './parser/trip-dates.js';
import { classifyCause, statesCause } from './cause.js';
import { isKnownTrainNumber } from './train-lines.js';
import { analyzeDetailPage, analyzeRssItem } from './relevance.js';

const MIN_ARTICLE_AGE_MS = 60 * 60 * 1000; // 1 hour

/**
 * Fetches all RSS items. Relevance is evaluated only after an old-enough linked detail page has
 * been archived, so false negatives from either relevance stage remain available for auditing.
 *
 * @param rssUrl - RSS feed URL (defaults to configured RSS_URL)
 * @returns Every RSS item in the feed
 * @throws {FetchError} If fetching or parsing the RSS feed fails
 */
export async function fetchRssItems(rssUrl: string = RSS_URL): Promise<Item[]> {
  const rssXml = await fetchText(rssUrl);
  return parseRss(rssXml);
}

/**
 * Why an article produced no trips this run. Used for the per-run summary so the
 * GitHub Actions log shows at a glance how each RSS item was handled.
 */
export type SkipReason =
  | 'no-link'
  | 'fetch-failed'
  | 'low-rss-relevance'
  | 'low-detail-relevance'
  | 'too-young'
  | 'no-trip-details'
  | 'construction';

/**
 * Outcome of processing a single RSS item: either parsed trips or a skip reason. A parsed
 * outcome may still carry a non-fatal `parseError` (a known-number trip we dropped) — the
 * trips are saved and the error is surfaced so CI fails as a notification, not by throwing
 * away the good trips. See {@link findMissedKnownTripsError}.
 */
export type ItemOutcome =
  | {
      readonly status: 'parsed';
      readonly trips: Cancellation[];
      readonly parseError?: ParseError;
      /** True when the cause is `unknown` because the article gives no reason at all. */
      readonly causeUnstated?: boolean;
    }
  | { readonly status: 'skipped'; readonly reason: SkipReason };

function skipped(reason: SkipReason): ItemOutcome {
  return { status: 'skipped', reason };
}

/**
 * Returns a ParseError when the article dropped a trip-like row whose leading number KVV's
 * own GTFS knows — a real cancellation in a format the parser does not cover yet. It is
 * threaded alongside the parsed trips (not thrown), so the good trips are still saved while
 * CI fails loudly as a notification to add the format + fixture. This applies regardless of
 * cause: construction notices may use knowingly unsupported unnumbered formats, but a known
 * train number is still actionable evidence. A dropped row whose number GTFS does not list
 * only warns in `parseDetailPage` — absence is not proof it isn't a trip.
 */
export function findMissedKnownTripsError(
  html: string,
  trips: Cancellation[],
  url: string,
): ParseError | undefined {
  // Same text the parser saw, so a corrected row is not re-reported as a parser gap.
  const text = toArticleText(html, url);
  const parsedNumbers = new Set(trips.map((trip) => trip.trainNumber));
  // Check numbers against the Fahrplan year the article's trips run in, not today's.
  const articleDate = extractTripDateAnchor(text).date;
  const missed = findUnparsedTripLikeRows(text, parsedNumbers).filter((row) => {
    const number = leadingTrainNumber(row);
    return number !== undefined && isKnownTrainNumber(number, articleDate);
  });
  if (missed.length === 0) {
    return undefined;
  }

  return new ParseError(
    `Unparsed trip row(s) carrying a known train number in ${url}: ` +
      `${JSON.stringify(missed.slice(0, 5))}. ` +
      `This is a real cancellation in a format the parser does not cover — add a trip ` +
      `format in src/parser/patterns.ts (with a regression fixture) so it parses.`,
  );
}

export interface ProcessRssItemOptions {
  /** Archive root; injectable so workflow/archive behavior can be tested in isolation. */
  readonly dataDir?: string;
  /** Detail-page fetcher; injectable for deterministic unit tests. */
  readonly fetchDetail?: (url: string) => Promise<string>;
  /** Current time used by the article-age gate; injectable for deterministic unit tests. */
  readonly nowMs?: number;
}

/**
 * Processes one RSS item: rejects young notices, fetches and archives old-enough detail pages,
 * applies both relevance gates, then parses relevant cancellation trips.
 *
 * @param item - RSS feed item to process
 * @returns The trips parsed from the article, or the reason it produced none
 * @throws {ParseError} On a genuine parser regression (re-thrown for CI visibility)
 */
export async function processRssItem(
  item: Item,
  options: ProcessRssItemOptions = {},
): Promise<ItemOutcome> {
  const url = item.link;
  if (!url) {
    return skipped('no-link');
  }

  const ageMs = getArticleAgeMs(item, options.nowMs ?? Date.now());
  if (ageMs !== undefined && ageMs < MIN_ARTICLE_AGE_MS) {
    const ageMinutes = Math.max(0, Math.floor(ageMs / 60_000));
    console.log(
      `Skipping detail because article is only ${ageMinutes} minutes old (needs 60 minutes):`,
      url,
    );
    return skipped('too-young');
  }

  console.log('Fetching detail:', url);

  let html: string;
  try {
    html = await (options.fetchDetail ?? fetchText)(url);
  } catch (error) {
    console.warn('Failed to fetch detail page:', url, error);
    return skipped('fetch-failed');
  }

  // Preserve every old-enough linked RSS notice before either relevance decision. This makes the
  // archive an audit corpus for improving both algorithms. Never archive young notices: KVV may
  // retract provisional mistakes shortly after publishing them. The feed item's title and
  // publication date go into the archive too — they are the inputs the gates below and the age
  // gate above judge the article by, and the detail page does not contain them.
  try {
    await archiveArticleText(options.dataDir ?? DATA_DIR, url, html, {
      rssTitle: item.title,
      rssPublishedIso: toIsoPublishedDate(item),
    });
  } catch (error) {
    console.warn('Failed to archive article text:', url, error);
  }

  const rssRelevance = analyzeRssItem(item);
  if (!rssRelevance.isRelevant) {
    const reason = rssRelevance.reasons.join('; ') || 'no cancellation signals found';
    console.warn(`  -> skipping article due to low RSS relevance (${reason})`);
    return skipped('low-rss-relevance');
  }

  const detailRelevance = analyzeDetailPage(html);
  if (!detailRelevance.isRelevant) {
    const reason = detailRelevance.reasons.join('; ') || 'no cancellation signals found';
    console.warn(`  -> skipping article due to low detail relevance (${reason})`);
    return skipped('low-detail-relevance');
  }

  try {
    const trips = parseDetailPage(html, url);
    console.log(`  -> parsed ${trips.length} trips`);
    // Both checks keep their trips and report alongside them. An unmappable train number is
    // the article's own row that resolved to no line; a missed known-number row is one no
    // format matched. Either fails CI as a notification without losing what did parse.
    const parseError =
      findMissedKnownTripsError(html, trips, url) ?? findUnmappedTrainNumbersError(html, url);
    // An `unknown` cause is only actionable (extend `src/cause.ts`) when the article states a
    // reason we failed to recognize. KVV sometimes announces "einzelne Fahrtausfälle" with no
    // reason at all; flag that so the caller can report it without failing CI forever.
    const causeUnstated =
      trips.some((trip) => trip.cause === 'unknown') && !statesCause(toArticleText(html, url));
    return {
      status: 'parsed',
      trips,
      ...(parseError ? { parseError } : {}),
      ...(causeUnstated ? { causeUnstated } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    if (error instanceof NoTripsFoundError) {
      const reasons = detailRelevance.reasons.join('; ') || 'no relevance reasons recorded';
      const text = toArticleText(html, url);
      const unparsedTripLikeRows = findUnparsedTripLikeRows(text, new Set());
      const hasTripLikeRows = unparsedTripLikeRows.length > 0;

      // Construction is exempt only for its unnumbered route formats. A GTFS-known number is
      // actionable regardless of cause and must still fail loudly.
      const missedKnownTripError = findMissedKnownTripsError(html, [], url);
      if (missedKnownTripError) {
        throw missedKnownTripError;
      }

      // An article whose every row resolved to no line parses to zero trips, so it lands here
      // rather than in the success path. Its rows are valid trip rows, so nothing below sees
      // them as trip-like and it would otherwise be filed as "no trip details" — silently
      // dropping the one notification that says which number to map.
      const unmappedTrainNumbersError = findUnmappedTrainNumbersError(html, url);
      if (unmappedTrainNumbersError) {
        throw unmappedTrainNumbersError;
      }

      if (!hasTripLikeRows) {
        console.warn(
          `  -> skipping article because no trip details were listed despite relevance signals (${reasons})`,
        );
        return skipped('no-trip-details');
      }

      // Construction notices are newly admitted (they were filtered out before cause
      // classification replaced the construction veto). We do not yet parse their trip
      // formats, so a failure here is not a regression — warn and skip instead of
      // failing CI. Any other cause is something we already parse, so stay loud.
      if (classifyCause(text) === 'construction') {
        console.warn(
          `  -> skipping construction notice with unparsed trip-like lines: ${url} (signals: ${reasons})`,
        );
        return skipped('construction');
      }

      throw new ParseError(
        `Relevant article contained no trips after parsing: ${url} (signals: ${reasons})`,
      );
    }

    if (error instanceof ParseError) {
      // Surface incorrect parses so CI fails loudly
      throw error;
    }

    throw new ParseError(`Failed to parse detail page ${url}: ${message}`);
  }
}

/** A parse error and the article it occurred in. */
export interface ArticleParseError {
  readonly sourceUrl: string;
  readonly error: ParseError;
}

/**
 * Result of collecting trips from multiple RSS items.
 * Separates successful parses from errors to allow partial success.
 */
export interface CollectTripsResult {
  /** Successfully parsed trip cancellations */
  readonly cancellations: Cancellation[];
  /** Articles with a parse error (e.g., missing train number mappings), including partial ones */
  readonly articlesWithParseErrors: readonly ArticleParseError[];
  /** Source URLs of parsed articles whose `unknown` cause is due to KVV stating no reason. */
  readonly causeUnstatedSourceUrls: ReadonlySet<string>;
  /** Articles that yielded trips. */
  readonly articlesParsed: number;
  /** Detail pages requested, whether or not they loaded. */
  readonly articlesRequested: number;
  readonly articlesWithFetchErrors: number;
  /** Errors that are neither a failed fetch nor a parse error, i.e. bugs. */
  readonly unexpectedErrors: readonly string[];
}

/**
 * Collects all trip cancellations from multiple RSS items.
 * Uses Promise.allSettled to tolerate individual failures.
 *
 * This function processes all items and returns both successful results and errors,
 * allowing the caller to save valid data while still being alerted to parsing issues.
 *
 * @param items - Array of RSS items to process
 * @returns Object containing successfully parsed cancellations and any parse errors encountered
 */
export async function collectTrips(items: Item[]): Promise<CollectTripsResult> {
  const results = await Promise.allSettled(items.map((item) => processRssItem(item)));

  const cancellations: Cancellation[] = [];
  const articlesWithParseErrors: ArticleParseError[] = [];
  const causeUnstatedSourceUrls = new Set<string>();

  // Count how each item was handled so the run summary explains where trips went.
  let parsedItems = 0;
  const skips: Record<SkipReason, number> = {
    'no-link': 0,
    'fetch-failed': 0,
    'low-rss-relevance': 0,
    'low-detail-relevance': 0,
    'too-young': 0,
    'no-trip-details': 0,
    construction: 0,
  };
  const unexpectedErrors: string[] = [];

  for (const [index, res] of results.entries()) {
    const sourceUrl = items[index]?.link ?? '';
    if (res.status === 'fulfilled') {
      const outcome = res.value;
      if (outcome.status === 'parsed') {
        parsedItems += 1;
        cancellations.push(...outcome.trips);
        if (outcome.causeUnstated) {
          outcome.trips.forEach((trip) => causeUnstatedSourceUrls.add(trip.sourceUrl));
        }
        // A parsed article can still report a dropped known-number trip: keep its good
        // trips (already pushed) and surface the error so CI fails as a notification.
        if (outcome.parseError) {
          articlesWithParseErrors.push({ sourceUrl, error: outcome.parseError });
        }
      } else {
        skips[outcome.reason] += 1;
      }
      continue;
    }

    if (res.reason instanceof ParseError) {
      articlesWithParseErrors.push({ sourceUrl, error: res.reason });
      continue;
    }

    unexpectedErrors.push(`${sourceUrl}: ${String(res.reason)}`);
    console.warn('Unexpected error:', sourceUrl, res.reason);
  }

  logItemOutcomes(items.length, {
    parsedItems,
    trips: cancellations.length,
    skips,
    parseErrors: articlesWithParseErrors.length,
    unexpectedErrors: unexpectedErrors.length,
  });

  return {
    cancellations,
    articlesWithParseErrors,
    causeUnstatedSourceUrls,
    articlesParsed: parsedItems,
    articlesRequested: items.length - skips['no-link'] - skips['too-young'],
    articlesWithFetchErrors: skips['fetch-failed'],
    unexpectedErrors,
  };
}

interface ItemOutcomeSummary {
  readonly parsedItems: number;
  readonly trips: number;
  readonly skips: Record<SkipReason, number>;
  readonly parseErrors: number;
  readonly unexpectedErrors: number;
}

/** Human-readable labels for each skip reason, in the order shown in the summary. */
const SKIP_LABELS: Record<SkipReason, string> = {
  'too-young': 'too young (<60 min)',
  'low-rss-relevance': 'low RSS relevance',
  'low-detail-relevance': 'low detail relevance',
  'no-trip-details': 'no trip details listed',
  construction: 'construction (unparsed)',
  'fetch-failed': 'fetch failed',
  'no-link': 'no link',
};

/** Logs a one-block breakdown of how every RSS item was handled this run. */
function logItemOutcomes(total: number, summary: ItemOutcomeSummary): void {
  // Build only the non-empty rows, then pad labels to a shared width so values align.
  const rows: Array<[label: string, value: string]> = [
    ['parsed', `${summary.parsedItems} (${summary.trips} trip(s))`],
  ];

  for (const reason of Object.keys(SKIP_LABELS) as SkipReason[]) {
    if (summary.skips[reason] > 0) {
      rows.push([SKIP_LABELS[reason], String(summary.skips[reason])]);
    }
  }
  if (summary.parseErrors > 0) {
    rows.push(['parse errors', String(summary.parseErrors)]);
  }
  if (summary.unexpectedErrors > 0) {
    rows.push(['unexpected errors', String(summary.unexpectedErrors)]);
  }

  const labelWidth = Math.max(...rows.map(([label]) => label.length)) + 1; // +1 for the colon

  console.log(`\nItem outcomes (${total} RSS item(s)):`);
  for (const [label, value] of rows) {
    console.log(`  ${`${label}:`.padEnd(labelWidth + 2)}${value}`);
  }
}

function getArticlePublishedMs(item: Item): number | undefined {
  const rssDate = item.isoDate ?? item.pubDate;
  if (!rssDate) {
    return undefined;
  }

  const rssMs = Date.parse(rssDate);
  return Number.isFinite(rssMs) ? rssMs : undefined;
}

/**
 * The item's publication date as ISO, or undefined when the feed states none the archive should
 * record. Normalizing here (rather than storing the raw RFC-822 string) keeps the archived
 * `Datum:` comparable with `Stand:` and stable regardless of how KVV formats the field.
 */
function toIsoPublishedDate(item: Item): string | undefined {
  const publishedMs = getArticlePublishedMs(item);
  return publishedMs === undefined ? undefined : new Date(publishedMs).toISOString();
}

function getArticleAgeMs(item: Item, nowMs: number): number | undefined {
  const publishedMs = getArticlePublishedMs(item);
  return publishedMs === undefined ? undefined : nowMs - publishedMs;
}
