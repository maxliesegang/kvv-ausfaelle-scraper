import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildMarker,
  parseAuditLog,
  renderNotices,
  selectNewNotices,
} from '../../scripts/report-notices.js';
import { ParseError } from '../../src/parser/index.js';
import { judgeRun, type RunNotice, type RunOutcome } from '../../src/run-verdict.js';
import type { Cancellation } from '../../src/types.js';
import type { CollectTripsResult } from '../../src/workflow.js';

const articleUrl = (id: number): string =>
  `https://www.kvv.de/x.html?tx_ixkvvticker_list%5BdetailID%5D=Nettro_CMS_${id}`;

const trip = (fields: Partial<Cancellation> = {}): Cancellation => ({
  line: 'S1',
  date: '2026-12-28',
  stand: '2026-12-28T06:00:00.000Z',
  trainNumber: '10001',
  fromStop: 'A',
  fromTime: '08:00',
  toStop: 'B',
  toTime: '09:00',
  sourceUrl: articleUrl(1),
  capturedAt: '2026-12-28T06:05:00.000Z',
  cause: 'personnel',
  causeKeyword: 'personalmangel',
  ...fields,
});

function outcome(
  result: Partial<CollectTripsResult> = {},
  rest: Partial<Omit<RunOutcome, 'result'>> = {},
): RunOutcome {
  return {
    rssItemCount: 5,
    withheldTrips: [],
    fahrplanProblems: [],
    result: {
      cancellations: [trip()],
      articlesWithParseErrors: [],
      causeUnstatedSourceUrls: new Set(),
      articlesParsed: 1,
      articlesRequested: 5,
      articlesWithFetchErrors: 0,
      unexpectedErrors: [],
      ...result,
    },
    ...rest,
  };
}

const parseErrors = (count: number): CollectTripsResult['articlesWithParseErrors'] =>
  Array.from({ length: count }, (_, i) => ({
    sourceUrl: articleUrl(i + 1),
    error: new ParseError('no match'),
  }));

describe('judgeRun', () => {
  it('is quiet about a clean run', () => {
    assert.deepEqual(judgeRun(outcome()), { systemFailures: [], notices: [] });
  });

  it('turns single-article problems into notices, not failures', () => {
    const { systemFailures, notices } = judgeRun(
      outcome({
        articlesWithParseErrors: parseErrors(1),
        cancellations: [
          trip({ sourceUrl: articleUrl(2), cause: 'unknown' }),
          trip({ sourceUrl: articleUrl(3), line: 'UNKNOWN' }),
        ],
      }),
    );
    assert.deepEqual(systemFailures, []);
    assert.deepEqual(
      notices.map(({ kind, subject }) => [kind, subject]),
      [
        ['parse-error', 'Nettro_CMS_1'],
        ['unknown-cause', 'Nettro_CMS_2'],
        ['unresolved-line', 'Nettro_CMS_3'],
      ],
    );
  });

  it('ignores an unknown cause the article never stated', () => {
    const { notices } = judgeRun(
      outcome({
        cancellations: [trip({ cause: 'unknown' })],
        causeUnstatedSourceUrls: new Set([articleUrl(1)]),
      }),
    );
    assert.deepEqual(notices, []);
  });

  for (const [name, failing] of [
    ['an empty feed', outcome({}, { rssItemCount: 0 })],
    ['every detail page failing', outcome({ articlesWithFetchErrors: 5 })],
    [
      'several articles failing and none parsing',
      outcome({ articlesParsed: 0, articlesWithParseErrors: parseErrors(3) }),
    ],
    ['an unexpected error', outcome({ unexpectedErrors: ['boom'] })],
    ['a withheld trip', outcome({}, { withheldTrips: [trip({ date: '2062-12-16' })] })],
    [
      'a blocking Fahrplan problem',
      outcome({}, { fahrplanProblems: [{ id: 'x', message: 'missing', blocking: true }] }),
    ],
  ] as const) {
    it(`fails on ${name}`, () => {
      assert.equal(judgeRun(failing).systemFailures.length, 1);
    });
  }
});

describe('notice reporting', () => {
  const notice: RunNotice = {
    kind: 'parse-error',
    subject: 'Nettro_CMS_1',
    message: 'Zug 1 @someone ```',
    sourceUrl: articleUrl(1),
  };

  it('reports a notice once, but a different problem in the same article again', () => {
    const posted = [renderNotices([notice], undefined)];
    const other = { ...notice, message: 'Zug 2' };
    assert.deepEqual(selectNewNotices([notice, other, other], posted), [other]);
  });

  it('keeps article text inside its code block', () => {
    const text = renderNotices([notice], 'https://example.test/run');
    assert.ok(text.startsWith(buildMarker(notice)));
    assert.equal(text.split('```').length, 3);
  });

  it('groups audit problems by article', () => {
    const log = [
      "+   '/repo/docs/2027/articles/Nettro_CMS_7.txt:15: expected GTFS trip 1|08:00|09:00',",
      "+   '/repo/docs/2027/articles/Nettro_CMS_7.txt:16: expected GTFS trip 2|08:00|09:00'",
      "+   '/repo/docs/2027/articles/Nettro_CMS_7.txt:16: expected GTFS trip 2|08:00|09:00'",
    ].join('\n');
    const notices = parseAuditLog(log, '2026-12-28');
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.subject, 'Nettro_CMS_7');
    assert.equal(notices[0]?.message.split('\n').length, 2);
  });

  it('still reports an audit failure that names no article', () => {
    assert.equal(parseAuditLog('boom', '2026-12-28')[0]?.subject, '2026-12-28');
  });
});
