/**
 * Lines KVV reports under a sibling line of the same corridor.
 *
 * GTFS files some short workings under a line of their own, while KVV's notices list them under
 * the corridor's main line and never mention the short-working line. Published data follows the
 * notice: such a run is a cancellation of the line KVV named.
 *
 * A rule applies only when the article mentions none of the lines GTFS knows the run on and does
 * mention `reportedAs` (see `resolveLines` in `src/train-lines.ts`). An article naming S12 itself
 * therefore keeps S12. A one-off conflict belongs in `overrides.ts`, not here.
 *
 * Keyed by Fahrplan year because lines are recut at timetable changes. A year without rules fails
 * visibly (the number maps to no mentioned line) instead of inheriting a rule that may be wrong.
 */
export interface CorridorRule {
  /** Line GTFS files the run under. */
  readonly gtfsLine: string;
  /** Line KVV's notices report it as. */
  readonly reportedAs: string;
}

/** S12 reinforces the S11 Ittersbach corridor. */
const S12_AS_S11: CorridorRule = { gtfsLine: 'S12', reportedAs: 'S11' };
/** S52 short workings run on the S51 Germersheim corridor. */
const S52_AS_S51: CorridorRule = { gtfsLine: 'S52', reportedAs: 'S51' };

export const CORRIDOR_RULES_BY_FAHRPLAN_YEAR: Readonly<Record<number, readonly CorridorRule[]>> = {
  2026: [S12_AS_S11, S52_AS_S51],
  2027: [S12_AS_S11, S52_AS_S51],
};
