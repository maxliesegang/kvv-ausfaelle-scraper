import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { TrainLineDefinition } from './types.js';

/**
 * Loads every line definition seeded for one Fahrplan year from
 * `docs/<fahrplan-year>/train-line-definitions/`. Train numbers are reassigned between
 * Fahrplan years, so callers must pass the year of the trip being resolved — never assume
 * the current one. A year without definitions warns and yields an empty list.
 */
export function loadTrainLineDefinitions(fahrplanYear: number): readonly TrainLineDefinition[] {
  const fahrplanYearDirectory = join(
    process.cwd(),
    'docs',
    String(fahrplanYear),
    'train-line-definitions',
  );

  if (!existsSync(fahrplanYearDirectory)) {
    console.warn(
      `⚠️  No train line definitions found for Fahrplan year ${fahrplanYear}. ` +
        `Seed them with: npm run seed-train-lines -- <gtfs.zip> --year=${fahrplanYear}`,
    );
    return [];
  }

  const files = readdirSync(fahrplanYearDirectory)
    .filter((file) => file.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b, 'en'));
  const definitions: TrainLineDefinition[] = [];

  for (const file of files) {
    const filePath = join(fahrplanYearDirectory, file);
    const json = JSON.parse(readFileSync(filePath, 'utf-8')) as TrainLineDefinition;
    // The ambiguous-trips sidecar lives in the same folder but is not a line definition.
    if (!Array.isArray(json.trainNumbers)) continue;
    definitions.push(json);
  }

  return definitions;
}
