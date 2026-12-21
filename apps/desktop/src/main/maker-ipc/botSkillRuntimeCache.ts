import { promises as fs, watch, type FSWatcher } from 'node:fs';
import { platform } from 'node:os';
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
  directories?: { pending: Set<string>; indirect: Set<string> };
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

function closeWatchers(entry: Entry) {
  const watchers = entry.watchers;
  entry.watchers = [];
  entry.directories = undefined;
  for (const watcher of watchers) watcher.close();
}

function discard(root: string, entry: Entry) {
  if (entries.get(root) === entry) entries.delete(root);
  closeWatchers(entry);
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
  const parent = await fs.stat(root, { bigint: true }).catch(() => null);
  const children = await Promise.all(shelves.map(shelf => fs.stat(path.join(root, shelf), { bigint: true }).catch(() => null)));
  return `${parent?.dev}:${parent?.ino}/` + children.map(child => `${child?.dev}:${child?.ino}:${child?.mtimeNs}:${child?.ctimeNs}`).join('/');
}

async function watchSkillSource(entry: Entry, root: string, shelves: string[]) {
  const watchers = entry.watchers;
  const native = platform() === 'darwin' || platform() === 'win32';
  const live = () => entry.watchers === watchers;
  const invalidate = () => {
    if (live()) entry.revision++;
  };
  const reset = () => {
    if (!live()) return;
    entry.revision++;
    closeWatchers(entry);
  };
  const listen = (folder: string, recursive: boolean, changed: (name: string | null) => void) => {
    const watcher = watch(folder, { persistent: false, recursive }, (_event, name) => {
      if (live()) changed(name);
    });
    watchers.push(watcher.on('error', reset));
  };
  const pending = new Set<string>();
  const indirect = new Set<string>();
  entry.directories = native ? undefined : { pending, indirect };
  try {
    listen(root, false, name => {
      if (!name || shelves.includes(name)) invalidate();
    });
    for (const shelf of shelves) {
      if (!live()) return;
      const folder = path.join(root, shelf);
      try {
        if (native) {
          listen(folder, true, name => {
            if (!name || /^[^/\\]+(?:[/\\]skill\.md)?$/i.test(name)) invalidate();
          });
          continue;
        }
        listen(folder, false, reset);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      const directory = await fs.opendir(folder, { bufferSize: 32 });
      for await (const child of directory) {
        if (!live()) return;
        if (!child.isDirectory() || child.name.startsWith('.')) continue;
        const source = path.join(folder, child.name);
        pending.add(source);
        listen(source, false, name => {
          if (name && !/^skill\.md$/i.test(name)) return;
          pending.add(source);
          invalidate();
        });
      }
    }
  } catch {
    if (live()) closeWatchers(entry);
  }
}

async function checkSkillLinks(state: NonNullable<Entry['directories']>) {
  const dirty = [...state.pending];
  state.pending.clear();
  for (let i = 0; i < dirty.length; i += 32) {
    await Promise.all(dirty.slice(i, i + 32).map(async folder => {
      for (const name of ['SKILL.md', 'skill.md']) {
        try {
          const meta = await fs.lstat(path.join(folder, name), { bigint: true });
          if (meta.isSymbolicLink() || (meta.isFile() && meta.nlink > 1n)) {
            state.indirect.add(folder);
            return;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          state.indirect.add(folder);
          return;
        }
      }
      state.indirect.delete(folder);
    }));
  }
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
  if (entry.stamp !== stamp) {
    entry.stamp = stamp;
    entry.revision++;
    closeWatchers(entry);
  }
  entries.delete(key);
  entries.set(key, entry);
  while (entries.size > MAX_CACHED_ROOTS) {
    const [oldRoot, oldEntry] = entries.entries().next().value!;
    discard(oldRoot, oldEntry);
  }
  const current = entry;
  if (current.loading) return structuredClone(await current.loading);
  if (current.watchers.length && !current.directories?.indirect.size && current.value && current.loadedRevision === current.revision) {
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
    if (!current.watchers.length && entries.get(key) === current) await watchSkillSource(current, root, shelves);
    let value: Projection;
    let revision: number;
    do {
      revision = current.revision;
      if (current.directories?.pending.size) await checkSkillLinks(current.directories);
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
