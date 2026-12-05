// Shared helpers for the docs scripts: locate pages, read frontmatter and
// match repository paths against each page's `sources`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

export const DOCS_APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const REPO_ROOT = path.resolve(DOCS_APP_DIR, '..', '..');
export const CONTENT_DIR = path.join(DOCS_APP_DIR, 'src', 'content', 'docs');
export const LOCALES = ['zh-cn', 'en'];
// Pages generated at build time; they are not committed and not checked.
export const GENERATED_PAGES = new Set([
  'reference/changelog.md', 'reference/errors.md', 'reference/faq.md', 'reference/privacy.md', 'work/offline-buddy.md',
]);

/** @param {string} text */
export function readFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { data: null, body: text };
  return { data: parseYaml(match[1]) ?? {}, body: text.slice(match[0].length) };
}

/**
 * @param {string} [contentDir]
 * @returns {{ locale: string; rel: string; file: string; data: any; body: string }[]}
 */
export function loadPages(contentDir = CONTENT_DIR) {
  /** @type {{ locale: string; rel: string; file: string; data: any; body: string }[]} */
  const pages = [];
  for (const locale of LOCALES) {
    const root = path.join(contentDir, locale);
    if (!fs.existsSync(root)) continue;
    for (const file of walk(root)) {
      if (!/\.mdx?$/.test(file)) continue;
      const rel = path.relative(root, file).split(path.sep).join('/');
      if (GENERATED_PAGES.has(rel) || path.basename(rel).startsWith('_')) continue;
      const { data, body } = readFrontmatter(fs.readFileSync(file, 'utf8'));
      pages.push({ locale, rel, file, data, body });
    }
  }
  return pages;
}

/** @param {string} dir @returns {string[]} */
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isSymbolicLink()) return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

/**
 * Converts a repository glob (`*`, `**`, `?`) to a RegExp. A pattern without
 * wildcards matches the path itself and everything below it.
 * @param {string} pattern
 */
export function sourceToRegExp(pattern) {
  const clean = pattern.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!/[*?]/.test(clean)) {
    return new RegExp(`^${escapeRegExp(clean)}(?:/.*)?$`);
  }
  let out = '';
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '*') {
      if (clean[i + 1] === '*') {
        const slash = clean[i + 2] === '/';
        out += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += escapeRegExp(ch);
    }
  }
  return new RegExp(`^${out}$`);
}

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param {string[]} sources
 * @param {string} file repository-relative path with forward slashes
 */
export function sourcesMatch(sources, file) {
  return sources.some((source) => sourceToRegExp(source).test(file));
}

// Changes under these paths can change what users see or do. When none of
// the pages lists them in `sources`, the sync job still reviews them so that
// new features get documented.
const USER_FACING = [
  /^apps\/desktop\/src\/renderer\//,
  /^apps\/desktop\/src\/main\//,
  /^apps\/mobile\/(?:app|src|locales|modules)\//,
  /^apps\/(?:web|cindy-headless)\/src\//,
  /^apps\/desktop\/(?:resources|scripts)\//,
  /^apps\/host\/src\//,
  /^packages\/[^/]+\/src\//,
  /^i18n\//,
  /^docs\/product-rules\//,
  /^docs\/(?:linux|feishu-store-guide\.zh-CN|native-plugins-troubleshooting)\.md$/,
];
const NEVER_USER_FACING = [
  /(?:^|\/)__tests__\//,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  /(?:^|\/)fixtures?\//,
  /^apps\/docs\//,
];

/** @param {string} file */
export function isUserFacingPath(file) {
  if (NEVER_USER_FACING.some((re) => re.test(file))) return false;
  return USER_FACING.some((re) => re.test(file));
}

/**
 * Groups changed files by the pages whose `sources` match them.
 * Pages are keyed by their path, shared by both languages.
 * @param {{ rel: string; data: any }[]} pages
 * @param {string[]} files
 */
export function findAffectedPages(pages, files) {
  /** @type {Map<string, Set<string>>} */
  const byPage = new Map();
  const matched = new Set();
  const relevant = files.filter((file) => !NEVER_USER_FACING.some((re) => re.test(file)));
  for (const page of pages) {
    const sources = Array.isArray(page.data?.sources) ? page.data.sources : [];
    for (const file of relevant) {
      if (!sourcesMatch(sources, file)) continue;
      matched.add(file);
      if (!byPage.has(page.rel)) byPage.set(page.rel, new Set());
      byPage.get(page.rel)?.add(file);
    }
  }
  return {
    pages: [...byPage.entries()]
      .map(([page, set]) => ({ page, files: [...set].sort() }))
      .sort((a, b) => a.page.localeCompare(b.page)),
    unmatchedUserFacing: relevant.filter((file) => !matched.has(file) && isUserFacingPath(file)).sort(),
  };
}
