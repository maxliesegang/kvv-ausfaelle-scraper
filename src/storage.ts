import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Cancellation, PublishedCancellation } from './types.js';
import { readJsonFile, writeJsonFile } from './utils/fs.js';
import { getBerlinWallClockMs } from './utils/berlin-time.js';
import { getFahrplanYear } from './fahrplan.js';
import { namesSameStop } from './verification/verify.js';

/**
 * Older records lack fields added over time: `cause` (pre-classification) and `causeKeyword`
 * (pre-evidence). Both are optional on disk and backfilled on load.
 */
type StoredCancellation = Omit<Cancellation, 'cause' | 'causeKeyword'> &
  Partial<Pick<PublishedCancellation, 'cause' | 'causeKeyword' | 'tripId' | 'articlePath'>>;

/**
 * Loads existing cancellation data from a JSON file.
 * Returns empty array if file doesn't exist or cannot be parsed.
 *
 * Records written before cause classification lack a `cause` field. Their cause cannot
 * be recomputed (the source article text is not stored, only archived when available), so
 * they are stamped `unknown` to honestly reflect that while satisfying the now-required
 * field. `causeKeyword` defaults to `null` for the same reason.
 *
 * Fields derived at publication are dropped; `publishDataDirectory` adds them again.
 */
export async function loadExistingCancellations(filePath: string): Promise<Cancellation[]> {
  try {
    const data = await readJsonFile<StoredCancellation[]>(filePath);
    if (data && Array.isArray(data)) {
      return data.map(({ tripId: _tripId, articlePath: _articlePath, ...entry }) => ({
        ...entry,
        cause: entry.cause ?? 'unknown',
        causeKeyword: entry.causeKeyword ?? null,
      }));
    }
  } catch (error) {
    console.warn('Failed to read/parse existing file', filePath, error);
  }
  return [];
}

/**
 * Trip identity used for dedup, cause updates, and reconciliation: `date|trainNumber|fromTime`.
 * Exported so offline tooling (e.g. `scripts/reparse-archives.ts`) diffs against exactly the
 * same key the live store uses, instead of maintaining a hand-synced copy.
 */
export function getCancellationKey(cancellation: Cancellation): string {
  return `${cancellation.date}|${cancellation.trainNumber}|${cancellation.fromTime}`;
}

/**
 * Whether a trip's scheduled departure (Europe/Berlin wall clock) already lies in the past.
 * An unparsable date/time yields `NaN`, which compares false — treated as "not yet departed",
 * the conservative answer for the retention rule below.
 */
export function hasDeparted(cancellation: Cancellation, nowMs: number): boolean {
  return getBerlinWallClockMs(cancellation.date, cancellation.fromTime) < nowMs;
}

/**
 * Comparator that orders cancellations deterministically for stable file output.
 * Exported so maintenance scripts produce the same ordering as the live store.
 */
export function compareCancellationsBySchedule(a: Cancellation, b: Cancellation): number {
  return (
    a.date.localeCompare(b.date) ||
    a.fromTime.localeCompare(b.fromTime) ||
    a.trainNumber.localeCompare(b.trainNumber)
  );
}

/**
 * Whether a stored verdict still describes the trip a reparse produced.
 *
 * `verification` is computed over the announced segment — `fromTime` → `toStop` on a given date —
 * and, unlike the trip itself, it cannot be recomputed at will: bahn.expert answers for a rolling
 * seven days, after which a dropped verdict is gone for good. So it is carried across a
 * correction that leaves those endpoints intact, and dropped only when the reparse moves them,
 * where it would be evidence about a different segment. Dropping it makes `needsCheck` re-ask,
 * which is the right outcome while the trip is still inside the lookback window.
 *
 * Endpoint names are compared as stops, not strings: KVV re-spells a stop between edits of one
 * notice (`Albtalbahnhof` → `KA-Albtalbahnhof`), which leaves the segment where it was.
 */
function describesSameVerifiedSegment(stored: Cancellation, reparsed: Cancellation): boolean {
  return (
    stored.date === reparsed.date &&
    stored.trainNumber === reparsed.trainNumber &&
    namesSameStop(stored.fromStop, reparsed.fromStop) &&
    stored.fromTime === reparsed.fromTime &&
    namesSameStop(stored.toStop, reparsed.toStop) &&
    stored.toTime === reparsed.toTime
  );
}

/**
 * The record a reparsed trip replaces its stored copy with — shared by the live store
 * (`mergeTrip`) and `scripts/reparse-archives.ts`, so both pipelines converge on the same record. `capturedAt`, `restoredFrom` and
 * `verification` are provenance the reparse cannot know: the archive says what KVV published, not
 * when we first saw it, that the record was recovered by hand, or what the train actually did. All
 * must survive a correction, or reconciliation silently rewrites history. The verdict is kept only
 * while it still describes the same announced segment (see {@link describesSameVerifiedSegment}).
 */
export function applyStoredProvenance(stored: Cancellation, reparsed: Cancellation): Cancellation {
  return {
    ...reparsed,
    capturedAt: stored.capturedAt,
    ...(stored.restoredFrom ? { restoredFrom: stored.restoredFrom } : {}),
    ...(stored.verification && describesSameVerifiedSegment(stored, reparsed)
      ? { verification: stored.verification }
      : {}),
  };
}

interface CancellationBucketStats {
  /** Trips newly stored this run (not previously present). */
  addedTrips: Cancellation[];
  /** Count of incoming trips that were already stored unchanged. */
  duplicates: number;
  /** Stored trips whose cause or evidence keyword changed this run. */
  classificationUpdatedTrips: Cancellation[];
  /** Stored trips whose parsed fields (e.g. a re-spelled stop) changed with their article's text. */
  correctedTrips: Cancellation[];
  /** Stored trips dropped this run because their source article no longer lists them. */
  removedTrips: Cancellation[];
  /** Stored trips their article stopped listing, kept because they had already departed. */
  retainedDepartedTrips: Cancellation[];
}

/** One-line, human-readable identity of a trip for run logs. */
function formatTrip(trip: Cancellation): string {
  return `${trip.line} ${trip.trainNumber} ${trip.date} ${trip.fromTime}→${trip.toTime} ${trip.fromStop}→${trip.toStop}`;
}

interface CancellationBucket {
  readonly filePath: string;
  /** Stored trips keyed by trip identity — the single store dedup, classification updates, and
   *  ghost-pruning all operate on. */
  readonly tripsByKey: Map<string, Cancellation>;
  /** Keys of every trip this run produced for this bucket (added, updated, and duplicate alike). */
  readonly refetchedTripKeys: Set<string>;
  stats: CancellationBucketStats;
}

/** A bucket before its existing file is loaded: this run's trips plus their target path. */
interface PendingCancellationBucket {
  readonly filePath: string;
  readonly refetchedTrips: Cancellation[];
}

/**
 * Groups trips by their destination file (`<year>/<line>.json`). A trip dated outside every known
 * Fahrplan year has no destination; it is withheld and returned, so one bad date (a KVV typo, or a
 * notice for a year not yet in `src/fahrplan.ts`) never costs the run its other trips.
 */
function groupTripsIntoBuckets(
  baseDir: string,
  trips: Cancellation[],
): { pendingBuckets: PendingCancellationBucket[]; withheldTrips: Cancellation[] } {
  const pendingBucketsByPath = new Map<string, PendingCancellationBucket>();
  const withheldTrips: Cancellation[] = [];

  for (const trip of trips) {
    const fahrplanYear = getFahrplanYear(trip.date);
    if (fahrplanYear === undefined) {
      withheldTrips.push(trip);
      continue;
    }
    const filePath = join(baseDir, String(fahrplanYear), `${trip.line}.json`);
    let pendingBucket = pendingBucketsByPath.get(filePath);
    if (!pendingBucket) {
      pendingBucket = { filePath, refetchedTrips: [] };
      pendingBucketsByPath.set(filePath, pendingBucket);
    }
    pendingBucket.refetchedTrips.push(trip);
  }

  return { pendingBuckets: [...pendingBucketsByPath.values()], withheldTrips };
}

/** Loads a bucket's existing file, merges this run's trips into it, and prunes ghosts. */
async function buildBucket(
  pendingBucket: PendingCancellationBucket,
  refetchedSourceUrls: ReadonlySet<string>,
  nowMs: number,
): Promise<CancellationBucket> {
  const storedTrips = await loadExistingCancellations(pendingBucket.filePath);
  const bucket: CancellationBucket = {
    filePath: pendingBucket.filePath,
    tripsByKey: new Map(storedTrips.map((trip) => [getCancellationKey(trip), trip])),
    refetchedTripKeys: new Set(),
    stats: {
      addedTrips: [],
      duplicates: 0,
      classificationUpdatedTrips: [],
      correctedTrips: [],
      removedTrips: [],
      retainedDepartedTrips: [],
    },
  };

  for (const trip of pendingBucket.refetchedTrips) {
    mergeTrip(bucket, trip);
  }
  reconcileBucket(bucket, refetchedSourceUrls, nowMs);

  return bucket;
}

/**
 * Merges a trip into a bucket, tracking whether it was added, corrected, reclassified, or an
 * unchanged duplicate.
 *
 * When the same trip is re-parsed this run, the fresh parse reflects the article's current text
 * and is authoritative. Re-parsed from the *same* article, it replaces the stored record outright
 * (keeping the provenance a parse cannot know, see {@link applyStoredProvenance}): KVV edits
 * notices in place, re-spelling stops (`KA Rheinbergstr.` → `KA Rheinbergstraße`) without moving
 * the trip, and the offline reparse applies exactly that correction — keeping only the
 * classification here made the two pipelines diverge and failed the archive audit.
 *
 * From a *different* article (KVV republishes a cancellation across notices), the stored record
 * keeps its source and content, and only the classification is refreshed, so a classifier
 * improvement can still turn a stored `unknown` into a real cause.
 */
function mergeTrip(bucket: CancellationBucket, trip: Cancellation): void {
  const tripKey = getCancellationKey(trip);
  bucket.refetchedTripKeys.add(tripKey);

  const storedTrip = bucket.tripsByKey.get(tripKey);
  if (storedTrip === undefined) {
    bucket.tripsByKey.set(tripKey, trip);
    bucket.stats.addedTrips.push(trip);
    return;
  }

  const classificationChanged =
    storedTrip.cause !== trip.cause || storedTrip.causeKeyword !== trip.causeKeyword;

  if (storedTrip.sourceUrl === trip.sourceUrl) {
    const reconciledTrip = applyStoredProvenance(storedTrip, trip);
    if (isDeepStrictEqual(storedTrip, reconciledTrip)) {
      bucket.stats.duplicates += 1;
      return;
    }
    bucket.tripsByKey.set(tripKey, reconciledTrip);
    if (classificationChanged) bucket.stats.classificationUpdatedTrips.push(reconciledTrip);
    if (
      !isDeepStrictEqual(
        { ...storedTrip, cause: trip.cause, causeKeyword: trip.causeKeyword },
        reconciledTrip,
      )
    ) {
      bucket.stats.correctedTrips.push(reconciledTrip);
    }
    return;
  }

  if (!classificationChanged) {
    bucket.stats.duplicates += 1;
    return;
  }

  // Classification changed on a re-fetch — update both fields so the category and its
  // evidence never drift. This includes evidence-only refinements within the same category.
  const classificationUpdatedTrip = {
    ...storedTrip,
    cause: trip.cause,
    causeKeyword: trip.causeKeyword,
  };
  bucket.tripsByKey.set(tripKey, classificationUpdatedTrip);
  bucket.stats.classificationUpdatedTrips.push(classificationUpdatedTrip);
}

/**
 * Drops stored entries that disappeared from their source article this run.
 *
 * KVV edits detail pages in place — sometimes without bumping their `Stand`
 * timestamp — so a trip stored from an earlier version of an article can
 * silently vanish from the current version, leaving a "ghost" in our data.
 * For every article we successfully re-fetched this run (`refetchedSourceUrls`),
 * we treat its fresh trip set as authoritative: a stored entry from that same
 * article that was not seen again is stale and gets removed.
 *
 * Entries from articles we did *not* re-fetch this run — transient fetch
 * failures, articles skipped as too young, or simply unrelated articles — are
 * never in `refetchedSourceUrls`, so they are always kept. This makes pruning
 * safe: a hiccup fetching one article can never delete its stored data.
 *
 * Scope: reconciliation only sees buckets loaded for this run's trips. If a
 * revised article drops *every* trip on one of its lines, that line's bucket is
 * not loaded and its ghost survives until the bucket is touched again. The
 * common case (an article that keeps listing trips on the same lines) is fully
 * covered.
 *
 * **Reconciliation is forward-looking only; the past is append-only.** KVV's
 * detail pages are rolling "still upcoming" lists: on a long disruption day the
 * article is periodically rewritten to drop trips that have already departed
 * (observed on `Nettro_CMS_273340`, 2026-07-27, which shed ten morning trips
 * without even bumping its `Stand`). Un-listing a *future* trip is a genuine
 * retraction — KVV is saying it will now run — and stays prunable. Un-listing a
 * *past* trip says nothing about whether it ran; it is garbage collection, and
 * pruning on it destroys the only record we have. So a departed trip is never
 * pruned. The cost is that a past entry KVV genuinely retracts stays stored;
 * that is one stale record, against losing every real one on a disruption day.
 */
function reconcileBucket(
  bucket: CancellationBucket,
  refetchedSourceUrls: ReadonlySet<string>,
  nowMs: number,
): void {
  for (const [tripKey, storedTrip] of bucket.tripsByKey) {
    if (!refetchedSourceUrls.has(storedTrip.sourceUrl)) continue;
    if (bucket.refetchedTripKeys.has(tripKey)) continue;

    if (hasDeparted(storedTrip, nowMs)) {
      bucket.stats.retainedDepartedTrips.push(storedTrip);
      continue;
    }

    bucket.tripsByKey.delete(tripKey);
    bucket.stats.removedTrips.push(storedTrip);
  }
}

/**
 * Writes a bucket to disk, creating necessary directories.
 */
async function writeBucket(bucket: CancellationBucket): Promise<void> {
  const { filePath, stats } = bucket;
  const trips = [...bucket.tripsByKey.values()].sort(compareCancellationsBySchedule);
  await writeJsonFile(filePath, trips);
  console.log(
    'Updated',
    filePath,
    `(added: ${stats.addedTrips.length}, classifications updated: ` +
      `${stats.classificationUpdatedTrips.length}, corrected: ${stats.correctedTrips.length}, ` +
      `duplicates: ${stats.duplicates}, removed: ${stats.removedTrips.length}, ` +
      `departed kept: ${stats.retainedDepartedTrips.length}, total: ${trips.length})`,
  );
  for (const trip of stats.addedTrips) {
    console.log('  + added  ', formatTrip(trip));
  }
  for (const trip of stats.classificationUpdatedTrips) {
    console.log('  ~ updated', formatTrip(trip), `→ ${trip.cause}`);
  }
  for (const trip of stats.correctedTrips) {
    console.log('  ~ corrected', formatTrip(trip));
  }
  for (const trip of stats.removedTrips) {
    console.log('  - removed', formatTrip(trip));
  }
  // Logged so the forward-looking rule is observable in a run: without this, a run that kept
  // ten departed trips looks exactly like one that had nothing to keep.
  for (const trip of stats.retainedDepartedTrips) {
    console.log('  = kept   ', formatTrip(trip), '(departed; article no longer lists it)');
  }
}

function summarizeBuckets(buckets: Iterable<CancellationBucket>): {
  tripsAdded: number;
  classificationsUpdated: number;
  tripsCorrected: number;
  duplicateTrips: number;
  staleTripsRemoved: number;
  departedTripsRetained: number;
} {
  let tripsAdded = 0;
  let classificationsUpdated = 0;
  let tripsCorrected = 0;
  let duplicateTrips = 0;
  let staleTripsRemoved = 0;
  let departedTripsRetained = 0;

  for (const bucket of buckets) {
    tripsAdded += bucket.stats.addedTrips.length;
    classificationsUpdated += bucket.stats.classificationUpdatedTrips.length;
    tripsCorrected += bucket.stats.correctedTrips.length;
    duplicateTrips += bucket.stats.duplicates;
    staleTripsRemoved += bucket.stats.removedTrips.length;
    departedTripsRetained += bucket.stats.retainedDepartedTrips.length;
  }

  return {
    tripsAdded,
    classificationsUpdated,
    tripsCorrected,
    duplicateTrips,
    staleTripsRemoved,
    departedTripsRetained,
  };
}

/**
 * Saves cancellations to JSON files, organized by year and line.
 * Merges with existing data and reports statistics.
 *
 * `nowMs` is the instant departures are judged against for past-trip retention
 * (see `reconcileBucket`); it is injectable so tests can pin it.
 *
 * @returns The trips withheld because their date lies in no known Fahrplan year
 */
export async function saveCancellations(
  baseDir: string,
  trips: Cancellation[],
  nowMs: number = Date.now(),
): Promise<{ withheldTrips: readonly Cancellation[] }> {
  // Articles we successfully re-fetched this run; their refetched trip set is authoritative.
  const refetchedSourceUrls = new Set(trips.map((trip) => trip.sourceUrl));

  // Group by destination file first (pure), then load + merge + write each in parallel.
  const { pendingBuckets, withheldTrips } = groupTripsIntoBuckets(baseDir, trips);
  const buckets = await Promise.all(
    pendingBuckets.map((pendingBucket) => buildBucket(pendingBucket, refetchedSourceUrls, nowMs)),
  );
  await Promise.all(buckets.map(writeBucket));

  const totals = summarizeBuckets(buckets);
  console.log(
    `Summary: added ${totals.tripsAdded} new cancellations, ` +
      `updated ${totals.classificationsUpdated} classifications, ` +
      `corrected ${totals.tripsCorrected} re-worded trips, ` +
      `skipped ${totals.duplicateTrips} duplicates, ` +
      `removed ${totals.staleTripsRemoved} stale entries, ` +
      `kept ${totals.departedTripsRetained} departed entries their article dropped.`,
  );
  return { withheldTrips };
}
