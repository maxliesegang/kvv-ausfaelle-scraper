/**
 * German Fahrplan (train schedule) year definitions and utilities.
 * Fahrplan years differ from calendar years - they run from mid-December to mid-December.
 */

import { formatBerlinWallClock } from './utils/berlin-time.js';
import { listSubdirectories } from './utils/fs.js';

export interface FahrplanYear {
  readonly year: number;
  readonly startDate: string; // ISO date: YYYY-MM-DD
  readonly endDate: string; // ISO date: YYYY-MM-DD
}

/**
 * The known Fahrplan years, oldest first and without gaps.
 *
 * Maintained by hand: no API publishes these dates, and a GTFS feed only states its own rolling
 * validity window. `tests/unit/fahrplan.test.ts` checks every entry against the Europe-wide rule
 * (the change takes effect on the Sunday after the second Saturday in December), and
 * `findFahrplanProblems` (`src/fahrplan-readiness.ts`) asks for the next entry before it is needed.
 */
export const FAHRPLAN_YEARS: readonly FahrplanYear[] = [
  { year: 2024, startDate: '2023-12-10', endDate: '2024-12-14' },
  { year: 2025, startDate: '2024-12-15', endDate: '2025-12-13' },
  { year: 2026, startDate: '2025-12-14', endDate: '2026-12-12' },
  { year: 2027, startDate: '2026-12-13', endDate: '2027-12-11' },
  { year: 2028, startDate: '2027-12-12', endDate: '2028-12-09' },
];

/** A Fahrplan-year storage folder is named by its 4-digit year (e.g. `docs/2026/`). */
const FAHRPLAN_YEAR_DIR_PATTERN = /^\d{4}$/;

/** Whether a directory name is a Fahrplan-year bucket (a bare 4-digit year). */
function isFahrplanYearDirName(name: string): boolean {
  return FAHRPLAN_YEAR_DIR_PATTERN.test(name);
}

/**
 * Lists the Fahrplan-year bucket directories (4-digit names) directly under `baseDir`, sorted.
 * The single source of truth for "which folders under `docs/` are year buckets", shared by the
 * site-index generator and the offline reparse tooling so they never drift apart.
 */
export async function listFahrplanYearDirectories(baseDir: string): Promise<string[]> {
  return (await listSubdirectories(baseDir)).filter(isFahrplanYearDirName).sort();
}

/**
 * Determines which Fahrplan year a given date belongs to.
 *
 * @param date - ISO date (YYYY-MM-DD) in Berlin local time
 * @returns The Fahrplan year (e.g., 2025), or undefined if date is outside known periods
 */
export function getFahrplanYear(date: string): number | undefined {
  return FAHRPLAN_YEARS.find(({ startDate, endDate }) => date >= startDate && date <= endDate)
    ?.year;
}

/**
 * Gets the current Fahrplan year based on today's date in Berlin, where the timetable changes
 * at local midnight.
 *
 * @returns The current Fahrplan year, or undefined if not in a known period
 */
export function getCurrentFahrplanYear(): number | undefined {
  return getFahrplanYear(formatBerlinWallClock(Date.now()).date);
}

/**
 * Gets the Fahrplan year definition for a specific year.
 *
 * @param year - The Fahrplan year number
 * @returns The Fahrplan year definition, or undefined if not found
 */
export function getFahrplanYearDefinition(year: number): FahrplanYear | undefined {
  return FAHRPLAN_YEARS.find((fahrplanYear) => fahrplanYear.year === year);
}
