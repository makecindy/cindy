import { EventEmitter } from 'node:events';
import { promises as fs, statSync, watch, type FSWatcher } from 'node:fs';
import os, { platform } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cachedBotSkillRuntime, disposeBotSkillRuntimeCache, invalidateBotSkillRuntime } from '../botSkillRuntimeCache';
import { projectBotSkillMounts } from '../botSkillRuntimeProjection';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn }) }));
vi.mock('node:os', async importOriginal => {
  const os = await importOriginal<typeof import('node:os')>();
  return { ...os, platform: vi.fn(os.platform) };
});
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, watch: vi.fn(fs.watch) };
});

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-skill-cache-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(platform).mockReset();
  vi.mocked(watch).mockReset();
  await disposeBotSkillRuntimeCache();
  await fs.rm(root, { recursive: true, force: true });
});
const projection = (name: string) => ({ pluginRoot: root,
  skills: [{ name, description: name, path: root, filePath: path.join(root, 'SKILL.md') }] });

it('finishes owner disposal and detaches its listener when a watcher never emits close', async () => {
  const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
  vi.mocked(watch).mockReturnValueOnce(watcher as unknown as FSWatcher);
  await cachedBotSkillRuntime(root, async () => projection('fixture'));

  vi.useFakeTimers();
  try {
    const finished = vi.fn();
    const disposal = disposeBotSkillRuntimeCache().then(finished);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(finished).toHaveBeenCalledWith(1);
    expect(watcher.close).toHaveBeenCalledOnce();
    expect(watcher.listenerCount('close')).toBe(0);
    expect(warn.mock.calls).toEqual([['Timed out waiting for companion Skill watchers to close']]);
    await disposal;
  } finally {
    watcher.emit('close');
    vi.useRealTimers();
  }
});

it('keeps query artifacts separate from runtime mounts and invalidates both on a Skill write', async () => {
  const catalog = path.join(root, 'query-catalog.jsonl');
  const runtime = vi.fn(async () => projection('runtime'));
  const query = vi.fn(async () => {
    await fs.writeFile(catalog, 'fixture');
    return { pluginRoot: root, skills: [], artifacts: [catalog] };
  });
  for (let turn = 0; turn < 2; turn++) {
    expect((await cachedBotSkillRuntime(root, runtime)).skills[0].name).toBe('runtime');
    expect((await cachedBotSkillRuntime(root, query, 'query')).artifacts).toEqual([catalog]);
  }
  expect(runtime).toHaveBeenCalledTimes(1); expect(query).toHaveBeenCalledTimes(1);
  invalidateBotSkillRuntime(root);
  await cachedBotSkillRuntime(root, runtime);
  await cachedBotSkillRuntime(root, query, 'query');
  expect(runtime).toHaveBeenCalledTimes(2); expect(query).toHaveBeenCalledTimes(2);
});

it.each(['runtime', 'query'] as const)('keeps observing in-place edits after a Skill file is atomically replaced (%s)', async kind => {
  const shelf = path.join(root, 'skills');
  const directory = path.join(shelf, 'report');
  const skill = path.join(directory, 'SKILL.md');
  const replacement = path.join(directory, '.editor-save');
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(skill, 'Original');
  const shelfBefore = await fs.stat(shelf, { bigint: true });
  const watchers = new Map<bigint, EventEmitter>();
  const notify = (inode: bigint) => watchers.get(inode)?.emit('change', 'change', path.join('report', 'SKILL.md'));
  const build = vi.fn(async () => projection(await fs.readFile(skill, 'utf8')));
  const collect = () => cachedBotSkillRuntime(root, build, kind);

  if (kind === 'query') await fs.mkdir(path.join(root, 'disabled-skills'));
  vi.mocked(platform).mockReturnValue('linux');
  vi.mocked(watch).mockImplementation((...args: unknown[]) => {
    const [target, , listener] = args;
    const watcher = new EventEmitter();
    const inode = String(target) === shelf ? statSync(skill, { bigint: true }).ino : undefined;
    if (inode !== undefined && typeof listener === 'function') {
      watcher.on('change', (...event: unknown[]) => listener(...event));
      watchers.set(inode, watcher);
    }
    return Object.assign(watcher, { close() {
      if (inode !== undefined && watchers.get(inode) === watcher) watchers.delete(inode);
      watcher.emit('close');
    } }) as unknown as FSWatcher;
  });
  expect((await collect()).skills[0].description).toBe('Original');
  const removedInode = (await fs.stat(skill, { bigint: true })).ino;
  const retired = watchers.get(removedInode)!;
  await fs.writeFile(replacement, 'Atomically saved');
  const replacementInode = (await fs.stat(replacement, { bigint: true })).ino;
  expect(replacementInode).not.toBe(removedInode);
  await fs.rename(replacement, skill);
  expect(notify(removedInode)).toBe(true);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  build.mockImplementationOnce(async () => {
    started.resolve();
    await release.promise;
    return projection(await fs.readFile(skill, 'utf8'));
  });
  const rebuilding = collect();
  await started.promise;
  const overlapping = collect();
  try {
    retired.emit('change', 'change', path.join('report', 'SKILL.md'));
    retired.emit('error', new Error('late error from the replaced watcher'));
  } finally {
    release.resolve();
  }
  expect((await Promise.all([rebuilding, overlapping])).map(value => value.skills[0].description))
    .toEqual(['Atomically saved', 'Atomically saved']);
  expect((await collect()).skills[0].description).toBe('Atomically saved');
  expect(build).toHaveBeenCalledTimes(2);

  await fs.writeFile(skill, 'Hand edited');
  notify(replacementInode);
  const shelfAfter = await fs.stat(shelf, { bigint: true });
  expect([shelfAfter.ino, shelfAfter.mtimeNs, shelfAfter.ctimeNs])
    .toEqual([shelfBefore.ino, shelfBefore.mtimeNs, shelfBefore.ctimeNs]);
  expect((await collect()).skills[0].description).toBe('Hand edited');
  expect((await collect()).skills[0].description).toBe('Hand edited');
  expect(build).toHaveBeenCalledTimes(3);
});

it('shares concurrent hydration work and reconciles mutations during the read', async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let version = 'old';
  const build = vi.fn(async () => {
    const captured = version;
    if (captured === 'old') await held;
    return projection(captured);
  });
  const first = cachedBotSkillRuntime(root, build);
  await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(1));
  const second = cachedBotSkillRuntime(root, build);
  const third = cachedBotSkillRuntime(root, build);
  version = 'new';
  invalidateBotSkillRuntime(root);
  release();
  const results = await Promise.all([first, second, third]);
  expect(results.map(item => item.skills[0].name)).toEqual(['new', 'new', 'new']);
  expect(build).toHaveBeenCalledTimes(2);
  results[0].skills[0].name = 'caller edit';
  expect(results[1].skills[0].name).toBe('new');
  expect((await cachedBotSkillRuntime(root, build)).skills[0].name).toBe('new');
  expect(build).toHaveBeenCalledTimes(2);
});

it('retries failed catalog builds and never caches an unwatchable source', async () => {
  const build = vi.fn().mockRejectedValueOnce(new Error('fixture write failure')).mockResolvedValue(projection('retry'));
  await expect(cachedBotSkillRuntime(root, build)).rejects.toThrow('fixture write failure');
  expect((await cachedBotSkillRuntime(root, build)).skills[0].name).toBe('retry');
  expect(build).toHaveBeenCalledTimes(2);
  const missing = path.join(root, 'missing');
  const uncached = vi.fn(async () => ({ pluginRoot: missing, skills: [] }));
  await cachedBotSkillRuntime(missing, uncached);
  await cachedBotSkillRuntime(missing, uncached);
  expect(uncached).toHaveBeenCalledTimes(2);
});

it.each([false, true])('serializes catalog writers after eviction, including failed predecessors (%s)', async (failOld) => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const events: string[] = [];
  const item = (slug: string) => ({ slug, name: slug, description: 'Fixture', updatedAt: '',
    dirPath: path.join(root, 'skills', slug), filePath: path.join(root, 'skills', slug, 'SKILL.md'),
    frontmatterBytes: 20_000, bodyStartLine: 5 });
  const oldBuild = vi.fn(async () => {
    async function* oldSnapshot() {
      yield item('before');
      events.push('old-reading');
      await held;
      if (failOld) throw new Error('old build failed');
    }
    try { return await projectBotSkillMounts(root, oldSnapshot()); }
    finally { events.push('old-finished'); }
  });
  const first = cachedBotSkillRuntime(root, oldBuild).then(value => ({ value }), error => ({ error }));
  let second: ReturnType<typeof cachedBotSkillRuntime> | undefined;
  try {
    await vi.waitFor(() => expect(events).toEqual(['old-reading']));
    await Promise.all(Array.from({ length: 33 }, async (_, index) => {
      const other = path.join(root, `other-${index}`);
      await fs.mkdir(other);
      return cachedBotSkillRuntime(other, async () => ({ pluginRoot: other, skills: [] }));
    }));
    const replacement = vi.fn(async () => {
      events.push('new-reading');
      return projectBotSkillMounts(root, [item('before'), item('added')]);
    });
    const stats = vi.spyOn(fs, 'stat');
    second = cachedBotSkillRuntime(root, replacement);
    await vi.waitFor(() => expect(stats.mock.calls.some(([file]) => file === root)).toBe(true));
    await Promise.allSettled(stats.mock.results.map(result => result.value));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(replacement).not.toHaveBeenCalled();
    release();
    await second;
    const outcome = await first;
    if (failOld) expect(outcome).toMatchObject({ error: new Error('old build failed') });
    else expect(outcome).toHaveProperty('value');
    expect(events).toEqual(['old-reading', 'old-finished', 'new-reading']);
    const catalog = path.join(root, '.runtime-skills', 'catalog.jsonl');
    expect((await fs.readFile(catalog, 'utf8')).trim().split('\n').map(line => JSON.parse(line).slug))
      .toEqual(['before', 'added']);
    expect((await fs.readdir(path.dirname(catalog))).some(file => file.endsWith('.tmp'))).toBe(false);
    await cachedBotSkillRuntime(root, replacement);
    expect(replacement).toHaveBeenCalledTimes(1);
    invalidateBotSkillRuntime(root);
    await cachedBotSkillRuntime(root, replacement);
    expect(replacement).toHaveBeenCalledTimes(2);
  } finally {
    release();
    await Promise.allSettled([first, ...(second ? [second] : [])]);
  }
});

it('rejoins the active entry when evicted during a cached artifact check', async () => {
  const pluginRoot = path.join(root, '.runtime-skills');
  await fs.mkdir(pluginRoot);
  await fs.mkdir(path.join(pluginRoot, '.claude-plugin'));
  await fs.writeFile(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), '{"name":"fixture"}');
  const catalog = path.join(pluginRoot, 'catalog.jsonl');
  const filePath = path.join(pluginRoot, 'SKILL.md');
  await fs.writeFile(filePath, 'Fixture');
  const build = (name: string) => async () => {
    await fs.writeFile(catalog, name);
    return { pluginRoot, skills: [{ name, description: name, path: pluginRoot, filePath }] };
  };
  const initial = vi.fn(build('old'));
  await cachedBotSkillRuntime(root, initial);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const access = fs.access;
  const checks = vi.spyOn(fs, 'access').mockImplementationOnce(async (...args) => {
    await held;
    return access(...args);
  });
  const warm = cachedBotSkillRuntime(root, initial);
  try {
    await vi.waitFor(() => expect(checks).toHaveBeenCalled());
    await Promise.all(Array.from({ length: 33 }, async (_, index) => {
      const other = path.join(root, `other-${index}`);
      await fs.mkdir(other);
      await cachedBotSkillRuntime(other, async () => ({ pluginRoot: other, skills: [] }));
    }));
    const replacement = vi.fn(build('new'));
    await cachedBotSkillRuntime(root, replacement);
    release();
    expect((await warm).skills[0].name).toBe('new');
    expect(await fs.readFile(catalog, 'utf8')).toBe('new');
    expect(initial).toHaveBeenCalledTimes(1);
    expect(replacement).toHaveBeenCalledTimes(1);
  } finally {
    release();
    await warm;
  }
});

it.each(['runtime', 'query'] as const)('retains the directory watches across repeated saves on a non-native shelf (%s)', async kind => {
  const shelf = path.join(root, kind === 'runtime' ? 'skills' : 'disabled-skills');
  const directory = path.join(shelf, 'report');
  const file = path.join(directory, 'skill.md');
  const editor = path.join(directory, 'editor.tmp');
  await fs.mkdir(directory, { recursive: true });
  if (kind === 'query') await fs.mkdir(path.join(root, 'skills'));
  await fs.mkdir(path.join(shelf, '.draft'));
  await fs.mkdir(path.join(shelf, 'empty'));
  await fs.writeFile(file, 'First');
  const live = new Map<string, EventEmitter>();
  const build = vi.fn(async () => projection(await fs.readFile(file, 'utf8')));
  const read = async () => (await cachedBotSkillRuntime(root, build, kind)).skills[0].description;
  const fakeWatch = vi.mocked(watch);
  vi.mocked(platform).mockReturnValue('linux');
  fakeWatch.mockImplementation((...args: unknown[]) => {
    const [target, , listener] = args;
    const key = String(target);
    const emitter = new EventEmitter();
    if (typeof listener === 'function') emitter.on('change', (...event: unknown[]) => listener(...event));
    live.set(key, emitter);
    return Object.assign(emitter, { close() {
      if (live.get(key) === emitter) live.delete(key);
      emitter.emit('close');
    } }) as unknown as FSWatcher;
  });
  try {
    expect(await read()).toBe('First');
    const initial = fakeWatch.mock.calls.length;
    const notify = () => live.get(directory)?.emit('change', 'change', 'skill.md')
      || live.get(shelf)?.emit('change', 'change', path.join('report', 'skill.md'));
    await fs.writeFile(editor, 'Second');
    await fs.rename(editor, file);
    expect(notify()).toBe(true);
    expect(await read()).toBe('Second');
    await fs.writeFile(file, 'Third');
    expect(notify()).toBe(true);
    expect(await read()).toBe('Third');
    expect(await read()).toBe('Third');
    expect(build).toHaveBeenCalledTimes(3);
    expect(fakeWatch.mock.calls.length).toBe(initial);
    expect(live.has(path.join(shelf, 'empty'))).toBe(true);
    expect(live.has(path.join(shelf, '.draft'))).toBe(false);
    live.get(directory)!.emit('change', 'rename', 'notes.txt');
    expect(await read()).toBe('Third');
    expect(build).toHaveBeenCalledTimes(3);
    const old = live.get(directory)!;
    await fs.rename(directory, path.join(shelf, '.previous'));
    await fs.mkdir(directory);
    await fs.writeFile(file, 'New directory');
    live.get(shelf)!.emit('change', 'rename', 'report');
    expect(await read()).toBe('New directory');
    expect(live.get(directory)).not.toBe(old);
    old.emit('error', new Error('retired'));
    await fs.writeFile(file, 'Fourth');
    expect(live.get(directory)!.emit('change', 'change', 'skill.md')).toBe(true);
    expect(await read()).toBe('Fourth');
    expect(build).toHaveBeenCalledTimes(5);
    const remaining = live.size;
    expect(await disposeBotSkillRuntimeCache()).toBe(remaining);
    expect(live.size).toBe(0);
  } finally {
    fakeWatch.mockReset();
    vi.mocked(platform).mockReset();
  }
});

it('does not reuse unobserved changes through a linked Skill file', async () => {
  const directory = path.join(root, 'skills', 'linked');
  const target = path.join(root, 'external');
  const file = path.join(directory, 'SKILL.md');
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(target, 'Initial');
  await fs.link(target, file);
  const build = vi.fn(async () => projection(await fs.readFile(file, 'utf8')));
  const read = async () => (await cachedBotSkillRuntime(root, build)).skills[0].description;
  vi.mocked(platform).mockReturnValue('linux');
  vi.mocked(watch).mockImplementation(() => {
    const emitter = new EventEmitter();
    return Object.assign(emitter, { close() { emitter.emit('close'); } }) as unknown as FSWatcher;
  });
  try {
    expect(await read()).toBe('Initial');
    await fs.writeFile(target, 'Changed through the other name');
    expect(await read()).toBe('Changed through the other name');
  } finally {
    vi.mocked(watch).mockReset();
    vi.mocked(platform).mockReset();
  }
});
it('keeps reading the source when the first watched Skill disappears during shelf enumeration', async () => {
  const shelf = path.join(root, 'skills');
  await fs.mkdir(path.join(shelf, 'draft'), { recursive: true });
  await fs.mkdir(path.join(shelf, 'active'));
  const failed = vi.fn();
  let name = 'Original';
  const read = async () => (await cachedBotSkillRuntime(root, async () => projection(name))).skills[0].description;
  vi.mocked(platform).mockReturnValue('linux');
  vi.mocked(watch).mockImplementation((...args: unknown[]) => {
    if (path.dirname(String(args[0])) === shelf) {
      failed();
      throw Object.assign(new Error('Skill renamed'), { code: 'ENOENT' });
    }
    const watcher = new EventEmitter();
    return Object.assign(watcher, { close() { watcher.emit('close'); } }) as unknown as FSWatcher;
  });
  expect(await read()).toBe('Original');
  expect(failed).toHaveBeenCalledOnce();
  name = 'New content';
  expect(await read()).toBe('New content');
  expect(failed).toHaveBeenCalledTimes(2);
  expect(await disposeBotSkillRuntimeCache()).toBe(0);
});
