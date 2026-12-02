#!/usr/bin/env node
// Validates the user docs content:
// - every page has title, description, sources and a verified date;
// - every `sources` entry matches something that exists in the repository;
// - zh-cn and en pages come in pairs with the same path;
// - `markets` only uses known editions.
// Pages verified more than STALE_DAYS ago are reported as warnings.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { LOCALES, REPO_ROOT, loadPages, sourceToRegExp } from './lib/pages.mjs';

export const STALE_DAYS = 60;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Lists tracked and untracked (not ignored) repository files. */
function repositoryFiles() {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  return out.split('\0').filter(Boolean);
}

/**
 * @param {{ locale: string; rel: string; data: any }[]} pages
 * @param {{ files: string[]; today: Date }} context
 */
export function checkPages(pages, { files, today }) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];
  const byLocale = new Map(LOCALES.map((locale) => [locale, new Set()]));

  for (const page of pages) {
    const where = `${page.locale}/${page.rel}`;
    byLocale.get(page.locale)?.add(page.rel);
    const data = page.data;
    if (!data) {
      errors.push(`${where}: missing frontmatter`);
      continue;
    }
    if (typeof data.title !== 'string' || !data.title.trim()) errors.push(`${where}: missing title`);
    if (typeof data.description !== 'string' || !data.description.trim()) errors.push(`${where}: missing description`);

    const isHome = page.rel === 'index.mdx' || page.rel === 'index.md';
    if (!isHome) {
      if (!Array.isArray(data.sources) || data.sources.length === 0) {
        errors.push(`${where}: list at least one repository path in "sources"`);
      } else {
        for (const source of data.sources) {
          if (typeof source !== 'string' || !source.trim()) {
            errors.push(`${where}: empty sources entry`);
            continue;
          }
          const re = sourceToRegExp(source);
          if (!files.some((file) => re.test(file))) errors.push(`${where}: source "${source}" matches no file`);
        }
      }
    }

    const verified = data.verified instanceof Date
      ? data.verified.toISOString().slice(0, 10)
      : typeof data.verified === 'string' ? data.verified : '';
    const parsed = new Date(verified + 'T00:00:00Z');
    if (!DATE.test(verified) || !Number.isFinite(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== verified) {
      errors.push(`${where}: "verified" must be a YYYY-MM-DD date`);
    } else {
      const ageDays = Math.floor((today.getTime() - Date.parse(`${verified}T00:00:00Z`)) / 86_400_000);
      if (ageDays < 0) errors.push(`${where}: "verified" is in the future`);
      else if (ageDays > STALE_DAYS) warnings.push(`${where}: last verified ${ageDays} days ago`);
    }

    if (data.verifiedRevision !== undefined && !/^[0-9a-f]{40}$/.test(data.verifiedRevision)) errors.push(where + ': invalid verifiedRevision');
    if (data.markets !== undefined) {
      const ok = Array.isArray(data.markets) && data.markets.length > 0
        && data.markets.every((/** @type {unknown} */ m) => m === 'global' || m === 'cn');
      if (!ok) errors.push(`${where}: "markets" must be a non-empty list of "global" / "cn"`);
    }
  }

  const [first, ...rest] = LOCALES;
  for (const other of rest) {
    for (const rel of byLocale.get(first) ?? []) {
      if (!byLocale.get(other)?.has(rel)) errors.push(`${other}/${rel}: missing translation of ${first}/${rel}`);
    }
    for (const rel of byLocale.get(other) ?? []) {
      if (!byLocale.get(first)?.has(rel)) errors.push(`${first}/${rel}: missing translation of ${other}/${rel}`);
    }
  }
  return { errors, warnings };
}

function main() {
  const pages = loadPages();
  if (pages.length === 0) {
    console.error('No docs pages found.');
    process.exit(1);
  }
  const { errors, warnings } = checkPages(pages, { files: repositoryFiles(), today: new Date() });
  for (const warning of warnings) console.warn(`warning: ${warning}`);
  for (const error of errors) console.error(`error: ${error}`);
  if (errors.length > 0) {
    console.error(`\n${errors.length} problem(s). See apps/docs/AGENTS.md.`);
    process.exit(1);
  }
  console.log(`Checked ${pages.length} pages in ${path.relative(REPO_ROOT, process.cwd()) || '.'}: OK`);
}

if (import.meta.url === `file://${process.argv[1]}` && fs.existsSync(REPO_ROOT)) main();
