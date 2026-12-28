#!/usr/bin/env tsx
/**
 * Seed train-number → line definitions from a GTFS feed.
 *
 * GTFS expresses exactly the relation we need:
 *   trips.trip_short_name  = the train number (Zugnummer)
 *   trips.route_id → routes.route_short_name = the line (S1, S31, …)
 * We join them, keep KVV/AVG S-lines, and collect the distinct train numbers per line
 * as a flat list (docs/<year>/train-line-definitions/<line>.json: { line, trainNumbers }).
 *
 * Input:  a GTFS `.zip` (read directly via fflate). Recommended source: NVBW open data
 *         "Fahrplandaten ohne Liniennetz" (Baden-Württemberg) — it is the verified feed
 *         whose trips.txt actually carries trip_short_name for the Karlsruhe S-Bahn:
 *         https://www.nvbw.de/fileadmin/user_upload/service/open_data/fahrplandaten_ohne_liniennetz/bw_rp_sl.zip
 *         (Datenlizenz Deutschland – Namensnennung 2.0, direct download, ~80 MB).
 *         ⚠️ gtfs.de and DELFI GTFS exports drop trip_short_name and cannot be used.
 * Output: docs/<fahrplan-year>/train-line-definitions/<line>.json (merged, see below).
 *
 * The seeded files are the pure GTFS train-number lists — a number is kept on every line
 * GTFS runs it on. Disambiguation and corrections happen
 * at lookup time (`src/train-lines.ts` + `src/train-line-definitions/overrides.ts`): a
 * multi-line article reports a cancellation under every mentioned line the number runs on,
 * and a number that maps to none of the mentioned lines is a hard parse error.
 *
 * Seeding merges into the year's existing files, because a feed covers only a rolling window
 * (roughly two months back) while a Fahrplan year needs all of it: a later feed no longer knows
 * the numbers and runs of earlier months. Numbers accumulate per line; timing signatures from the
 * feed replace everything from its first service date on, and older dates keep what they had. To
 * rebuild a year from scratch, delete its train-line-definitions folder first.
 *
 * Usage:
 *   npm run seed-train-lines                     # reads gtfs-data/latest.zip by default
 *   npm run seed-train-lines -- <gtfs.zip> [--year=2026] [--agency=<regex>] [--dry-run]
 *
 *   <gtfs.zip>     Path to the feed. Defaults to gtfs-data/latest.zip (git-ignored).
 *   --year=N       Fahrplan year to write (default: the current one and every later one the feed
 *                  has trips for). Only trips running on a date
 *                  inside that year are seeded; feeds straddle the December timetable change.
 *   --agency=RE    Case-insensitive regex matched against agency_name to pick the
 *                  operator(s) (default: karlsruhe|kvv|albtal|avg). Falls back to the
 *                  S-line pattern alone if no agency matches.
 *   --dry-run      Print the summary without writing any files.
 */

import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync, strFromU8 } from 'fflate';
import {
  FAHRPLAN_YEARS,
  getCurrentFahrplanYear,
  getFahrplanYearDefinition,
} from '../src/fahrplan.js';
import { readJsonFile, writeJsonFile } from '../src/utils/fs.js';
import { loadTrainLineDefinitions } from '../src/train-line-definitions/index.js';
import type { TrainLineDefinition } from '../src/train-line-definitions/types.js';
import {
  AMBIGUOUS_TRIPS_FILENAME,
  type AmbiguousTripsFile,
  type DateRange,
  type TripSignature,
} from '../src/train-line-definitions/ambiguous-trips.js';

const S_LINE_PATTERN = /^S\d+$/i;
/**
 * Lines whose `trip_short_name` is not a Zugnummer. The VBK tram line S2 carries ids that change
 * with every export (13 of 571 survived from the 2026-12-12 to the 2026-12-26 feed), so merging
 * them would grow the list without end and make unrelated numbers look known or shared.
 */
const LINES_WITHOUT_TRAIN_NUMBERS: ReadonlySet<string> = new Set(['S2']);
const DEFAULT_AGENCY_PATTERN = /karlsruhe|kvv|albtal|avg/i;
/** Default location for the GTFS zip, relative to the repo root. */
const DEFAULT_ZIP_PATH = 'gtfs-data/latest.zip';

/** Parses RFC 4180-ish GTFS CSV text into row objects keyed by header. */
export function parseCsv(content: string): Record<string, string>[] {
  const text = content.replace(/^﻿/, ''); // strip BOM
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      // Finish the row on LF or the LF of a CRLF; swallow a lone CR's partner.
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else {
      field += char;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }

  if (rows.length === 0) return [];

  const header = rows[0]!.map((h) => h.trim());
  return rows.slice(1).map((cells) => {
    const record: Record<string, string> = {};
    header.forEach((key, idx) => {
      record[key] = (cells[idx] ?? '').trim();
    });
    return record;
  });
}

export interface SeedOptions {
  readonly agencyPattern?: RegExp;
  /**
   * Fahrplan year being seeded. When set, only service dates inside that year count: a trip
   * that runs only outside it is left out of the line lists and the sidecar. GTFS feeds
   * straddle the December timetable change, and train numbers are reassigned there, so an
   * unfiltered seed would mix the previous timetable's numbers into the new year. The sidecar
   * build also warns if the feed's service dates do not reach back to the Fahrplan period
   * start — without that coverage, early-period articles cannot be date-disambiguated.
   */
  readonly fahrplanYear?: number;
  /**
   * Numbers to describe in the sidecar even if this feed runs them on one line only. Numbers the
   * year's sidecar already holds must stay described: otherwise dates after the older signatures
   * end would find none in service and fall back to every line the number ever ran on.
   */
  readonly knownSharedNumbers?: ReadonlySet<string>;
}

export interface SeedResult {
  readonly definitions: TrainLineDefinition[];
  readonly warnings: string[];
  readonly matchedAgencies: string[];
}

/** Reads a column from a parsed CSV row (`''` when absent). Values are already trimmed. */
function col(row: Record<string, string>, key: string): string {
  return row[key] ?? '';
}

/** agency_ids (and their names) whose agency_name matches the operator pattern. */
function resolveAgencies(
  agencyTxt: string | undefined,
  pattern: RegExp,
): { ids: Set<string>; names: string[] } {
  const ids = new Set<string>();
  const names: string[] = [];
  for (const agency of agencyTxt ? parseCsv(agencyTxt) : []) {
    if (pattern.test(col(agency, 'agency_name'))) {
      ids.add(col(agency, 'agency_id'));
      names.push(col(agency, 'agency_name'));
    }
  }
  return { ids, names };
}

/** route_id → line for every S-line route, optionally restricted to the given agencies. */
function mapRoutesToLines(routesTxt: string, agencyIds: ReadonlySet<string>): Map<string, string> {
  const filterByAgency = agencyIds.size > 0;
  const routeIdToLine = new Map<string, string>();
  for (const route of parseCsv(routesTxt)) {
    const shortName = col(route, 'route_short_name');
    if (!S_LINE_PATTERN.test(shortName)) continue;
    if (LINES_WITHOUT_TRAIN_NUMBERS.has(shortName.toUpperCase())) continue;
    if (filterByAgency && !agencyIds.has(col(route, 'agency_id'))) continue;
    routeIdToLine.set(col(route, 'route_id'), shortName.toUpperCase());
  }
  return routeIdToLine;
}

/** Groups numeric trip_short_names (Zugnummern) by line; counts trips that lack one. */
function collectTrainNumbersByLine(
  trips: readonly Record<string, string>[],
  routeIdToLine: ReadonlyMap<string, string>,
): { numbersByLine: Map<string, Set<number>>; tripsWithoutShortName: number } {
  const numbersByLine = new Map<string, Set<number>>();
  let tripsWithoutShortName = 0;
  for (const trip of trips) {
    const line = routeIdToLine.get(col(trip, 'route_id'));
    if (!line) continue;
    const shortName = col(trip, 'trip_short_name');
    if (!/^\d+$/.test(shortName)) {
      if (shortName === '') tripsWithoutShortName++;
      continue;
    }
    let numbers = numbersByLine.get(line);
    if (!numbers) numbersByLine.set(line, (numbers = new Set()));
    numbers.add(Number.parseInt(shortName, 10));
  }
  return { numbersByLine, tripsWithoutShortName };
}

/** A Fahrplan year's first and last day in GTFS `YYYYMMDD` form. */
function getFahrplanYearGtfsDateRange(fahrplanYear: number): { start: string; end: string } {
  const definition = getFahrplanYearDefinition(fahrplanYear);
  if (!definition) {
    throw new Error(
      `Fahrplan year ${fahrplanYear} is not defined. Add it to FAHRPLAN_YEARS in src/fahrplan.ts.`,
    );
  }
  return {
    start: definition.startDate.replace(/-/g, ''),
    end: definition.endDate.replace(/-/g, ''),
  };
}

/** Service dates restricted to one Fahrplan year; services left without a date keep an empty set. */
function restrictServiceDatesToFahrplanYear(
  datesByServiceId: ReadonlyMap<string, ReadonlySet<string>>,
  fahrplanYear: number,
): Map<string, Set<string>> {
  const { start, end } = getFahrplanYearGtfsDateRange(fahrplanYear);
  const restricted = new Map<string, Set<string>>();
  for (const [serviceId, dates] of datesByServiceId) {
    restricted.set(serviceId, new Set([...dates].filter((date) => date >= start && date <= end)));
  }
  return restricted;
}

/** Whether a service-date map holds no date at all (a calendar.txt-only feed). */
function hasNoServiceDates(datesByServiceId: ReadonlyMap<string, ReadonlySet<string>>): boolean {
  return [...datesByServiceId.values()].every((dates) => dates.size === 0);
}

/**
 * Keeps the trips that run on at least one date of the Fahrplan year being seeded. Without a
 * Fahrplan year, or with a feed that enumerates no service dates (nothing to filter by), every
 * trip is kept; the second case is reported as a warning.
 */
function selectTripsInFahrplanYear(
  trips: readonly Record<string, string>[],
  calendarDatesTxt: string | undefined,
  fahrplanYear: number | undefined,
  warnings: string[],
): readonly Record<string, string>[] {
  if (fahrplanYear === undefined || calendarDatesTxt === undefined) return trips;

  const datesByServiceId = collectServiceDates(calendarDatesTxt);
  if (hasNoServiceDates(datesByServiceId)) {
    warnings.push(
      `calendar_dates.txt produced no service dates, so trips could not be restricted to ` +
        `Fahrplan ${fahrplanYear}; the lists may include other timetable years.`,
    );
    return trips;
  }

  const datesInYear = restrictServiceDatesToFahrplanYear(datesByServiceId, fahrplanYear);
  const tripsInYear = trips.filter(
    (trip) => (datesInYear.get(col(trip, 'service_id'))?.size ?? 0) > 0,
  );
  const tripsOutsideYear = trips.length - tripsInYear.length;
  if (tripsOutsideYear > 0) {
    warnings.push(
      `${tripsOutsideYear} trip(s) run only outside Fahrplan ${fahrplanYear} and were left out of the lists.`,
    );
  }
  return tripsInYear;
}

/**
 * Builds line definitions from the relevant GTFS tables (as raw CSV text). With
 * `options.fahrplanYear` and `calendarDatesTxt`, only trips running in that Fahrplan year count.
 * Pure and offline so it can be unit-tested without a real feed.
 */
export function buildLineDefinitions(
  input: { routesTxt: string; tripsTxt: string; agencyTxt?: string; calendarDatesTxt?: string },
  options: SeedOptions = {},
): SeedResult {
  const agencyPattern = options.agencyPattern ?? DEFAULT_AGENCY_PATTERN;
  const warnings: string[] = [];

  // 1. Resolve operator agencies; without a match, fall back to the S-line pattern alone.
  const { ids: agencyIds, names: matchedAgencies } = resolveAgencies(
    input.agencyTxt,
    agencyPattern,
  );
  if (input.agencyTxt && agencyIds.size === 0) {
    warnings.push(
      `No agency in agency.txt matched ${agencyPattern} — falling back to the S-line pattern alone.`,
    );
  }

  // 2. Map S-line routes (within those agencies) to their line names.
  const routeIdToLine = mapRoutesToLines(input.routesTxt, agencyIds);

  // 3. Group train numbers per line. A feed with no trip_short_name column at all cannot
  //    supply Zugnummern (gtfs.de's and DELFI's GTFS exports are like this) — flag it up
  //    front so the failure is obvious instead of a silent "0 lines".
  const allTrips = parseCsv(input.tripsTxt);
  const hasShortNameColumn = allTrips.length > 0 && 'trip_short_name' in allTrips[0]!;
  // Only trips on the matched lines matter, so the out-of-year count reports those alone.
  const tripsOnMatchedLines = allTrips.filter((trip) => routeIdToLine.has(col(trip, 'route_id')));
  if (!hasShortNameColumn) {
    warnings.push(
      'trips.txt has no trip_short_name column — this feed carries no train numbers ' +
        '(Zugnummern) and cannot seed the mapping. Use the NVBW "Fahrplandaten ohne ' +
        'Liniennetz" GTFS, which includes trip_short_name.',
    );
  }
  const trips = selectTripsInFahrplanYear(
    tripsOnMatchedLines,
    input.calendarDatesTxt,
    options.fahrplanYear,
    warnings,
  );
  const { numbersByLine, tripsWithoutShortName } = collectTrainNumbersByLine(trips, routeIdToLine);
  if (hasShortNameColumn && tripsWithoutShortName > 0) {
    warnings.push(
      `${tripsWithoutShortName} trip(s) on matched routes had no trip_short_name ` +
        `(e.g. tram-train lines without Zugnummern).`,
    );
  }

  // 4. Emit one flat, numerically-sorted list of train numbers per line.
  const definitions: TrainLineDefinition[] = [];
  for (const line of [...new Set(routeIdToLine.values())].sort()) {
    const numbers = numbersByLine.get(line);
    if (!numbers || numbers.size === 0) {
      warnings.push(`Line ${line} matched a route but had no numeric train numbers.`);
      definitions.push({ line, trainNumbers: [] });
      continue;
    }
    const trainNumbers = [...numbers].sort((a, b) => a - b).map(String);
    definitions.push({ line, trainNumbers });
  }

  return { definitions, warnings, matchedAgencies };
}

// --- Ambiguous-trip sidecar -------------------------------------------------------------
// A ~10% minority of train numbers run on more than one line. The flat lists above cannot
// say which line a given cancellation belongs to; this sidecar records each shared number's
// per-trip { line, departure, arrival } + the dates it runs, so the parser can match the
// article's date/times and report exactly the line(s) of the one physical run. Built from
// the same feed, but additionally needs stop_times.txt for the departure/arrival times.

/** GTFS `HH:MM:SS` (hours may exceed 24) → `HH:MM` folded into a 24-hour clock. */
function gtfsTimeToHHMM(time: string): string {
  const [h, m] = time.split(':');
  const hh = (((Number(h) % 24) + 24) % 24).toString().padStart(2, '0');
  return `${hh}:${m}`;
}

/** Day after a `YYYYMMDD` date, as `YYYYMMDD` (used to detect contiguous date runs). */
function nextDay(date: string): string {
  const dt = new Date(Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8)));
  dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().slice(0, 10).replace(/-/g, '');
}

/** Collapses a set of `YYYYMMDD` dates into sorted, inclusive contiguous ranges. */
function compressDates(dates: Iterable<string>): DateRange[] {
  const sorted = [...new Set(dates)].sort();
  const ranges: [string, string][] = [];
  for (const date of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && nextDay(last[1]) === date) last[1] = date;
    else ranges.push([date, date]);
  }
  return ranges;
}

/** Decodes a (potentially multi-GB) byte buffer line by line without building one string. */
function* iterateLines(bytes: Uint8Array): Generator<string> {
  const decoder = new TextDecoder('utf-8');
  const CHUNK = 1 << 24; // 16 MiB
  let buffer = '';
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    buffer += decoder.decode(bytes.subarray(offset, offset + CHUNK), { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl !== -1) {
      yield buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
    }
  }
  if (buffer.length > 0) yield buffer;
}

export interface TripEndpoint {
  readonly dep: string;
  readonly arr: string;
}

/**
 * Streams stop_times.txt and returns first-stop departure / last-stop arrival per wanted
 * trip. Only the leading columns (trip_id, arrival_time, departure_time, stop_sequence)
 * are read; they are simple unquoted tokens, so a plain comma split is safe even though
 * later columns (stop_headsign) may be quoted.
 */
export function collectTripEndpoints(
  stopTimesBytes: Uint8Array,
  wantedTripIds: ReadonlySet<string>,
): Map<string, TripEndpoint> {
  const lines = iterateLines(stopTimesBytes);
  const header = lines.next().value;
  if (!header) return new Map();
  const cols = header.split(',').map((c: string) => c.trim().replace(/^"|"$/g, ''));
  const columnIndex = (name: string) => cols.indexOf(name);
  const tripIdColumn = columnIndex('trip_id');
  const arrivalColumn = columnIndex('arrival_time');
  const departureColumn = columnIndex('departure_time');
  const sequenceColumn = columnIndex('stop_sequence');
  if (tripIdColumn < 0 || arrivalColumn < 0 || departureColumn < 0 || sequenceColumn < 0) {
    throw new Error(
      'stop_times.txt is missing one of trip_id/arrival_time/departure_time/stop_sequence',
    );
  }

  // GTFS values here are quoted (e.g. `"ovf-1-…","09:13:00",…`); strip the surrounding
  // quotes. The columns we read (trip_id, times, stop_sequence) precede any field that
  // could contain a comma, so a plain split is still safe.
  const unquote = (value: string | undefined): string => (value ?? '').replace(/^"|"$/g, '');

  const endpointsByTripId = new Map<
    string,
    { minSeq: number; maxSeq: number; dep: string; arr: string }
  >();
  for (const line of lines) {
    const fields = line.split(',');
    const tripId = unquote(fields[tripIdColumn]);
    if (!tripId || !wantedTripIds.has(tripId)) continue;
    const seq = Number(unquote(fields[sequenceColumn]));
    let entry = endpointsByTripId.get(tripId);
    if (!entry)
      endpointsByTripId.set(
        tripId,
        (entry = { minSeq: Infinity, maxSeq: -Infinity, dep: '', arr: '' }),
      );
    if (seq < entry.minSeq) {
      entry.minSeq = seq;
      entry.dep = gtfsTimeToHHMM(
        unquote(fields[departureColumn]) || unquote(fields[arrivalColumn]),
      );
    }
    if (seq > entry.maxSeq) {
      entry.maxSeq = seq;
      entry.arr = gtfsTimeToHHMM(
        unquote(fields[arrivalColumn]) || unquote(fields[departureColumn]),
      );
    }
  }

  const endpoints = new Map<string, TripEndpoint>();
  for (const [tripId, entry] of endpointsByTripId)
    if (entry.dep && entry.arr) endpoints.set(tripId, { dep: entry.dep, arr: entry.arr });
  return endpoints;
}

/** service_id → set of operating dates (added dates minus removed), from calendar_dates.txt. */
function collectServiceDates(calendarDatesTxt: string): Map<string, Set<string>> {
  const dates = new Map<string, Set<string>>();
  for (const row of parseCsv(calendarDatesTxt)) {
    if (col(row, 'exception_type') !== '1') continue;
    const id = col(row, 'service_id');
    (dates.get(id) ?? dates.set(id, new Set()).get(id)!).add(col(row, 'date'));
  }
  for (const row of parseCsv(calendarDatesTxt)) {
    if (col(row, 'exception_type') === '2')
      dates.get(col(row, 'service_id'))?.delete(col(row, 'date'));
  }
  return dates;
}

export interface AmbiguousResult {
  readonly trips: Record<string, TripSignature[]>;
  readonly sharedNumberCount: number;
  readonly warnings: string[];
}

/**
 * Train numbers (numeric Zugnummern) that GTFS runs on more than one of the mapped lines —
 * the only numbers the flat per-line lists cannot disambiguate, so the only ones the
 * sidecar needs to describe.
 */
function findSharedTrainNumbers(
  routeIdToLine: ReadonlyMap<string, string>,
  trips: readonly Record<string, string>[],
): Set<string> {
  const linesByNumber = new Map<string, Set<string>>();
  for (const trip of trips) {
    const line = routeIdToLine.get(col(trip, 'route_id'));
    const number = col(trip, 'trip_short_name');
    if (!line || !/^\d+$/.test(number)) continue;
    (linesByNumber.get(number) ?? linesByNumber.set(number, new Set()).get(number)!).add(line);
  }
  return new Set(
    [...linesByNumber].filter(([, lines]) => lines.size > 1).map(([number]) => number),
  );
}

/**
 * Builds the ambiguous-trip signatures: for every train number that runs on more than one
 * line, the distinct `{ line, dep, arr }` signatures and the dates each is active. Pure
 * and offline (endpoints are precomputed) so it can be unit-tested without a real feed.
 */
export function buildAmbiguousTrips(
  input: { routesTxt: string; tripsTxt: string; calendarDatesTxt: string; agencyTxt?: string },
  endpoints: ReadonlyMap<string, TripEndpoint>,
  options: SeedOptions = {},
): AmbiguousResult {
  const warnings: string[] = [];
  const { ids: agencyIds } = resolveAgencies(
    input.agencyTxt,
    options.agencyPattern ?? DEFAULT_AGENCY_PATTERN,
  );
  const routeIdToLine = mapRoutesToLines(input.routesTxt, agencyIds);
  // Keep the filter's warnings out of this result: buildLineDefinitions reports them already.
  const trips = selectTripsInFahrplanYear(
    parseCsv(input.tripsTxt),
    input.calendarDatesTxt,
    options.fahrplanYear,
    [],
  );
  const shared = findSharedTrainNumbers(routeIdToLine, trips).union(
    options.knownSharedNumbers ?? new Set(),
  );

  const allServiceDates = collectServiceDates(input.calendarDatesTxt);
  const datesByServiceId =
    options.fahrplanYear === undefined
      ? allServiceDates
      : restrictServiceDatesToFahrplanYear(allServiceDates, options.fahrplanYear);
  if (shared.size > 0 && hasNoServiceDates(allServiceDates)) {
    warnings.push(
      'calendar_dates.txt produced no service dates — this feed likely expresses regular ' +
        'service via calendar.txt (weekday flags), which the seeder does not read. The ' +
        'sidecar will be empty and lookup degrades to flat-list (no date/time ' +
        'disambiguation). Use a feed that enumerates dates in calendar_dates.txt.',
    );
  }

  // number → "line|dep|arr" → accumulated dates
  type SignatureDraft = { line: string; dep: string; arr: string; dates: Set<string> };
  const draftsByNumber = new Map<string, Map<string, SignatureDraft>>();
  for (const trip of trips) {
    const number = col(trip, 'trip_short_name');
    if (!shared.has(number)) continue;
    const line = routeIdToLine.get(col(trip, 'route_id'));
    const endpoint = endpoints.get(col(trip, 'trip_id'));
    if (!line || !endpoint) continue;

    const key = `${line}|${endpoint.dep}|${endpoint.arr}`;
    const drafts = draftsByNumber.get(number) ?? draftsByNumber.set(number, new Map()).get(number)!;
    const draft = drafts.get(key) ?? {
      line,
      dep: endpoint.dep,
      arr: endpoint.arr,
      dates: new Set(),
    };
    for (const date of datesByServiceId.get(col(trip, 'service_id')) ?? []) draft.dates.add(date);
    drafts.set(key, draft);
  }

  const result: Record<string, TripSignature[]> = {};
  for (const number of [...draftsByNumber.keys()].sort((a, b) => Number(a) - Number(b))) {
    const signatures = [...draftsByNumber.get(number)!.values()]
      .filter((draft) => draft.dates.size > 0)
      .sort((a, b) => a.line.localeCompare(b.line) || a.dep.localeCompare(b.dep))
      .map((draft) => ({
        line: draft.line,
        dep: draft.dep,
        arr: draft.arr,
        dates: compressDates(draft.dates),
      }));
    if (signatures.length > 0) result[number] = signatures;
  }

  const withoutEndpoints = [...shared].filter(
    (number) => !(number in result) && !options.knownSharedNumbers?.has(number),
  ).length;
  if (withoutEndpoints > 0) {
    warnings.push(
      `${withoutEndpoints} shared number(s) had no usable stop_times and were skipped.`,
    );
  }

  // Warn if the feed's coverage starts after the Fahrplan period begins: dates before the
  // earliest signature cannot be date-disambiguated and fall back to all candidate lines.
  const periodStart = options.fahrplanYear
    ? getFahrplanYearGtfsDateRange(options.fahrplanYear).start
    : undefined;
  if (periodStart) {
    const earliest = Object.values(result)
      .flat()
      .flatMap((s) => s.dates.map(([start]) => start))
      .sort()[0];
    if (earliest && earliest > periodStart) {
      warnings.push(
        `Feed coverage starts ${earliest}, after the Fahrplan ${options.fahrplanYear} start ` +
          `${periodStart}. Cancellations dated before ${earliest} cannot be date-disambiguated ` +
          `(they degrade to all candidate lines). Seed from a feed covering the period start.`,
      );
    }
  }

  return { trips: result, sharedNumberCount: shared.size, warnings };
}

/** First service date the feed describes; undefined when it enumerates no dates. */
export function findCoverageStart(calendarDatesTxt: string): string | undefined {
  let earliest: string | undefined;
  for (const dates of collectServiceDates(calendarDatesTxt).values()) {
    for (const date of dates) if (earliest === undefined || date < earliest) earliest = date;
  }
  return earliest;
}

/** Adds a feed's train numbers to the ones already known for the same Fahrplan year. */
export function mergeLineDefinitions(
  existing: readonly TrainLineDefinition[],
  seeded: readonly TrainLineDefinition[],
): TrainLineDefinition[] {
  const numbersByLine = new Map<string, Set<string>>();
  for (const { line, trainNumbers } of [...existing, ...seeded]) {
    const numbers = numbersByLine.get(line) ?? new Set();
    trainNumbers.forEach((number) => numbers.add(number));
    numbersByLine.set(line, numbers);
  }
  return [...numbersByLine]
    .sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([line, numbers]) => ({
      line,
      trainNumbers: [...numbers].sort((a, b) => Number(a) - Number(b)),
    }));
}

/** Day before a `YYYYMMDD` date, as `YYYYMMDD`. */
function previousDay(date: string): string {
  const dt = new Date(Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8) - 1));
  return dt.toISOString().slice(0, 10).replace(/-/g, '');
}

/**
 * Merges a feed's signatures into the year's existing ones. From `coverageStart` on the feed is
 * authoritative; before it, only the existing signatures know which runs were in service.
 */
export function mergeAmbiguousTrips(
  existing: Readonly<Record<string, readonly TripSignature[]>>,
  seeded: Readonly<Record<string, readonly TripSignature[]>>,
  coverageStart: string,
): Record<string, TripSignature[]> {
  const lastRetainedDate = previousDay(coverageStart);
  const merged: Record<string, TripSignature[]> = {};
  const numbers = new Set([...Object.keys(existing), ...Object.keys(seeded)]);

  for (const number of [...numbers].sort((a, b) => Number(a) - Number(b))) {
    const signaturesByRun = new Map<string, TripSignature>();
    const add = (signature: TripSignature, dates: readonly DateRange[]): void => {
      if (dates.length === 0) return;
      const run = `${signature.line}|${signature.dep}|${signature.arr}`;
      const ranges = [...(signaturesByRun.get(run)?.dates ?? [])];
      for (const [start, end] of dates) {
        const last = ranges.at(-1);
        if (last && nextDay(last[1]) === start) ranges[ranges.length - 1] = [last[0], end];
        else ranges.push([start, end]);
      }
      signaturesByRun.set(run, { ...signature, dates: ranges });
    };

    for (const signature of existing[number] ?? []) {
      const retained = signature.dates
        .filter(([start]) => start < coverageStart)
        .map(([start, end]): DateRange => [start, end < coverageStart ? end : lastRetainedDate]);
      add(signature, retained);
    }
    for (const signature of seeded[number] ?? []) add(signature, signature.dates);

    if (signaturesByRun.size > 0) {
      merged[number] = [...signaturesByRun.values()].sort(
        (a, b) => a.line.localeCompare(b.line) || a.dep.localeCompare(b.dep),
      );
    }
  }
  return merged;
}

const NEEDED_GTFS_FILES = new Set([
  'routes.txt',
  'trips.txt',
  'agency.txt',
  'calendar_dates.txt',
  'stop_times.txt',
]);

function readGtfsFromZip(zipPath: string): {
  routesTxt: string;
  tripsTxt: string;
  calendarDatesTxt: string;
  stopTimesBytes: Uint8Array;
  agencyTxt?: string;
} {
  // Decompress only the tables we use — skips shapes.txt and keeps memory bounded.
  const unzipped = unzipSync(new Uint8Array(readFileSync(zipPath)), {
    filter: (file) => NEEDED_GTFS_FILES.has(file.name.split('/').pop()!),
  });
  // Index by basename so nested paths (e.g. "gtfs/routes.txt") still resolve.
  const byName = new Map<string, Uint8Array>();
  for (const [path, bytes] of Object.entries(unzipped)) {
    byName.set(path.split('/').pop()!, bytes);
  }
  const read = (name: string): string | undefined => {
    const bytes = byName.get(name);
    return bytes ? strFromU8(bytes) : undefined; // safe: these tables are well under 512 MB
  };

  const routesTxt = read('routes.txt');
  const tripsTxt = read('trips.txt');
  const stopTimesBytes = byName.get('stop_times.txt'); // kept as bytes; it can exceed 1 GB
  if (!routesTxt) throw new Error(`routes.txt not found in ${zipPath}`);
  if (!tripsTxt) throw new Error(`trips.txt not found in ${zipPath}`);
  if (!stopTimesBytes) throw new Error(`stop_times.txt not found in ${zipPath}`);

  return {
    routesTxt,
    tripsTxt,
    calendarDatesTxt: read('calendar_dates.txt') ?? '',
    stopTimesBytes,
    ...(read('agency.txt') ? { agencyTxt: read('agency.txt')! } : {}),
  };
}

function slugify(line: string): string {
  return line.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

interface CliArgs {
  zipPath: string;
  /** Explicit `--year`; undefined seeds the current and every later year the feed covers. */
  year: number | undefined;
  agencyPattern: RegExp;
  dryRun: boolean;
  skipSidecar: boolean;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let zipPath: string | undefined;
  let year: number | undefined;
  let agencyPattern = DEFAULT_AGENCY_PATTERN;
  let dryRun = false;
  let skipSidecar = false;

  for (const arg of argv) {
    if (arg.startsWith('--year=')) year = Number.parseInt(arg.slice('--year='.length), 10);
    else if (arg.startsWith('--agency='))
      agencyPattern = new RegExp(arg.slice('--agency='.length), 'i');
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--skip-sidecar') skipSidecar = true;
    else if (!arg.startsWith('--')) zipPath = arg;
  }

  // Default to the git-ignored drop folder so the common case is just `npm run seed-train-lines`.
  zipPath = zipPath ?? join(process.cwd(), DEFAULT_ZIP_PATH);

  if (!existsSync(zipPath)) {
    throw new Error(
      `GTFS zip not found at ${zipPath}.\n` +
        `Put a feed at ${DEFAULT_ZIP_PATH} (see gtfs-data/README.md) or pass an explicit path:\n` +
        `  npm run seed-train-lines -- <path-to-gtfs.zip> [--year=N] [--agency=RE] [--dry-run]`,
    );
  }
  if (year !== undefined && !getFahrplanYearDefinition(year)) {
    throw new Error(`Unknown Fahrplan year ${year}. Add it to FAHRPLAN_YEARS in src/fahrplan.ts.`);
  }

  return { zipPath, year, agencyPattern, dryRun, skipSidecar };
}

/** The `trip_id`s of every trip whose number runs on more than one S-line. */
function collectSharedNumberTripIds(
  routeIdToLine: ReadonlyMap<string, string>,
  trips: readonly Record<string, string>[],
  knownSharedNumbers: ReadonlySet<string>,
): Set<string> {
  const shared = findSharedTrainNumbers(routeIdToLine, trips).union(knownSharedNumbers);
  const sharedTripIds = new Set<string>();
  for (const trip of trips) {
    if (shared.has(col(trip, 'trip_short_name'))) sharedTripIds.add(col(trip, 'trip_id'));
  }
  return sharedTripIds;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  console.log(`Reading GTFS from ${args.zipPath} …`);
  const gtfs = readGtfsFromZip(args.zipPath);
  const coverageStart = findCoverageStart(gtfs.calendarDatesTxt);
  // Without service dates a merge cannot tell which existing signatures the feed supersedes, nor
  // which Fahrplan year a trip belongs to. Fail instead of mixing timetables.
  if (coverageStart === undefined) {
    throw new Error(`${args.zipPath} lists no service dates in calendar_dates.txt; cannot seed.`);
  }

  const currentFahrplanYear = getCurrentFahrplanYear();
  if (args.year === undefined && currentFahrplanYear === undefined) {
    throw new Error('Today is in no known Fahrplan year. Add it to src/fahrplan.ts.');
  }
  const fahrplanYears =
    args.year !== undefined
      ? [args.year]
      : FAHRPLAN_YEARS.map(({ year }) => year).filter((year) => year >= currentFahrplanYear!);

  let yearsSeeded = 0;
  for (const fahrplanYear of fahrplanYears) {
    if (await seedFahrplanYear(gtfs, fahrplanYear, coverageStart, args)) yearsSeeded += 1;
  }
  if (yearsSeeded === 0) {
    throw new Error(`The feed has no train numbers for Fahrplan ${fahrplanYears.join(', ')}.`);
  }
  console.log(`\nDone${args.dryRun ? ' (no files written)' : ''}.`);
}

/** Merges the feed into one Fahrplan year. Returns false when the feed has no trips in it. */
async function seedFahrplanYear(
  gtfs: ReturnType<typeof readGtfsFromZip>,
  fahrplanYear: number,
  coverageStart: string,
  args: CliArgs,
): Promise<boolean> {
  const { definitions, warnings, matchedAgencies } = buildLineDefinitions(gtfs, {
    agencyPattern: args.agencyPattern,
    fahrplanYear,
  });
  if (definitions.every(({ trainNumbers }) => trainNumbers.length === 0)) {
    console.log(`\nFahrplan ${fahrplanYear}: the feed has no trips for it — skipped.`);
    return false;
  }

  const outDir = join(process.cwd(), 'docs', String(fahrplanYear), 'train-line-definitions');
  console.log(`\nFahrplan ${fahrplanYear} → ${outDir}${args.dryRun ? ' [dry run]' : ''}`);
  if (matchedAgencies.length > 0) console.log(`Matched agencies: ${matchedAgencies.join(', ')}`);

  const existing = loadTrainLineDefinitions(fahrplanYear);
  const existingCounts = new Map(existing.map((def) => [def.line, def.trainNumbers.length]));
  for (const def of mergeLineDefinitions(existing, definitions)) {
    // Skip lines with no train numbers (e.g. tram-train lines without Zugnummern) —
    // an empty definition adds nothing and only clutters the directory.
    if (def.trainNumbers.length === 0) {
      console.log(`  ${def.line.padEnd(5)} no train numbers — skipped`);
      continue;
    }

    const added = def.trainNumbers.length - (existingCounts.get(def.line) ?? 0);
    console.log(`  ${def.line.padEnd(5)} ${def.trainNumbers.length} train number(s), ${added} new`);
    if (!args.dryRun) {
      await writeJsonFile(join(outDir, `${slugify(def.line)}.json`), def);
    }
  }

  const sidecarWarnings = args.skipSidecar
    ? []
    : await seedAmbiguousSidecar(gtfs, fahrplanYear, coverageStart, args, outDir);

  const allWarnings = [...warnings, ...sidecarWarnings];
  if (allWarnings.length > 0) {
    console.log('\nWarnings:');
    for (const warning of allWarnings) console.log(`  ⚠️  ${warning}`);
  }
  return true;
}

/** Merges the ambiguous-trip sidecar of one Fahrplan year; returns any warnings to surface. */
async function seedAmbiguousSidecar(
  gtfs: ReturnType<typeof readGtfsFromZip>,
  fahrplanYear: number,
  coverageStart: string,
  args: CliArgs,
  outDir: string,
): Promise<string[]> {
  const sidecarPath = join(outDir, AMBIGUOUS_TRIPS_FILENAME);
  const existing = (await readJsonFile<AmbiguousTripsFile>(sidecarPath))?.trips ?? {};
  const knownSharedNumbers = new Set(Object.keys(existing));

  const { ids: agencyIds } = resolveAgencies(gtfs.agencyTxt, args.agencyPattern);
  const routeIdToLine = mapRoutesToLines(gtfs.routesTxt, agencyIds);
  const sharedTripIds = collectSharedNumberTripIds(
    routeIdToLine,
    parseCsv(gtfs.tripsTxt),
    knownSharedNumbers,
  );

  console.log(`\nScanning stop_times.txt for ${sharedTripIds.size} shared-number trips …`);
  const endpoints = collectTripEndpoints(gtfs.stopTimesBytes, sharedTripIds);

  const seeded = buildAmbiguousTrips(gtfs, endpoints, {
    agencyPattern: args.agencyPattern,
    fahrplanYear,
    knownSharedNumbers,
  });
  const trips = mergeAmbiguousTrips(existing, seeded.trips, coverageStart);

  const numberCount = Object.keys(trips).length;
  const signatureCount = Object.values(trips).reduce((sum, sigs) => sum + sigs.length, 0);
  console.log(
    `Ambiguous sidecar: ${numberCount} shared number(s), ${signatureCount} signature(s)` +
      (args.dryRun ? ' [dry run]' : ''),
  );

  if (!args.dryRun) {
    const file: AmbiguousTripsFile = { version: 1, year: fahrplanYear, trips };
    await writeJsonFile(sidecarPath, file);
  }
  return seeded.warnings;
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
