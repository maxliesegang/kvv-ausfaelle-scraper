import { DATA_DIR, NOTICES_FILE } from './config.js';
import { findFahrplanProblems } from './fahrplan-readiness.js';
import { judgeRun, type RunVerdict } from './run-verdict.js';
import { publishDataDirectory } from './publication.js';
import { saveCancellations } from './storage.js';
import { formatBerlinWallClock } from './utils/berlin-time.js';
import { writeJsonFile } from './utils/fs.js';
import { collectTrips, fetchRssItems } from './workflow.js';

function logVerdict({ notices, systemFailures }: RunVerdict): void {
  if (notices.length > 0) {
    console.warn(`\n${notices.length} notice(s) to follow up on:`);
    for (const { kind, sourceUrl, subject, message } of notices) {
      console.warn(`  [${kind}] ${sourceUrl ?? subject}\n    ${message}`);
    }
  }
  if (systemFailures.length > 0) {
    console.error(`\n${systemFailures.length} system failure(s):`);
    for (const failure of systemFailures) console.error(`  ${failure}`);
  }
}

/**
 * Main application entry point.
 * Fetches RSS feed, parses cancellations, saves to JSON, and generates HTML indices.
 */
async function main(): Promise<void> {
  console.log('Fetching RSS…');
  const items = await fetchRssItems();
  console.log(`Found ${items.length} RSS items.`);

  // Fetch details concurrently; tolerate individual failures. Old-enough pages are archived
  // before relevance filtering so false negatives remain available for auditing.
  const result = await collectTrips(items);

  // Write directly into docs/ so GitHub Pages can serve a single source of truth
  const { withheldTrips } = await saveCancellations(DATA_DIR, result.cancellations);

  // Always derive the published fields and index pages so the site reflects current files
  await publishDataDirectory(DATA_DIR);

  console.log('Done');

  // Judge the run only AFTER persisting data, so a failure never withholds good trips.
  const verdict = judgeRun({
    rssItemCount: items.length,
    result,
    withheldTrips,
    fahrplanProblems: findFahrplanProblems(formatBerlinWallClock(Date.now()).date),
  });
  logVerdict(verdict);
  if (NOTICES_FILE) await writeJsonFile(NOTICES_FILE, verdict.notices);
  if (verdict.systemFailures.length > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
