import { afterEach, describe, expect, it, vi } from 'vitest';
import { carryCompanionCloudSync, readCompanionCloudSync, type CompanionCloudSyncSetting } from '../../../shared/companionCloudSync.js';
import { createCompanionHomeRegistry } from '../homes.js';
import { clearCompanionRoom, clearCompanionValues } from '../localOnly.js';
import { COMPANION_INSTALL_KEY, startCompanionCloud, type CompanionCloudHost, type CompanionCloudRuntime, type CompanionRuntimeActor } from '../runtime.js';
import { TOMBSTONE_HASH } from '../uploader.js';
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
    });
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
afterEach(() => { runtime?.dispose(); runtime = undefined; });

function setup(options: { home?: string | null; sync?: CompanionCloudSyncSetting; handler?: ApiHandler; retireLocalCopy?: CompanionCloudHost['retireLocalCopy'];
  rows?: Array<{ id: string; createdAt: number }> } = {}) {
  const actors: CompanionRuntimeActor[] = [{ id: 'actor-1', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null,
    homeDeviceId: options.home === undefined ? 'desk' : options.home }];
  let sync: CompanionCloudSyncSetting = options.sync ?? { off: false };
  const order: string[] = [];
  const { api, calls } = fakeApi((route, method, data, actorId) => {
    if (route === '/actors') return actors.map(actor => ({ ...actor }));
    if (method === 'PATCH') { order.push(`PATCH ${JSON.stringify(data)}`); return {}; }
    if (options.handler) return options.handler(route, method, data, actorId);
    if (route === '/preferences') return method === 'GET' ? [] : { revision: 1 };
    if (route === '/conversations') return { id: ROOM };
    if (route.includes('/messages?')) return [];
    if (route.endsWith('/import')) return {};
    throw new Error(`unexpected ${method} ${route}`);
  });
  const { state } = memoryState();
  const writeCloudSync = vi.fn(async (_botId: string, enabled: boolean) => { order.push(`write ${enabled}`); });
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
  };
  const refresh = vi.fn(async () => undefined);
  runtime = startCompanionCloud({ api, host, endpoint: 'https://chat', humanActorId: 'human', selfDeviceId: 'desk', current: () => true,
    initialKick: false, uploadIntervalMs: 3_600_000, mirrorIntervalMs: 3_600_000,
    bots: () => actors.filter(a => !a.disabled && a.homeDeviceId === 'desk').map(a => ({ botId: a.externalId, actorId: a.id, name: a.name })),
    actors: () => actors, refresh, refreshForeground: refresh, log: { warn: vi.fn(), info: vi.fn() },
    cloudSync: { read: () => sync, set: (_botId, next) => { sync = next; }, offIds: () => sync.off ? ['bot_mia'] : [] } });
  return { runtime, actors, calls, state, order, writeCloudSync, refresh, sync: () => sync };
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
    expect(t.order).toEqual(['write false', 'clear companion.profile.v1',
      `PATCH ${JSON.stringify({ disabled: true, expectedHomeDeviceId: 'desk' })}`, 'delete m1']);
    expect(t.calls.find(call => call.method === 'DELETE')?.actorId).toBeUndefined();
  });

  it('is changed only where the companion runs', async () => {
    const t = setup({ home: 'laptop' });
    expect(await t.runtime.setCloudSync('bot_mia', false)).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'laptop' });
    expect(t.writeCloudSync).not.toHaveBeenCalled();
    expect(t.order).toEqual([]);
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

  it('waits for a clear to finish before turning back on', async () => {
    const t = setup({ sync: { off: true } });
    t.state.update('bot_mia', 'actor-1', entry => { entry.cloudClear = { stage: 'room' }; });
    expect(await t.runtime.setCloudSync('bot_mia', true)).toEqual({ ok: false, code: 'BUSY' });
    expect(t.writeCloudSync).not.toHaveBeenCalled();
  });
});
