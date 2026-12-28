#!/usr/bin/env tsx
/**
 * Appends a run's notices to the rolling GitHub issue labeled `scraper-notice`.
 *
 * The issue is append-only: articles leave the RSS feed within hours, so an issue mirroring only
 * the current run would drop an unresolved article. Each notice carries a hidden marker and is
 * posted once, also across issues already closed. Close the issue when everything in it is
 * handled; the next new notice opens a fresh one.
 *
 * Usage (needs an authenticated `gh`):
 *   npm run report-notices -- [--notices=<json>] [--audit-log=<txt>] [--dry-run]
 *
 *   --notices=F     Notices the scraper wrote (`NOTICES_FILE`). A missing file means none.
 *   --audit-log=F   Output of a *failed* `npm run test:audit`.
 *   --dry-run       Print the comment instead of posting it (still reads the existing issues).
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunNotice } from '../src/run-verdict.js';
import { formatBerlinWallClock } from '../src/utils/berlin-time.js';
import { readJsonFile, readTextFile } from '../src/utils/fs.js';

const LABEL = 'scraper-notice';
const ISSUE_TITLE = 'Scraper: Artikel zum Nacharbeiten';
/** Keeps a comment under GitHub's 65,536-character limit; the rest follows on the next run. */
const MAX_NOTICES_PER_COMMENT = 30;
const MAX_MESSAGE_LENGTH = 1_500;

const ARCHIVE_PROBLEM_PATTERN = /\bdocs\/\d{4}\/articles\/([\w-]+)\.txt:\d+: [^'"\n]*/g;

/**
 * Hidden identity of a notice. It includes the message, so a second, different problem in the
 * same article is reported too.
 */
export function buildMarker({ kind, subject, message }: RunNotice): string {
  const hash = createHash('sha256').update(message).digest('hex').slice(0, 10);
  return `<!-- notice:${kind}:${subject.replace(/[^\w.-]+/g, '_')}:${hash} -->`;
}

/**
 * Turns a failed audit's output into notices, one per article it names. An audit failure naming no
 * article (stored data diverging from the archive) becomes one notice per day.
 */
export function parseAuditLog(log: string, today: string): RunNotice[] {
  const problemsByArticle = new Map<string, Set<string>>();
  for (const [problem, article] of log.matchAll(ARCHIVE_PROBLEM_PATTERN)) {
    const problems = problemsByArticle.get(article!) ?? new Set();
    problemsByArticle.set(article!, problems.add(problem.trim()));
  }
  if (problemsByArticle.size === 0) {
    const message = 'The archive audit failed without naming an article; see the run log.';
    return [{ kind: 'archive-audit', subject: today, message }];
  }
  return [...problemsByArticle].map(([subject, problems]) => ({
    kind: 'archive-audit',
    subject,
    message: [...problems].join('\n'),
  }));
}

/** Notices whose marker appears in none of the texts already posted. */
export function selectNewNotices(
  notices: readonly RunNotice[],
  postedTexts: readonly string[],
): RunNotice[] {
  const posted = postedTexts.join('\n');
  const newByMarker = new Map(notices.map((notice) => [buildMarker(notice), notice]));
  return [...newByMarker]
    .filter(([marker]) => !posted.includes(marker))
    .map(([, notice]) => notice);
}

export function renderNotices(notices: readonly RunNotice[], runUrl: string | undefined): string {
  const sections = notices.map((notice) => {
    const title = notice.sourceUrl ? `[${notice.subject}](${notice.sourceUrl})` : notice.subject;
    // Article text is KVV's, not ours: a code block keeps it from rendering or mentioning people.
    const message = notice.message.slice(0, MAX_MESSAGE_LENGTH).replaceAll('```', "'''");
    return `${buildMarker(notice)}\n### ${notice.kind}: ${title}\n\n\`\`\`text\n${message}\n\`\`\``;
  });
  return [...sections, ...(runUrl ? [`[Workflow run](${runUrl})`] : [])].join('\n\n');
}

function gh(args: readonly string[], input?: string): string {
  return execFileSync('gh', args, { encoding: 'utf8', input, maxBuffer: 1 << 26 });
}

interface NoticeIssue {
  readonly number: number;
  readonly state: 'OPEN' | 'CLOSED';
  readonly body: string;
  readonly comments: readonly { readonly body: string }[];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const readOption = (name: string): string | undefined =>
    args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) || undefined;
  const noticesPath = readOption('notices');
  const auditLogPath = readOption('audit-log');

  const auditLog = auditLogPath ? await readTextFile(auditLogPath) : null;
  const notices = [
    ...((noticesPath ? await readJsonFile<RunNotice[]>(noticesPath) : null) ?? []),
    ...(auditLog === null ? [] : parseAuditLog(auditLog, formatBerlinWallClock(Date.now()).date)),
  ];
  if (notices.length === 0) {
    console.log('No notices to report.');
    return;
  }

  const issues = JSON.parse(
    gh(
      ['issue', 'list', '--label', LABEL, '--state', 'all', '--limit', '100'].concat([
        '--json',
        'number,state,body,comments',
      ]),
    ),
  ) as NoticeIssue[];
  const postedTexts = issues.flatMap(({ body, comments }) => [
    body,
    ...comments.map((c) => c.body),
  ]);
  const newNotices = selectNewNotices(notices, postedTexts).slice(0, MAX_NOTICES_PER_COMMENT);
  console.log(`${notices.length} notice(s), ${newNotices.length} not reported yet.`);
  if (newNotices.length === 0) return;

  const text = renderNotices(newNotices, process.env.RUN_URL);
  if (args.includes('--dry-run')) {
    console.log(text);
    return;
  }

  const openIssue = issues.find(({ state }) => state === 'OPEN');
  if (openIssue) {
    gh(['issue', 'comment', String(openIssue.number), '--body-file', '-'], text);
    return;
  }
  gh(['label', 'create', LABEL, '--force', '--description', 'Reported by the scraper workflow']);
  gh(['issue', 'create', '--title', ISSUE_TITLE, '--label', LABEL, '--body-file', '-'], text);
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
