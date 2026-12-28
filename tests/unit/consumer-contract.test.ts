import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { findContractViolations } from '../../scripts/validate-published-data.js';
import { publishDataDirectory } from '../../src/publication.js';
import { SCHEMA_PATHS } from '../../src/site-index.js';
import { loadExistingCancellations } from '../../src/storage.js';
import type { Cancellation, PublishedCancellation } from '../../src/types.js';
import { withTempDataDir } from '../helpers/test-utils.js';

const DOCS_DIR = join(process.cwd(), 'docs');
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

interface ObjectSchema {
  readonly required: string[];
  readonly properties: Record<string, unknown>;
}
const { $defs } = readJson<{
  $defs: Record<'cancellation' | 'evidence' | 'verification', ObjectSchema>;
}>(join(DOCS_DIR, SCHEMA_PATHS.cancellations));

const trip: Cancellation = {
  line: 'S7',
  date: '2026-12-14',
  stand: '2026-12-12T12:00:00.000Z',
  trainNumber: '85411',
  fromStop: 'Baden-Baden',
  fromTime: '08:05',
  toStop: 'Heilbronn',
  toTime: '10:00',
  sourceUrl: 'https://www.kvv.de/x.html?tx_ixkvvticker_list%5BdetailID%5D=Nettro_CMS_1',
  capturedAt: '2026-12-12T12:05:00.000Z',
  cause: 'personnel',
  causeKeyword: 'personalmangel',
};

/** A notice of 12 December (Fahrplan 2026) for a trip of 14 December (2027), on two lines. */
async function seedDataDir(dir: string): Promise<void> {
  await mkdir(join(dir, '2026', 'articles'), { recursive: true });
  await mkdir(join(dir, '2027'), { recursive: true });
  await writeFile(join(dir, '2026', 'articles', 'Nettro_CMS_1.txt'), 'text');
  for (const line of ['S4', 'S7']) {
    await writeFile(join(dir, '2027', `${line}.json`), JSON.stringify([{ ...trip, line }]));
  }
}

describe('consumer contract', () => {
  it('never drops a field v1 promised', () => {
    // Add to this list, never remove from it: consumers rely on these fields being present.
    const promised = [
      ...['line', 'date', 'stand', 'trainNumber', 'fromStop', 'fromTime', 'toStop', 'toTime'],
      ...['sourceUrl', 'capturedAt', 'cause', 'causeKeyword', 'tripId'],
    ];
    assert.deepEqual(
      promised.filter((field) => !$defs.cancellation.required.includes(field)),
      [],
    );
  });

  it('documents every published field', () => {
    const undocumented = new Set<string>();
    const evidenceFields = { ...$defs.evidence.properties, ...$defs.verification.properties };
    for (const year of readdirSync(DOCS_DIR).filter((name) => /^\d{4}$/.test(name))) {
      for (const filename of readdirSync(join(DOCS_DIR, year))) {
        if (!filename.endsWith('.json') || filename === 'index.json') continue;
        for (const record of readJson<PublishedCancellation[]>(join(DOCS_DIR, year, filename))) {
          for (const field of Object.keys(record)) {
            if (!(field in $defs.cancellation.properties)) undocumented.add(field);
          }
          for (const field of Object.keys(record.verification ?? {})) {
            if (!(field in evidenceFields)) undocumented.add(`verification.${field}`);
          }
        }
      }
    }
    assert.deepEqual([...undocumented], []);
  });

  it('publishes one trip id across lines and finds a notice archived in another year', async () => {
    await withTempDataDir(async ({ dir }) => {
      await seedDataDir(dir);
      await publishDataDirectory(dir);

      const records = ['S4', 'S7'].flatMap((line) =>
        readJson<PublishedCancellation[]>(join(dir, '2027', `${line}.json`)),
      );
      assert.deepEqual(
        records.map(({ tripId, articlePath }) => ({ tripId, articlePath })),
        Array(2).fill({
          tripId: '2026-12-14_85411_0805',
          articlePath: '2026/articles/Nettro_CMS_1.txt',
        }),
      );
      assert.deepEqual(await findContractViolations(dir), []);
    });
  });

  it('keeps derived fields out of the store logic', async () => {
    await withTempDataDir(async ({ dir }) => {
      await seedDataDir(dir);
      await publishDataDirectory(dir);
      assert.deepEqual(await loadExistingCancellations(join(dir, '2027', 'S7.json')), [trip]);
    });
  });

  it('reports a missing field and an unreadable file', async () => {
    await withTempDataDir(async ({ dir }) => {
      await seedDataDir(dir);
      await publishDataDirectory(dir);
      await writeFile(join(dir, '2027', 'S4.json'), JSON.stringify([{ line: 'S4' }]));
      await writeFile(join(dir, '2027', 'S7.json'), '<<<<<<< broken');

      const violations = await findContractViolations(dir);
      assert.ok(violations.some((violation) => violation.startsWith('2027/S4.json/0:')));
      assert.ok(violations.some((violation) => violation.startsWith('2027/S7.json:')));
    });
  });
});
