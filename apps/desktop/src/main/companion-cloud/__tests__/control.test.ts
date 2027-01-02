import { createHash } from 'node:crypto';
import { COMPANION_SESSION_CLEAR_KEY, valueHash } from '../uploader.js';
import { materializeCompanion } from '../materialize.js';
import { botProjectMemoryReview } from '../../maker-ipc/botProjectMode.js';
import { tryBeginSessionWrite } from '../../maker-ipc/clearSessionBoundary.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPANION_CLOUD_VERSION, parseCompanionCloudRemoteActionResult } from '@cindy/device-link';
import { createIpcError, missingBotModelError } from '../../../shared/ipc-errors.js';
import type { DeviceLinkDeviceView } from '../../../shared/deviceLinkIpc.js';
import type { CompanionCloudActionResult } from '../../../shared/companionCloud.js';
import { createCompanionHomeRegistry } from '../homes.js';
import { companionFailureCode } from '../control.js';
import { SessionModelUnavailableError } from '../../maker-ipc/sessionExecutionSelection.js';
import { restoreCloudAvatar } from '../avatarRestore.js';
import { readTranscriptPage } from '../room.js';
import {
  readCompanionDeletionMarker,
  startCompanionCloud,
  type CompanionCloudHost,
  type CompanionCloudRuntime,
  type CompanionRuntimeActor,
} from '../runtime.js';
import type { CompanionApi } from '../types.js';
import { createWorkRequestGate, WorkRequestDeferred } from '../../maker-ipc/chatWorkPolling.js';
import { fakeApi, fakeLocal, memoryState, rejection, type ApiHandler } from './fakes.js';

const ROOM = '10000000-0000-4000-8000-000000000001';
const device = (deviceId: string, extra: Partial<DeviceLinkDeviceView> = {}): DeviceLinkDeviceView => ({
  deviceId, name: deviceId, platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false,
  remoteControlEnabled: true, controlEnabled: true, isSelf: false, ...extra,
});

const MIA = { name: 'Mia', description: '', soul: '', systemPrompt: '', user: '' };

let runtime: CompanionCloudRuntime | undefined;
afterEach(() => { runtime?.dispose(); runtime = undefined; });

function setup(options: { home: string | null; selfDeviceId?: string; handler?: ApiHandler; devices?: DeviceLinkDeviceView[]; profiles?: string[]; backgroundIdentityApi?: CompanionApi;
  backgroundMirror?: Parameters<typeof startCompanionCloud>[0]['backgroundMirror'];
  rowsAfter?: CompanionCloudHost['rowsAfter']; latestRows?: CompanionCloudHost['latestRows'];
  readActors?: () => Promise<CompanionRuntimeActor[]>; identityDeferred?: (error: unknown) => boolean;
  installationId?: string; probe?: (deviceId: string) => Promise<boolean>; values?: Array<{ key: string; value: unknown }>;
  readValues?: CompanionCloudHost['readValues']; syncProfile?: (botId: string) => Promise<void>;
  turnActive?: () => boolean; homeLink?: CompanionCloudHost['homeLink']; stopBotTurns?: CompanionCloudHost['stopBotTurns'];
  canonicalSession?: CompanionCloudHost['canonicalSession']; paused?: (botId: string) => boolean; refreshForeground?: () => Promise<void>;
  retireLocalCopy?: CompanionCloudHost['retireLocalCopy']; store?: Parameters<typeof startCompanionCloud>[0]['store'];
  deleteDisposition?: () => boolean; savedState?: string; upgradeArrived?: CompanionCloudHost['upgradeArrived']; current?: () => boolean }) {
  const actors: CompanionRuntimeActor[] = [{ id: 'actor-1', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: options.home }];
  const handler: ApiHandler = options.handler ?? ((route, method) => {
    if (route === '/preferences') return method === 'GET' ? [{ key: 'companion.profile.v1', value: MIA, revision: 1 }] : { revision: 1 };
    if (route === '/conversations') return { id: ROOM };
    if (route.includes('/messages?')) return [];
    if (route.endsWith('/import')) return {};
    if (method === 'PATCH') return {};
    throw new Error(`unexpected ${method} ${route}`);
  });
  const { api, calls } = fakeApi((route, method, data, actorId) => route === '/actors'
    ? options.readActors?.() ?? actors.map(actor => ({ ...actor })) : handler(route, method, data, actorId));
  const local = fakeLocal();
  const { state, files } = memoryState(options.savedState);
  const refresh = vi.fn(async () => undefined);
  const publish = vi.fn();
  const onShadowChanged = vi.fn();
  const log = { warn: vi.fn(), info: vi.fn() };
  const host: CompanionCloudHost = {
    retireLocalCopy: options.retireLocalCopy,
    homes: createCompanionHomeRegistry(), openState: () => state,
    readValues: options.readValues ?? (async () => options.values ?? [{ key: 'companion.profile.v1', value: { name: 'Mia' } }]),
    canonicalSession: options.canonicalSession ?? (async () => 'session-1'), rowsAfter: options.rowsAfter ?? (async () => []), latestRows: options.latestRows ?? (async () => []),
    deliverToCanonical: async () => ({ ok: true }),
    materializer: local.host, listDevices: async () => options.devices ?? [],
    ...(options.installationId ? { installationId: () => options.installationId! } : {}),
    ...(options.probe ? { probeCompanionCloud: options.probe } : {}),
    ...(options.turnActive ? { isBotBusy: async () => options.turnActive!() } : {}),
    ...(options.homeLink ? { homeLink: options.homeLink } : {}),
    ...(options.stopBotTurns ? { stopBotTurns: options.stopBotTurns } : {}),
    ...(options.upgradeArrived ? { upgradeArrived: options.upgradeArrived } : {}),
  };
  runtime = startCompanionCloud({ api, ...(options.backgroundIdentityApi ? { backgroundIdentity: {
    api: options.backgroundIdentityApi, isDeferred: options.identityDeferred ?? (() => false) } } : {}),
    backgroundMirror: options.backgroundMirror, store: options.store,
    ...(options.deleteDisposition ? { deleteDisposition: options.deleteDisposition } : {}),
    host, endpoint: 'https://chat', humanActorId: 'human', selfDeviceId: options.selfDeviceId ?? 'desk', current: options.current ?? (() => true),
    bots: () => actors.filter(a => a.homeDeviceId === (options.selfDeviceId ?? 'desk') && !state.isDemoted(a.externalId)).map(a => ({ botId: a.externalId, actorId: a.id, name: a.name })),
    actors: () => actors, refresh, refreshForeground: options.refreshForeground, publish, onShadowChanged, log, ...(options.syncProfile ? { syncProfile: options.syncProfile } : {}),
    ...(options.paused ? { paused: options.paused } : {}) });
  return { runtime, actors, calls, local, state, files, refresh, publish, onShadowChanged, host, log };
}

it.each(['empty', 'stale'])('keeps restored memory when an upload with %s local data resumes after a failed manual takeover', async localData => {
  const key = 'companion.memory.v1:user_restored.md';
  const memory = { filename: 'user_restored.md', content: 'cloud memory' };
  let cloudMemory: unknown = memory;
  const seeding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let holdSeed = true;
  let readLocal = false;
  const t = setup({ home: 'desk', readValues: async botId => {
    readLocal = true;
    return botId === 'bot_mia' && localData === 'stale' ? [{ key, value: { ...memory, content: 'old local memory' } }] : [];
  }, handler: async (route, method, data, actorId) => {
    if (route === '/preferences' && method === 'GET') {
      if (holdSeed && readLocal) {
        holdSeed = false;
        seeding.resolve();
        await release.promise;
      }
      return [{ key: 'companion.profile.v1', value: { ...MIA, templateId: 'cindy' }, revision: 1 },
        ...(actorId === 'actor-1' ? [{ key, value: cloudMemory, revision: 2 }] : [])];
    }
    if (route === '/preferences' && method === 'POST') {
      const row = data as { key: string; value: unknown };
      if (row.key === key && actorId === 'actor-1') cloudMemory = row.value;
      return { revision: 3 };
    }
    if (route === '/conversations') return { id: ROOM };
    if (method === 'PATCH') return {};
    throw new Error(`unexpected ${method} ${route}`);
  } });
  vi.spyOn(t.local.host, 'ensureCanonicalSession').mockRejectedValue(new Error('SESSION_MODEL_UNAVAILABLE'));
  const syncing = t.runtime.syncNow();
  await seeding.promise;
  t.actors[0]!.homeDeviceId = 'laptop';
  t.state.update('bot_mia', 'actor-1', entry => { entry.demoted = true; });
  const taking = t.runtime.takeOver('bot_mia');
  try {
    await vi.waitFor(() => expect(t.calls.some(call => call.method === 'PATCH')).toBe(true));
    await new Promise<void>(resolve => setImmediate(resolve));
  } finally {
    release.resolve();
  }
  await syncing;
  expect((await taking).ok).toBe(false);
  expect(cloudMemory).toEqual(memory);
  expect(t.local.memories.get(memory.filename)).toBe(memory.content);
  const persisted = memoryState(t.files.get('state.json')).state.bot('bot_mia');
  expect(persisted?.demoted).toBe(true);
  expect(persisted?.prefs[key]).toMatchObject({ local: true, hash: valueHash(memory) });
  await t.runtime.syncNow();
  expect(cloudMemory).toEqual(memory);
});

it('retries the same pending mirror batch after the account cooldown without advancing the cursor early', async () => {
  vi.useFakeTimers();
  try {
    const row = { id: 'local-1', clientId: 'input-1', role: 'user', content: 'pending', agentMeta: null, createdAt: 1234 };
    const gate = createWorkRequestGate(error => error as { status?: number; retryAt?: number });
    const posted: unknown[] = [];
    const api: CompanionApi = async <T>(route: string, _method?: string, body?: unknown): Promise<T> => {
      gate.check();
      if (!route.endsWith('/import')) throw new Error('Unexpected mirror route');
      posted.push(body);
      if (posted.length === 1) {
        const error = { status: 429, code: 'RATE_LIMITED', retryAt: Date.now() + 120000 };
        gate.observe(error);
        throw error;
      }
      return {} as T;
    };
    const t = setup({ home: 'desk', backgroundMirror: { api, check: gate.check },
      backgroundIdentityApi: fakeApi(() => []).api, identityDeferred: error => error instanceof WorkRequestDeferred,
      latestRows: async () => [row], rowsAfter: async (_sid, cursor) => cursor.createdAt < row.createdAt ? [row] : [] });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    t.runtime.kickMirror('bot_mia');
    await vi.advanceTimersByTimeAsync(2000);
    expect(posted).toHaveLength(1);
    expect(t.state.bot('bot_mia')?.mirror?.createdAt).toBe(0);
    t.runtime.kickMirror('bot_mia');
    await vi.advanceTimersByTimeAsync(119999);
    expect(posted).toHaveLength(1);
    expect(t.state.bot('bot_mia')?.mirror?.createdAt).toBe(0);
    await vi.advanceTimersByTimeAsync(15001);
    expect(posted).toEqual([posted[0], posted[0]]);
    expect(t.state.bot('bot_mia')?.mirror?.createdAt).toBe(row.createdAt);
  } finally {
    runtime?.dispose();
    vi.useRealTimers();
  }
});

describe('private report recovery', () => {
  it('does not refill a cleared conversation from the overlap on the next private report', async () => {
    const latest = { id: 'old', role: 'user', content: 'old', clientId: 'old', agentMeta: null, createdAt: 90 };
    const t = setup({ home: 'desk', latestRows: async () => [latest], handler: route => {
      if (route === '/conversations') return { id: ROOM };
      if (route.includes('/messages?')) return [100, 101].map(at => ({
        id: String(at), seq: String(at), authorId: 'actor-1', createdAt: new Date(at).toISOString(),
        content: [{ type: 'text', text: String(at) }],
      }));
      throw new Error('Unexpected report route');
    } });
    t.local.rows.push(latest);
    await t.local.host.applySessionClearedAt('session-1', 100, { assertCurrent: () => undefined });
    expect(await t.runtime.receivePrivateReport('bot_mia')).toBe(true);
    expect(t.local.rows.map(row => row.clientId)).toEqual(['old', 'cloud-history:101']);
  });

  it('retries a failed local import into the canonical chat without duplicating the report or marking read', async () => {
    const report = { id: 'report-1', seq: '1', authorId: 'actor-1', origin: 'bot', createdAt: '2026-10-29T06:00:00Z', content: [{ type: 'text', text: 'A pending confirmation' }] };
    const t = setup({ home: 'desk', handler: route => {
      if (route === '/conversations') return { id: ROOM };
      if (route.includes('/messages?')) return [report];
      throw new Error(`Unexpected report route: ${route}`);
    } });
    vi.mocked(t.local.host.insertHistory).mockRejectedValueOnce(new Error('LOCAL_BUSY'));
    await expect(t.runtime.receivePrivateReport('bot_mia')).rejects.toThrow('LOCAL_BUSY');
    expect(await t.runtime.receivePrivateReport('bot_mia')).toBe(true);
    expect(await t.runtime.receivePrivateReport('bot_mia')).toBe(true);
    expect(t.local.rows).toHaveLength(1);
    expect(t.local.host.insertHistory).toHaveBeenLastCalledWith('session-1', expect.objectContaining({ role: 'assistant', text: 'A pending confirmation' }), expect.anything());
    expect(t.calls.some(call => call.route.endsWith('/read'))).toBe(false);
    t.actors[0]!.homeDeviceId = 'laptop';
    expect(await t.runtime.receivePrivateReport('bot_mia')).toBe(false);
  });
});

describe('take over', () => {
  it.each(['active', 'paused'] as const)('repairs only the rejected fields on the %s current home, preserving unsynced local edits', async status => {
    const original = { ...MIA, soul: 'x'.repeat(12001) };
    const t = setup({ home: 'desk', handler: route => route === '/preferences'
      ? [{ key: 'companion.profile.v1', revision: 1, value: original },
        { key: 'companion.memory.v1:note.md', revision: 1, value: { content: 'old cloud memory' } }]
      : route === '/conversations' ? { id: ROOM } : route.includes('/messages?') ? [] : {} });
    t.local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    t.host.materializer!.backupProfileSource = vi.fn(async () => undefined);
    const write = vi.fn(async () => undefined);
    Object.assign(t.host, { repairProfileSources: write });
    const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
    if (!opened.ok || !opened.draft) throw new Error('missing draft');
    t.local.setProfile({ status, displayName: 'New local name', description: 'new local description' });
    t.local.memories.set('note.md', 'new local memory');
    t.local.skills.set('skill', 'new local skill');
    expect(await t.runtime.repairProfile('bot_mia', { action: 'save', token: opened.draft.token,
      values: { identitySource: 'corrected' } })).toEqual({ ok: true });
    expect(await t.local.host.readProfile('bot_mia')).toMatchObject({ status, displayName: 'New local name', description: 'new local description' });
    expect(t.local.memories.get('note.md')).toBe('new local memory');
    expect(t.local.skills.get('skill')).toBe('new local skill');
    expect(write).toHaveBeenCalledWith('bot_mia', opened.draft.fields, { identitySource: 'corrected' }, expect.anything());
    expect(t.local.host.updateProfile).not.toHaveBeenCalled();
    expect(t.local.host.rebuildContext).not.toHaveBeenCalled();
    expect(t.state.isDemoted('bot_mia')).toBe(false);
  });

  it.each(['same-runtime', 'restart', 'explicit-retry', 'revision', 'home', 'account'] as const)('retains a pending correction across a transient failure (%s)', async scenario => {
    vi.useFakeTimers();
    try {
      let profile = { ...MIA, soul: 'x'.repeat(12001) }, revision = 1, offline = true, current = true;
      const handler: ApiHandler = (route, method, data) => {
        if (route === '/preferences') {
          if (method === 'POST') { profile = (data as { value: typeof profile }).value; return { revision: ++revision }; }
          return [{ key: 'companion.profile.v1', revision, value: profile }];
        }
        if (route === '/actors') return t.actors;
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) { if (offline) throw new Error('ECONNRESET'); return []; }
        return {};
      };
      let t = setup({ home: 'desk', handler, current: () => current });
      const backup = vi.fn(async () => undefined);
      t.host.materializer!.backupProfileSource = backup;
      const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
      if (!opened.ok || !opened.draft) throw new Error('missing draft');
      expect((await t.runtime.repairProfile('bot_mia', { action: 'save', token: opened.draft.token,
        values: { identitySource: 'corrected' } })).ok).toBe(false);
      expect(t.state.isDemoted('bot_mia')).toBe(true);
      if (scenario === 'restart') {
        const savedState = t.files.get('state.json');
        t.runtime.dispose();
        t = setup({ home: 'desk', handler, savedState });
        t.host.materializer!.backupProfileSource = backup;
      }
      if (scenario === 'revision') revision++;
      if (scenario === 'home') t.actors[0]!.homeDeviceId = 'other';
      if (scenario === 'account') current = false;
      vi.mocked(t.local.host.createProfile).mockClear(); vi.mocked(t.local.host.updateProfile).mockClear();
      t.host.readValues = async () => [{ key: 'companion.profile.v1', value: { ...profile, soul: 'corrected' } }];
      offline = false;
      if (scenario === 'explicit-retry') expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
      else {
        await vi.advanceTimersByTimeAsync(60_000);
        t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
      }
      await vi.advanceTimersByTimeAsync(0);
      if (scenario === 'same-runtime' || scenario === 'restart' || scenario === 'explicit-retry') {
        expect(t.state.isDemoted('bot_mia')).toBe(false);
        expect(t.state.bot('bot_mia')?.profileCorrection).toBeDefined();
        await t.runtime.syncNow();
        expect(profile.soul).toBe('corrected');
        expect(t.state.bot('bot_mia')?.profileCorrection).toBeUndefined();
        expect(backup).toHaveBeenCalledOnce();
      } else {
        expect(t.state.isDemoted('bot_mia')).toBe(true);
        expect(t.local.host.createProfile).not.toHaveBeenCalled();
        expect(t.local.host.updateProfile).not.toHaveBeenCalled();
        expect(profile.soul).toBe('x'.repeat(12001));
      }
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  it('repairs the rejected source, backs up its original and uploads the owner edit after restoring', async () => {
    vi.useFakeTimers();
    try {
      let profile = { ...MIA, soul: 'x'.repeat(12001), user: 'keep this context' };
      let revision = 1;
      const t = setup({ home: 'desk', handler: (route, method, data) => {
        if (route === '/preferences') {
          if (method === 'POST') { profile = (data as { value: typeof profile }).value; return { revision: ++revision }; }
          return [{ key: 'companion.profile.v1', revision, value: profile }];
        }
        if (route === '/actors') return t.actors;
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      } });
      const backup = vi.fn(async () => undefined);
      t.host.materializer!.backupProfileSource = backup;
      t.host.readValues = async () => [{ key: 'companion.profile.v1', value: { ...profile,
        soul: vi.mocked(t.local.host.createProfile).mock.calls[0]?.[0].identitySource ?? profile.soul } }];
      expect(await t.runtime.takeOver('bot_mia')).toMatchObject({ ok: false, profileFailure: { field: 'identitySource' } });
      const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
      expect(opened.ok && opened.draft?.fields).toEqual([{ field: 'identitySource', source: profile.soul, maxLength: 12000 }]);
      if (!opened.ok || !opened.draft) throw new Error('missing repair draft');
      expect(await t.runtime.repairProfile('bot_mia', { action: 'save', token: opened.draft.token, values: { identitySource: profile.soul } }))
        .toMatchObject({ ok: false, profileFailure: { field: 'identitySource' } });
      expect(t.calls.every(c => c.method === 'GET')).toBe(true);
      expect(await t.runtime.repairProfile('bot_mia', { action: 'save', token: opened.draft.token, values: { identitySource: 'corrected by owner' } }))
        .toEqual({ ok: true });
      expect(backup).toHaveBeenCalledWith('bot_mia', expect.objectContaining({ soul: 'x'.repeat(12001), user: 'keep this context' }), expect.anything());
      expect(t.local.host.createProfile).toHaveBeenCalledWith(expect.objectContaining({ identitySource: 'corrected by owner', userContextSource: 'keep this context' }), expect.anything());
      expect(t.state.isDemoted('bot_mia')).toBe(false);
      await t.runtime.syncNow();
      expect(profile.soul).toBe('corrected by owner');
      expect(profile.user).toBe('keep this context');
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  it.each(['revision', 'home', 'account', 'backup', 'extra-field'] as const)('does not overwrite a recovery draft after %s changes', async change => {
    vi.useFakeTimers();
    try {
      let revision = 1; let current = true;
      const original = { ...MIA, soul: 'x'.repeat(12001) };
      const t = setup({ home: 'desk', current: () => current, handler: (route, method) => {
        if (route === '/preferences') return [{ key: 'companion.profile.v1', revision, value: original }];
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      } });
      t.host.materializer!.backupProfileSource = async () => { if (change === 'backup') throw new Error('disk full'); };
      const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
      if (!opened.ok || !opened.draft) throw new Error('missing repair draft');
      if (change === 'revision') revision++;
      if (change === 'home') t.actors[0]!.homeDeviceId = 'other';
      if (change === 'account') current = false;
      const result = await t.runtime.repairProfile('bot_mia', { action: 'save', token: opened.draft.token,
        values: { identitySource: 'corrected', ...(change === 'extra-field' ? { userContextSource: 'not rejected' } : {}) } });
      expect(result.ok).toBe(false);
      expect(t.local.host.createProfile).not.toHaveBeenCalled();
      expect(t.local.host.updateProfile).not.toHaveBeenCalled();
      expect(t.calls.filter(c => c.route === '/preferences' && c.method === 'POST')).toEqual([]);
      if (change !== 'backup') expect(t.calls.every(c => c.method === 'GET')).toBe(true);
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  it('serializes concurrent recovery submissions, including the asynchronous busy check', async () => {
    vi.useFakeTimers();
    try {
      const t = setup({ home: 'desk', turnActive: () => false, handler: (route, method) => {
        if (route === '/preferences') return [{ key: 'companion.profile.v1', revision: 1, value: { ...MIA, soul: 'x'.repeat(12001) } }];
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      } });
      t.host.materializer!.backupProfileSource = async () => undefined;
      const [opened, overlappingRead] = await Promise.all([
        t.runtime.repairProfile('bot_mia', { action: 'read' }),
        t.runtime.repairProfile('bot_mia', { action: 'read' }),
      ]);
      expect(overlappingRead).toEqual({ ok: false, code: 'BUSY' });
      if (!opened.ok || !opened.draft) throw new Error('missing draft');
      const request = { action: 'save' as const, token: opened.draft.token, values: { identitySource: 'owner edit' } };
      const results = await Promise.all([t.runtime.repairProfile('bot_mia', request), t.runtime.repairProfile('bot_mia', request)]);
      expect(results).toEqual([{ ok: true }, { ok: false, code: 'BUSY' }]);
      expect(t.local.host.createProfile).toHaveBeenCalledOnce();
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  it.each(['busy-probe', 'profile-read'] as const)('rejects a draft when home changes during %s', async phase => {
    vi.useFakeTimers();
    try {
      let saving = false;
      let entered!: () => void;
      let release!: () => void;
      const waiting = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      const rows = [{ key: 'companion.profile.v1', revision: 1, value: { ...MIA, soul: 'x'.repeat(12001) } }];
      const t = setup({ home: 'desk', handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          if (saving && phase === 'profile-read') { entered(); return gate.then(() => rows); }
          return rows;
        }
        return {};
      } });
      t.host.materializer!.backupProfileSource = vi.fn(async () => undefined);
      const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
      if (!opened.ok || !opened.draft) throw new Error('missing draft');
      if (phase === 'busy-probe') t.host.isBotBusy = async () => { entered(); await gate; return false; };
      saving = true;
      const save = t.runtime.repairProfile('bot_mia', { action: 'save', token: opened.draft.token, values: { identitySource: 'owner edit' } });
      await waiting;
      t.actors[0] = { ...t.actors[0]!, homeDeviceId: 'new-home' };
      release();
      expect(await save).toEqual({ ok: false, code: 'FAILED', profileRepairError: 'changed' });
      expect(t.calls.every(call => call.method === 'GET')).toBe(true);
      expect(t.local.host.createProfile).not.toHaveBeenCalled();
      expect(t.host.materializer!.backupProfileSource).not.toHaveBeenCalled();
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  it('corrects the authoritative large store profile without replacing its other fields', async () => {
    vi.useFakeTimers();
    try {
      const key = 'companion.profile.v1';
      const profile = { ...MIA, soul: 'x'.repeat(70000), user: 'keep user context', systemPrompt: 'p'.repeat(70000) };
      const stored = { key, revision: 2, cursor: '2', deleted: false, value: { companionStore: 1, prefRevision: 1, value: profile } };
      const t = setup({ home: 'desk', store: { enabled: () => true }, handler: route => {
        if (route === '/preferences') return [{ key, revision: 1, value: MIA }];
        if (route.startsWith('/companion-store/entry?')) return stored;
        if (route.startsWith('/companion-store/changes')) return { entries: [stored], cursor: '2', hasMore: false };
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      } });
      const backup = vi.fn(async () => undefined);
      t.host.materializer!.backupProfileSource = backup;
      const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
      if (!opened.ok || !opened.draft) throw new Error('missing draft');
      expect(opened.draft.fields[0]?.source).toBe(profile.soul);
      expect(await t.runtime.repairProfile('bot_mia', { action: 'save', token: opened.draft.token, values: { identitySource: 'owner edit' } })).toEqual({ ok: true });
      expect(backup).toHaveBeenCalledWith('bot_mia', profile, expect.anything());
      expect(t.local.host.createProfile).toHaveBeenCalledWith(expect.objectContaining({ identitySource: 'owner edit', userContextSource: profile.user }), expect.anything());
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  it('keeps the original home when handing over a profile the target would reject', async () => {
    const profile = { ...MIA, soul: 'x'.repeat(12001) };
    const t = setup({ home: 'desk', devices: [device('laptop')], values: [{ key: 'companion.profile.v1', value: profile }],
      handler: (route, method) => {
        if (route === '/preferences') return method === 'GET' ? [{ key: 'companion.profile.v1', revision: 1, value: profile }] : { revision: 2 };
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      } });
    expect(await t.runtime.switchHome('bot_mia', 'laptop')).toMatchObject({ ok: false, profileFailure: { field: 'identitySource' } });
    expect(t.actors[0]!.homeDeviceId).toBe('desk');
    expect(t.state.isDemoted('bot_mia')).toBe(false);
    expect(t.calls.some(c => c.method === 'PATCH')).toBe(false);
  });

  it.each([false, true])('uses the current store profile for validation (corrected: %s)', async corrected => {
    vi.useFakeTimers();
    try {
      let prefRevision = 1;
      const key = 'companion.profile.v1';
      const stored = { key, revision: 1, cursor: '1', deleted: false, hash: 'synthetic', size: 72000,
        value: { companionStore: 1, prefRevision: 1, value: { ...MIA,
          soul: corrected ? 'corrected' : 'x'.repeat(70000), systemPrompt: 'p'.repeat(70000) } } };
      const t = setup({ home: 'laptop', store: { enabled: () => true }, handler: (route, method) => {
        if (route === '/preferences') return method === 'GET' ? [{ key, revision: prefRevision,
          value: { ...MIA, soul: corrected && prefRevision === 1 ? 'x'.repeat(12001) : 'ok' } }] : { revision: prefRevision };
        if (route.startsWith('/companion-store/changes')) return { entries: [stored], cursor: '1', hasMore: false };
        if (route.startsWith('/companion-store/entry?')) return stored;
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      } });
      if (corrected) {
        expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
        expect(t.local.host.createProfile).toHaveBeenCalledWith(expect.objectContaining({ identitySource: 'corrected' }), expect.anything());
        return;
      }
      expect(await t.runtime.takeOver('bot_mia')).toMatchObject({ ok: false, profileFailure: { field: 'identitySource' } });
      expect(t.actors[0]!.homeDeviceId).toBe('laptop');
      expect(t.calls.every(call => call.method === 'GET')).toBe(true);
      t.actors[0]!.homeDeviceId = 'desk';
      t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      const writes = t.calls.filter(call => call.method !== 'GET');
      await vi.advanceTimersByTimeAsync(60_000);
      t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.calls.filter(call => call.method !== 'GET')).toEqual(writes);
      expect(t.local.host.createProfile).not.toHaveBeenCalled();
      prefRevision = 2;
      expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
      expect(t.local.host.createProfile).toHaveBeenCalledWith(expect.objectContaining({ identitySource: 'ok' }), expect.anything());
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  it('identifies a missing model on automatic take-over and clears it after recovery', async () => {
    vi.useFakeTimers();
    try {
      const t = setup({ home: 'desk' });
      vi.mocked(t.local.host.ensureCanonicalSession)
        .mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED', 'other'))
        .mockRejectedValueOnce(missingBotModelError())
        .mockRejectedValueOnce(missingBotModelError());
      for (const [attempt, needsSetup] of [false, true, true, false].entries()) {
        if (attempt) await vi.advanceTimersByTimeAsync(60_000);
        await t.runtime.reconcile([]);
        await vi.advanceTimersByTimeAsync(0);
        expect(t.runtime.needsModelSetup('bot_mia')).toBe(needsSetup);
        expect(t.state.isDemoted('bot_mia')).toBe(attempt < 3);
      }
      expect(t.log.warn.mock.calls.filter(([message]) => message === 'Companion take-over waiting for a local model'))
        .toEqual([['Companion take-over waiting for a local model', { actorId: 'actor-1', code: 'BOT_MODEL_REQUIRED' }]]);
      expect(t.state.bot('bot_mia')?.roomId).toBe(ROOM);
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  it('surfaces structured model unavailable codes on explicit and automatic take-over when provider route is missing', async () => {
    vi.useFakeTimers();
    try {
      const t = setup({ home: 'desk' });
      const staleRoute = Object.assign(
        new SessionModelUnavailableError('所选供应商连接不可用。请在任务中重新选择模型。'),
        { code: 'PROVIDER_ROUTE_UNAVAILABLE' },
      );
      const unnamedModelError = new SessionModelUnavailableError('尚未选择任务模型。');
      const fsError = Object.assign(new Error('missing file'), { code: 'ENOENT' });
      const netError = Object.assign(new Error('socket down'), { code: 'ECONNREFUSED' });
      vi.mocked(t.local.host.ensureCanonicalSession)
        .mockRejectedValueOnce(staleRoute)
        .mockRejectedValueOnce(unnamedModelError)
        .mockRejectedValueOnce(missingBotModelError())
        .mockRejectedValueOnce(fsError)
        .mockRejectedValueOnce(netError)
        .mockRejectedValueOnce(staleRoute);

      expect(companionFailureCode('MODEL_UNAVAILABLE')).toBe('MODEL_UNAVAILABLE');
      expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: false, code: 'MODEL_UNAVAILABLE' });
      expect(t.runtime.needsModelSetup('bot_mia')).toBe(true);
      expect(t.log.warn).toHaveBeenCalledWith('Companion home change failed', {
        action: 'takeOver', botId: 'bot_mia', code: 'PROVIDER_ROUTE_UNAVAILABLE', stage: 'local-restore',
      });

      expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: false, code: 'MODEL_UNAVAILABLE' });
      expect(t.log.warn).toHaveBeenCalledWith('Companion home change failed', {
        action: 'takeOver', botId: 'bot_mia', code: 'MODEL_UNAVAILABLE', stage: 'local-restore',
      });

      expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: false, code: 'MODEL_UNAVAILABLE' });
      expect(t.log.warn).toHaveBeenCalledWith('Companion home change failed', {
        action: 'takeOver', botId: 'bot_mia', code: 'BOT_MODEL_REQUIRED', stage: 'local-restore',
      });

      expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: false, code: 'FAILED' });
      expect(t.runtime.needsModelSetup('bot_mia')).toBe(false);
      expect(t.log.warn).toHaveBeenCalledWith('Companion home change failed', {
        action: 'takeOver', botId: 'bot_mia', code: 'ENOENT', stage: 'local-restore',
      });

      expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: false, code: 'OFFLINE' });
      expect(t.runtime.needsModelSetup('bot_mia')).toBe(false);

      await vi.advanceTimersByTimeAsync(60_000);
      await t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.runtime.needsModelSetup('bot_mia')).toBe(true);
      expect(t.log.warn).toHaveBeenCalledWith('Companion take-over waiting for a local model', {
        actorId: 'actor-1', code: 'PROVIDER_ROUTE_UNAVAILABLE',
      });

      expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
      expect(t.runtime.needsModelSetup('bot_mia')).toBe(false);
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  it.each(['automatic', 'explicit'] as const)('holds invalid profile sources and recovers through %s retry', async retry => {
    vi.useFakeTimers();
    try {
      let soul = 'x'.repeat(12001);
      const t = setup({ home: 'desk', installationId: 'this-install', handler: (route, method) => {
        if (route === '/preferences') return method === 'GET'
          ? [{ key: 'companion.profile.v1', value: { ...MIA, soul }, revision: 1 }]
          : { revision: 1 };
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      } });
      t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.runtime.profileFailure('bot_mia')).toEqual({ field: 'identitySource', maxLength: 12000 });
      expect(t.state.isDemoted('bot_mia')).toBe(true);
      const writes = t.calls.filter(call => call.method !== 'GET');
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(60_000);
        t.runtime.reconcile([]);
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(t.calls.filter(call => call.method !== 'GET')).toEqual(writes);
      expect(t.local.host.createProfile).not.toHaveBeenCalled();
      expect(t.local.host.updateProfile).not.toHaveBeenCalled();
      soul = 'x'.repeat(12000);
      if (retry === 'automatic') {
        await vi.advanceTimersByTimeAsync(60_000);
        t.runtime.reconcile([]);
        t.runtime.reconcile([]);
        await vi.advanceTimersByTimeAsync(0);
      } else {
        expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
      }
      expect(t.runtime.profileFailure('bot_mia')).toBeUndefined();
      expect(t.state.isDemoted('bot_mia')).toBe(false);
      expect(t.local.host.createProfile).toHaveBeenCalledOnce();
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  it('rejects an invalid source before moving the original home', async () => {
    const t = setup({ home: 'laptop', handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') return [{ key: 'companion.profile.v1', value: { ...MIA, soul: 'x'.repeat(12001) }, revision: 1 }];
      return {};
    } });
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: false, code: 'FAILED', profileFailure: { field: 'identitySource', maxLength: 12000 } });
    expect(t.actors[0]!.homeDeviceId).toBe('laptop');
    expect(t.calls.every(call => call.method === 'GET')).toBe(true);
    expect(t.local.host.createProfile).not.toHaveBeenCalled();
  });

  it('does not carry a rejected source across actor, home or account boundaries', async () => {
    vi.useFakeTimers();
    try {
      let current = true;
      const t = setup({ home: 'desk', current: () => current, handler: (route, method) => {
        if (route === '/preferences') return method === 'GET' ? [{ key: 'companion.profile.v1', value: { ...MIA, soul: 'x'.repeat(12001) }, revision: 1 }] : {};
        return {};
      } });
      t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.runtime.profileFailure('bot_mia')).toBeDefined();
      current = false;
      expect(t.runtime.profileFailure('bot_mia')).toBeUndefined();
      expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: false, code: 'NOT_ENABLED' });
      current = true;
      t.actors[0]!.homeDeviceId = 'elsewhere';
      expect(t.runtime.profileFailure('bot_mia')).toBeUndefined();
      t.actors[0]!.homeDeviceId = 'desk';
      t.actors[0]!.id = 'replacement';
      expect(t.runtime.profileFailure('bot_mia')).toBeUndefined();
      t.runtime.dispose();
      expect(t.runtime.profileFailure('bot_mia')).toBeUndefined();
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  it('refuses a different Cindy before changing its home or claiming the installation', async () => {
    const t = setup({ home: 'laptop', installationId: 'this-install', handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') return [{ key: 'companion.profile.v1', value: { ...MIA, templateId: 'cindy' }, revision: 1 }];
      return {};
    } });
    t.local.host.findConflictingCindy = vi.fn(async () => 'local-cindy');
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: false, code: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'local-cindy', conflictingDeviceId: 'desk' });
    expect(t.log.warn).toHaveBeenCalledWith('Companion home change failed', {
      action: 'takeOver', botId: 'bot_mia', code: 'LOCAL_CINDY_CONFLICT', stage: 'profile-check', conflictingBotId: 'local-cindy',
    });
    expect(t.calls.every(call => call.method === 'GET')).toBe(true);
    expect(t.actors[0]!.homeDeviceId).toBe('laptop');
    expect(t.local.host.createProfile).not.toHaveBeenCalled();
    expect(t.local.host.updateProfile).not.toHaveBeenCalled();
  });

  it('holds a conflicting Cindy without repeating cloud writes, then resumes after the conflict clears', async () => {
    vi.useFakeTimers();
    try {
      const t = setup({ home: 'desk', handler: (route, method) => {
        if (route === '/preferences') return method === 'GET' ? [{ key: 'companion.profile.v1', value: { ...MIA, templateId: 'cindy' }, revision: 1 }] : { revision: 1 };
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      } });
      const conflict = vi.fn(async (): Promise<string | null> => 'local-cindy');
      t.local.host.findConflictingCindy = conflict;
      t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.state.isDemoted('bot_mia')).toBe(true);
      expect(t.local.host.createProfile).not.toHaveBeenCalled();
      const calls = t.calls.length;
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(60_000);
        t.runtime.reconcile([]);
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(t.calls).toHaveLength(calls);
      expect(t.local.host.writeSystemPrompt).not.toHaveBeenCalled();
      conflict.mockResolvedValue(null);
      await vi.advanceTimersByTimeAsync(60_000);
      t.runtime.reconcile([]);
      t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.state.isDemoted('bot_mia')).toBe(false);
      expect(t.local.host.createProfile).toHaveBeenCalledOnce();
      t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.local.host.createProfile).toHaveBeenCalledOnce();
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  it.each(['replacement-actor', 'explicit-retry'])('rechecks cloud identity after a conflict: %s', async mode => {
    vi.useFakeTimers();
    try {
      let templateId: string | undefined = 'cindy';
      const t = setup({ home: 'desk', handler: (route, method) => {
        if (route === '/preferences') return method === 'GET' ? [{ key: 'companion.profile.v1', value: { ...MIA, templateId }, revision: 1 }] : { revision: 1 };
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      } });
      t.local.host.findConflictingCindy = vi.fn(async () => 'local-cindy');
      t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.state.isDemoted('bot_mia')).toBe(true);
      templateId = undefined;
      if (mode === 'replacement-actor') {
        t.actors[0]!.id = 'replacement';
        await vi.advanceTimersByTimeAsync(60_000);
        t.runtime.reconcile([]);
        await vi.advanceTimersByTimeAsync(0);
      } else {
        expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
      }
      expect(t.state.isDemoted('bot_mia')).toBe(false);
      expect(t.local.host.createProfile).toHaveBeenCalledOnce();
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  it.each([null, '🐢', '🦊'])('restores the current cloud avatar when the cached avatar is %s', async cachedAvatar => {
    const readActors = vi.fn(async () => [{ ...t.actors[0]!, avatar: '🦊' }]);
    const t = setup({ home: 'laptop', readActors });
    t.actors[0]!.avatar = cachedAvatar;
    let localAvatar: string | undefined;
    t.host.materializer!.createProfile = vi.fn(async input => {
      const restored = await restoreCloudAvatar(input.avatar);
      if (!('portable' in restored)) throw new Error('unexpected image');
      localAvatar = restored.portable;
      t.local.setProfile({ status: 'active', displayName: input.name, description: input.description });
    });
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
    expect(localAvatar).toBe('🦊');
    expect(readActors).toHaveBeenCalledOnce();
    t.actors[0]!.avatar = '🦊';
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(localAvatar).toBe('🦊');
    expect(t.state.isDemoted('bot_mia')).toBe(false);
    expect(t.local.host.createProfile).toHaveBeenCalledOnce();
  });

  it('restores the current cloud avatar on automatic arrival too', async () => {
    const t = setup({ home: 'desk', readActors: async () => [{ ...t.actors[0]!, avatar: '🦊' }] });
    await t.runtime.reconcile([]);
    await vi.waitFor(() => expect(t.local.host.createProfile).toHaveBeenCalledWith(expect.objectContaining({ avatar: '🦊' }), expect.anything()));
    await vi.waitFor(() => expect(t.state.isDemoted('bot_mia')).toBe(false));
  });

  it.each(['account', 'disposed', 'failure', 'retired', 'moved', 'replaced', 'cache-replaced', 'cache-moved'] as const)('does not restore stale identity after the authoritative read is %s', async scenario => {
    let current = true;
    const readActors = vi.fn(async () => {
      if (scenario === 'account') current = false;
      if (scenario === 'disposed') t.runtime.dispose();
      if (scenario === 'failure') throw new Error('REQUEST_TIMEOUT');
      if (scenario === 'cache-replaced') t.actors[0]!.id = 'replacement';
      if (scenario === 'cache-moved') t.actors[0]!.homeDeviceId = 'elsewhere';
      return [{ ...t.actors[0]!, avatar: '🦊', ...(scenario === 'retired' ? { disabled: true } : {}),
        ...(scenario === 'moved' ? { homeDeviceId: 'elsewhere' } : {}), ...(scenario === 'replaced' ? { id: 'replacement' } : {}) }];
    });
    const t = setup({ home: 'laptop', readActors, current: () => current });
    expect((await t.runtime.takeOver('bot_mia')).ok).toBe(false);
    expect(t.local.host.createProfile).not.toHaveBeenCalled();
    expect(t.local.host.updateProfile).not.toHaveBeenCalled();
    expect(t.state.isDemoted('bot_mia')).toBe(true);
  });

  it('coalesces authoritative rosters for a batch of arrivals', async () => {
    let release!: (actors: CompanionRuntimeActor[]) => void;
    const response = new Promise<CompanionRuntimeActor[]>(resolve => { release = resolve; });
    const readActors = vi.fn(() => response);
    const t = setup({ home: 'desk', readActors });
    for (let index = 2; index <= 4; index++) t.actors.push({ ...t.actors[0]!, id: `actor-${index}`, externalId: `bot_${index}` });
    const avatars = ['🦊', '🐢', '🐳', '🐼'];
    const cloud = t.actors.map((actor, index) => ({ ...actor, avatar: avatars[index]! }));
    vi.mocked(t.local.host.readProfile).mockResolvedValue(null);
    vi.mocked(t.local.host.createProfile).mockResolvedValue(undefined);
    try {
      await t.runtime.reconcile([]);
      await vi.waitFor(() => expect(readActors).toHaveBeenCalledTimes(1));
      release(cloud);
      await vi.waitFor(() => expect(t.local.host.createProfile).toHaveBeenCalledTimes(4));
      await vi.waitFor(() => expect(t.actors.every(actor => !t.state.isDemoted(actor.externalId))).toBe(true));
      for (const actor of cloud) expect(t.local.host.createProfile).toHaveBeenCalledWith(
        expect.objectContaining({ id: actor.externalId, avatar: actor.avatar }), expect.anything());
      await t.runtime.reconcile(t.actors.map(actor => ({ id: actor.externalId, status: 'active' })));
      expect(readActors).toHaveBeenCalledTimes(1);
    } finally { release(cloud); }
  });

  it('waits for a post-confirmation roster when another takeover starts during a read', async () => {
    let release!: (actors: CompanionRuntimeActor[]) => void;
    const response = new Promise<CompanionRuntimeActor[]>(resolve => { release = resolve; });
    const readActors = vi.fn((): Promise<CompanionRuntimeActor[]> => readActors.mock.calls.length === 1 ? response
      : Promise.resolve(t.actors.map(actor => ({ ...actor, avatar: '🦊' }))));
    const t = setup({ home: 'laptop', readActors });
    t.actors.push({ ...t.actors[0]!, id: 'actor-2', externalId: 'bot_second' });
    vi.mocked(t.local.host.readProfile).mockResolvedValue(null);
    vi.mocked(t.local.host.createProfile).mockResolvedValue(undefined);
    const first = t.runtime.takeOver('bot_mia');
    await vi.waitFor(() => expect(readActors).toHaveBeenCalledTimes(1));
    const early = t.actors.map(actor => ({ ...actor, avatar: '🐢' }));
    const second = t.runtime.takeOver('bot_second');
    try {
      await vi.waitFor(() => expect(t.state.isDemoted('bot_second')).toBe(true));
      expect(readActors).toHaveBeenCalledTimes(1);
      release(early);
      expect(await first).toEqual({ ok: true });
      expect(await second).toEqual({ ok: true });
      expect(readActors).toHaveBeenCalledTimes(2);
      expect(t.local.host.createProfile).toHaveBeenCalledWith(expect.objectContaining({ id: 'bot_second', avatar: '🦊' }), expect.anything());
      expect(t.state.isDemoted('bot_second')).toBe(false);
    } finally { release(early); }
  });

  it.each(['failure', 'account', 'disposed'] as const)('stops a queued roster after %s and releases the batch', async scenario => {
    let release!: (actors: CompanionRuntimeActor[]) => void;
    let reject!: (error: Error) => void;
    let current = true;
    const response = new Promise<CompanionRuntimeActor[]>((resolve, fail) => { release = resolve; reject = fail; });
    const readActors = vi.fn((): Promise<CompanionRuntimeActor[]> => readActors.mock.calls.length === 1 ? response
      : Promise.resolve(t.actors.map(actor => ({ ...actor, avatar: '🦊' }))));
    const t = setup({ home: 'laptop', readActors, current: () => current });
    t.actors.push({ ...t.actors[0]!, id: 'actor-2', externalId: 'bot_second' });
    vi.mocked(t.local.host.readProfile).mockResolvedValue(null);
    vi.mocked(t.local.host.createProfile).mockResolvedValue(undefined);
    const first = t.runtime.takeOver('bot_mia');
    await vi.waitFor(() => expect(readActors).toHaveBeenCalledTimes(1));
    const second = t.runtime.takeOver('bot_second');
    try {
      await vi.waitFor(() => expect(t.state.isDemoted('bot_second')).toBe(true));
      if (scenario === 'account') current = false;
      if (scenario === 'disposed') t.runtime.dispose();
      if (scenario === 'failure') reject(new Error('REQUEST_TIMEOUT'));
      else release(t.actors.map(actor => ({ ...actor })));
      expect((await first).ok).toBe(false);
      expect((await second).ok).toBe(false);
      expect(readActors).toHaveBeenCalledTimes(1);
      expect(t.local.host.createProfile).not.toHaveBeenCalled();
      expect(t.actors.every(actor => t.state.isDemoted(actor.externalId))).toBe(true);
      if (scenario === 'failure') {
        expect(await t.runtime.takeOver('bot_second')).toEqual({ ok: true });
        expect(t.state.isDemoted('bot_second')).toBe(false);
      }
    } finally { release(t.actors.map(actor => ({ ...actor }))); }
  });

  it('resolves an uncached actor through the explicit refresh channel before taking over', async () => {
    let restore = () => {};
    const foreground = vi.fn(async () => { restore(); });
    const t = setup({ home: 'laptop', refreshForeground: foreground });
    const actor = t.actors.pop()!;
    restore = () => { t.actors.push(actor); };
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
    expect(foreground).toHaveBeenCalledOnce();
    expect(t.refresh).not.toHaveBeenCalled();
  });
  it('moves the home with compare-and-set, then builds the local companion', async () => {
    const t = setup({ home: 'laptop' });
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
    expect(t.calls.find(call => call.method === 'PATCH')).toMatchObject({ route: '/actors/actor-1', data: { homeDeviceId: 'desk', expectedHomeDeviceId: 'laptop' } });
    expect(t.actors[0]!.homeDeviceId).toBe('desk');
    expect(t.local.host.createProfile).toHaveBeenCalledOnce();
    expect(t.publish).toHaveBeenCalled();
  });

  it('upgrades the teammate to V2 once it arrived, and not when the take-over did not complete', async () => {
    const upgradeArrived = vi.fn(async () => undefined);
    const t = setup({ home: 'laptop', upgradeArrived });
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
    await vi.waitFor(() => expect(upgradeArrived).toHaveBeenCalledExactlyOnceWith('bot_mia'));
    const failed = setup({ home: 'laptop', upgradeArrived: vi.fn(async () => undefined) });
    vi.mocked(failed.local.host.createProfile).mockRejectedValueOnce(new Error('DISK_FULL'));
    expect((await failed.runtime.takeOver('bot_mia')).ok).toBe(false);
    expect(failed.host.upgradeArrived).not.toHaveBeenCalled();
  });

  it('tells what depends on the hidden copies when this one is hidden and again when it is lifted', async () => {
    const t = setup({ home: 'laptop' });
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
    expect(t.state.isDemoted('bot_mia')).toBe(false);
    expect(t.onShadowChanged).toHaveBeenCalledTimes(2);
  });

  it('does not move the home while the cloud has no profile snapshot', async () => {
    const t = setup({ home: 'laptop', handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') return [];
      return {};
    } });
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: false, code: 'PROFILE_SNAPSHOT_MISSING' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(t.local.host.createProfile).not.toHaveBeenCalled();
    expect(t.log.warn).toHaveBeenCalledWith('Companion home change failed', {
      action: 'takeOver', botId: 'bot_mia', code: 'PROFILE_SNAPSHOT_MISSING', stage: 'profile-check',
    });
  });

  it('recovers a same-device reinstall without a cloud profile snapshot and allows confirmed cross-device recovery', async () => {
    const sameDevice = setup({ home: 'desk', installationId: 'fresh-install', handler: (route, method) => {
      if (route === '/preferences') return method === 'GET'
        ? [{ key: 'companion.install.v1', value: { installationId: 'wiped-install', deviceId: 'desk' }, revision: 1 }]
        : { revision: 2 };
      if (route === '/conversations') return { id: ROOM };
      if (route.includes('/messages?')) return [];
      return {};
    } });
    sameDevice.actors[0] = { id: 'actor-1', kind: 'bot', externalId: 'cindy-default', name: 'Cindy', avatar: null, homeDeviceId: 'desk' };
    sameDevice.local.host.findConflictingCindy = vi.fn(async () => 'other-cindy');
    expect(await sameDevice.runtime.takeOver('cindy-default')).toEqual({
      ok: false, code: 'LOCAL_CINDY_CONFLICT', conflictingBotId: 'other-cindy', conflictingDeviceId: 'desk',
    });
    sameDevice.local.host.findConflictingCindy = vi.fn(async () => null);
    expect(await sameDevice.runtime.takeOver('cindy-default')).toEqual({ ok: true });
    expect(sameDevice.state.isDemoted('cindy-default')).toBe(false);
    expect(sameDevice.local.host.createProfile).toHaveBeenCalledWith(expect.objectContaining({
      id: 'cindy-default', name: 'Cindy', templateId: 'cindy', fallbackOnTransient: true,
    }), expect.anything());

    const crossDevice = setup({ home: 'laptop', handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') return [];
      if (route === '/conversations') return { id: ROOM };
      if (route.includes('/messages?')) return [];
      return {};
    } });
    expect(await crossDevice.runtime.takeOver('bot_mia')).toEqual({ ok: false, code: 'PROFILE_SNAPSHOT_MISSING' });
    expect(crossDevice.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(await crossDevice.runtime.takeOver('bot_mia', { allowMissingProfile: true })).toEqual({ ok: true });
    expect(crossDevice.actors[0]!.homeDeviceId).toBe('desk');
    expect(crossDevice.state.isDemoted('bot_mia')).toBe(false);
  });

  it.each(['profile-check', 'install-claim', 'local-restore'] as const)('logs the first take-over failure at %s without including the error message', async stage => {
    const failure = new Error('private response /some/account/file');
    const t = setup({ home: 'desk', installationId: 'this-install', handler: (route, method) => {
      if (route === '/preferences') {
        if (stage === 'profile-check' || (stage === 'install-claim' && method === 'POST')) throw failure;
        return method === 'GET' ? [
          { key: 'companion.profile.v1', value: MIA, revision: 1 },
          { key: 'companion.install.v1', value: { installationId: 'old-install', deviceId: 'desk' }, revision: 1 },
        ] : { revision: 2 };
      }
      if (route === '/conversations') return { id: ROOM };
      if (route.includes('/messages?')) return [];
      return {};
    } });
    t.local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    t.state.update('bot_mia', 'actor-1', entry => { entry.demoted = true; entry.pendingRebuild = true; });
    vi.mocked(t.local.host.rebuildContext).mockRejectedValueOnce(failure);

    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: false, code: 'FAILED' });
    expect(t.state.isDemoted('bot_mia')).toBe(true);
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(stage !== 'profile-check');
    expect(t.local.host.rebuildContext).toHaveBeenCalledTimes(stage === 'local-restore' ? 1 : 0);
    expect(t.log.warn).toHaveBeenCalledExactlyOnceWith('Companion home change failed', {
      action: 'takeOver', botId: 'bot_mia', code: 'FAILED', stage,
    });
  });

  it('does not move the home for an incomplete profile snapshot', async () => {
    const t = setup({ home: 'laptop', handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') return [{ key: 'companion.profile.v1', value: { name: 'Mia' }, revision: 1 }];
      return {};
    } });
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: false, code: 'PROFILE_SNAPSHOT_MISSING' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  it('returns the current home when another device won', async () => {
    const t = setup({ home: 'laptop', handler: (route, method) => {
      if (method === 'PATCH') throw rejection(409, 'HOME_DEVICE_CONFLICT', { homeDeviceId: 'tablet' });
      return route === '/preferences' ? [{ key: 'companion.profile.v1', value: MIA, revision: 1 }] : [];
    } });
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'tablet' });
    expect(t.refresh).toHaveBeenCalled();
    expect(t.local.host.createProfile).not.toHaveBeenCalled();
  });

  it('reports an unreachable server as offline', async () => {
    const t = setup({ home: 'laptop', handler: () => { throw Object.assign(new Error('REQUEST_TIMEOUT')); } });
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: false, code: 'OFFLINE' });
  });

  it('still compares with the server when the cached home already says this computer', async () => {
    const t = setup({ home: 'desk' });
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
    expect(t.calls.filter(call => call.method === 'PATCH').map(call => call.data)).toEqual([{ homeDeviceId: 'desk', expectedHomeDeviceId: 'desk' }]);
  });
});

describe('reconcile', () => {
  it.each([true, false])('distinguishes local identity deferral from a failed check and leaves rechecks due (%s)', async deferred => {
    vi.useFakeTimers();
    try {
      const rejected = new Error('CHECK_NOT_COMPLETED');
      let fail = false;
      const background = fakeApi(() => {
        if (fail) throw rejected;
        return [{ key: 'companion.install.v1', revision: 1, value: { installationId: 'this-install', deviceId: 'desk' } }];
      });
      const t = setup({ home: 'desk', installationId: 'this-install', backgroundIdentityApi: background.api,
        identityDeferred: error => deferred && error === rejected });
      const locals = [{ id: 'bot_mia', status: 'active' }];
      t.runtime.reconcile(locals); await vi.advanceTimersByTimeAsync(0);
      expect(t.runtime.installConfirmed('bot_mia')).toBe(true);
      await vi.advanceTimersByTimeAsync(120_000);
      fail = true; t.runtime.reconcile(locals); await vi.advanceTimersByTimeAsync(0);
      expect(t.runtime.installConfirmed('bot_mia')).toBe(deferred);
      fail = false; t.runtime.reconcile(locals); await vi.advanceTimersByTimeAsync(0);
      expect(background.calls).toHaveLength(3);
      expect(t.runtime.installConfirmed('bot_mia')).toBe(true);
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });
  it.each(['install', 'arrival', 'retirement'] as const)('uses background identity admission for %s without blocking explicit user actions', async kind => {
    vi.useFakeTimers();
    try {
      const background = vi.fn(async () => { throw new Error('BACKGROUND_DEFERRED'); });
      const t = setup({ home: 'desk', installationId: kind === 'install' ? 'this-install' : undefined, backgroundIdentityApi: background });
      if (kind === 'retirement') t.state.update('bot_mia', 'actor-1', entry => { entry.retirePending = true; });
      t.runtime.reconcile(kind === 'arrival' ? [] : [{ id: 'bot_mia', status: 'active' }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(background).toHaveBeenCalledOnce();
      expect(t.calls).toHaveLength(0);
      expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
      expect(t.calls.some(call => call.route === '/preferences')).toBe(true);
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });
  it('demotes a local copy whose home is another computer', () => {
    const t = setup({ home: 'laptop' });
    t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.state.isDemoted('bot_mia')).toBe(true);
    expect(t.local.host.createProfile).not.toHaveBeenCalled();
  });

  it('materializes a companion handed to this computer once, and not a companion deleted here', async () => {
    const t = setup({ home: 'desk' });
    t.local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    t.state.update('bot_mia', 'actor-1', entry => { entry.demoted = true; });
    t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.waitFor(() => expect(t.state.isDemoted('bot_mia')).toBe(false));
    expect(t.local.host.updateProfile).toHaveBeenCalledOnce();
    t.runtime.dispose();

    const deleted = setup({ home: 'desk' });
    deleted.state.update('bot_mia', 'actor-1', entry => { entry.mirror = { sessionId: 's', createdAt: 1, id: 'x' }; });
    deleted.runtime.reconcile([]);
    await Promise.resolve();
    expect(deleted.local.host.createProfile).not.toHaveBeenCalled();
  });

  it('builds a companion this computer never had when it is handed here', async () => {
    const t = setup({ home: 'desk' });
    t.runtime.reconcile([]);
    await vi.waitFor(() => expect(t.local.host.createProfile).toHaveBeenCalledOnce());
  });
});

describe('transfer', () => {
  it('can hand over without a history reader only when there is no canonical conversation', async () => {
    let session: string | null = 'session-1';
    const t = setup({ home: 'desk', devices: [device('laptop')], canonicalSession: async () => session });
    delete t.host.materializer;
    expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: false, code: 'NOT_ENABLED' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    session = null;
    expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: true });
    expect(t.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
  });

  it('excludes only the canonical clear while committing a home change and releases it on failure', async () => {
    const t = setup({ home: 'desk', devices: [device('laptop')], values: [],
      handler: (route, method) => {
        if (route === '/preferences') return [{ key: 'companion.profile.v1', value: MIA, revision: 1 }];
        if (route === '/conversations') return { id: ROOM };
        if (method === 'PATCH') {
          expect(tryBeginSessionWrite('session-1', 'clear')).toBeNull();
          const other = tryBeginSessionWrite('other', 'clear');
          expect(other).toBeTypeOf('function');
          other?.();
          throw rejection(409, 'HOME_DEVICE_CONFLICT', { homeDeviceId: 'tablet' });
        }
        throw new Error('Unexpected request');
      } });
    const clear = tryBeginSessionWrite('session-1', 'clear');
    try {
      expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: false, code: 'BUSY' });
      expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    } finally { clear?.(); }
    expect(await t.runtime.transfer('bot_mia', 'laptop')).toMatchObject({ ok: false, code: 'HOME_CONFLICT' });
    expect(t.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
    const retry = tryBeginSessionWrite('session-1', 'clear');
    expect(retry).toBeTypeOf('function');
    retry?.();
  });

  it('keeps the home when a clear commits during the final profile read and publishes it on retry', async () => {
    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const values: Array<{ key: string; value: unknown }> = [];
    const t = setup({ home: 'desk', devices: [device('laptop')], values,
      handler: async (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          reading.resolve();
          await resume.promise;
          return [{ key: 'companion.profile.v1', value: MIA, revision: 1 }];
        }
        if (route === '/preferences' && method === 'POST') return { revision: 1 };
        if (route === '/conversations') return { id: ROOM };
        if (method === 'PATCH') return {};
        throw new Error('Unexpected request');
      } });
    t.state.update('bot_mia', 'actor-1', entry => { entry.prefsSeeded = true; });
    const moving = t.runtime.transfer('bot_mia', 'laptop');
    await reading.promise;
    await t.local.host.applySessionClearedAt('session-1', 300, { assertCurrent: () => undefined });
    values.push({ key: COMPANION_SESSION_CLEAR_KEY, value: { clearedAtMs: 300 } });
    resume.resolve();
    expect(await moving).toEqual({ ok: false, code: 'BUSY' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: true });
    expect(t.state.bot('bot_mia')?.prefs[COMPANION_SESSION_CLEAR_KEY]?.clearedAtMs).toBe(300);
  });

  it('keeps the original home if the clear revision still conflicts after rereading', async () => {
    const key = COMPANION_SESSION_CLEAR_KEY;
    const t = setup({ home: 'desk', devices: [device('laptop')], values: [{ key, value: { clearedAtMs: 300 } }],
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') return [{ key: 'companion.profile.v1', value: MIA, revision: 1 }];
        if (route === '/preferences' && method === 'POST') throw rejection(409, 'REVISION_CONFLICT', { revision: 2 });
        if (route === '/conversations') return { id: ROOM };
        throw new Error('Unexpected request');
      } });
    expect(await t.runtime.transfer('bot_mia', 'laptop')).toMatchObject({ ok: false });
    expect(t.calls.filter(call => call.route === '/preferences' && call.method === 'POST').map(call => call.data)).toEqual([
      expect.objectContaining({ key, expectedRevision: 0 }),
      expect.objectContaining({ key, expectedRevision: 2 }),
    ]);
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(t.state.bot('bot_mia')?.prefs[COMPANION_SESSION_CLEAR_KEY]?.clearedAtMs).toBeUndefined();
  });

  it('hands off a confirmed clear to the same actor before changing homes, even with an empty room', async () => {
    const key = COMPANION_SESSION_CLEAR_KEY;
    const value = { clearedAtMs: 1234 };
    const prefs = new Map<string, unknown>([['companion.profile.v1', MIA]]);
    const handler: ApiHandler = (route, method, data, actorId) => {
      if (route === '/preferences') {
        expect(actorId).toBe('actor-1');
        if (method === 'GET') return [...prefs].map(([key, value]) => ({ key, value, revision: 1 }));
        const row = data as { key: string; value: unknown };
        prefs.set(row.key, row.value);
        return { revision: 1 };
      }
      if (route === '/conversations') return { id: ROOM };
      if (route.includes('/messages?')) return [];
      if (method === 'PATCH') {
        expect(prefs.get(key)).toEqual(value);
        return {};
      }
      throw new Error(`unexpected ${method} ${route}`);
    };
    const from = setup({ home: 'desk', devices: [device('laptop')], values: [{ key, value }], handler });
    try {
      expect(await from.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: true });
    } finally { from.runtime.dispose(); }
    const to = setup({ home: 'laptop', selfDeviceId: 'laptop', handler });
    to.local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    to.state.update('bot_mia', 'actor-1', entry => { entry.demoted = true; });
    await to.runtime.reconcile([]);
    await vi.waitFor(() => expect(to.state.isDemoted('bot_mia')).toBe(false));
    expect(await to.local.host.sessionClearedAt('session-1')).toBe(value.clearedAtMs);
    expect(to.local.host.insertHistory).not.toHaveBeenCalled();
    expect(to.local.host.rebuildContext).toHaveBeenCalledOnce();
  });

  it('flushes uploads and the mirror before moving the home, then demotes locally', async () => {
    const t = setup({ home: 'desk', devices: [device('laptop')] });
    expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: true });
    const order = t.calls.map(call => `${call.method} ${call.route}`);
    const patch = order.indexOf('PATCH /actors/actor-1');
    const conversation = order.lastIndexOf('POST /conversations');
    const upload = order.lastIndexOf('GET /preferences');
    expect(conversation).toBeGreaterThanOrEqual(0);
    expect(upload).toBeGreaterThan(conversation);
    expect(upload).toBeLessThan(patch);
    expect(t.calls[patch]!.data).toEqual({ homeDeviceId: 'laptop', expectedHomeDeviceId: 'desk' });
    expect(t.state.isDemoted('bot_mia')).toBe(true);
    expect(t.actors[0]!.homeDeviceId).toBe('laptop');
  });

  it.each([
    ['unknown', []],
    ['offline', [device('laptop', { online: false })]],
    ['remote control off', [device('laptop', { remoteControlEnabled: false })]],
    ['a phone', [device('laptop', { platform: 'ios' })]],
  ])('rejects a target that is %s without touching the home', async (_name, devices) => {
    const t = setup({ home: 'desk', devices });
    expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: false, code: 'TARGET_UNAVAILABLE' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  it('does not move the home when the flush cannot reach the server', async () => {
    const t = setup({ home: 'desk', devices: [device('laptop')], handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') throw rejection(503, 'UNAVAILABLE');
      return {};
    } });
    expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: false, code: 'OFFLINE' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(t.state.isDemoted('bot_mia')).toBe(false);
  });

  it('uploads again when the companion changed during the flush, and refuses while it keeps changing', async () => {
    let version = 0;
    const once = setup({ home: 'desk', devices: [device('laptop')], readValues: async (_botId, scope) => {
      if (scope === 'skills') return [];
      const current = [{ key: 'companion.profile.v1', value: { name: `Mia ${version}` } }];
      if (version < 1) version += 1;
      return current;
    } });
    expect(await once.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: true });
    const order = once.calls.map(call => `${call.method} ${call.route}`);
    expect(order.filter(entry => entry === 'POST /preferences')).toHaveLength(2);
    expect(order.lastIndexOf('POST /preferences')).toBeLessThan(order.indexOf('PATCH /actors/actor-1'));
    once.runtime.dispose();

    let tick = 0;
    const busy = setup({ home: 'desk', devices: [device('laptop')],
      readValues: async () => [{ key: 'companion.profile.v1', value: { name: `Mia ${tick++}` } }] });
    expect(await busy.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: false, code: 'FAILED' });
    expect(busy.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  it('waits for a background upload already in flight before flushing and moving the home', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    const t = setup({ home: 'desk', devices: [device('laptop')], readValues: async () => {
      if (first) { first = false; await held; }
      return [{ key: 'companion.profile.v1', value: MIA }];
    } });
    const background = t.runtime.syncNow();
    await new Promise(resolve => setTimeout(resolve, 0));
    const moved = t.runtime.transfer('bot_mia', 'laptop');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    release();
    await background;
    expect(await moved).toEqual({ ok: true });
    const order = t.calls.map(call => `${call.method} ${call.route}`);
    expect(order.lastIndexOf('GET /preferences')).toBeLessThan(order.indexOf('PATCH /actors/actor-1'));
  });

  it('publishes the actor name and avatar before moving the home, and stays put when that fails', async () => {
    const order: string[] = [];
    const t = setup({ home: 'desk', devices: [device('laptop')], syncProfile: async botId => { order.push(`profile:${botId}`); } });
    expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: true });
    const patch = t.calls.findIndex(call => call.method === 'PATCH');
    expect(order).toEqual(['profile:bot_mia']);
    expect(patch).toBeGreaterThanOrEqual(0);
    t.runtime.dispose();

    const failing = setup({ home: 'desk', devices: [device('laptop')], syncProfile: async () => { throw new Error('AVATAR_UPLOAD_FAILED'); } });
    expect(await failing.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: false, code: 'FAILED' });
    expect(failing.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(failing.state.isDemoted('bot_mia')).toBe(false);
  });

  it.each([
    [400, 'FAILED'],
    [422, 'FAILED'],
    [408, 'OFFLINE'],
    [429, 'OFFLINE'],
    [503, 'OFFLINE'],
  ] as const)('reports a profile sync response of %i as %s without moving the home', async (status, code) => {
    const syncProfile = vi.fn(async () => { throw rejection(status, 'REQUEST_FAILED'); });
    const t = setup({ home: 'desk', devices: [device('laptop')], syncProfile });
    expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: false, code });
    expect(syncProfile).toHaveBeenCalledWith('bot_mia');
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(t.state.isDemoted('bot_mia')).toBe(false);
  });

  it('uploads an edit made while the name and avatar were being published, before moving the home', async () => {
    let values: Array<{ key: string; value: unknown }> = [{ key: 'companion.profile.v1', value: { name: 'Mia' } }];
    const t = setup({ home: 'desk', devices: [device('laptop')], readValues: async () => values,
      syncProfile: async () => { values = [...values, { key: 'companion.memory.v1:late.md', value: { content: 'saved meanwhile' } }]; } });
    expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: true });
    const late = t.calls.findIndex(call => call.method === 'PUT' && String(call.route).includes('late.md')
      || (call.data as { key?: string } | undefined)?.key === 'companion.memory.v1:late.md');
    const patch = t.calls.findIndex(call => call.method === 'PATCH');
    expect(late).toBeGreaterThanOrEqual(0);
    expect(late).toBeLessThan(patch);
  });

  describe('when something new is saved after the upload read it', () => {
    const turn = (n: number) => [
      { id: `ask-${n}`, clientId: `c-ask-${n}`, role: 'user', content: `question ${n}`, agentMeta: null, createdAt: 1_000 + n * 10 },
      { id: `reply-${n}`, clientId: `c-reply-${n}`, role: 'assistant', content: `answer ${n}`, agentMeta: null, createdAt: 1_001 + n * 10 },
    ];
    const conversation = () => {
      const rows = turn(0);
      return {
        rows,
        rowsAfter: async (_sessionId: string, cursor: { createdAt: number; id: string }, limit: number) => rows
          .filter(row => row.createdAt > cursor.createdAt || (row.createdAt === cursor.createdAt && row.id > cursor.id)).slice(0, limit),
        latestRows: async (_sessionId: string, limit: number) => [...rows].reverse().slice(0, limit),
      };
    };
    const imported = (calls: Array<{ route: string; data: unknown }>) => calls.filter(call => call.route.endsWith('/import'))
      .flatMap(call => (call.data as { messages: Array<{ sourceId: string }> }).messages.map(message => message.sourceId.split(':').at(-1)));

    it('uploads a short turn that both busy checks missed before moving the home', async () => {
      const { rows, ...reads } = conversation();
      let published = 0;
      const t = setup({ home: 'desk', devices: [device('laptop')], turnActive: () => false, ...reads,
        syncProfile: async () => { if (++published === 1) rows.push(...turn(1)); } });
      expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: true });
      const patch = t.calls.findIndex(call => call.method === 'PATCH');
      expect(patch).toBeGreaterThan(-1);
      expect(imported(t.calls.slice(0, patch))).toEqual(['ask-0', 'reply-0', 'ask-1', 'reply-1']);
      expect(t.state.isDemoted('bot_mia')).toBe(true);
    });

    it('uploads memory saved after the last upload pass before moving the home', async () => {
      const key = 'companion.memory.v1:late.md';
      const values: Array<{ key: string; value: unknown }> = [{ key: 'companion.profile.v1', value: MIA }];
      const uploaded: string[] = [];
      const t = setup({ home: 'desk', devices: [device('laptop')], values, handler: (route, method, data) => {
        if (route === '/preferences' && method === 'GET') {
          if (uploaded.length && values.length === 1) values.push({ key, value: { filename: 'late.md', content: 'saved meanwhile' } });
          return [{ key: 'companion.profile.v1', value: MIA, revision: 1 }];
        }
        if (route === '/preferences') { uploaded.push((data as { key: string }).key); return { revision: 2 }; }
        if (route === '/conversations') return { id: ROOM };
        if (method === 'PATCH') { uploaded.push('home'); return {}; }
        throw new Error(`unexpected ${method} ${route}`);
      } });
      t.state.update('bot_mia', 'actor-1', entry => { entry.prefsSeeded = true; });
      expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: true });
      expect(uploaded).toEqual(['companion.profile.v1', key, 'home']);
    });

    it('stays put when a turn starts during the last check', async () => {
      const { rows, rowsAfter, latestRows } = conversation();
      let active = false;
      const t = setup({ home: 'desk', devices: [device('laptop')], turnActive: () => active, latestRows,
        rowsAfter: async (...args: Parameters<typeof rowsAfter>) => {
          const clear = tryBeginSessionWrite('session-1', 'clear');
          if (!clear) active = true;
          clear?.();
          return rowsAfter(...args);
        } });
      expect(rows).toHaveLength(2);
      expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: false, code: 'BUSY' });
      expect(active).toBe(true);
      expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
      expect(t.state.isDemoted('bot_mia')).toBe(false);
    });

    it('stays put as busy after a few uploads when new turns keep arriving, never holding the clear lock meanwhile', async () => {
      const { rows, ...reads } = conversation();
      let published = 0;
      const t = setup({ home: 'desk', devices: [device('laptop')], turnActive: () => false, ...reads,
        syncProfile: async () => {
          const clear = tryBeginSessionWrite('session-1', 'clear');
          expect(clear).toBeTypeOf('function');
          clear?.();
          rows.push(...turn(++published));
        } });
      expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: false, code: 'BUSY' });
      expect(published).toBe(3);
      expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
      expect(t.state.isDemoted('bot_mia')).toBe(false);
      const clear = tryBeginSessionWrite('session-1', 'clear');
      expect(clear).toBeTypeOf('function');
      clear?.();
      await t.runtime.syncNow();
      expect(imported(t.calls)).toEqual([0, 1, 2, 3].flatMap(n => [`ask-${n}`, `reply-${n}`]));
    });
  });

  it('does not move the home while a turn is still running, checked before and after the flush', async () => {
    const busy = setup({ home: 'desk', devices: [device('laptop')], turnActive: () => true });
    expect(await busy.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: false, code: 'BUSY' });
    expect(busy.calls.some(call => call.method === 'PATCH')).toBe(false);
    busy.runtime.dispose();

    let checks = 0;
    const late = setup({ home: 'desk', devices: [device('laptop')], turnActive: () => ++checks > 1 });
    expect(await late.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: false, code: 'BUSY' });
    expect(late.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(late.state.isDemoted('bot_mia')).toBe(false);
  });

  it('does not move the home when a value is too large to upload', async () => {
    const t = setup({ home: 'desk', devices: [device('laptop')],
      homeLink: { version: async () => COMPANION_CLOUD_VERSION, targets: async () => [], handOver: async () => ({ ok: true }) }, values: [
      { key: 'companion.profile.v1', value: { name: 'Mia' } },
      { key: 'companion.skill.v1:huge', value: { slug: 'huge', content: 'x'.repeat(70 * 1024) } }] });
    expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: false, code: 'FAILED' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(t.state.isDemoted('bot_mia')).toBe(false);
  });

  it('rejects an incompatible skill locally before syncing the conversation or profile', async () => {
    const t = setup({ home: 'desk', devices: [device('laptop')],
      homeLink: { version: async () => 4, targets: async () => [], handOver: async () => ({ ok: true }) },
      values: [{ key: 'companion.skill.v1:large', value: { content: 'x'.repeat(71_560) } }],
      syncProfile: async () => { throw new Error('OFFLINE'); } });
    expect(await t.runtime.switchHome('bot_mia', 'laptop')).toEqual({
      ok: false, code: 'SKILL_TARGET_OUTDATED', oversizedSkill: { slug: 'large', bodyBytes: 71_560 },
    });
    expect(t.calls).toHaveLength(0);
    expect(t.state.isDemoted('bot_mia')).toBe(false);
  });

  it.each(['background', 'handover', 'revision-change', 'different-source', 'readback-mismatch', 'already-uploaded', 'remote-only'] as const)('settles a retired review through %s', async mode => {
    const config = botProjectMemoryReview({ botId: 'bot_mia', displayName: 'Mia', title: '{{name}} · Review memory',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    const key = `companion.automation.v1:${config.id}`;
    const source = { config, paused: false, originDeviceId: 'old' };
    const replacement = { config: { ...config, prompt: 'Review release notes' }, paused: true, originDeviceId: 'desk' };
    let local: 'absent' | 'default' | 'edited' = 'absent';
    let server = source;
    let revision = 2;
    let editedReads = 0;
    let race = true;
    const other = { ...replacement, config: { ...replacement.config, prompt: 'Later edit on the other device' } };
    const t = setup({ home: 'desk', devices: [device('laptop')],
      homeLink: { version: async () => COMPANION_CLOUD_VERSION, targets: async () => [], handOver: async () => ({ ok: true }) },
      readValues: async () => [{ key: 'companion.profile.v1', value: MIA }, ...(local === 'absent' ? [] : [{
        key, value: local === 'edited' ? replacement : { ...source, paused: true }, customReview: local === 'edited',
      }])],
      handler: (route, method, data) => {
        if (route === '/preferences' && method === 'GET') {
          if (local === 'edited' && race && mode === 'revision-change' && ++editedReads === 2) revision++;
          return [{ key: 'companion.profile.v1', value: MIA, revision: 1 }, { key, value: server, revision }];
        }
        if (route === '/preferences') {
          const body = data as { key: string; value: typeof source; expectedRevision: number };
          expect(body.key).toBe(key);
          expect(body.expectedRevision).toBe(revision);
          server = mode === 'readback-mismatch' && race ? other : body.value;
          return { revision: ++revision };
        }
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      } });
    const actor = { ...t.actors[0]!, avatar: null };
    const reason = mode === 'background' ? 'configuration' : 'retired-review';
    await materializeCompanion({ api: fakeApi((route) => route === '/preferences' ? [
      { key: 'companion.profile.v1', value: MIA, revision: 1 }, { key, value: source, revision },
    ] : []).api, state: t.state, actor, roomId: async () => ROOM,
      host: { ...t.local.host, applyAutomations: async () => new Map([[config.id, reason]]) } });
    expect(t.state.bot('bot_mia')?.restoreBlockedKeys).toContain(key);
    t.state.update('bot_mia', actor.id, entry => {
      entry.prefs[key] = { revision: 1, local: true, hash: valueHash(replacement) };
    });
    await t.runtime.syncNow();
    local = 'default';
    await t.runtime.syncNow();
    expect(revision).toBe(2);
    if (mode === 'remote-only') {
      expect(await t.runtime.switchHome('bot_mia', 'laptop')).toEqual({ ok: true });
      expect(server).toEqual(source);
      return;
    }
    local = 'edited';
    if (mode === 'different-source') server = other;
    if (mode === 'already-uploaded') server = replacement;
    if (mode === 'background') await t.runtime.syncNow();
    else {
      if (mode === 'revision-change' || mode === 'different-source' || mode === 'readback-mismatch') {
        expect(await t.runtime.switchHome('bot_mia', 'laptop')).toEqual({ ok: false, code: 'FAILED' });
        expect(t.actors[0]!.homeDeviceId).toBe('desk');
        expect(t.state.isDemoted('bot_mia')).toBe(false);
        expect(t.state.bot('bot_mia')?.restoreBlockedKeys).toContain(key);
        expect(server).toEqual(mode === 'revision-change' ? source : other);
        race = false;
        server = source;
        revision++;
      }
      expect(await t.runtime.switchHome('bot_mia', 'laptop')).toEqual({ ok: true });
    }
    expect(server).toEqual(replacement);
    if (mode === 'already-uploaded') expect(revision).toBe(2);
    expect(t.state.bot('bot_mia')?.restoreBlockedKeys ?? []).not.toContain(key);
  });

  it.each(['filesystem error', 'wrapped validation error'] as const)('retries an unchanged memory whose filename resembles an oversize error (%s)', async errorShape => {
    vi.useFakeTimers();
    try {
      const filename = 'reference_notes-shard-too-large.md';
      const key = `companion.memory.v1:${filename}`;
      const t = setup({
        home: 'desk',
        handler: (route, method) => {
          if (route === '/preferences' && method === 'GET') return [
            { key: 'companion.profile.v1', value: MIA, revision: 1 },
            { key, value: { filename, content: 'short note' }, revision: 2 },
          ];
          if (route.startsWith('/preferences?key=') && method === 'GET') {
            return [{ key, value: { filename, content: 'short note' }, revision: 2 }];
          }
          if (route === '/conversations') return { id: ROOM };
          if (route.includes('/messages?')) return [];
          return {};
        },
      });
      const message = `EBUSY: resource busy, open '${filename}'`;
      const error = errorShape === 'filesystem error'
        ? Object.assign(new Error(message), { code: 'EBUSY' })
        : createIpcError('INVALID_PARAMS', message);
      vi.mocked(t.local.host.restoreMemory)
        .mockImplementationOnce(async () => { throw error; })
        .mockImplementation(async (_bot, file, raw) => { t.local.memories.set(file, raw); });

      await t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.state.isDemoted('bot_mia')).toBe(true);
      expect(t.log.warn).toHaveBeenCalledWith('Companion take-over will retry', {
        actorId: 'actor-1', code: 'RESTORE_INCOMPLETE',
      });

      await vi.advanceTimersByTimeAsync(65_000);
      await t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.local.host.restoreMemory).toHaveBeenCalledTimes(2);
      expect(t.local.memories.get(filename)).toBe('short note');
      expect(t.state.isDemoted('bot_mia')).toBe(false);
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  it('blocks repeated oversized memory downloads and prompts for a model after the memory changes', async () => {
    vi.useFakeTimers();
    try {
      const key = 'companion.memory.v1:project_huge.md';
      let memRevision = 17;
      let memContent = 'x'.repeat(9032);
      let storeBlobDownloads = 0;
      const storeTransfer = {
        putBlob: vi.fn(async () => {}),
        getBlob: vi.fn(async () => {
          storeBlobDownloads += 1;
          return Buffer.from(JSON.stringify({ companionStore: 1, prefRevision: 0, value: { filename: 'project_huge.md', content: memContent } }));
        }),
      };
      const t = setup({
        home: 'desk',
        store: { enabled: () => true, transfer: storeTransfer },
        handler: (route, method) => {
          if (route === '/preferences' && method === 'GET') {
            return [{ key: 'companion.profile.v1', value: MIA, revision: 1 }];
          }
          if (route.startsWith('/preferences?key=') && method === 'GET') {
            return [];
          }
          if (route.startsWith('/companion-store/changes?') && method === 'GET') {
            return {
              entries: [{
                key, revision: memRevision, cursor: String(memRevision), hash: 'h', size: 100, deleted: false, blob: true,
              }],
              cursor: String(memRevision),
              hasMore: false,
            };
          }
          if (route.startsWith('/companion-store/blob?key=') && method === 'GET') {
            const bytes = Buffer.from(JSON.stringify({ companionStore: 1, prefRevision: 0, value: { filename: 'project_huge.md', content: memContent } }));
            return { url: 'https://blob.invalid/huge', size: bytes.length, hash: createHash('sha256').update(bytes).digest('hex') };
          }
          if (route === '/conversations') return { id: ROOM };
          if (route.includes('/messages?')) return [];
          return {};
        },
      });
      vi.mocked(t.local.host.restoreMemory).mockImplementation(async (_bot, filename, raw) => {
        if (filename === 'project_huge.md' && raw.length > 8192) {
          throw createIpcError('INVALID_PARAMS', `memory:shard-too-large body ${raw.length} bytes > 硬上限 8192`);
        }
        t.local.memories.set(filename, raw);
      });

      await t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.state.isDemoted('bot_mia')).toBe(true);
      expect(t.state.bot('bot_mia')?.restoreBlockedKeys).toContain(key);
      expect(storeBlobDownloads).toBe(1);
      expect(t.local.host.restoreMemory).toHaveBeenCalledTimes(1);
      expect(t.log.warn.mock.calls.filter(([msg]) => msg === 'Companion take-over blocked by oversized memory until cloud content changes')).toHaveLength(1);
      expect(t.log.warn.mock.calls.filter(([msg]) => msg === 'Companion take-over will retry')).toHaveLength(0);

      for (let i = 0; i < 3; i += 1) {
        await vi.advanceTimersByTimeAsync(65_000);
        await t.runtime.reconcile([]);
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(storeBlobDownloads).toBe(1);
      expect(t.local.host.restoreMemory).toHaveBeenCalledTimes(1);
      expect(t.log.warn.mock.calls.filter(([msg]) => msg === 'Companion take-over will retry')).toHaveLength(0);

      memRevision = 18;
      memContent = 'short note';
      vi.mocked(t.local.host.ensureCanonicalSession).mockRejectedValueOnce(Object.assign(
        new SessionModelUnavailableError('???????????'),
        { code: 'PROVIDER_ROUTE_UNAVAILABLE' },
      ));
      await vi.advanceTimersByTimeAsync(65_000);
      await t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(storeBlobDownloads).toBe(2);
      expect(t.state.isDemoted('bot_mia')).toBe(true);
      expect(t.runtime.needsModelSetup('bot_mia')).toBe(true);
      expect(t.log.warn).toHaveBeenCalledWith('Companion take-over waiting for a local model', {
        actorId: 'actor-1', code: 'PROVIDER_ROUTE_UNAVAILABLE',
      });

      await vi.advanceTimersByTimeAsync(65_000);
      await t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.state.isDemoted('bot_mia')).toBe(false);
      expect(t.runtime.needsModelSetup('bot_mia')).toBe(false);
      expect(t.local.memories.get('project_huge.md')).toBe('short note');
      expect(t.state.bot('bot_mia')?.restoreBlockedKeys ?? []).not.toContain(key);
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  it('resumes automatically when cloud oversized memory is fixed mid-materialize without stalling on live re-read', async () => {
    vi.useFakeTimers();
    try {
      const key = 'companion.memory.v1:project_huge.md';
      let memRevision = 17;
      let memContent = 'x'.repeat(9032);
      let changesCalls = 0;
      const storeTransfer = {
        putBlob: vi.fn(async () => {}),
        getBlob: vi.fn(async () => Buffer.from(JSON.stringify({
          companionStore: 1, prefRevision: 0, value: { filename: 'project_huge.md', content: memContent },
        }))),
      };
      const t = setup({
        home: 'desk',
        store: { enabled: () => true, transfer: storeTransfer },
        handler: (route, method) => {
          if (route === '/preferences' && method === 'GET') {
            return [{ key: 'companion.profile.v1', value: MIA, revision: 1 }];
          }
          if (route.startsWith('/preferences?key=') && method === 'GET') return [];
          if (route.startsWith('/companion-store/changes?') && method === 'GET') {
            changesCalls += 1;
            return {
              entries: [{
                key, revision: memRevision, cursor: String(memRevision), hash: 'h', size: 100, deleted: false, blob: true,
              }],
              cursor: String(memRevision),
              hasMore: false,
            };
          }
          if (route.startsWith('/companion-store/blob?key=') && method === 'GET') {
            const bytes = Buffer.from(JSON.stringify({
              companionStore: 1, prefRevision: 0, value: { filename: 'project_huge.md', content: memContent },
            }));
            return { url: 'https://blob.invalid/huge', size: bytes.length, hash: createHash('sha256').update(bytes).digest('hex') };
          }
          if (route === '/conversations') return { id: ROOM };
          if (route.includes('/messages?')) return [];
          return {};
        },
      });
      vi.mocked(t.local.host.restoreMemory).mockImplementation(async (_bot, filename, raw) => {
        if (filename === 'project_huge.md' && raw.length > 8192) {
          memRevision = 18;
          memContent = 'trimmed note';
          throw createIpcError('INVALID_PARAMS', `memory:shard-too-large body ${raw.length} bytes > 硬上限 8192`);
        }
        t.local.memories.set(filename, raw);
      });

      await t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.state.isDemoted('bot_mia')).toBe(true);
      expect(changesCalls).toBe(1);

      await vi.advanceTimersByTimeAsync(65_000);
      await t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.state.isDemoted('bot_mia')).toBe(false);
      expect(t.local.memories.get('project_huge.md')).toBe('trimmed note');
      expect(t.state.bot('bot_mia')?.restoreBlockedKeys ?? []).not.toContain(key);
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  const largeFrontmatter = `---\r\nname: large\r\ndescription: ${'x'.repeat(71_560)}\r\n---\r\n\r\nsmall\r\n`;

  it.each([
    { peer: 'current', version: COMPANION_CLOUD_VERSION, storeEnabled: true },
    { peer: 'old without store reader', version: 2, storeEnabled: true, failure: 'SKILL_TARGET_OUTDATED' },
    { peer: 'old with store reader', version: 4, storeEnabled: true, failure: 'SKILL_TARGET_OUTDATED' },
    { peer: 'current without server store', version: COMPANION_CLOUD_VERSION, storeEnabled: false, failure: 'FAILED' },
    { peer: 'old at body limit', version: 4, storeEnabled: true, content: 'x'.repeat(65_536) },
    { peer: 'old with large frontmatter', version: 4, storeEnabled: true, content: largeFrontmatter },
    { peer: 'old without store reader and with large frontmatter', version: 2, storeEnabled: true, content: largeFrontmatter, failure: 'FAILED' },
    { peer: 'old with multibyte body', version: 4, storeEnabled: true, content: `---\nname: large\n---\n${'界'.repeat(21_846)}\n`, failure: 'SKILL_TARGET_OUTDATED', bodyBytes: 65_538 },
    { peer: 'old after background upload', version: 4, storeEnabled: true, preflush: true, failure: 'SKILL_TARGET_OUTDATED' },
    { peer: 'old with edit during flush', version: 4, storeEnabled: true, editDuringFlush: true, failure: 'SKILL_TARGET_OUTDATED' },
  ])('hands large content only to a capable peer ($peer)', async ({ version, storeEnabled, failure, content, preflush, editDuringFlush, bodyBytes = 71_560 }) => {
    const key = 'companion.skill.v1:large';
    const value = { slug: 'large', content: content ?? 'x'.repeat(71_560) };
    const succeeds = !failure;
    let reads = 0;
    let stored: unknown;
    const t = setup({ home: 'desk', devices: [device('laptop')],
      readValues: async () => [{ key: 'companion.profile.v1', value: MIA },
        { key, value: editDuringFlush && ++reads === 1 ? { ...value, content: 'small' } : value }],
      store: { enabled: () => storeEnabled },
      homeLink: { version: async () => version, targets: async () => [], handOver: async () => ({ ok: true }) },
      handler: (route, method, data) => {
        if (route === '/preferences') return method === 'GET' ? [{ key: 'companion.profile.v1', value: MIA, revision: 1 }] : { revision: 1 };
        if (route.startsWith('/companion-store/changes')) return { entries: [], cursor: '0', hasMore: false };
        if (route === '/companion-store/entry' && method === 'POST') {
          stored = (data as { value: unknown }).value;
          return { revision: 1 };
        }
        if (route.startsWith('/companion-store/entry?')) return { key, revision: 1, deleted: false, value: stored };
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        if (route.endsWith('/import') || method === 'PATCH') return {};
        throw new Error(`unexpected ${method} ${route}`);
      } });
    if (preflush) {
      await t.runtime.syncNow();
      expect(stored).toEqual({ companionStore: 1, prefRevision: 0, value });
    }
    const result = await t.runtime.switchHome('bot_mia', 'laptop');
    if (failure === 'SKILL_TARGET_OUTDATED') {
      expect(result).toEqual({ ok: false, code: failure, oversizedSkill: { slug: 'large', bodyBytes } });
    } else {
      expect(result).toEqual(succeeds ? { ok: true } : { ok: false, code: failure });
    }
    expect(t.actors[0]!.homeDeviceId).toBe(succeeds ? 'laptop' : 'desk');
    expect(t.state.isDemoted('bot_mia')).toBe(succeeds);
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(succeeds);
    if (succeeds) {
      expect(stored).toEqual({ companionStore: 1, prefRevision: 0, value });
      const uploaded = t.calls.findIndex(call => call.route === '/companion-store/entry' && call.method === 'POST');
      expect(uploaded).toBeLessThan(t.calls.findIndex(call => call.method === 'PATCH'));
    } else if (!preflush) expect(stored).toBeUndefined();
  });

  it('hands a V2 teammate to a computer that runs an older Cindy, listed as outdated', async () => {
    const homeLink = { version: vi.fn(async (deviceId: string) => (deviceId === 'laptop' ? 3 : COMPANION_CLOUD_VERSION)),
      targets: vi.fn(async () => []), handOver: vi.fn(async () => ({ ok: true as const })) };
    const t = setup({ home: 'desk', devices: [device('laptop'), device('tablet')], homeLink });
    expect(await t.runtime.transferTargets()).toEqual([
      { deviceId: 'laptop', name: 'laptop', online: true, outdated: true },
      { deviceId: 'tablet', name: 'tablet', online: true },
    ]);
    expect(await t.runtime.switchHome('bot_mia', 'laptop')).toEqual({ ok: true });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(true);
    expect(t.state.isDemoted('bot_mia')).toBe(true);
    const remote = setup({ home: 'laptop', devices: [device('laptop')], homeLink: { ...homeLink, version: vi.fn(async () => COMPANION_CLOUD_VERSION),
      targets: vi.fn(async () => [{ deviceId: 'tablet', name: 'Tablet', online: true, outdated: true }]) } });
    expect(await remote.runtime.switchHome('bot_mia', 'tablet')).toEqual({ ok: true });
    expect(homeLink.handOver).toHaveBeenCalledOnce();
  });

  it('only transfers from the home computer', async () => {
    const t = setup({ home: 'laptop', devices: [device('tablet')] });
    expect(await t.runtime.transfer('bot_mia', 'tablet')).toMatchObject({ ok: false, code: 'FAILED', homeDeviceId: 'laptop' });
  });
});

describe('moving a companion that is still working', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('waits for the turn to finish when asked, then moves it', async () => {
    vi.useFakeTimers();
    let busy = true;
    const t = setup({ home: 'desk', devices: [device('laptop')], turnActive: () => busy });
    const moved = t.runtime.transfer('bot_mia', 'laptop', { whenBusy: 'wait' });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    busy = false;
    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();
    expect(await moved).toEqual({ ok: true });
    expect(t.actors[0]!.homeDeviceId).toBe('laptop');
  });

  it('gives up as busy when the turn does not finish in time', async () => {
    vi.useFakeTimers();
    const t = setup({ home: 'desk', devices: [device('laptop')], turnActive: () => true });
    const moved = t.runtime.transfer('bot_mia', 'laptop', { whenBusy: 'wait' });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await moved).toEqual({ ok: false, code: 'BUSY' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  it('stops the turn first when asked', async () => {
    vi.useFakeTimers();
    let busy = true;
    const stopBotTurns = vi.fn(async () => { busy = false; });
    const t = setup({ home: 'desk', devices: [device('laptop')], turnActive: () => busy, stopBotTurns });
    const moved = t.runtime.transfer('bot_mia', 'laptop', { whenBusy: 'stop' });
    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();
    expect(await moved).toEqual({ ok: true });
    expect(stopBotTurns).toHaveBeenCalledWith('bot_mia');
  });

  it('still refuses by default', async () => {
    const t = setup({ home: 'desk', devices: [device('laptop')], turnActive: () => true });
    expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: false, code: 'BUSY' });
  });

  it('passes the choice to the home when asked from another computer', async () => {
    const handOver = vi.fn(async () => ({ ok: true as const }));
    const t = setup({ home: 'laptop', devices: [device('laptop')], homeLink: {
      version: async () => 2, targets: async () => [{ deviceId: 'tablet', name: 'Tablet', online: true }], handOver } });
    expect(await t.runtime.switchHome('bot_mia', 'tablet', { whenBusy: 'stop' })).toEqual({ ok: true });
    expect(handOver).toHaveBeenCalledWith('laptop', 'bot_mia', 'tablet', { whenBusy: 'stop' });
  });
});

describe('switch home from any computer', () => {
  const link = (version: number, targets = [{ deviceId: 'desk', name: '', online: true }, { deviceId: 'tablet', name: 'Tablet', online: true }]) => ({
    version: vi.fn(async () => version),
    targets: vi.fn(async () => targets),
    handOver: vi.fn(async (): Promise<CompanionCloudActionResult> => ({ ok: true })),
  });

  it('says why this computer is not offered when it has not allowed same-account control', async () => {
    const t = setup({ home: 'laptop', devices: [device('laptop'), device('desk', { isSelf: true, name: 'Desk', remoteControlEnabled: false })], homeLink: link(2, [{ deviceId: 'tablet', name: 'Tablet', online: true }]) });
    expect(await t.runtime.homeChoices('bot_mia')).toMatchObject({ mode: 'remote', thisComputer: 'REMOTE_CONTROL_OFF',
      targets: [{ deviceId: 'tablet', name: 'Tablet', online: true, isSelf: false }] });
  });

  it('only advertises the notice to cloud receivers that can run this buddy’s project plans', async () => {
    const cloud = 'cloud-device-000000000000000000000002';
    const olderCloud = 'cloud-device-000000000000000000000003';
    const t = setup({ home: 'desk', devices: [device(cloud), device(olderCloud), device('laptop')],
      homeLink: { ...link(4), version: async id => id === olderCloud ? 3 : 4 } });
    const hasProjectAutomations = vi.fn(async () => true);
    t.host.hasProjectAutomations = hasProjectAutomations;
    expect(await t.runtime.homeChoices('bot_mia')).toMatchObject({ targets: [
      { deviceId: cloud, projectAutomationNotice: true },
      { deviceId: olderCloud, outdated: true },
      { deviceId: 'laptop' },
    ] });
    expect(hasProjectAutomations).toHaveBeenCalledWith('bot_mia');
    expect(hasProjectAutomations).toHaveBeenCalledOnce();
    hasProjectAutomations.mockResolvedValue(false);
    expect((await t.runtime.homeChoices('bot_mia')).targets.every(target => !target.projectAutomationNotice)).toBe(true);
    expect((await t.runtime.transferTargets('another-bot')).every(target => !target.projectAutomationNotice)).toBe(true);
    expect(hasProjectAutomations).toHaveBeenCalledTimes(2);
  });

  it('hands over from here when this computer is the home', async () => {
    const t = setup({ home: 'desk', devices: [device('laptop')] });
    expect(await t.runtime.homeChoices('bot_mia')).toEqual({ homeDeviceId: 'desk', homeName: '', mode: 'local', targets: [{ deviceId: 'laptop', name: 'laptop', online: true }] });
    expect(await t.runtime.switchHome('bot_mia', 'laptop')).toEqual({ ok: true });
    expect(t.state.isDemoted('bot_mia')).toBe(true);
  });

  it('reports an unready home to the requesting computer without moving the buddy', async () => {
    const home = setup({ home: 'desk', devices: [device('laptop')] });
    try {
      home.state.update('bot_mia', 'actor-1', entry => { entry.demoted = true; });
      const caller = setup({ selfDeviceId: 'laptop', home: 'desk', devices: [device('desk')], homeLink: {
        version: async () => 2, targets: () => home.runtime.transferTargets(),
        handOver: async (_deviceId, botId, target) => {
          const parsed = parseCompanionCloudRemoteActionResult(await home.runtime.transfer(botId, target));
          if (parsed.ok || parsed.code !== 'FAILED') throw new Error('Expected the home to decline the hand-over');
          return { ...parsed, code: 'FAILED' };
        },
      } });
      expect(await caller.runtime.homeChoices('bot_mia')).toMatchObject({ mode: 'remote', homeDeviceId: 'desk' });
      expect(await caller.runtime.switchHome('bot_mia', 'laptop')).toEqual({
        ok: false, code: 'FAILED', handOverFailure: 'HOME_NOT_READY',
      });
      expect([...home.calls, ...caller.calls].filter(call => call.method !== 'GET')).toEqual([]);
      expect(home.state.isDemoted('bot_mia')).toBe(true);
      expect(home.actors[0]!.homeDeviceId).toBe('desk');
    } finally { home.runtime.dispose(); }
  });

  it('asks the online home to hand the companion over, and re-reads homes when it moved here', async () => {
    const homeLink = link(2);
    const t = setup({ home: 'laptop', devices: [device('laptop'), device('desk', { isSelf: true, name: 'Desk' })], homeLink });
    expect(await t.runtime.homeChoices('bot_mia')).toEqual({ homeDeviceId: 'laptop', homeName: 'laptop', mode: 'remote', targets: [
      { deviceId: 'desk', name: 'Desk', online: true, isSelf: true },
      { deviceId: 'tablet', name: 'Tablet', online: true, isSelf: false },
    ] });
    expect(await t.runtime.switchHome('bot_mia', 'desk')).toEqual({ ok: true });
    expect(homeLink.handOver).toHaveBeenCalledWith('laptop', 'bot_mia', 'desk', undefined);
    expect(t.refresh).toHaveBeenCalled();
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  it.each(['BUSY', 'TARGET_OUTDATED', 'SKILL_TARGET_OUTDATED'] as const)('passes the home\'s refusal through unchanged (%s)', async code => {
    const homeLink = link(2);
    homeLink.handOver.mockResolvedValue({ ok: false, code });
    const t = setup({ home: 'laptop', devices: [device('laptop')], homeLink });
    expect(await t.runtime.switchHome('bot_mia', 'tablet')).toEqual({ ok: false, code });
  });

  it('refuses a computer the home did not offer', async () => {
    const homeLink = link(2);
    const t = setup({ home: 'laptop', devices: [device('laptop')], homeLink });
    expect(await t.runtime.switchHome('bot_mia', 'phone')).toEqual({ ok: false, code: 'TARGET_UNAVAILABLE' });
    expect(homeLink.handOver).not.toHaveBeenCalled();
  });

  it('only offers this computer when the home cannot be reached, and takes it over', async () => {
    const homeLink = link(0);
    const t = setup({ home: 'laptop', devices: [device('laptop'), device('desk', { isSelf: true, name: 'Desk' })], homeLink });
    expect(await t.runtime.homeChoices('bot_mia')).toEqual({ homeDeviceId: 'laptop', homeName: 'laptop', mode: 'takeOver',
      targets: [{ deviceId: 'desk', name: 'Desk', online: true, isSelf: true }] });
    const offline = setup({ home: 'laptop', devices: [device('laptop', { online: false })], homeLink });
    expect((await offline.runtime.homeChoices('bot_mia')).mode).toBe('takeOver');
    expect(await offline.runtime.switchHome('bot_mia', 'desk')).toEqual({ ok: true });
    expect(offline.calls.find(call => call.method === 'PATCH')).toMatchObject({ data: { homeDeviceId: 'desk', expectedHomeDeviceId: 'laptop' } });
    expect(homeLink.handOver).not.toHaveBeenCalled();
  });

  it('does not offer a move when the home runs an older Cindy', async () => {
    const homeLink = link(1);
    const t = setup({ home: 'laptop', devices: [device('laptop')], homeLink });
    expect(await t.runtime.homeChoices('bot_mia')).toEqual({ homeDeviceId: 'laptop', homeName: 'laptop', mode: 'unavailable', reason: 'HOME_OUTDATED', targets: [] });
    expect(await t.runtime.switchHome('bot_mia', 'desk')).toEqual({ ok: false, code: 'HOME_OUTDATED' });
    expect(homeLink.targets).not.toHaveBeenCalled();
  });

  it('re-reads homes when the hand-over answer is lost', async () => {
    const homeLink = link(2);
    homeLink.handOver.mockRejectedValue(new Error('[INVOKE_TIMEOUT] no answer'));
    const t = setup({ home: 'laptop', devices: [device('laptop')], homeLink });
    expect((await t.runtime.switchHome('bot_mia', 'tablet')).ok).toBe(false);
    expect(t.refresh).toHaveBeenCalled();
  });
});

describe('transcript', () => {
  it('maps authors to roles and pages oldest-first', async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({ id: `m${i}`, seq: String(200 - i), authorId: i % 2 ? 'actor-1' : 'human',
      createdAt: new Date(1_700_000_000_000 - i * 1000).toISOString(), content: [{ type: 'text', text: `t${i}` }] }));
    page[1] = { ...page[1]!, content: [{ type: 'media', caption: 'a.png' } as never] };
    const { api } = fakeApi(() => page);
    const result = await readTranscriptPage(api, ROOM, 'actor-1');
    expect(result.nextBefore).toBe('101');
    expect(result.messages.at(-1)).toMatchObject({ id: 'm0', seq: '200', role: 'user', text: 't0' });
    expect(result.messages.at(-2)).toMatchObject({ id: 'm1', role: 'assistant', text: '[附件: a.png]' });
  });
});

describe('retire', () => {
  it('retires an already-hidden deleted copy, retries failed persistence, and keeps live remote copies', async () => {
    const local = { id: 'bot_mia', status: 'active' };
    let fail = true;
    const t = setup({ home: 'laptop', retireLocalCopy: async (_botId, current) => {
      expect(current()).toBe(true);
      if (fail) throw new Error('WRITE_FAILED');
      local.status = 'archived';
    } });
    t.state.update('bot_mia', 'actor-1', entry => { entry.demoted = true; });
    await t.runtime.reconcile([local]);
    expect(local.status).toBe('active');
    t.actors[0]!.disabled = true;
    await t.runtime.reconcile([local]);
    expect(local.status).toBe('active');
    await t.runtime.reconcile([local]);
    expect(t.log.warn.mock.calls.filter(([message]) => message === 'Retired companion copy will retry')).toHaveLength(1);
    fail = false;
    await t.runtime.reconcile([local]);
    expect(local.status).toBe('archived');
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    expect(t.local.host.createProfile).not.toHaveBeenCalled();
  });


  it('persists retirement without an actor registry and completes it after restart', async () => {
    const t = setup({ home: 'desk' });
    t.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    t.actors.length = 0;
    await t.runtime.retire('bot_mia');
    const savedState = t.files.get('state.json');
    expect(JSON.parse(savedState!).bots.bot_mia.retirePending).toBe(true);
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    t.runtime.dispose();

    const restarted = setup({ home: 'desk', savedState });
    restarted.runtime.reconcile([]);
    await vi.waitFor(() => expect(restarted.actors[0]!.disabled).toBe(true));
    expect(restarted.state.bot('bot_mia')?.retirePending).toBeUndefined();
    expect(restarted.local.host.createProfile).not.toHaveBeenCalled();
  });

  it.each(['laptop', 'replacement', 'disabled'])('does not apply a deferred deletion to %s', async target => {
    const t = setup({ home: 'desk' });
    t.state.update('bot_mia', 'actor-1', entry => { entry.retirePending = true; });
    if (target === 'laptop') t.actors[0]!.homeDeviceId = 'laptop';
    else if (target === 'replacement') t.actors[0]!.id = 'actor-replacement';
    else t.actors[0]!.disabled = true;
    t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await Promise.resolve();
    expect(t.calls.some(call => call.method === 'PATCH' && (call.data as { disabled?: boolean }).disabled)).toBe(false);
    expect(t.actors[0]!.disabled === true).toBe(target === 'disabled');
    expect(t.state.bot('bot_mia')?.retirePending).toBeUndefined();
  });

  it('does not queue an unknown or demoted companion when the registry is unavailable', async () => {
    const t = setup({ home: 'desk' });
    t.state.update('bot_mia', 'actor-1', entry => { entry.demoted = true; });
    t.actors.length = 0;
    await t.runtime.retire('bot_mia');
    await t.runtime.retire('unknown');
    expect(t.state.bot('bot_mia')?.retirePending).toBeUndefined();
    expect(t.state.bot('unknown')).toBeNull();
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  it('disables the cloud companion when it is deleted on its main computer', async () => {
    const t = setup({ home: 'desk' });
    await t.runtime.retire('bot_mia');
    expect(t.calls.filter(call => call.method !== 'GET')).toEqual([
      expect.objectContaining({ route: '/preferences', method: 'POST', actorId: undefined,
        data: { operationId: 'companion.deleted.v2:actor-1', key: 'companion.deleted.v2:actor-1', expectedRevision: 0, value: { actorId: 'actor-1', disposition: 'purge' } } }),
      expect.objectContaining({ route: '/actors/actor-1', method: 'PATCH',
        data: { disabled: true, homeDeviceId: null, expectedHomeDeviceId: 'desk' } }),
    ]);
    expect(t.actors[0]!.disabled).toBe(true);
    expect(t.actors[0]!.homeDeviceId).toBeNull();
    t.runtime.reconcile([]);
    await Promise.resolve();
    expect(t.local.host.createProfile).not.toHaveBeenCalled();
  });

  it('does not retire the companion when another computer took it over in the meantime', async () => {
    const t = setup({ home: 'desk', handler: (_route, method) => {
      if (method === 'PATCH') throw rejection(409, 'HOME_DEVICE_CONFLICT', { homeDeviceId: 'laptop' });
      return [];
    } });
    await t.runtime.retire('bot_mia');
    expect(t.actors[0]!.disabled).toBeFalsy();
    expect(t.actors[0]!.homeDeviceId).toBe('laptop');
    expect(t.state.bot('bot_mia')?.retirePending).toBeUndefined();
    expect(t.refresh).toHaveBeenCalled();
  });

  it('hides a copy here once the companion was deleted on its main computer', () => {
    const t = setup({ home: 'laptop' });
    t.actors[0]!.disabled = true;
    t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    expect(t.local.host.createProfile).not.toHaveBeenCalled();
  });

  it.each([
    ['a demoted local copy', 'desk', true],
    ['a copy whose home is elsewhere', 'laptop', false],
  ])('leaves the cloud companion alone when deleting %s', async (_name, home, demoted) => {
    const t = setup({ home });
    if (demoted) t.state.update('bot_mia', 'actor-1', entry => { entry.demoted = true; });
    await t.runtime.retire('bot_mia');
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  it('conditionally retires an unassigned cloud actor and aborts if another computer claims it first', async () => {
    const unassigned = setup({ home: null });
    await unassigned.runtime.retire('bot_mia');
    expect(unassigned.calls.filter(call => call.method === 'PATCH')).toEqual([
      expect.objectContaining({
        route: '/actors/actor-1',
        method: 'PATCH',
        data: { disabled: true, homeDeviceId: null, expectedHomeDeviceId: null },
      }),
    ]);
    expect(unassigned.actors[0]!.disabled).toBe(true);

    const raced = setup({
      home: null,
      handler: (_route, method) => {
        if (method === 'PATCH') throw rejection(409, 'HOME_DEVICE_CONFLICT', { homeDeviceId: 'laptop' });
        return [];
      },
    });
    await raced.runtime.retire('bot_mia');
    expect(raced.actors[0]!.disabled).toBeFalsy();
    expect(raced.actors[0]!.homeDeviceId).toBe('laptop');
    expect(raced.calls.some(call => call.route === '/preferences' && call.method === 'POST')).toBe(false);
    expect(raced.refresh).toHaveBeenCalled();

    const colliding = setup({ home: null });
    colliding.actors.unshift({
      id: 'bot_mia',
      kind: 'bot',
      externalId: 'bot_other',
      name: 'Other',
      homeDeviceId: null,
    });
    await colliding.runtime.retire('bot_mia');
    expect(colliding.calls.filter(call => call.method === 'PATCH')).toEqual([
      expect.objectContaining({
        route: '/actors/actor-1',
        method: 'PATCH',
        data: { disabled: true, homeDeviceId: null, expectedHomeDeviceId: null },
      }),
    ]);
    expect(colliding.actors[0]!.disabled).toBeFalsy();
    expect(colliding.actors[1]!.disabled).toBe(true);

    const replaced = setup({ home: null });
    replaced.actors[0]!.id = 'actor-replacement';
    replaced.state.update('bot_mia', 'actor-1', entry => { entry.roomId = ROOM; });
    await replaced.runtime.retire('bot_mia', { expectedActorId: 'actor-1' });
    expect(replaced.calls.filter(call => call.method === 'PATCH')).toHaveLength(0);
    expect(replaced.actors[0]!.disabled).toBeFalsy();
    expect(replaced.state.bot('bot_mia')?.retirePending).toBeUndefined();
  });

  it('persists and retries unassigned retirement after transient patch failures, including across restart', async () => {
    let failPatch = true;
    const first = setup({
      home: null,
      handler: (_route, method, data) => {
        if (failPatch && method === 'PATCH' && (data as { disabled?: boolean }).disabled) throw rejection(503, 'UNAVAILABLE');
        return {};
      },
    });
    await expect(first.runtime.retire('bot_mia', { keepLocalProject: true })).rejects.toThrow('UNAVAILABLE');
    const savedAfterFailure = first.files.get('state.json');
    expect(JSON.parse(savedAfterFailure!).bots.bot_mia).toMatchObject({
      actorId: 'actor-1',
      retirePending: true,
      retireDisposition: 'keep_project',
      retireUnassigned: true,
    });
    expect(first.calls.some(call => call.route === '/preferences' && call.method === 'POST')).toBe(false);
    first.runtime.dispose();

    failPatch = false;
    const restarted = setup({ home: null, savedState: savedAfterFailure });
    restarted.runtime.reconcile([]);
    await vi.waitFor(() => expect(restarted.actors[0]!.disabled).toBe(true));
    expect(restarted.calls.filter(call => call.method !== 'GET')).toEqual([
      expect.objectContaining({
        route: '/actors/actor-1',
        method: 'PATCH',
        data: { disabled: true, homeDeviceId: null, expectedHomeDeviceId: null },
      }),
      expect.objectContaining({
        route: '/preferences',
        method: 'POST',
        data: {
          operationId: 'companion.deleted.v2:actor-1',
          key: 'companion.deleted.v2:actor-1',
          expectedRevision: 0,
          value: { actorId: 'actor-1', disposition: 'keep_project' },
        },
      }),
    ]);
    expect(restarted.state.bot('bot_mia')?.retirePending).toBeUndefined();
    expect(restarted.state.bot('bot_mia')?.retireDisposition).toBeUndefined();
    expect(restarted.state.bot('bot_mia')?.retireUnassigned).toBeUndefined();

    failPatch = true;
    const second = setup({
      home: null,
      handler: (_route, method, data) => {
        if (failPatch && method === 'PATCH' && (data as { disabled?: boolean }).disabled) throw rejection(503, 'UNAVAILABLE');
        return {};
      },
    });
    await expect(second.runtime.retire('bot_mia')).rejects.toThrow('UNAVAILABLE');
    expect(second.state.bot('bot_mia')).toMatchObject({
      retirePending: true,
      retireDisposition: 'purge',
      retireUnassigned: true,
    });
    failPatch = false;
    second.runtime.reconcile([]);
    await vi.waitFor(() => expect(second.actors[0]!.disabled).toBe(true));
    expect(second.calls.filter(call => call.method === 'PATCH')).toEqual([
      expect.objectContaining({
        route: '/actors/actor-1',
        method: 'PATCH',
        data: { disabled: true, homeDeviceId: null, expectedHomeDeviceId: null },
      }),
      expect.objectContaining({
        route: '/actors/actor-1',
        method: 'PATCH',
        data: { disabled: true, homeDeviceId: null, expectedHomeDeviceId: null },
      }),
    ]);
    expect(second.state.bot('bot_mia')?.retirePending).toBeUndefined();
    expect(second.state.bot('bot_mia')?.retireUnassigned).toBeUndefined();
  });

  it('drops pending unassigned retirement when any device claims the companion before or during retry without writing a marker', async () => {
    let failPatch = true;
    const claimedBeforeRetry = setup({
      home: null,
      handler: (_route, method, data) => {
        if (failPatch && method === 'PATCH' && (data as { disabled?: boolean }).disabled) throw rejection(503, 'UNAVAILABLE');
        return {};
      },
    });
    await expect(claimedBeforeRetry.runtime.retire('bot_mia')).rejects.toThrow('UNAVAILABLE');
    expect(claimedBeforeRetry.state.bot('bot_mia')?.retireUnassigned).toBe(true);
    failPatch = false;
    claimedBeforeRetry.actors[0]!.homeDeviceId = 'laptop';
    claimedBeforeRetry.runtime.reconcile([]);
    expect(claimedBeforeRetry.state.bot('bot_mia')?.retirePending).toBeUndefined();
    expect(claimedBeforeRetry.state.bot('bot_mia')?.retireDisposition).toBeUndefined();
    expect(claimedBeforeRetry.state.bot('bot_mia')?.retireUnassigned).toBeUndefined();
    expect(claimedBeforeRetry.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
    expect(claimedBeforeRetry.calls.some(call => call.route === '/preferences' && call.method === 'POST')).toBe(false);
    expect(claimedBeforeRetry.actors[0]!.disabled).toBeFalsy();

    let patchAttempts = 0;
    const claimedDuringRetry = setup({
      home: null,
      handler: (_route, method, data) => {
        if (method === 'PATCH' && (data as { disabled?: boolean }).disabled) {
          patchAttempts += 1;
          if (patchAttempts === 1) throw rejection(503, 'UNAVAILABLE');
          throw rejection(409, 'HOME_DEVICE_CONFLICT', { homeDeviceId: 'laptop' });
        }
        return {};
      },
    });
    await expect(claimedDuringRetry.runtime.retire('bot_mia')).rejects.toThrow('UNAVAILABLE');
    claimedDuringRetry.runtime.reconcile([]);
    await vi.waitFor(() => expect(claimedDuringRetry.state.bot('bot_mia')?.retirePending).toBeUndefined());
    expect(claimedDuringRetry.state.bot('bot_mia')?.retireUnassigned).toBeUndefined();
    expect(claimedDuringRetry.actors[0]!.homeDeviceId).toBe('laptop');
    expect(claimedDuringRetry.actors[0]!.disabled).toBeFalsy();
    expect(claimedDuringRetry.calls.some(call => call.route === '/preferences' && call.method === 'POST')).toBe(false);
    expect(claimedDuringRetry.refresh).toHaveBeenCalled();
  });

  it('persists and retries the deletion marker across restart when an unassigned disable patch succeeds but marker write fails', async () => {
    let failMarker = true;
    const first = setup({
      home: null,
      handler: (route, method) => {
        if (failMarker && route === '/preferences' && method === 'POST') throw rejection(503, 'UNAVAILABLE');
        return {};
      },
    });
    await expect(first.runtime.retire('bot_mia', { keepLocalProject: true })).rejects.toThrow('UNAVAILABLE');
    expect(first.actors[0]!.disabled).toBe(true);
    const savedState = first.files.get('state.json');
    expect(JSON.parse(savedState!).bots.bot_mia).toMatchObject({
      actorId: 'actor-1',
      retireDisposition: 'keep_project',
      retireMarkerPending: true,
    });
    expect(JSON.parse(savedState!).bots.bot_mia.retirePending).toBeUndefined();
    expect(JSON.parse(savedState!).bots.bot_mia.retireUnassigned).toBeUndefined();
    first.runtime.dispose();

    failMarker = false;
    const restarted = setup({ home: null, savedState });
    restarted.actors[0]!.disabled = true;
    restarted.runtime.reconcile([]);
    await vi.waitFor(() => expect(restarted.state.bot('bot_mia')?.retireMarkerPending).toBeUndefined());
    expect(restarted.calls.filter(call => call.method !== 'GET')).toEqual([
      expect.objectContaining({
        route: '/preferences',
        method: 'POST',
        data: {
          operationId: 'companion.deleted.v2:actor-1',
          key: 'companion.deleted.v2:actor-1',
          expectedRevision: 0,
          value: { actorId: 'actor-1', disposition: 'keep_project' },
        },
      }),
    ]);
    expect(restarted.state.bot('bot_mia')?.retireDisposition).toBeUndefined();

    const lostResponse = setup({ home: null });
    lostResponse.state.update('bot_mia', 'actor-1', entry => {
      entry.retirePending = true;
      entry.retireDisposition = 'keep_project';
      entry.retireUnassigned = true;
    });
    lostResponse.actors[0]!.disabled = true;
    lostResponse.runtime.reconcile([]);
    await vi.waitFor(() => expect(lostResponse.state.bot('bot_mia')?.retireMarkerPending).toBeUndefined());
    expect(lostResponse.calls.filter(call => call.method !== 'GET')).toEqual([
      expect.objectContaining({
        route: '/preferences',
        method: 'POST',
        data: {
          operationId: 'companion.deleted.v2:actor-1',
          key: 'companion.deleted.v2:actor-1',
          expectedRevision: 0,
          value: { actorId: 'actor-1', disposition: 'keep_project' },
        },
      }),
    ]);
    expect(lostResponse.state.bot('bot_mia')?.retirePending).toBeUndefined();
    expect(lostResponse.state.bot('bot_mia')?.retireDisposition).toBeUndefined();
    expect(lostResponse.state.bot('bot_mia')?.retireUnassigned).toBeUndefined();
  });
});

describe('review fixes', () => {
  it('confirms the home with a self-to-self compare-and-set before un-demoting', async () => {
    const t = setup({ home: 'desk' });
    t.local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    t.state.update('bot_mia', 'actor-1', entry => { entry.demoted = true; });
    t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.waitFor(() => expect(t.state.isDemoted('bot_mia')).toBe(false));
    const patch = t.calls.find(call => call.method === 'PATCH');
    expect(patch).toMatchObject({ route: '/actors/actor-1', data: { homeDeviceId: 'desk', expectedHomeDeviceId: 'desk' } });
    expect(t.calls.indexOf(patch!)).toBeLessThan(t.calls.findIndex(call => call.route === '/preferences' && call.method === 'GET'));
  });

  it('does not resurrect a demoted copy when the cached home is stale', async () => {
    const t = setup({ home: 'desk', handler: (route, method) => {
      if (method === 'PATCH') throw rejection(409, 'HOME_DEVICE_CONFLICT', { homeDeviceId: 'laptop' });
      return [];
    } });
    t.local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    t.state.update('bot_mia', 'actor-1', entry => { entry.demoted = true; });
    t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.waitFor(() => expect(t.refresh).toHaveBeenCalled());
    expect(t.state.isDemoted('bot_mia')).toBe(true);
    expect(t.local.host.updateProfile).not.toHaveBeenCalled();
  });

  it('rejects a hand-over target whose Cindy cannot take a companion over', async () => {
    const t = setup({ home: 'desk', devices: [device('laptop')], probe: async () => false });
    expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: false, code: 'TARGET_UNAVAILABLE' });
    expect(await t.runtime.transferTargets()).toEqual([]);
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  it('drops a pending retirement once another computer took the companion over', async () => {
    let fail = true;
    const t = setup({ home: 'desk', handler: (_route, method, data) => {
      if (method === 'PATCH' && (data as { disabled?: boolean }).disabled && fail) throw rejection(503, 'UNAVAILABLE');
      return {};
    } });
    await expect(t.runtime.retire('bot_mia')).rejects.toThrow('UNAVAILABLE');
    fail = false;
    t.actors[0]!.homeDeviceId = 'laptop';
    t.runtime.reconcile([]);
    expect(t.state.bot('bot_mia')?.retirePending).toBeUndefined();
    t.actors[0]!.homeDeviceId = 'desk';
    t.runtime.reconcile([]);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(t.calls.filter(call => call.method === 'PATCH' && (call.data as { disabled?: boolean }).disabled)).toHaveLength(1);
    expect(t.actors[0]!.disabled).toBeFalsy();
  });

  it('keeps retrying to retire a companion deleted on its home until it succeeds', async () => {
    let fail = true;
    const t = setup({ home: 'desk', handler: (_route, method, data) => {
      if (method === 'PATCH' && (data as { disabled?: boolean }).disabled && fail) throw rejection(503, 'UNAVAILABLE');
      return {};
    } });
    await expect(t.runtime.retire('bot_mia')).rejects.toThrow('UNAVAILABLE');
    expect(t.state.bot('bot_mia')?.retirePending).toBe(true);
    fail = false;
    t.runtime.reconcile([]);
    await vi.waitFor(() => expect(t.state.bot('bot_mia')?.retirePending).toBeUndefined());
    expect(t.actors[0]!.disabled).toBe(true);
    expect(t.local.host.createProfile).not.toHaveBeenCalled();
  });
});

describe('installation guard', () => {
  const guarded = (owner: string | { installationId: string; deviceId: string } | null) => {
    const record = typeof owner === 'string' ? { installationId: owner } : owner;
    const prefs = new Map<string, { value: unknown; revision: number }>([['companion.profile.v1', { value: { ...MIA, name: 'Mia (cloud)' }, revision: 1 }],
      ...(record ? [['companion.install.v1', { value: record, revision: 1 }] as const] : [])]);
    return setup({ home: 'desk', installationId: 'install-a', handler: (route, method, data) => {
      if (route === '/preferences' && method === 'GET') return [...prefs].map(([key, row]) => ({ key, ...row }));
      if (route === '/preferences') {
        const body = data as { key: string; value: unknown; expectedRevision: number };
        const current = prefs.get(body.key)?.revision ?? 0;
        if (current !== body.expectedRevision) throw rejection(409, 'REVISION_CONFLICT', { revision: current });
        prefs.set(body.key, { value: body.value, revision: current + 1 });
        return { revision: current + 1 };
      }
      if (route === '/conversations') return { id: ROOM };
      if (route.includes('/messages?')) return [];
      return {};
    } });
  };

  it('shadows a companion another installation on this device runs', async () => {
    const t = guarded({ installationId: 'install-b', deviceId: 'desk' });
    t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(t.runtime.installConfirmed('bot_mia')).toBe(false);
    await vi.waitFor(() => expect(t.runtime.isShadowed('bot_mia')).toBe(true));
    expect(t.runtime.installConfirmed('bot_mia')).toBe(false);
    expect(t.runtime.shadowIds()).toEqual(['bot_mia']);
    await t.runtime.syncNow();
    expect(t.calls.some(call => call.method === 'POST' && call.route === '/preferences' && (call.data as { key: string }).key !== 'companion.install.v1')).toBe(false);
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
    expect(t.runtime.isShadowed('bot_mia')).toBe(false);
    expect(t.calls.some(call => call.method === 'POST' && (call.data as { key?: string; value?: unknown }).key === 'companion.install.v1'
      && (call.data as { value: { installationId: string } }).value.installationId === 'install-a')).toBe(true);
  });

  it('deletes only the local copy when the installation check shows another Cindy here runs it', async () => {
    const t = guarded({ installationId: 'install-b', deviceId: 'desk' });
    await t.runtime.retire('bot_mia');
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(t.state.bot('bot_mia')?.retirePending).toBeUndefined();

    const unassignedOtherInstall = setup({
      home: null,
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return [{ key: 'companion.install.v1', value: { installationId: 'install-b', deviceId: 'desk' }, revision: 1 }];
        }
        return {};
      },
    });
    await unassignedOtherInstall.runtime.retire('bot_mia');
    expect(unassignedOtherInstall.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(unassignedOtherInstall.state.bot('bot_mia')?.retirePending).toBeUndefined();
    expect(unassignedOtherInstall.state.bot('bot_mia')?.retireUnassigned).toBeUndefined();

    const unassignedRetryOtherInstall = setup({
      home: null,
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return [{ key: 'companion.install.v1', value: { installationId: 'install-b', deviceId: 'desk' }, revision: 1 }];
        }
        return {};
      },
    });
    unassignedRetryOtherInstall.state.update('bot_mia', 'actor-1', entry => {
      entry.retirePending = true;
      entry.retireDisposition = 'purge';
      entry.retireUnassigned = true;
    });
    unassignedRetryOtherInstall.runtime.reconcile([]);
    await vi.waitFor(() => expect(unassignedRetryOtherInstall.state.bot('bot_mia')?.retirePending).toBeUndefined());
    expect(unassignedRetryOtherInstall.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(unassignedRetryOtherInstall.state.bot('bot_mia')?.retireUnassigned).toBeUndefined();

    const unassignedClaimedByOtherDevice = setup({
      home: null,
      installationId: 'install-a',
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') {
          return [{ key: 'companion.install.v1', value: { installationId: 'install-laptop', deviceId: 'laptop' }, revision: 1 }];
        }
        if (method === 'PATCH') throw rejection(409, 'HOME_DEVICE_CONFLICT', { homeDeviceId: 'laptop' });
        return {};
      },
    });
    await unassignedClaimedByOtherDevice.runtime.retire('bot_mia');
    expect(unassignedClaimedByOtherDevice.calls.some(call => call.route === '/preferences' && call.method === 'POST')).toBe(false);
    expect(unassignedClaimedByOtherDevice.actors[0]!.homeDeviceId).toBe('laptop');
    expect(unassignedClaimedByOtherDevice.state.bot('bot_mia')?.retirePending).toBeUndefined();

    const mine = guarded(null);
    await mine.runtime.retire('bot_mia');
    expect(mine.calls.filter(call => call.method === 'PATCH')).toEqual([expect.objectContaining({ data: expect.objectContaining({ disabled: true }) })]);
  });

  it('claims a companion just handed here before retiring it, and leaves it to the installation that won', async () => {
    const handed = guarded({ installationId: 'install-x', deviceId: 'laptop' });
    await handed.runtime.retire('bot_mia');
    const order = handed.calls.map(call => call.method === 'POST' ? `POST ${(call.data as { key?: string }).key}` : `${call.method} ${call.route}`);
    expect(order.indexOf('POST companion.install.v1')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('POST companion.install.v1')).toBeLessThan(order.indexOf('PATCH /actors/actor-1'));

    const lost = setup({ home: 'desk', installationId: 'install-a', handler: (route, method) => {
      if (route === '/preferences' && method === 'GET') return [{ key: 'companion.profile.v1', value: MIA, revision: 1 },
        { key: 'companion.install.v1', value: { installationId: 'install-x', deviceId: 'laptop' }, revision: 1 }];
      if (route === '/preferences') throw rejection(409, 'REVISION_CONFLICT', { revision: 2 });
      return {};
    } });
    await lost.runtime.retire('bot_mia');
    expect(lost.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(lost.state.bot('bot_mia')?.retirePending).toBeUndefined();
  });

  it('hides the copy before this installation claims it during a take-over', async () => {
    let demotedAtClaim: boolean | undefined;
    let state: { isDemoted: (botId: string) => boolean } | undefined;
    const t = setup({ home: 'laptop', installationId: 'install-a', handler: (route, method, data) => {
      if (route === '/preferences' && method === 'GET') return [{ key: 'companion.profile.v1', value: MIA, revision: 1 },
        { key: 'companion.install.v1', value: { installationId: 'install-b', deviceId: 'desk' }, revision: 1 }];
      if (route === '/preferences' && (data as { key?: string }).key === 'companion.install.v1') demotedAtClaim = state?.isDemoted('bot_mia');
      if (route === '/preferences') return { revision: 2 };
      if (route === '/conversations') return { id: ROOM };
      if (route.includes('/messages?')) return [];
      return {};
    } });
    state = t.state;
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
    expect(demotedAtClaim).toBe(true);
    expect(t.state.isDemoted('bot_mia')).toBe(false);
  });

  it('does not reuse a concurrent mine check when take-over loses the installation claim CAS', async () => {
    const claimPost = Promise.withResolvers<{ revision: number }>();
    const background = fakeApi(() => [
      { key: 'companion.install.v1', value: { installationId: 'install-a', deviceId: 'desk' }, revision: 1 },
    ]);
    const t = setup({
      home: 'laptop',
      installationId: 'install-a',
      backgroundIdentityApi: background.api,
      handler: (route, method, data) => {
        if (route === '/preferences' && method === 'GET') {
          return [
            { key: 'companion.profile.v1', value: MIA, revision: 1 },
            { key: 'companion.install.v1', value: { installationId: 'install-b', deviceId: 'desk' }, revision: 1 },
          ];
        }
        if (route === '/preferences' && method === 'POST' && (data as { key?: string }).key === 'companion.install.v1') {
          return claimPost.promise;
        }
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        if (method === 'PATCH') return {};
        return {};
      },
    });

    const taking = t.runtime.takeOver('bot_mia');
    await vi.waitFor(() => expect(t.calls.some(call => call.method === 'POST'
      && (call.data as { key?: string }).key === 'companion.install.v1')).toBe(true));

    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.installConfirmed('bot_mia')).toBe(true);

    claimPost.reject(rejection(409, 'REVISION_CONFLICT', { revision: 2 }));
    expect(await taking).toEqual({ ok: false, code: 'FAILED' });
    expect(t.log.warn).toHaveBeenCalledWith('Companion home change failed', expect.objectContaining({
      action: 'takeOver',
      botId: 'bot_mia',
      code: 'INSTALL_CLAIM_LOST',
      stage: 'install-claim',
    }));
    expect(t.runtime.installConfirmed('bot_mia')).toBe(false);
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    expect(t.local.host.createProfile).not.toHaveBeenCalled();
  });

  it('does not let a late take-over claim response overwrite an already-settled ownership conflict', async () => {
    const claimPost = Promise.withResolvers<{ revision: number }>();
    let owner = 'install-b';
    const background = fakeApi(() => [
      { key: 'companion.install.v1', value: { installationId: owner, deviceId: 'desk' }, revision: 3 },
    ]);
    const t = setup({
      home: 'laptop',
      installationId: 'install-a',
      backgroundIdentityApi: background.api,
      handler: (route, method, data) => {
        if (route === '/preferences' && method === 'GET') {
          return [
            { key: 'companion.profile.v1', value: MIA, revision: 1 },
            { key: 'companion.install.v1', value: { installationId: owner, deviceId: 'desk' }, revision: 1 },
          ];
        }
        if (route === '/preferences' && method === 'POST' && (data as { key?: string }).key === 'companion.install.v1') {
          return claimPost.promise;
        }
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        if (method === 'PATCH') return {};
        return {};
      },
    });

    const taking = t.runtime.takeOver('bot_mia');
    await vi.waitFor(() => expect(t.calls.some(call => call.method === 'POST'
      && (call.data as { key?: string }).key === 'companion.install.v1')).toBe(true));

    owner = 'install-b';
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);

    claimPost.resolve({ revision: 2 });
    expect(await taking).toEqual({ ok: false, code: 'FAILED' });
    expect(t.log.warn).toHaveBeenCalledWith('Companion home change failed', expect.objectContaining({
      action: 'takeOver',
      botId: 'bot_mia',
      code: 'INSTALL_CLAIM_LOST',
      stage: 'install-claim',
    }));
    expect(t.runtime.installConfirmed('bot_mia')).toBe(false);
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
    expect(t.local.host.createProfile).not.toHaveBeenCalled();
  });

  it('claims an unclaimed companion for this installation and then syncs it', async () => {
    const t = guarded(null);
    t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.waitFor(() => expect(t.calls.some(call => call.method === 'POST' && (call.data as { key?: string }).key === 'companion.install.v1')).toBe(true));
    await vi.waitFor(() => expect(t.runtime.installConfirmed('bot_mia')).toBe(true));
    expect(t.runtime.isShadowed('bot_mia')).toBe(false);
    await t.runtime.syncNow();
    expect(t.calls.some(call => call.method === 'POST' && (call.data as { key?: string }).key === 'companion.profile.v1')).toBe(true);
  });

  it('never takes a companion handed back to this computer from the other installation here automatically', async () => {
    const t = guarded({ installationId: 'install-b', deviceId: 'desk' });
    t.local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    t.state.update('bot_mia', 'actor-1', entry => { entry.demoted = true; });
    t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.waitFor(() => expect(t.calls.some(call => call.method === 'PATCH')).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(t.calls.some(call => call.method === 'POST' && (call.data as { key?: string }).key === 'companion.install.v1')).toBe(false);
    expect(t.local.host.updateProfile).not.toHaveBeenCalled();
    expect(t.state.isDemoted('bot_mia')).toBe(true);
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
  });

  it('hides a copy handed here before confirming the home with the server', async () => {
    let demotedAtPatch: boolean | undefined;
    let state: { isDemoted: (botId: string) => boolean } | undefined;
    const t = setup({ home: 'desk', handler: (route, method) => {
      if (method === 'PATCH') { demotedAtPatch = state?.isDemoted('bot_mia'); return {}; }
      if (route === '/preferences') return method === 'GET' ? [{ key: 'companion.profile.v1', value: MIA, revision: 1 }] : { revision: 1 };
      if (route === '/conversations') return { id: ROOM };
      if (route.includes('/messages?')) return [];
      return {};
    } });
    state = t.state;
    t.runtime.reconcile([]);
    await vi.waitFor(() => expect(t.local.host.createProfile).toHaveBeenCalledOnce());
    expect(demotedAtPatch).toBe(true);
    await vi.waitFor(() => expect(t.state.isDemoted('bot_mia')).toBe(false));
  });

  it('takes over an existing, never-synced copy handed here before this computer saw the move', async () => {
    const t = guarded({ installationId: 'install-x', deviceId: 'laptop' });
    t.local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.waitFor(() => expect(t.runtime.installConfirmed('bot_mia')).toBe(true));
    await vi.waitFor(() => expect(t.local.host.updateProfile).toHaveBeenCalledOnce());
    expect(t.calls.find(call => call.method === 'PATCH')?.data).toEqual({ homeDeviceId: 'desk', expectedHomeDeviceId: 'desk' });
    expect(t.calls.some(call => call.method === 'POST' && (call.data as { key?: string; value?: unknown }).key === 'companion.install.v1'
      && JSON.stringify((call.data as { value: unknown }).value) === JSON.stringify({ installationId: 'install-a', deviceId: 'desk' }))).toBe(true);
    await vi.waitFor(() => expect(t.state.isDemoted('bot_mia')).toBe(false));
    expect(t.runtime.isShadowed('bot_mia')).toBe(false);
  });

  it('treats a disk-cloned installationId whose cloud record belongs to another deviceId as handed and updates deviceId', async () => {
    const t = guarded({ installationId: 'install-a', deviceId: 'old-mac' });
    t.local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await vi.waitFor(() => expect(t.runtime.installConfirmed('bot_mia')).toBe(true));
    await vi.waitFor(() => expect(t.local.host.updateProfile).toHaveBeenCalledOnce());
    expect(t.calls.some(call => call.method === 'POST'
      && (call.data as { key?: string; value?: unknown }).key === 'companion.install.v1'
      && JSON.stringify((call.data as { value: unknown }).value) === JSON.stringify({ installationId: 'install-a', deviceId: 'desk' }))).toBe(true);
    expect(t.runtime.isShadowed('bot_mia')).toBe(false);
  });

  it('aborts repairOwnProfile when its installation check is superseded by a background recheck after takeover', async () => {
    vi.useFakeTimers();
    const repairRead = Promise.withResolvers<unknown>();
    const recheckRead = Promise.withResolvers<unknown>();
    const brokenProfile = { ...MIA, soul: 'x'.repeat(12001) };
    let installReads = 0;
    const t = setup({
      home: 'desk',
      installationId: 'install-a',
      handler: (route, method, data, actorId) => {
        if (route === '/preferences' && method === 'GET') {
          if (actorId === 'actor-1') {
            installReads += 1;
            if (installReads === 1) {
              return [
                { key: 'companion.profile.v1', revision: 1, value: brokenProfile },
                { key: 'companion.install.v1', revision: 1, value: { installationId: 'install-a', deviceId: 'desk' } },
              ];
            }
            if (installReads === 2 || installReads === 3) {
              return [{ key: 'companion.profile.v1', revision: 1, value: brokenProfile }];
            }
            if (installReads === 4) return repairRead.promise;
            if (installReads === 5) return recheckRead.promise;
          }
          return [
            { key: 'companion.profile.v1', revision: 1, value: brokenProfile },
            { key: 'companion.install.v1', revision: 2, value: { installationId: 'install-b', deviceId: 'desk' } },
          ];
        }
        if (route === '/preferences' && method === 'POST') return { revision: ((data as { expectedRevision?: number }).expectedRevision ?? 0) + 1 };
        return {};
      },
    });
    t.local.setProfile({ status: 'active', displayName: 'Mia', description: '' });
    t.host.materializer!.backupProfileSource = vi.fn(async () => undefined);
    const repairWrite = vi.fn(async () => undefined);
    Object.assign(t.host, { repairProfileSources: repairWrite });

    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.installConfirmed('bot_mia', 'actor-1')).toBe(true);

    const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
    if (!opened.ok || !opened.draft) throw new Error('missing draft');

    const saving = t.runtime.repairProfile('bot_mia', {
      action: 'save',
      token: opened.draft.token,
      values: { identitySource: 'corrected' },
    });
    await vi.waitFor(() => expect(installReads).toBe(4));

    vi.setSystemTime(Date.now() + 121_000);
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(installReads).toBe(5);

    repairRead.resolve([{ key: 'companion.install.v1', revision: 2, value: { installationId: 'install-b', deviceId: 'desk' } }]);
    expect(await saving).toEqual({ ok: false, code: 'FAILED', profileRepairError: 'changed' });
    expect(t.calls.filter(call => call.method === 'PATCH')).toEqual([]);
    expect(repairWrite).not.toHaveBeenCalled();

    recheckRead.resolve([{ key: 'companion.install.v1', revision: 2, value: { installationId: 'install-b', deviceId: 'desk' } }]);
    await t.runtime.waitForInstallCheck('bot_mia', 'actor-1');
    expect(t.runtime.isShadowed('bot_mia')).toBe(true);
  });
});

describe('flushing copies of Cindy', () => {
  function flushSetup(options: { sourceHome: string; turnActive?: () => boolean }) {
    const t = setup({ home: 'desk', turnActive: options.turnActive });
    t.actors.splice(0, t.actors.length,
      { id: 'actor-keep', kind: 'bot', externalId: 'cindy-default', name: 'Cindy', avatar: null, homeDeviceId: 'desk' },
      { id: 'actor-from', kind: 'bot', externalId: 'bot_lap', name: 'Cindy', avatar: null, homeDeviceId: options.sourceHome });
    return t;
  }

  it('does not count a copy as sent when a turn started during its flush', async () => {
    let checks = 0;
    const t = flushSetup({ sourceHome: 'desk', turnActive: () => ++checks > 1 });
    expect(await t.runtime.flushHere('bot_lap')).toEqual({ ok: false, code: 'BUSY' });
  });

  it('answers a flush request only as the copy\'s home', async () => {
    const t = flushSetup({ sourceHome: 'laptop' });
    expect(t.runtime).not.toHaveProperty('mergeCindy');
    expect(t.runtime).not.toHaveProperty('mergeCindyHere');
    expect(await t.runtime.flushHere('bot_lap')).toEqual({ ok: false, code: 'HOME_CONFLICT' });
    expect(await t.runtime.flushHere('cindy-default')).toEqual({ ok: true });
  });
});

it('lists a single remaining Cindy by profile identity, without running a merge', async () => {
  const t = setup({ home: 'laptop', handler: (route, method) => {
    if (route === '/preferences' && method === 'GET') return [{ key: 'companion.profile.v1', value: { ...MIA, templateId: 'cindy' }, revision: 1 }];
    throw new Error(`unexpected ${method} ${route}`);
  } });
  expect(await t.runtime.cindyCopies()).toEqual([{ botId: 'bot_mia', name: 'Mia', homeDeviceId: 'laptop' }]);
  expect(t.calls.every(call => call.method === 'GET')).toBe(true);
});

describe('offline companion deletion and disposition convergence', () => {
  it('deletes an offline companion via cloud with purge or keep_project disposition', async () => {
    const writes: Array<{ route: string; method: string; body: unknown; actorId?: string }> = [];
    const purgeRun = setup({
      home: 'laptop',
      selfDeviceId: 'desk',
      handler: (route, method, body, actorId) => {
        if (method !== 'GET') writes.push({ route, method, body, actorId });
        if (route === '/preferences' && method === 'GET') return [];
        return { revision: 1 };
      },
    });
    expect(await purgeRun.runtime.deleteCompanion('bot_mia')).toEqual({ ok: true });
    expect(writes).toEqual([
      {
        route: '/preferences',
        method: 'POST',
        body: expect.objectContaining({ key: 'companion.deleted.v2:actor-1', value: { actorId: 'actor-1', disposition: 'purge' } }),
        actorId: undefined,
      },
      { route: '/actors/actor-1', method: 'PATCH', body: { disabled: true, homeDeviceId: null }, actorId: undefined },
    ]);
    runtime?.dispose();

    writes.length = 0;
    const keepRun = setup({
      home: 'laptop',
      selfDeviceId: 'desk',
      handler: (route, method, body, actorId) => {
        if (method !== 'GET') writes.push({ route, method, body, actorId });
        if (route === '/preferences' && method === 'GET') return [];
        return { revision: 1 };
      },
    });
    expect(await keepRun.runtime.deleteCompanion('bot_mia', { keepLocalProject: true })).toEqual({ ok: true });
    expect(writes).toEqual([
      {
        route: '/preferences',
        method: 'POST',
        body: expect.objectContaining({
          key: 'companion.deleted.v2:actor-1',
          value: { actorId: 'actor-1', disposition: 'keep_project' },
        }),
        actorId: undefined,
      },
      { route: '/actors/actor-1', method: 'PATCH', body: { disabled: true, homeDeviceId: null }, actorId: undefined },
    ]);
  });

  it('parses legacy string, object, disposition preference, and actor hint deletion markers', async () => {
    const apiFor = (prefs: Array<{ key: string; value: unknown }>) =>
      fakeApi((route, method) => (route === '/preferences' && method === 'GET'
        ? prefs.map((pref, index) => ({ revision: index + 1, ...pref }))
        : {})).api;

    expect(await readCompanionDeletionMarker(
      apiFor([{ key: 'companion.deleted.v1:actor-1', value: 'actor-1' }]),
      'actor-1',
    )).toBeNull();

    expect(await readCompanionDeletionMarker(
      apiFor([{ key: 'companion.deleted.v1:actor-1', value: { actorId: 'actor-1' } }]),
      'actor-1',
    )).toBeNull();

    expect(await readCompanionDeletionMarker(
      apiFor([{ key: 'companion.deleted.v2:actor-1', value: { actorId: 'actor-1', disposition: 'purge' } }]),
      'actor-1',
    )).toEqual({ actorId: 'actor-1', disposition: 'purge' });

    expect(await readCompanionDeletionMarker(
      apiFor([
        { key: 'companion.deleted.v1:actor-1', value: 'actor-1' },
        { key: 'companion.deletion-disposition.v1:actor-1', value: { actorId: 'actor-1', disposition: 'keep_project' } },
      ]),
      'actor-1',
    )).toEqual({ actorId: 'actor-1', disposition: 'keep_project' });

    expect(await readCompanionDeletionMarker(
      apiFor([{ key: 'companion.deleted.v1:actor-1', value: { actorId: 'actor-1', disposition: 'keep_project' } }]),
      'actor-1',
    )).toEqual({ actorId: 'actor-1', disposition: 'keep_project' });

    expect(await readCompanionDeletionMarker(apiFor([]), 'actor-1', 'keep_project'))
      .toEqual({ actorId: 'actor-1', disposition: 'keep_project' });

    expect(await readCompanionDeletionMarker(
      apiFor([{ key: 'companion.deleted.v1:actor-1', value: 'other-actor' }]),
      'actor-1',
    )).toBeNull();
  });

  it('retries legacy disposition reads after a preference request fails', async () => {
    const unavailable = new Error('Service unavailable');
    let reads = 0;
    const { api } = fakeApi((route, method) => {
      if (route !== '/preferences' || method !== 'GET') return {};
      if (++reads === 3) throw unavailable;
      return [{ key: 'companion.deleted.v1:actor-1', value: 'actor-1', revision: 1 }];
    });
    await expect(readCompanionDeletionMarker(api, 'actor-1')).rejects.toBe(unavailable);
  });

  it('converges an offline-deleted companion with keep_project when the original home reconnects', async () => {
    const retired: CompanionRuntimeActor[] = [];
    const actors: CompanionRuntimeActor[] = [
      { id: 'actor-1', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: null, disabled: true },
    ];
    const api = fakeApi((route, method) => {
      if (route === '/preferences' && method === 'GET') {
        return [
          { key: 'companion.deleted.v1:actor-1', value: 'actor-1', revision: 2 },
          { key: 'companion.deletion-disposition.v1:actor-1', value: { actorId: 'actor-1', disposition: 'keep_project' }, revision: 1 },
        ];
      }
      return {};
    });
    const local = fakeLocal();
    const host: CompanionCloudHost = {
      homes: createCompanionHomeRegistry(),
      openState: () => memoryState().state,
      readValues: async () => [],
      canonicalSession: async () => 's1',
      rowsAfter: async () => [],
      latestRows: async () => [],
      deliverToCanonical: async () => ({ ok: true as const }),
      materializer: local.host,
    };
    runtime = startCompanionCloud({
      api: api.api,
      endpoint: 'http://cloud.local',
      humanActorId: 'owner-1',
      selfDeviceId: 'laptop',
      current: () => true,
      actors: () => actors,
      bots: () => [],
      initialKick: false,
      host,
      onRetiredCopy: (actor) => { retired.push(actor); },
    });
    await runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(retired).toEqual([actors[0]]);
    expect(await readCompanionDeletionMarker(api.api, retired[0]!.id)).toEqual({
      actorId: 'actor-1',
      disposition: 'keep_project',
    });
  });

  it('sends deleteDisposition on PATCH when supported and falls back on 400 INVALID_INPUT from older replicas', async () => {
    const writes: Array<{ route: string; method: string; body: unknown }> = [];
    const supportedRun = setup({
      home: 'laptop',
      selfDeviceId: 'desk',
      deleteDisposition: () => true,
      handler: (route, method, body) => {
        if (method !== 'GET') writes.push({ route, method, body });
        if (route === '/preferences' && method === 'GET') return [];
        return { revision: 1 };
      },
    });
    expect(await supportedRun.runtime.deleteCompanion('bot_mia', { keepLocalProject: true })).toEqual({ ok: true });
    expect(writes.find(call => call.method === 'PATCH')).toEqual({
      route: '/actors/actor-1',
      method: 'PATCH',
      body: { disabled: true, homeDeviceId: null, deleteDisposition: 'keep_project' },
    });
    expect(supportedRun.actors[0]?.deleteDisposition).toBe('keep_project');
    runtime?.dispose();

    writes.length = 0;
    let patchAttempts = 0;
    const rollingFallbackRun = setup({
      home: 'laptop',
      selfDeviceId: 'desk',
      deleteDisposition: () => true,
      handler: (route, method, body) => {
        if (method !== 'GET') writes.push({ route, method, body });
        if (route === '/actors/actor-1' && method === 'PATCH') {
          patchAttempts += 1;
          if (patchAttempts === 1) throw rejection(400, 'INVALID_INPUT');
        }
        if (route === '/preferences' && method === 'GET') return [];
        return { revision: 1 };
      },
    });
    expect(await rollingFallbackRun.runtime.deleteCompanion('bot_mia')).toEqual({ ok: true });
    expect(writes.filter(call => call.method === 'PATCH')).toEqual([
      { route: '/actors/actor-1', method: 'PATCH', body: { disabled: true, homeDeviceId: null, deleteDisposition: 'purge' } },
      { route: '/actors/actor-1', method: 'PATCH', body: { disabled: true, homeDeviceId: null } },
    ]);
  });

  it('reads actor.deleteDisposition directly on reconnect without querying preferences', async () => {
    const retired: CompanionRuntimeActor[] = [];
    const actors: CompanionRuntimeActor[] = [
      { id: 'actor-1', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: null, disabled: true, deleteDisposition: 'keep_project' },
    ];
    const api = fakeApi(() => { throw new Error('unexpected network call'); });
    const local = fakeLocal();
    const host: CompanionCloudHost = {
      homes: createCompanionHomeRegistry(),
      openState: () => memoryState().state,
      readValues: async () => [],
      canonicalSession: async () => 's1',
      rowsAfter: async () => [],
      latestRows: async () => [],
      deliverToCanonical: async () => ({ ok: true as const }),
      materializer: local.host,
    };
    runtime = startCompanionCloud({
      api: api.api,
      endpoint: 'http://cloud.local',
      humanActorId: 'owner-1',
      selfDeviceId: 'laptop',
      current: () => true,
      actors: () => actors,
      bots: () => [],
      initialKick: false,
      host,
      onRetiredCopy: (actor) => { retired.push(actor); },
    });
    await runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    expect(retired).toEqual([actors[0]]);
    expect(await readCompanionDeletionMarker(api.api, retired[0]!.id, retired[0]!.deleteDisposition)).toEqual({
      actorId: 'actor-1',
      disposition: 'keep_project',
    });
  });
});
