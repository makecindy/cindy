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

function setup(options: { home?: string | null; sync?: CompanionCloudSyncSetting; installationId?: string; handler?: ApiHandler; retireLocalCopy?: CompanionCloudHost['retireLocalCopy'];
  patch?: (body: unknown) => unknown; storeEnabled?: () => boolean; backgroundCheck?: () => void; backgroundIdentityGate?: (route: string) => void;
  writeCloudSync?: CompanionCloudHost['writeCloudSync'];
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
  const writeCloudSync = vi.fn(async (botId: string, enabled: boolean, at: number | undefined, assertCurrent: () => void) => {
    order.push(`write ${enabled}`);
    await options.writeCloudSync?.(botId, enabled, at, assertCurrent);
  });
  const rows = (options.rows ?? []).map(row => ({ ...row, clientId: `c-${row.id}`, role: 'user', content: `said ${row.id}`, agentMeta: null }));
  const host: CompanionCloudHost = {
    homes: createCompanionHomeRegistry(), openState: () => state,
    readValues: async () => [{ key: 'companion.profile.v1', value: { name: 'Mia' } }],
    canonicalSession: async () => 'session-1',
    rowsAfter: async (_sid, cursor) => rows.filter(row => row.createdAt > cursor.createdAt),
    latestRows: async () => [...rows].reverse(),
    deliverToCanonical: async () => ({ ok: true }),
    materializer: fakeLocal().host, listDevices: async () => [],
    writeCloudSync, ...(options.retireLocalCopy ? { retireLocalCopy: options.retireLocalCopy } : {}),
    ...(options.installationId ? { installationId: () => options.installationId! } : {}),
  };
  const refresh = vi.fn(async () => undefined);
  runtime = startCompanionCloud({ api, host, endpoint: 'https://chat', humanActorId: 'human', selfDeviceId: 'desk', current: () => true,
    initialKick: false, uploadIntervalMs: 3_600_000, mirrorIntervalMs: 3_600_000,
    ...(options.storeEnabled ? { store: { enabled: options.storeEnabled } } : {}),
    ...(options.backgroundCheck ? { backgroundMirror: { api, check: options.backgroundCheck } } : {}),
    ...(options.backgroundIdentityGate ? { backgroundIdentity: { api: async (route, method, data, actorId) => {
      options.backgroundIdentityGate!(route);
      return api(route, method, data, actorId);
    }, isDeferred: error => error instanceof Error && error.message === 'DEFERRED' } } : {}),
    bots: () => actors.filter(a => !a.disabled && a.homeDeviceId === 'desk').map(a => ({ botId: a.externalId, actorId: a.id, name: a.name })),
    actors: () => actors, refresh, refreshForeground: refresh, log: { warn: vi.fn(), info: vi.fn() },
    cloudSync: { read: () => sync, set: (_botId, next) => { sync = next; }, offIds: () => sync.off ? ['bot_mia'] : [] } });
  return { runtime, actors, calls, state, order, writeCloudSync, refresh, sync: () => sync,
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

  it.each([false, true])('leaves a companion owned by another installation on this device untouched (clear = %s)', async clearCloud => {
    const installRecord = { installationId: 'install-b', deviceId: 'desk' };
    const profileRecord = { name: 'Mia' };
    const messages = [{ id: 'm1', seq: '1', authorId: 'actor-1', createdAt: '2026-12-07T00:00:00Z' }];
    const t = setup({ sync: { off: false, since: 5 }, installationId: 'install-a', handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') return [
        { key: COMPANION_INSTALL_KEY, value: installRecord, revision: 1 },
        { key: 'companion.profile.v1', value: profileRecord, revision: 2 },
      ];
      throw new Error(`unexpected ${method} ${route}`);
    } });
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
  });

  it.each([
    ['same-device install takeover', { installationId: 'install-b', deviceId: 'desk' }],
    ['another-device takeover with stale local actor', { installationId: 'install-x', deviceId: 'laptop' }],
  ] as const)('keeps sync off and leaves cloud untouched when clearing after sync is already off (%s)', async (_label, owner) => {
    const t = setup({ sync: { off: true, since: 5 }, installationId: 'install-a', handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') return [
        { key: COMPANION_INSTALL_KEY, value: owner, revision: 1 },
        { key: 'companion.profile.v1', value: { name: 'Mia' }, revision: 2 },
      ];
      throw new Error(`unexpected ${method} ${route}`);
    } });
    t.actors[0]!.disabled = true;
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.sync()).toEqual({ off: true, since: 5 });
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia' }]);
  });

  it.each([false, true])('re-checks ownership instead of trusting a stale cached mine (clear = %s)', async clearCloud => {
    let installOwnerRecord = { installationId: 'install-a', deviceId: 'desk' };
    const t = setup({ sync: { off: false, since: 5 }, installationId: 'install-a', handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') return [
        { key: COMPANION_INSTALL_KEY, value: installOwnerRecord, revision: 1 },
        { key: 'companion.profile.v1', value: { name: 'Mia' }, revision: 2 },
      ];
      throw new Error(`unexpected ${method} ${route}`);
    } });
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(true);

    installOwnerRecord = { installationId: 'install-b', deviceId: 'desk' };
    const callsBefore = t.calls.length;
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud })).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.calls.slice(callsBefore).filter(call => call.method !== 'GET')).toEqual([]);
    expect(t.calls.slice(callsBefore).filter(call => call.route === '/preferences' && call.method === 'GET')).toHaveLength(1);
    expect(t.actors[0]?.disabled).toBeFalsy();
    expect(t.sync()).toEqual({ off: false, since: 5 });
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
  });

  it.each([false, true])('does not overwrite a remote install record when local actor home is stale (clear = %s)', async clearCloud => {
    const t = setup({ sync: { off: false, since: 5 }, installationId: 'install-a', handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') return [
        { key: COMPANION_INSTALL_KEY, value: { installationId: 'install-x', deviceId: 'laptop' }, revision: 1 },
      ];
      throw new Error(`unexpected ${method} ${route}`);
    } });
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud })).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(t.sync()).toEqual({ off: false, since: 5 });
    expect(t.writeCloudSync).toHaveBeenLastCalledWith('bot_mia', true, 5, expect.any(Function));
    expect(t.refresh).toHaveBeenCalled();
  });

  it.each(['values', 'disablePending', 'room'] as const)('stops background %s continuation when another installation took over after cached mine', async phase => {
    vi.useFakeTimers();
    let installOwnerRecord = { installationId: 'install-a', deviceId: 'desk' };
    const t = setup({ sync: { off: false, since: 5 }, installationId: 'install-a', handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') return [
        { key: COMPANION_INSTALL_KEY, value: installOwnerRecord, revision: 1 },
        { key: 'companion.profile.v1', value: { name: 'Mia' }, revision: 2 },
      ];
      throw new Error(`unexpected ${method} ${route}`);
    } });
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(true);

    t.state.update('bot_mia', 'actor-1', entry => {
      entry.roomId = ROOM;
      entry.cloudClear = phase === 'disablePending'
        ? { stage: 'values', disablePending: true }
        : { stage: phase };
    });
    t.actors[0]!.disabled = phase === 'room';
    installOwnerRecord = { installationId: 'install-b', deviceId: 'desk' };
    const callsBefore = t.calls.length;

    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    if (phase === 'room') await vi.advanceTimersByTimeAsync(30_000);

    const after = t.calls.slice(callsBefore);
    expect(after.filter(call => call.method !== 'GET')).toEqual([]);
    expect(after.filter(call => call.route.includes('/messages?'))).toEqual([]);
    expect(after.filter(call => call.route === '/preferences' && call.method === 'GET')).toHaveLength(1);
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.state.bot('bot_mia')?.cloudCleared).toBeUndefined();
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    expect(t.sync()).toEqual({ off: false, since: 5 });

    const callsAfterConflict = t.calls.length;
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.advanceTimersByTimeAsync(60_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.calls).toHaveLength(callsAfterConflict);
  });

  it('fails closed on transient ownership read failure and respects backoff before retrying', async () => {
    vi.useFakeTimers();
    let failReads = true;
    const t = setup({ sync: { off: false, since: 5 }, installationId: 'install-a', handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') {
        if (failReads) throw rejection(503, 'SERVICE_UNAVAILABLE');
        return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }];
      }
      throw new Error(`unexpected ${method} ${route}`);
    } });
    expect(await t.runtime.setCloudSync('bot_mia', false)).toEqual({ ok: true });
    expect(t.sync()).toEqual({ off: true, since: 5 });
    expect(t.actors[0]?.disabled).toBeFalsy();
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(t.calls.filter(call => call.route === '/preferences' && call.method === 'GET')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(30_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.calls.filter(call => call.route === '/preferences' && call.method === 'GET')).toHaveLength(1);
    expect(t.actors[0]?.disabled).toBeFalsy();

    failReads = false;
    await vi.advanceTimersByTimeAsync(30_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.calls.filter(call => call.route === '/preferences' && call.method === 'GET')).toHaveLength(2);
    expect(t.actors[0]?.disabled).toBe(true);

    const settledCalls = t.calls.length;
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.advanceTimersByTimeAsync(60_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.calls).toHaveLength(settledCalls);
  });

  it.each([false, true])('lets the owning installation stop syncing and optionally clear cloud data (clear = %s)', async clearCloud => {
    const messages = [{ id: 'm1', seq: '1', authorId: 'actor-1', createdAt: '2026-12-07T00:00:00Z' }];
    const prefs = new Map<string, { value: unknown; revision: number }>([
      [COMPANION_INSTALL_KEY, { value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }],
      ['companion.profile.v1', { value: { name: 'Mia' }, revision: 2 }],
    ]);
    const t = setup({ sync: { off: false, since: 5 }, installationId: 'install-a', handler: (route, method, data) => {
      if (route === '/preferences' && method === 'GET') return [...prefs].map(([key, row]) => ({ key, ...row }));
      if (route === '/preferences' && method === 'POST') {
        const body = data as { key: string; value: unknown; expectedRevision: number };
        prefs.set(body.key, { value: body.value, revision: body.expectedRevision + 1 });
        t.order.push(`clear ${body.key}`);
        return { revision: body.expectedRevision + 1 };
      }
      if (route === '/conversations') return { id: ROOM };
      if (method === 'DELETE') { t.order.push(`delete ${route.split('/').pop()}`); messages.length = 0; return {}; }
      if (route.includes('/messages?')) return messages;
      throw new Error(`unexpected ${method} ${route}`);
    } });

    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud })).toEqual({ ok: true });
    if (clearCloud) {
      await vi.waitFor(() => expect(t.runtime.localOnly()).toEqual([{ botId: 'bot_mia', cleared: true }]));
      expect(t.order).toEqual([
        'write false',
        `PATCH ${JSON.stringify({ disabled: false, expectedHomeDeviceId: 'desk' })}`,
        'clear companion.profile.v1',
        `PATCH ${JSON.stringify({ disabled: true, expectedHomeDeviceId: 'desk' })}`,
        'delete m1',
      ]);
      expect(prefs.get('companion.profile.v1')?.value).toBeNull();
      expect(prefs.get(COMPANION_INSTALL_KEY)?.value).toEqual({ installationId: 'install-a', deviceId: 'desk' });
      expect(messages).toEqual([]);
    } else {
      expect(t.order).toEqual(['write false', `PATCH ${JSON.stringify({ disabled: true, expectedHomeDeviceId: 'desk' })}`]);
      expect(prefs.get('companion.profile.v1')?.value).toEqual({ name: 'Mia' });
      expect(messages).toHaveLength(1);
      expect(t.calls.filter(call => call.method === 'POST')).toEqual([]);
    }
    expect(t.actors[0]).toMatchObject({ disabled: true, homeDeviceId: 'desk' });
    expect(t.sync()).toEqual({ off: true, since: 5 });

    const callsWhenSettled = t.calls.length;
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.calls).toHaveLength(callsWhenSettled);
  });

  it('keeps sync off when a concurrent remote-device takeover conflicts with clearing an already-off companion', async () => {
    const t = setup({ sync: { off: true, since: 5 }, patch: () => {
      throw rejection(409, 'HOME_DEVICE_CONFLICT', { homeDeviceId: 'laptop' });
    } });
    t.actors[0]!.disabled = true;
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'laptop' });
    expect(t.sync()).toEqual({ off: true, since: 5 });
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
  });

  it('rejects while an initial installation check is still pending when another installation owns the companion', async () => {
    const initialCheck = Promise.withResolvers<unknown>();
    let reads = 0;
    const t = setup({ sync: { off: false, since: 5 }, installationId: 'install-a', handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') {
        reads += 1;
        if (reads === 1) return initialCheck.promise;
        return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-b', deviceId: 'desk' }, revision: 1 }];
      }
      throw new Error(`unexpected ${method} ${route}`);
    } });
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(false);
    expect(t.runtime.isShadowed('bot_mia')).toBe(false);

    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(t.sync()).toEqual({ off: false, since: 5 });
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);

    initialCheck.reject(rejection(503, 'SERVICE_UNAVAILABLE'));
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
  });

  it('stops offline-queued background clear when another installation takes over before recovery', async () => {
    vi.useFakeTimers();
    let installOwnerRecord = { installationId: 'install-a', deviceId: 'desk' };
    let failReads = false;
    const t = setup({ sync: { off: false, since: 5 }, installationId: 'install-a', handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') {
        if (failReads) throw rejection(503, 'SERVICE_UNAVAILABLE');
        return [
          { key: COMPANION_INSTALL_KEY, value: installOwnerRecord, revision: 1 },
          { key: 'companion.profile.v1', value: { name: 'Mia' }, revision: 2 },
        ];
      }
      throw new Error(`unexpected ${method} ${route}`);
    } });
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(true);

    failReads = true;
    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: true });
    expect(t.sync()).toEqual({ off: true, since: 5 });
    expect(t.state.bot('bot_mia')?.cloudClear).toEqual({ stage: 'values' });
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);

    const callsWhileBackedOff = t.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.calls).toHaveLength(callsWhileBackedOff);

    failReads = false;
    installOwnerRecord = { installationId: 'install-b', deviceId: 'desk' };
    await vi.advanceTimersByTimeAsync(30_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);

    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(t.actors[0]?.disabled).toBeFalsy();
    expect(t.sync()).toEqual({ off: true, since: 5 });
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
  });

  it('does not claim ownership when disabling an unclaimed companion', async () => {
    const t = setup({ sync: { off: false, since: 5 }, installationId: 'install-a', handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') return [];
      throw new Error(`unexpected ${method} ${route}`);
    } });
    expect(await t.runtime.setCloudSync('bot_mia', false)).toEqual({ ok: true });
    expect(t.order).toEqual(['write false', `PATCH ${JSON.stringify({ disabled: true, expectedHomeDeviceId: 'desk' })}`]);
    expect(t.calls.filter(call => call.route === '/preferences' && call.method === 'POST')).toEqual([]);
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(false);
  });

  it('discards a stale checkInstall mine response after a newer ownership read detects another installation', async () => {
    const initialCheck = Promise.withResolvers<unknown>();
    let reads = 0;
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      rows: [{ id: 'r1', createdAt: 10 }],
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          reads += 1;
          if (reads === 1) return initialCheck.promise;
          return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-b', deviceId: 'desk' }, revision: 2 }];
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(await t.runtime.setCloudSync('bot_mia', false)).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.sync()).toEqual({ off: false, since: 5 });
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(false);

    initialCheck.resolve([{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    await t.runtime.syncNow();

    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(false);
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
  });

  it.each([
    ['another installation on this device', { installationId: 'install-b', deviceId: 'desk' }],
    ['another device handoff', { installationId: 'install-x', deviceId: 'laptop' }],
  ] as const)('discards a stale roomClears ownership read after a newer foreground check detects %s', async (label, owner) => {
    vi.useFakeTimers();
    const roomCheck = Promise.withResolvers<unknown>();
    let reads = 0;
    const t = setup({
      sync: { off: true, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          reads += 1;
          if (reads === 1) return roomCheck.promise;
          return [{ key: COMPANION_INSTALL_KEY, value: owner, revision: 2 }];
        }
        if (route.includes('/messages?')) return [{ id: 'm1', seq: '1', authorId: 'human', deleted: false }];
        if (method === 'DELETE') return {};
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    t.actors[0]!.disabled = true;
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; entry.cloudClear = { stage: 'room' }; });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads).toBe(1);

    expect(await t.runtime.setCloudSync('bot_mia', false, { clearCloud: true })).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.runtime.isShadowed('bot_mia')).toBe(label === 'another installation on this device');
    expect(t.sync()).toEqual({ off: true, since: 5 });

    roomCheck.resolve([{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }]);
    await vi.advanceTimersByTimeAsync(0);

    expect(t.runtime.isShadowed('bot_mia')).toBe(label === 'another installation on this device');
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(false);
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(t.calls.filter(call => call.route.includes('/messages?'))).toEqual([]);
    expect(t.state.bot('bot_mia')?.cloudCleared).toBeUndefined();
  });

  it('backs off disablePending ownership reads on 503 and retries once the backoff elapses', async () => {
    vi.useFakeTimers();
    let failReads = true;
    const t = setup({
      sync: { off: true, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          if (failReads) throw rejection(503, 'SERVICE_UNAVAILABLE');
          return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }];
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    t.actors[0]!.disabled = false;
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; entry.cloudClear = { stage: 'values', disablePending: true }; });

    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.calls.filter(call => call.route === '/preferences' && call.method === 'GET')).toHaveLength(1);
    expect(t.calls.filter(call => call.method === 'PATCH')).toEqual([]);

    await vi.advanceTimersByTimeAsync(30_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.calls.filter(call => call.route === '/preferences' && call.method === 'GET')).toHaveLength(1);
    expect(t.calls.filter(call => call.method === 'PATCH')).toEqual([]);

    failReads = false;
    await vi.advanceTimersByTimeAsync(30_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.calls.filter(call => call.route === '/preferences' && call.method === 'GET')).toHaveLength(2);
    expect(t.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
    expect(t.actors[0]?.disabled).toBe(true);
    expect(t.state.bot('bot_mia')?.cloudClear).toEqual({ stage: 'values' });
  });

  it.each([undefined, 'install-a'] as const)('still ends temporary activation promptly after a 429 cooldown even if reconcile runs while gated (installationId = %s)', async installationId => {
    vi.useFakeTimers();
    let gated = false;
    let clearAttempts = 0;
    let rejectDisable = true;
    const t = setup({
      sync: { off: true, since: 5 },
      ...(installationId ? { installationId } : {}),
      backgroundIdentityGate: () => {
        if (gated) throw new Error('DEFERRED');
      },
      patch: body => {
        if ((body as { disabled: boolean }).disabled && rejectDisable) throw rejection(429, 'RATE_LIMIT');
        return {};
      },
      handler: route => {
        if (route === '/preferences') {
          if (t.actors[0]?.disabled === false && clearAttempts === 0) {
            clearAttempts += 1;
            gated = true;
            throw rejection(429, 'RATE_LIMIT');
          }
          return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }];
        }
        if (route.includes('/messages?')) return [];
        throw new Error(`unexpected ${route}`);
      },
    });
    t.actors[0]!.disabled = true;
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; entry.cloudClear = { stage: 'values' }; });

    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.actors[0]?.disabled).toBe(false);
    expect(t.state.bot('bot_mia')?.cloudClear?.disablePending).toBe(true);

    const callsWhileGated = t.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.calls).toHaveLength(callsWhileGated);

    await vi.advanceTimersByTimeAsync(5_000);
    gated = false;
    rejectDisable = false;
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.actors[0]?.disabled).toBe(true);
    expect(t.state.bot('bot_mia')?.cloudClear).toEqual({ stage: 'values' });
    expect(t.calls.filter(call => call.method === 'PATCH').map(call => (call.data as { disabled: boolean }).disabled))
      .toEqual([false, true, true]);
  });

  it('fails closed when a roomClears ownership read sees another installation while a superseding foreground read is still pending', async () => {
    vi.useFakeTimers();
    const roomCheck = Promise.withResolvers<unknown>();
    const foregroundCheck = Promise.withResolvers<unknown>();
    let reads = 0;
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          reads += 1;
          if (reads === 1) return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }];
          if (reads === 2) return roomCheck.promise;
          if (reads === 3) return foregroundCheck.promise;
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

    roomCheck.resolve([{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-b', deviceId: 'desk' }, revision: 2 }]);
    await vi.advanceTimersByTimeAsync(0);

    expect(t.calls.filter(call => call.method === 'DELETE')).toEqual([]);
    expect(t.calls.filter(call => call.route.includes('/messages?'))).toEqual([]);

    foregroundCheck.resolve([{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-b', deviceId: 'desk' }, revision: 2 }]);
    expect(await foreground).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'desk' });
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    expect(t.sync()).toEqual({ off: false, since: 5 });
    expect(t.state.bot('bot_mia')?.cloudClear).toBeUndefined();
    expect(t.state.bot('bot_mia')?.cloudCleared).toBeUndefined();
    expect(t.calls.filter(call => call.method === 'DELETE')).toEqual([]);
    expect(t.calls.filter(call => call.method === 'PATCH')).toEqual([]);
  });

  it('fails closed when a roomClears ownership read overlaps an in-flight checkInstall recheck carrying cached mine', async () => {
    vi.useFakeTimers();
    const roomCheck = Promise.withResolvers<unknown>();
    const recheck = Promise.withResolvers<unknown>();
    let reads = 0;
    const t = setup({
      sync: { off: false, since: 5 },
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          reads += 1;
          if (reads === 1) return [{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 }];
          if (reads === 2) return roomCheck.promise;
          if (reads === 3) return recheck.promise;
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

    vi.setSystemTime(Date.now() + 2 * 60_000);
    t.actors[0]!.disabled = false;
    t.state.update('bot_mia', 'actor-1', entry => { delete entry.cloudClear; });
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(reads).toBe(3);

    roomCheck.resolve([{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-b', deviceId: 'desk' }, revision: 2 }]);
    await vi.advanceTimersByTimeAsync(0);

    expect(t.calls.filter(call => call.method === 'DELETE')).toEqual([]);
    expect(t.calls.filter(call => call.route.includes('/messages?'))).toEqual([]);

    recheck.resolve([{ key: COMPANION_INSTALL_KEY, value: { installationId: 'install-b', deviceId: 'desk' }, revision: 2 }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    expect(t.calls.filter(call => call.method === 'DELETE')).toEqual([]);
  });
});
