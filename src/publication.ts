/**
 * Turns the data directory into what consumers read: adds the derived fields to every record and
 * rebuilds the indices. Every tool that writes line files ends with this step.
 */

import { join } from 'node:path';
import { ARCHIVE_SUBDIR, toArchiveSlug } from './article-archive.js';
import { listFahrplanYearDirectories } from './fahrplan.js';
import { generateSiteIndices } from './site-index.js';
import { getCancellationKey, loadExistingCancellations } from './storage.js';
import type { Cancellation, PublishedCancellation } from './types.js';
import { listFiles, writeJsonFile } from './utils/fs.js';

/** The trip identity in a form that is safe in URLs and file names. */
function toTripId(trip: Cancellation): string {
  return getCancellationKey(trip).replaceAll('|', '_').replaceAll(':', '');
}

export function toPublishedCancellation(
  trip: Cancellation,
  articlePathBySlug: ReadonlyMap<string, string>,
): PublishedCancellation {
  const articlePath = articlePathBySlug.get(toArchiveSlug(trip.sourceUrl));
  return { ...trip, tripId: toTripId(trip), ...(articlePath ? { articlePath } : {}) };
}

/**
 * Archived notices by slug. A notice is archived under the year of its own date, which around the
 * timetable change differs from the year of the trips it lists. Should one exist in several years,
 * the latest wins.
 */
async function findArticlePaths(
  baseDir: string,
  fahrplanYears: readonly string[],
): Promise<Map<string, string>> {
  const articlePathBySlug = new Map<string, string>();
  for (const year of fahrplanYears) {
    for (const filename of await listFiles(join(baseDir, year, ARCHIVE_SUBDIR))) {
      if (!filename.endsWith('.txt')) continue;
      articlePathBySlug.set(filename.slice(0, -4), `${year}/${ARCHIVE_SUBDIR}/${filename}`);
    }
  }
  return articlePathBySlug;
}

export async function publishDataDirectory(baseDir: string): Promise<void> {
  const fahrplanYears = await listFahrplanYearDirectories(baseDir);
  const articlePathBySlug = await findArticlePaths(baseDir, fahrplanYears);

  for (const year of fahrplanYears) {
    for (const filename of await listFiles(join(baseDir, year))) {
      if (!filename.endsWith('.json') || filename === 'index.json') continue;
      const filePath = join(baseDir, year, filename);
      const trips = await loadExistingCancellations(filePath);
      // An unreadable file loads as empty; leave it for the contract check to report.
      if (trips.length === 0) continue;
      await writeJsonFile(
        filePath,
        trips.map((trip) => toPublishedCancellation(trip, articlePathBySlug)),
      );
    }
  }

  await generateSiteIndices(baseDir);
}
