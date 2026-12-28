import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ParseError, parseDetailPage } from '../../src/parser/index.js';
import type { Cancellation } from '../../src/types.js';
import { loadRegressionArticle } from '../helpers/fixture-loader.js';
import { normalizeCancellation } from '../helpers/test-utils.js';

function parseArchivedArticle(id: string): Cancellation[] {
  // Prefers a pinned revision under `test-data/archives/`; see `loadRegressionArticle`. These
  // tests name specific train numbers, and KVV edits notices in place, so the roster they assert
  // has to be frozen rather than read from the mutable published archive.
  const article = loadRegressionArticle('2026', id);
  return parseDetailPage(article.body, article.url);
}

function findTrip(trips: Cancellation[], trainNumber: string): Cancellation {
  const trip = trips.find((candidate) => candidate.trainNumber === trainNumber);
  assert.ok(trip, `expected archived article to contain train ${trainNumber}`);
  return trip;
}

type RouteSummary = Pick<
  Cancellation,
  'trainNumber' | 'line' | 'fromStop' | 'fromTime' | 'toStop' | 'toTime'
>;

/** Projects a trip down to its train, resolved line, and endpoints for line-resolution assertions. */
function routeOf({
  trainNumber,
  line,
  fromStop,
  fromTime,
  toStop,
  toTime,
}: Cancellation): RouteSummary {
  return { trainNumber, line, fromStop, fromTime, toStop, toTime };
}

describe('archived article parser regressions', () => {
  test('keeps the cancellation endpoints when trailing prose contains later times', () => {
    const trips = parseArchivedArticle('Nettro_CMS_272351');

    assert.equal(trips.length, 1, 'trailing deployment details must not create another trip');
    assert.deepEqual(normalizeCancellation(trips[0]!), {
      line: 'S51',
      date: '2026-07-13',
      stand: '2026-07-13T04:13:00.000Z',
      trainNumber: '84892',
      fromStop: 'Karlsruhe Tullastraße',
      fromTime: '10:01',
      toStop: 'Karlsruhe Rheinbergstraße',
      toTime: '10:26',
      cause: 'personnel',
      causeKeyword: 'fahrpersonal',
    });
  });

  test('resolves every train in an S1/S11 article and keeps bare betriebsbedingt operational', () => {
    const trips = parseArchivedArticle('Nettro_CMS_272784');

    assert.deepEqual(
      trips.map(({ trainNumber, line }) => [trainNumber, line]),
      [
        ['30020', 'S1'],
        ['10039', 'S1'],
        ['10044', 'S1'],
        ['30037', 'S1'],
        ['20039', 'S11'],
        ['30044', 'S1'],
        ['30051', 'S1'],
        ['30054', 'S1'],
      ],
    );
    assert.ok(
      trips.every(
        ({ date, stand, cause, causeKeyword }) =>
          date === '2026-07-17' &&
          stand === '2026-07-17T04:39:00.000Z' &&
          cause === 'operational' &&
          causeKeyword === 'betriebsbedingt',
      ),
      'all trips should share the article metadata and classification',
    );
  });

  test('parses a dense S5/S51 article without omissions or false-positive trips', () => {
    const trips = parseArchivedArticle('Nettro_CMS_271521');

    assert.equal(trips.length, 33);
    assert.deepEqual(
      Object.fromEntries(
        [...new Set(trips.map(({ line }) => line))].map((line) => [
          line,
          trips.filter((trip) => trip.line === line).length,
        ]),
      ),
      { S5: 32, S51: 1 },
    );

    assert.deepEqual(
      normalizeCancellation(findTrip(trips, '85015')),
      {
        line: 'S5',
        date: '2026-07-04',
        stand: '2026-07-04T10:30:00.000Z',
        trainNumber: '85015',
        fromStop: 'Starkstr.',
        fromTime: '17:47',
        toStop: 'Pforzheim Hbf',
        toTime: '18:50',
        cause: 'personnel',
        causeKeyword: 'fahrpersonal',
      },
      'capitalized "Ab" must remain a valid row separator',
    );
    assert.deepEqual(
      normalizeCancellation(findTrip(trips, '85096')),
      {
        line: 'S5',
        date: '2026-07-04',
        stand: '2026-07-04T10:30:00.000Z',
        trainNumber: '85096',
        fromStop: 'Söllingen Bf.',
        fromTime: '23:19',
        toStop: 'Tullastraße',
        toTime: '23:36',
        cause: 'personnel',
        causeKeyword: 'fahrpersonal',
      },
      'the trailing (LT) annotation must not alter the destination',
    );
    assert.deepEqual(
      normalizeCancellation(findTrip(trips, '84945')),
      {
        line: 'S51',
        date: '2026-07-05',
        stand: '2026-07-04T10:30:00.000Z',
        trainNumber: '84945',
        fromStop: 'Tullastraße',
        fromTime: '00:37',
        toStop: 'Söllingen Bf.',
        toTime: '00:56',
        cause: 'personnel',
        causeKeyword: 'fahrpersonal',
      },
      'the after-midnight row must run on the day after the Stand and retain its line mapping',
    );
  });

  test('propagates a real vehicle classification to every parsed trip', () => {
    const trips = parseArchivedArticle('Nettro_CMS_272039');

    assert.deepEqual(trips.map(normalizeCancellation), [
      {
        line: 'S8',
        date: '2026-07-09',
        stand: '2026-07-09T10:00:00.000Z',
        trainNumber: '85646',
        fromStop: 'Freudenstadt Hbf',
        fromTime: '13:23',
        toStop: 'Freudenstadt Stadt',
        toTime: '13:28',
        cause: 'vehicle',
        causeKeyword: 'fahrzeugstoerung',
      },
      {
        line: 'S8',
        date: '2026-07-09',
        stand: '2026-07-09T10:00:00.000Z',
        trainNumber: '85643',
        fromStop: 'Freudenstadt Stadt',
        fromTime: '14:32',
        toStop: 'Freudenstadt Hbf',
        toTime: '14:37',
        cause: 'vehicle',
        causeKeyword: 'fahrzeugstoerung',
      },
    ]);
  });

  test('resolves shared S8/S81 article trains to their individual lines', () => {
    const trips = parseArchivedArticle('Nettro_CMS_272824');

    assert.deepEqual(trips.map(routeOf), [
      {
        trainNumber: '85647',
        line: 'S8',
        fromStop: 'Karlsruhe Tullastraße',
        fromTime: '13:57',
        toStop: 'Freudenstadt Hbf',
        toTime: '16:07',
      },
      {
        trainNumber: '85660',
        line: 'S81',
        fromStop: 'Freudenstadt Hbf',
        fromTime: '17:21',
        toStop: 'Karlsruhe Hbf',
        toTime: '19:16',
      },
    ]);
  });

  test('applies source-scoped S6 overrides while parsing the archived source URL', () => {
    const trips = parseArchivedArticle('Nettro_CMS_272859');

    assert.equal(trips.length, 13);
    assert.deepEqual(
      trips
        .filter(({ trainNumber }) => trainNumber === '74351' || trainNumber === '74352')
        .map(routeOf),
      [
        {
          trainNumber: '74352',
          line: 'S6',
          fromStop: 'Bad Wildbad Kurpark',
          fromTime: '21:05',
          toStop: 'Pforzheim Bahnhof',
          toTime: '21:40',
        },
        {
          trainNumber: '74351',
          line: 'S6',
          fromStop: 'Pforzheim Bahnhof',
          fromTime: '22:17',
          toStop: 'Bad Wildbad Kurpark',
          toTime: '22:52',
        },
      ],
    );
  });

  test('resolves an S52-only Germersheim run in an S5/S51 article via the corridor rule', () => {
    const trips = parseArchivedArticle('Nettro_CMS_273506');

    // GTFS files 85481 only under S52, the sibling short-working on the S51 Germersheim
    // corridor, which this S5/S51 notice never mentions — without the corridor rule the
    // article fails to parse with a MultiLineMappingError.
    assert.deepEqual(routeOf(findTrip(trips, '85481')), {
      trainNumber: '85481',
      line: 'S51',
      fromStop: 'Germersheim',
      fromTime: '13:26',
      toStop: 'KA Marktplatz',
      toTime: '14:26',
    });
    assert.ok(
      trips.every(({ line }) => line === 'S5' || line === 'S51'),
      'every trip must resolve to one of the mentioned lines',
    );
  });

  test('resolves an S52-only run and a GTFS-unknown depot run in an S5/S51 article', () => {
    const trips = parseArchivedArticle('Nettro_CMS_274370');

    // 84885 is an S52 in GTFS (the sibling short-working on the S51 Germersheim corridor)
    // and 80702 is in no GTFS line list at all, so they need the corridor rule and this
    // article's override — otherwise the notice fails to parse with a MultiLineMappingError.
    assert.deepEqual(routeOf(findTrip(trips, '84885')), {
      trainNumber: '84885',
      line: 'S51',
      fromStop: 'Germersheim Bahnhof',
      fromTime: '07:26',
      toStop: 'Karlsruhe Marktplatz',
      toTime: '08:26',
    });
    assert.deepEqual(routeOf(findTrip(trips, '80702')), {
      trainNumber: '80702',
      line: 'S51',
      fromStop: 'Karlsruhe Marktplatz',
      fromTime: '08:39',
      toStop: 'Karlsruhe Albtalbahnhof',
      toTime: '08:48',
    });
    // KVV rewrites this notice in place — it has already grown from an S5/S51 notice into an
    // S5/S51/S6 one — so pin the overrides, not the roster. `archive-corpus.test.ts` audits
    // that every numbered row in every archive parses.
    assert.ok(
      trips.every(({ line }) => line !== 'UNKNOWN'),
      'every trip must resolve to a line',
    );
  });

  test('parses trip rows whose train number carries a trailing colon', () => {
    const trips = parseArchivedArticle('Nettro_CMS_273364');

    // KVV keeps rewriting this notice in place — earlier revisions listed the morning runs
    // and later ones dropped them as they passed — so the list tracks the archive as stored.
    assert.deepEqual(trips.map(routeOf), [
      {
        trainNumber: '10047',
        line: 'S1',
        fromStop: 'Ettlingen Albgaubad',
        fromTime: '12:54',
        toStop: 'Hochstetten',
        toTime: '14:06',
      },
      {
        trainNumber: '20044',
        line: 'S11',
        fromStop: 'Hochstetten',
        fromTime: '14:12',
        toStop: 'Ettlingen Stadt',
        toTime: '15:18',
      },
      {
        // GTFS knows 40014 only as an S12 — the reinforcement line on the S11 Ittersbach
        // corridor — which the S1/S11 article never mentions, so an override maps it to S11.
        trainNumber: '40014',
        line: 'S11',
        fromStop: 'KA Tullastraße',
        fromTime: '15:36',
        toStop: 'Ittersbach Rathaus',
        toTime: '16:29',
      },
    ]);
    assert.ok(
      trips.every(
        ({ cause, causeKeyword }) => cause === 'personnel' && causeKeyword === 'fahrpersonal',
      ),
      'the "S1/S11:" group header must not disturb the article classification',
    );
  });

  test('maps the S12-numbered S11 corridor run in the 2026-08-03 notice', () => {
    const trips = parseArchivedArticle('Nettro_CMS_273841');

    assert.deepEqual(trips.map(routeOf), [
      {
        trainNumber: '40015',
        line: 'S11',
        fromStop: 'Ittersbach Rathaus',
        fromTime: '07:36',
        toStop: 'Tullastrasse',
        toTime: '08:32',
      },
    ]);
  });

  test('parses "bis" rows that omit the "an" arrival marker', () => {
    const trips = parseArchivedArticle('Nettro_CMS_273728');

    assert.deepEqual(trips.map(normalizeCancellation), [
      {
        line: 'S7',
        date: '2026-07-31',
        stand: '2026-07-31T06:21:00.000Z',
        trainNumber: '85567',
        fromStop: 'Ka Tullastrasse',
        fromTime: '09:17',
        toStop: 'Achern',
        toTime: '10:25',
        cause: 'personnel',
        causeKeyword: 'fahrpersonal',
      },
      {
        line: 'S7',
        date: '2026-07-31',
        stand: '2026-07-31T06:21:00.000Z',
        trainNumber: '85568',
        fromStop: 'Achern',
        fromTime: '10:33',
        toStop: 'Ka Tullastrasse',
        toTime: '11:40',
        cause: 'personnel',
        causeKeyword: 'fahrpersonal',
      },
    ]);
  });

  test('parses an article mixing bare "bis" rows with parenthesized-time rows', () => {
    const trips = parseArchivedArticle('Nettro_CMS_273683');

    assert.equal(trips.length, 10, 'neither row layout may be dropped');
    assert.deepEqual(trips.slice(0, 3).map(routeOf), [
      {
        trainNumber: '84728',
        line: 'S5',
        fromStop: 'Berghausen Bf',
        fromTime: '11:05',
        toStop: 'Ka. Rheinbergstraße',
        toTime: '11:44',
      },
      {
        trainNumber: '84743',
        line: 'S5',
        fromStop: 'Ka. Rheinbergstraße',
        fromTime: '12:11',
        toStop: 'Ka Tullastrasse',
        toTime: '12:36',
      },
      {
        trainNumber: '84828',
        line: 'S5',
        fromStop: 'Karlsruhe Lameyplatz',
        fromTime: '12:28',
        toStop: 'Wörth (Rhein) Badepark',
        toTime: '12:53',
      },
    ]);
  });

  test('parses column-aligned time/stop rows alongside parenthesized-time rows', () => {
    // KVV started writing the trip list as whitespace-aligned columns with no "-" between the
    // departure and arrival halves, and mixes the layout with the parenthesized one in a single
    // article. Before the column-separated format existed, the first row here was dropped.
    const trips = parseArchivedArticle('Nettro_CMS_275403');

    assert.equal(trips.length, 5, 'the column-aligned row must not be dropped');
    assert.deepEqual(trips.slice(0, 2).map(routeOf), [
      {
        trainNumber: '85442',
        line: 'S4',
        fromStop: 'Eppingen',
        fromTime: '15:24',
        toStop: 'Karlsruhe Albtalbahnhof',
        toTime: '16:42',
      },
      {
        trainNumber: '85523',
        line: 'S4',
        fromStop: 'Albtalbahnhof',
        fromTime: '15:35',
        toStop: 'Flehingen',
        toTime: '15:37',
      },
    ]);
  });

  test('parses and dates trip rows carrying a trailing parenthesized date', () => {
    // The last three rows end in "(27.09.2026)". Their 01:12 departure follows a 19:05 one, which
    // is no late-evening → early-morning step, so the trailing date is the only thing placing
    // them after midnight — and before it was stripped, no trip format matched those rows.
    const trips = parseArchivedArticle('Nettro_CMS_277308');

    assert.deepEqual(
      trips.slice(-4).map(({ trainNumber, date, fromStop, fromTime, toStop, toTime }) => ({
        trainNumber,
        date,
        fromStop,
        fromTime,
        toStop,
        toTime,
      })),
      [
        {
          trainNumber: '84845',
          date: '2026-09-26',
          fromStop: 'Wörth Badepark',
          fromTime: '19:05',
          toStop: 'KA Tullastraße',
          toTime: '19:46',
        },
        {
          trainNumber: '84947',
          date: '2026-09-27',
          fromStop: 'KA Starckstraße',
          fromTime: '01:12',
          toStop: 'Söllingen Bahnhof',
          toTime: '01:55',
        },
        {
          trainNumber: '84870',
          date: '2026-09-27',
          fromStop: 'Söllingen Bahnhof',
          fromTime: '02:01',
          toStop: 'Wörth Badepark',
          toTime: '03:05',
        },
        {
          trainNumber: '84869',
          date: '2026-09-27',
          fromStop: 'Wörth Badepark',
          fromTime: '03:20',
          toStop: 'KA Rheinbergstraße',
          toTime: '03:35',
        },
      ],
    );
  });

  test('parses time/stop rows carrying a "(Fr, 16.10)" weekday-date marker before a time', () => {
    // "20074 22:42 Uhr Hochstetten - (Fr, 16.10) 00:15 Uhr Ittersbach Rathaus" marks only the
    // arrival, so the trip still departs on the list's day; "10086 (Fr, 16.10) 00:25 Uhr …" marks
    // the departure, which dates the row itself. Before the marker was stripped, neither matched.
    const trips = parseArchivedArticle('Nettro_CMS_278783');

    assert.deepEqual(
      trips.slice(-3).map(({ trainNumber, date, fromStop, fromTime, toStop, toTime }) => ({
        trainNumber,
        date,
        fromStop,
        fromTime,
        toStop,
        toTime,
      })),
      [
        {
          trainNumber: '20074',
          date: '2026-10-15',
          fromStop: 'Hochstetten',
          fromTime: '22:42',
          toStop: 'Ittersbach Rathaus',
          toTime: '00:15',
        },
        {
          trainNumber: '10085',
          date: '2026-10-15',
          fromStop: 'Ettlingen Albgaubad',
          fromTime: '23:04',
          toStop: 'Neureut Kirchfeld',
          toTime: '23:51',
        },
        {
          trainNumber: '10086',
          date: '2026-10-16',
          fromStop: 'Neureut Kirchfeld',
          fromTime: '00:25',
          toStop: 'Ettlingen Albgaubad',
          toTime: '01:12',
        },
      ],
    );
  });

  test('parses time/stop rows with parenthesized times and a "bis" separator', () => {
    // "85507 (08:21 Uhr) Bretten Bf. bis (08:37 Uhr) Flehingen Bf." puts each time before its
    // stop, in parentheses, joined by "bis" — a layout no earlier format accepted.
    const trips = parseArchivedArticle('Nettro_CMS_277611');

    assert.deepEqual(
      trips.map(({ line, trainNumber, date, fromStop, fromTime, toStop, toTime }) => ({
        line,
        trainNumber,
        date,
        fromStop,
        fromTime,
        toStop,
        toTime,
      })),
      [
        {
          line: 'S4',
          trainNumber: '85507',
          date: '2026-09-29',
          fromStop: 'Bretten Bf.',
          fromTime: '08:21',
          toStop: 'Flehingen Bf.',
          toTime: '08:37',
        },
        {
          line: 'S4',
          trainNumber: '85516',
          date: '2026-09-29',
          fromStop: 'Flehingen Bf.',
          fromTime: '09:20',
          toStop: 'Bretten Bf.',
          toTime: '09:39',
        },
      ],
    );
  });

  test('does not invent trips from an unnumbered multi-stop replacement-service notice', (t) => {
    t.mock.method(console, 'warn', () => undefined);
    assert.throws(() => parseArchivedArticle('100004264_KVV_ICSKVV'), ParseError);
  });
});
