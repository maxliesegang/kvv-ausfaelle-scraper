/**
 * Parser unit tests using Node's built-in test runner.
 * Tests the HTML parsing logic for KVV cancellation articles.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  findUnmappedTrainNumbersError,
  NoTripsFoundError,
  parseDetailPage,
} from '../../src/parser/index.js';
import {
  extractLine,
  extractStand,
  parseGermanDateTime,
  stripHtml,
} from '../../src/parser/text-extraction.js';
import { extractTripDateAnchor, parseTripRowDate } from '../../src/parser/trip-dates.js';
import {
  extractTripRows,
  extractTripSectionCandidateRows,
  extractMentionedLines,
  findUnparsedTripLikeRows,
  isDiversionRow,
  isValidTripRow,
  leadingTrainNumber,
  parseTripRow,
  toClockTime,
  toStopName,
} from '../../src/parser/trip-parsing.js';
import type { TripParsingMetadata } from '../../src/types.js';
import { findMissedKnownTripsError } from '../../src/workflow.js';
import { loadAllFixtures, loadFixture } from '../helpers/fixture-loader.js';
import { assertCancellationsEqual, assertThrows } from '../helpers/test-utils.js';

/**
 * Parses a single trip line and returns just the extracted trip fields (line resolution is
 * exercised elsewhere). Uses single-line-mention metadata so the article line is used
 * directly without consulting the train-number mapping.
 */
function parseTripRowFields(
  line: string,
): { trainNumber: string; fromStop: string; fromTime: string; toStop: string; toTime: string }[] {
  const metadata: TripParsingMetadata = {
    line: 'S42',
    mentionedLines: ['S42'],
    lineMentionCount: 1,
    lineExplicitlyProvided: false,
    date: '2026-07-04',
    stand: '2026-07-04T12:30:00.000Z',
    sourceUrl: 'test://trip-line',
    capturedAt: '2026-07-04T12:30:00.000Z',
    cause: 'operational',
    causeKeyword: null,
  };
  return parseTripRow(line, metadata).map((t) => ({
    trainNumber: t.trainNumber,
    fromStop: t.fromStop,
    fromTime: t.fromTime,
    toStop: t.toStop,
    toTime: t.toTime,
  }));
}

describe('Parser - Detail Page Parsing', () => {
  describe('Real-world articles', () => {
    const fixtures = loadAllFixtures();

    for (const fixture of fixtures) {
      it(`should parse ${fixture.name}`, () => {
        const actual = parseDetailPage(fixture.html, `test://${fixture.name}`);
        assertCancellationsEqual(actual, fixture.expected, fixture.name);
      });
    }
  });

  describe('Article region scoping', () => {
    it('classifies the cause from the notice, not from the surrounding site chrome', () => {
      const html = [
        '<html><body>',
        '<header><nav><a href="/bauarbeiten">Bauarbeiten und Sperrungen</a></nav></header>',
        '<main>',
        '<p>Linie S1</p>',
        '<p>Nach aktuellem Stand 15.05.2026 12:00:00</p>',
        '<p>Betriebsbedingt entfallen folgende Fahrten.</p>',
        '<p>Betroffene Fahrten:</p>',
        '<p>85879 Heilbronn Hbf 10:00 Uhr - Sinsheim Hbf 11:00 Uhr</p>',
        '</main>',
        '<footer>Weitere Informationen zu Baustellen und Sperrungen</footer>',
        '</body></html>',
      ].join('\n');

      const [trip] = parseDetailPage(html, 'test://chrome-scoping');

      // Without region scoping the nav's "Bauarbeiten" would outrank nothing — construction is
      // matched last — but the footer and menu would still feed every other keyword list.
      assert.strictEqual(trip?.cause, 'operational');
      assert.strictEqual(trip?.causeKeyword, 'betriebsbedingt');
    });
  });

  describe('Entity decoding', () => {
    it('decodes the entities KVV writes, leaving unlisted ones alone', () => {
      assert.strictEqual(stripHtml('Pf\u00fchlpark &lt;-&gt; Hbf'), 'Pf\u00fchlpark <-> Hbf');
      assert.strictEqual(stripHtml('Haltestelle &quot;Eisweiher&quot;'), 'Haltestelle "Eisweiher"');
      assert.strictEqual(stripHtml('A &amp; B'), 'A & B');
      assert.strictEqual(stripHtml('unknown &copy; entity'), 'unknown &copy; entity');
    });

    it('leaves a decoded "<->" intact when an archived body is stripped again', () => {
      // The archive stores already-stripped text and the parser strips it once more on
      // replay. A tag pattern that accepted "<->" would delete the arrow on that second
      // pass, so an archived article would parse differently from the live page.
      const once = stripHtml('Knielingen &lt;-&gt; W\u00f6rth Badepark');

      assert.strictEqual(once, 'Knielingen <-> W\u00f6rth Badepark');
      assert.strictEqual(stripHtml(once), once);
    });

    it('does not turn encoded markup in the visible text into real tags', () => {
      // Decoding before tag-stripping would make this vanish instead of reading as text.
      assert.strictEqual(stripHtml('<p>zeigt &lt;br&gt; an</p>'), 'zeigt <br> an');
    });
  });

  describe('Train numbers that map to no mentioned line', () => {
    // Nettro_CMS_276842 in the corpus: four night trips, one of which GTFS files under the
    // "E-Wagen" route rather than S1 or S11. Failing the article would discard the three
    // that did resolve.
    const html = [
      '<html><main>',
      '<p>Linien S1 und S11</p>',
      '<p>Betriebsbedingte Fahrtausf\u00e4lle.</p>',
      '<p>Nach aktuellem Stand 15.05.2026 12:00:00 sind folgende Fahrten betroffen:</p>',
      '<p>99998 Karlsruhe Rheinhafen (01:11 Uhr) - Neureut Kirchfeld (01:32 Uhr)</p>',
      '<p>56004 Neureut Kirchfeld (01:33 Uhr) - Ettlingen Albgaubad (02:25 Uhr)</p>',
      '</main></html>',
    ].join('\n');

    it('keeps the trips that did resolve', () => {
      const trips = parseDetailPage(html, 'test://unmapped-sibling');

      assert.deepStrictEqual(
        trips.map((trip) => trip.trainNumber),
        ['56004'],
      );
      assert.strictEqual(trips[0]?.line, 'S1');
    });

    it('reports the unmapped number instead of throwing it away', () => {
      const error = findUnmappedTrainNumbersError(html, 'test://unmapped-sibling');

      assert.ok(error, 'expected an unmapped train number to be reported');
      assert.match(error.message, /99998/);
    });

    it('reports nothing when every number resolves', () => {
      const mapped = html.replace(/<p>99998[^<]*<\/p>\n/, '');

      assert.strictEqual(findUnmappedTrainNumbersError(mapped, 'test://all-mapped'), undefined);
    });
  });

  describe('Articles that name no line', () => {
    // 10001 is an S1 number in the current Fahrplan year's definitions. A notice that never
    // writes "Linie …" used to file its trips under UNKNOWN, where nobody browsing by line
    // would find them; the train number identifies the line on its own.
    const buildHtml = (trainNumber: string) =>
      [
        '<html><main>',
        '<p>Nach aktuellem Stand 15.05.2026 12:00:00</p>',
        '<p>Betriebsbedingt entfallen folgende Fahrten.</p>',
        '<p>Betroffene Fahrten:</p>',
        `<p>${trainNumber} Hochstetten 10:00 Uhr - Karlsruhe Hbf 11:00 Uhr</p>`,
        '</main></html>',
      ].join('\n');

    it('resolves the line from the train number', () => {
      const [trip] = parseDetailPage(buildHtml('10001'), 'test://no-line-mention');

      assert.strictEqual(trip?.line, 'S1');
    });

    it('keeps UNKNOWN when GTFS does not know the number either', () => {
      const [trip] = parseDetailPage(buildHtml('99999'), 'test://no-line-mention-unknown');

      // Still published — the cancellation is real — and reported by index.ts so CI flags it.
      assert.strictEqual(trip?.line, 'UNKNOWN');
    });
  });

  describe('Error handling', () => {
    it('should throw when no trips can be extracted', () => {
      const html = `
        <html>
          <body>
            <p>Linie S1</p>
            <p>Nach aktuellem Stand 15.05.2024 12:00:00</p>
            <p>Betroffene Fahrten:</p>
            <p>keine konkreten Angaben</p>
          </body>
        </html>
      `;

      assertThrows(
        () => parseDetailPage(html, 'test://no-trips'),
        'Incorrect parse',
        'Should throw when no trips found',
      );
      // Callers branch on the type, not the message (`processRssItem`, `reparse-archives`).
      assert.throws(() => parseDetailPage(html, 'test://no-trips'), NoTripsFoundError);
    });

    it('should throw on empty HTML', () => {
      assertThrows(
        () => parseDetailPage('', 'test://empty'),
        /Incorrect parse|No trips/i,
        'Should throw on empty HTML',
      );
    });

    it('should throw on malformed HTML', () => {
      const html = '<html><body><p>Invalid content</p></body></html>';

      assertThrows(
        () => parseDetailPage(html, 'test://malformed'),
        /Incorrect parse/i,
        'Should throw on malformed HTML',
      );
    });
  });

  describe('Format variations', () => {
    it('should handle old format articles', () => {
      const oldFormatFixtures = loadAllFixtures().filter((f) => f.name.includes('old-format'));

      for (const fixture of oldFormatFixtures) {
        const actual = parseDetailPage(fixture.html, `test://${fixture.name}`);
        assertCancellationsEqual(actual, fixture.expected, `Old format: ${fixture.name}`);
      }
    });

    it('should handle new format articles', () => {
      const newFormatFixtures = loadAllFixtures().filter((f) => f.name.includes('new-format'));

      for (const fixture of newFormatFixtures) {
        const actual = parseDetailPage(fixture.html, `test://${fixture.name}`);
        assertCancellationsEqual(actual, fixture.expected, `New format: ${fixture.name}`);
      }
    });

    it('should handle mixed format articles', () => {
      const mixedFormatFixtures = loadAllFixtures().filter((f) => f.name.includes('mixed-format'));

      for (const fixture of mixedFormatFixtures) {
        const actual = parseDetailPage(fixture.html, `test://${fixture.name}`);
        assertCancellationsEqual(actual, fixture.expected, `Mixed format: ${fixture.name}`);
      }
    });
  });

  describe('Special cases', () => {
    it('should handle articles with line prefix', () => {
      const linePrefixFixtures = loadAllFixtures().filter((f) => f.name.includes('line-prefix'));

      for (const fixture of linePrefixFixtures) {
        const actual = parseDetailPage(fixture.html, `test://${fixture.name}`);
        assertCancellationsEqual(actual, fixture.expected, `Line prefix: ${fixture.name}`);
      }
    });

    it('should handle articles with multiple lines', () => {
      const multiLineFixtures = loadAllFixtures().filter((f) => /s\d+-s\d+/.test(f.name));

      for (const fixture of multiLineFixtures) {
        const actual = parseDetailPage(fixture.html, `test://${fixture.name}`);
        assertCancellationsEqual(actual, fixture.expected, `Multi-line: ${fixture.name}`);
      }
    });
  });

  describe('Line metadata variants', () => {
    it('extracts colon-labelled and Linie(n) line declarations', () => {
      assert.equal(extractLine('Linie: S5, SEV'), 'S5');
      assert.equal(extractLine('Linie(n): S51'), 'S51');
      assert.deepStrictEqual(extractMentionedLines('Linien: S5, S51, SEV'), ['S5', 'S51']);
      assert.deepStrictEqual(extractMentionedLines('Linie(n): S31/S32'), ['S31', 'S32']);
    });

    it('uses a Linie(n) declaration to assign an unprefixed trip row', () => {
      const html = [
        '<html><body>',
        '<p>Linie(n): S5</p>',
        '<p>Nach aktuellem Stand 04.07.2026 12:30:00</p>',
        '<p>Betroffene Fahrten:</p>',
        '<p>84957 Rheinbergstraße 05:02 Uhr - Pforzheim 06:11 Uhr</p>',
        '</body></html>',
      ].join('\n');

      const [trip] = parseDetailPage(html, 'test://labelled-line');
      assert.equal(trip?.line, 'S5');
    });
  });

  describe('Field normalization', () => {
    it('normalizes clock times to the published HH:MM form', () => {
      assert.strictEqual(toClockTime('0:05'), '00:05');
      assert.strictEqual(toClockTime('17.52'), '17:52');
      assert.strictEqual(toClockTime('9.44'), '09:44');
      assert.strictEqual(toClockTime('23:59'), '23:59');
    });

    it('pads an unpadded hour so the trip keeps one identity', () => {
      const [trip] = parseTripRowFields(
        '84863 Wörth Badepark (0:05 Uhr) - Karlsruhe Tullatr. (0:51 Uhr)',
      );
      assert.strictEqual(trip?.fromTime, '00:05');
      assert.strictEqual(trip?.toTime, '00:51');
    });

    it('strips typo punctuation from stop names but keeps real parentheses', () => {
      // Each input is a stop name the parser captured from a real archived article.
      const cases: [string, string][] = [
        ['Söllingen(', 'Söllingen'],
        ['(Söllingen Bf.', 'Söllingen Bf.'],
        ['KA Albtalbahnhof (26.07,', 'KA Albtalbahnhof'],
        ['Bretten (Baden) (26.07,', 'Bretten (Baden)'],
        ['Karlsruhe Tullastraße  (28.09.26)', 'Karlsruhe Tullastraße'],
        ['Söllingen Bahnhof -', 'Söllingen Bahnhof'],
        ['Pforzheim Hbf:', 'Pforzheim Hbf'],
        ['Germersheim Bf,', 'Germersheim Bf'],
        ['Knielingen  Rheinbergstraße', 'Knielingen Rheinbergstraße'],
        ['Karlsruhe Rheinbergstrasse ab', 'Karlsruhe Rheinbergstrasse'],
        ['Söllingen (b KA)', 'Söllingen (b KA)'],
        ['Wörth (Rhein) Badepark', 'Wörth (Rhein) Badepark'],
      ];
      for (const [raw, expected] of cases) {
        assert.strictEqual(toStopName(raw), expected, raw);
      }
    });

    it('reads an unshifted "8" before a closed time as the opening parenthesis', () => {
      // Nettro_CMS_277980: "(" is Shift+8 on a German keyboard.
      const [trip] = parseTripRowFields(
        '85188 Bruchsal Bf. 8 14:32 Uhr) - Odenheim Bf. (14:55 Uhr)',
      );
      assert.deepStrictEqual(trip, {
        trainNumber: '85188',
        fromStop: 'Bruchsal Bf.',
        fromTime: '14:32',
        toStop: 'Odenheim Bf.',
        toTime: '14:55',
      });
    });

    it('dates a row by a trailing date with a two-digit year and strips it', () => {
      const row = '84863 00:05 Uhr Wörth Badepark - 00:49 Uhr Karlsruhe Tullastraße  (28.09.26)';
      assert.strictEqual(parseTripRowDate(row, '2026-09-27'), '2026-09-28');
      assert.strictEqual(parseTripRowFields(row)[0]?.toStop, 'Karlsruhe Tullastraße');
    });
  });

  describe('Hardened format variants', () => {
    // Each of these appeared in a live article and previously matched no parser format.
    it('parses "ab/bis/an" rows with a trailing (LT) annotation', () => {
      const line = '85096 Söllingen Bf. ab 23:19 Uhr bis Tullastraße an 23:36 Uhr (LT)';
      assert.ok(isValidTripRow(line));
      const [trip] = parseTripRowFields(line);
      assert.deepStrictEqual(trip, {
        trainNumber: '85096',
        fromStop: 'Söllingen Bf.',
        fromTime: '23:19',
        toStop: 'Tullastraße',
        toTime: '23:36',
      });
    });

    it('parses stop/time rows with parentheses on only one side', () => {
      const line = '85879 Heilbronn Hbf/Willy-Brandt-Platz (23:50 Uhr) - Sinsheim Hbf  00:48 Uhr';
      assert.ok(isValidTripRow(line));
      const [trip] = parseTripRowFields(line);
      assert.deepStrictEqual(trip, {
        trainNumber: '85879',
        fromStop: 'Heilbronn Hbf/Willy-Brandt-Platz',
        fromTime: '23:50',
        toStop: 'Sinsheim Hbf',
        toTime: '00:48',
      });
    });

    it('parses the prose "entfällt zwischen X (t) und Y (t)" form with trailing prose', () => {
      const line =
        '84892 entfällt zwischen Karlsruhe Tullastraße (10:01 Uhr) und Karlsruhe ' +
        'Rheinbergstraße (10:26 Uhr). Dieser Zug wird verspätet ab Karlsruhe Albtalbahnhof ' +
        '(10:34 Uhr) über Karlsruhe West eingesetzt.';
      assert.ok(isValidTripRow(line));
      const [trip] = parseTripRowFields(line);
      assert.deepStrictEqual(trip, {
        trainNumber: '84892',
        fromStop: 'Karlsruhe Tullastraße',
        fromTime: '10:01',
        toStop: 'Karlsruhe Rheinbergstraße',
        toTime: '10:26',
      });
    });

    it('does not treat parenthesized date-ranges as trips (no leading train number)', () => {
      assert.equal(
        isValidTripRow('Donnerstag 30.07. (04:30 Uhr) bis Donnerstag 06.08.2026 (04:10 Uhr)'),
        false,
      );
      assert.equal(
        isValidTripRow('ab Donnerstag 06.08. (04:10 Uhr) bis Montag 17.08.2026 (04:30 Uhr)'),
        false,
      );
    });

    it('parses ab/bis rows when KVV omits the "ab" token', () => {
      assert.deepStrictEqual(
        parseTripRowFields('10075 Ettlingen Albgaubad 19:34 Uhr bis Hochstetten an 20:46 Uhr'),
        [
          {
            trainNumber: '10075',
            fromStop: 'Ettlingen Albgaubad',
            fromTime: '19:34',
            toStop: 'Hochstetten',
            toTime: '20:46',
          },
        ],
      );
    });

    it('parses lowercase Uhr and parentheses inside stop names', () => {
      assert.deepStrictEqual(
        parseTripRowFields(
          '85630 Bondorf (b. Herrenberg) (08:02 uhr) - Ka. Tullastrasse (11:00 Uhr)',
        ),
        [
          {
            trainNumber: '85630',
            fromStop: 'Bondorf (b. Herrenberg)',
            fromTime: '08:02',
            toStop: 'Ka. Tullastrasse',
            toTime: '11:00',
          },
        ],
      );
    });

    it('normalizes dot-separated clock times', () => {
      assert.deepStrictEqual(
        parseTripRowFields('16058 Hochstetten (17.52 Uhr) - Ettlingen Albgaubad (19:02 Uhr)'),
        [
          {
            trainNumber: '16058',
            fromStop: 'Hochstetten',
            fromTime: '17:52',
            toStop: 'Ettlingen Albgaubad',
            toTime: '19:02',
          },
        ],
      );
    });

    it('parses a parenthesized row whose separator is missing', () => {
      assert.deepStrictEqual(
        parseTripRowFields('85029 Knielingen Rheinbergstr. (21:41 Uhr) Pforzheim Hbf. (22:50 Uhr)'),
        [
          {
            trainNumber: '85029',
            fromStop: 'Knielingen Rheinbergstr.',
            fromTime: '21:41',
            toStop: 'Pforzheim Hbf.',
            toTime: '22:50',
          },
        ],
      );
    });

    it('parses a row missing both the separator and the arrival time\u2019s opening paren', () => {
      assert.deepStrictEqual(
        parseTripRowFields('85617 Freudenstadt Stadt (08:32 Uhr) Freudenstadt Hbf. 08:37 Uhr)'),
        [
          {
            trainNumber: '85617',
            fromStop: 'Freudenstadt Stadt',
            fromTime: '08:32',
            toStop: 'Freudenstadt Hbf.',
            toTime: '08:37',
          },
        ],
      );
    });

    it('keeps the separator out of the arrival stop when only the opening paren is missing', () => {
      // KVV drops the arrival time's "(" but keeps the "-", so this is the optional-parentheses
      // fallback's row, not the missing-separator format's — which would read "- Neureut
      // Kirchfeld" as the stop name.
      assert.deepStrictEqual(
        parseTripRowFields('56003 Ettlingen Albgaubad (01:28 Uhr) - Neureut Kirchfeld 02:19 Uhr)'),
        [
          {
            trainNumber: '56003',
            fromStop: 'Ettlingen Albgaubad',
            fromTime: '01:28',
            toStop: 'Neureut Kirchfeld',
            toTime: '02:19',
          },
        ],
      );
    });

    it('drops a colon or comma after the leading train number', () => {
      // "10013:" and Nettro_CMS_280771's "85541," — punctuation, not part of any field layout.
      const text = [
        'Betroffene Fahrten:',
        '10013: Ettlingen Stadt (06:04 Uhr) - Neureut Kirchfeld (06:51 Uhr)',
        '85541, KA-Albtalbahnhof (01:15 Uhr) - Bretten Gölshausen (02:07 Uhr)',
      ].join('\n');
      const rows = extractTripRows(text);
      assert.deepStrictEqual(rows, [
        '10013 Ettlingen Stadt (06:04 Uhr) - Neureut Kirchfeld (06:51 Uhr)',
        '85541 KA-Albtalbahnhof (01:15 Uhr) - Bretten Gölshausen (02:07 Uhr)',
      ]);
      assert.deepStrictEqual(parseTripRowFields(rows[1]!), [
        {
          trainNumber: '85541',
          fromStop: 'KA-Albtalbahnhof',
          fromTime: '01:15',
          toStop: 'Bretten Gölshausen',
          toTime: '02:07',
        },
      ]);
    });

    it('never merges adjacent rows that each start with a train number', () => {
      const text = [
        'Betroffene Fahrten:',
        '99991 malformed row',
        '99992 Start (10:00 Uhr) - Ziel (11:00 Uhr)',
      ].join('\n');
      assert.deepStrictEqual(extractTripRows(text), ['99992 Start (10:00 Uhr) - Ziel (11:00 Uhr)']);
    });

    it('recognizes only plausible leading train numbers', () => {
      assert.equal(leadingTrainNumber('85879 Start 10:00 Uhr nach Ziel 11:00 Uhr'), '85879');
      assert.equal(leadingTrainNumber('S5 85879: Start 10:00 Uhr nach Ziel 11:00 Uhr'), '85879');
      assert.equal(leadingTrainNumber('09:30 Uhr bis 11:00 Uhr alle 15 Minuten'), undefined);
      assert.equal(
        leadingTrainNumber('28.+29.08.2026 Wörth Badepark 23:58 00:05 Wörth (Rhein)'),
        undefined,
      );
    });

    it('reports route-shaped unnumbered rows but ignores operating periods and frequencies', () => {
      const text = [
        'Zeitraum: 28.08.2026 (22:00 Uhr bis 05:00 Uhr)',
        '09:30 Uhr bis 11:00 Uhr alle 15 Minuten',
        'Entfall Stadtbahn: S51 Germersheim (23:30) - Wörth (00:03) - Söllingen (00:56)',
      ].join('\n');

      assert.deepStrictEqual(findUnparsedTripLikeRows(text, new Set()), [
        'Entfall Stadtbahn: S51 Germersheim (23:30) - Wörth (00:03) - Söllingen (00:56)',
      ]);
    });

    it('ignores a diverted train, whose description sits on the following row', () => {
      const text = [
        'Zug 84784 Söllingen Reetzstraße 01:02 Uhr - Durlacher Tor 01:31 Uhr:',
        'Wird ab "Durlacher Tor" über die Kapellenstraße zum "Rüppurrer Tor" umgeleitet.',
      ].join('\n');

      assert.deepStrictEqual(findUnparsedTripLikeRows(text, new Set()), []);
    });

    it('keeps a cancellation that also mentions a diversion', () => {
      const row = 'S71 Karlsruhe Hbf (22:47) - Baden-Baden (23:17) entfällt, SEV wird umgeleitet';

      assert.strictEqual(isDiversionRow(row), false);
      assert.deepStrictEqual(findUnparsedTripLikeRows(row, new Set()), [row]);
    });
  });

  describe('Stand date extraction', () => {
    it('keeps a midnight German article date independent of the process timezone', () => {
      assert.deepStrictEqual(extractStand('Nach aktuellem Stand 06.07.2026 00:17:00'), {
        standIso: '2026-07-05T22:17:00.000Z',
        dateForTrips: '2026-07-06',
        hasStand: true,
      });
    });

    it('applies the Europe/Berlin winter offset', () => {
      assert.strictEqual(parseGermanDateTime('06.01.2026', '12:17:00'), '2026-01-06T11:17:00.000Z');
    });
  });

  describe('Trip date anchor', () => {
    it('anchors on publication, not on a later Stand that still lists departed trips', () => {
      // Nettro_CMS_273506: published 00:19, still listing that morning's trips at Stand 13:50.
      assert.deepStrictEqual(
        extractTripDateAnchor(
          ['29.07.2026, 00:19 Uhr', 'Nach aktuellem Stand 29.07.2026 13:50:00'].join('\n'),
        ),
        { date: '2026-07-29', clockTime: '00:19' },
      );
    });

    it('falls back to the Stand when the page carries no publication line', () => {
      assert.deepStrictEqual(extractTripDateAnchor('Nach aktuellem Stand 01.08.2026 23:30:00'), {
        date: '2026-08-01',
        clockTime: '23:30',
      });
    });
  });

  describe('Trip list dating', () => {
    /** Builds a detail page listing `rows`, published at `publishedAt` (`DD.MM.YYYY, HH:MM`). */
    function buildArticle(publishedAt: string, rows: string[]): string {
      return [
        '<html><body>',
        '<p>Betriebsbedingte Fahrtausfälle auf der Linie S5</p>',
        `<p>${publishedAt} Uhr</p>`,
        '<p>Auf der Linie S5 kommt es wegen Engpässen beim Fahrpersonal zu Fahrtausfällen.</p>',
        '<p>Betroffene Fahrten:</p>',
        ...rows.map((row) => `<p>${row}</p>`),
        '</body></html>',
      ].join('\n');
    }

    function parseDates(html: string): [string, string][] {
      return parseDetailPage(html, 'test://trip-list-dating').map((trip) => [
        trip.trainNumber,
        trip.date,
      ]);
    }

    it('dates a late-evening notice for the coming morning on the next day', () => {
      // Nettro_CMS_273833: published 22:50, every listed trip is the following morning's.
      const dates = parseDates(
        buildArticle('01.08.2026, 22:50', [
          '84949 Rheinbergstrasse ab 03:37 Uhr bis Pforzheim Hbf. an 04:48 Uhr',
          '84942 Pforzheim Hbf. ab 05:09 Uhr bis Wörth Badepark an 06:35 Uhr',
        ]),
      );
      assert.deepStrictEqual(dates, [
        ['84949', '2026-08-02'],
        ['84942', '2026-08-02'],
      ]);
    });

    it('keeps already-departed trips on the day the notice was published', () => {
      // Nettro_CMS_271645: published 11:07, still listing that morning's 04:45 alongside the
      // rest of the day. A per-row "it is in the past" rule would move these to the next day.
      const dates = parseDates(
        buildArticle('05.07.2026, 11:07', [
          '84800 KA Tullastraße 04:45 Uhr - Wörth Badepark 05:35 Uhr',
          '84894 Karlsruhe Tullastr. (11:01 Uhr) - Germersheim Bahnhof (12:07 Uhr)',
          '84932 Karlsruhe Tullatr. (21:56 Uhr) - Germersheim Bf (23:07 Uhr)',
        ]),
      );
      assert.deepStrictEqual(dates, [
        ['84800', '2026-07-05'],
        ['84894', '2026-07-05'],
        ['84932', '2026-07-05'],
      ]);
    });

    it('advances the day at an explicit date row', () => {
      const dates = parseDates(
        buildArticle('05.07.2026, 11:07', [
          '84864 Söllingen Bf (22:50 Uhr) - Wörth Badepark (23:53 Uhr)',
          '06.07.2026',
          '84863 Wörth Badepark (0:05 Uhr) - Karlsruhe Tullatr. (0:51 Uhr)',
          '84784 Söllingen Bf (01:01 Uhr) - Karlsruhe Albtalbahnhof (1:34 Uhr)',
        ]),
      );
      assert.deepStrictEqual(dates, [
        ['84864', '2026-07-05'],
        ['84863', '2026-07-06'],
        ['84784', '2026-07-06'],
      ]);
    });

    it('advances the day where an undated list steps past midnight', () => {
      const dates = parseDates(
        buildArticle('13.07.2026, 20:25', [
          '10085 Ettlingen Albgaubad (23:04 Uhr) - Hochstetten (23:51 Uhr)',
          '10086 Hochstetten (00:25 Uhr) - Ettlingen Albgaubad (01:12 Uhr)',
        ]),
      );
      assert.deepStrictEqual(dates, [
        ['10085', '2026-07-13'],
        ['10086', '2026-07-14'],
      ]);
    });

    it('advances across a month boundary', () => {
      const dates = parseDates(
        buildArticle('31.08.2026, 20:25', [
          '10085 Ettlingen Albgaubad (23:04 Uhr) - Hochstetten (23:51 Uhr)',
          '10086 Hochstetten (00:25 Uhr) - Ettlingen Albgaubad (01:12 Uhr)',
        ]),
      );
      assert.deepStrictEqual(dates, [
        ['10085', '2026-08-31'],
        ['10086', '2026-09-01'],
      ]);
    });
  });

  describe('Known-train-number tripwire', () => {
    // 85879 is a known 2026 S-line number; the second row is trip-like (two times) but
    // matches no format. It must be surfaced as an error WITHOUT discarding the good trip.
    const html = `
      <html><body>
        <p>Betriebsbedingte Fahrtausfälle auf der Linie S42</p>
        <p>Nach aktuellem Stand 04.07.2026 12:30:00</p>
        <p>Betroffene Fahrten:</p>
        <p>84957 Rheinbergstraße 05:02 Uhr - Pforzheim 06:11 Uhr</p>
        <p>85879 Heilbronn Hbf 10:00 Uhr nach Sinsheim Hbf 11:00 Uhr</p>
        <p>Ob deine Verbindung aktuell fährt</p>
      </body></html>
    `;

    it('keeps the good trip and still reports the dropped known-number row', () => {
      const trips = parseDetailPage(html, 'test://known-number-miss');
      // The parseable row is retained rather than thrown away.
      assert.equal(trips.length, 1);
      assert.equal(trips[0]?.trainNumber, '84957');

      // The dropped known-number row is surfaced so CI fails as a notification.
      const error = findMissedKnownTripsError(html, trips, 'test://known-number-miss');
      assert.ok(error, 'expected a ParseError for the dropped known-number row');
      assert.match(error.message, /known train number/i);
      assert.match(error.message, /85879/);
    });

    it('does not report a dropped row whose number is not in the official data', () => {
      // 99999 is not a known Zugnummer — absence is not proof it is not a trip, so it must
      // not fail CI (it only warns in parseDetailPage).
      const unknownHtml = html.replace('85879', '99999');
      const trips = parseDetailPage(unknownHtml, 'test://unknown-number-miss');
      assert.equal(
        findMissedKnownTripsError(unknownHtml, trips, 'test://unknown-number-miss'),
        undefined,
      );
    });

    it('reports a dropped known-number row in a construction notice', () => {
      const constructionHtml = [
        '<html><body>',
        '<p>Linie: S42</p>',
        '<p>Wegen Bauarbeiten entfällt eine Fahrt.</p>',
        '<p>Betroffene Fahrten:</p>',
        '<p>85879 Heilbronn Hbf 10:00 Uhr nach Sinsheim Hbf 11:00 Uhr</p>',
        '<p>23.07.2026, 09:00 Uhr</p>',
        '</body></html>',
      ].join('\n');

      const error = findMissedKnownTripsError(
        constructionHtml,
        [],
        'test://construction-known-number-miss',
      );
      assert.ok(error, 'construction must not exempt a known train number');
      assert.match(error.message, /85879/);
    });
  });

  describe('Trip section extraction', () => {
    it('should detect trip section markers with flexible whitespace', () => {
      const text = `
        Linie S5
        Betroffene   Fahrten:
        84957 Rheinbergstraße 05:02 Uhr - Pforzheim 06:11 Uhr
        Ob deine Verbindung aktuell fährt
      `;

      const candidates = extractTripSectionCandidateRows(text);
      assert.deepStrictEqual(candidates, ['84957 Rheinbergstraße 05:02 Uhr - Pforzheim 06:11 Uhr']);
    });

    it('should fall back to scanning the full text when the trip marker section is empty', () => {
      const text = `
        Linie S5
        Betroffene Fahrten:

        Zusatzhinweis ohne konkrete Fahrten

        84957 Rheinbergstraße 05:02 Uhr - Pforzheim 06:11 Uhr
      `;

      const tripLines = extractTripRows(text);
      assert.deepStrictEqual(tripLines, ['84957 Rheinbergstraße 05:02 Uhr - Pforzheim 06:11 Uhr']);
    });
  });
});
