#!/usr/bin/env node
// Generates reference/changelog.md for each language from the GitHub
// Releases of makecindy/cindy, so the changelog follows every release without
// manual edits. The pages are build artifacts (gitignored). When GitHub cannot
// be reached the page still builds and links to the releases list.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchReleases, MAX_RELEASES } from './lib/releases.mjs';

const REPO = 'makecindy/cindy';
const RELEASES_URL = `https://github.com/${REPO}/releases`;


const COPY = {
  'zh-cn': {
    title: '更新日志',
    description: 'Cindy 各个正式版本的更新说明，随每次发布自动更新。',
    intro: `这里列出最近的正式版本，内容与 [GitHub Releases](${RELEASES_URL}) 同步，每次发布后自动更新。测试版的更新说明请在 GitHub 上查看。`,
    unavailable: `暂时无法获取更新说明，请直接查看 [GitHub Releases](${RELEASES_URL})。`,
    note: '',
  },
  en: {
    title: 'Changelog',
    description: 'Release notes for every stable Cindy release, updated automatically on each release.',
    intro: `Recent stable releases, synced from [GitHub Releases](${RELEASES_URL}) and updated automatically after each release. Beta release notes are available on GitHub.`,
    unavailable: `Release notes are not available right now. See [GitHub Releases](${RELEASES_URL}).`,
    note: ':::note\nRelease notes are currently written in Simplified Chinese.\n:::',
  },
};

/**
 * Keeps the user-facing part of a release body: the section after
 * "## 更新说明" (or the whole body before "## PRs"), without the PR list and
 * build metadata.
 * @param {string} body
 */
export function extractNotes(body) {
  let text = String(body ?? '').replace(/\r\n/g, '\n');
  const start = text.search(/^##\s*(?:更新说明|Release notes|What's new)\s*$/im);
  if (start >= 0) text = text.slice(start).replace(/^##[^\n]*\n/, '');
  const end = text.search(/^(?:##\s*PRs\b|---\s*$)/im);
  if (end >= 0) text = text.slice(0, end);
  // Release sections use ###, which nests under the version heading below.
  return text.trim();
}

/** @param {any[]} releases */
export function renderReleases(releases) {
  return releases
    .filter((release) => !release.draft && !release.prerelease)
    .slice(0, MAX_RELEASES)
    .map((release) => {
      const date = String(release.published_at ?? '').slice(0, 10);
      const notes = extractNotes(release.body);
      const heading = `## ${release.tag_name}${date ? ` · ${date}` : ''}`;
      return [heading, '', notes || `[${release.tag_name}](${release.html_url})`].join('\n');
    })
    .join('\n\n');
}

async function main() {
  if (process.argv[2] === '--json') {
    console.log(JSON.stringify(await fetchReleases()));
    return;
  }
  const { CONTENT_DIR } = await import('./lib/pages.mjs');
  let rendered = '';
  try {
    const releases = process.env.CINDY_DOCS_RELEASES_FILE
      ? JSON.parse(fs.readFileSync(process.env.CINDY_DOCS_RELEASES_FILE, 'utf8'))
      : await fetchReleases();
    rendered = renderReleases(releases);
  } catch (error) {
    if (process.env.CI || process.env.CINDY_DOCS_RELEASES_FILE) throw error;
    console.warn(`changelog: ${error instanceof Error ? error.message : error}; writing fallback page`);
  }
  for (const [locale, copy] of Object.entries(COPY)) {
    const dir = path.join(CONTENT_DIR, locale, 'reference');
    if (!fs.existsSync(path.join(CONTENT_DIR, locale))) continue;
    fs.mkdirSync(dir, { recursive: true });
    const frontmatter = [
      '---',
      `title: ${copy.title}`,
      `description: ${copy.description}`,
      'generated: true', 'editUrl: false',
      'sidebar:',
      '  order: 99',
      '---',
    ].join('\n');
    const body = rendered ? [copy.intro, copy.note, rendered].filter(Boolean).join('\n\n') : copy.unavailable;
    fs.writeFileSync(path.join(dir, 'changelog.md'), `${frontmatter}\n\n${body}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
