#!/usr/bin/env node
// Prepares the input for the daily docs sync (.github/workflows/docs-sync.yml):
// which commits landed on main since the last sync, which pages their files
// affect, and which user-facing changes no page covers yet.
//
//   node apps/docs/scripts/sync-context.mjs [--since <commit>] [--analyzed-through <commit>] --out <dir>
//
// Writes <dir>/context.md and prints `key=value` lines for $GITHUB_OUTPUT:
// since, head, has_changes.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DOCS_APP_DIR, REPO_ROOT, findAffectedPages, loadPages } from './lib/pages.mjs';

const STATE_FILE = path.join(DOCS_APP_DIR, 'sync-state.json');
const MAX_COMMITS_LISTED = 400;

/** @param {string[]} args */
function git(...args) {
  return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).trim();
}

/** @param {string} ref */
function isAncestorOfHead(ref) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ref, 'HEAD'], { cwd: REPO_ROOT, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  /** @type {{ since?: string; analyzedThrough?: string; out?: string }} */
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--since') options.since = argv[++i] || undefined;
    else if (arg === '--analyzed-through') options.analyzedThrough = argv[++i] || undefined;
    else if (arg === '--out') options.out = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!options.out) throw new Error('Pass --out <dir>.');
  return options;
}

/**
 * @param {{ since: string; head: string; base: string; commits: string[]; affected: ReturnType<typeof findAffectedPages> }} input
 */
export function renderContext({ since, head, base, commits, affected }) {
  const lines = [
    '# Docs sync context',
    '',
    `- Last synced commit (sync-state.json): \`${since}\``,
    `- Analyze changes from: \`${base}\``,
    `- Up to (main): \`${head}\``,
    '',
    `## Commits on main (${commits.length}, first parent, newest first)`,
    '',
    ...commits.slice(0, MAX_COMMITS_LISTED).map((line) => `- ${line}`),
  ];
  if (commits.length > MAX_COMMITS_LISTED) lines.push(`- … ${commits.length - MAX_COMMITS_LISTED} more (use git log)`);
  lines.push('', '## Pages whose `sources` changed');
  if (affected.pages.length === 0) lines.push('', '(none)');
  for (const { page, files } of affected.pages) {
    lines.push('', `### ${page}`, ...files.map((file) => `- ${file}`));
  }
  lines.push('', '## User-facing files not covered by any page', '');
  if (affected.unmatchedUserFacing.length === 0) lines.push('(none)');
  lines.push(...affected.unmatchedUserFacing.map((file) => `- ${file}`));
  return `${lines.join('\n')}\n`;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  const since = options.since || state.lastSyncedCommit;
  if (!/^[a-f0-9]{40}$/i.test(since) || !isAncestorOfHead(since)) {
    throw new Error(`Sync start ${since || '(missing)'} is not an ancestor of HEAD; set lastSyncedCommit in apps/docs/sync-state.json.`);
  }
  const head = git('rev-parse', 'HEAD');
  // A previous run may already have reviewed part of the range and found
  // nothing to change; only the newer part needs another look.
  const base = options.analyzedThrough && options.analyzedThrough !== since && isAncestorOfHead(options.analyzedThrough)
    && isAncestorOfHead(since) && git('merge-base', since, options.analyzedThrough) === git('rev-parse', since)
    ? git('rev-parse', options.analyzedThrough)
    : git('rev-parse', since);

  const files = base === head ? [] : git('diff', '--no-renames', '--name-only', '-z', base, head).split('\0').filter(Boolean);
  const commits = base === head ? [] : git('log', '--first-parent', '--format=%h %s', `${base}..${head}`).split('\n').filter(Boolean);
  const affected = findAffectedPages(loadPages(), files);
  const hasChanges = affected.pages.length > 0 || affected.unmatchedUserFacing.length > 0;

  fs.mkdirSync(options.out, { recursive: true });
  fs.writeFileSync(path.join(options.out, 'context.md'), renderContext({ since, head, base, commits, affected }));
  const diffFile = fs.openSync(path.join(options.out, 'changes.diff'), 'w');
  try {
    execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=2', base, head],
      { cwd: REPO_ROOT, stdio: ['ignore', diffFile, 'inherit'] });
  } finally {
    fs.closeSync(diffFile);
  }
  process.stdout.write(`since=${git('rev-parse', since)}\nhead=${head}\nbase=${base}\nhas_changes=${hasChanges}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
