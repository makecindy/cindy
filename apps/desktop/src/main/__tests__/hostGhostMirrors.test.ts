/*
 * 测试价值
 * - 生产入口与可观察结果：registerHostGhostMirrors（host-ghost-mirrors.ts）；验证全部 6 条
 *   S:mirror 同步通道的同步返回值、不可信来源静默空回退、账号切换清空/丢弃在途旧快照，
 *   以及 SSE 实时推送与并发全量 refresh 交错时的按切片版本防回退不变量。
 * - Bug／规则依据：docs/host/channel-coverage.md S·镜像设计（Host 经事件流推送、窗口同步回答缓存）
 *   及 client-mode-account-switch.md §8.6 换号清缓存隔离。
 * - 现有覆盖缺口：新模块，此前 6 条 S:mirror 通道在客户端模式下均未覆盖。
 * - 最小失败输入：不可信 frame 读 recommendations/unread 泄露内容；换号前已发出的 /api/ghosts/mirrors
 *   晚到覆盖新账号缓存；refresh 在途期间收到 ghosts:badge / ghosts:workdir-prefs-changed 推送，
 *   旧 refresh 返回后倒灌旧值。
 * - tier：unit（纯内存假 HostClient 与假 ipcMain，无网络无窗口）。
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { IpcMainEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';

import type { HostClient } from '../host-delegation.js';
import { deliverHostPluginPush } from '../hostPluginPushDelivery.js';
import {
  HOST_GHOST_MIRROR_CHANNELS,
  HOST_GHOST_MIRROR_WRITERS,
  registerHostGhostMirrors,
  selectHostGhostMirrors,
  type HostGhostMirrorRegistration,
  type HostGhostMirrorsSnapshot,
} from '../host-ghost-mirrors.js';

const ALL_MIRRORS: readonly HostGhostMirrorRegistration[] = [
  { channel: 'ghosts:recommendations' },
  { channel: 'ghosts:recent-usage' },
  { channel: 'ghosts:unread' },
  { channel: 'ghosts:builtin-status' },
  { channel: 'ghosts:workdir-prefs' },
  { channel: 'ghosts:errand-prefs' },
];

function createFakeIpc() {
  const listeners = new Map<string, (event: IpcMainEvent, ...args: unknown[]) => void>();
  return {
    ipcMain: {
      on(channel: string, listener: (event: IpcMainEvent, ...args: unknown[]) => void) {
        listeners.set(channel, listener);
      },
      removeAllListeners(channel: string) {
        listeners.delete(channel);
      },
    },
    sendSync(channel: string, trusted: boolean, ...args: unknown[]): unknown {
      const listener = listeners.get(channel);
      if (!listener) throw new Error(`missing listener for ${channel}`);
      const event = { returnValue: undefined, __trusted: trusted } as unknown as IpcMainEvent;
      listener(event, ...args);
      return event.returnValue;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const ownerA = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
const ownerB = { dataOwnerId: 'owner-b', ownerGeneration: 2 };

describe('host ghost sync mirrors', () => {
  it('hydrates all 6 S:mirror channels, normalizes workdir keys, and gates trusted-only mirrors', async () => {
    const snapshot: HostGhostMirrorsSnapshot = {
      ownerStamp: ownerA,
      recommendations: {
        ownerId: 'owner-a',
        sources: [{ ghostId: 'helper', name: 'Helper', enabled: true, items: [] }],
        recentIds: ['helper'],
        newlyInstalledId: 'helper',
      },
      recentUsage: { ids: ['helper', 'alpha'] },
      unread: { entries: [{ ghostId: 'helper', summary: 'New mail', at: 500 }] },
      builtinStatus: {
        builtinIds: ['cindy-github'],
        enterpriseIds: ['xd-feishu'],
        restorable: [{
          id: 'cindy-github',
          name: 'GitHub',
          description: 'desc',
          version: '1.0.0',
          tier: 'builtin',
          manifest: { schemaVersion: 3, id: 'cindy-github', name: 'GitHub', version: '1.0.0', entry: 'main.js', slots: [] } as never,
        }],
      },
      workdirPrefs: {
        disabledByWorkdir: { '/Users/dash/repo': ['helper'], 'c:\\work\\proj': ['alpha'] },
      },
      errandPrefs: {
        byGhostId: { helper: { permissionMode: 'auto', model: 'gpt-5' } },
        auxiliaryModelLabel: 'Fast Model',
      },
    };
    const request = vi.fn(async () => snapshot);
    const client: HostClient = { request };
    const ipc = createFakeIpc();
    const mirrors = registerHostGhostMirrors({
      client,
      readOwner: () => ownerA,
      isTrusted: (event) => Boolean((event as unknown as { __trusted?: boolean }).__trusted),
      mirrors: ALL_MIRRORS,
      ipcMain: ipc.ipcMain,
    });

    await mirrors.ready;
    expect(request).toHaveBeenCalledWith('/api/ghosts/mirrors');

    // Trusted reads return hydrated mirror slices.
    expect(ipc.sendSync('ghosts:recommendations', true)).toEqual(snapshot.recommendations);
    expect(ipc.sendSync('ghosts:recent-usage', true)).toEqual({ ids: ['helper', 'alpha'] });
    expect(ipc.sendSync('ghosts:unread', true)).toEqual({
      entries: [{ ghostId: 'helper', summary: 'New mail', at: 500 }],
    });
    expect(ipc.sendSync('ghosts:builtin-status', true)).toEqual(snapshot.builtinStatus);
    expect(ipc.sendSync('ghosts:workdir-prefs', true, '/Users/dash/repo/')).toEqual({
      disabled: ['helper'],
      workdirKey: '/Users/dash/repo',
    });
    expect(ipc.sendSync('ghosts:workdir-prefs', true, 'C:\\Work\\Proj\\')).toEqual({
      disabled: ['alpha'],
      workdirKey: 'c:\\work\\proj',
    });
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'helper')).toEqual({
      config: { permissionMode: 'auto', model: 'gpt-5' },
      auxiliaryModelLabel: 'Fast Model',
      ready: true,
    });
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'unknown')).toEqual({
      config: {},
      auxiliaryModelLabel: 'Fast Model',
      ready: true,
    });

    // Untrusted renderer receives empty fallback on private content mirrors without throwing.
    expect(ipc.sendSync('ghosts:recommendations', false)).toEqual({
      ownerId: null,
      sources: [],
      recentIds: [],
      newlyInstalledId: null,
    });
    expect(ipc.sendSync('ghosts:unread', false)).toEqual({ entries: [] });
  });

  it('drops in-flight refresh responses from a previous account after updating the owner and broadcasts only current owner snapshots', async () => {
    const first = deferred<HostGhostMirrorsSnapshot>();
    const second = deferred<HostGhostMirrorsSnapshot>();
    const third = deferred<HostGhostMirrorsSnapshot>();
    const calls = [first.promise, second.promise, third.promise];
    const client: HostClient = {
      request: vi.fn(() => calls.shift()!),
    };
    const ipc = createFakeIpc();
    let owner = ownerA;
    const broadcasts: Array<{ unreadEntries?: unknown[]; recentIds?: string[] }> = [];
    const mirrors = registerHostGhostMirrors({
      client,
      readOwner: () => owner,
      isTrusted: () => true,
      mirrors: ALL_MIRRORS,
      onBroadcast: (state) => broadcasts.push(state),
      ipcMain: ipc.ipcMain,
    });

    // Account switch clears immediately before account A's fetch returns.
    owner = ownerB;
    expect(mirrors.updateOwner(owner)).toBe(true);
    expect(broadcasts).toEqual([{ unreadEntries: [], recentIds: [] }]);
    first.resolve({
      ownerStamp: ownerA,
      recommendations: { ownerId: 'owner-a', sources: [], recentIds: ['secret-a'], newlyInstalledId: 'secret-a' },
      recentUsage: { ids: ['secret-a'] },
      unread: { entries: [{ ghostId: 'secret-a', summary: 'Private A', at: 999 }] },
      builtinStatus: { builtinIds: ['a'], enterpriseIds: [], restorable: [] },
      workdirPrefs: { disabledByWorkdir: { '/a': ['secret-a'] } },
      errandPrefs: { byGhostId: { 'secret-a': { permissionMode: 'auto' } }, auxiliaryModelLabel: 'Model A' },
    });
    await mirrors.ready;

    // Account A's stale snapshot must never bleed through or broadcast after updating the owner.
    expect(ipc.sendSync('ghosts:unread', true)).toEqual({ entries: [] });
    expect(ipc.sendSync('ghosts:recent-usage', true)).toEqual({ ids: [] });
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'secret-a')).toEqual({
      config: {},
      auxiliaryModelLabel: null,
      ready: false,
    });
    expect(broadcasts).toHaveLength(1);

    // Account B's broadcast-enabled refresh populates cleanly and notifies mounted windows.
    const refreshB = mirrors.refresh({ broadcast: true });
    second.resolve({
      ownerStamp: ownerB,
      recentUsage: { ids: ['plugin-b'] },
      unread: { entries: [{ ghostId: 'plugin-b', summary: 'Hello B', at: 1000 }] },
      errandPrefs: { byGhostId: {}, auxiliaryModelLabel: 'Model B' },
    });
    await refreshB;
    expect(ipc.sendSync('ghosts:unread', true)).toEqual({
      entries: [{ ghostId: 'plugin-b', summary: 'Hello B', at: 1000 }],
    });
    expect(ipc.sendSync('ghosts:recent-usage', true)).toEqual({ ids: ['plugin-b'] });
    expect(broadcasts).toEqual([
      { unreadEntries: [], recentIds: [] },
      { unreadEntries: [{ ghostId: 'plugin-b', summary: 'Hello B', at: 1000 }], recentIds: ['plugin-b'] },
    ]);

    // Plain background refresh (without broadcast: true) refreshes cache silently without rebroadcasting.
    const quietRefresh = mirrors.refresh();
    third.resolve({
      ownerStamp: ownerB,
      recentUsage: { ids: ['plugin-b'] },
      unread: { entries: [{ ghostId: 'plugin-b', summary: 'Hello B', at: 1000 }] },
    });
    await quietRefresh;
    expect(broadcasts).toHaveLength(2);
  });

  it('prevents an older in-flight refresh from clobbering newer live SSE pushes while still populating untouched slices', async () => {
    const initial = deferred<HostGhostMirrorsSnapshot>();
    const client: HostClient = {
      request: vi.fn(() => initial.promise),
    };
    const ipc = createFakeIpc();
    const mirrors = registerHostGhostMirrors({
      client,
      readOwner: () => ownerA,
      isTrusted: () => true,
      mirrors: ALL_MIRRORS,
      ipcMain: ipc.ipcMain,
    });

    // Live pushes arrive while initial snapshot fetch is still in flight.
    mirrors.applyPush('ghosts:recent-usage-changed', { ids: ['newer-plugin'] }, ownerA);
    mirrors.applyPush('ghosts:badge', { ghostId: 'newer-plugin', unread: true, summary: 'Live', at: 2000 }, ownerA);
    mirrors.applyPush('ghosts:workdir-prefs-changed', { workdirKey: '/proj/', disabled: ['disabled-new'] }, ownerA);
    mirrors.applyPush('ghosts:errand-prefs-changed', {
      ghostId: 'newer-plugin',
      config: { permissionMode: 'bypassPermissions' },
      auxiliaryModelLabel: 'Live Aux',
    }, ownerA);

    // Stale initial snapshot resolves afterwards.
    initial.resolve({
      ownerStamp: ownerA,
      recentUsage: { ids: ['stale-plugin'] },
      unread: { entries: [{ ghostId: 'stale-plugin', summary: 'Stale', at: 100 }] },
      builtinStatus: { builtinIds: ['builtin-from-refresh'], enterpriseIds: [], restorable: [] },
      workdirPrefs: { disabledByWorkdir: { '/proj': ['disabled-stale'], '/other': ['other-plugin'] } },
      errandPrefs: { byGhostId: { 'newer-plugin': { permissionMode: 'ask' }, 'other-plugin': { permissionMode: 'auto' } }, auxiliaryModelLabel: 'Stale Aux' },
    });
    await mirrors.ready;

    // Pushed slices retain live state.
    expect(ipc.sendSync('ghosts:recent-usage', true)).toEqual({ ids: ['newer-plugin'] });
    expect(ipc.sendSync('ghosts:unread', true)).toEqual({
      entries: [{ ghostId: 'newer-plugin', summary: 'Live', at: 2000 }, { ghostId: 'stale-plugin', summary: 'Stale', at: 100 }],
    });
    expect(ipc.sendSync('ghosts:workdir-prefs', true, '/proj')).toEqual({
      disabled: ['disabled-new'],
      workdirKey: '/proj',
    });
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'newer-plugin')).toEqual({
      config: { permissionMode: 'bypassPermissions' },
      auxiliaryModelLabel: 'Live Aux',
      ready: true,
    });
    expect(ipc.sendSync('ghosts:workdir-prefs', true, '/other')).toMatchObject({ disabled: ['other-plugin'] });
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'other-plugin')).toMatchObject({ config: { permissionMode: 'auto' } });
    // Untouched slice still hydrated from the initial refresh.
    expect(ipc.sendSync('ghosts:builtin-status', true)).toEqual({
      builtinIds: ['builtin-from-refresh'],
      enterpriseIds: [],
      restorable: [],
    });

    // Clearing a badge via SSE push removes it immediately.
    mirrors.applyPush('ghosts:badge', { ghostId: 'newer-plugin', unread: false }, ownerA);
    expect(ipc.sendSync('ghosts:unread', true)).toEqual({
      entries: [{ ghostId: 'stale-plugin', summary: 'Stale', at: 100 }],
    });
  });

  it('keeps newer refreshes, full pushes and keyed deletions when reads resolve in reverse order', async () => {
    const first = deferred<HostGhostMirrorsSnapshot>();
    const second = deferred<HostGhostMirrorsSnapshot>();
    const pending = [first, second];
    const ipc = createFakeIpc();
    const mirrors = registerHostGhostMirrors({
      client: { request: () => pending.shift()!.promise }, readOwner: () => ownerA,
      isTrusted: () => true, mirrors: ALL_MIRRORS, ipcMain: ipc.ipcMain,
    });
    const newer = mirrors.refresh();
    mirrors.applyPush('ghosts:unread-snapshot', { entries: [{ ghostId: 'live', at: 5 }] }, ownerA);
    mirrors.applyPush('ghosts:workdir-prefs-changed', { workdirKey: '/deleted', disabled: [] }, ownerA);
    mirrors.applyPush('ghosts:errand-prefs-changed', { ghostId: 'deleted', config: {} }, ownerA);
    second.resolve({ ownerStamp: ownerA, recentUsage: { ids: ['new'] }, unread: { entries: [] },
      workdirPrefs: { disabledByWorkdir: { '/deleted': ['plugin'], '/other': ['fresh'] } },
      errandPrefs: { byGhostId: { deleted: { permissionMode: 'auto' } } } });
    await newer;
    first.resolve({ ownerStamp: ownerA, recentUsage: { ids: ['old'] },
      workdirPrefs: { disabledByWorkdir: { '/other': ['old'] } } });
    await mirrors.ready;
    expect(ipc.sendSync('ghosts:recent-usage', true)).toEqual({ ids: ['new'] });
    expect(ipc.sendSync('ghosts:unread', true)).toEqual({ entries: [{ ghostId: 'live', at: 5 }] });
    expect(ipc.sendSync('ghosts:workdir-prefs', true, '/deleted')).toMatchObject({ disabled: [] });
    expect(ipc.sendSync('ghosts:workdir-prefs', true, '/other')).toMatchObject({ disabled: ['fresh'] });
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'deleted')).toMatchObject({ config: {} });
  });

  it('fences old pushes and snapshots across a same-account generation change and handles rejected reads', async () => {
    let owner = ownerA;
    const first = deferred<HostGhostMirrorsSnapshot>();
    const other = deferred<HostGhostMirrorsSnapshot>();
    const failure = deferred<HostGhostMirrorsSnapshot>();
    const pending = [first, other, failure];
    const ipc = createFakeIpc();
    const onBroadcast = vi.fn();
    const mirrors = registerHostGhostMirrors({
      client: { request: () => pending.shift()!.promise }, readOwner: () => owner,
      isTrusted: () => true, mirrors: ALL_MIRRORS, ipcMain: ipc.ipcMain, onBroadcast,
    });
    mirrors.applyPush('ghosts:badge', { ghostId: 'before', unread: true, at: 2 }, ownerA);
    owner = { ...ownerA, ownerGeneration: 2 };
    expect(mirrors.updateOwner(owner)).toBe(true);
    expect(onBroadcast).toHaveBeenCalledWith({ unreadEntries: [], recentIds: [] }, owner);
    mirrors.applyPush('ghosts:badge', { ghostId: 'stale', unread: true, at: 3 }, ownerA);
    mirrors.applyPush('ghosts:badge', { ghostId: 'unstamped', unread: true, at: 4 }, undefined);
    const refresh = mirrors.refresh({ broadcast: true });
    other.resolve({ ownerStamp: ownerA, unread: { entries: [{ ghostId: 'wrong-host-reply', at: 5 }] } });
    first.resolve({ ownerStamp: ownerA, unread: { entries: [{ ghostId: 'late', at: 6 }] } });
    await Promise.all([mirrors.ready, refresh]);
    expect(ipc.sendSync('ghosts:unread', true)).toEqual({ entries: [] });
    expect(mirrors.updateOwner(owner)).toBe(false);
    expect(onBroadcast).toHaveBeenCalledTimes(1);
    const rejected = expect(mirrors.refresh()).rejects.toThrow('offline');
    failure.reject(new Error('offline'));
    await rejected;
  });
  it('keeps exactly one listener per mirror channel and never runs the local errand reader', async () => {
    const counts = new Map<string, number>();
    const listeners = new Map<string, (event: IpcMainEvent, ...args: unknown[]) => void>();
    const rawOn = (channel: string, listener: (event: IpcMainEvent, ...args: unknown[]) => void) => {
      counts.set(channel, (counts.get(channel) ?? 0) + 1);
      listeners.set(channel, listener);
    };
    const ipcMain = {
      on: rawOn,
      removeAllListeners(channel: string) { counts.set(channel, 0); listeners.delete(channel); },
    };
    const client: HostClient = { request: vi.fn(async () => ({ ownerStamp: ownerA })) };
    registerHostGhostMirrors({
      client,
      readOwner: () => ownerA,
      isTrusted: () => true,
      mirrors: ALL_MIRRORS,
      ipcMain,
    });
    // registerGhostIpc() runs later in production; its six listeners must be dropped.
    for (const channel of HOST_GHOST_MIRROR_CHANNELS) ipcMain.on(channel, () => undefined);
    for (const channel of HOST_GHOST_MIRROR_CHANNELS) expect(counts.get(channel), channel).toBe(1);

    // The surviving errand listener answers from the cache: the legacy pin migration of the
    // embedded handler (ghost-cindy-prefs.json -> ghost-errand-prefs.json) never runs.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mirror-listener-'));
    try {
      const prefs = path.join(root, 'cindy-brain');
      fs.mkdirSync(prefs, { recursive: true });
      fs.writeFileSync(path.join(prefs, 'ghost-cindy-prefs.json'), '{"errand":{}}');
      fs.writeFileSync(path.join(prefs, 'ghost-errand-prefs.json'), '{"errand":{"demo":{"model":"old"}}}');
      const hash = () => createHash('sha256').update(fs.readFileSync(path.join(prefs, 'ghost-cindy-prefs.json')))
        .update(fs.readFileSync(path.join(prefs, 'ghost-errand-prefs.json'))).digest('hex');
      const before = hash();
      const event = { returnValue: undefined } as unknown as IpcMainEvent;
      listeners.get('ghosts:errand-prefs')!(event, 'demo');
      expect(event.returnValue).toEqual({ config: {}, auxiliaryModelLabel: null, ready: false });
      expect(hash()).toBe(before);
      expect(fs.existsSync(path.join(prefs, 'ghost-cindy-prefs.json'))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('never serves or absorbs a cache that belongs to another owner or a pending boundary', async () => {
    let owner = { ...ownerA };
    let boundaryPending = false;
    const ipc = createFakeIpc();
    const request = vi.fn(async () => ({
      ownerStamp: { ...owner },
      unread: { entries: [{ ghostId: 'helper', summary: 'A private summary', at: 500 }] },
    }));
    const mirrors = registerHostGhostMirrors({
      client: { request } as unknown as HostClient,
      readOwner: () => owner,
      isBoundaryPending: () => boundaryPending,
      isTrusted: () => true,
      mirrors: ALL_MIRRORS,
      ipcMain: ipc.ipcMain,
    });
    await mirrors.ready;
    expect(ipc.sendSync('ghosts:unread', true)).toEqual({ entries: [{ ghostId: 'helper', summary: 'A private summary', at: 500 }] });

    // The authoritative owner moved before updateOwner ran (auth:initialize path): the cache is
    // still A's, so the synchronous read must answer nothing.
    owner = { ...ownerB };
    expect(ipc.sendSync('ghosts:unread', true)).toEqual({ entries: [] });

    mirrors.updateOwner(ownerB);
    await mirrors.refresh();
    expect(ipc.sendSync('ghosts:unread', true)).toEqual({ entries: [{ ghostId: 'helper', summary: 'A private summary', at: 500 }] });

    // Pushes during a boundary are dropped, and reads stay empty until the boundary settles.
    boundaryPending = true;
    mirrors.applyPush('ghosts:badge', { ghostId: 'other', unread: true, at: 900 }, ownerB);
    expect(ipc.sendSync('ghosts:unread', true)).toEqual({ entries: [] });
    boundaryPending = false;
    expect(ipc.sendSync('ghosts:unread', true)).toEqual({ entries: [{ ghostId: 'helper', summary: 'A private summary', at: 500 }] });
  });
  it('reports the errand slice as not-ready until the snapshot lands, then tells mounted editors', async () => {
    const pending = deferred<HostGhostMirrorsSnapshot>();
    const notified: Array<string | null> = [];
    const ipc = createFakeIpc();
    const mirrors = registerHostGhostMirrors({
      client: { request: () => pending.promise },
      readOwner: () => ownerA,
      isTrusted: (event) => Boolean((event as unknown as { __trusted?: boolean }).__trusted),
      mirrors: ALL_MIRRORS,
      onErrandPrefsChanged: (ghostId) => notified.push(ghostId),
      ipcMain: ipc.ipcMain,
    });

    // Delayed snapshot: an unmaterialized cache is unknown, never an authoritative `{}`.
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toEqual({
      config: {}, auxiliaryModelLabel: null, ready: false,
    });

    pending.resolve({
      ownerStamp: ownerA,
      errandPrefs: { byGhostId: { demo: { model: 'synth-model', providerId: 'openai' } }, auxiliaryModelLabel: 'Aux' },
    });
    await mirrors.ready;

    expect(notified).toEqual([null]);
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toEqual({
      config: { model: 'synth-model', providerId: 'openai' }, auxiliaryModelLabel: 'Aux', ready: true,
    });
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'other')).toEqual({
      config: {}, auxiliaryModelLabel: 'Aux', ready: true,
    });
  });

  it('switches each sync mirror only when its own Host writers are installed', () => {
    expect(selectHostGhostMirrors([])).toEqual([]);
    expect(selectHostGhostMirrors(['ghosts:set-enabled'])).toEqual([]);
    expect(selectHostGhostMirrors(['ghosts:errand-prefs:set'])).toEqual([{ channel: 'ghosts:errand-prefs' }]);
    expect(selectHostGhostMirrors(['ghosts:workdir-prefs:set'])).toEqual([{ channel: 'ghosts:workdir-prefs' }]);
    expect(selectHostGhostMirrors(['ghosts:mark-used', 'ghosts:uninstall'])).toEqual([{ channel: 'ghosts:recent-usage' }]);
    for (const { channel } of ALL_MIRRORS) {
      const relatedWriters: readonly string[] = HOST_GHOST_MIRROR_WRITERS[channel];
      for (const localWriter of relatedWriters) {
        const hostWriters = Object.values(HOST_GHOST_MIRROR_WRITERS).flat().filter((writer) => writer !== localWriter);
        expect(selectHostGhostMirrors(hostWriters), localWriter).not.toContainEqual({ channel });
      }
    }
    expect(selectHostGhostMirrors(Object.values(HOST_GHOST_MIRROR_WRITERS).flat())).toEqual(ALL_MIRRORS);
  });

  it('does not resurrect a locally cleared badge when a renderer boots after an old Host snapshot', async () => {
    const ipc = createFakeIpc();
    const previous = [{ ghostId: 'demo', summary: 'Previously unread', at: 7 }];
    let localEntries = previous;
    ipc.ipcMain.on('ghosts:unread', (event) => {
      event.returnValue = { entries: localEntries };
    });
    const snapshot = deferred<HostGhostMirrorsSnapshot>();
    const request = vi.fn(() => snapshot.promise);
    const selected = selectHostGhostMirrors(['ghosts:mark-used', 'ghosts:uninstall']);
    const onBroadcast = vi.fn();
    const mirrors = registerHostGhostMirrors({
      client: { request }, readOwner: () => ownerA, isTrusted: () => true,
      mirrors: selected, ipcMain: ipc.ipcMain, onBroadcast,
    });

    localEntries = [];
    snapshot.resolve({ ownerStamp: ownerA, unread: { entries: previous } });
    await mirrors.ready;
    expect(ipc.sendSync('ghosts:unread', true)).toEqual({ entries: [] });
    expect(onBroadcast).toHaveBeenCalledExactlyOnceWith({ recentIds: [] }, ownerA);
  });

  it('notifies the editor on invalidation and once again when its new config is ready', async () => {
    const ipc = createFakeIpc();
    const window = { webContents: { send: vi.fn() } };
    const channel = 'ghosts:errand-prefs-changed';
    let owner = ownerA;
    let boundaryPending = false;
    let snapshot: Promise<HostGhostMirrorsSnapshot> = Promise.resolve({
      ownerStamp: ownerA, errandPrefs: { byGhostId: {} },
    });
    const deliver = (payload: unknown, ownerStamp: unknown, applyMirrorPush?: ReturnType<typeof registerHostGhostMirrors>['applyPush']) =>
      deliverHostPluginPush({ channel, payload, ownerStamp, applyMirrorPush, windows: [window],
        isTrusted: () => true, activeOwner: owner, boundaryPending });
    const mirrors = registerHostGhostMirrors({
      client: { request: () => snapshot }, readOwner: () => owner, isTrusted: () => true,
      mirrors: [{ channel: 'ghosts:errand-prefs' }], ipcMain: ipc.ipcMain,
      isBoundaryPending: () => boundaryPending,
      onErrandPrefsChanged: (ghostId, stamp) => deliver({ ghostId }, stamp),
    });
    await mirrors.ready;
    window.webContents.send.mockClear();

    deliver({ ghostId: 'demo', config: { model: 'keyed' } }, ownerA, mirrors.applyPush);
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(channel, { ghostId: 'demo' }, ownerA);
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toMatchObject({ config: { model: 'keyed' } });
    window.webContents.send.mockClear();

    const full = deferred<HostGhostMirrorsSnapshot>();
    snapshot = full.promise;
    deliver({}, ownerA, mirrors.applyPush);
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(channel, { ghostId: null }, ownerA);
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toMatchObject({ ready: false });
    window.webContents.send.mockClear();
    full.resolve({ ownerStamp: ownerA, errandPrefs: { byGhostId: { demo: { model: 'full' } } } });
    await full.promise;
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(channel, { ghostId: null }, ownerA);
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toMatchObject({ config: { model: 'full' } });
    window.webContents.send.mockClear();

    const late = deferred<HostGhostMirrorsSnapshot>();
    snapshot = late.promise;
    deliver({}, ownerA, mirrors.applyPush);
    window.webContents.send.mockClear();
    boundaryPending = true;
    owner = ownerB;
    mirrors.updateOwner(ownerB);
    late.resolve({ ownerStamp: ownerA, errandPrefs: { byGhostId: { demo: { model: 'old' } } } });
    await late.promise;
    boundaryPending = false;
    deliver({}, ownerA, mirrors.applyPush);
    expect(window.webContents.send).not.toHaveBeenCalled();
  });

  it.each([
    ['missing body', async (): Promise<null> => null],
    ['wrong-generation body', async () => ({ ownerStamp: { ...ownerA, ownerGeneration: 0 } })],
    ['missing errand data', async () => ({ ownerStamp: ownerA, errandPrefs: { ready: true } })],
    ['transport failure', async () => { throw new Error('offline'); }],
  ] as const)('keeps task prefs locked across %s and older requests until a fresh projection arrives', async (_label, failedRead) => {
    const ipc = createFakeIpc();
    const onErrandPrefsChanged = vi.fn();
    const saved = { ownerStamp: ownerA, errandPrefs: { byGhostId: { demo: { model: 'saved' } } } };
    let request: () => Promise<unknown> = async () => saved;
    const mirrors = registerHostGhostMirrors({
      client: { request: () => request() }, readOwner: () => ownerA, isTrusted: () => true,
      mirrors: [{ channel: 'ghosts:errand-prefs' }], ipcMain: ipc.ipcMain, onErrandPrefsChanged,
    });
    await mirrors.ready;
    onErrandPrefsChanged.mockClear();

    const late = deferred<HostGhostMirrorsSnapshot>();
    request = () => late.promise;
    const older = mirrors.refresh();
    const failure = failedRead();
    request = () => failure;
    expect(mirrors.applyPush('ghosts:errand-prefs-changed', { ghostId: 'demo' }, ownerA)).toBe(true);
    expect(onErrandPrefsChanged).toHaveBeenCalledExactlyOnceWith(null, ownerA);
    await failure.catch(() => undefined);
    late.resolve(saved);
    await older;
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toMatchObject({ config: { model: 'saved' }, ready: false });
    expect(onErrandPrefsChanged).toHaveBeenCalledTimes(1);

    const fresh = Promise.resolve({ ownerStamp: ownerA, errandPrefs: { byGhostId: { demo: { model: 'fresh' } } } });
    request = () => fresh;
    mirrors.resumeAfterBoundary();
    await fresh;
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toMatchObject({ config: { model: 'fresh' }, ready: true });
    expect(onErrandPrefsChanged).toHaveBeenCalledTimes(2);
  });

  it('broadcasts hydrated unread and recent usage with the current owner after a cold renderer read', async () => {
    const pending = deferred<HostGhostMirrorsSnapshot>();
    const ipc = createFakeIpc();
    const onBroadcast = vi.fn();
    let owner = ownerA;
    let boundaryPending = false;
    const mirrors = registerHostGhostMirrors({
      client: { request: () => pending.promise },
      readOwner: () => owner,
      isTrusted: () => true,
      isBoundaryPending: () => boundaryPending,
      mirrors: ALL_MIRRORS,
      onBroadcast,
      ipcMain: ipc.ipcMain,
    });
    expect(ipc.sendSync('ghosts:unread', true)).toEqual({ entries: [] });
    expect(ipc.sendSync('ghosts:recent-usage', true)).toEqual({ ids: [] });

    const entries = [{ ghostId: 'demo', summary: 'Existing unread', at: 7 }];
    pending.resolve({ ownerStamp: ownerA, unread: { entries }, recentUsage: { ids: ['demo'] } });
    await mirrors.ready;

    expect(onBroadcast).toHaveBeenCalledExactlyOnceWith({ unreadEntries: entries, recentIds: ['demo'] }, ownerA);
    boundaryPending = true;
    owner = ownerB;
    expect(mirrors.updateOwner(owner)).toBe(true);
    expect(onBroadcast).toHaveBeenCalledTimes(1);
    expect(ipc.sendSync('ghosts:unread', true)).toEqual({ entries: [] });
  });

  it('keeps the last good errand values while the Host cannot read a source, then re-reads after recovery', async () => {
    const snapshots = [
      {
        ownerStamp: ownerA,
        errandPrefs: {
          byGhostId: { demo: { model: 'kept-model', providerId: 'openai' } },
          auxiliaryModelLabel: 'Aux',
          ready: true,
        },
      },
      { ownerStamp: ownerA, errandPrefs: { byGhostId: {}, auxiliaryModelLabel: 'Aux', ready: false } },
      {
        ownerStamp: ownerA,
        errandPrefs: {
          byGhostId: { demo: { model: 'kept-model', providerId: 'openai' } },
          auxiliaryModelLabel: 'Aux',
          ready: true,
        },
      },
    ];
    let calls = 0;
    const notified: Array<string | null> = [];
    const ipc = createFakeIpc();
    const mirrors = registerHostGhostMirrors({
      client: { request: async () => snapshots[Math.min(calls++, snapshots.length - 1)] },
      readOwner: () => ownerA,
      isTrusted: () => true,
      mirrors: ALL_MIRRORS,
      onErrandPrefsChanged: (ghostId) => notified.push(ghostId),
      ipcMain: ipc.ipcMain,
    });
    await mirrors.ready;
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toEqual({
      config: { model: 'kept-model', providerId: 'openai' }, auxiliaryModelLabel: 'Aux', ready: true,
    });
    expect(notified).toEqual([null]);

    await mirrors.refresh();
    // The saved values stay visible, but the card must not save over a source it could not read.
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toEqual({
      config: { model: 'kept-model', providerId: 'openai' }, auxiliaryModelLabel: 'Aux', ready: false,
    });

    await mirrors.refresh();
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toEqual({
      config: { model: 'kept-model', providerId: 'openai' }, auxiliaryModelLabel: 'Aux', ready: true,
    });
    // Editor unlocked again after the recovery snapshot.
    expect(notified).toEqual([null, null, null]);
  });

  it('notifies mounted editors when a same-owner snapshot changes the saved errand values', async () => {
    const snapshots = [
      { ownerStamp: ownerA, errandPrefs: { byGhostId: { demo: { model: 'model-a' } }, auxiliaryModelLabel: 'Aux' } },
      { ownerStamp: ownerA, errandPrefs: { byGhostId: { demo: { model: 'model-b' } }, auxiliaryModelLabel: 'Aux' } },
    ];
    let calls = 0;
    const notified: Array<string | null> = [];
    const ipc = createFakeIpc();
    const mirrors = registerHostGhostMirrors({
      client: { request: async () => snapshots[Math.min(calls++, snapshots.length - 1)] },
      readOwner: () => ownerA,
      isTrusted: () => true,
      mirrors: ALL_MIRRORS,
      onErrandPrefsChanged: (ghostId) => notified.push(ghostId),
      ipcMain: ipc.ipcMain,
    });
    await mirrors.ready;
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toMatchObject({ config: { model: 'model-a' } });

    await mirrors.refresh();
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toMatchObject({ config: { model: 'model-b' } });
    expect(notified).toEqual([null, null]);
  });

  it('a keyed push is authoritative for its own plugin before the full snapshot lands', async () => {
    const pending = deferred<HostGhostMirrorsSnapshot>();
    const notified: Array<string | null> = [];
    const ipc = createFakeIpc();
    const mirrors = registerHostGhostMirrors({
      client: { request: () => pending.promise },
      readOwner: () => ownerA,
      isTrusted: () => true,
      mirrors: ALL_MIRRORS,
      onErrandPrefsChanged: (ghostId) => notified.push(ghostId),
      ipcMain: ipc.ipcMain,
    });

    mirrors.applyPush('ghosts:errand-prefs-changed', {
      ghostId: 'demo', config: { permissionMode: 'auto' }, auxiliaryModelLabel: 'Live',
    }, ownerA);
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toEqual({
      config: { permissionMode: 'auto' }, auxiliaryModelLabel: 'Live', ready: true,
    });
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'unknown')).toMatchObject({ config: {}, ready: false });
    expect(notified).toEqual(['demo']);
    pending.resolve({ ownerStamp: ownerA, errandPrefs: { byGhostId: {}, auxiliaryModelLabel: null } });
    await mirrors.ready;
  });

  it('revokes an earlier keyed readiness when the whole snapshot fails, until a later keyed push', async () => {
    const snapshots = [
      {
        ownerStamp: ownerA,
        errandPrefs: { byGhostId: { demo: { model: 'snap-model' } }, auxiliaryModelLabel: 'Aux', ready: true },
      },
      { ownerStamp: ownerA, errandPrefs: { byGhostId: {}, auxiliaryModelLabel: 'Aux', ready: false } },
      {
        ownerStamp: ownerA,
        errandPrefs: { byGhostId: { demo: { model: 'snap-model' } }, auxiliaryModelLabel: 'Aux', ready: true },
      },
    ];
    let calls = 0;
    const ipc = createFakeIpc();
    const mirrors = registerHostGhostMirrors({
      client: { request: async () => snapshots[Math.min(calls++, snapshots.length - 1)] },
      readOwner: () => ownerA,
      isTrusted: () => true,
      mirrors: ALL_MIRRORS,
      ipcMain: ipc.ipcMain,
    });
    await mirrors.ready;
    // A keyed push proves the plugin before the failing snapshot is requested.
    mirrors.applyPush('ghosts:errand-prefs-changed', { ghostId: 'demo', config: { model: 'push-model' } }, ownerA);
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toMatchObject({
      config: { model: 'push-model' }, ready: true,
    });

    // The whole snapshot then reports an unreadable legacy source; that proof is older.
    await mirrors.refresh();
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toEqual({
      config: { model: 'push-model' }, auxiliaryModelLabel: 'Aux', ready: false,
    });

    // Only a keyed push that arrives after the failed snapshot may re-publish readiness.
    mirrors.applyPush('ghosts:errand-prefs-changed', { ghostId: 'demo', config: { model: 'recovered-model' } }, ownerA);
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toEqual({
      config: { model: 'recovered-model' }, auxiliaryModelLabel: 'Aux', ready: true,
    });
  });

  it('discards a refresh that straddles an owner boundary and re-fetches after it ends', async () => {
    const first = deferred<HostGhostMirrorsSnapshot>();
    const snapshotB: HostGhostMirrorsSnapshot = {
      ownerStamp: ownerB,
      errandPrefs: { byGhostId: { demo: { model: 'owner-b-model' } }, auxiliaryModelLabel: 'B' },
    };
    let calls = 0;
    let boundary = false;
    const request = vi.fn(() => {
      calls += 1;
      return calls === 1 ? first.promise : Promise.resolve(snapshotB);
    });
    const ipc = createFakeIpc();
    const mirrors = registerHostGhostMirrors({
      client: { request },
      readOwner: () => ownerB,
      isTrusted: () => true,
      mirrors: ALL_MIRRORS,
      isBoundaryPending: () => boundary,
      ipcMain: ipc.ipcMain,
    });

    boundary = true;
    first.resolve({
      ownerStamp: ownerB,
      errandPrefs: { byGhostId: { demo: { model: 'stale-during-boundary' } }, auxiliaryModelLabel: 'stale' },
    });
    await mirrors.ready;
    // The whole response arrived while the app session was between owners: nothing was absorbed.
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toEqual({
      config: {}, auxiliaryModelLabel: null, ready: false,
    });

    boundary = false;
    mirrors.resumeAfterBoundary();
    await vi.waitFor(() => expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toEqual({
      config: { model: 'owner-b-model' }, auxiliaryModelLabel: 'B', ready: true,
    }));
    expect(calls).toBe(2);
  });

  it('a failed prefetch stays not-ready and retries on the next boundary end', async () => {
    const snapshot: HostGhostMirrorsSnapshot = {
      ownerStamp: ownerA,
      errandPrefs: { byGhostId: { demo: { model: 'recovered' } }, auxiliaryModelLabel: 'Recovered' },
    };
    let calls = 0;
    const request = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('host unavailable');
      return snapshot;
    });
    const ipc = createFakeIpc();
    const mirrors = registerHostGhostMirrors({
      client: { request },
      readOwner: () => ownerA,
      isTrusted: () => true,
      mirrors: ALL_MIRRORS,
      ipcMain: ipc.ipcMain,
    });
    await mirrors.ready;
    expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toMatchObject({ config: {}, ready: false });

    mirrors.resumeAfterBoundary();
    await vi.waitFor(() => expect(ipc.sendSync('ghosts:errand-prefs', true, 'demo')).toMatchObject({
      config: { model: 'recovered' }, ready: true,
    }));
    expect(calls).toBe(2);
  });

});
