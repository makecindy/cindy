#!/usr/bin/env node
// Lists the user docs pages that may be out of date after repository changes.
//
//   pnpm affected --since <commit> [--until <commit>] [--json]
//   pnpm affected --files <path> [<path> ...] [--json]
//
// Pages are matched through their `sources` frontmatter. Changed files that
// look user-facing but are not covered by any page are listed separately, so
// the docs sync job can decide whether a new page is needed.
import { execFileSync } from 'node:child_process';
import { REPO_ROOT, findAffectedPages, loadPages } from './lib/pages.mjs';

/** @param {string[]} argv */
export function parseArgs(argv) {
  /** @type {{ since?: string; until: string; files?: string[]; json: boolean }} */
  const options = { until: 'HEAD', json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--since') options.since = argv[++i];
    else if (arg === '--until') options.until = argv[++i];
    else if (arg === '--json') options.json = true;
    else if (arg === '--files') {
      options.files = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) options.files.push(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!options.since && !options.files) throw new Error('Pass --since <commit> or --files <path...>.');
  return options;
}

/** @param {string} since @param {string} until */
function changedFiles(since, until) {
  const out = execFileSync('git', ['diff', '--name-only', '-z', `${since}...${until}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return out.split('\0').filter(Boolean);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const files = options.files ?? changedFiles(/** @type {string} */ (options.since), options.until);
  const result = findAffectedPages(loadPages(), files);
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ changedFiles: files.length, ...result }, null, 2)}\n`);
    return;
  }
  const lines = [`Changed files: ${files.length}`, '', '## Pages to review'];
  if (result.pages.length === 0) lines.push('(none)');
  for (const { page, files: matched } of result.pages) {
    lines.push(`- ${page}`);
    for (const file of matched) lines.push(`  - ${file}`);
  }
  lines.push('', '## User-facing changes not covered by any page');
  if (result.unmatchedUserFacing.length === 0) lines.push('(none)');
  for (const file of result.unmatchedUserFacing) lines.push(`- ${file}`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
