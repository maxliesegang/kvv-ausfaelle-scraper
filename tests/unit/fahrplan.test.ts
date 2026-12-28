import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FAHRPLAN_YEARS, getFahrplanYear } from '../../src/fahrplan.js';
import { findFahrplanProblems, type FahrplanYearData } from '../../src/fahrplan-readiness.js';

/** The timetable changes at midnight after the second Saturday in December. */
function expectedStartDate(fahrplanYear: number): string {
  const firstOfDecember = new Date(Date.UTC(fahrplanYear - 1, 11, 1));
  const firstSaturday = 1 + ((6 - firstOfDecember.getUTCDay() + 7) % 7);
  return new Date(Date.UTC(fahrplanYear - 1, 11, firstSaturday + 8)).toISOString().slice(0, 10);
}

function dayAfter(isoDate: string): string {
  return new Date(Date.parse(isoDate) + 86_400_000).toISOString().slice(0, 10);
}

describe('Fahrplan year definitions', () => {
  it('starts every year on the Sunday after the second Saturday in December', () => {
    for (const { year, startDate } of FAHRPLAN_YEARS) {
      assert.equal(startDate, expectedStartDate(year), `Fahrplan ${year}`);
    }
  });

  it('ends every year the day before the next one starts', () => {
    for (const { year, endDate } of FAHRPLAN_YEARS) {
      assert.equal(dayAfter(endDate), expectedStartDate(year + 1), `Fahrplan ${year}`);
    }
  });

  it('assigns the days around a change to the right year', () => {
    assert.equal(getFahrplanYear('2026-12-12'), 2026);
    assert.equal(getFahrplanYear('2026-12-13'), 2027);
    assert.equal(getFahrplanYear('2023-12-09'), undefined);
  });
});

describe('Fahrplan readiness', () => {
  const covering = (end: string): FahrplanYearData => ({
    hasTrainNumbers: true,
    ambiguousTrips: {
      '85055': [{ line: 'S6', dep: '07:00', arr: '08:00', dates: [['20261213', end]] }],
    },
  });

  it('reports nothing while definitions and coverage reach far enough', () => {
    assert.deepEqual(
      findFahrplanProblems('2026-12-28', () => covering('20270612')),
      [],
    );
  });

  it('announces expiring timing signatures without failing the run', () => {
    const problems = findFahrplanProblems('2027-02-20', () => covering('20270227'));
    assert.deepEqual(
      problems.map(({ id, blocking }) => ({ id, blocking })),
      [{ id: 'coverage-ends-2027-02-27', blocking: false }],
    );
  });

  it('accepts signatures that reach the end of the Fahrplan year', () => {
    assert.deepEqual(
      findFahrplanProblems('2027-12-10', () => covering('20271211')),
      [],
    );
  });

  it('blocks when the current year has no train-line definitions', () => {
    const problems = findFahrplanProblems('2026-12-13', () => ({
      hasTrainNumbers: false,
      ambiguousTrips: {},
    }));
    assert.deepEqual(
      problems.map(({ id, blocking }) => ({ id, blocking })),
      [{ id: 'missing-definitions-2027', blocking: true }],
    );
  });

  it('asks for the next year before the last defined one ends', () => {
    const last = FAHRPLAN_YEARS.at(-1)!;
    const problems = findFahrplanProblems(last.endDate, () =>
      covering(last.endDate.replaceAll('-', '')),
    );
    assert.deepEqual(
      problems.map(({ id, blocking }) => ({ id, blocking })),
      [{ id: `undefined-year-${last.year + 1}`, blocking: false }],
    );
  });

  it('blocks when today is in no known year', () => {
    const [problem] = findFahrplanProblems(dayAfter(FAHRPLAN_YEARS.at(-1)!.endDate));
    assert.equal(problem?.blocking, true);
  });
});
