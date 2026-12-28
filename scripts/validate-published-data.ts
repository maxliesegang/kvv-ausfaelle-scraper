#!/usr/bin/env tsx
/**
 * Checks every published JSON file against the consumer contract in `docs/schemas/v1`. The
 * workflow deploys only what passes. Usage: `npm run validate-data`
 */

import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import { DATA_DIR } from '../src/config.js';
import { listFahrplanYearDirectories } from '../src/fahrplan.js';
import { SCHEMA_PATHS } from '../src/site-index.js';
import { listFiles, readJsonFile } from '../src/utils/fs.js';

/** The schemas are part of the repository, whichever directory is being validated. */
const SCHEMA_ROOT = fileURLToPath(new URL('../docs/', import.meta.url));
const MAX_ERRORS_PER_FILE = 5;

async function compileSchema(path: string): Promise<ValidateFunction> {
  const schema = await readJsonFile<object>(join(SCHEMA_ROOT, path));
  if (schema === null) throw new Error(`Schema ${path} is missing.`);
  return new Ajv2020({ allErrors: true, allowUnionTypes: true }).compile(schema);
}

/** Returns one message per violation; empty means the directory honors the contract. */
export async function findContractViolations(dataDir: string): Promise<string[]> {
  const validateRootIndex = await compileSchema(SCHEMA_PATHS.rootIndex);
  const validateYearIndex = await compileSchema(SCHEMA_PATHS.yearIndex);
  const validateCancellations = await compileSchema(SCHEMA_PATHS.cancellations);
  const violations: string[] = [];

  const check = async (path: string, validate: ValidateFunction): Promise<void> => {
    try {
      if (validate(await readJsonFile(join(dataDir, path)))) return;
      for (const { instancePath, message } of (validate.errors ?? []).slice(
        0,
        MAX_ERRORS_PER_FILE,
      )) {
        violations.push(`${path}${instancePath}: ${message}`);
      }
    } catch (error) {
      violations.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  await check('index.json', validateRootIndex);
  for (const year of await listFahrplanYearDirectories(dataDir)) {
    await check(`${year}/index.json`, validateYearIndex);
    for (const filename of await listFiles(join(dataDir, year))) {
      if (!filename.endsWith('.json') || filename === 'index.json') continue;
      await check(`${year}/${filename}`, validateCancellations);
    }
  }
  return violations;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const violations = await findContractViolations(DATA_DIR);
  for (const violation of violations) console.error(violation);
  console.log(violations.length === 0 ? 'Published data honors the contract.' : 'Contract broken.');
  process.exitCode = violations.length === 0 ? 0 : 1;
}
