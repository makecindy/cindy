import { afterEach, describe, expect, it, vi } from 'vitest';
import { carryCompanionCloudSync, readCompanionCloudSync, type CompanionCloudSyncSetting } from '../../../shared/companionCloudSync.js';
import { createCompanionHomeRegistry } from '../homes.js';
import { clearCompanionRoom, clearCompanionValues } from '../localOnly.js';
import { COMPANION_INSTALL_KEY, startCompanionCloud, type CompanionCloudHost, type CompanionCloudRuntime, type CompanionRuntimeActor } from '../runtime.js';
import { createCompanionStore, storedValueHash, STORE_OFF_RETRY_MS } from '../store.js';
import type { CompanionApi } from '../types.js';
import { createCompanionUploader, TOMBSTONE_HASH, valueHash } from '../uploader.js';
import { fakeApi, fakeLocal, memoryState, rejection, type ApiHandler } from './fakes.js';

const ROOM = '10000000-0000-4000-8000-000000000001';

describe('the cloud sync switch in the profile', () => {
  it('stays as saved on every ordinary save, even a stale full form', () => {
    const next: Record<string, unknown> = { memory: true, cloudSync: true };
    carryCompanionCloudSync(next, { cloudSync: false, cloudSyncSince: 5 });
    expect(next).toEqual({ memory: true, cloudSync: false, cloudSyncSince: 5 });
    const fresh: Record<string, unknown> = { cloudSync: false };
    carryCompanionCloudSync(fresh, {});
    expect(fresh).toEqual({});
  });

  it('changes only through the switch, which records when sync came back', () => {
    const off: Record<string, unknown> = {};
    carryCompanionCloudSync(off, { cloudSyncSince: 5 }, { enabled: false, at: 9 });
    expect(readCompanionCloudSync(off)).toEqual({ off: true, since: 5 });
    const on: Record<string, unknown> = {};
    carryCompanionCloudSync(on, { cloudSync: false, cloudSyncSince: 5 }, { enabled: true, at: 9 });
    expect(readCompanionCloudSync(on)).toEqual({ off: false, since: 9 });
  });
});

describe('clearing what the cloud kept', () => {
  it('tombstones every value but the kept ones, retrying a revision conflict once', async () => {
    const { state } = memoryState();
    let conflicted = false;
    const { api, calls } = fakeApi((route, method, data) => {
      if (route === '/preferences' && method === 'GET') return [
        { key: 'companion.profile.v1', value: { name: 'Mia' }, revision: 3 },
        { key: 'companion.memory.v1:a.md', value: 'remember', revision: 1 },
        { key: 'companion.skill.v1:old', value: null, revision: 2 },
        { key: COMPANION_INSTALL_KEY, value: { installationId: 'i', deviceId: 'desk' }, revision: 4 },
      ];
      if (route === '/preferences' && (data as { key: string }).key === 'companion.memory.v1:a.md' && !conflicted) {
        conflicted = true;
        throw rejection(409, 'REVISION_CONFLICT', { revision: 2 });
      }
      return { revision: (data as { expectedRevision: number }).expectedRevision + 1 };
    });
    await clearCompanionValues({ api, state, botId: 'bot_mia', actorId: 'actor-1', keep: new Set([COMPANION_INSTALL_KEY]) });
    const writes = calls.filter(call => call.method === 'POST').map(call => call.data as { key: string; value: unknown; expectedRevision: number });
    expect(writes.map(write => [write.key, write.expectedRevision, write.value])).toEqual([
      ['companion.profile.v1', 3, null], ['companion.memory.v1:a.md', 1, null], ['companion.memory.v1:a.md', 2, null],
    ]);
    expect(calls.filter(call => call.method === 'POST').every(call => call.actorId === 'actor-1')).toBe(true);
    expect(state.bot('bot_mia')?.prefs).toEqual({
      'companion.profile.v1': { hash: TOMBSTONE_HASH, revision: 4 },
      'companion.memory.v1:a.md': { hash: TOMBSTONE_HASH, revision: 3 },
      'companion.skill.v1:old': { hash: TOMBSTONE_HASH, revision: 2 },
    });
  });

  it('republishes unchanged values after observing cloud tombstones whose write responses were lost', async () => {
    const { state } = memoryState();
    const botId = 'bot_mia', actorId = 'actor-1';
    const prefKey = 'companion.memory.v1:note', storeKey = 'companion.memory.v1:large';
    const small = 'remember', large = 'a'.repeat(70 * 1024);
    const pref = { key: prefKey, value: small as string | null, revision: 2 };
    const blob = { key: storeKey, hash: storedValueHash(large, 0), revision: 3 };
    state.update(botId, actorId, entry => {
      entry.prefsSeeded = true;
      entry.storeSeeded = true;
      entry.prefs[prefKey] = { hash: valueHash(small), revision: pref.revision, local: true };
      entry.stored = { [storeKey]: { hash: blob.hash, revision: blob.revision, local: true } };
    });
    const { api, calls } = fakeApi((route, method, data) => {
      if (method === 'GET' && route === '/preferences') return [pref];
      if (method === 'GET' && route.startsWith('/companion-store/changes?'))
        return { entries: [blob], cursor: '1', hasMore: false };
      const { value, expectedRevision } = data as { value: string | null; expectedRevision: number };
      if (value !== null) return { revision: expectedRevision + 1 };
      if (route === '/preferences') {
        pref.value = null;
        pref.revision++;
      } else {
        blob.hash = TOMBSTONE_HASH;
        blob.revision++;
      }
      throw new Error('REQUEST_TIMEOUT');
    });
    const store = createCompanionStore(api, { enabled: () => true });
    const clear = () => clearCompanionValues({ api, state, store, botId, actorId, keep: new Set() });
    await expect(clear()).rejects.toThrow('REQUEST_TIMEOUT');
    await expect(clear()).rejects.toThrow('REQUEST_TIMEOUT');
    await clear();
    expect(state.bot(botId)?.prefs[prefKey]).toEqual({ hash: TOMBSTONE_HASH, revision: 3 });
    expect(state.bot(botId)?.stored?.[storeKey]).toEqual({ hash: TOMBSTONE_HASH, revision: 4 });
    const uploader = createCompanionUploader({ api, state, store,
      readValues: async () => [{ key: prefKey, value: small }, { key: storeKey, value: large }] });
    expect(await uploader.syncBot(botId, actorId)).toBe(2);
    expect(calls.filter(call => call.method === 'POST').map(call => call.data)).toEqual([
      expect.objectContaining({ key: prefKey, value: null, expectedRevision: 2 }),
      expect.objectContaining({ key: storeKey, value: null, expectedRevision: 3 }),
      expect.objectContaining({ key: prefKey, value: small, expectedRevision: 3 }),
      expect.objectContaining({ key: storeKey, value: expect.objectContaining({ value: large }), expectedRevision: 4 }),
    ]);
  });

  it('deletes room messages newest first, a bounded batch per pass, and resumes where it stopped', async () => {
    const { state } = memoryState();
    state.update('bot_mia', 'actor-1', entry => { entry.cloudClear = { stage: 'room' }; });
    const messages = Array.from({ length: 5 }, (_, n) => ({ id: `m${n + 1}`, seq: String(n + 1), authorId: 'human', createdAt: '2026-12-07T00:00:00Z', deleted: n === 1 }));
    const deleted: string[] = [];
    const { api } = fakeApi((route, method) => {
      if (method === 'DELETE') { deleted.push(route.split('/').pop()!); return {}; }
      const before = new URL(`https://chat.invalid${route}`).searchParams.get('before');
      return messages.filter(message => !before || Number(message.seq) < Number(before)).reverse();
    });
    const pass = () => clearCompanionRoom({ api, state, botId: 'bot_mia', actorId: 'actor-1', roomId: ROOM, budget: 2 });
    expect(await pass()).toBe(false);
    expect(deleted).toEqual(['m5', 'm4']);
    expect(state.bot('bot_mia')?.cloudClear?.before).toBe('4');
    expect(await pass()).toBe(true);
    expect(deleted).toEqual(['m5', 'm4', 'm3', 'm1']);
  });
});

let runtime: CompanionCloudRuntime | undefined;
afterEach(() => { runtime?.dispose(); runtime = undefined; vi.useRealTimers(); });

function setup(options: { home?: string | null; sync?: CompanionCloudSyncSetting; installationId?: string; handler?: ApiHandler;
  retireLocalCopy?: CompanionCloudHost['retireLocalCopy'];
  patch?: (body: unknown) => unknown; storeEnabled?: () => boolean; backgroundCheck?: () => void; backgroundIdentityGate?: (route: string) => void;
  readCloudSync?: CompanionCloudHost['readCloudSync'];
  writeCloudSync?: CompanionCloudHost['writeCloudSync'];
  media?: Parameters<typeof startCompanionCloud>[0]['media'];
  rows?: Array<{ id: string; createdAt: number }> } = {}) {
  const actors: CompanionRuntimeActor[] = [{ id: 'actor-1', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null,
    homeDeviceId: options.home === undefined ? 'desk' : options.home }];
  let sync: CompanionCloudSyncSetting = options.sync ?? { off: false };
  const order: string[] = [];
  const { api, calls } = fakeApi((route, method, data, actorId) => {
    if (route === '/actors') return actors.map(actor => ({ ...actor }));
    if (method === 'PATCH') { order.push(`PATCH ${JSON.stringify(data)}`); return options.patch?.(data) ?? {}; }
    if (options.handler) return options.handler(route, method, data, actorId);
    if (route === '/preferences') return method === 'GET' ? [] : { revision: 1 };
    if (route === '/conversations') return { id: ROOM };
    if (route.includes('/messages?')) return [];
    if (route.endsWith('/import')) return {};
    throw new Error(`unexpected ${method} ${route}`);
  });
  const { state } = memoryState();
  const writeCloudSync = vi.fn(async (
    botId: string,
    enabled: boolean,
    at: number | undefined,
    assertCurrent: () => void,
    writeOptions?: { restoreSince?: boolean },
  ) => {
    order.push(`write ${enabled}`);
    await options.writeCloudSync?.(botId, enabled, at, assertCurrent, writeOptions);
  });
  const rows = (options.rows ?? []).map(row => ({ ...row, clientId: `c-${row.id}`, role: 'user', content: `said ${row.id}`, agentMeta: null }));
  const local = fakeLocal();
  const host: CompanionCloudHost = {
    homes: createCompanionHomeRegistry(), openState: () => state,
    readValues: async () => [{ key: 'companion.profile.v1', value: { name: 'Mia' } }],
    canonicalSession: async () => 'session-1',
    rowsAfter: async (_sid, cursor) => rows.filter(row => row.createdAt > cursor.createdAt),
    latestRows: async () => [...rows].reverse(),
    deliverToCanonical: async () => ({ ok: true }),
    materializer: local.host, listDevices: async () => [],
    ...(options.readCloudSync ? { readCloudSync: options.readCloudSync } : {}),
    writeCloudSync, ...(options.retireLocalCopy ? { retireLocalCopy: options.retireLocalCopy } : {}),
    ...(options.installationId ? { installationId: () => options.installationId! } : {}),
  };
  const refresh = vi.fn(async () => undefined);
  const log = { warn: vi.fn(), info: vi.fn() };
  runtime = startCompanionCloud({ api, host, endpoint: 'https://chat', humanActorId: 'human', selfDeviceId: 'desk', current: () => true,
    initialKick: false, uploadIntervalMs: 3_600_000, mirrorIntervalMs: 3_600_000,
    ...(options.media ? { media: options.media } : {}),
    ...(options.storeEnabled ? { store: { enabled: options.storeEnabled } } : {}),
    ...(options.backgroundCheck ? { backgroundMirror: { api, check: options.backgroundCheck } } : {}),
    ...(options.backgroundIdentityGate ? { backgroundIdentity: { api: async (route, method, data, actorId) => {
      options.backgroundIdentityGate!(route);
      return api(route, method, data, actorId);
    }, isDeferred: error => error instanceof Error && error.message === 'DEFERRED' } } : {}),
    bots: () => actors.filter(a => !a.disabled && a.homeDeviceId === 'desk').map(a => ({ botId: a.externalId, actorId: a.id, name: a.name })),
    actors: () => actors, refresh, refreshForeground: refresh, log,
    cloudSync: { read: () => sync, set: (_botId, next) => { sync = next; }, offIds: () => sync.off ? ['bot_mia'] : [] } });
  return { runtime, actors, calls, state, order, writeCloudSync, refresh, local, log, sync: () => sync,
    setSync: (next: CompanionCloudSyncSetting) => { sync = next; },
    removeProfile: () => { sync = { off: false }; } };
}

describe('turning a companion\'s cloud sync off and on', () => {
  it('stops syncing first, then disables its cloud identity, and keeps it running here', async () => {
    const retireLocalCopy = vi.fn(async () => undefined);
    const t = setup({ retireLocalCopy });
    expect(await t.runtime.setCloudSync('bot_mia', false)).toEqual({ ok: true });
    expect(t.order).toEqual(['write false', `PATCH ${JSON.stringify({ disabled: true, expectedHomeDeviceId: 'desk' })}`]);
    expect(t.sync()).toEqual({ off: true });
    expect(t.actors[0]).toMatchObject({ disabled: true, homeDeviceId: 'desk' });
    expect(t.calls.some(call => call.route === '/preferences' && call.method === 'POST')).toBe(false);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.state.isDemoted('bot_mia')).toBe(false);
    expect(retireLocalCopy).not.toHaveBeenCalled();
    expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia' }]);
    expect(t.runtime.isLocalOnly('bot_mia')).toBe(true);
    expect(await t.runtime.switchHome('bot_mia', 'laptop')).toEqual({ ok: false, code: 'NOT_ENABLED' });
    expect((await t.runtime.homeChoices('bot_mia')).mode).toBe('unavailable');
  });

  it('clears what the cloud kept when asked: values while the identity can still write them, then the room', async () => {
    const messages = [{ id: 'm1', seq: '1', authorId: 'actor-1', createdAt: '2026-12-07T00:00:00Z' }];
    const t = setup({ handler: (route, method, data) => {
      if (route === '/preferences' && method === 'GET') return [{ key: 'companion.profile.v1', value: { name: 'Mia' }, revision: 2 }];
      if (route === '/preferences') { t.order.push(`clear ${(data as { key: string }).key}`); return { revision: 3 }; }
      if (route === '/conversations') return { id: ROOM };
      if (method === 'DELETE') { t.order.push(`delete ${route.split('/').pop()}`); messages.length = 0; return {}; }
      if (route.includes('/messages?')) return messages;
      throw new Error(`unexpected ${method} ${route}`);
    } });
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: true });
    await vi.waitFor(() => expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia', cleared: true }]));
    expect(t.order).toEqual(['write false', `PATCH ${JSON.stringify({ disabled: false, expectedHomeDeviceId: 'desk' })}`, 'clear companion.profile.v1',
      `PATCH ${JSON.stringify({ disabled: true, expectedHomeDeviceId: 'desk' })}`, 'delete m1']);
    expect(t.calls.find(call => call.method === 'DELETE')?.actorId).toBeUndefined();
  });

  it('is changed only where the companion runs', async () => {
    const t = setup({ home: 'laptop' });
    expect(await t.runtime.setCloudSync('bot_mia', false)).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'laptop' });
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(t.order).toEqual([]);
  });

  it.each([false, true])('rolls back the local switch on a concurrent takeover (clear = %s)', async clearCloud => {
    const t = setup({ sync: { off: false, since: 5 }, patch: () => {
      throw rejection(409, 'HOME_DEVICE_CONFLICT', { homeDeviceId: 'laptop' });
    } });
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud })).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'laptop' });
    expect(t.sync()).toEqual({ off: false, since: 5 });
    expect(t.writeCloudSync).toHaveBeenLastCalledWith('bot_mia', true, 5, expect.any(Function));
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.calls.some(call => call.route === '/preferences')).toBe(false);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.state.isDemoted('bot_mia')).toBe(true);
  });

  it.each(['capability missing', 'endpoint disabled'])('keeps a store deletion pending while the %s', async failure => {
    vi.useFakeTimers();
    let recovered = false;
    const key = 'companion.skill.v1:large';
    const route = '/companion-store/changes?after=0&limit=200';
    const t = setup({ storeEnabled: () => failure === 'endpoint disabled' || recovered, handler: (path, method) => {
      if (path === route) {
        if (!recovered) throw rejection(404, 'COMPANION_STORE_DISABLED');
        return { entries: [{ key, hash: 'old', revision: 1 }], cursor: '1', hasMore: false };
      }
      if (path === '/companion-store/entry' && method === 'POST') return { revision: 2 };
      if (path === '/preferences' || path.includes('/messages?')) return [];
      if (path === '/conversations') return { id: ROOM };
      throw new Error(`unexpected ${method} ${path}`);
    } });
    t.state.update('bot_mia', 'actor-1', entry => { entry.stored = { [key]: { hash: 'old', revision: 1 } }; });
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia', clearing: true }]);
    expect(t.actors[0]?.disabled).toBe(true);
    expect(t.calls.some(call => call.route.includes('/messages?'))).toBe(false);
    recovered = true;
    await vi.advanceTimersByTimeAsync(STORE_OFF_RETRY_MS);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.state.bot('bot_mia')?.stored?.[key]).toEqual({ hash: TOMBSTONE_HASH, revision: 2 });
    expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia', cleared: true }]);
  });

  it('waits out a room-deletion cooldown that spans more than one clearing interval', async () => {
    vi.useFakeTimers();
    let retryAt = 0;
    let attempts = 0;
    const t = setup({ backgroundCheck: () => {
      if (Date.now() < retryAt) throw new Error('DEFERRED');
    }, handler: (route, method) => {
      if (route === '/conversations') return { id: ROOM };
      if (route === '/preferences') return [];
      if (route.includes('/messages?')) return attempts > 1 ? [] : [{ id: 'm1', seq: '1', authorId: 'human', deleted: false }];
      if (method === 'DELETE') {
        attempts++;
        if (attempts === 1) {
          retryAt = Date.now() + 75_000;
          throw rejection(429, 'RATE_LIMIT');
        }
        return {};
      }
      throw new Error(`unexpected ${method} ${route}`);
    } });
    await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempts).toBe(1);
    expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia', clearing: true }]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(attempts).toBe(2);
    expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia', cleared: true }]);
  });

  it.each([false, true])('ends temporary activation independently of value clearing (disable also rate-limited = %s)', async disableDeferred => {
    vi.useFakeTimers();
    let gated = false;
    let attempts = 0;
    let rejectDisable = disableDeferred;
    const t = setup({ sync: { off: true }, backgroundIdentityGate: () => {
      if (gated) throw new Error('DEFERRED');
    }, patch: body => {
      if ((body as { disabled: boolean }).disabled && rejectDisable) throw rejection(429, 'RATE_LIMIT');
      return {};
    }, handler: route => {
      if (route === '/preferences') {
        if (++attempts === 1) {
          gated = true;
          throw rejection(429, 'RATE_LIMIT');
        }
        return [];
      }
      if (route.includes('/messages?')) return [];
      throw new Error(`unexpected ${route}`);
    } });
    t.actors[0]!.disabled = true;
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; entry.cloudClear = { stage: 'values' }; });
    const reconcile = () => t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await reconcile();
    expect(t.actors[0]?.disabled).toBe(!disableDeferred);
    expect(t.state.bot('bot_mia')?.cloudClear?.disablePending).toBe(disableDeferred ? true : undefined);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    gated = false;
    rejectDisable = false;
    await reconcile();
    await reconcile();
    expect(t.actors[0]?.disabled).toBe(true);
    expect(t.state.bot('bot_mia')?.cloudClear).toEqual({ stage: 'values' });
    expect(attempts).toBe(1);
    expect(t.calls.filter(call => call.method === 'PATCH').map(call => (call.data as { disabled: boolean }).disabled))
      .toEqual(disableDeferred ? [false, true, true] : [false, true]);
    await vi.advanceTimersByTimeAsync(60_000);
    await reconcile();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia', cleared: true }]);
  });

  it.each(['list', 'write'])('honors a long store rate limit during a background clear (%s)', async rateLimitedPhase => {
    vi.useFakeTimers();
    let retryAt = 0;
    const storeList = '/companion-store/changes?after=0&limit=200', storeWrite = '/companion-store/entry';
    const gatedRoutes: string[] = [];
    const check = () => { if (Date.now() < retryAt) throw new Error('DEFERRED'); };
    const t = setup({ sync: { off: true }, storeEnabled: () => true, backgroundCheck: check, backgroundIdentityGate: route => {
      check();
      gatedRoutes.push(route);
    }, handler: route => {
      if (route === (rateLimitedPhase === 'list' ? storeList : storeWrite) && retryAt === 0) {
        retryAt = Date.now() + 120_000;
        throw rejection(429, 'RATE_LIMIT');
      }
      if (route === storeList) return { entries: [{ key: 'companion.memory.v1:large', hash: 'old', revision: 1 }], cursor: '1', hasMore: false };
      if (route === storeWrite) return { revision: 2 };
      if (route === '/conversations') return { id: ROOM };
      if (route === '/preferences' || route.includes('/messages?')) return [];
      throw new Error(`unexpected ${route}`);
    } });
    t.actors[0]!.disabled = true;
    t.state.update('bot_mia', 'actor-1', entry => { entry.cloudClear = { stage: 'values' }; });
    const reconcile = () => t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await reconcile();
    expect(t.actors[0]?.disabled).toBe(true);
    expect(gatedRoutes).toContain('/conversations');
    expect(gatedRoutes).toContain(rateLimitedPhase === 'list' ? storeList : storeWrite);
    const requests = t.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    await reconcile();
    expect(t.calls).toHaveLength(requests);
    expect(t.state.bot('bot_mia')?.cloudClear).toEqual({ stage: 'values' });
    await vi.advanceTimersByTimeAsync(60_000);
    await reconcile();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia', cleared: true }]);
  });

  it('turns back on by enabling the identity before the profile says so, and mirrors only what came after', async () => {
    const t = setup({ sync: { off: true }, rows: [{ id: 'old', createdAt: 1_000 }, { id: 'new', createdAt: 8_000_000_000_000 }] });
    t.actors[0]!.disabled = true;
    expect(await t.runtime.setCloudSync('bot_mia', true)).toEqual({ ok: true });
    expect(t.order).toEqual([`PATCH ${JSON.stringify({ disabled: false, expectedHomeDeviceId: 'desk' })}`, 'write true']);
    expect(t.sync().off).toBe(false);
    expect(t.sync().since).toBeGreaterThan(1_000);
    expect(t.refresh).toHaveBeenCalled();
    await t.runtime.syncNow();
    const imported = t.calls.filter(call => call.route.endsWith('/import'))
      .flatMap(call => (call.data as { messages: Array<{ sourceId: string }> }).messages.map(message => message.sourceId));
    expect(imported).toEqual(['cindy:session-1:new']);
  });

  it('keeps reconciliation from disabling the identity while the re-enable write is pending', async () => {
    const writing = Promise.withResolvers<void>();
    const written = Promise.withResolvers<void>();
    const retireLocalCopy = vi.fn(async () => undefined);
    const t = setup({ sync: { off: true }, retireLocalCopy, writeCloudSync: async () => {
      writing.resolve();
      await written.promise;
    } });
    t.actors[0]!.disabled = true;
    const enable = t.runtime.setCloudSync('bot_mia', true);
    await writing.promise;
    expect(t.sync().off).toBe(true);
    expect(t.actors[0]?.disabled).toBe(false);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(await t.runtime.setCloudSync('bot_mia', false)).toEqual({ ok: false, code: 'BUSY' });
    written.resolve();
    expect(await enable).toEqual({ ok: true });
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.actors[0]?.disabled).toBe(false);
    expect(t.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
    expect(t.state.isDemoted('bot_mia')).toBe(false);
    expect(retireLocalCopy).not.toHaveBeenCalled();
  });

  it.each(['values', 'room'] as const)('finishes an accepted %s clear after the local profile is deleted', async stage => {
    vi.useFakeTimers();
    const t = setup({ sync: { off: true }, handler: (route, method) => {
      if (route.includes('/messages?')) return [{ id: 'm1', seq: '1', authorId: 'human', deleted: false }];
      if (method === 'DELETE') return {};
      if (route === '/preferences') return [];
      throw new Error(`unexpected ${method} ${route}`);
    } });
    t.actors[0]!.disabled = stage === 'room';
    t.state.update('bot_mia', 'actor-1', entry => { entry.cloudClear = { stage, before: '2' }; entry.roomId = ROOM; });
    t.removeProfile();
    await t.runtime.retire('bot_mia');
    expect(t.calls).toHaveLength(0);
    await t.runtime.reconcile([]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
    if (stage === 'room') expect(t.calls.find(call => call.route.includes('/messages?'))?.route).toContain('before=2');
    expect(t.state.bot('bot_mia')).toMatchObject({ cloudCleared: true });
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
  });

  it.each(['replacement', 'different home'])('leaves a pending clear alone for a %s', async change => {
    vi.useFakeTimers();
    const t = setup();
    t.actors[0]!.disabled = true;
    if (change === 'replacement') t.actors[0]!.id = 'actor-replacement';
    else t.actors[0]!.homeDeviceId = 'laptop';
    t.state.update('bot_mia', 'actor-1', entry => { entry.cloudClear = { stage: 'room' }; entry.roomId = ROOM; });
    await t.runtime.reconcile([]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.calls).toHaveLength(0);
  });

  it.each([false, true])('waits for a clear before turning back on (actor missing = %s)', async actorMissing => {
    const t = setup({ sync: { off: true } });
    t.state.update('bot_mia', 'actor-1', entry => { entry.cloudClear = { stage: 'room' }; });
    if (actorMissing) t.actors.length = 0;
    expect(await t.runtime.setCloudSync('bot_mia', true)).toEqual({ ok: false, code: 'BUSY' });
    expect(t.writeCloudSync).not.toHaveBeenCalled();
  });

  it('supports searchOwnRoom and cached readOwnRoomHistory for local-home companions while respecting localOnly and excludeBotId', async () => {
    let historyCalls = 0;
    const t = setup({
      handler: (route) => {
        if (route.includes(`/conversations/${ROOM}/search?`)) {
          return [{ id: 's1', seq: '1', authorId: 'actor-1', createdAt: new Date(1_000).toISOString(), content: [{ type: 'text', text: 'coffee notes' }] }];
        }
        if (route.includes(`/conversations/${ROOM}/messages?`)) {
          historyCalls += 1;
          if (route.includes('before=1')) return [];
          return [{ id: 'm1', seq: '1', authorId: 'human', createdAt: new Date(2_000).toISOString(), content: [{ type: 'text', text: 'from old mac' }] }];
        }
        return [];
      },
    });
    t.actors.push({ id: 'actor-2', kind: 'bot', externalId: 'bot_other', name: 'Other', homeDeviceId: 'laptop' });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    t.state.update('bot_other', 'actor-2', entry => { entry.roomId = 'room-other'; });

    const searched = await t.runtime.searchOwnRoom('bot_mia', 'coffee');
    expect(searched?.hits.map(hit => [hit.teammateId, hit.messageId])).toEqual([['bot_mia', 's1']]);

    const [first, second] = await Promise.all([
      t.runtime.readOwnRoomHistory('bot_mia'),
      t.runtime.readOwnRoomHistory('bot_mia'),
    ]);
    const third = await t.runtime.readOwnRoomHistory('bot_mia');
    expect(historyCalls).toBe(1);
    expect(first?.messages.map(m => m.id)).toEqual(['m1']);
    expect(second?.messages.map(m => m.id)).toEqual(['m1']);
    expect(third?.messages.map(m => m.id)).toEqual(['m1']);
    await expect(t.runtime.readOwnRoomHistory('bot_mia', '2')).resolves.toEqual(first);
    expect(historyCalls).toBe(1);
    await expect(t.runtime.readOwnRoomHistory('bot_mia', '1')).resolves.toMatchObject({ messages: [], snapshotBefore: '1' });
    await expect(t.runtime.readOwnRoomHistory('bot_mia')).resolves.toEqual(first);
    expect(historyCalls).toBe(3);

    const excluded = await t.runtime.searchOtherRooms('coffee', { excludeBotId: 'bot_other' });
    expect(excluded.hits).toEqual([]);

    const off = setup({ sync: { off: true } });
    off.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    expect(await off.runtime.searchOwnRoom('bot_mia', 'coffee')).toBeNull();
    expect(await off.runtime.readOwnRoomHistory('bot_mia')).toBeNull();
  });

  it('hides messages at or before the clear boundary from cloud room history and cloud search', async () => {
    const baseMs = Date.parse('2026-08-10T00:00:00Z');
    let clearAt = baseMs + 10_000;
    const row = (id: string, seq: number, at: number, text: string) => ({
      id, seq: String(seq), authorId: 'human', createdAt: new Date(at).toISOString(), content: [{ type: 'text', text }],
    });
    const t = setup({
      handler: (route, method, _data, actorId) => {
        if (route === '/preferences' && method === 'GET') {
          return actorId === 'actor-2'
            ? [{ key: 'companion.session-clear.v1', value: { clearedAtMs: clearAt }, revision: 1 }]
            : [];
        }
        if (route.includes(`/conversations/${ROOM}/search?`)) {
          return [row('s-new', 3, baseMs + 11_000, 'needle new'), row('s-clear', 2, baseMs + 10_000, 'needle clear'), row('s-old', 1, baseMs + 9_000, 'needle old')];
        }
        if (route.includes(`/conversations/${ROOM}/messages?`)) {
          return [row('m-new', 3, baseMs + 11_000, 'new'), row('m-clear', 2, baseMs + 10_000, 'clear'), row('m-old', 1, baseMs + 9_000, 'old')];
        }
        if (route.includes('/conversations/room-other/search?')) {
          return [row('o-new', 2, baseMs + 11_000, 'needle new'), row('o-old', 1, baseMs + 9_000, 'needle old')];
        }
        return [];
      },
    });
    t.local.host.sessionClearedAt = vi.fn(async () => clearAt);
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    t.actors.push({ id: 'actor-2', kind: 'bot', externalId: 'bot_other', name: 'Other', homeDeviceId: 'laptop' });
    t.state.update('bot_other', 'actor-2', entry => { entry.roomId = 'room-other'; });

    expect((await t.runtime.searchOwnRoom('bot_mia', 'needle'))?.hits.map(hit => hit.messageId)).toEqual(['s-new']);
    expect((await t.runtime.readOwnRoomHistory('bot_mia'))?.messages.map(message => message.id)).toEqual(['m-new']);
    expect((await t.runtime.searchLocalRooms(['bot_mia'], 'needle')).hits.map(hit => hit.messageId)).toEqual(['s-new']);
    expect((await t.runtime.searchOtherRooms('needle', { teammateId: 'bot_other' })).hits.map(hit => hit.messageId)).toEqual(['o-new']);

    clearAt = baseMs + 20_000;
    expect((await t.runtime.readOwnRoomHistory('bot_mia'))?.messages).toEqual([]);
  });

  it.each(['TIMEOUT', 'REQUEST_TIMEOUT'])('keeps earlier visible hits when the next search page fails with %s', async code => {
    vi.useFakeTimers();
    const baseMs = Date.parse('2026-08-10T00:00:00Z');
    const t = setup({
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return code === 'TIMEOUT' ? [] : [{ key: 'companion.session-clear.v1', value: { clearedAtMs: baseMs + 49 }, revision: 1 }];
        }
        if (!route.includes('/conversations/room-other/search?')) return [];
        if (route.includes('before=')) {
          if (code === 'TIMEOUT') return new Promise(() => {});
          throw new Error(code);
        }
        return Array.from({ length: 50 }, (_, i) => ({
          id: String(50 - i), seq: String(50 - i), authorId: 'human', createdAt: new Date(baseMs + 50 - i).toISOString(),
          content: [{ type: 'text', text: 'needle' }],
        }));
      },
    });
    t.actors.push({ id: 'actor-2', kind: 'bot', externalId: 'bot_other', name: 'Other', homeDeviceId: 'laptop' });
    t.state.update('bot_other', 'actor-2', entry => { entry.roomId = 'room-other'; });

    const pending = t.runtime.searchOwnRoom('bot_other', 'needle', {}, { timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result?.failed).toEqual([{ teammateId: 'bot_other', teammateName: 'Other', code }]);
    expect(result?.hits.map(hit => hit.messageId)).toEqual(code === 'TIMEOUT' ? Array.from({ length: 50 }, (_, i) => String(50 - i)) : ['50']);
  });

  it('bounds remote clear-boundary reads within the room search timeout and fails companions whose boundary cannot be read', async () => {
    vi.useFakeTimers();
    const baseMs = Date.parse('2026-08-10T00:00:00Z');
    const row = (id: string, seq: number, at: number, text: string) => ({
      id, seq: String(seq), authorId: 'human', createdAt: new Date(at).toISOString(), content: [{ type: 'text', text }],
    });
    const t = setup({
      handler: (route, method, _data, actorId) => {
        if (route === '/preferences' && method === 'GET') {
          if (actorId === 'actor-slow') return new Promise(() => {});
          if (actorId === 'actor-err') return Promise.reject(new Error('REQUEST_TIMEOUT'));
          return [{ key: 'companion.session-clear.v1', value: { clearedAtMs: baseMs + 10_000 }, revision: 1 }];
        }
        if (route.includes('/conversations/room-fast/search?')) {
          return [row('f-new', 2, baseMs + 11_000, 'needle new'), row('f-old', 1, baseMs + 9_000, 'needle old')];
        }
        if (route.includes('/conversations/room-slow/search?')) {
          return [row('s-old', 1, baseMs + 9_000, 'needle slow')];
        }
        if (route.includes('/conversations/room-err/search?')) {
          return [row('e-old', 1, baseMs + 9_000, 'needle err')];
        }
        return [];
      },
    });
    t.actors.push(
      { id: 'actor-fast', kind: 'bot', externalId: 'bot_fast', name: 'Fast', homeDeviceId: 'laptop' },
      { id: 'actor-slow', kind: 'bot', externalId: 'bot_slow', name: 'Slow', homeDeviceId: 'laptop' },
      { id: 'actor-err', kind: 'bot', externalId: 'bot_err', name: 'Err', homeDeviceId: 'laptop' },
    );
    t.state.update('bot_fast', 'actor-fast', entry => { entry.roomId = 'room-fast'; });
    t.state.update('bot_slow', 'actor-slow', entry => { entry.roomId = 'room-slow'; });
    t.state.update('bot_err', 'actor-err', entry => { entry.roomId = 'room-err'; });

    const pending = t.runtime.searchOtherRooms('needle', { excludeBotId: 'bot_mia', timeoutMs: 250 });
    await vi.advanceTimersByTimeAsync(250);
    const result = await pending;

    expect(result.hits.map(hit => hit.messageId)).toEqual(['f-new']);
    expect(result.failed).toEqual(expect.arrayContaining([
      { teammateId: 'bot_slow', teammateName: 'Slow', code: 'TIMEOUT' },
      { teammateId: 'bot_err', teammateName: 'Err', code: 'REQUEST_TIMEOUT' },
    ]));
  });

  it('reuses cached remote room history on snapshot paging, bounds slow clear-boundary reads, and fails closed when boundary read fails', async () => {
    vi.useFakeTimers();
    const baseMs = Date.parse('2026-08-10T00:00:00Z');
    let prefMode: 'ok' | 'hang' | 'fail' = 'ok';
    let prefReads = 0;
    const row = (id: string, seq: number, at: number, text: string) => ({
      id, seq: String(seq), authorId: 'human', createdAt: new Date(at).toISOString(), content: [{ type: 'text', text }],
    });
    const t = setup({
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          prefReads += 1;
          if (prefMode === 'fail') return Promise.reject(new Error('REQUEST_TIMEOUT'));
          if (prefMode === 'hang') {
            return new Promise((_, reject) => {
              setTimeout(() => reject(new Error('REQUEST_TIMEOUT')), 15_000);
            });
          }
          return [{ key: 'companion.session-clear.v1', value: { clearedAtMs: baseMs + 10_000 }, revision: 1 }];
        }
        if (route.includes('/conversations/room-other/messages?')) {
          return [row('new', 2, baseMs + 11_000, 'new'), row('old', 1, baseMs + 9_000, 'old')];
        }
        return [];
      },
    });
    t.actors.push({ id: 'actor-2', kind: 'bot', externalId: 'bot_other', name: 'Other', homeDeviceId: 'laptop' });
    t.state.update('bot_other', 'actor-2', entry => { entry.roomId = 'room-other'; });

    const first = await t.runtime.readOwnRoomHistory('bot_other');
    expect(first).toMatchObject({ failed: null, snapshotBefore: '3' });
    expect(first?.messages.map(m => m.id)).toEqual(['new']);
    expect(prefReads).toBe(1);

    prefMode = 'hang';
    const cachedStart = Date.now();
    const cached = await t.runtime.readOwnRoomHistory('bot_other', '3');
    expect(Date.now() - cachedStart).toBe(0);
    expect(cached).toEqual(first);
    expect(prefReads).toBe(1);

    const headPending = t.runtime.readOwnRoomHistory('bot_other');
    await vi.advanceTimersByTimeAsync(0);
    expect(prefReads).toBe(1);
    expect(await headPending).toEqual(first);

    await vi.advanceTimersByTimeAsync(30_000);
    const expiredStart = Date.now();
    const expiredPending = t.runtime.readOwnRoomHistory('bot_other', '3');
    await vi.advanceTimersByTimeAsync(8_000);
    const expiredTimedOut = await expiredPending;
    expect(Date.now() - expiredStart).toBe(8_000);
    expect(expiredTimedOut).toEqual({
      messages: [],
      incomplete: false,
      failed: { teammateId: 'bot_other', teammateName: 'Other', code: 'TIMEOUT' },
    });

    prefMode = 'fail';
    await vi.advanceTimersByTimeAsync(30_000);
    const cold = setup({
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return Promise.reject(new Error('REQUEST_TIMEOUT'));
        }
        if (route.includes('/conversations/room-other/messages?')) {
          return [row('new', 2, baseMs + 11_000, 'new'), row('old', 1, baseMs + 9_000, 'old')];
        }
        return [];
      },
    });
    cold.actors.push({ id: 'actor-2', kind: 'bot', externalId: 'bot_other', name: 'Other', homeDeviceId: 'laptop' });
    cold.state.update('bot_other', 'actor-2', entry => { entry.roomId = 'room-other'; });
    const failedRead = await cold.runtime.readOwnRoomHistory('bot_other');
    expect(failedRead).toEqual({
      messages: [],
      incomplete: false,
      failed: { teammateId: 'bot_other', teammateName: 'Other', code: 'REQUEST_TIMEOUT' },
    });
  });

  it.each([undefined, '3'])('rejects cached remote history after transcript observes a newer boundary (before %s)', async before => {
    vi.useFakeTimers();
    const baseMs = Date.parse('2026-08-10T00:00:00Z');
    let clearAt = baseMs + 10_000;
    let offline = false;
    let historyCalls = 0;
    const row = (id: string, seq: number, at: number, text: string) => ({
      id, seq: String(seq), authorId: 'human', createdAt: new Date(at).toISOString(), content: [{ type: 'text', text }],
    });
    const t = setup({
      handler: (route, method) => {
        if (offline) throw new Error('NETWORK');
        if (route === '/preferences' && method === 'GET') {
          return [{ key: 'companion.session-clear.v1', value: { clearedAtMs: clearAt }, revision: 1 }];
        }
        if (route.includes('/conversations/room-other/messages?')) {
          historyCalls += 1;
          return [row('new', 2, baseMs + 11_000, 'new'), row('old', 1, baseMs + 9_000, 'old')];
        }
        return [];
      },
    });
    t.actors.push({ id: 'actor-2', kind: 'bot', externalId: 'bot_other', name: 'Other', homeDeviceId: 'laptop' });
    t.state.update('bot_other', 'actor-2', entry => { entry.roomId = 'room-other'; });

    const first = await t.runtime.readOwnRoomHistory('bot_other');
    expect(first?.messages.map(m => m.id)).toEqual(['new']);
    expect(historyCalls).toBe(1);

    offline = true;
    const unchanged = await t.runtime.readOwnRoomHistory('bot_other', before);
    expect(unchanged).toEqual(first);
    expect(historyCalls).toBe(1);

    offline = false;
    clearAt = baseMs + 20_000;
    await t.runtime.transcript('bot_other');
    offline = true;
    const stale = await t.runtime.readOwnRoomHistory('bot_other', before);
    expect(stale?.messages).toEqual([]);
    expect(stale?.failed?.code).toBe('NETWORK');
    offline = false;
    const cleared = await t.runtime.readOwnRoomHistory('bot_other', before);
    expect(cleared?.messages).toEqual([]);
    expect(cleared?.failed).toBeNull();
  });

  it.each([false, true])('leaves a companion owned by another installation on this device untouched (clear = %s)', async clearCloud => {
    const installRecord = { installationId: 'install-b', deviceId: 'desk' };
    const profileRecord = { name: 'Mia' };
    const messages = [{ id: 'm1', seq: '1', authorId: 'actor-1', createdAt: '2026-12-07T00:00:00Z' }];
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return [
            { key: COMPANION_INSTALL_KEY, value: installRecord, revision: 1 },
            { key: 'companion.profile.v1', value: profileRecord, revision: 2 },
          ];
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud })).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.order.filter(step => step.startsWith('PATCH'))).toEqual([]);
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(t.calls.filter(call => call.route === '/preferences' && call.method === 'GET')).toHaveLength(1);
    expect(t.actors[0]?.disabled).toBeFalsy();
    expect(installRecord).toEqual({ installationId: 'install-b', deviceId: 'desk' });
    expect(profileRecord).toEqual({ name: 'Mia' });
    expect(messages).toHaveLength(1);
    expect(t.sync()).toEqual({ off: false, since: 5 });
    expect(t.writeCloudSync).toHaveBeenLastCalledWith('bot_mia', true, 5, expect.any(Function));
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud })).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.calls.filter(call => call.route === '/preferences' && call.method === 'GET')).toHaveLength(1);
  });

  it.each([false, true])('does not claim or overwrite an installation record moved to another device while local actor is stale (clear = %s)', async clearCloud => {
    const installRecord = { installationId: 'install-x', deviceId: 'laptop' };
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return [{ key: COMPANION_INSTALL_KEY, value: installRecord, revision: 1 }];
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud })).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(installRecord).toEqual({ installationId: 'install-x', deviceId: 'laptop' });
    expect(t.sync()).toEqual({ off: false, since: 5 });
    expect(t.refresh).toHaveBeenCalledOnce();
  });

  it.each([false, true])('re-reads installation ownership instead of trusting stale cached mine (clear = %s)', async clearCloud => {
    let owner = 'install-a';
    const messages = [{ id: 'm1', seq: '1', authorId: 'actor-1', createdAt: '2026-12-07T00:00:00Z' }];
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return [
            { key: COMPANION_INSTALL_KEY, value: { installationId: owner, deviceId: 'desk' }, revision: owner === 'install-a' ? 1 : 2 },
            { key: 'companion.profile.v1', value: { name: 'Mia' }, revision: 2 },
          ];
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(true);

    owner = 'install-b';
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud })).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.order.filter(step => step.startsWith('PATCH'))).toEqual([]);
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(messages).toHaveLength(1);
    expect(t.sync()).toEqual({ off: false, since: 5 });
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
  });

  it.each([
    ['same-device install takeover', { installationId: 'install-b', deviceId: 'desk' }],
    ['another-device takeover with stale local actor', { installationId: 'install-x', deviceId: 'laptop' }],
  ] as const)('keeps sync off and preserves prior cleared marker when clearing after sync is already off (%s)', async (_label, owner) => {
    const t = setup({
      sync: { off: true, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return [
            { key: COMPANION_INSTALL_KEY, value: owner, revision: 1 },
            { key: 'companion.profile.v1', value: { name: 'Mia' }, revision: 2 },
          ];
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    t.actors[0]!.disabled = true;
    t.state.update('bot_mia', 'actor-1', entry => { entry.cloudCleared = true; });
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.sync()).toEqual({ off: true, since: 5 });
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.state.bot('bot_mia')?.cloudCleared).toBe(true);
    expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia', cleared: true }]);
  });

  it('rejects turning cloud sync back on when another installation on this device took over', async () => {
    const t = setup({
      sync: { off: true, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-b', deviceId: 'desk' }, revision: 1 }];
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    t.actors[0]!.disabled = true;
    expect(await t.runtime.setCloudSync('bot_mia', true)).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.order).toEqual([]);
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(t.sync()).toEqual({ off: true, since: 5 });
    expect(t.actors[0]?.disabled).toBe(true);
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
  });

  it.each(['values', 'disablePending', 'room'] as const)('stops background %s continuation when another installation owns the companion', async phase => {
    vi.useFakeTimers();
    let owner = 'install-a';
    const messages = [{ id: 'm1', seq: '1', authorId: 'human', deleted: false }];
    const t = setup({
      sync: { off: true, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return [
            { key: COMPANION_INSTALL_KEY, value: { installationId: owner, deviceId: 'desk' }, revision: owner === 'install-a' ? 1 : 2 },
            { key: 'companion.profile.v1', value: { name: 'Mia' }, revision: 2 },
          ];
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(true);

    owner = 'install-b';
    t.calls.length = 0;
    if (phase === 'values') {
      t.actors[0]!.disabled = true;
      t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; entry.cloudClear = { stage: 'values' }; });
      await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    } else if (phase === 'disablePending') {
      t.actors[0]!.disabled = false;
      t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; entry.cloudClear = { stage: 'room', disablePending: true }; });
      await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    } else {
      t.actors[0]!.disabled = true;
      t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; entry.cloudClear = { stage: 'room' }; });
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(t.calls.some(call => call.route.includes('/messages?'))).toBe(false);
    expect(messages).toHaveLength(1);
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.state.bot('bot_mia')?.cloudCleared).toBeUndefined();
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
  });

  it('ignores a delayed in-flight checkInstall response after setCloudSync records an ownership conflict', async () => {
    const delayed = Promise.withResolvers<unknown>();
    let reads = 0;
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          reads += 1;
          if (reads === 1) return delayed.promise;
          return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-b', deviceId: 'desk' }, revision: 2 }];
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(reads).toBe(1);

    expect(await t.runtime.setCloudSync('bot_mia', false)).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    expect(t.sync()).toEqual({ off: false, since: 5 });

    delayed.resolve([{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(false);
    await t.runtime.syncNow();
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
  });

  it('fails closed when a roomClears ownership read overlaps a foreground setCloudSync read carrying cached mine', async () => {
    vi.useFakeTimers();
    const roomRead = Promise.withResolvers<unknown>();
    const foregroundRead = Promise.withResolvers<unknown>();
    let reads = 0;
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          reads += 1;
          if (reads === 1) return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }];
          if (reads === 2) return roomRead.promise;
          if (reads === 3) return foregroundRead.promise;
          return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-b', deviceId: 'desk' }, revision: 2 }];
        }
        if (route.includes('/messages?')) return [{ id: 'm1', seq: '1', authorId: 'human', deleted: false }];
        if (method === 'DELETE') return {};
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(true);

    t.actors[0]!.disabled = true;
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; entry.cloudClear = { stage: 'room' }; });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads).toBe(2);

    const foreground = t.runtime.setCloudSync('bot_mia', false, { clearCloud: true });
    await vi.waitFor(() => expect(reads).toBe(3));

    roomRead.resolve([{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.calls.filter(call => call.method === 'DELETE')).toEqual([]);
    expect(t.calls.some(call => call.route.includes('/messages?'))).toBe(false);

    foregroundRead.resolve([{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-b', deviceId: 'desk' }, revision: 2 }]);
    expect(await foreground).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    expect(t.sync()).toEqual({ off: false, since: 5 });
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
  });

  it.each([false, true])('fails closed and backs off for 60s on transient 503 during ownership check (disablePending = %s)', async withDisablePending => {
    vi.useFakeTimers();
    let available = false;
    let reads = 0;
    const t = setup({
      sync: { off: !withDisablePending ? false : true, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          reads += 1;
          if (!available) throw rejection(503, 'SERVICE_UNAVAILABLE');
          return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }];
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    if (withDisablePending) {
      t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; entry.cloudClear = { stage: 'values', disablePending: true }; });
      await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    } else {
      expect(await t.runtime.setCloudSync('bot_mia', false)).toEqual({ ok: true });
    }
    expect(reads).toBe(1);
    expect(t.actors[0]?.disabled).toBeFalsy();

    await vi.advanceTimersByTimeAsync(15_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.advanceTimersByTimeAsync(15_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(reads).toBe(1);
    expect(t.calls.filter(call => call.method === 'PATCH')).toEqual([]);

    available = true;
    await vi.advanceTimersByTimeAsync(30_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(reads).toBe(2);
    expect(t.actors[0]?.disabled).toBe(true);

    t.state.update('bot_mia', 'actor-1', entry => { delete entry.cloudClear; });
    await vi.advanceTimersByTimeAsync(120_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(reads).toBe(2);
  });

  it.each([
    ['confirmed owner', [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }]],
    ['legacy unclaimed companion', []],
  ] as const)('lets the %s turn sync off and clear cloud data without writing installation records', async (_label, installRows) => {
    const messages = [{ id: 'm1', seq: '1', authorId: 'actor-1', createdAt: '2026-12-07T00:00:00Z' }];
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method, data) => {
        if (route === '/preferences' && method === 'GET') {
          return [...installRows, { key: 'companion.profile.v1', value: { name: 'Mia' }, revision: 2 }];
        }
        if (route === '/preferences' && method === 'POST') {
          t.order.push(`clear ${(data as { key: string }).key}`);
          return { revision: 3 };
        }
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return messages;
        if (method === 'DELETE') {
          t.order.push(`delete ${route.split('/').pop()}`);
          messages.length = 0;
          return {};
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: true });
    await vi.waitFor(() => expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia', cleared: true }]));
    expect(t.calls.some(call => call.method === 'POST'
      && call.route === '/preferences'
      && (call.data as { key?: string }).key === COMPANION_INSTALL_KEY)).toBe(false);
    expect(t.order).toContain('clear companion.profile.v1');
    expect(t.order).toContain('delete m1');
    expect(t.actors[0]?.disabled).toBe(true);
  });

  it('switches sync off and back on cleanly before any cloud actor is registered', async () => {
    const t = setup({ installationId: 'install-a' });
    t.actors.length = 0;
    expect(await t.runtime.setCloudSync('bot_mia', false)).toEqual({ ok: true });
    expect(t.sync()).toEqual({ off: true });
    expect(t.calls).toEqual([]);
    expect(await t.runtime.setCloudSync('bot_mia', true)).toEqual({ ok: true });
    expect(t.sync().off).toBe(false);
    expect(t.calls).toEqual([]);
  });

  it('aborts value clearing and skips re-disabling when the ownership epoch is superseded mid-clear', async () => {
    const firstTombstone = Promise.withResolvers<{ revision: number }>();
    let owner = 'install-a';
    const tombstoned: string[] = [];
    const t = setup({
      sync: { off: true, since: 5 },
      installationId: 'install-a',
      handler: (route, method, data) => {
        if (route === '/preferences' && method === 'GET') {
          return [
            { key: COMPANION_INSTALL_KEY, value: { installationId: owner, deviceId: 'desk' }, revision: owner === 'install-a' ? 1 : 2 },
            { key: 'companion.profile.v1', value: { name: 'Mia' }, revision: 2 },
            { key: 'companion.memory.v1:notes.md', value: { filename: 'notes.md', content: 'keep' }, revision: 3 },
          ];
        }
        if (route === '/preferences' && method === 'POST') {
          const key = (data as { key: string }).key;
          if (key === COMPANION_INSTALL_KEY) throw rejection(409, 'REVISION_CONFLICT', { revision: 2 });
          tombstoned.push(key);
          if (tombstoned.length === 1) return firstTombstone.promise;
          return { revision: 4 };
        }
        if (route === '/conversations') return { id: ROOM };
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    t.actors[0]!.disabled = true;
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; entry.cloudClear = { stage: 'values' }; });
    t.removeProfile();

    const clearing = t.runtime.reconcile([]);
    await vi.waitFor(() => expect(tombstoned).toEqual(['companion.profile.v1']));

    owner = 'install-b';
    await t.runtime.takeOver('bot_mia');

    firstTombstone.resolve({ revision: 3 });
    await clearing;

    expect(tombstoned).toEqual(['companion.profile.v1']);
    expect(t.calls.filter(call => call.method === 'PATCH').map(call => (call.data as { disabled?: boolean }).disabled))
      .not.toContain(true);
    expect(t.actors[0]?.disabled).toBe(false);
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
  });

  it('aborts value clearing before tombstoning when the full preferences read reveals another installation', async () => {
    let reads = 0;
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          reads += 1;
          const owner = reads === 1 ? 'install-a' : 'install-b';
          return [
            { key: COMPANION_INSTALL_KEY, value: { installationId: owner, deviceId: 'desk' }, revision: reads },
            { key: 'companion.profile.v1', value: { name: 'Mia' }, revision: 2 },
          ];
        }
        if (route === '/conversations') return { id: ROOM };
        throw new Error(`unexpected ${method} ${route}`);
      },
    });

    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true }))
      .toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.calls.filter(call => call.route === '/preferences' && call.method === 'POST')).toEqual([]);
    expect(t.calls.filter(call => call.method === 'PATCH').map(call => (call.data as { disabled?: boolean }).disabled))
      .toEqual([false]);
    expect(t.actors[0]?.disabled).toBe(false);
    expect(t.sync()).toEqual({ off: false, since: 5 });
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
  });

  it('aborts room message deletes when the ownership epoch is superseded mid-clear', async () => {
    vi.useFakeTimers();
    const firstDelete = Promise.withResolvers<Record<string, never>>();
    let owner = 'install-a';
    const deleted: string[] = [];
    const t = setup({
      sync: { off: true, since: 5 },
      installationId: 'install-a',
      handler: (route, method, data) => {
        if (route === '/preferences' && method === 'GET') {
          return [
            { key: COMPANION_INSTALL_KEY, value: { installationId: owner, deviceId: 'desk' }, revision: owner === 'install-a' ? 1 : 2 },
            { key: 'companion.profile.v1', value: { name: 'Mia', description: '', soul: '', systemPrompt: '', user: '' }, revision: 1 },
          ];
        }
        if (route === '/preferences' && method === 'POST') {
          if ((data as { key?: string }).key === COMPANION_INSTALL_KEY) {
            throw rejection(409, 'REVISION_CONFLICT', { revision: 2 });
          }
          return { revision: 2 };
        }
        if (route.includes('/messages?')) {
          return [
            { id: 'm1', seq: '1', authorId: 'human', deleted: false },
            { id: 'm2', seq: '2', authorId: 'human', deleted: false },
          ];
        }
        if (method === 'DELETE') {
          const id = route.split('/').pop()!;
          deleted.push(id);
          if (deleted.length === 1) return firstDelete.promise;
          return {};
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    t.actors[0]!.disabled = true;
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; entry.cloudClear = { stage: 'room' }; });

    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(deleted).toEqual(['m2']));

    owner = 'install-b';
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true }))
      .toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });

    firstDelete.resolve({});
    await vi.advanceTimersByTimeAsync(0);

    expect(deleted).toEqual(['m2']);
    expect(t.state.bot('bot_mia')?.cloudCleared).toBeUndefined();
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
  });

  it('preserves an already-off { off, since } when conflict refresh reconciles against a cross-device home', async () => {
    const t = setup({
      sync: { off: true, since: 5 },
      patch: () => {
        throw rejection(409, 'HOME_DEVICE_CONFLICT', { homeDeviceId: 'laptop' });
      },
    });
    const reconciled = Promise.withResolvers<void>();
    t.refresh.mockImplementation(async () => {
      await Promise.resolve();
      t.actors[0]!.homeDeviceId = 'laptop';
      await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
      reconciled.resolve();
    });

    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true }))
      .toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'laptop' });
    await reconciled.promise;
    expect(t.sync()).toEqual({ off: true, since: 5 });
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
  });

  it.each([[null], [{}], [[null]], [[{ value: 1 }]]] as const)('fails closed on malformed /preferences responses (%j)', async malformed => {
    vi.useFakeTimers();
    let reads = 0;
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          reads += 1;
          return malformed;
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });

    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: true });
    expect(reads).toBe(1);
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(t.actors[0]?.disabled).toBeFalsy();

    await vi.advanceTimersByTimeAsync(30_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(reads).toBe(1);

    t.actors[0]!.disabled = true;
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; entry.cloudClear = { stage: 'room' }; });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads).toBe(2);
    expect(t.calls.filter(call => call.method === 'DELETE')).toEqual([]);
    expect(t.state.bot('bot_mia')?.cloudCleared).toBeUndefined();
  });

  it.each([
    null,
    {},
    { installationId: '' },
    { installationId: '   ' },
    { installationId: 123 },
    { installationId: 'install-a', deviceId: '' },
  ] as const)('fails closed when an existing installation record lacks valid identifiers (%j)', async invalidRecord => {
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return [
            { key: COMPANION_INSTALL_KEY, value: invalidRecord, revision: 1 },
            { key: 'companion.profile.v1', value: { name: 'Mia' }, revision: 2 },
          ];
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });

    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true }))
      .toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(t.sync()).toEqual({ off: false, since: 5 });
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();

    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(false);
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
  });

  it.each([
    [[{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' } }]],
    [[{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: -1 }]],
    [[{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1.5 }]],
  ] as const)('rejects preference rows with missing, negative, or fractional revisions (%j)', async malformedRows => {
    vi.useFakeTimers();
    let reads = 0;
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          reads += 1;
          return malformedRows;
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });

    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: true });
    expect(reads).toBe(1);
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(t.actors[0]?.disabled).toBeFalsy();

    await vi.advanceTimersByTimeAsync(30_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(reads).toBe(1);
  });

  it.each(['malformed-row', 'invalid-json'] as const)(
    'skips disable PATCH and invalidates the initial epoch when full GET /preferences fails decoding (%s)',
    async failureKind => {
      vi.useFakeTimers();
      let reads = 0;
      let owner = 'install-a';
      let failFullRead = true;
      const t = setup({
        sync: { off: false, since: 5 },
        installationId: 'install-a',
        handler: (route, method) => {
          if (route === '/preferences' && method === 'GET') {
            reads += 1;
            if (reads === 2 && failFullRead) {
              if (failureKind === 'invalid-json') {
                throw Object.assign(new Error('INVALID_CHAT_RESPONSE'), { status: 502 });
              }
              return [{ key: 'companion.profile.v1', value: { name: 'Mia' } }];
            }
            return [{ key: COMPANION_INSTALL_KEY, value: { installationId: owner, deviceId: 'desk' }, revision: owner === 'install-a' ? 1 : 2 }];
          }
          if (route === '/conversations') return { id: ROOM };
          throw new Error(`unexpected ${method} ${route}`);
        },
      });

      expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: true });
      expect(reads).toBe(2);
      expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(false);
      expect(t.calls.filter(call => call.method === 'PATCH').map(call => (call.data as { disabled?: boolean }).disabled))
        .toEqual([false]);
      expect(t.actors[0]?.disabled).toBe(false);
      expect(t.state.bot('bot_mia')?.cloudClear).toEqual({ stage: 'values', disablePending: true });

      await vi.advanceTimersByTimeAsync(30_000);
      await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
      expect(reads).toBe(2);

      failFullRead = false;
      owner = 'install-b';
      await vi.advanceTimersByTimeAsync(30_000);
      await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
      expect(reads).toBe(3);
      expect(t.calls.filter(call => call.method === 'PATCH').map(call => (call.data as { disabled?: boolean }).disabled))
        .toEqual([false]);
      expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
      expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    },
  );

  it.each(['foreground', 'background'] as const)(
    'stops tombstone retry and skips disable PATCH on a 409 revision conflict after a remote same-device takeover (%s)',
    async mode => {
      let serverOwner = 'install-a';
      let installRevision = 1;
      let profileValue: unknown = { name: 'Mia v2' };
      let profileRevision = 2;
      let memoryValue: unknown = 'note-v1';
      let memoryRevision = 1;
      const t = setup({
        sync: mode === 'foreground' ? { off: false, since: 5 } : { off: true, since: 5 },
        installationId: 'install-a',
        handler: (route, method, data) => {
          if (route === '/preferences' && method === 'GET') {
            return [
              { key: COMPANION_INSTALL_KEY, value: { installationId: serverOwner, deviceId: 'desk' }, revision: installRevision },
              { key: 'companion.profile.v1', value: profileValue, revision: profileRevision },
              { key: 'companion.memory.v1:a.md', value: memoryValue, revision: memoryRevision },
            ];
          }
          if (route === '/conversations' && method === 'POST') return { id: ROOM };
          if (route === '/preferences' && method === 'POST') {
            const body = data as { key: string; expectedRevision: number; value: unknown };
            if (body.key === 'companion.profile.v1' && body.expectedRevision === 2) {
              serverOwner = 'install-b';
              installRevision = 2;
              profileValue = { name: 'Mia v3 from B' };
              profileRevision = 3;
              throw rejection(409, 'REVISION_CONFLICT', { revision: 3 });
            }
            if (body.key === 'companion.profile.v1') {
              profileValue = body.value;
              profileRevision = body.expectedRevision + 1;
            } else if (body.key === 'companion.memory.v1:a.md') {
              memoryValue = body.value;
              memoryRevision = body.expectedRevision + 1;
            }
            return { revision: body.expectedRevision + 1 };
          }
          throw new Error(`unexpected ${method} ${route}`);
        },
      });

      if (mode === 'foreground') {
        await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
        await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
        expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(true);
        expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({
          ok: false,
          code: 'HOME_CONFLICT',
          homeDeviceId: 'desk',
        });
        expect(t.sync()).toEqual({ off: false, since: 5 });
        expect(t.refresh).toHaveBeenCalledOnce();
      } else {
        t.state.update('bot_mia', 'actor-1', entry => { entry.cloudClear = { stage: 'values' }; });
        await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
        expect(t.sync()).toEqual({ off: true, since: 5 });
      }

      const writes = t.calls
        .filter(call => call.route === '/preferences' && call.method === 'POST')
        .map(call => call.data as { key: string; expectedRevision: number; value: unknown });
      expect(writes.map(write => [write.key, write.expectedRevision, write.value])).toEqual([
        ['companion.profile.v1', 2, null],
      ]);
      expect(profileValue).toEqual({ name: 'Mia v3 from B' });
      expect(profileRevision).toBe(3);
      expect(memoryValue).toBe('note-v1');
      expect(t.calls.filter(call => call.method === 'PATCH').map(call => (call.data as { disabled?: boolean }).disabled))
        .toEqual([false]);
      expect(t.actors[0]?.disabled).toBe(false);
      expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
      expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(false);
      expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    },
  );

  it('re-verifies ownership before retrying a 409 revision conflict and completes clear when still owned', async () => {
    let profileValue: unknown = { name: 'Mia v2' };
    let profileRevision = 2;
    let conflicted = false;
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method, data) => {
        if (route === '/preferences' && method === 'GET') {
          return [
            { key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 },
            { key: 'companion.profile.v1', value: profileValue, revision: profileRevision },
          ];
        }
        if (route === '/conversations' && method === 'POST') return { id: ROOM };
        if (route.startsWith(`/conversations/${ROOM}/messages?`) && method === 'GET') return [];
        if (route === '/preferences' && method === 'POST') {
          const body = data as { key: string; expectedRevision: number; value: unknown };
          if (body.key === 'companion.profile.v1' && !conflicted) {
            conflicted = true;
            profileRevision = 3;
            throw rejection(409, 'REVISION_CONFLICT', { revision: 3 });
          }
          profileValue = body.value;
          profileRevision = body.expectedRevision + 1;
          return { revision: profileRevision };
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });

    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: true });
    await vi.waitFor(() => expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia', cleared: true }]));
    const writes = t.calls
      .filter(call => call.route === '/preferences' && call.method === 'POST')
      .map(call => call.data as { key: string; expectedRevision: number; value: unknown });
    expect(writes.map(write => [write.key, write.expectedRevision, write.value])).toEqual([
      ['companion.profile.v1', 2, null],
      ['companion.profile.v1', 3, null],
    ]);
    expect(profileValue).toBeNull();
    expect(t.calls.filter(call => call.route === '/preferences' && call.method === 'GET'))
      .toHaveLength(5);
    expect(t.calls.filter(call => call.method === 'PATCH').map(call => (call.data as { disabled?: boolean }).disabled))
      .toEqual([false, true]);
  });

  it('skips tombstone retry, skips disable PATCH, and backs off for 60s when ownership recheck after a 409 fails', async () => {
    vi.useFakeTimers();
    let reads = 0;
    let failRecheck = true;
    let serverOwner = 'install-a';
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method, data) => {
        if (route === '/preferences' && method === 'GET') {
          reads += 1;
          if (reads === 3 && failRecheck) {
            throw Object.assign(new Error('UNAVAILABLE'), { status: 503 });
          }
          return [
            { key: COMPANION_INSTALL_KEY, value: { installationId: serverOwner, deviceId: 'desk' }, revision: serverOwner === 'install-a' ? 1 : 2 },
            { key: 'companion.profile.v1', value: { name: 'Mia v2' }, revision: 2 },
          ];
        }
        if (route === '/conversations' && method === 'POST') return { id: ROOM };
        if (route === '/preferences' && method === 'POST') {
          const body = data as { key: string; expectedRevision: number; value: unknown };
          if (body.expectedRevision === 2) {
            throw rejection(409, 'REVISION_CONFLICT', { revision: 3 });
          }
          return { revision: body.expectedRevision + 1 };
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });

    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: true });
    expect(reads).toBe(3);
    expect(t.calls.filter(call => call.route === '/preferences' && call.method === 'POST')).toHaveLength(1);
    expect(t.calls.filter(call => call.method === 'PATCH').map(call => (call.data as { disabled?: boolean }).disabled))
      .toEqual([false]);
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(false);
    expect(t.state.bot('bot_mia')?.cloudClear).toEqual({ stage: 'values', disablePending: true });

    await vi.advanceTimersByTimeAsync(30_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(reads).toBe(3);

    failRecheck = false;
    serverOwner = 'install-b';
    await vi.advanceTimersByTimeAsync(30_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(reads).toBe(4);
    expect(t.calls.filter(call => call.method === 'PATCH').map(call => (call.data as { disabled?: boolean }).disabled))
      .toEqual([false]);
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
  });

  it('re-verifies ownership and skips disable PATCH when companion-store tombstone hits a 409 after remote takeover', async () => {
    let serverOwner = 'install-a';
    let storeValue: unknown = 'large-v2';
    let storeRevision = 2;
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      storeEnabled: () => true,
      handler: (route, method, data) => {
        if (route === '/preferences' && method === 'GET') {
          return [{ key: COMPANION_INSTALL_KEY, value: { installationId: serverOwner, deviceId: 'desk' }, revision: serverOwner === 'install-a' ? 1 : 2 }];
        }
        if (route === '/conversations' && method === 'POST') return { id: ROOM };
        if (route.startsWith('/companion-store/changes?') && method === 'GET') {
          return {
            entries: [{ key: 'companion.memory.v1:large.md', hash: storedValueHash(storeValue, 0), revision: storeRevision }],
            cursor: '1',
            hasMore: false,
          };
        }
        if (route === '/companion-store/entry' && method === 'POST') {
          const body = data as { expectedRevision: number; value: unknown };
          if (body.expectedRevision === 2) {
            serverOwner = 'install-b';
            storeValue = 'large-v3-from-b';
            storeRevision = 3;
            throw rejection(409, 'REVISION_CONFLICT', { revision: 3 });
          }
          storeValue = body.value;
          storeRevision = body.expectedRevision + 1;
          return { revision: storeRevision };
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });

    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(true);

    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({
      ok: false,
      code: 'HOME_CONFLICT',
      homeDeviceId: 'desk',
    });
    expect(t.calls.filter(call => call.route === '/companion-store/entry' && call.method === 'POST')).toHaveLength(1);
    expect(storeValue).toBe('large-v3-from-b');
    expect(t.calls.filter(call => call.method === 'PATCH').map(call => (call.data as { disabled?: boolean }).disabled))
      .toEqual([false]);
    expect(t.actors[0]?.disabled).toBe(false);
    expect(t.sync()).toEqual({ off: false, since: 5 });
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(false);
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
  });

  it.each([
    ['foreground-after-full-preferences', 'foreground', false],
    ['foreground-during-store-changes-page', 'foreground', true],
    ['background-during-store-changes-page', 'background', false],
  ] as const)(
    'skips companion-store tombstones and disable PATCH without any 409 when remote takeover writes store v3 before tombstoning (%s)',
    async (scenario, mode, paginated) => {
      let serverOwner = 'install-a';
      let installRevision = 1;
      let storeValue: unknown = 'large-v2';
      let storeRevision = 2;
      let prefGetCount = 0;
      const switchToB = () => {
        serverOwner = 'install-b';
        installRevision = 2;
        storeValue = 'large-v3-from-b';
        storeRevision = 3;
      };
      const t = setup({
        sync: mode === 'foreground' ? { off: false, since: 5 } : { off: true, since: 5 },
        installationId: 'install-a',
        storeEnabled: () => true,
        handler: (route, method, data) => {
          if (route === '/preferences' && method === 'GET') {
            prefGetCount += 1;
            const rows = [
              { key: COMPANION_INSTALL_KEY, value: { installationId: serverOwner, deviceId: 'desk' }, revision: installRevision },
            ];
            const fullPreferencesOrdinal = mode === 'foreground' ? 3 : 2;
            if (scenario === 'foreground-after-full-preferences' && prefGetCount === fullPreferencesOrdinal) {
              switchToB();
            }
            return rows;
          }
          if (route === '/conversations' && method === 'POST') return { id: ROOM };
          if (route.startsWith('/companion-store/changes?') && method === 'GET') {
            if (paginated && route.includes('after=0')) {
              return {
                entries: [{ key: 'companion.memory.v1:old.md', hash: TOMBSTONE_HASH, revision: 1 }],
                cursor: 'page-2',
                hasMore: true,
              };
            }
            if (scenario !== 'foreground-after-full-preferences') {
              switchToB();
            }
            return {
              entries: [{ key: 'companion.memory.v1:large.md', hash: storedValueHash(storeValue, 0), revision: storeRevision }],
              cursor: 'done',
              hasMore: false,
            };
          }
          if (route === '/companion-store/entry' && method === 'POST') {
            const body = data as { expectedRevision: number; value: unknown };
            if (body.expectedRevision !== storeRevision) {
              throw rejection(409, 'REVISION_CONFLICT', { revision: storeRevision });
            }
            storeValue = body.value;
            storeRevision = body.expectedRevision + 1;
            return { revision: storeRevision };
          }
          throw new Error(`unexpected ${method} ${route}`);
        },
      });

      if (mode === 'foreground') {
        await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
        await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
        expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(true);
        expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({
          ok: false,
          code: 'HOME_CONFLICT',
          homeDeviceId: 'desk',
        });
        expect(t.sync()).toEqual({ off: false, since: 5 });
        expect(t.refresh).toHaveBeenCalledOnce();
      } else {
        t.state.update('bot_mia', 'actor-1', entry => { entry.cloudClear = { stage: 'values' }; });
        await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
        expect(t.sync()).toEqual({ off: true, since: 5 });
      }

      expect(t.calls.filter(call => call.route === '/companion-store/entry' && call.method === 'POST')).toEqual([]);
      expect(storeValue).toBe('large-v3-from-b');
      expect(storeRevision).toBe(3);
      expect(t.calls.filter(call => call.method === 'PATCH').map(call => (call.data as { disabled?: boolean }).disabled))
        .toEqual([false]);
      expect(t.actors[0]?.disabled).toBe(false);
      expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
      expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(false);
      expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    },
  );

  it('skips companion-store tombstones, skips disable PATCH, and backs off for 60s when post-store-revisions ownership recheck fails', async () => {
    vi.useFakeTimers();
    let reads = 0;
    let failRecheck = true;
    let serverOwner = 'install-a';
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      storeEnabled: () => true,
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          reads += 1;
          if (reads === 3 && failRecheck) {
            throw Object.assign(new Error('UNAVAILABLE'), { status: 503 });
          }
          return [{ key: COMPANION_INSTALL_KEY, value: { installationId: serverOwner, deviceId: 'desk' }, revision: serverOwner === 'install-a' ? 1 : 2 }];
        }
        if (route === '/conversations' && method === 'POST') return { id: ROOM };
        if (route.startsWith('/companion-store/changes?') && method === 'GET') {
          return {
            entries: [{ key: 'companion.memory.v1:large.md', hash: storedValueHash('large-v3', 0), revision: 3 }],
            cursor: '1',
            hasMore: false,
          };
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });

    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: true });
    expect(reads).toBe(3);
    expect(t.calls.filter(call => call.route === '/companion-store/entry' && call.method === 'POST')).toEqual([]);
    expect(t.calls.filter(call => call.method === 'PATCH').map(call => (call.data as { disabled?: boolean }).disabled))
      .toEqual([false]);
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(false);
    expect(t.state.bot('bot_mia')?.cloudClear).toEqual({ stage: 'values', disablePending: true });

    await vi.advanceTimersByTimeAsync(30_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(reads).toBe(3);

    failRecheck = false;
    serverOwner = 'install-b';
    await vi.advanceTimersByTimeAsync(30_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(reads).toBe(4);
    expect(t.calls.filter(call => call.method === 'PATCH').map(call => (call.data as { disabled?: boolean }).disabled))
      .toEqual([false]);
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
  });

  it('preserves the room clear checkpoint and finishes deleting messages after temporary actor registry invalidation', async () => {
    vi.useFakeTimers();
    const messages = [
      { id: 'm1', seq: '1', authorId: 'human', createdAt: '2026-12-07T00:00:00Z', deleted: false },
      { id: 'm2', seq: '2', authorId: 'human', createdAt: '2026-12-07T00:00:01Z', deleted: false },
      { id: 'm3', seq: '3', authorId: 'human', createdAt: '2026-12-07T00:00:02Z', deleted: false },
    ];
    const deleted: string[] = [];
    let savedActor: CompanionRuntimeActor | undefined;
    let invalidatedOnce = false;
    const t = setup({
      sync: { off: true, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }];
        }
        if (route.startsWith(`/conversations/${ROOM}/messages?`) && method === 'GET') {
          const before = new URL(`https://chat.invalid${route}`).searchParams.get('before');
          return messages.filter(message => !before || Number(message.seq) < Number(before)).reverse();
        }
        if (method === 'DELETE') {
          const id = route.split('/').pop()!;
          deleted.push(id);
          const hit = messages.find(message => message.id === id);
          if (hit) hit.deleted = true;
          if (!invalidatedOnce && id === 'm3') {
            invalidatedOnce = true;
            savedActor = t.actors.pop();
          }
          return {};
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    t.actors[0]!.disabled = true;
    t.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.cloudClear = { stage: 'room' };
    });

    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(deleted).toEqual(['m3']);
    expect(t.state.bot('bot_mia')?.cloudClear).toEqual({ stage: 'room', before: '3' });
    expect(t.runtime.isShadowed('bot_mia')).toBe(false);

    t.actors.push(savedActor!);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(deleted).toEqual(['m3', 'm2', 'm1']);
    expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia', cleared: true }]);
  });

  it('preserves pending values clear and sync-off state when the actor registry is temporarily unavailable mid-clear', async () => {
    vi.useFakeTimers();
    let savedActor: CompanionRuntimeActor | undefined;
    let invalidatedOnce = false;
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return [
            { key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 },
            { key: 'companion.profile.v1', value: { name: 'Mia' }, revision: 2 },
          ];
        }
        if (route === '/conversations' && method === 'POST') {
          if (!invalidatedOnce) {
            invalidatedOnce = true;
            savedActor = t.actors.pop();
          }
          return { id: ROOM };
        }
        if (route === '/preferences' && method === 'POST') return { revision: 3 };
        if (route.startsWith(`/conversations/${ROOM}/messages?`) && method === 'GET') return [];
        throw new Error(`unexpected ${method} ${route}`);
      },
    });

    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: true });
    expect(t.sync().off).toBe(true);
    expect(t.state.bot('bot_mia')?.cloudClear).toEqual({ stage: 'values', disablePending: true });
    expect(t.calls.filter(call => call.route === '/preferences' && call.method === 'POST')).toEqual([]);

    t.actors.push(savedActor!);
    await vi.advanceTimersByTimeAsync(60_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.advanceTimersByTimeAsync(30_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia', cleared: true }]);
  });

  it.each(['first-page', 'second-page'] as const)(
    'skips room message DELETEs and cleared marker when remote ownership changes during message page GET (%s)',
    async takeoverPage => {
      vi.useFakeTimers();
      let serverOwner = 'install-a';
      const firstPage = Array.from({ length: 100 }, (_, index) => ({
        id: `p1-${index + 1}`,
        seq: String(102 + index),
        authorId: 'human',
        createdAt: '2026-12-07T00:00:00Z',
        deleted: index < 2,
      }));
      const secondPage = [
        { id: 'b-m1', seq: '1', authorId: 'human', createdAt: '2026-12-07T00:00:00Z', deleted: false },
        { id: 'b-m2', seq: '2', authorId: 'human', createdAt: '2026-12-07T00:00:01Z', deleted: false },
      ];
      const deleted: string[] = [];
      const t = setup({
        sync: { off: true, since: 5 },
        installationId: 'install-a',
        handler: (route, method) => {
          if (route === '/preferences' && method === 'GET') {
            return [{ key: COMPANION_INSTALL_KEY, value: { installationId: serverOwner, deviceId: 'desk' }, revision: serverOwner === 'install-a' ? 1 : 2 }];
          }
          if (route.startsWith(`/conversations/${ROOM}/messages?`) && method === 'GET') {
            const before = new URL(`https://chat.invalid${route}`).searchParams.get('before');
            if (takeoverPage === 'first-page') {
              serverOwner = 'install-b';
              return secondPage;
            }
            if (!before) {
              return firstPage;
            }
            serverOwner = 'install-b';
            return secondPage;
          }
          if (method === 'DELETE') {
            deleted.push(route.split('/').pop()!);
            return {};
          }
          throw new Error(`unexpected ${method} ${route}`);
        },
      });
      t.actors[0]!.disabled = true;
      t.state.update('bot_mia', 'actor-1', entry => {
        entry.roomId = ROOM;
        entry.cloudClear = { stage: 'room' };
      });

      await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
      await vi.advanceTimersByTimeAsync(30_000);

      if (takeoverPage === 'first-page') {
        expect(deleted).toEqual([]);
      } else {
        expect(deleted).toHaveLength(98);
        expect(deleted).not.toContain('b-m1');
        expect(deleted).not.toContain('b-m2');
      }
      expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
      expect(t.state.bot('bot_mia')?.cloudCleared).toBeUndefined();
      expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia' }]);
      expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(false);
      expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    },
  );

  it('preserves room clear cursor and pending clear when post-page-read ownership recheck fails transiently', async () => {
    vi.useFakeTimers();
    let reads = 0;
    let failPageRecheck = true;
    const messages = [
      { id: 'm3', seq: '3', authorId: 'human', createdAt: '2026-12-07T00:00:00Z', deleted: false },
      { id: 'm4', seq: '4', authorId: 'human', createdAt: '2026-12-07T00:00:01Z', deleted: false },
    ];
    const deleted: string[] = [];
    const t = setup({
      sync: { off: true, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          reads += 1;
          if (reads === 2 && failPageRecheck) {
            throw Object.assign(new Error('UNAVAILABLE'), { status: 503 });
          }
          return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }];
        }
        if (route.startsWith(`/conversations/${ROOM}/messages?`) && method === 'GET') {
          const before = new URL(`https://chat.invalid${route}`).searchParams.get('before');
          return messages.filter(message => !before || Number(message.seq) < Number(before)).reverse();
        }
        if (method === 'DELETE') {
          const id = route.split('/').pop()!;
          deleted.push(id);
          const hit = messages.find(message => message.id === id);
          if (hit) hit.deleted = true;
          return {};
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    t.actors[0]!.disabled = true;
    t.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.cloudClear = { stage: 'room', before: '5' };
    });

    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(deleted).toEqual([]);
    expect(t.state.bot('bot_mia')?.cloudClear).toEqual({ stage: 'room', before: '5' });
    expect(t.state.bot('bot_mia')?.cloudCleared).toBeUndefined();
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(false);

    failPageRecheck = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(deleted).toEqual(['m4', 'm3']);
    expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia', cleared: true }]);
  });

  it('re-verifies ownership before trailing disable PATCH when remote takeover happens during a 200 tombstone POST', async () => {
    let serverOwner = 'install-a';
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method, data) => {
        if (route === '/preferences' && method === 'GET') {
          return [
            { key: COMPANION_INSTALL_KEY, value: { installationId: serverOwner, deviceId: 'desk' }, revision: serverOwner === 'install-a' ? 1 : 2 },
            { key: 'companion.profile.v1', value: { name: 'Mia v2' }, revision: 2 },
          ];
        }
        if (route === '/conversations' && method === 'POST') return { id: ROOM };
        if (route === '/preferences' && method === 'POST') {
          const body = data as { expectedRevision: number };
          serverOwner = 'install-b';
          return { revision: body.expectedRevision + 1 };
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });

    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(true);

    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({
      ok: false,
      code: 'HOME_CONFLICT',
      homeDeviceId: 'desk',
    });
    expect(t.calls.filter(call => call.method === 'PATCH').map(call => (call.data as { disabled?: boolean }).disabled))
      .toEqual([false]);
    expect(t.actors[0]?.disabled).toBe(false);
    expect(t.sync()).toEqual({ off: false, since: 5 });
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
  });

  it('rehydrates pruned cloud history before disabling cloud sync and aborts clear if rehydration fails', async () => {
    let failHistory = true;
    const cloudMessages = [
      { id: 'c2', seq: '2', authorId: 'actor-1', createdAt: '2026-10-02T00:00:00Z', content: [{ type: 'text', text: 'newer' }] },
      { id: 'c1', seq: '1', authorId: 'human', createdAt: '2026-08-01T00:00:00Z', content: [{ type: 'text', text: 'pruned history' }] },
    ];
    const deletedIds: string[] = [];
    const t = setup({
      handler: (route, method) => {
        if (route === '/preferences') return method === 'GET' ? [] : { revision: 1 };
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) {
          if (failHistory) throw new Error('NETWORK_DOWN');
          return cloudMessages;
        }
        if (method === 'DELETE' && route.startsWith(`/conversations/${ROOM}/messages/`)) {
          deletedIds.push(route.split('/').at(-1)!);
          return {};
        }
        return {};
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.localPrunedBefore = Date.parse('2026-09-01T00:00:00Z');
    });

    const failed = await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true });
    expect(failed.ok).toBe(false);
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(deletedIds).toEqual([]);
    expect(t.state.bot('bot_mia')?.localPrunedBefore).toBe(Date.parse('2026-09-01T00:00:00Z'));

    failHistory = false;
    const succeeded = await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true });
    expect(succeeded).toEqual({ ok: true });
    expect(t.local.rows.map(row => row.clientId)).toEqual(['cloud-history:c1', 'cloud-history:c2']);
    expect(t.state.bot('bot_mia')?.localPrunedBefore).toBeUndefined();
    await vi.waitFor(() => expect(deletedIds).toEqual(['c2', 'c1']));
  });

  it('blocks background roomClears deletion until pruned cloud history is rehydrated', async () => {
    vi.useFakeTimers();
    let failHistory = true;
    const deletedIds: string[] = [];
    const cloudMessages = [
      { id: 'c1', seq: '1', authorId: 'human', createdAt: '2026-08-01T00:00:00Z', content: [{ type: 'text', text: 'archived in cloud' }] },
    ];
    const t = setup({
      sync: { off: true },
      handler: (route, method) => {
        if (route === '/preferences') return method === 'GET' ? [] : { revision: 1 };
        if (route.includes('/messages?')) {
          if (failHistory) throw new Error('REHYDRATE_TEMP_FAIL');
          return cloudMessages;
        }
        if (method === 'DELETE' && route.startsWith(`/conversations/${ROOM}/messages/`)) {
          deletedIds.push(route.split('/').at(-1)!);
          return {};
        }
        return {};
      },
    });
    t.actors[0]!.disabled = true;
    t.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.localPrunedBefore = Date.parse('2026-09-01T00:00:00Z');
      entry.cloudClear = { stage: 'room' };
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(deletedIds).toEqual([]);
    expect(t.state.bot('bot_mia')?.localPrunedBefore).toBe(Date.parse('2026-09-01T00:00:00Z'));
    expect(t.state.bot('bot_mia')?.cloudClear).toEqual({ stage: 'room' });

    failHistory = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.local.rows.map(row => row.clientId)).toEqual(['cloud-history:c1']);
    expect(t.state.bot('bot_mia')?.localPrunedBefore).toBeUndefined();
    expect(deletedIds).toEqual(['c1']);
    expect(t.state.bot('bot_mia')?.cloudCleared).toBe(true);
  });

  it('uses incremental import for receivePrivateReport without resurrecting pruned older messages', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    let messageCalls = 0;
    const t = setup({
      rows: [{ id: 'local-latest', createdAt: now - 60_000 }],
      handler: (route) => {
        if (route.includes(`/conversations/${ROOM}/messages?`)) {
          messageCalls += 1;
          return [
            { id: 'r-new', seq: '200', authorId: 'actor-1', createdAt: new Date(now).toISOString(), content: [{ type: 'text', text: 'fresh report' }] },
            { id: 'r-old', seq: '100', authorId: 'human', createdAt: new Date(now - 86_400_000).toISOString(), content: [{ type: 'text', text: 'old pruned msg' }] },
          ];
        }
        return [];
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.localPrunedBefore = now - 3_600_000;
    });

    expect(await t.runtime.receivePrivateReport('bot_mia')).toBe(true);
    expect(messageCalls).toBe(1);
    expect(t.local.rows.map(row => row.clientId)).toEqual(['cloud-history:r-new']);
    expect(t.state.bot('bot_mia')?.localPrunedBefore).toBe(now - 3_600_000);
  });

  it('backfills history omitted by an incremental report before clearing its cloud room', async () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-10-29T06:00:00Z');
    const messages = Array.from({ length: 250 }, (_, index) => ({
      id: `report-${250 - index}`, seq: String(250 - index), authorId: 'actor-1',
      createdAt: new Date(now - index * 1_000).toISOString(), content: [{ type: 'text', text: 'report' }],
    }));
    const deleted = new Set<string>();
    const requestedPages: string[] = [];
    const reportPageStarted = Promise.withResolvers<void>();
    const releaseReportPage = Promise.withResolvers<void>();
    let pauseReportPage = true;
    let failHistory = false;
    const t = setup({
      rows: [{ id: 'local-latest', createdAt: now - 300_000 }],
      handler: (route, method) => {
        if (route === '/preferences') return method === 'GET' ? [] : { revision: 1 };
        if (route.includes(`/conversations/${ROOM}/messages?`)) {
          requestedPages.push(route);
          if (failHistory) throw new Error('NETWORK_DOWN');
          const before = /before=(\d+)/.exec(route)?.[1];
          const page = messages.filter(row => !deleted.has(row.id) && (!before || BigInt(row.seq) < BigInt(before))).slice(0, 100);
          if (before && pauseReportPage) {
            pauseReportPage = false;
            reportPageStarted.resolve();
            return releaseReportPage.promise.then(() => page);
          }
          return page;
        }
        if (method === 'DELETE' && route.startsWith(`/conversations/${ROOM}/messages/`)) {
          expect(t.local.rows).toHaveLength(250);
          deleted.add(route.split('/').at(-1)!);
        }
        return {};
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });

    const report = t.runtime.receivePrivateReport('bot_mia');
    await reportPageStarted.promise;
    expect(requestedPages).toHaveLength(2);
    const rejectedClear = t.runtime.setCloudSync('bot_mia', false, { clearCloud: true });
    failHistory = true;
    releaseReportPage.resolve();
    expect(await report).toBe(true);
    expect(t.local.rows).toHaveLength(200);
    expect(t.state.bot('bot_mia')?.localPrunedBefore).toBe(now - 199_000);

    expect(await rejectedClear).toMatchObject({ ok: false });
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(deleted.size).toBe(0);

    failHistory = false;
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(deleted.size).toBe(250);
    expect(new Set(t.local.rows.map(row => row.clientId))).toEqual(new Set(messages.map(row => `cloud-history:${row.id}`)));
    expect(t.state.bot('bot_mia')?.localPrunedBefore).toBeUndefined();
  });

  it('includes pruned local-home companions in searchOtherRooms and supports searchLocalRooms while excluding localOnly', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    const t = setup({
      handler: (route) => {
        if (route.includes(`/conversations/${ROOM}/search?`)) {
          return [{ id: 's-old', seq: '100', authorId: 'human', createdAt: new Date(now - 86_400_000).toISOString(), content: [{ type: 'text', text: 'cloud needle' }] }];
        }
        return [];
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.localPrunedBefore = now - 3_600_000;
    });
    expect((await t.runtime.searchOtherRooms('needle', {})).hits.map(hit => [hit.teammateId, hit.messageId])).toEqual([['bot_mia', 's-old']]);
    expect((await t.runtime.searchLocalRooms(['bot_mia'], 'needle')).hits.map(hit => [hit.teammateId, hit.messageId])).toEqual([['bot_mia', 's-old']]);

    const off = setup({ sync: { off: true } });
    off.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.localPrunedBefore = now - 3_600_000;
    });
    expect((await off.runtime.searchOtherRooms('needle', {})).hits).toEqual([]);
    expect((await off.runtime.searchLocalRooms(['bot_mia'], 'needle')).hits).toEqual([]);
  });

  it('skips rebuildContext when rehydrated history predates latestContextRebuildAt and clears pendingRebuild if busy', async () => {
    const oldMs = Date.parse('2026-08-01T00:00:00Z');
    const rebuildMs = Date.parse('2026-09-15T00:00:00Z');
    const t = setup({
      handler: (route) => {
        if (route.includes(`/conversations/${ROOM}/messages?`)) {
          return [
            { id: 'm-old', seq: '1', authorId: 'human', createdAt: new Date(oldMs).toISOString(), content: [{ type: 'text', text: 'old pruned prompt' }] },
          ];
        }
        return {};
      },
    });
    t.local.host.latestContextRebuildAt = vi.fn(async () => rebuildMs);
    t.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.localPrunedBefore = Date.parse('2026-09-01T00:00:00Z');
    });

    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: false })).toEqual({ ok: true });
    expect(t.local.rows.map(r => r.clientId)).toContain('cloud-history:m-old');
    expect(t.local.host.rebuildContext).not.toHaveBeenCalled();
    expect(t.state.bot('bot_mia')?.localPrunedBefore).toBeUndefined();
    expect(t.state.bot('bot_mia')?.pendingRebuild).toBeUndefined();
  });

  it('keeps independent cloud messages at the same timestamp as exact and ambiguous local removals', async () => {
    const at = Date.parse('2026-08-10T00:00:00Z');
    const message = (id: string, seq: number, authorId: string, time: number) =>
      ({ id, seq: String(seq), authorId, createdAt: new Date(time).toISOString(), content: [{ type: 'text', text: id }] });
    const t = setup({
      handler: (route) => route.includes('/messages?') ? [
        message('keep-before', 1, 'actor-1', at),
        message('rewound', 2, 'human', at),
        message('keep-same-role', 3, 'human', at),
        message('tombstone', 4, 'actor-1', at + 1),
        message('keep-reply', 5, 'actor-1', at + 1),
        message('unknown-one', 6, 'human', at + 2),
        message('unknown-two', 7, 'human', at + 2),
      ] : {},
    });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    t.local.host.localMessageTimes = vi.fn(async () => [
      { role: 'user', createdAt: at, clientId: 'cloud-history:rewound', removed: true },
      { role: 'message_tombstone', createdAt: at + 1, clientId: 'cloud-history:tombstone', removed: true },
      { role: 'user', createdAt: at + 2, clientId: 'legacy-rewind', removed: true },
    ]);

    const page = await t.runtime.transcript('bot_mia', '9');
    expect(page.messages.map(row => row.id)).toEqual([
      'keep-before', 'keep-same-role', 'keep-reply', 'unknown-one', 'unknown-two',
    ]);
  });

  it('filters locally rewound, tombstoned, and cleared messages out of runtime.transcript for home-here companions', async () => {
    const baseMs = Date.parse('2026-08-10T00:00:00Z');
    const t = setup({
      handler: (route) => {
        if (route.includes(`/conversations/${ROOM}/messages?`)) {
          return [
            { id: 'm-keep', seq: '4', authorId: 'actor-1', createdAt: new Date(baseMs + 30_000).toISOString(), content: [{ type: 'text', text: 'visible answer' }] },
            { id: 'm-rewound', seq: '3', authorId: 'human', createdAt: new Date(baseMs + 20_000).toISOString(), content: [{ type: 'text', text: 'rewound prompt' }] },
            { id: 'm-tombstone', seq: '2', authorId: 'actor-1', createdAt: new Date(baseMs + 10_000).toISOString(), content: [{ type: 'text', text: 'deleted reply' }] },
            { id: 'm-cleared', seq: '1', authorId: 'human', createdAt: new Date(baseMs).toISOString(), content: [{ type: 'text', text: 'pre-clear prompt' }] },
          ];
        }
        return {};
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    t.local.host.localMessageTimes = vi.fn(async () => [
      { role: 'user', createdAt: baseMs + 20_000, clientId: 'local-rewound', removed: true },
      { role: 'message_tombstone', createdAt: baseMs + 10_000, clientId: 'cloud-history:m-tombstone', removed: true },
    ]);
    t.local.host.sessionClearedAt = vi.fn(async () => baseMs);

    const page = await t.runtime.transcript('bot_mia');
    expect(page.messages.map(m => m.id)).toEqual(['m-keep']);
  });

  it('clamps nextBefore to undefined on home-here runtime.transcript once a full page crosses sessionClearedAt', async () => {
    const baseMs = Date.parse('2026-08-10T00:00:00Z');
    const clearAt = baseMs + 50_000;
    const pageRows = Array.from({ length: 100 }, (_, i) => {
      const seq = 200 - i;
      const ts = baseMs + (100 - i) * 1_000;
      return {
        id: `m-${seq}`,
        seq: String(seq),
        authorId: i % 2 === 0 ? 'actor-1' : 'human',
        createdAt: new Date(ts).toISOString(),
        content: [{ type: 'text', text: `msg-${seq}` }],
      };
    });
    const t = setup({
      handler: (route) => route.includes(`/conversations/${ROOM}/messages?`) ? pageRows : {},
    });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    t.local.host.localMessageTimes = vi.fn(async () => []);
    t.local.host.sessionClearedAt = vi.fn(async () => clearAt);

    const page = await t.runtime.transcript('bot_mia');
    expect(page.messages).toHaveLength(50);
    expect(page.messages.every(m => m.createdAt > clearAt)).toBe(true);
    expect(page.nextBefore).toBeUndefined();
  });

  it('filters remote companion.session-clear.v1 messages and caches clear boundary on non-home transcript paging', async () => {
    const baseMs = Date.parse('2026-08-10T00:00:00Z');
    let remoteClearedAt = baseMs + 15_000;
    let prefReads = 0;
    const fullPage = Array.from({ length: 100 }, (_, i) => {
      const seq = 200 - i;
      const ts = baseMs + 20_000 + (100 - i) * 1_000;
      return {
        id: `newer-${seq}`,
        seq: String(seq),
        authorId: 'actor-1',
        createdAt: new Date(ts).toISOString(),
        content: [{ type: 'text', text: `newer-${seq}` }],
      };
    });
    const olderPage = Array.from({ length: 100 }, (_, i) => {
      const seq = 100 - i;
      const ts = baseMs + (100 - i) * 200;
      return {
        id: `older-${seq}`,
        seq: String(seq),
        authorId: 'human',
        createdAt: new Date(ts).toISOString(),
        content: [{ type: 'text', text: `older-${seq}` }],
      };
    });
    const t = setup({
      home: 'linux-host',
      handler: (route, method) => {
        if (route.startsWith('/preferences') && method === 'GET') {
          prefReads += 1;
          return [{ key: 'companion.session-clear.v1', value: { clearedAtMs: remoteClearedAt }, revision: prefReads }];
        }
        if (route.includes(`/conversations/${ROOM}/messages?`)) {
          return route.includes('before=101') ? olderPage : fullPage;
        }
        return {};
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });

    const first = await t.runtime.transcript('bot_mia');
    expect(prefReads).toBe(1);
    expect(first.messages).toHaveLength(100);
    expect(first.nextBefore).toBe('101');

    const second = await t.runtime.transcript('bot_mia', '101');
    expect(prefReads).toBe(1);
    expect(second.messages.every(m => m.createdAt > remoteClearedAt)).toBe(true);
    expect(second.messages.length).toBeLessThan(100);
    expect(second.nextBefore).toBeUndefined();

    remoteClearedAt = baseMs + 100_000;
    const refreshed = await t.runtime.transcript('bot_mia');
    expect(prefReads).toBe(2);
    expect(refreshed.messages.every(m => m.createdAt > remoteClearedAt)).toBe(true);
    expect(refreshed.nextBefore).toBeUndefined();
  });

  it('catches up recent reports and verifies an explicit reportId across missing, gone, deleted, and older-than-overlap cases', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    let missingOnce = true;
    const t = setup({
      rows: [{ id: 'local-much-newer', createdAt: now }],
      handler: (route) => {
        if (route.includes(`/conversations/${ROOM}/messages?`)) {
          return [
            {
              id: 'report-recent',
              seq: '60',
              authorId: 'actor-1',
              createdAt: new Date(now - 2 * 60_000).toISOString(),
              content: [{ type: 'text', text: 'earlier offline report' }],
            },
          ];
        }
        if (route === `/conversations/${ROOM}/messages/report-old`) {
          if (missingOnce) {
            missingOnce = false;
            throw rejection(404, 'NOT_FOUND');
          }
          return {
            id: 'report-old',
            seq: '50',
            authorId: 'actor-1',
            createdAt: new Date(now - 30 * 60_000).toISOString(),
            content: [{ type: 'text', text: 'delayed private report' }],
          };
        }
        if (route === `/conversations/${ROOM}/messages/report-gone`) {
          throw rejection(410, 'GONE');
        }
        if (route === `/conversations/${ROOM}/messages/report-deleted`) {
          return {
            id: 'report-deleted',
            seq: '51',
            authorId: 'actor-1',
            deleted: true,
            createdAt: new Date(now - 25 * 60_000).toISOString(),
            content: [],
          };
        }
        if (route === `/conversations/${ROOM}/messages/report-malformed`) {
          return {
            id: 'report-malformed',
            seq: '52',
            authorId: 'actor-1',
            createdAt: 'not-a-timestamp',
            content: [],
          };
        }
        return [];
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.localPrunedBefore = now - 3_600_000;
    });

    expect(await t.runtime.receivePrivateReport('bot_mia', 'report-old')).toBe(false);
    expect(t.local.rows.map(row => row.clientId)).toEqual(['cloud-history:report-recent']);

    expect(await t.runtime.receivePrivateReport('bot_mia', 'report-old')).toBe(true);
    expect(t.local.rows.map(row => row.clientId)).toEqual(['cloud-history:report-recent', 'cloud-history:report-old']);
    expect(t.state.bot('bot_mia')?.localPrunedBefore).toBe(now - 3_600_000);

    const callsBeforeRecent = t.calls.length;
    expect(await t.runtime.receivePrivateReport('bot_mia', 'report-recent')).toBe(true);
    expect(t.calls.slice(callsBeforeRecent).map(call => call.route))
      .not.toContain(`/conversations/${ROOM}/messages/report-recent`);

    expect(await t.runtime.receivePrivateReport('bot_mia', 'report-gone')).toBe(true);
    expect(await t.runtime.receivePrivateReport('bot_mia', 'report-deleted')).toBe(true);
    expect(await t.runtime.receivePrivateReport('bot_mia', 'report-malformed')).toBe(false);
    expect(t.local.rows).toHaveLength(2);
  });

  it('marks pendingRebuild for caught-up messages even if the subsequent explicit report lookup fails transiently', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    const t = setup({
      rows: [{ id: 'local-now', createdAt: now }],
      handler: (route) => {
        if (route.includes(`/conversations/${ROOM}/messages?`)) {
          return [{
            id: 'report-caught-up',
            seq: '70',
            authorId: 'actor-1',
            createdAt: new Date(now - 60_000).toISOString(),
            content: [{ type: 'text', text: 'caught up before lookup failure' }],
          }];
        }
        if (route === `/conversations/${ROOM}/messages/report-transient`) {
          throw Object.assign(new Error('SERVER_ERR'), { status: 503 });
        }
        return [];
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });

    await expect(t.runtime.receivePrivateReport('bot_mia', 'report-transient')).rejects.toThrow('SERVER_ERR');
    expect(t.local.rows.map(row => row.clientId)).toEqual(['cloud-history:report-caught-up']);
    expect(t.state.bot('bot_mia')?.pendingRebuild).toBe(true);
  });

  it('blocks setCloudSync(false) when localPrunedBefore is set and the actor registry cannot be verified, and prefers an active replacement over a disabled saved actor', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    const t = setup({
      handler: (route, method) => {
        if (route === '/preferences') return method === 'GET' ? [] : { revision: 1 };
        if (route.includes(`/conversations/${ROOM}/messages?`)) {
          return [{
            id: 'archived-1',
            seq: '1',
            authorId: 'human',
            createdAt: new Date(now - 86_400_000).toISOString(),
            content: [{ type: 'text', text: 'restored before switch-off' }],
          }];
        }
        return {};
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.localPrunedBefore = now - 3_600_000;
    });
    t.actors.length = 0;

    const failed = await t.runtime.setCloudSync('bot_mia', false);
    expect(failed.ok).toBe(false);
    expect(t.refresh).toHaveBeenCalledTimes(1);
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(t.sync()).toEqual({ off: false });
    expect(t.state.bot('bot_mia')?.localPrunedBefore).toBe(now - 3_600_000);

    t.refresh.mockImplementationOnce(async () => {
      t.actors.push({ id: 'actor-1', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'laptop' });
    });
    const moved = await t.runtime.setCloudSync('bot_mia', false);
    expect(moved).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'laptop' });
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(t.sync()).toEqual({ off: false });

    t.actors.length = 0;
    t.actors.push(
      { id: 'actor-2', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'desk', disabled: false },
      { id: 'actor-1', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'desk', disabled: true },
    );
    const mismatched = await t.runtime.setCloudSync('bot_mia', false);
    expect(mismatched.ok).toBe(false);
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(t.sync()).toEqual({ off: false });

    t.actors.length = 0;
    t.refresh.mockImplementationOnce(async () => {
      t.actors.push({ id: 'actor-1', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'desk' });
    });
    const recovered = await t.runtime.setCloudSync('bot_mia', false);
    expect(recovered).toEqual({ ok: true });
    expect(t.local.rows.map(row => row.clientId)).toEqual(['cloud-history:archived-1']);
    expect(t.state.bot('bot_mia')?.localPrunedBefore).toBeUndefined();
    expect(t.sync()).toEqual({ off: true });
  });

  it('aborts setCloudSync(false) rehydration if an active replacement actor appears mid-download', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    const releaseHistory = Promise.withResolvers<void>();
    const t = setup({
      handler: async (route, method) => {
        if (route === '/preferences') return method === 'GET' ? [] : { revision: 1 };
        if (route.includes(`/conversations/${ROOM}/messages?`)) {
          await releaseHistory.promise;
          return [{
            id: 'archived-stale',
            seq: '1',
            authorId: 'human',
            createdAt: new Date(now - 86_400_000).toISOString(),
            content: [{ type: 'text', text: 'stale history' }],
          }];
        }
        return {};
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.localPrunedBefore = now - 3_600_000;
    });

    const pending = t.runtime.setCloudSync('bot_mia', false);
    await vi.waitFor(() => expect(t.calls.some(call => call.route.includes(`/conversations/${ROOM}/messages?`))).toBe(true));
    t.actors[0]!.disabled = true;
    t.actors.unshift({ id: 'actor-2', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'desk', disabled: false });
    releaseHistory.resolve();

    const result = await pending;
    expect(result.ok).toBe(false);
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(t.sync()).toEqual({ off: false });
    expect(t.state.bot('bot_mia')?.localPrunedBefore).toBe(now - 3_600_000);
  });

  it('respects sessionClearedAt, explicit tombstones, and legacy timestamp isolation on targeted private report lookup', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    const clearAt = now - 20 * 60_000;
    const download = vi.fn(async () => ({
      name: 'secret.png',
      category: 'image' as const,
      mimeType: 'image/png',
      size: 10,
      url: 'cindy-media://blobs/secret',
      path: null,
    }));
    const t = setup({
      rows: [{ id: 'local-now', createdAt: now }],
      handler: (route) => {
        if (route === `/conversations/${ROOM}/messages/report-cleared`) {
          return {
            id: 'report-cleared',
            seq: '40',
            authorId: 'actor-1',
            createdAt: new Date(clearAt - 5_000).toISOString(),
            content: [
              { type: 'text', text: 'pre-clear report' },
              { type: 'media', mediaId: 'media-cleared', caption: 'secret.png' },
            ],
          };
        }
        if (route === `/conversations/${ROOM}/messages/report-tombstoned`) {
          return {
            id: 'report-tombstoned',
            seq: '41',
            authorId: 'actor-1',
            createdAt: new Date(clearAt + 1_000).toISOString(),
            content: [{ type: 'text', text: 'locally deleted report' }],
          };
        }
        if (route === `/conversations/${ROOM}/messages/report-same-ms-as-legacy-removed`) {
          return {
            id: 'report-same-ms-as-legacy-removed',
            seq: '42',
            authorId: 'actor-1',
            createdAt: new Date(clearAt + 2_000).toISOString(),
            content: [{ type: 'text', text: 'distinct report sharing ms' }],
          };
        }
        return [];
      },
      media: {
        upload: vi.fn(async () => []),
        download,
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    t.local.host.sessionClearedAt = vi.fn(async () => clearAt);
    t.local.host.localMessageTimes = vi.fn(async () => [
      { role: 'assistant', createdAt: clearAt + 1_000, clientId: 'cloud-history:report-tombstoned', removed: true },
      { role: 'assistant', createdAt: clearAt + 2_000, clientId: 'legacy-removed', removed: true },
    ]);

    expect(await t.runtime.receivePrivateReport('bot_mia', 'report-cleared')).toBe(true);
    expect(download).not.toHaveBeenCalled();
    expect(t.local.rows).toHaveLength(0);

    expect(await t.runtime.receivePrivateReport('bot_mia', 'report-tombstoned')).toBe(true);
    expect(t.local.rows).toHaveLength(0);

    expect(await t.runtime.receivePrivateReport('bot_mia', 'report-same-ms-as-legacy-removed')).toBe(true);
    expect(t.local.rows.map(row => row.clientId)).toEqual(['cloud-history:report-same-ms-as-legacy-removed']);
  });

  it('deduplicates explicitly requested reports by ID rather than matching unrelated local assistant timestamps', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    const incrementalAt = now - 60_000;
    const targetedAt = now - 30 * 60_000;
    const t = setup({
      rows: [{ id: 'local-now', createdAt: now }],
      handler: (route) => {
        if (route.includes(`/conversations/${ROOM}/messages?`)) {
          return [{
            id: 'report-inc-same-ms',
            seq: '60',
            authorId: 'actor-1',
            createdAt: new Date(incrementalAt).toISOString(),
            content: [{ type: 'text', text: 'incremental report sharing timestamp' }],
          }];
        }
        if (route === `/conversations/${ROOM}/messages/report-targeted-same-ms`) {
          return {
            id: 'report-targeted-same-ms',
            seq: '40',
            authorId: 'actor-1',
            createdAt: new Date(targetedAt).toISOString(),
            content: [{ type: 'text', text: 'targeted report sharing timestamp' }],
          };
        }
        return [];
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    t.local.host.localMessageTimes = vi.fn(async () => [
      { role: 'assistant', createdAt: incrementalAt, clientId: 'local-assistant-1' },
      { role: 'assistant', createdAt: targetedAt, clientId: 'local-assistant-2' },
    ]);

    expect(await t.runtime.receivePrivateReport('bot_mia', 'report-inc-same-ms')).toBe(true);
    expect(await t.runtime.receivePrivateReport('bot_mia', 'report-targeted-same-ms')).toBe(true);
    expect(t.local.rows.map(row => row.clientId)).toEqual([
      'cloud-history:report-inc-same-ms',
      'cloud-history:report-targeted-same-ms',
    ]);
  });

  it('keeps in-memory sync aligned with persisted state and logs controlled codes when actor-change rollback succeeds or fails', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    let rollbackError: Error | null = null;
    let persistedOnDisk: Map<string, CompanionCloudSyncSetting> = new Map();
    let forceSyncOff: (() => void) | undefined;
    const t = setup({
      readCloudSync: async () => new Map(persistedOnDisk),
      writeCloudSync: async (_botId, enabled) => {
        if (!enabled) {
          persistedOnDisk = new Map([['bot_mia', { off: true }]]);
          forceSyncOff?.();
          t.actors[0]!.disabled = true;
          t.actors.unshift({ id: 'actor-2', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'desk', disabled: false });
          return;
        }
        if (rollbackError) throw rollbackError;
        persistedOnDisk = new Map();
      },
      handler: (route) => {
        if (route.includes(`/conversations/${ROOM}/messages?`)) return [];
        return {};
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.localPrunedBefore = now - 3_600_000;
    });
    forceSyncOff = () => {
      t.setSync({ off: true });
    };

    const rolledBack = await t.runtime.setCloudSync('bot_mia', false);
    expect(rolledBack.ok).toBe(false);
    expect(t.sync()).toEqual({ off: false });
    expect(t.writeCloudSync).toHaveBeenCalledTimes(2);

    t.actors.length = 0;
    t.actors.push({ id: 'actor-1', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'desk', disabled: false });
    t.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.localPrunedBefore = now - 3_600_000;
    });
    t.log.warn.mockClear();
    rollbackError = Object.assign(new Error('disk write failed at /Users/secret/cindy.db'), { code: 'ENOSPC' });
    const failedBeforeCommit = await t.runtime.setCloudSync('bot_mia', false);
    expect(failedBeforeCommit.ok).toBe(false);
    expect(t.sync()).toEqual({ off: true });
    expect(t.log.warn).toHaveBeenCalledWith('Companion cloud sync rollback failed after actor change', {
      botId: 'bot_mia',
      code: 'ENOSPC',
      cause: 'ACTOR_REGISTRY_UNAVAILABLE',
    });

    t.actors.length = 0;
    t.actors.push({ id: 'actor-1', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'desk', disabled: false });
    t.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.localPrunedBefore = now - 3_600_000;
    });
    t.setSync({ off: false });
    t.log.warn.mockClear();
    rollbackError = new Error('post-commit refresh failed for /Users/secret/profile');
    t.writeCloudSync.mockImplementationOnce(async () => {
      persistedOnDisk = new Map([['bot_mia', { off: true }]]);
      forceSyncOff?.();
      t.actors[0]!.disabled = true;
      t.actors.unshift({ id: 'actor-2', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'desk', disabled: false });
    }).mockImplementationOnce(async () => {
      persistedOnDisk = new Map();
      throw rollbackError!;
    });
    const failedAfterCommit = await t.runtime.setCloudSync('bot_mia', false);
    expect(failedAfterCommit.ok).toBe(false);
    expect(t.sync()).toEqual({ off: false });
    expect(t.log.warn).toHaveBeenCalledWith('Companion cloud sync rollback failed after actor change', {
      botId: 'bot_mia',
      code: 'SYNC_ROLLBACK_FAILED',
      cause: 'ACTOR_REGISTRY_UNAVAILABLE',
    });
    expect(JSON.stringify(t.log.warn.mock.calls)).not.toContain('/Users/secret');
  });

  it('records pendingRebuild durably before inserting a private report row so a post-commit actor fence keeps rebuild intent', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    const t = setup({
      rows: [{ id: 'local-now', createdAt: now }],
      handler: (route) => {
        if (route === `/conversations/${ROOM}/messages/report-fence`) {
          return {
            id: 'report-fence',
            seq: '42',
            authorId: 'actor-1',
            createdAt: new Date(now - 30 * 60_000).toISOString(),
            content: [{ type: 'text', text: 'report committed right before actor change' }],
          };
        }
        return [];
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    const origInsert = t.local.host.insertHistory;
    t.local.host.insertHistory = vi.fn(async (sid, row, assertCurrent) => {
      await origInsert(sid, row, assertCurrent);
      t.actors[0]!.disabled = true;
    });

    expect(await t.runtime.receivePrivateReport('bot_mia', 'report-fence')).toBe(false);
    expect(t.local.rows.map(row => row.clientId)).toEqual(['cloud-history:report-fence']);
    expect(t.state.bot('bot_mia')?.pendingRebuild).toBe(true);
  });

  it('aborts private report insertion when persisting pendingRebuild fails', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    const t = setup({
      rows: [{ id: 'local-now', createdAt: now }],
      handler: (route) => {
        if (route === `/conversations/${ROOM}/messages/report-persist-fail`) {
          return {
            id: 'report-persist-fail',
            seq: '43',
            authorId: 'actor-1',
            createdAt: new Date(now - 30 * 60_000).toISOString(),
            content: [{ type: 'text', text: 'must not commit without durable rebuild intent' }],
          };
        }
        return [];
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    vi.spyOn(t.state, 'update').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC: no space left on /Users/secret/state.json'), { code: 'ENOSPC' });
    });

    await expect(t.runtime.receivePrivateReport('bot_mia', 'report-persist-fail')).rejects.toMatchObject({
      message: 'ENOSPC',
      code: 'ENOSPC',
    });
    expect(t.local.rows).toHaveLength(0);
  });

  it('clears a temporary pendingRebuild marker when a report insert is skipped by a concurrent session clear', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    const reportAt = now - 30 * 60_000;
    let clearedAt: number | null = null;
    const t = setup({
      rows: [{ id: 'local-now', createdAt: now }],
      handler: (route) => {
        if (route === `/conversations/${ROOM}/messages/report-cleared-mid-write`) {
          return {
            id: 'report-cleared-mid-write',
            seq: '44',
            authorId: 'actor-1',
            createdAt: new Date(reportAt).toISOString(),
            content: [{ type: 'text', text: 'skipped by concurrent clear' }],
          };
        }
        return [];
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    t.local.host.sessionClearedAt = vi.fn(async () => clearedAt);
    t.local.host.insertHistory = vi.fn(async () => {
      clearedAt = reportAt + 1_000;
      throw Object.assign(new Error('REMOTE_OPTIMISTIC_INPUT_CLEARED'), { code: 'REMOTE_OPTIMISTIC_INPUT_CLEARED' });
    });

    expect(await t.runtime.receivePrivateReport('bot_mia', 'report-cleared-mid-write')).toBe(true);
    expect(t.local.rows).toHaveLength(0);
    expect(t.state.bot('bot_mia')?.pendingRebuild).toBeUndefined();

    clearedAt = null;
    t.local.host.insertHistory = vi.fn(async () => {
      throw new Error('HISTORY_IMAGE_COMMIT_FAILED');
    });
    await expect(t.runtime.receivePrivateReport('bot_mia', 'report-cleared-mid-write')).rejects.toThrow('HISTORY_IMAGE_COMMIT_FAILED');
    expect(t.state.bot('bot_mia')?.pendingRebuild).toBeUndefined();
  });

  it('does not overwrite replacement state when cleaning up pendingRebuild after an image commit failure', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    const t = setup({
      rows: [{ id: 'local-now', createdAt: now }],
      handler: (route) => {
        if (route === `/conversations/${ROOM}/messages/report-img-fail`) {
          return {
            id: 'report-img-fail',
            seq: '45',
            authorId: 'actor-1',
            createdAt: new Date(now - 30 * 60_000).toISOString(),
            content: [{ type: 'text', text: 'fails image commit after actor switch' }],
          };
        }
        return [];
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    t.local.host.insertHistory = vi.fn(async () => {
      t.state.update('bot_mia', 'actor-2', entry => {
        entry.roomId = '20000000-0000-4000-8000-000000000002';
        entry.localPrunedBefore = now - 60_000;
      });
      throw new Error('HISTORY_IMAGE_COMMIT_FAILED');
    });

    await expect(t.runtime.receivePrivateReport('bot_mia', 'report-img-fail')).rejects.toThrow('HISTORY_IMAGE_COMMIT_FAILED');
    expect(t.state.bot('bot_mia')).toMatchObject({
      actorId: 'actor-2',
      roomId: '20000000-0000-4000-8000-000000000002',
      localPrunedBefore: now - 60_000,
    });
  });

  it('clears temporary pendingRebuild if incremental insert is skipped by clear and explicit report lookup throws 503', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    const msgAt = now - 60_000;
    let clearedAt: number | null = null;
    const t = setup({
      rows: [{ id: 'local-now', createdAt: now }],
      handler: (route) => {
        if (route.includes(`/conversations/${ROOM}/messages?`)) {
          return [{
            id: 'other-msg',
            seq: '50',
            authorId: 'actor-1',
            createdAt: new Date(msgAt).toISOString(),
            content: [{ type: 'text', text: 'skipped by clear' }],
          }];
        }
        if (route === `/conversations/${ROOM}/messages/report-503`) {
          throw Object.assign(new Error('SERVER_ERR'), { status: 503 });
        }
        return [];
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    t.local.host.sessionClearedAt = vi.fn(async () => clearedAt);
    t.local.host.insertHistory = vi.fn(async () => {
      clearedAt = msgAt + 1_000;
      throw Object.assign(new Error('REMOTE_OPTIMISTIC_INPUT_CLEARED'), { code: 'REMOTE_OPTIMISTIC_INPUT_CLEARED' });
    });

    await expect(t.runtime.receivePrivateReport('bot_mia', 'report-503')).rejects.toThrow('SERVER_ERR');
    expect(t.local.rows).toHaveLength(0);
    expect(t.state.bot('bot_mia')?.pendingRebuild).toBeUndefined();
  });

  it('rejects setCloudSync(false) when the registry lists a disabled actor before the active actor', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    const t = setup({
      handler: (route) => {
        if (route.includes(`/conversations/${ROOM}/messages?`)) return [];
        return {};
      },
    });
    t.actors.length = 0;
    t.actors.push(
      { id: 'actor-old', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'desk', disabled: true },
      { id: 'actor-active', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'desk', disabled: false },
    );
    t.state.update('bot_mia', 'actor-active', entry => {
      entry.roomId = ROOM;
      entry.localPrunedBefore = now - 3_600_000;
    });

    const result = await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true });
    expect(result.ok).toBe(false);
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(t.sync()).toEqual({ off: false });
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
  });

  it('preserves pendingRebuild when rehydration loses its actor fence after committing history and honors it on retry', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    const t = setup({
      handler: (route, method) => {
        if (route === '/preferences') return method === 'GET' ? [] : { revision: 1 };
        if (route.includes(`/conversations/${ROOM}/messages?`)) {
          return [{
            id: 'archived-rebuild-1',
            seq: '1',
            authorId: 'human',
            createdAt: new Date(now - 86_400_000).toISOString(),
            content: [{ type: 'text', text: 'must trigger rebuild on retry' }],
          }];
        }
        return {};
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.localPrunedBefore = now - 3_600_000;
    });
    const savedActor = t.actors[0]!;
    const origInsert = t.local.host.insertHistory;
    let dropOnce = true;
    t.local.host.insertHistory = vi.fn(async (sid, row, assertCurrent) => {
      await origInsert(sid, row, assertCurrent);
      if (dropOnce) {
        dropOnce = false;
        t.actors.length = 0;
      }
    });
    const rebuildContext = vi.fn<() => Promise<'rebuilt' | 'busy'>>()
      .mockResolvedValueOnce('busy')
      .mockResolvedValueOnce('rebuilt');
    t.local.host.rebuildContext = rebuildContext;

    const interrupted = await t.runtime.setCloudSync('bot_mia', false);
    expect(interrupted.ok).toBe(false);
    expect(t.local.rows.map(row => row.clientId)).toEqual(['cloud-history:archived-rebuild-1']);
    expect(t.state.bot('bot_mia')?.pendingRebuild).toBe(true);
    expect(rebuildContext).not.toHaveBeenCalled();

    t.actors.push(savedActor);
    const busyRetry = await t.runtime.setCloudSync('bot_mia', false);
    expect(busyRetry).toEqual({ ok: false, code: 'BUSY' });
    expect(rebuildContext).toHaveBeenCalledTimes(1);
    expect(t.state.bot('bot_mia')?.pendingRebuild).toBe(true);
    expect(t.state.bot('bot_mia')?.localPrunedBefore).toBe(now - 3_600_000);
    expect(t.writeCloudSync).not.toHaveBeenCalled();

    const retried = await t.runtime.setCloudSync('bot_mia', false);
    expect(retried).toEqual({ ok: true });
    expect(rebuildContext).toHaveBeenCalledTimes(2);
    expect(t.state.bot('bot_mia')?.pendingRebuild).toBeUndefined();
    expect(t.state.bot('bot_mia')?.localPrunedBefore).toBeUndefined();
  });

  it('does not repeat full room catch-up scans when retrying the same unresolved reportId', async () => {
    const now = Date.parse('2026-10-29T06:00:00Z');
    let lookupAttempts = 0;
    const t = setup({
      rows: [],
      handler: (route) => {
        if (route.includes(`/conversations/${ROOM}/messages?`)) return [];
        if (route === `/conversations/${ROOM}/messages/report-delayed`) {
          lookupAttempts += 1;
          if (lookupAttempts === 1) throw rejection(404, 'NOT_FOUND');
          return {
            id: 'report-delayed',
            seq: '50',
            authorId: 'actor-1',
            createdAt: new Date(now - 60_000).toISOString(),
            content: [{ type: 'text', text: 'arrived on retry' }],
          };
        }
        return [];
      },
    });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });

    expect(await t.runtime.receivePrivateReport('bot_mia', 'report-delayed')).toBe(false);
    const scansAfterFirst = t.calls.filter(call => call.route.includes(`/conversations/${ROOM}/messages?`)).length;
    expect(scansAfterFirst).toBe(1);

    expect(await t.runtime.receivePrivateReport('bot_mia', 'report-delayed')).toBe(true);
    const scansAfterRetry = t.calls.filter(call => call.route.includes(`/conversations/${ROOM}/messages?`)).length;
    expect(scansAfterRetry).toBe(1);
    expect(t.local.rows.map(row => row.clientId)).toEqual(['cloud-history:report-delayed']);
  });

  it('rechecks actor and home ownership after ownership verification when re-enabling an already-active actor', async () => {
    const t = setup({
      sync: { off: true, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          t.actors[0] = { ...t.actors[0]!, homeDeviceId: 'laptop' };
          return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }];
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    t.actors[0]!.disabled = false;

    expect(await t.runtime.setCloudSync('bot_mia', true)).toEqual({
      ok: false,
      code: 'HOME_CONFLICT',
      homeDeviceId: 'laptop',
    });
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(t.sync()).toEqual({ off: true, since: 5 });
  });

  it('rolls back persisted cloud sync if home ownership changes during the enable write', async () => {
    let persistedConfig: Record<string, unknown> = { cloudSync: false, cloudSyncSince: 5 };
    let t!: ReturnType<typeof setup>;
    t = setup({
      sync: { off: true, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }];
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
      writeCloudSync: async (_botId, enabled, at, assertCurrent, options) => {
        assertCurrent();
        const next: Record<string, unknown> = {};
        carryCompanionCloudSync(next, persistedConfig, { enabled, at, ...(options?.restoreSince ? { restoreSince: true } : {}) });
        persistedConfig = next;
        if (enabled) {
          t.actors[0] = { ...t.actors[0]!, homeDeviceId: 'laptop' };
        }
        assertCurrent();
      },
    });
    t.actors[0]!.disabled = false;

    expect(await t.runtime.setCloudSync('bot_mia', true)).toEqual({
      ok: false,
      code: 'HOME_CONFLICT',
      homeDeviceId: 'laptop',
    });
    expect(readCompanionCloudSync(persistedConfig)).toEqual({ off: true, since: 5 });
    expect(t.sync()).toEqual({ off: true, since: 5 });
  });

  it('rejects re-enabling cloud sync when the verified actor disappears during ownership verification', async () => {
    const t = setup({
      sync: { off: true, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          t.actors.length = 0;
          return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }];
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    t.actors[0]!.disabled = false;

    expect(await t.runtime.setCloudSync('bot_mia', true)).toEqual({
      ok: false,
      code: 'HOME_CONFLICT',
      homeDeviceId: 'desk',
    });
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(t.sync()).toEqual({ off: true, since: 5 });
  });

  it('rolls back persisted cloud sync when the verified actor disappears during the enable write', async () => {
    let persistedConfig: Record<string, unknown> = { cloudSync: false, cloudSyncSince: 5 };
    let t!: ReturnType<typeof setup>;
    t = setup({
      sync: { off: true, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }];
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
      writeCloudSync: async (_botId, enabled, at, assertCurrent, options) => {
        assertCurrent();
        const next: Record<string, unknown> = {};
        carryCompanionCloudSync(next, persistedConfig, { enabled, at, ...(options?.restoreSince ? { restoreSince: true } : {}) });
        persistedConfig = next;
        if (enabled) {
          t.actors.length = 0;
        }
        assertCurrent();
      },
    });
    t.actors[0]!.disabled = false;

    expect(await t.runtime.setCloudSync('bot_mia', true)).toEqual({
      ok: false,
      code: 'HOME_CONFLICT',
      homeDeviceId: 'desk',
    });
    expect(readCompanionCloudSync(persistedConfig)).toEqual({ off: true, since: 5 });
    expect(t.sync()).toEqual({ off: true, since: 5 });
  });
});
