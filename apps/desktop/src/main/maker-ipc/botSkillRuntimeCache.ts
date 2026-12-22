import { promises as fs, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { createLogger } from '../logger.js';

const log = createLogger('maker-ipc:bot-skill-runtime-cache');
const WATCHER_CLOSE_TIMEOUT_MS = 2_000;

type Projection = {
  pluginRoot: string;
  artifacts?: string[];
  skills: { name: string; description: string; path: string; filePath: string; updatedAt?: string }[];
};
type Entry = {
  revision: number;
  loadedRevision: number;
  stamp: string;
  watchers: FSWatcher[];
  value?: Projection;
  loading?: Promise<Projection>;
};
const entries = new Map<string, Entry>();
const MAX_CACHED_ROOTS = 32;
const writers = new Map<string, Promise<Projection>>();

export function invalidateBotSkillRuntime(root: string): void {
  for (const key of [path.resolve(root), `${path.resolve(root)}\0query`]) {
    const entry = entries.get(key);
    if (entry) entry.revision++;
  }
}

function discard(root: string, entry: Entry) {
  if (entries.get(root) === entry) entries.delete(root);
  for (const watcher of entry.watchers) watcher.close();
  entry.watchers = [];
  entry.revision++;
}

function waitForWatcherClose(watcher: FSWatcher): Promise<boolean> {
  return new Promise(resolve => {
    const timeout = setTimeout(() => {
      watcher.off('close', onClose);
      resolve(false);
    }, WATCHER_CLOSE_TIMEOUT_MS);
    function onClose() {
      clearTimeout(timeout);
      resolve(true);
    }
    watcher.once('close', onClose);
  });
}

export async function disposeBotSkillRuntimeCache(): Promise<number> {
  const closures: Promise<boolean>[] = [];
  for (const [root, entry] of entries) {
    for (const watcher of entry.watchers) {
      closures.push(waitForWatcherClose(watcher));
    }
    discard(root, entry);
  }
  const closed = await Promise.all(closures);
  if (closed.includes(false)) log.warn('Timed out waiting for companion Skill watchers to close');
  return closures.length;
}

async function sourceStamp(root: string, shelves: string[]): Promise<string> {
  const parent = await fs.stat(root).catch(() => null);
  const children = await Promise.all(shelves.map(shelf => fs.stat(path.join(root, shelf)).catch(() => null)));
  return `${parent?.dev}:${parent?.ino}/` + children.map(child => `${child?.dev}:${child?.ino}:${child?.mtimeMs}:${child?.ctimeMs}`).join('/');
}

export async function cachedBotSkillRuntime(root: string, build: () => Promise<Projection>, kind: 'runtime' | 'query' = 'runtime', activeShelf = 'skills'): Promise<Projection> {
  root = path.resolve(root);
  const key = kind === 'runtime' ? root : `${root}\0query`;
  const shelves = kind === 'runtime' ? [activeShelf] : [activeShelf, 'disabled-skills'];
  const stamp = await sourceStamp(root, shelves);
  let entry = entries.get(key);
  if (!entry) {
    entry = { revision: 0, loadedRevision: -1, stamp: '', watchers: [] };
    entries.set(key, entry);
  }
  if (entry.stamp !== stamp || !entry.watchers.length) {
    entry.stamp = stamp;
    entry.revision++;
    for (const watcher of entry.watchers) watcher.close();
    entry.watchers = [];
    const observed = entry;
    try {
      observed.watchers.push(watch(root, { persistent: false }, (_event, filename) => {
        if (!filename || shelves.includes(filename.toString())) observed.revision++;
      }));
      for (const shelf of shelves) try {
        observed.watchers.push(watch(path.join(root, shelf), { recursive: true, persistent: false }, (_event, filename) => {
          if (!filename || /^[^/\\]+(?:[/\\]skill\.md)?$/i.test(filename.toString())) observed.revision++;
        }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      for (const watcher of observed.watchers) watcher.on('error', () => {
        for (const handle of observed.watchers) handle.close();
        observed.watchers = [];
        observed.revision++;
      });
    } catch {
      for (const watcher of observed.watchers) watcher.close();
      observed.watchers = [];
    }
  }
  entries.delete(key);
  entries.set(key, entry);
  while (entries.size > MAX_CACHED_ROOTS) {
    const [oldRoot, oldEntry] = entries.entries().next().value!;
    discard(oldRoot, oldEntry);
  }
  const current = entry;
  if (current.loading) return structuredClone(await current.loading);
  if (current.watchers.length && current.value && current.loadedRevision === current.revision) {
    const artifacts = current.value.artifacts ?? (current.value.pluginRoot === root ? [] : [
      path.join(current.value.pluginRoot, 'catalog.jsonl'), current.value.skills[0].filePath,
      path.join(current.value.pluginRoot, '.claude-plugin', 'plugin.json'),
    ]);
    const present = await Promise.all(artifacts.map(file => fs.access(file))).then(() => true, () => false);
    if (entries.get(key) !== current) return cachedBotSkillRuntime(root, build, kind, activeShelf);
    if (present && current.loadedRevision === current.revision) return structuredClone(current.value);
    if (!present) current.revision++;
  }
  if (current.loading) return structuredClone(await current.loading);
  const previous = writers.get(key);
  const loading = (async () => {
    await previous?.catch(() => undefined);
    let value: Projection;
    let revision: number;
    do {
      revision = current.revision;
      value = await build();
    } while (revision !== current.revision && entries.get(key) === current);
    current.value = value;
    current.loadedRevision = revision;
    return structuredClone(value);
  })();
  current.loading = loading;
  writers.set(key, loading);
  try { return await loading; }
  catch (error) { discard(key, current); throw error; }
  finally {
    if (writers.get(key) === loading) writers.delete(key);
    current.loading = undefined;
  }
}
