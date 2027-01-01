import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { GhostNotificationIndex } from '../ghostNotificationIndex.js';
import { setPathWatchBackend, type PathWatchBackend } from '../../pathWatch.js';

let root: string;
let roots: string[];
let now: number;
let index: GhostNotificationIndex;
let restoreWatch: () => void;
const watchPath = vi.fn<PathWatchBackend>();
let scans: ReturnType<typeof vi.fn<() => Promise<InstalledGhost[]>>>;
const watches: Array<{ events: EventEmitter; change: (event: string, filename: string | null) => void; close: ReturnType<typeof vi.fn> }> = [];
class TestWatcher extends EventEmitter {
  live = true;
  close = vi.fn();
  ref() { return this; }
  unref() { return this; }
}
const subscriber = {
  manifest: { id: 'listener', subscribe: { topics: ['session'] } }, enabled: true,
} as InstalledGhost;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-notification-index-'));
  roots = ['content', 'state'].map(name => { const dir = path.join(root, name); fs.mkdirSync(dir); return dir; });
  watches.length = 0;
  watchPath.mockReset().mockImplementation((...args) => {
    const events = new TestWatcher();
    watches.push({ events, close: events.close, change: args[2] });
    return events;
  });
  restoreWatch = setPathWatchBackend(watchPath);
  now = 0;
  scans = vi.fn(async () => [subscriber]);
  index = new GhostNotificationIndex({ roots: () => roots, scan: scans, now: () => now });
});

afterEach(() => {
  index.dispose();
  restoreWatch();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it('resolves unknown once and retains an empty subscriber set across focus events', async () => {
  scans.mockResolvedValue([{ ...subscriber, enabled: false }, { ...subscriber, manifest: { ...subscriber.manifest, subscribe: undefined } }]);
  await expect(index.read()).resolves.toEqual([]);
  await expect(index.read()).resolves.toEqual([]);
  expect(scans).toHaveBeenCalledOnce();
  index.invalidate();
  scans.mockResolvedValue([subscriber]);
  await expect(index.read()).resolves.toEqual([subscriber]);
  expect(scans).toHaveBeenCalledTimes(2);
});

it('shares in-flight discovery but never retains a scan racing a mutation', async () => {
  let release!: (value: InstalledGhost[]) => void;
  scans.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const first = index.read();
  const second = index.read();
  expect(scans).toHaveBeenCalledOnce();
  index.invalidate();
  scans.mockResolvedValue([]);
  await expect(index.read()).resolves.toEqual([]);
  release([subscriber]);
  await Promise.all([first, second]);
  await expect(index.read()).resolves.toEqual([]);
  expect(scans).toHaveBeenCalledTimes(2);
});

it('refreshes external receipt, marker and namespaced installation changes, not asset writes', async () => {
  await index.read();
  watches[0]!.change('change', 'listener/main.js');
  watches[1]!.change('change', 'skill-snapshots/listener/revision/SKILL.md');
  await index.read();
  expect(scans).toHaveBeenCalledOnce();
  for (const [watch, filename] of [[1, '_ns/acme/listener.json'], [0, 'listener/.disabled'], [0, '_ns/acme/new-plugin'], [0, null]] as const) {
    watches[watch]!.change('rename', filename);
    await index.read();
  }
  expect(scans).toHaveBeenCalledTimes(5);
});

it('does not reuse results while a folder is not being watched', async () => {
  await index.read();
  const folder = watches[1]!.events as TestWatcher;
  folder.live = false;
  await index.read();
  await index.read();
  expect(scans).toHaveBeenCalledTimes(3);
  folder.live = true;
  await index.read();
  await index.read();
  expect(scans).toHaveBeenCalledTimes(3);
  expect(watches).toHaveLength(2);
});

it('bounds missed watcher events and drops the index on owner/root replacement', async () => {
  await index.read();
  now = 60_001;
  await index.read();
  expect(scans).toHaveBeenCalledTimes(2);
  const old = watches[0]!;
  const replacement = path.join(root, 'next-owner');
  fs.mkdirSync(replacement);
  roots = [replacement, roots[1]!];
  scans.mockResolvedValue([]);
  await expect(index.read()).resolves.toEqual([]);
  old.events.emit('error', new Error('late old watcher failure'));
  await index.read();
  expect(scans).toHaveBeenCalledTimes(3);
  expect(old.close).toHaveBeenCalledOnce();
});

it('falls back to fresh scans after watching fails and retries discovery failures', async () => {
  await index.read();
  watches[0]!.events.emit('error', new Error('watcher lost'));
  watchPath.mockImplementation(() => { throw new Error('unsupported'); });
  scans.mockRejectedValueOnce(new Error('read failed'));
  await expect(index.read()).rejects.toThrow('read failed');
  scans.mockResolvedValue([]);
  await expect(index.read()).resolves.toEqual([]);
  await expect(index.read()).resolves.toEqual([]);
  expect(scans).toHaveBeenCalledTimes(4);
});

it('coalesces burst fs.watch invalidations into one debounce flush and cleans up timers on dispose', async () => {
  vi.useFakeTimers();
  try {
    await index.read();
    const invalidateSpy = vi.spyOn(index, 'invalidate');
    for (let i = 0; i < 50; i += 1) {
      watches[0]!.change('rename', 'listener/.disabled');
    }
    expect(invalidateSpy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(49);
    expect(invalidateSpy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(invalidateSpy).toHaveBeenCalledOnce();

    await index.read();
    expect(scans).toHaveBeenCalledTimes(2);
    invalidateSpy.mockClear();

    for (let i = 0; i < 20; i += 1) {
      watches[1]!.change('rename', '_ns/acme/listener.json');
    }
    await index.read();
    expect(invalidateSpy).toHaveBeenCalledOnce();
    expect(scans).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(200);
    expect(invalidateSpy).toHaveBeenCalledOnce();

    invalidateSpy.mockClear();
    watches[0]!.change('rename', 'listener/.disabled');
    index.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(200);
    expect(invalidateSpy).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('never caches an in-flight scan racing a debounced fs.watch event', async () => {
  vi.useFakeTimers();
  try {
    let release!: (value: InstalledGhost[]) => void;
    scans.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const first = index.read();
    watches[0]!.change('rename', 'listener/.disabled');
    release([subscriber]);
    await first;
    scans.mockResolvedValue([]);
    await expect(index.read()).resolves.toEqual([]);
    expect(scans).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('skips redundant lstatSync on hot cached reads and still detects root path changes and TTL rechecks', async () => {
  const lstatSpy = vi.spyOn(fs, 'lstatSync');
  await index.read();
  expect(lstatSpy).toHaveBeenCalledTimes(2);

  for (let i = 0; i < 20; i += 1) {
    now = 500;
    await index.read();
  }
  expect(lstatSpy).toHaveBeenCalledTimes(2);
  expect(scans).toHaveBeenCalledOnce();

  now = 2_001;
  await index.read();
  expect(lstatSpy).toHaveBeenCalledTimes(4);
  expect(scans).toHaveBeenCalledOnce();

  const replacement = path.join(root, 'switched-owner');
  fs.mkdirSync(replacement);
  roots = [replacement, roots[1]!];
  await index.read();
  expect(lstatSpy).toHaveBeenCalledTimes(6);
  expect(scans).toHaveBeenCalledTimes(2);
});
