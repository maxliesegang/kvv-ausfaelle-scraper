import type { TrainLineDefinition } from './train-line-definitions/types.js';
import { loadTrainLineDefinitions } from './train-line-definitions/index.js';
import { TRAIN_LINE_OVERRIDES } from './train-line-definitions/overrides.js';
import {
  CORRIDOR_RULES_BY_FAHRPLAN_YEAR,
  type CorridorRule,
} from './train-line-definitions/corridor-rules.js';
import {
  loadAmbiguousTrips,
  resolveAmbiguousTrip,
  type TripSignature,
} from './train-line-definitions/ambiguous-trips.js';
import { getCurrentFahrplanYear, getFahrplanYear } from './fahrplan.js';
import {
  normalizeLineUppercase,
  normalizeLines,
  normalizeTrainNumber,
} from './utils/normalization.js';

/**
 * Reverse index: train number → the line(s) that own it.
 *
 * A number may belong to several lines — sibling lines such as S5/S51/S52 share number
 * blocks, and GTFS reuses the same Zugnummer for distinct trips on connected lines
 * (e.g. S5/S6 at Pforzheim). For these shared numbers the flat index only says "one of
 * these lines"; {@link AmbiguousTripIndex} disambiguates by date + time.
 */
export interface TrainLineIndex {
  readonly linesByTrainNumber: Readonly<Record<string, readonly string[]>>;
}

/** train number → its trip signatures (only numbers that run on more than one line). */
export type AmbiguousTripIndex = Readonly<Record<string, readonly TripSignature[]>>;

/** The trip fields the resolver needs to disambiguate a shared number. */
export interface TripDescriptor {
  readonly trainNumber: string;
  readonly fromTime?: string;
  readonly toTime?: string;
  /** Article ISO date `YYYY-MM-DD`. */
  readonly date?: string;
}

/** Builds the train number → lines index from a set of definitions. */
export function buildTrainLineIndex(definitions: readonly TrainLineDefinition[]): TrainLineIndex {
  const linesByTrainNumber: Record<string, string[]> = {};
  for (const { line, trainNumbers } of definitions) {
    const normalizedLine = normalizeLineUppercase(line);
    if (!normalizedLine) continue;

    for (const rawTrainNumber of trainNumbers) {
      const trainNumber = normalizeTrainNumber(rawTrainNumber);
      if (!trainNumber) continue;

      const lines = (linesByTrainNumber[trainNumber] ??= []);
      if (!lines.includes(normalizedLine)) lines.push(normalizedLine);
    }
  }
  return { linesByTrainNumber };
}

/** Everything the lookup needs for one Fahrplan year, loaded from disk on first use. */
interface FahrplanYearTrainLineData {
  readonly index: TrainLineIndex;
  readonly ambiguousTrips: AmbiguousTripIndex;
  /** Per-article overrides: detailID → train number → line. */
  readonly overridesByDetailId: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly corridorRules: readonly CorridorRule[];
}

const trainLineDataByFahrplanYear = new Map<number, FahrplanYearTrainLineData>();

/**
 * Returns the train-line data for the Fahrplan year a trip runs in. Train numbers are reassigned
 * at every timetable change, so a trip dated in one Fahrplan year must never be resolved against
 * another year's numbers — this is what keeps archived articles parsing the same after the
 * December change. Only an undated lookup falls back to the current Fahrplan year.
 */
function getTrainLineDataForDate(date: string | undefined): FahrplanYearTrainLineData {
  const fahrplanYear = (date ? getFahrplanYear(date) : undefined) ?? getCurrentFahrplanYear();
  if (fahrplanYear === undefined) {
    throw new Error(
      `Cannot determine the Fahrplan year for ${date ?? 'today'}. ` +
        'Add the period to FAHRPLAN_YEARS in src/fahrplan.ts.',
    );
  }

  let data = trainLineDataByFahrplanYear.get(fahrplanYear);
  if (!data) {
    data = {
      index: buildTrainLineIndex(loadTrainLineDefinitions(fahrplanYear)),
      ambiguousTrips: loadAmbiguousTrips(fahrplanYear),
      overridesByDetailId: TRAIN_LINE_OVERRIDES[fahrplanYear] ?? {},
      corridorRules: CORRIDOR_RULES_BY_FAHRPLAN_YEAR[fahrplanYear] ?? [],
    };
    trainLineDataByFahrplanYear.set(fahrplanYear, data);
  }
  return data;
}

/**
 * Resolves a curated override for a number, or `undefined` if there is none. An override
 * still only applies when the article mentions its line (it forces a number onto a line,
 * it does not invent a cancellation on an unmentioned line).
 */
function resolveOverride(
  trainNumber: string,
  mentioned: ReadonlySet<string>,
  overrides: Readonly<Record<string, string>>,
): string[] | undefined {
  const override = overrides[trainNumber];
  if (!override) return undefined;
  const normalizedOverride = normalizeLineUppercase(override);
  if (!normalizedOverride) return [];
  return mentioned.has(normalizedOverride) ? [normalizedOverride] : [];
}

/**
 * Resolves the line(s) a train number should be reported under in a multi-line article,
 * using only the flat index (no timing signatures).
 *
 * The number's GTFS lines are intersected with the lines the article mentions: the
 * result is EVERY mentioned line the number runs on. GTFS reuses one Zugnummer across
 * connected lines (e.g. an S5 trip and an S6 trip), so a cancellation can legitimately
 * belong to several of the mentioned lines and is reported under each. A curated override
 * wins over GTFS, but only if that override line is mentioned by the article. Empty means
 * the number maps to none of the mentioned lines, or is unknown.
 */
export function resolveLinesInIndex(
  index: TrainLineIndex,
  trainNumber: string,
  mentionedLines: readonly string[],
  overrides: Readonly<Record<string, string>> = {},
): string[] {
  const normalizedTrainNumber = normalizeTrainNumber(trainNumber);
  if (!normalizedTrainNumber) return [];

  const mentioned = new Set(normalizeLines(mentionedLines));

  const fromOverride = resolveOverride(normalizedTrainNumber, mentioned, overrides);
  if (fromOverride) return fromOverride;

  const lines = index.linesByTrainNumber[normalizedTrainNumber];
  if (!lines || lines.length === 0) return [];

  return lines.filter((line) => mentioned.has(line));
}

/** The mentioned lines KVV reports these GTFS lines as, per the year's corridor rules. */
function resolveCorridorLines(
  gtfsLines: readonly string[],
  mentioned: ReadonlySet<string>,
  corridorRules: readonly CorridorRule[],
): string[] {
  const reportedLines = corridorRules
    .filter(({ gtfsLine, reportedAs }) => gtfsLines.includes(gtfsLine) && mentioned.has(reportedAs))
    .map(({ reportedAs }) => reportedAs);
  return [...new Set(reportedLines)];
}

/**
 * Resolves the line(s) for a trip against both the timing-signature sidecar and the flat
 * index. Pure (all data passed in) so it can be unit-tested without disk.
 *
 * Order of evidence:
 *  1. A curated override wins (still must be a mentioned line).
 *  2. If the number has timing signatures, match date + departure/arrival times. A
 *     confident match is authoritative — it may report a line the article did not
 *     explicitly mention, because the signature is stronger evidence than mention
 *     extraction (it both fixes recycled over-reporting and keeps through-running). An
 *     unconfident match falls back to intersecting the candidate lines with the mentioned
 *     ones, matching the flat-index behavior.
 *  3. Otherwise fall back to the flat index intersected with the mentioned lines.
 *
 * When the article mentions none of the lines found in step 2 or 3, a corridor rule may name the
 * mentioned line KVV reports them as (`corridor-rules.ts`).
 */
export function resolveLines(
  index: TrainLineIndex,
  ambiguous: AmbiguousTripIndex,
  trip: TripDescriptor,
  mentionedLines: readonly string[],
  overrides: Readonly<Record<string, string>> = {},
  corridorRules: readonly CorridorRule[] = [],
): string[] {
  const normalizedTrainNumber = normalizeTrainNumber(trip.trainNumber);
  if (!normalizedTrainNumber) return [];

  const mentioned = new Set(normalizeLines(mentionedLines));

  const fromOverride = resolveOverride(normalizedTrainNumber, mentioned, overrides);
  if (fromOverride) return fromOverride;

  const signatures = ambiguous[normalizedTrainNumber] ?? [];
  const { lines, confident } =
    signatures.length > 0
      ? resolveAmbiguousTrip(signatures, trip)
      : { lines: index.linesByTrainNumber[normalizedTrainNumber] ?? [], confident: false };

  const linesInArticle = lines.filter((line) => mentioned.has(line));
  if (linesInArticle.length === 0) {
    const corridorLines = resolveCorridorLines(lines, mentioned, corridorRules);
    if (corridorLines.length > 0) return corridorLines;
  }
  return confident ? [...lines] : linesInArticle;
}

/**
 * Resolves the line(s) for a trip in an article that mentions **no** line at all. Pure (all data
 * passed in) so it can be unit-tested without disk.
 *
 * {@link resolveLines} intersects a number's GTFS lines with the lines the article mentions; with
 * no mentions there is nothing to intersect, so it resolves to nothing and the trip would be
 * filed under `UNKNOWN` — a bucket no consumer browsing by line ever sees. Here the number's own
 * GTFS lines are the only evidence and are therefore authoritative: timing signatures identify
 * the physical run of a shared number, and the flat index answers for every other number. Empty
 * means GTFS does not know the number either, which is genuinely unresolvable.
 */
export function resolveLinesWithoutMentions(
  index: TrainLineIndex,
  ambiguous: AmbiguousTripIndex,
  trip: TripDescriptor,
): string[] {
  const normalizedTrainNumber = normalizeTrainNumber(trip.trainNumber);
  if (!normalizedTrainNumber) return [];

  const signatures = ambiguous[normalizedTrainNumber];
  if (signatures && signatures.length > 0) {
    const { lines, confident } = resolveAmbiguousTrip(signatures, trip);
    if (confident) return lines;
  }

  return [...(index.linesByTrainNumber[normalizedTrainNumber] ?? [])];
}

/**
 * Whether a train number appears in any line definition for the Fahrplan year of `date`
 * (ISO `YYYY-MM-DD`; the current Fahrplan year when omitted).
 *
 * This is the high-precision "official data" signal used to harden error visibility: a
 * trip-like line the parser could not structure but whose leading number KVV's own GTFS
 * knows is a genuine missed trip (a format the parser doesn't cover yet), not noise like a
 * parenthesized date-range. Absence is NOT proof it isn't a trip — GTFS omits Zugnummern
 * for some runs (e.g. tram-train lines) — so callers must only use a positive result to
 * escalate, never a negative one to dismiss.
 */
export function isKnownTrainNumber(trainNumber: string, date?: string): boolean {
  const normalized = normalizeTrainNumber(trainNumber);
  return normalized ? normalized in getTrainLineDataForDate(date).index.linesByTrainNumber : false;
}

/**
 * Returns the line(s) a trip should be reported under, using the definitions, timing
 * signatures and overrides of the Fahrplan year the trip's date falls in (the current one for
 * an undated trip). Empty means it could not be resolved (see {@link resolveLines}).
 */
export function lookupLinesForTrip(
  trip: TripDescriptor,
  mentionedLines: readonly string[],
  detailId?: string,
): string[] {
  // Overrides are scoped to a single article, so select this article's map (if any) before
  // resolving; a number with no entry for this article resolves purely from GTFS.
  const { index, ambiguousTrips, overridesByDetailId, corridorRules } = getTrainLineDataForDate(
    trip.date,
  );
  const overrides = (detailId && overridesByDetailId[detailId]) || {};
  return resolveLines(index, ambiguousTrips, trip, mentionedLines, overrides, corridorRules);
}

/**
 * Returns the line(s) for a trip whose article names no line, using the definitions and timing
 * signatures of the trip's Fahrplan year. Empty means GTFS does not know the number
 * (see {@link resolveLinesWithoutMentions}).
 */
export function lookupLinesForUnmentionedTrip(trip: TripDescriptor): string[] {
  const { index, ambiguousTrips } = getTrainLineDataForDate(trip.date);
  return resolveLinesWithoutMentions(index, ambiguousTrips, trip);
}
