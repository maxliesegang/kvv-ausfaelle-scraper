import assert from 'node:assert';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Item } from '../../src/types.js';
import { processRssItem } from '../../src/workflow.js';

const NOW_MS = Date.parse('2026-07-23T12:00:00Z');
const DETAIL_URL =
  'https://www.kvv.de/fahrplan/verkehrsmeldungen.html?' +
  'tx_ixkvvticker_list%5BdetailID%5D=Nettro_CMS_archive_test';
const ARCHIVE_PATH = ['2026', 'articles', 'Nettro_CMS_archive_test.txt'] as const;

describe('Workflow article archive eligibility', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'kvv-workflow-archive-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('archives an old-enough article even when RSS relevance rejects it', async () => {
    const html =
      '<html><main><p>Allgemeine Fahrgastinformation.</p>' +
      '<p>Stand 23.07.2026 10:00:00</p></main></html>';
    const item: Item = {
      link: DETAIL_URL,
      pubDate: 'Thu, 23 Jul 2026 10:00:00 GMT',
    };

    const outcome = await processRssItem(item, {
      dataDir: tempDir,
      fetchDetail: async () => html,
      nowMs: NOW_MS,
    });

    assert.deepStrictEqual(outcome, { status: 'skipped', reason: 'low-rss-relevance' });
    const archived = await readFile(join(tempDir, ...ARCHIVE_PATH), 'utf-8');
    assert.match(archived, /Allgemeine Fahrgastinformation\./);
  });

  it('archives an old-enough article even when detail relevance rejects it', async () => {
    const html =
      '<html><main><p>Allgemeine Fahrgastinformation.</p>' +
      '<p>Stand 23.07.2026 10:00:00</p></main></html>';
    const item: Item = {
      title: 'Betriebsbedingte Fahrtausfälle',
      link: DETAIL_URL,
      pubDate: 'Thu, 23 Jul 2026 10:00:00 GMT',
    };

    const outcome = await processRssItem(item, {
      dataDir: tempDir,
      fetchDetail: async () => html,
      nowMs: NOW_MS,
    });

    assert.deepStrictEqual(outcome, { status: 'skipped', reason: 'low-detail-relevance' });
    const archived = await readFile(join(tempDir, ...ARCHIVE_PATH), 'utf-8');
    assert.match(archived, /Allgemeine Fahrgastinformation\./);
    // The gates' own inputs are archived with the article, so a rejection stays auditable.
    assert.match(archived, /^Titel: {2}Betriebsbedingte Fahrtausfälle$/m);
    assert.match(archived, /^Datum: {2}2026-07-23T10:00:00\.000Z$/m);
  });

  it('does not archive an article younger than one hour', async () => {
    const html =
      '<html><main><p>Linie S1: Folgende Fahrten fallen aus.</p>' +
      '<p>Stand 23.07.2026 11:30:00</p></main></html>';
    const item: Item = {
      link: DETAIL_URL,
      pubDate: 'Thu, 23 Jul 2026 11:30:00 GMT',
    };

    let detailFetched = false;
    const outcome = await processRssItem(item, {
      dataDir: tempDir,
      fetchDetail: async () => {
        detailFetched = true;
        return html;
      },
      nowMs: NOW_MS,
    });

    assert.deepStrictEqual(outcome, { status: 'skipped', reason: 'too-young' });
    assert.strictEqual(detailFetched, false, 'young articles should not be fetched');
    await assert.rejects(access(join(tempDir, ...ARCHIVE_PATH)));
  });

  it('flags an unknown cause as unstated when the article gives no reason', async () => {
    const html = [
      '<html><main>',
      '<p>Linie S8:</p>',
      '<p>. Auf der Linie S8 kommt es zu einzelnen Fahrtausfällen.</p>',
      '<p>85653 KA Tullastraße (14:53 Uhr) - Gaggenau Bf (15:52 Uhr)</p>',
      '<p>Stand 23.07.2026 10:00:00</p>',
      '</main></html>',
    ].join('\n');
    const item: Item = {
      title: 'Linie S8: Auf der Linie S8 kommt es zu einzelnen Fahrtausfällen.',
      link: DETAIL_URL,
      pubDate: 'Thu, 23 Jul 2026 10:00:00 GMT',
    };

    const outcome = await processRssItem(item, {
      dataDir: tempDir,
      fetchDetail: async () => html,
      nowMs: NOW_MS,
    });

    assert.strictEqual(outcome.status, 'parsed');
    assert.ok(outcome.status === 'parsed' && outcome.trips.length > 0);
    assert.ok(outcome.status === 'parsed' && outcome.trips.every((t) => t.cause === 'unknown'));
    assert.strictEqual(outcome.status === 'parsed' && outcome.causeUnstated, true);
  });

  it('fails on an unparsed known train number even when construction caused the cancellation', async () => {
    const html = [
      '<html><main>',
      '<p>Linie: S42</p>',
      '<p>Wegen Bauarbeiten entfällt eine Fahrt.</p>',
      '<p>Betroffene Fahrten:</p>',
      '<p>85879 Heilbronn Hbf 10:00 Uhr nach Sinsheim Hbf 11:00 Uhr</p>',
      '<p>23.07.2026, 09:00 Uhr</p>',
      '</main></html>',
    ].join('\n');
    const item: Item = {
      title: 'Linie S42: Fahrt entfällt wegen Bauarbeiten',
      link: DETAIL_URL,
      pubDate: 'Thu, 23 Jul 2026 10:00:00 GMT',
    };

    await assert.rejects(
      processRssItem(item, {
        dataDir: tempDir,
        fetchDetail: async () => html,
        nowMs: NOW_MS,
      }),
      /known train number.*85879/i,
    );
  });

  it('does not fail on a known train number that is only diverted', async () => {
    // A construction notice reroutes a GTFS-known train instead of cancelling it (the shape of
    // docs/2026/articles/100004321_KVV_ICSKVV.txt). The train runs, so there is no trip to parse
    // and nothing to escalate — treating it as a missed cancellation would fail every run for as
    // long as KVV keeps the notice in the feed.
    const html = [
      '<html><main>',
      '<p>Linie: S42</p>',
      '<p>Wegen Bauarbeiten kommt es zu Fahrtausfällen und Umleitungen.</p>',
      '<p>Betroffene Fahrten:</p>',
      '<p>85879 Heilbronn Hbf 10:00 Uhr - Sinsheim Hbf 11:00 Uhr:</p>',
      '<p>Wird ab Heilbronn Hbf über Neckarsulm umgeleitet.</p>',
      '</main></html>',
    ].join('\n');
    const item: Item = {
      title: 'Linie S42: Bauarbeiten - Fahrtausfälle und Umleitungen',
      link: DETAIL_URL,
      pubDate: 'Thu, 23 Jul 2026 10:00:00 GMT',
    };

    const outcome = await processRssItem(item, {
      dataDir: tempDir,
      fetchDetail: async () => html,
      nowMs: NOW_MS,
    });

    assert.deepStrictEqual(outcome, { status: 'skipped', reason: 'no-trip-details' });
  });
});
