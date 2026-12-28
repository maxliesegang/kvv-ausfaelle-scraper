/**
 * Checks that the hand-maintained Fahrplan data still covers today and the near future. Without
 * this, a missing year or an expired feed only shows up as misfiled or lost trips.
 */

import { getFahrplanYear, getFahrplanYearDefinition } from './fahrplan.js';
import { loadTrainLineDefinitions } from './train-line-definitions/index.js';
import {
  loadAmbiguousTrips,
  type TripSignature,
} from './train-line-definitions/ambiguous-trips.js';

/** Notices announce trips weeks ahead, so the next year must be defined well before it starts. */
const NEXT_YEAR_LEAD_DAYS = 90;
/** Leaves time to seed a fresh feed before shared train numbers lose their timing signatures. */
const COVERAGE_LEAD_DAYS = 14;

export interface FahrplanProblem {
  /** Stable identifier, so a recurring problem is reported once. */
  readonly id: string;
  readonly message: string;
  /** Whether trips are being lost or misfiled today. */
  readonly blocking: boolean;
}

/** What is on disk for one Fahrplan year; injectable for deterministic tests. */
export interface FahrplanYearData {
  readonly hasTrainNumbers: boolean;
  readonly ambiguousTrips: Readonly<Record<string, readonly TripSignature[]>>;
}

function loadFahrplanYearData(fahrplanYear: number): FahrplanYearData {
  return {
    hasTrainNumbers: loadTrainLineDefinitions(fahrplanYear).length > 0,
    ambiguousTrips: loadAmbiguousTrips(fahrplanYear),
  };
}

function addDays(isoDate: string, days: number): string {
  return new Date(Date.parse(isoDate) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Last date any timing signature covers, as `YYYY-MM-DD`. */
function findCoverageEnd(ambiguousTrips: FahrplanYearData['ambiguousTrips']): string | undefined {
  const lastDate = Object.values(ambiguousTrips)
    .flat()
    .flatMap(({ dates }) => dates.map(([, end]) => end))
    .sort()
    .at(-1);
  return lastDate?.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
}

/** @param today - Berlin date (YYYY-MM-DD) */
export function findFahrplanProblems(
  today: string,
  loadYearData: (fahrplanYear: number) => FahrplanYearData = loadFahrplanYearData,
): FahrplanProblem[] {
  const fahrplanYear = getFahrplanYear(today);
  if (fahrplanYear === undefined) {
    return [
      {
        id: `undefined-year-${today.slice(0, 4)}`,
        message: `${today} is in no known Fahrplan year. Add it to src/fahrplan.ts.`,
        blocking: true,
      },
    ];
  }

  const problems: FahrplanProblem[] = [];
  const { endDate } = getFahrplanYearDefinition(fahrplanYear)!;
  const nextYear = fahrplanYear + 1;
  if (addDays(today, NEXT_YEAR_LEAD_DAYS) > endDate && !getFahrplanYearDefinition(nextYear)) {
    problems.push({
      id: `undefined-year-${nextYear}`,
      message:
        `Fahrplan ${fahrplanYear} ends on ${endDate} and ${nextYear} is not defined. ` +
        `Add it to src/fahrplan.ts.`,
      blocking: false,
    });
  }

  const { hasTrainNumbers, ambiguousTrips } = loadYearData(fahrplanYear);
  const seedHint = 'Run the "Seed train lines from GTFS" workflow and merge its pull request.';
  if (!hasTrainNumbers) {
    problems.push({
      id: `missing-definitions-${fahrplanYear}`,
      message: `Fahrplan ${fahrplanYear} has no train-line definitions. ${seedHint}`,
      blocking: true,
    });
    return problems;
  }

  const coverageEnd = findCoverageEnd(ambiguousTrips);
  if (coverageEnd && coverageEnd < endDate && coverageEnd < addDays(today, COVERAGE_LEAD_DAYS)) {
    problems.push({
      id: `coverage-ends-${coverageEnd}`,
      message:
        `Timing signatures for Fahrplan ${fahrplanYear} end on ${coverageEnd}; after that, shared ` +
        `train numbers can be filed under too many lines. ${seedHint}`,
      blocking: false,
    });
  }
  return problems;
}
