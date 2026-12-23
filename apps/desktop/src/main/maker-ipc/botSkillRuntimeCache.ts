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
type SkillDirectories = {
  pending: Set<string>;
  indirect: Set<string>;
  files: Map<string, { inode?: string; watcher: FSWatcher }>;
  watchFile: (folder: string, file: string, inode: string) => void;
};
type Entry = {
  revision: number;
  loadedRevision: number;
  stamp: string;
  watchers: FSWatcher[];
  directories?: SkillDirectories;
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

function openWatchers(entry: Entry): FSWatcher[] {
  return [...entry.watchers, ...[...(entry.directories?.files.values() ?? [])].map(file => file.watcher)];
}

function closeWatchers(entry: Entry) {
  const watchers = openWatchers(entry);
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
    for (const watcher of openWatchers(entry)) {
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
  const files: SkillDirectories['files'] = new Map();
  const watchFile = (folder: string, file: string, inode: string) => {
    const previous = files.get(file);
    if (previous?.inode === inode) return;
    const watcher = watch(file, { persistent: false }, event => {
      const current = files.get(file);
      if (current?.watcher !== watcher) return;
      if (event === 'rename') current.inode = undefined;
      pending.add(folder);
      invalidate();
    });
    files.set(file, { inode, watcher: watcher.on('error', () => {
      if (files.get(file)?.watcher === watcher) reset();
    }) });
    previous?.watcher.close();
  };
  entry.directories = native ? undefined : { pending, indirect, files, watchFile };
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
        try {
          listen(source, false, name => {
            if (name && !/^skill\.md$/i.test(name)) return;
            pending.add(source);
            invalidate();
          });
          pending.add(source);
        } catch (error) {
          if (!['ENOSPC', 'EMFILE'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          indirect.add(source);
        }
      }
    }
  } catch {
    if (live()) closeWatchers(entry);
  }
}

async function checkSkillLinks(entry: Entry, state: SkillDirectories) {
  const dirty = [...state.pending];
  state.pending.clear();
  const unwatch = (file: string) => {
    const watched = state.files.get(file);
    state.files.delete(file);
    watched?.watcher.close();
  };
  for (let i = 0; i < dirty.length; i += 32) {
    await Promise.all(dirty.slice(i, i + 32).map(async folder => {
      let indirect = false;
      let watched = '';
      for (const name of ['SKILL.md', 'skill.md']) {
        const file = path.join(folder, name);
        try {
          const meta = await fs.lstat(file, { bigint: true });
          if (entry.directories !== state) return;
          if (meta.isSymbolicLink() || (meta.isFile() && meta.nlink > 1n)) indirect = true;
          const inode = `${meta.dev}:${meta.ino}`;
          if (meta.isFile() && inode !== watched) {
            watched = inode;
            state.watchFile(folder, file, inode);
          } else unwatch(file);
        } catch (error) {
          if (entry.directories !== state) return;
          unwatch(file);
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') indirect = true;
        }
      }
      if (indirect) state.indirect.add(folder);
      else state.indirect.delete(folder);
    }));
    if (entry.directories !== state) return;
  }
}

export async function cachedBotSkillRuntime(root: string, build: () => Promise<Projection>, kind: 'runtime' | 'query' = 'runtime', activeShelf = 'skills'): Promise<Projection> {
  root = path.resolve(root);
  const releaseStart = releaseSequence;
  if (await isUnderReleasingDir(root)) return structuredClone(await build());
  const key = kind === 'runtime' ? root : `${root}\0query`;
  const shelves = kind === 'runtime' ? [activeShelf] : [activeShelf, 'disabled-skills'];
  const stamp = await sourceStamp(root, shelves);
  if (await isReleasedFor(root, releaseStart)) {
    return structuredClone(await build());
  }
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
    if (!current.watchers.length && entries.get(key) === current) {
      if (await isReleasedFor(root, releaseStart)) {
        discard(key, current);
      } else if (entries.get(key) === current) {
        await watchSkillSource(current, root, shelves);
        if (entries.get(key) !== current || await isReleasedFor(root, releaseStart)) {
          discard(key, current);
        }
      }
    }
    let value: Projection;
    let revision: number;
    do {
      revision = current.revision;
      if (current.directories?.pending.size) await checkSkillLinks(current, current.directories);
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

type ReleaseScope = { raw: string; canonical: string };
const activeReleases = new Set<ReleaseScope>();
const recentReleases: Array<{ sequence: number; scope: ReleaseScope }> = [];
let releaseSequence = 0;

function normalizeForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function canonicalizeForCompare(target: string): Promise<string> {
  let current = path.resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = await fs.realpath(current);
      const full = tail.length ? path.join(real, ...tail.reverse()) : real;
      return process.platform === 'win32' ? full.toLowerCase() : full;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return normalizeForCompare(target);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

async function captureReleaseScope(dir: string): Promise<ReleaseScope> {
  return { raw: normalizeForCompare(dir), canonical: await canonicalizeForCompare(dir) };
}

function isSameOrInside(candidate: string, base: string): boolean {
  const rel = path.relative(base, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

async function matchesReleaseScope(root: string, scope: ReleaseScope): Promise<boolean> {
  const raw = normalizeForCompare(root);
  if (isSameOrInside(raw, scope.raw)) return true;
  return isSameOrInside(await canonicalizeForCompare(root), scope.canonical);
}

async function isUnderReleasingDir(root: string): Promise<boolean> {
  for (const scope of activeReleases) {
    if (await matchesReleaseScope(root, scope)) return true;
  }
  return false;
}

async function wasReleasedSince(root: string, since: number): Promise<boolean> {
  if (since === releaseSequence) return false;
  for (const item of recentReleases) {
    if (item.sequence > since && await matchesReleaseScope(root, item.scope)) return true;
  }
  return false;
}

async function isReleasedFor(root: string, since: number): Promise<boolean> {
  return await isUnderReleasingDir(root) || await wasReleasedSince(root, since);
}

function entryRootPath(key: string): string {
  return key.endsWith('\0query') ? key.slice(0, -6) : key;
}

async function releaseEntriesForScope(scope: ReleaseScope): Promise<void> {
  releaseSequence += 1;
  recentReleases.push({ sequence: releaseSequence, scope });
  if (recentReleases.length > MAX_CACHED_ROOTS) recentReleases.splice(0, recentReleases.length - MAX_CACHED_ROOTS);
  const closures: Promise<boolean>[] = [];
  for (const [key, entry] of [...entries]) {
    if (!(await matchesReleaseScope(entryRootPath(key), scope))) continue;
    if (entries.get(key) !== entry) continue;
    for (const watcher of openWatchers(entry)) closures.push(waitForWatcherClose(watcher));
    discard(key, entry);
  }
  const closed = await Promise.all(closures);
  if (closed.includes(false)) log.warn('Timed out waiting for companion Skill watchers to close');
}

export async function withBotSkillRuntimeReleased<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const scope = await captureReleaseScope(dir);
  activeReleases.add(scope);
  try {
    await releaseEntriesForScope(scope);
    return await work();
  } finally {
    activeReleases.delete(scope);
  }
}
