// Materialize validated bilingual Markdown on a CI checkout. All executable files come from main.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { CONTENT_DIR, DOCS_APP_DIR, LOCALES } from './lib/pages.mjs';
import { planUpdates, validSlug } from './apply-sync.mjs';
import { assertNoSecrets, collectWorkflowSecrets } from './lib/secrets.mjs';

const defaultSyncDir = path.join(DOCS_APP_DIR, '.sync');
const json = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const save = (dir, name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2) + '\n');

function baseline(contentDir, slug) {
  if (!validSlug(slug)) throw Error('Invalid snapshot guide path');
  return createHash('sha256').update(JSON.stringify(LOCALES.map(locale => {
    const file = path.join(contentDir, locale, slug + '.md');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  }))).digest('hex');
}

function writePages(writes) {
  for (const [file, contents] of writes) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
}

export function restoreSnapshot(entries, contentDir = CONTENT_DIR, { forbiddenSecrets = [] } = {}) {
  if (!Array.isArray(entries)) throw Error('Invalid guide snapshot');
  assertNoSecrets(entries, forbiddenSecrets);
  const active = new Map();
  const writes = new Map();
  for (const entry of entries) {
    const slug = entry.page.slug;
    // An editorial change on main takes precedence over the older generated pair.
    if (entry.base !== baseline(contentDir, slug)) continue;
    if (active.has(slug) || !/^[a-f0-9]{40}$/.test(entry.revision)
      || !/^\d{4}-\d{2}-\d{2}$/.test(entry.verified)) throw Error('Invalid guide snapshot metadata');
    const planned = planUpdates({ pages: [entry.page], unresolved: [] },
      { contentDir, today: entry.verified, revision: entry.revision, forbiddenSecrets });
    for (const [file, contents] of planned) writes.set(file, contents);
    active.set(slug, entry);
  }
  writePages(writes);
  return [...active.values()];
}

export function updateSnapshot(active, result, { revision, contentDir = CONTENT_DIR, today = new Date().toISOString().slice(0, 10), forbiddenSecrets = [] }) {
  const writes = planUpdates(result, { contentDir, today, revision, forbiddenSecrets });
  const entries = new Map(active.map(entry => [entry.page.slug, entry]));
  for (const page of result.pages) {
    if (!LOCALES.some(locale => writes.has(path.join(contentDir, locale, page.slug + '.md')))) continue;
    const base = entries.get(page.slug)?.base ?? baseline(contentDir, page.slug);
    entries.set(page.slug, { base, verified: today, revision, page });
  }
  const nextEntries = [...entries.values()].sort((a, b) => a.page.slug.localeCompare(b.page.slug));
  assertNoSecrets(nextEntries, forbiddenSecrets);
  writePages(writes);
  return { entries: nextEntries, changed: writes.size };
}

function parseCli(argv) {
  const positional = [];
  let syncDir = defaultSyncDir;
  let contentDir = CONTENT_DIR;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--sync-dir') syncDir = argv[++i];
    else if (argv[i] === '--content-dir') contentDir = argv[++i];
    else positional.push(argv[i]);
  }
  return { operation: positional[0], argument: positional[1], syncDir, contentDir };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { operation, argument, syncDir, contentDir } = parseCli(process.argv.slice(2));
  if (operation === 'restore') {
    const previous = json(syncDir, 'guides.json');
    const active = restoreSnapshot(previous, contentDir);
    save(syncDir, 'active.json', active);
    console.log('discarded=' + (previous.length - active.length));
  } else if (operation === 'update') {
    const forbiddenSecrets = collectWorkflowSecrets(process.env, { scrub: true });
    const raw = fs.readFileSync(argument, 'utf8');
    assertNoSecrets(raw, forbiddenSecrets);
    const response = JSON.parse(raw);
    if (response?.status !== 'ok' || !response.result || typeof response.result !== 'object') {
      throw Error('Docs model did not finish successfully');
    }
    const { entries, changed } = updateSnapshot(json(syncDir, 'active.json'), response.result, {
      contentDir,
      revision: process.env.GITHUB_SHA,
      forbiddenSecrets,
    });
    assertNoSecrets(entries, forbiddenSecrets);
    save(syncDir, 'active.json', entries);
    console.log('updates=' + changed);
  } else {
    throw Error('Expected restore or update <sync-response.json>');
  }
}
