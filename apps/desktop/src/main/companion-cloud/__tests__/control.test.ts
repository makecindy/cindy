import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPANION_CLOUD_CAPS_CHANNEL, COMPANION_CLOUD_HAND_OVER_CHANNEL, COMPANION_CLOUD_VERSION, DeviceLinkClient, DeviceLinkError, PROTOCOL_VERSION, parseCompanionCloudRemoteActionResult, type DeviceLinkErrorCode, type Envelope, type InvokeResultPayload, type WsLike } from '@cindy/device-link';
import { createIpcError, missingBotModelError } from '../../../shared/ipc-errors.js';
import type { DeviceLinkDeviceView } from '../../../shared/deviceLinkIpc.js';
import type { CompanionCloudActionResult } from '../../../shared/companionCloud.js';
import { registerCompanionCloudControl } from '../control.js';
import { createCompanionHomeRegistry } from '../homes.js';
import { restoreCloudAvatar } from '../avatarRestore.js';
import { readTranscriptPage } from '../room.js';
import { askCompanionHome, coalesceHomeStatus, companionHomeProbe, startCompanionCloud, type CompanionCloudHost, type CompanionDeviceDirectory, type CompanionHomeAnswer, type CompanionHomeProbeMode, type CompanionCloudRuntime, type CompanionRuntimeActor } from '../runtime.js';
import type { CompanionApi } from '../types.js';
import type { CompanionPreferenceValue } from '../uploader.js';
import { createChatMediaCore } from '../../maker-ipc/chatServerMediaCore.js';
import { createWorkRequestGate, WorkRequestDeferred } from '../../maker-ipc/chatWorkPolling.js';
import { fakeApi, fakeLocal, memoryState, rejection, type ApiHandler } from './fakes.js';

const ROOM = '10000000-0000-4000-8000-000000000001';
const device = (deviceId: string, extra: Partial<DeviceLinkDeviceView> = {}): DeviceLinkDeviceView => ({
  deviceId, name: deviceId, platform: 'darwin', appVersion: '1', lastSeenAt: null, online: true, busy: false,
  remoteControlEnabled: true, controlEnabled: true, isSelf: false, ...extra,
});

// A complete profile snapshot as the home uploads it.
const MIA = { name: 'Mia', description: '', soul: '', systemPrompt: '', user: '' };

let runtime: CompanionCloudRuntime | undefined;
afterEach(() => { runtime?.dispose(); runtime = undefined; });

type HomeLink = NonNullable<CompanionCloudHost['homeLink']>;
type TestHomeLink = Omit<HomeLink, 'homeStatus'> & Partial<Pick<HomeLink, 'homeStatus'>>;
/**
 * A test home replies through the real probe adapter what its `version` says (0: its own «control off»
 * reply) unless the test scripts `homeStatus`. A refusal cannot be built any other way (type-checked).
 */
const homeLinkOf = (link: TestHomeLink): HomeLink => ({
  homeStatus: async (deviceId): Promise<CompanionHomeAnswer> => {
    const version = await link.version(deviceId);
    return askCompanionHome(companionHomeProbe(async (): Promise<InvokeResultPayload> => version >= 1
      ? { ok: true, result: { companionCloud: version } }
      : { ok: false, error: { code: 'REMOTE_DISABLED', message: 'remote control disabled' } }));
  },
  ...link,
});

function setup(options: { home: string | null; selfDeviceId?: string; handler?: ApiHandler; devices?: DeviceLinkDeviceView[]; profiles?: string[]; backgroundIdentityApi?: CompanionApi;
  backgroundMirror?: Parameters<typeof startCompanionCloud>[0]['backgroundMirror'];
  rowsAfter?: CompanionCloudHost['rowsAfter']; latestRows?: CompanionCloudHost['latestRows'];
  readActors?: () => Promise<CompanionRuntimeActor[]>; identityDeferred?: (error: unknown) => boolean;
  installationId?: string; probe?: (deviceId: string) => Promise<boolean>; values?: Array<{ key: string; value: unknown }>;
  readValues?: CompanionCloudHost['readValues']; syncProfile?: (botId: string) => Promise<void>;
  turnActive?: () => boolean; homeLink?: TestHomeLink; stopBotTurns?: CompanionCloudHost['stopBotTurns'];
  /** The directory a home decision reads (null: none); defaults to a fresh read of `devices`. */
  directory?: (() => Promise<CompanionDeviceDirectory>) | null;
  canonicalSession?: CompanionCloudHost['canonicalSession']; paused?: (botId: string) => boolean; refreshForeground?: () => Promise<void>;
  retireLocalCopy?: CompanionCloudHost['retireLocalCopy']; store?: Parameters<typeof startCompanionCloud>[0]['store']; savedState?: string; upgradeArrived?: CompanionCloudHost['upgradeArrived']; current?: () => boolean }) {
  const actors: CompanionRuntimeActor[] = [{ id: 'actor-1', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: options.home }];
  const handler: ApiHandler = options.handler ?? ((route, method) => {
    // The home has uploaded the profile snapshot a take-over builds from.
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
    materializer: local.host,
    // Older code read the plain list (a failure folded into []): it sees the same directory.
    listDevices: options.directory ? async () => (await options.directory!()).devices : async () => options.devices ?? [],
    ...(options.directory === null ? {} : { readDeviceDirectory: options.directory ?? (async () => ({ devices: options.devices ?? [] })) }),
    ...(options.installationId ? { installationId: () => options.installationId! } : {}),
    ...(options.probe ? { probeCompanionCloud: options.probe } : {}),
    ...(options.turnActive ? { isBotBusy: async () => options.turnActive!() } : {}),
    ...(options.homeLink ? { homeLink: homeLinkOf(options.homeLink) } : {}),
    ...(options.stopBotTurns ? { stopBotTurns: options.stopBotTurns } : {}),
    ...(options.upgradeArrived ? { upgradeArrived: options.upgradeArrived } : {}),
  };
  runtime = startCompanionCloud({ api, ...(options.backgroundIdentityApi ? { backgroundIdentity: {
    api: options.backgroundIdentityApi, isDeferred: options.identityDeferred ?? (() => false) } } : {}),
    backgroundMirror: options.backgroundMirror, store: options.store, host, endpoint: 'https://chat', humanActorId: 'human', selfDeviceId: options.selfDeviceId ?? 'desk', current: options.current ?? (() => true),
    bots: () => actors.filter(a => a.homeDeviceId === (options.selfDeviceId ?? 'desk') && !state.isDemoted(a.externalId)).map(a => ({ botId: a.externalId, actorId: a.id, name: a.name })),
    actors: () => actors, refresh, refreshForeground: options.refreshForeground, publish, onShadowChanged, log, ...(options.syncProfile ? { syncProfile: options.syncProfile } : {}),
    ...(options.paused ? { paused: options.paused } : {}) });
  return { runtime, actors, calls, local, state, files, refresh, publish, onShadowChanged, host, log };
}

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
  // #10205 review, unit: the public repair action must not replay an old cloud snapshot
  // over edits made on the current home after opening the draft. Previous coverage only
  // repaired a missing local copy; a pending local memory/name edit is the minimal regression.
  // Pausing after opening the draft must not turn that repair into a full restore either.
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

  // The correction must survive a failed history read and a runtime restart. The source
  // version/home guards are still checked by the automatic restore, with no new polling loop.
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

  // #10112, unit tier: the public recovery action must preserve the original and restore
  // only the rejected fields; neither the host writer nor the uploader was exercised by UI retry tests.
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

  // #10112: a refreshed actor replaces the old object while an editor save awaits the host/network.
  // The owner's stale draft must not take the buddy back from its newly selected home.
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

  // #10112: old preferences can remain while a larger profile lives in the store.
  // Unit tier: the real runtime must select the same revision as materialization.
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
      // Simulate a legacy hand-over that already selected this computer.
      t.actors[0]!.homeDeviceId = 'desk';
      t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      const writes = t.calls.filter(call => call.method !== 'GET');
      await vi.advanceTimersByTimeAsync(60_000);
      t.runtime.reconcile([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.calls.filter(call => call.method !== 'GET')).toEqual(writes);
      expect(t.local.host.createProfile).not.toHaveBeenCalled();
      // A newer small edit supersedes the retained large store value.
      prefRevision = 2;
      expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
      expect(t.local.host.createProfile).toHaveBeenCalledWith(expect.objectContaining({ identitySource: 'ok' }), expect.anything());
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  // #13642, unit: only the model-specific refusal during automatic recovery should explain
  // the shadow; retry with a working route must restore the original conversation.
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
      expect(t.log.warn.mock.calls.filter(([message]) => message === 'Companion take-over waiting for a local model')).toHaveLength(1);
      expect(t.state.bot('bot_mia')?.roomId).toBe(ROOM);
    } finally { runtime?.dispose(); vi.useRealTimers(); }
  });

  // #10112: an overlong cloud soul was rejected by the real profile writer on every
  // reconcile. Unit tier: verify the public runtime stops writes, exposes the reason,
  // and recovers when the source changes (the DB suite covers the writer boundary).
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

  // Regression: a different local Cindy made automatic take-over recreate the same missing
  // profile every minute. Existing tests only used an unconstrained in-memory profile.
  // Unit tier: drive real takeOver/reconcile; conflicting identities never overwrite or upload.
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

  // #9684, unit: an existing null/old Actor cache survived takeOver and later
  // reconcile as the default avatar. Prior coverage did not change the server avatar
  // independently of that cache. These cases run real materialization and avatar
  // conversion; only network and local persistence ports are in memory.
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

  // A failed/obsolete identity read must leave the copy hidden for the existing retry.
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

  // #11348 review discussion_r4613614544, unit: N simultaneous arrivals must not
  // download N copies of the account roster. Real runtime/restore calls verify every
  // local avatar and demotion; deferred transport exposes overlap without real waits.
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
    // This response was captured before the second home's CAS completed.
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

  // Teammate V2 (cloud-companions.md §2.1): a teammate that arrives becomes a project right away,
  // not only at the next start; a take-over that did not complete does not upgrade it.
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
    // Hidden while it is built, visible once the take-over completes: each change is announced once.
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

  // 2026-11-25 reinstall & cross-device missing-snapshot recovery: same-device reinstall recovers
  // directly (while preserving local Cindy singleton conflict protection); another computer recovers
  // once confirmed with allowMissingProfile.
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

  // #12507, unit: the explicit takeOver action previously logged the same receipt for
  // these three first failures. Inject the same opaque error at each real boundary.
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
      // A user's explicit take-over retains its own API and full data restoration.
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
  it('flushes uploads and the mirror before moving the home, then demotes locally', async () => {
    const t = setup({ home: 'desk', devices: [device('laptop')] });
    expect(await t.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: true });
    const order = t.calls.map(call => `${call.method} ${call.route}`);
    const patch = order.indexOf('PATCH /actors/actor-1');
    const conversation = order.lastIndexOf('POST /conversations');
    const upload = order.lastIndexOf('GET /preferences');
    expect(conversation).toBeGreaterThanOrEqual(0);
    // Values are synced last, so edits made while the backlog drains still reach the server.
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
    // Changes once while the first pass uploads, then stays put: the move uses the newest value.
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

  it('does not move the home while a turn is still running, checked before and after the flush', async () => {
    const busy = setup({ home: 'desk', devices: [device('laptop')], turnActive: () => true });
    expect(await busy.runtime.transfer('bot_mia', 'laptop')).toEqual({ ok: false, code: 'BUSY' });
    expect(busy.calls.some(call => call.method === 'PATCH')).toBe(false);
    busy.runtime.dispose();

    // A turn starts while the backlog is flushed.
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

  const largeFrontmatter = `---\r\nname: large\r\ndescription: ${'x'.repeat(71_560)}\r\n---\r\n\r\nsmall\r\n`;

  // Regression: 127 shipped store readers but still advertised v2. Exercise the real
  // transfer decision with the shipped declaration, not a hardcoded v3 test peer.
  // #12112, unit tier: an uploadable imported skill can still fail an old receiver's
  // disk writer. Unlike the earlier store-only matrix, check that ownership stays here,
  // including unchanged uploads and edits during the final flush.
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

  // Teammate V2 (cloud-companions.md §2.1 第 4 条, 2026-11-10 owner): a computer whose Cindy cannot run
  // a V2 teammate (caps < 4) is listed as outdated, and still receives one, from here or asked elsewhere.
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
    // Asked from another computer: the home hands it over.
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

  // #14006 follow-up / unit: the confirmation needs the current home's answer.
  // The existing outdated-target test does not distinguish one eligible cloud
  // destination for a buddy with project plans from a buddy without any.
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

  // #12842, unit: the registered home can be reachable before its local copy can run.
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
    // The home itself moves it: this computer never writes the home directly.
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  it.each(['BUSY', 'TARGET_OUTDATED', 'SKILL_TARGET_OUTDATED'] as const)('passes the home\'s refusal through (%s)', async code => {
    const homeLink = link(2);
    homeLink.handOver.mockResolvedValue({ ok: false, code });
    const t = setup({ home: 'laptop', devices: [device('laptop')], homeLink });
    expect(await t.runtime.switchHome('bot_mia', 'tablet')).toEqual(
      code === 'BUSY' ? { ok: false, code, homeDeviceId: 'laptop', homeName: 'laptop' } : { ok: false, code },
    );
  });

  // #11999 review (zqchris, P2), unit tier: a BUSY retry must carry the home that returned BUSY
  // and refuse with HOME_CONFLICT if another operation moved the companion to a third computer C,
  // so C never receives a stop or wait request.
  it.each(['stop', 'wait'] as const)('never forwards %s to a new home after BUSY was returned by the old home', async whenBusy => {
    const homeLink = {
      ...link(2),
      targets: vi.fn(async () => [{ deviceId: 'desk', name: 'Desk', online: true }]),
      handOver: vi.fn(async (home: string): Promise<CompanionCloudActionResult> =>
        home === 'laptop' ? { ok: false, code: 'BUSY' } : { ok: true }),
    };
    const t = setup({
      home: 'laptop',
      devices: [device('laptop', { name: 'Laptop' }), device('carbon', { name: 'Carbon' }), device('desk', { isSelf: true, name: 'Desk' })],
      homeLink,
    });
    const first = await t.runtime.switchHome('bot_mia', 'desk');
    expect(first).toEqual({ ok: false, code: 'BUSY', homeDeviceId: 'laptop', homeName: 'Laptop' });
    // Companion moves from Laptop (A) to Carbon (C) while the BUSY confirmation dialog is open.
    t.actors[0]!.homeDeviceId = 'carbon';
    const retry = await t.runtime.switchHome('bot_mia', 'desk', { whenBusy, busyHomeDeviceId: 'laptop' });
    expect(retry).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'carbon', homeName: 'Carbon' });
    expect(homeLink.handOver).toHaveBeenCalledTimes(1);
    expect(homeLink.handOver).not.toHaveBeenCalledWith('carbon', expect.anything(), expect.anything(), expect.anything());
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  // #11999 review (zqchris, P1), integration tier: connects BOTH production runtimes (A and B)
  // through the real control/wire parser. A has an oversized profile plus an unsynced memory;
  // B opens repair while A is offline, then A recovers online. Saving on B must walk through A's
  // flush, post-flush version/correction check, ownership PATCH, and B's arrival materialization.
  it('completes remote profile repair end-to-end across both A and B production runtimes when A recovers online', async () => {
    const oversized = { ...MIA, soul: 'x'.repeat(12001) };
    const sharedActor: CompanionRuntimeActor = { id: 'actor-1', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'laptop' };
    const prefs = new Map<string, { revision: number; value: unknown }>([
      ['companion.profile.v1', { revision: 1, value: oversized }],
    ]);
    let localMemoryOnA = 'unsynced memory from A';
    let localProfileOnA = oversized;
    let online = false;

    const sharedHandler = (actorRef: () => CompanionRuntimeActor): ApiHandler => (route, method, data) => {
      if (route === '/actors') return [{ ...sharedActor }];
      if (route === '/actors/actor-1' && method === 'PATCH') {
        const body = data as { homeDeviceId?: string | null; expectedHomeDeviceId?: string | null };
        if (body.expectedHomeDeviceId !== undefined && sharedActor.homeDeviceId !== body.expectedHomeDeviceId) {
          throw rejection(409, 'HOME_DEVICE_CONFLICT', { homeDeviceId: sharedActor.homeDeviceId });
        }
        if (body.homeDeviceId !== undefined) sharedActor.homeDeviceId = body.homeDeviceId;
        actorRef().homeDeviceId = sharedActor.homeDeviceId;
        return { actor: { ...sharedActor } };
      }
      if (route === '/preferences') {
        if (method === 'POST') {
          const body = data as { key: string; expectedRevision: number; value: unknown };
          const cur = prefs.get(body.key);
          const nextRev = (cur?.revision ?? 0) + 1;
          prefs.set(body.key, { revision: nextRev, value: body.value });
          return { revision: nextRev };
        }
        return [...prefs.entries()].map(([key, entry]) => ({ key, revision: entry.revision, value: entry.value }));
      }
      if (route === '/conversations') return { id: ROOM };
      if (route.includes('/messages?')) return [];
      return {};
    };

    const aActor: CompanionRuntimeActor = { ...sharedActor };
    const bActor: CompanionRuntimeActor = { ...sharedActor };
    const aApi = fakeApi(sharedHandler(() => aActor));
    const bApi = fakeApi(sharedHandler(() => bActor));
    const aState = memoryState();
    const bState = memoryState();
    const bLocal = fakeLocal();
    const aHandlers = new Map<string, (...args: unknown[]) => unknown>();

    const runtimeA = startCompanionCloud({
      api: aApi.api, endpoint: 'https://chat.example', humanActorId: 'human', selfDeviceId: 'laptop', current: () => true,
      bots: () => (aState.state.isDemoted('bot_mia') ? [] : [{ botId: 'bot_mia', actorId: 'actor-1', name: 'Mia' }]),
      actors: () => [aActor],
      host: {
        homes: createCompanionHomeRegistry(),
        openState: () => aState.state,
        rowsAfter: async () => [],
        latestRows: async () => [],
        readValues: async () => [
          { key: 'companion.profile.v1', value: localProfileOnA },
          { key: 'companion.memory.v1:from-a.md', value: { content: localMemoryOnA } },
        ],
        canonicalSession: async () => 'sess-a',
        deliverToCanonical: async () => ({ ok: true as const }),
        listDevices: async () => [device('desk', { name: 'Desk' })],
        receiveCompanionVersion: async () => COMPANION_CLOUD_VERSION,
      },
      initialKick: false,
    });
    registerCompanionCloudControl(
      { handle: (channel, fn) => { aHandlers.set(channel, fn); } },
      { caps: () => ({ companionCloud: COMPANION_CLOUD_VERSION }), control: () => runtimeA },
    );

    const backup = vi.fn(async () => undefined);
    bLocal.host.backupProfileSource = backup;
    const runtimeB = startCompanionCloud({
      api: bApi.api, endpoint: 'https://chat.example', humanActorId: 'human', selfDeviceId: 'desk', current: () => true,
      bots: () => [],
      actors: () => [bActor],
      host: {
        homes: createCompanionHomeRegistry(),
        openState: () => bState.state,
        rowsAfter: async () => [],
        latestRows: async () => [],
        readValues: async () => [],
        canonicalSession: async () => null,
        deliverToCanonical: async () => ({ ok: true as const }),
        readDeviceDirectory: async () => ({
          stale: false,
          devices: [device('laptop', { name: 'Laptop', online }), device('desk', { isSelf: true, name: 'Desk' })],
        }),
        homeLink: {
          version: async () => (online ? COMPANION_CLOUD_VERSION : 0),
          homeStatus: async () => (online ? { kind: 'answered', version: COMPANION_CLOUD_VERSION } : { kind: 'unconfirmed' }),
          targets: async () => (online ? [{ deviceId: 'desk', name: 'Desk', online: true }] : []),
          handOver: async (_home, botId, target, options) => {
            const raw = await aHandlers.get(COMPANION_CLOUD_HAND_OVER_CHANNEL)!(undefined, botId, target, options);
            return parseCompanionCloudRemoteActionResult(raw) as CompanionCloudActionResult;
          },
        },
        materializer: bLocal.host,
      },
      initialKick: false,
    });

    try {
      // 1. Draft opened on B while A is offline.
      const opened = await runtimeB.repairProfile('bot_mia', { action: 'read' });
      if (!opened.ok || !opened.draft) throw new Error('missing draft');

      // 2. A comes back online with the same oversized profile plus unsynced local memory.
      online = true;
      const saved = await runtimeB.repairProfile('bot_mia', {
        action: 'save',
        token: opened.draft.token,
        values: { identitySource: 'trimmed on B' },
      });
      expect(saved).toEqual({ ok: true, handedOver: true });
      // A performed the ownership PATCH (not B) and demoted itself; A's unsynced memory reached the server.
      expect(bApi.calls.some(call => call.method === 'PATCH')).toBe(false);
      expect(aApi.calls.some(call => call.method === 'PATCH')).toBe(true);
      expect(sharedActor.homeDeviceId).toBe('desk');
      expect(aState.state.isDemoted('bot_mia')).toBe(true);
      expect(prefs.get('companion.memory.v1:from-a.md')?.value).toEqual({ content: 'unsynced memory from A' });

      // 3. Stale reconcile on B still seeing old home A must NOT wipe the persisted correction (#11999 P2).
      expect(bActor.homeDeviceId).toBe('laptop');
      await runtimeB.reconcile([]);
      expect(bState.state.bot('bot_mia')?.profileCorrection).toMatchObject({
        homeDeviceId: 'desk',
        fromHomeDeviceId: 'laptop',
        values: { identitySource: 'trimmed on B' },
      });

      // 4. Once B observes authoritative home = desk, arrival restores trimmed profile + A's synced memory.
      bActor.homeDeviceId = 'desk';
      await runtimeB.reconcile([]);
      await vi.waitFor(() => expect(bLocal.host.createProfile).toHaveBeenCalledWith(
        expect.objectContaining({ identitySource: 'trimmed on B' }),
        expect.anything(),
      ));
      expect(bLocal.memories.get('from-a.md')).toBe('unsynced memory from A');
      expect(backup).toHaveBeenCalledOnce();
    } finally {
      runtimeA.dispose();
      runtimeB.dispose();
    }
  });

  // #11999 review (zqchris, P1), integration tier: if A edited its profile while back online so A's
  // post-flush snapshot revision differs from B's repair draft, A must reject the stale correction
  // with profileRepairError: 'changed', keep ownership on A, and B must drop its pending correction.
  it('refuses remote profile repair hand-over with changed when A updated its profile before flushing', async () => {
    const oversized = { ...MIA, soul: 'x'.repeat(12001) };
    const updatedOnA = { ...MIA, soul: 'fixed directly on A' };
    const sharedActor: CompanionRuntimeActor = { id: 'actor-1', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'laptop' };
    const prefs = new Map<string, { revision: number; value: unknown }>([
      ['companion.profile.v1', { revision: 1, value: oversized }],
    ]);
    let localProfileOnA = oversized;
    let online = false;

    const sharedHandler = (actorRef: () => CompanionRuntimeActor): ApiHandler => (route, method, data) => {
      if (route === '/actors') return [{ ...sharedActor }];
      if (route === '/actors/actor-1' && method === 'PATCH') {
        const body = data as { homeDeviceId?: string | null; expectedHomeDeviceId?: string | null };
        if (body.expectedHomeDeviceId !== undefined && sharedActor.homeDeviceId !== body.expectedHomeDeviceId) {
          throw rejection(409, 'HOME_DEVICE_CONFLICT', { homeDeviceId: sharedActor.homeDeviceId });
        }
        if (body.homeDeviceId !== undefined) sharedActor.homeDeviceId = body.homeDeviceId;
        actorRef().homeDeviceId = sharedActor.homeDeviceId;
        return { actor: { ...sharedActor } };
      }
      if (route === '/preferences') {
        if (method === 'POST') {
          const body = data as { key: string; expectedRevision: number; value: unknown };
          const cur = prefs.get(body.key);
          const nextRev = (cur?.revision ?? 0) + 1;
          prefs.set(body.key, { revision: nextRev, value: body.value });
          return { revision: nextRev };
        }
        return [...prefs.entries()].map(([key, entry]) => ({ key, revision: entry.revision, value: entry.value }));
      }
      if (route === '/conversations') return { id: ROOM };
      if (route.includes('/messages?')) return [];
      return {};
    };

    const aActor: CompanionRuntimeActor = { ...sharedActor };
    const bActor: CompanionRuntimeActor = { ...sharedActor };
    const aApi = fakeApi(sharedHandler(() => aActor));
    const bApi = fakeApi(sharedHandler(() => bActor));
    const aState = memoryState();
    const bState = memoryState();
    const bLocal = fakeLocal();
    const aHandlers = new Map<string, (...args: unknown[]) => unknown>();

    const runtimeA = startCompanionCloud({
      api: aApi.api, endpoint: 'https://chat.example', humanActorId: 'human', selfDeviceId: 'laptop', current: () => true,
      bots: () => (aState.state.isDemoted('bot_mia') ? [] : [{ botId: 'bot_mia', actorId: 'actor-1', name: 'Mia' }]),
      actors: () => [aActor],
      host: {
        homes: createCompanionHomeRegistry(),
        openState: () => aState.state,
        rowsAfter: async () => [],
        latestRows: async () => [],
        readValues: async () => [{ key: 'companion.profile.v1', value: localProfileOnA }],
        canonicalSession: async () => 'sess-a',
        deliverToCanonical: async () => ({ ok: true as const }),
        listDevices: async () => [device('desk', { name: 'Desk' })],
        receiveCompanionVersion: async () => COMPANION_CLOUD_VERSION,
      },
      initialKick: false,
    });
    registerCompanionCloudControl(
      { handle: (channel, fn) => { aHandlers.set(channel, fn); } },
      { caps: () => ({ companionCloud: COMPANION_CLOUD_VERSION }), control: () => runtimeA },
    );

    const runtimeB = startCompanionCloud({
      api: bApi.api, endpoint: 'https://chat.example', humanActorId: 'human', selfDeviceId: 'desk', current: () => true,
      bots: () => [],
      actors: () => [bActor],
      host: {
        homes: createCompanionHomeRegistry(),
        openState: () => bState.state,
        rowsAfter: async () => [],
        latestRows: async () => [],
        readValues: async () => [],
        canonicalSession: async () => null,
        deliverToCanonical: async () => ({ ok: true as const }),
        readDeviceDirectory: async () => ({
          stale: false,
          devices: [device('laptop', { name: 'Laptop', online }), device('desk', { isSelf: true, name: 'Desk' })],
        }),
        homeLink: {
          version: async () => (online ? COMPANION_CLOUD_VERSION : 0),
          homeStatus: async () => (online ? { kind: 'answered', version: COMPANION_CLOUD_VERSION } : { kind: 'unconfirmed' }),
          targets: async () => (online ? [{ deviceId: 'desk', name: 'Desk', online: true }] : []),
          handOver: async (_home, botId, target, options) => {
            const raw = await aHandlers.get(COMPANION_CLOUD_HAND_OVER_CHANNEL)!(undefined, botId, target, options);
            return parseCompanionCloudRemoteActionResult(raw) as CompanionCloudActionResult;
          },
        },
        materializer: bLocal.host,
      },
      initialKick: false,
    });

    try {
      const opened = await runtimeB.repairProfile('bot_mia', { action: 'read' });
      if (!opened.ok || !opened.draft) throw new Error('missing draft');

      // A comes back online and has a newer local profile edit that flush will upload as rev 2.
      online = true;
      localProfileOnA = updatedOnA;
      const saved = await runtimeB.repairProfile('bot_mia', {
        action: 'save',
        token: opened.draft.token,
        values: { identitySource: 'stale edit on B' },
      });
      expect(saved).toEqual({ ok: false, code: 'FAILED', profileRepairError: 'changed' });
      expect(sharedActor.homeDeviceId).toBe('laptop');
      expect(aState.state.isDemoted('bot_mia')).toBe(false);
      expect(aApi.calls.some(call => call.method === 'PATCH')).toBe(false);
      expect(bApi.calls.some(call => call.method === 'PATCH')).toBe(false);
      expect(bState.state.bot('bot_mia')?.profileCorrection).toBeUndefined();
      expect(prefs.get('companion.profile.v1')).toEqual({ revision: 2, value: updatedOnA });
    } finally {
      runtimeA.dispose();
      runtimeB.dispose();
    }
  });

  // #11999 review (zqchris, P1), unit tier: an older online home (< v6) cannot validate
  // profileCorrection during hand-over. B must not hand over or PATCH, keep the draft alive,
  // and return home_repair_required so the UI asks the owner to repair on A.
  it('tells the owner to repair on an older online home (< v6) and keeps B draft intact', async () => {
    const oversized = { ...MIA, soul: 'x'.repeat(12001) };
    const homeLink = {
      ...link(5),
      homeStatus: vi.fn(async (): Promise<CompanionHomeAnswer> => ({ kind: 'answered', version: 5 })),
      targets: vi.fn(async () => [{ deviceId: 'desk', name: 'Desk', online: true }]),
    };
    const t = setup({
      home: 'laptop',
      devices: [device('laptop', { name: 'Laptop' }), device('desk', { isSelf: true, name: 'Desk' })],
      homeLink,
      handler: (route) => {
        if (route === '/preferences') return [{ key: 'companion.profile.v1', revision: 1, value: oversized }];
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      },
    });
    const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
    if (!opened.ok || !opened.draft) throw new Error('missing draft');
    const saved = await t.runtime.repairProfile('bot_mia', {
      action: 'save',
      token: opened.draft.token,
      values: { identitySource: 'trimmed on B' },
    });
    expect(saved).toEqual({
      ok: false,
      code: 'HOME_OUTDATED',
      profileRepairError: 'home_repair_required',
      homeDeviceId: 'laptop',
      homeName: 'Laptop',
    });
    expect(homeLink.handOver).not.toHaveBeenCalled();
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    // Draft stays usable if A later upgrades or goes offline.
    homeLink.homeStatus.mockResolvedValue({ kind: 'unconfirmed' });
    expect(await t.runtime.repairProfile('bot_mia', {
      action: 'save',
      token: opened.draft.token,
      values: { identitySource: 'trimmed on B' },
    })).toEqual({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop', homeName: 'Laptop' });
  });

  // #11999 review (zqchris, P2), unit tier: persist pending profileCorrection before invoking
  // handOver so if A commits PATCH homeDeviceId = B and the hand-over reply is lost in transit
  // (whether /actors answers right away or only after connectivity recovers), B never drops the edit.
  it.each(['actors-reachable', 'actors-also-unreachable'] as const)(
    'retains and applies persisted profileCorrection when A commits hand-over but the reply is lost (%s)',
    async mode => {
      const oversized = { ...MIA, soul: 'x'.repeat(12001) };
      let serverHome: string | null = 'laptop';
      let actorsUnreachable = false;
      const homeLink = {
        ...link(COMPANION_CLOUD_VERSION),
        homeStatus: vi.fn(async (): Promise<CompanionHomeAnswer> => ({ kind: 'answered', version: COMPANION_CLOUD_VERSION })),
        targets: vi.fn(async () => [{ deviceId: 'desk', name: 'Desk', online: true }]),
        handOver: vi.fn(async (): Promise<CompanionCloudActionResult> => {
          // A commits ownership to desk, then the reply is lost on the wire.
          serverHome = 'desk';
          if (mode === 'actors-also-unreachable') actorsUnreachable = true;
          throw new Error('hand-over reply timed out');
        }),
      };
      const t = setup({
        home: 'laptop',
        devices: [device('laptop', { name: 'Laptop' }), device('desk', { isSelf: true, name: 'Desk' })],
        homeLink,
        readActors: async () => {
          if (actorsUnreachable) throw new Error('ECONNRESET');
          return [{ ...t.actors[0]!, homeDeviceId: serverHome }];
        },
        handler: (route) => {
          if (route === '/preferences') return [{ key: 'companion.profile.v1', revision: 1, value: oversized }];
          if (route === '/conversations') return { id: ROOM };
          if (route.includes('/messages?')) return [];
          return {};
        },
      });
      t.host.materializer!.backupProfileSource = vi.fn(async () => undefined);
      const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
      if (!opened.ok || !opened.draft) throw new Error('missing draft');

      const saved = await t.runtime.repairProfile('bot_mia', {
        action: 'save',
        token: opened.draft.token,
        values: { identitySource: 'trimmed on B' },
      });
      if (mode === 'actors-reachable') {
        expect(saved).toEqual({ ok: true, handedOver: true });
      } else {
        expect(saved.ok).toBe(false);
        actorsUnreachable = false;
      }
      // Persisted correction survived the lost reply even if a stale reconcile runs first.
      expect(t.state.bot('bot_mia')?.profileCorrection).toMatchObject({
        homeDeviceId: 'desk',
        values: { identitySource: 'trimmed on B' },
      });
      t.actors[0]!.homeDeviceId = 'desk';
      await t.runtime.reconcile([]);
      await vi.waitFor(() => expect(t.local.host.createProfile).toHaveBeenCalledWith(
        expect.objectContaining({ identitySource: 'trimmed on B' }),
        expect.anything(),
      ));
    },
  );

  // #11999 review (zqchris 2026-11-30, P1), unit tier: B's hand-over call times out while A is
  // still flushing, so B's immediate /actors read still observes home = A. Reading A once does not
  // prove A failed to commit; B must keep the bound correction so when A commits moments later, B
  // restores the companion with the owner's edits instead of stalling on the oversized original.
  it('keeps persisted profileCorrection when B times out and reads A first, then A commits hand-over later', async () => {
    const oversized = { ...MIA, soul: 'x'.repeat(12001) };
    let serverHome: string | null = 'laptop';
    const homeLink = {
      ...link(COMPANION_CLOUD_VERSION),
      homeStatus: vi.fn(async (): Promise<CompanionHomeAnswer> => ({ kind: 'answered', version: COMPANION_CLOUD_VERSION })),
      targets: vi.fn(async () => [{ deviceId: 'desk', name: 'Desk', online: true }]),
      // Times out BEFORE A has committed PATCH: serverHome is still 'laptop'.
      handOver: vi.fn(async (): Promise<CompanionCloudActionResult> => {
        throw new Error('INVOKE_TIMEOUT');
      }),
    };
    const t = setup({
      home: 'laptop',
      devices: [device('laptop', { name: 'Laptop' }), device('desk', { isSelf: true, name: 'Desk' })],
      homeLink,
      readActors: async () => [{ ...t.actors[0]!, homeDeviceId: serverHome }],
      handler: (route) => {
        if (route === '/preferences') return [{ key: 'companion.profile.v1', revision: 1, value: oversized }];
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      },
    });
    const backup = vi.fn(async () => undefined);
    t.host.materializer!.backupProfileSource = backup;
    const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
    if (!opened.ok || !opened.draft) throw new Error('missing draft');

    const saved = await t.runtime.repairProfile('bot_mia', {
      action: 'save',
      token: opened.draft.token,
      values: { identitySource: 'trimmed on B' },
    });
    expect(saved.ok).toBe(false);
    // Immediate /actors read saw A, but outcome is unknown: bound correction must remain on disk.
    expect(t.state.bot('bot_mia')?.profileCorrection).toMatchObject({
      homeDeviceId: 'desk',
      fromHomeDeviceId: 'laptop',
      values: { identitySource: 'trimmed on B' },
    });

    // Moments later A finishes flushing and commits ownership to desk.
    serverHome = 'desk';
    t.actors[0]!.homeDeviceId = 'desk';
    await t.runtime.reconcile([]);
    await vi.waitFor(() => expect(t.local.host.createProfile).toHaveBeenCalledWith(
      expect.objectContaining({ identitySource: 'trimmed on B' }),
      expect.anything(),
    ));
    expect(backup).toHaveBeenCalledOnce();
  });

  // #11999 review (zqchris 2026-11-30, P1), integration tier: connects A and B production runtimes.
  // A's PATCH commits ownership to B on the server, then A loses the PATCH response (and cannot read
  // /actors either) so A returns structured OFFLINE or FAILED to B. B must NOT clear its saved
  // correction on an unknown-outcome failure and must restore the companion with the edited profile.
  it.each([
    ['OFFLINE', true],
    ['FAILED', true],
    ['OFFLINE', false],
    ['FAILED', false],
  ] as const)(
    'retains and applies profileCorrection when A PATCH commits with lost reply and returns %s (bActorsReachable=%s)',
    async (failureCode, bActorsReachable) => {
      const oversized = { ...MIA, soul: 'x'.repeat(12001) };
      const sharedActor: CompanionRuntimeActor = { id: 'actor-1', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'laptop' };
      const prefs = new Map<string, { revision: number; value: unknown }>([
        ['companion.profile.v1', { revision: 1, value: oversized }],
      ]);
      const aActor: CompanionRuntimeActor = { ...sharedActor };
      const bActor: CompanionRuntimeActor = { ...sharedActor };
      let aPatchDropped = false;
      let bActorsTemporarilyDown = false;

      const aApi = fakeApi((route, method, data) => {
        if (route === '/actors') {
          if (aPatchDropped) throw new Error('ECONNRESET');
          return [{ ...sharedActor }];
        }
        if (route === '/actors/actor-1' && method === 'PATCH') {
          // Server commits ownership to desk, then the response to A is lost.
          sharedActor.homeDeviceId = (data as { homeDeviceId?: string | null }).homeDeviceId ?? null;
          aPatchDropped = true;
          throw failureCode === 'OFFLINE'
            ? Object.assign(new Error('network lost'), { code: 'ECONNRESET' })
            : rejection(400, 'BAD_RESPONSE');
        }
        if (route === '/preferences') {
          if (method === 'POST') {
            const body = data as { key: string; value: unknown };
            const nextRev = (prefs.get(body.key)?.revision ?? 0) + 1;
            prefs.set(body.key, { revision: nextRev, value: body.value });
            return { revision: nextRev };
          }
          return [...prefs.entries()].map(([key, entry]) => ({ key, revision: entry.revision, value: entry.value }));
        }
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      });

      const bApi = fakeApi((route) => {
        if (route === '/actors') {
          if (bActorsTemporarilyDown) throw new Error('ECONNRESET');
          return [{ ...sharedActor }];
        }
        if (route === '/preferences') {
          return [...prefs.entries()].map(([key, entry]) => ({ key, revision: entry.revision, value: entry.value }));
        }
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      });

      const aState = memoryState();
      const bState = memoryState();
      const bLocal = fakeLocal();
      const backup = vi.fn(async () => undefined);
      bLocal.host.backupProfileSource = backup;
      const aHandlers = new Map<string, (...args: unknown[]) => unknown>();

      const runtimeA = startCompanionCloud({
        api: aApi.api, endpoint: 'https://chat.example', humanActorId: 'human', selfDeviceId: 'laptop', current: () => true,
        bots: () => (aState.state.isDemoted('bot_mia') ? [] : [{ botId: 'bot_mia', actorId: 'actor-1', name: 'Mia' }]),
        actors: () => [aActor],
        host: {
          homes: createCompanionHomeRegistry(),
          openState: () => aState.state,
          rowsAfter: async () => [],
          latestRows: async () => [],
          readValues: async () => [{ key: 'companion.profile.v1', value: oversized }],
          canonicalSession: async () => 'sess-a',
          deliverToCanonical: async () => ({ ok: true as const }),
          listDevices: async () => [device('desk', { name: 'Desk' })],
          receiveCompanionVersion: async () => COMPANION_CLOUD_VERSION,
        },
        initialKick: false,
      });
      registerCompanionCloudControl(
        { handle: (channel, fn) => { aHandlers.set(channel, fn); } },
        { caps: () => ({ companionCloud: COMPANION_CLOUD_VERSION }), control: () => runtimeA },
      );

      let observedRemoteFailure: CompanionCloudActionResult | undefined;
      const runtimeB = startCompanionCloud({
        api: bApi.api, endpoint: 'https://chat.example', humanActorId: 'human', selfDeviceId: 'desk', current: () => true,
        bots: () => [],
        actors: () => [bActor],
        host: {
          homes: createCompanionHomeRegistry(),
          openState: () => bState.state,
          rowsAfter: async () => [],
          latestRows: async () => [],
          readValues: async () => [],
          canonicalSession: async () => null,
          deliverToCanonical: async () => ({ ok: true as const }),
          readDeviceDirectory: async () => ({
            stale: false,
            devices: [device('laptop', { name: 'Laptop', online: true }), device('desk', { isSelf: true, name: 'Desk' })],
          }),
          homeLink: {
            version: async () => COMPANION_CLOUD_VERSION,
            homeStatus: async () => ({ kind: 'answered', version: COMPANION_CLOUD_VERSION }),
            targets: async () => [{ deviceId: 'desk', name: 'Desk', online: true }],
            handOver: async (_home, botId, target, options) => {
              const raw = await aHandlers.get(COMPANION_CLOUD_HAND_OVER_CHANNEL)!(undefined, botId, target, options);
              const parsed = parseCompanionCloudRemoteActionResult(raw) as CompanionCloudActionResult;
              observedRemoteFailure = parsed;
              if (!bActorsReachable) bActorsTemporarilyDown = true;
              return parsed;
            },
          },
          materializer: bLocal.host,
        },
        initialKick: false,
      });

      try {
        const opened = await runtimeB.repairProfile('bot_mia', { action: 'read' });
        if (!opened.ok || !opened.draft) throw new Error('missing draft');

        const saved = await runtimeB.repairProfile('bot_mia', {
          action: 'save',
          token: opened.draft.token,
          values: { identitySource: 'trimmed on B' },
        });
        expect(observedRemoteFailure).toEqual({ ok: false, code: failureCode });
        expect(sharedActor.homeDeviceId).toBe('desk');
        if (bActorsReachable) {
          expect(saved).toEqual({ ok: true, handedOver: true });
        } else {
          expect(saved).toEqual({ ok: false, code: failureCode });
          bActorsTemporarilyDown = false;
        }
        expect(bState.state.bot('bot_mia')?.profileCorrection).toMatchObject({
          homeDeviceId: 'desk',
          values: { identitySource: 'trimmed on B' },
        });

        bActor.homeDeviceId = 'desk';
        await runtimeB.reconcile([]);
        await vi.waitFor(() => expect(bLocal.host.createProfile).toHaveBeenCalledWith(
          expect.objectContaining({ identitySource: 'trimmed on B' }),
          expect.anything(),
        ));
        expect(backup).toHaveBeenCalledOnce();
      } finally {
        runtimeA.dispose();
        runtimeB.dispose();
      }
    },
  );

  // #11999 review (zqchris 2026-11-30 #pullrequestreview-6106407446, P1), integration tier:
  // Attempt 1's hand-over is still flushing on A when B times out and reads home = A. A retry
  // (with either identical or modified text) then fails on A with TARGET_UNAVAILABLE before
  // Attempt 1 finishes. Attempt 2's pre-commit refusal must NOT delete Attempt 1's saved
  // correction; when Attempt 1 subsequently commits ownership to B, B must restore using it.
  it.each(['same-edit', 'modified-edit'] as const)(
    'preserves Attempt 1 saved profileCorrection when a %s retry is rejected with TARGET_UNAVAILABLE before Attempt 1 commits',
    async retryKind => {
      const oversized = { ...MIA, soul: 'x'.repeat(12001) };
      const sharedActor: CompanionRuntimeActor = { id: 'actor-1', kind: 'bot', externalId: 'bot_mia', name: 'Mia', avatar: null, homeDeviceId: 'laptop' };
      const prefs = new Map<string, { revision: number; value: unknown }>([
        ['companion.profile.v1', { revision: 1, value: oversized }],
      ]);
      const aActor: CompanionRuntimeActor = { ...sharedActor };
      const bActor: CompanionRuntimeActor = { ...sharedActor };

      const sharedHandler = (actorRef: () => CompanionRuntimeActor): ApiHandler => (route, method, data) => {
        if (route === '/actors') return [{ ...sharedActor }];
        if (route === '/actors/actor-1' && method === 'PATCH') {
          const body = data as { homeDeviceId?: string | null; expectedHomeDeviceId?: string | null };
          if (body.expectedHomeDeviceId !== undefined && sharedActor.homeDeviceId !== body.expectedHomeDeviceId) {
            throw rejection(409, 'HOME_DEVICE_CONFLICT', { homeDeviceId: sharedActor.homeDeviceId });
          }
          if (body.homeDeviceId !== undefined) sharedActor.homeDeviceId = body.homeDeviceId;
          actorRef().homeDeviceId = sharedActor.homeDeviceId;
          return { actor: { ...sharedActor } };
        }
        if (route === '/preferences') {
          if (method === 'POST') {
            const body = data as { key: string; value: unknown };
            const nextRev = (prefs.get(body.key)?.revision ?? 0) + 1;
            prefs.set(body.key, { revision: nextRev, value: body.value });
            return { revision: nextRev };
          }
          return [...prefs.entries()].map(([key, entry]) => ({ key, revision: entry.revision, value: entry.value }));
        }
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      };

      const aApi = fakeApi(sharedHandler(() => aActor));
      const bApi = fakeApi(sharedHandler(() => bActor));
      const aState = memoryState();
      const bState = memoryState();
      const bLocal = fakeLocal();
      const backup = vi.fn(async () => undefined);
      bLocal.host.backupProfileSource = backup;
      const aHandlers = new Map<string, (...args: unknown[]) => unknown>();

      let aCanSeeB = true;
      let flushEntered!: () => void;
      let releaseFlush!: () => void;
      const flushStarted = new Promise<void>(resolve => { flushEntered = resolve; });
      const flushGate = new Promise<void>(resolve => { releaseFlush = resolve; });
      let firstFlushRead = true;

      const runtimeA = startCompanionCloud({
        api: aApi.api, endpoint: 'https://chat.example', humanActorId: 'human', selfDeviceId: 'laptop', current: () => true,
        bots: () => (aState.state.isDemoted('bot_mia') ? [] : [{ botId: 'bot_mia', actorId: 'actor-1', name: 'Mia' }]),
        actors: () => [aActor],
        host: {
          homes: createCompanionHomeRegistry(),
          openState: () => aState.state,
          rowsAfter: async () => [],
          latestRows: async () => [],
          readValues: async () => {
            if (firstFlushRead) {
              firstFlushRead = false;
              flushEntered();
              await flushGate;
            }
            return [{ key: 'companion.profile.v1', value: oversized }];
          },
          canonicalSession: async () => 'sess-a',
          deliverToCanonical: async () => ({ ok: true as const }),
          listDevices: async () => (aCanSeeB ? [device('desk', { name: 'Desk' })] : []),
          receiveCompanionVersion: async () => (aCanSeeB ? COMPANION_CLOUD_VERSION : 0),
        },
        initialKick: false,
      });
      registerCompanionCloudControl(
        { handle: (channel, fn) => { aHandlers.set(channel, fn); } },
        { caps: () => ({ companionCloud: COMPANION_CLOUD_VERSION }), control: () => runtimeA },
      );

      let attempt = 0;
      let attempt1OnA: Promise<unknown> | undefined;
      const runtimeB = startCompanionCloud({
        api: bApi.api, endpoint: 'https://chat.example', humanActorId: 'human', selfDeviceId: 'desk', current: () => true,
        bots: () => [],
        actors: () => [bActor],
        host: {
          homes: createCompanionHomeRegistry(),
          openState: () => bState.state,
          rowsAfter: async () => [],
          latestRows: async () => [],
          readValues: async () => [],
          canonicalSession: async () => null,
          deliverToCanonical: async () => ({ ok: true as const }),
          readDeviceDirectory: async () => ({
            stale: false,
            devices: [device('laptop', { name: 'Laptop', online: true }), device('desk', { isSelf: true, name: 'Desk' })],
          }),
          homeLink: {
            version: async () => COMPANION_CLOUD_VERSION,
            homeStatus: async () => ({ kind: 'answered', version: COMPANION_CLOUD_VERSION }),
            targets: async () => [{ deviceId: 'desk', name: 'Desk', online: true }],
            handOver: async (_home, botId, target, options) => {
              attempt += 1;
              const call = Promise.resolve(aHandlers.get(COMPANION_CLOUD_HAND_OVER_CHANNEL)!(undefined, botId, target, options));
              if (attempt === 1) {
                attempt1OnA = call;
                await flushStarted;
                // B's device-link invoke times out while A is still flushing Attempt 1.
                throw new Error('INVOKE_TIMEOUT');
              }
              return parseCompanionCloudRemoteActionResult(await call) as CompanionCloudActionResult;
            },
          },
          materializer: bLocal.host,
        },
        initialKick: false,
      });

      try {
        const opened = await runtimeB.repairProfile('bot_mia', { action: 'read' });
        if (!opened.ok || !opened.draft) throw new Error('missing draft');

        // Attempt 1 times out while A is still flushing; B reads home = A and keeps 'first edit'.
        const firstSave = await runtimeB.repairProfile('bot_mia', {
          action: 'save',
          token: opened.draft.token,
          values: { identitySource: 'first edit' },
        });
        expect(firstSave.ok).toBe(false);
        expect(bState.state.bot('bot_mia')?.profileCorrection).toMatchObject({
          homeDeviceId: 'desk',
          fromHomeDeviceId: 'laptop',
          values: { identitySource: 'first edit' },
        });

        // Attempt 2 runs while A temporarily cannot reach B -> A immediately rejects TARGET_UNAVAILABLE.
        aCanSeeB = false;
        const secondSave = await runtimeB.repairProfile('bot_mia', {
          action: 'save',
          token: opened.draft.token,
          values: { identitySource: retryKind === 'same-edit' ? 'first edit' : 'second edit' },
        });
        expect(secondSave).toEqual({ ok: false, code: 'TARGET_UNAVAILABLE' });
        // Attempt 2's refusal must NOT delete Attempt 1's still-in-flight correction.
        expect(bState.state.bot('bot_mia')?.profileCorrection).toMatchObject({
          homeDeviceId: 'desk',
          fromHomeDeviceId: 'laptop',
          values: { identitySource: 'first edit' },
        });

        // Release Attempt 1's flush on A: A validates Attempt 1 and commits ownership to desk.
        releaseFlush();
        expect(parseCompanionCloudRemoteActionResult(await attempt1OnA)).toEqual({ ok: true });
        expect(sharedActor.homeDeviceId).toBe('desk');

        // B observes ownership = desk and restores Mia using Attempt 1's preserved correction.
        bActor.homeDeviceId = 'desk';
        await runtimeB.reconcile([]);
        await vi.waitFor(() => expect(bLocal.host.createProfile).toHaveBeenCalledWith(
          expect.objectContaining({ identitySource: 'first edit' }),
          expect.anything(),
        ));
        expect(backup).toHaveBeenCalledOnce();
      } finally {
        releaseFlush();
        runtimeA.dispose();
        runtimeB.dispose();
      }
    },
  );

  // #11999 review (zqchris 2026-11-30 #pullrequestreview-6106407446, P2), unit tier:
  // repairProfile must hold its per-bot repairing lock while awaiting /actors to reconcile an
  // unknown hand-over outcome (both thrown timeout and structured OFFLINE), rejecting concurrent
  // saves with BUSY and still releasing the lock right before refreshForeground once arrival confirms.
  it.each(['thrown-timeout', 'structured-offline'] as const)(
    'holds the repairing lock while awaiting /actors on unknown hand-over outcome (%s) and schedules arrival on confirm',
    async outcomeKind => {
      const oversized = { ...MIA, soul: 'x'.repeat(12001) };
      let actorsEntered!: () => void;
      let releaseActors!: (actors: CompanionRuntimeActor[]) => void;
      const actorsStarted = new Promise<void>(resolve => { actorsEntered = resolve; });
      const actorsGate = new Promise<CompanionRuntimeActor[]>(resolve => { releaseActors = resolve; });
      let suspendActors = false;
      let actorsSuspended = false;
      let refreshTriggeredAuto = false;

      const homeLink = {
        ...link(COMPANION_CLOUD_VERSION),
        homeStatus: vi.fn(async (): Promise<CompanionHomeAnswer> => ({ kind: 'answered', version: COMPANION_CLOUD_VERSION })),
        targets: vi.fn(async () => [{ deviceId: 'desk', name: 'Desk', online: true }]),
        handOver: vi.fn(async (): Promise<CompanionCloudActionResult> => {
          suspendActors = true;
          if (outcomeKind === 'thrown-timeout') throw new Error('INVOKE_TIMEOUT');
          return { ok: false, code: 'OFFLINE' };
        }),
      };

      const t = setup({
        home: 'laptop',
        devices: [device('laptop', { name: 'Laptop' }), device('desk', { isSelf: true, name: 'Desk' })],
        homeLink,
        readActors: async () => {
          if (suspendActors && !actorsSuspended) {
            actorsSuspended = true;
            actorsEntered();
            return actorsGate;
          }
          return t.actors.map(actor => ({ ...actor }));
        },
        refreshForeground: async () => {
          // Simulates desktop register.ts refreshing and reconciling immediately upon confirmation:
          // must not be blocked by the repairing lock once /actors confirmed home = desk.
          t.runtime.reconcile([]);
          refreshTriggeredAuto = true;
        },
        handler: (route) => {
          if (route === '/preferences') return [{ key: 'companion.profile.v1', revision: 1, value: oversized }];
          if (route === '/conversations') return { id: ROOM };
          if (route.includes('/messages?')) return [];
          return {};
        },
      });
      t.host.materializer!.backupProfileSource = vi.fn(async () => undefined);
      const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
      if (!opened.ok || !opened.draft) throw new Error('missing draft');

      const firstSave = t.runtime.repairProfile('bot_mia', {
        action: 'save',
        token: opened.draft.token,
        values: { identitySource: 'trimmed on B' },
      });
      await actorsStarted;

      // While firstSave is awaiting /actors, a concurrent save MUST be rejected with BUSY
      // and must not invoke handOver a second time or disturb the persisted correction.
      const concurrentSave = await t.runtime.repairProfile('bot_mia', {
        action: 'save',
        token: opened.draft.token,
        values: { identitySource: 'concurrent edit' },
      });
      expect(concurrentSave).toEqual({ ok: false, code: 'BUSY' });
      expect(homeLink.handOver).toHaveBeenCalledTimes(1);

      // Resolving /actors with home = desk confirms arrival, releases the lock before refreshForeground,
      // and triggers automatic materialization immediately.
      releaseActors([{ ...t.actors[0]!, homeDeviceId: 'desk' }]);
      expect(await firstSave).toEqual({ ok: true, handedOver: true });
      expect(refreshTriggeredAuto).toBe(true);
      await vi.waitFor(() => expect(t.local.host.createProfile).toHaveBeenCalledWith(
        expect.objectContaining({ identitySource: 'trimmed on B' }),
        expect.anything(),
      ));
    },
  );

  // #11999 review (zqchris 2026-11-30 04:06Z, P1), unit tier:
  // If reconcile replaces botId with a new actor while handOver for the old actor is still in flight,
  // a late pre-commit refusal (rollback or changed-clear) must never call state.update with the old
  // actorId and wipe the replacement actor's roomId, demoted flag, or synced prefs.
  it.each(['TARGET_UNAVAILABLE', 'changed'] as const)(
    'preserves replacement actor sync state when a late %s refusal arrives for the replaced actor',
    async refusalKind => {
      const oversized = { ...MIA, soul: 'x'.repeat(12001) };
      let handOverEntered!: () => void;
      let releaseHandOver!: (result: CompanionCloudActionResult) => void;
      const handOverStarted = new Promise<void>(resolve => { handOverEntered = resolve; });
      const handOverGate = new Promise<CompanionCloudActionResult>(resolve => { releaseHandOver = resolve; });

      const homeLink = {
        ...link(COMPANION_CLOUD_VERSION),
        homeStatus: vi.fn(async (): Promise<CompanionHomeAnswer> => ({ kind: 'answered', version: COMPANION_CLOUD_VERSION })),
        targets: vi.fn(async () => [{ deviceId: 'desk', name: 'Desk', online: true }]),
        handOver: vi.fn(async () => {
          handOverEntered();
          return handOverGate;
        }),
      };

      const t = setup({
        home: 'laptop',
        devices: [device('laptop', { name: 'Laptop' }), device('desk', { isSelf: true, name: 'Desk' })],
        homeLink,
        handler: (route) => {
          if (route === '/preferences') return [{ key: 'companion.profile.v1', revision: 1, value: oversized }];
          if (route === '/conversations') return { id: ROOM };
          if (route.includes('/messages?')) return [];
          return {};
        },
      });
      const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
      if (!opened.ok || !opened.draft) throw new Error('missing draft');

      const staleSave = t.runtime.repairProfile('bot_mia', {
        action: 'save',
        token: opened.draft.token,
        values: { identitySource: 'stale edit for old actor' },
      });
      await handOverStarted;

      // Replace bot_mia with a brand-new actor while the old hand-over is suspended.
      t.actors.splice(0, t.actors.length, {
        ...t.actors[0]!,
        id: 'actor_mia_replacement',
        homeDeviceId: 'laptop',
      });
      await t.runtime.reconcile([]);
      t.state.update('bot_mia', 'actor_mia_replacement', entry => {
        entry.roomId = 'room-replacement';
        entry.demoted = true;
        entry.prefs['companion.profile.v1'] = { hash: 'hash-replacement', revision: 9, local: true };
      });

      // Release the old hand-over with a late refusal.
      releaseHandOver(
        refusalKind === 'TARGET_UNAVAILABLE'
          ? { ok: false, code: 'TARGET_UNAVAILABLE' }
          : { ok: false, code: 'FAILED', profileRepairError: 'changed' },
      );

      expect(await staleSave).toEqual({ ok: false, code: 'FAILED', profileRepairError: 'changed' });
      expect(t.state.bot('bot_mia')).toEqual({
        actorId: 'actor_mia_replacement',
        roomId: 'room-replacement',
        demoted: true,
        prefs: {
          'companion.profile.v1': { hash: 'hash-replacement', revision: 9, local: true },
        },
      });
    },
  );

  // #11999 review (zqchris 2026-11-30 04:06Z, P2), unit tier:
  // When the initial /actors check after an unknown hand-over outcome still reads A, and A commits
  // right before refreshForeground runs (so reconcile sees B while the repair lock is still held),
  // repairProfile must recheck actor ownership after refreshForeground, release the lock, trigger
  // arrival recovery immediately without waiting for another refresh, and return handedOver: true.
  it.each(['thrown-timeout', 'structured-offline'] as const)(
    'triggers arrival immediately when initial /actors reads A and refreshForeground reads B (%s)',
    async outcomeKind => {
      const oversized = { ...MIA, soul: 'x'.repeat(12001) };
      let handOverSent = false;
      let refreshCalls = 0;

      const homeLink = {
        ...link(COMPANION_CLOUD_VERSION),
        homeStatus: vi.fn(async (): Promise<CompanionHomeAnswer> => ({ kind: 'answered', version: COMPANION_CLOUD_VERSION })),
        targets: vi.fn(async () => [{ deviceId: 'desk', name: 'Desk', online: true }]),
        handOver: vi.fn(async (): Promise<CompanionCloudActionResult> => {
          handOverSent = true;
          if (outcomeKind === 'thrown-timeout') throw new Error('INVOKE_TIMEOUT');
          return { ok: false, code: 'OFFLINE' };
        }),
      };

      const t = setup({
        home: 'laptop',
        devices: [device('laptop', { name: 'Laptop' }), device('desk', { isSelf: true, name: 'Desk' })],
        homeLink,
        readActors: async () => t.actors.map(actor => ({ ...actor })),
        refreshForeground: async () => {
          refreshCalls += 1;
          // A commits ownership to B between the initial /actors check (which read A) and
          // refreshForeground. reconcile runs while repairProfile still holds the lock.
          if (handOverSent) {
            t.actors[0]!.homeDeviceId = 'desk';
            await t.runtime.reconcile([]);
          }
        },
        handler: (route) => {
          if (route === '/preferences') return [{ key: 'companion.profile.v1', revision: 1, value: oversized }];
          if (route === '/conversations') return { id: ROOM };
          if (route.includes('/messages?')) return [];
          return {};
        },
      });
      t.host.materializer!.backupProfileSource = vi.fn(async () => undefined);
      const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
      if (!opened.ok || !opened.draft) throw new Error('missing draft');

      const saved = await t.runtime.repairProfile('bot_mia', {
        action: 'save',
        token: opened.draft.token,
        values: { identitySource: 'trimmed on B' },
      });
      expect(refreshCalls).toBe(1);
      expect(saved).toEqual({ ok: true, handedOver: true });
      // No extra reconcile or refresh is called: arrival recovery must already be running.
      await vi.waitFor(() => expect(t.local.host.createProfile).toHaveBeenCalledWith(
        expect.objectContaining({ identitySource: 'trimmed on B' }),
        expect.anything(),
      ));
    },
  );

  // #11999 review (zqchris 2026-11-30 05:01Z, P1), unit tier:
  // Remote profile repair hand-over must carry and verify the draft's actorId on A before busy
  // handling (stopTurn), flush, and ownership PATCH. If A already associated the same botId with
  // a replacement actor whose profile content and revision hash identically, A must refuse with
  // changed and never stop, flush, or move the replacement actor. An unbound v6 payload missing
  // actorId must also be rejected instead of falling back to the current actor.
  it('refuses remote profile repair hand-over when the same botId was replaced by another actor with an identical profile version', async () => {
    const oversized = { ...MIA, soul: 'x'.repeat(12001) };
    const oldActor: CompanionRuntimeActor = { id: 'actor-old', externalId: 'bot_mia', kind: 'bot', name: 'Mia', homeDeviceId: 'laptop', disabled: false };
    const replacementActor: CompanionRuntimeActor = { id: 'actor-replacement', externalId: 'bot_mia', kind: 'bot', name: 'Mia', homeDeviceId: 'laptop', disabled: false };
    const aActors = [replacementActor];
    const bActors = [oldActor];
    const aState = memoryState();
    const bState = memoryState();
    const bLocal = fakeLocal();
    let replacementBusy = true;
    const stopBotTurns = vi.fn(async () => { replacementBusy = false; });
    const readValues = vi.fn(async () => [{ key: 'companion.profile.v1', value: oversized }]);

    const cloudApi = (actorList: () => CompanionRuntimeActor[]) => fakeApi((route, method, data, actorId) => {
      if (route === '/actors') return actorList().map(actor => ({ ...actor }));
      if (route === '/preferences' && (!method || method === 'GET')) {
        // Both oldActor and replacementActor hold the exact same profile row & revision.
        return [{ key: 'companion.profile.v1', revision: 1, value: oversized }];
      }
      if (route.startsWith('/actors/') && method === 'PATCH') {
        const targetId = route.slice('/actors/'.length);
        const found = actorList().find(actor => actor.id === targetId);
        if (found) found.homeDeviceId = (data as { homeDeviceId?: string }).homeDeviceId ?? found.homeDeviceId;
        return { ok: true };
      }
      if (route === '/conversations') return { id: `${ROOM}:${actorId ?? 'none'}` };
      if (route.includes('/messages?')) return [];
      return {};
    });

    const aApi = cloudApi(() => aActors);
    const bApi = cloudApi(() => bActors);
    const aHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

    const runtimeA = startCompanionCloud({
      api: aApi.api, endpoint: 'https://chat.example', humanActorId: 'human', selfDeviceId: 'laptop', current: () => true,
      bots: () => [{ botId: 'bot_mia', actorId: replacementActor.id, name: 'Mia' }],
      actors: () => aActors,
      host: {
        homes: createCompanionHomeRegistry(),
        openState: () => aState.state,
        rowsAfter: async () => [],
        latestRows: async () => [],
        readValues,
        canonicalSession: async () => 'sess-a',
        deliverToCanonical: async () => ({ ok: true as const }),
        isBotBusy: async () => replacementBusy,
        stopBotTurns,
        listDevices: async () => [device('desk', { name: 'Desk' })],
        receiveCompanionVersion: async () => COMPANION_CLOUD_VERSION,
      },
      initialKick: false,
    });
    registerCompanionCloudControl(
      { handle: (channel, fn) => { aHandlers.set(channel, fn); } },
      { caps: () => ({ companionCloud: COMPANION_CLOUD_VERSION }), control: () => runtimeA },
    );

    const runtimeB = startCompanionCloud({
      api: bApi.api, endpoint: 'https://chat.example', humanActorId: 'human', selfDeviceId: 'desk', current: () => true,
      bots: () => [],
      actors: () => bActors,
      host: {
        homes: createCompanionHomeRegistry(),
        openState: () => bState.state,
        rowsAfter: async () => [],
        latestRows: async () => [],
        readValues: async () => [],
        canonicalSession: async () => null,
        deliverToCanonical: async () => ({ ok: true as const }),
        readDeviceDirectory: async () => ({
          stale: false,
          devices: [device('laptop', { name: 'Laptop', online: true }), device('desk', { isSelf: true, name: 'Desk' })],
        }),
        homeLink: {
          version: async () => COMPANION_CLOUD_VERSION,
          homeStatus: async () => ({ kind: 'answered', version: COMPANION_CLOUD_VERSION }),
          targets: async () => [{ deviceId: 'desk', name: 'Desk', online: true }],
          handOver: async (_home, botId, target, options) => {
            const raw = await aHandlers.get(COMPANION_CLOUD_HAND_OVER_CHANNEL)!(undefined, botId, target, options);
            return parseCompanionCloudRemoteActionResult(raw) as CompanionCloudActionResult;
          },
        },
        materializer: bLocal.host,
      },
      initialKick: false,
    });

    try {
      const opened = await runtimeB.repairProfile('bot_mia', { action: 'read' });
      if (!opened.ok || !opened.draft) throw new Error('missing draft');

      // B submits repair for oldActor with whenBusy: 'stop', while A already holds replacementActor
      // with an identical profile row & revision. A must refuse before stopTurn, flush, and PATCH.
      const saved = await runtimeB.repairProfile('bot_mia', {
        action: 'save',
        token: opened.draft.token,
        values: { identitySource: 'trimmed on B' },
        whenBusy: 'stop',
        busyHomeDeviceId: 'laptop',
      });
      expect(saved).toEqual({ ok: false, code: 'FAILED', profileRepairError: 'changed' });
      expect(replacementActor.homeDeviceId).toBe('laptop');
      expect(stopBotTurns).not.toHaveBeenCalled();
      expect(readValues).not.toHaveBeenCalled();
      expect(aApi.calls.some(call => call.method === 'PATCH')).toBe(false);
      expect(bApi.calls.some(call => call.method === 'PATCH')).toBe(false);

      // Unbound v6 wire payload without actorId must also be rejected instead of targeting replacementActor.
      const unboundRaw = await aHandlers.get(COMPANION_CLOUD_HAND_OVER_CHANNEL)!(
        undefined,
        'bot_mia',
        'desk',
        { whenBusy: 'stop', profileCorrection: { version: 'any-version', values: { identitySource: 'trimmed on B' } } },
      );
      expect(parseCompanionCloudRemoteActionResult(unboundRaw)).toEqual({
        ok: false,
        code: 'FAILED',
        profileRepairError: 'changed',
      });
      expect(replacementActor.homeDeviceId).toBe('laptop');
      expect(stopBotTurns).not.toHaveBeenCalled();
      expect(aApi.calls.some(call => call.method === 'PATCH')).toBe(false);
    } finally {
      runtimeA.dispose();
      runtimeB.dispose();
    }
  });

  // #11999 review (zqchris 2026-11-30 05:01Z, P2), unit tier:
  // A repair lock held by an old actor must not block auto-arrival of a replacement actor for the
  // same botId on this device, and the old actor's correction must never apply to the replacement.
  it('allows a replacement actor arriving on this device to restore immediately without being blocked by an old actor repair lock', async () => {
    const oversized = { ...MIA, soul: 'x'.repeat(12001) };
    const replacementProfile = { ...MIA, soul: 'replacement companion soul' };
    let handOverEntered!: () => void;
    let releaseHandOver!: (result: CompanionCloudActionResult) => void;
    const handOverStarted = new Promise<void>(resolve => { handOverEntered = resolve; });
    const handOverGate = new Promise<CompanionCloudActionResult>(resolve => { releaseHandOver = resolve; });

    const homeLink = {
      ...link(COMPANION_CLOUD_VERSION),
      homeStatus: vi.fn(async (): Promise<CompanionHomeAnswer> => ({ kind: 'answered', version: COMPANION_CLOUD_VERSION })),
      targets: vi.fn(async () => [{ deviceId: 'desk', name: 'Desk', online: true }]),
      handOver: vi.fn(async () => {
        handOverEntered();
        return handOverGate;
      }),
    };

    const t = setup({
      home: 'laptop',
      devices: [device('laptop', { name: 'Laptop' }), device('desk', { isSelf: true, name: 'Desk' })],
      homeLink,
      handler: (route, _method, _data, actorId) => {
        if (route === '/preferences') {
          if (actorId === 'actor_mia_replacement') {
            return [{ key: 'companion.profile.v1', revision: 1, value: replacementProfile }];
          }
          return [{ key: 'companion.profile.v1', revision: 1, value: oversized }];
        }
        if (route === '/conversations') return { id: `${ROOM}:${actorId ?? 'old'}` };
        if (route.includes('/messages?')) return [];
        return {};
      },
    });
    const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
    if (!opened.ok || !opened.draft) throw new Error('missing draft');

    const staleSave = t.runtime.repairProfile('bot_mia', {
      action: 'save',
      token: opened.draft.token,
      values: { identitySource: 'stale edit for old actor' },
    });
    await handOverStarted;

    // A replacement actor for the same botId arrives directly on B (desk) with no local copy.
    t.actors.splice(0, t.actors.length, {
      ...t.actors[0]!,
      id: 'actor_mia_replacement',
      homeDeviceId: 'desk',
    });
    await t.runtime.reconcile([]);

    // Replacement actor restores immediately without waiting for staleSave or an extra refresh,
    // and never receives the old actor's profile correction.
    await vi.waitFor(() => expect(t.local.host.createProfile).toHaveBeenCalledWith(
      expect.objectContaining({ identitySource: 'replacement companion soul' }),
      expect.anything(),
    ));

    releaseHandOver({ ok: false, code: 'TARGET_UNAVAILABLE' });
    expect(await staleSave).toEqual({ ok: false, code: 'FAILED', profileRepairError: 'changed' });
    expect(t.state.bot('bot_mia')?.actorId).toBe('actor_mia_replacement');
    expect(t.state.bot('bot_mia')?.profileCorrection).toBeUndefined();
  });

  // #11999 review (zqchris 2026-11-30 05:01Z, P2), unit tier:
  // When an existing local copy already exists (and sync state has no mirror/prefsSeeded), a DB
  // rejection from readProfile during post-refresh arrival confirmation must not be treated as a
  // missing local copy: it must neither demote/hide the copy nor schedule recovery.
  it('does not hide an existing local copy or start recovery when post-refresh readProfile fails', async () => {
    const oversized = { ...MIA, soul: 'x'.repeat(12001) };
    let handOverSent = false;
    let failLocalRead = false;

    const homeLink = {
      ...link(COMPANION_CLOUD_VERSION),
      homeStatus: vi.fn(async (): Promise<CompanionHomeAnswer> => ({ kind: 'answered', version: COMPANION_CLOUD_VERSION })),
      targets: vi.fn(async () => [{ deviceId: 'desk', name: 'Desk', online: true }]),
      handOver: vi.fn(async (): Promise<CompanionCloudActionResult> => {
        handOverSent = true;
        throw new Error('INVOKE_TIMEOUT');
      }),
    };

    const t = setup({
      home: 'laptop',
      devices: [device('laptop', { name: 'Laptop' }), device('desk', { isSelf: true, name: 'Desk' })],
      homeLink,
      readActors: async () => t.actors.map(actor => ({ ...actor })),
      refreshForeground: async () => {
        if (handOverSent) {
          t.actors[0]!.homeDeviceId = 'desk';
          // Normal reconcile sees the existing local profile and skips missing-copy recovery.
          await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
          failLocalRead = true;
        }
      },
      handler: (route) => {
        if (route === '/preferences') return [{ key: 'companion.profile.v1', revision: 1, value: oversized }];
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      },
    });
    t.local.host.readProfile = vi.fn(async () => {
      if (failLocalRead) throw new Error('SQLITE_BUSY');
      return { status: 'active' as const, displayName: 'Mia', description: 'hi' };
    });

    const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
    if (!opened.ok || !opened.draft) throw new Error('missing draft');

    const saved = await t.runtime.repairProfile('bot_mia', {
      action: 'save',
      token: opened.draft.token,
      values: { identitySource: 'trimmed on B' },
    });
    expect(saved).toEqual({ ok: true, handedOver: true });
    // Wait a tick to ensure no background scheduleAuto hid or materialized the existing copy.
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    expect(t.state.isDemoted('bot_mia')).toBe(false);
    expect(t.local.host.createProfile).not.toHaveBeenCalled();
    expect(t.local.host.updateProfile).not.toHaveBeenCalled();
  });

  // #11999 review (zqchris 2026-11-30 06:10Z, P1), unit tier:
  // If botId is rebound to a replacement actor while home A is awaiting an asynchronous busy check
  // (either in settleBusy before stopBotTurns or in handOver before flush), A must recheck the
  // expected repair actorId and abort with changed without stopping turns on or flushing the new actor.
  it.each(['during-settleBusy-read', 'during-handOver-turnActive'] as const)(
    'does not stop turns or flush a replacement actor when actor binding changes %s',
    async switchPoint => {
      const oversized = { ...MIA, soul: 'x'.repeat(12001) };
      const oldActor: CompanionRuntimeActor = { id: 'actor-old', externalId: 'bot_mia', kind: 'bot', name: 'Mia', homeDeviceId: 'laptop', disabled: false };
      const replacementActor: CompanionRuntimeActor = { id: 'actor-replacement', externalId: 'bot_mia', kind: 'bot', name: 'Mia', homeDeviceId: 'laptop', disabled: false };
      const aActors: CompanionRuntimeActor[] = [oldActor];
      const aBots = [{ botId: 'bot_mia', actorId: oldActor.id, name: 'Mia' }];
      const aState = memoryState();
      const stopBotTurns = vi.fn(async () => undefined);
      const readValues = vi.fn(async () => [{ key: 'companion.profile.v1', value: oversized }]);

      let busyEntered!: () => void;
      let releaseBusy!: (busy: boolean) => void;
      const busyStarted = new Promise<void>(resolve => { busyEntered = resolve; });
      const busyGate = new Promise<boolean>(resolve => { releaseBusy = resolve; });
      let busyCalls = 0;

      const aApi = fakeApi((route, method) => {
        if (route === '/actors') return aActors.map(actor => ({ ...actor }));
        if (route === '/preferences' && (!method || method === 'GET')) {
          return [{ key: 'companion.profile.v1', revision: 1, value: oversized }];
        }
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return { ok: true };
      });

      const runtimeA = startCompanionCloud({
        api: aApi.api, endpoint: 'https://chat.example', humanActorId: 'human', selfDeviceId: 'laptop', current: () => true,
        bots: () => aBots,
        actors: () => aActors,
        host: {
          homes: createCompanionHomeRegistry(),
          openState: () => aState.state,
          rowsAfter: async () => [],
          latestRows: async () => [],
          readValues,
          canonicalSession: async () => 'sess-a',
          deliverToCanonical: async () => ({ ok: true as const }),
          isBotBusy: async () => {
            busyCalls += 1;
            if (switchPoint === 'during-settleBusy-read' && busyCalls === 1) {
              busyEntered();
              return busyGate;
            }
            if (switchPoint === 'during-handOver-turnActive' && busyCalls === 2) {
              busyEntered();
              return busyGate;
            }
            return false;
          },
          stopBotTurns,
          listDevices: async () => [device('desk', { name: 'Desk' })],
          receiveCompanionVersion: async () => COMPANION_CLOUD_VERSION,
        },
        initialKick: false,
      });

      try {
        const pending = runtimeA.transfer('bot_mia', 'desk', {
          whenBusy: 'stop',
          profileCorrection: { actorId: oldActor.id, version: 'v1', values: { identitySource: 'trimmed on B' } },
        });
        await busyStarted;

        // Replace bot_mia on A while the async busy check is suspended.
        aActors.splice(0, aActors.length, replacementActor);
        aBots.splice(0, aBots.length, { botId: 'bot_mia', actorId: replacementActor.id, name: 'Mia' });
        releaseBusy(switchPoint === 'during-settleBusy-read');

        expect(await pending).toEqual({ ok: false, code: 'FAILED', profileRepairError: 'changed' });
        expect(stopBotTurns).not.toHaveBeenCalled();
        expect(readValues).not.toHaveBeenCalled();
        expect(aApi.calls.some(call => call.method === 'PATCH')).toBe(false);
        expect(replacementActor.homeDeviceId).toBe('laptop');
      } finally {
        runtimeA.dispose();
      }
    },
  );

  // #11999 review (zqchris 2026-11-30 06:10Z, P1), unit tier:
  // When A's hand-over PATCH for an old actor is delayed and reconcile replaces botId with a new
  // actor (with its own local sync state) before the PATCH response returns, the late success must
  // still report { ok: true } for the old actor's cloud commit without overwriting or demoting the
  // replacement actor's local sync state.
  it('preserves replacement actor local sync state and visibility when a delayed hand-over PATCH succeeds on A', async () => {
    const oldActor: CompanionRuntimeActor = { id: 'actor-old', externalId: 'bot_mia', kind: 'bot', name: 'Mia', homeDeviceId: 'laptop', disabled: false };
    const replacementActor: CompanionRuntimeActor = { id: 'actor-replacement', externalId: 'bot_mia', kind: 'bot', name: 'Mia', homeDeviceId: 'laptop', disabled: false };
    const aActors: CompanionRuntimeActor[] = [oldActor];
    const aState = memoryState();

    let patchEntered!: () => void;
    let releasePatch!: () => void;
    const patchStarted = new Promise<void>(resolve => { patchEntered = resolve; });
    const patchGate = new Promise<void>(resolve => { releasePatch = resolve; });

    const aApi = fakeApi(async (route, method) => {
      if (route === '/actors') return aActors.map(actor => ({ ...actor }));
      if (route === `/actors/${oldActor.id}` && method === 'PATCH') {
        patchEntered();
        await patchGate;
        return { ok: true };
      }
      if (route === '/preferences' && (!method || method === 'GET')) {
        return [{ key: 'companion.profile.v1', revision: 1, value: MIA }];
      }
      if (route === '/conversations') return { id: ROOM };
      if (route.includes('/messages?')) return [];
      return {};
    });

    const runtimeA = startCompanionCloud({
      api: aApi.api, endpoint: 'https://chat.example', humanActorId: 'human', selfDeviceId: 'laptop', current: () => true,
      bots: () => [{ botId: 'bot_mia', actorId: aActors[0]!.id, name: 'Mia' }],
      actors: () => aActors,
      host: {
        homes: createCompanionHomeRegistry(),
        openState: () => aState.state,
        rowsAfter: async () => [],
        latestRows: async () => [],
        readValues: async () => [{ key: 'companion.profile.v1', value: MIA }],
        canonicalSession: async () => 'sess-a',
        deliverToCanonical: async () => ({ ok: true as const }),
        listDevices: async () => [device('desk', { name: 'Desk' })],
        receiveCompanionVersion: async () => COMPANION_CLOUD_VERSION,
      },
      initialKick: false,
    });

    try {
      const pending = runtimeA.transfer('bot_mia', 'desk');
      await patchStarted;

      // Replace bot_mia with replacementActor and populate its active local sync record before PATCH returns.
      aActors.splice(0, aActors.length, replacementActor);
      await runtimeA.reconcile([]);
      aState.state.update('bot_mia', replacementActor.id, entry => {
        entry.roomId = 'room-replacement';
        entry.prefs['companion.profile.v1'] = { hash: 'hash-replacement', revision: 5, local: true };
      });

      releasePatch();
      expect(await pending).toEqual({ ok: true });
      expect(oldActor.homeDeviceId).toBe('desk');
      expect(aState.state.isDemoted('bot_mia')).toBe(false);
      expect(aState.state.bot('bot_mia')).toEqual({
        actorId: replacementActor.id,
        roomId: 'room-replacement',
        prefs: {
          'companion.profile.v1': { hash: 'hash-replacement', revision: 5, local: true },
        },
      });
    } finally {
      runtimeA.dispose();
    }
  });

  // #11999 review (zqchris 2026-11-30 06:53Z, P1), unit tier:
  // Once flush has started for a profile-repair hand-over, if botId rebinds to a replacement actor
  // while mirror room creation, uploader readValues, or preference upload is in flight, the late
  // response must never overwrite the replacement actor's local sync state or upload replacement
  // values into the old actor.
  it.each([
    'during-mirror-room-create',
    'during-uploader-readValues',
    'during-uploader-preference-write',
  ] as const)(
    'preserves replacement actor sync state and blocks old-actor writes when botId rebinds %s',
    async rebindPoint => {
      const oversized = { ...MIA, soul: 'x'.repeat(12001) };
      const oldActor: CompanionRuntimeActor = { id: 'actor-old', externalId: 'bot_mia', kind: 'bot', name: 'Mia', homeDeviceId: 'laptop', disabled: false };
      const replacementActor: CompanionRuntimeActor = { id: 'actor-replacement', externalId: 'bot_mia', kind: 'bot', name: 'Mia', homeDeviceId: 'laptop', disabled: false };
      const aActors: CompanionRuntimeActor[] = [oldActor];
      const aBots = [{ botId: 'bot_mia', actorId: oldActor.id, name: 'Mia' }];
      const aState = memoryState();

      let pauseEntered!: () => void;
      let releasePause!: () => void;
      const pauseStarted = new Promise<void>(resolve => { pauseEntered = resolve; });
      const pauseGate = new Promise<void>(resolve => { releasePause = resolve; });
      let pausedOnce = false;
      const prefWritesToOldActor: Array<{ key: string; value: unknown }> = [];

      const aApi = fakeApi(async (route, method, data, actorId) => {
        if (route === '/actors') return aActors.map(actor => ({ ...actor }));
        if (route === '/conversations' && method === 'POST') {
          if (rebindPoint === 'during-mirror-room-create' && !pausedOnce) {
            pausedOnce = true;
            pauseEntered();
            await pauseGate;
          }
          return { id: 'room-old' };
        }
        if (route === '/preferences' && method === 'POST') {
          const payload = data as { key: string; value: unknown };
          if (actorId === oldActor.id) prefWritesToOldActor.push({ key: payload.key, value: payload.value });
          if (rebindPoint === 'during-uploader-preference-write' && !pausedOnce) {
            pausedOnce = true;
            pauseEntered();
            await pauseGate;
          }
          return { revision: 2 };
        }
        if (route === '/preferences' && (!method || method === 'GET')) {
          return [{ key: 'companion.profile.v1', revision: 1, value: oversized }];
        }
        if (route.includes('/messages?')) return [];
        return { ok: true };
      });

      let localValues: CompanionPreferenceValue[] = [
        { key: 'companion.profile.v1', value: oversized },
        { key: 'companion.memory.v1:note.md', value: { content: 'old actor memory' } },
      ];

      const runtimeA = startCompanionCloud({
        api: aApi.api, endpoint: 'https://chat.example', humanActorId: 'human', selfDeviceId: 'laptop', current: () => true,
        bots: () => aBots,
        actors: () => aActors,
        host: {
          homes: createCompanionHomeRegistry(),
          openState: () => aState.state,
          rowsAfter: async () => [],
          latestRows: async () => [],
          readValues: async (_botId, scope) => {
            if (scope === 'skills') return [];
            if (rebindPoint === 'during-uploader-readValues' && !pausedOnce) {
              pausedOnce = true;
              pauseEntered();
              await pauseGate;
            }
            return localValues;
          },
          canonicalSession: async () => 'sess-a',
          deliverToCanonical: async () => ({ ok: true as const }),
          listDevices: async () => [device('desk', { name: 'Desk' })],
          receiveCompanionVersion: async () => COMPANION_CLOUD_VERSION,
        },
        initialKick: false,
      });

      try {
        const pending = runtimeA.transfer('bot_mia', 'desk', {
          profileCorrection: { actorId: oldActor.id, version: 'v1', values: { identitySource: 'trimmed on B' } },
        });
        await pauseStarted;

        // Rebind bot_mia to replacementActor and write replacementActor's active local sync state & values.
        aActors.splice(0, aActors.length, replacementActor);
        aBots.splice(0, aBots.length, { botId: 'bot_mia', actorId: replacementActor.id, name: 'Mia' });
        localValues = [
          { key: 'companion.profile.v1', value: { ...MIA, soul: 'replacement soul' } },
          { key: 'companion.memory.v1:replacement.md', value: { content: 'replacement secret memory' } },
        ];
        aState.state.update('bot_mia', replacementActor.id, entry => {
          entry.roomId = 'room-replacement';
          entry.mirror = { sessionId: 'sess-replacement', createdAt: 999, id: 'm-replacement' };
          entry.prefs['companion.profile.v1'] = { hash: 'hash-replacement', revision: 7, local: true };
          entry.prefsSeeded = true;
        });

        releasePause();
        expect(await pending).toEqual({ ok: false, code: 'FAILED', profileRepairError: 'changed' });
        expect(aApi.calls.some(call => call.method === 'PATCH')).toBe(false);
        expect(replacementActor.homeDeviceId).toBe('laptop');
        // Replacement actor's room, mirror cursor, and synced preferences must stay intact.
        expect(aState.state.bot('bot_mia')).toEqual({
          actorId: replacementActor.id,
          roomId: 'room-replacement',
          mirror: { sessionId: 'sess-replacement', createdAt: 999, id: 'm-replacement' },
          prefs: {
            'companion.profile.v1': { hash: 'hash-replacement', revision: 7, local: true },
          },
          prefsSeeded: true,
        });
        // Replacement values read after rebind must never be written into oldActor.
        expect(prefWritesToOldActor.some(write => write.key === 'companion.memory.v1:replacement.md')).toBe(false);
        if (rebindPoint === 'during-uploader-readValues') {
          expect(prefWritesToOldActor).toEqual([]);
        }
      } finally {
        runtimeA.dispose();
      }
    },
  );

  // #11999 review (zqchris, P1), unit tier: while chatServerMediaCore is paused reading a skill
  // file or mirrored conversation attachment, rebinding botId to a replacement actor must abort
  // before POST /conversations/:roomId/media, PUT, or /complete so the old room never gains media.
  it.each(['skill-file-read', 'conversation-attachment-read'] as const)(
    'aborts media upload before creating media in old room when botId rebinds during %s',
    async rebindMode => {
      const oldActor: CompanionRuntimeActor = { id: 'actor-old', kind: 'bot', externalId: 'bot_mia', name: 'Mia', homeDeviceId: 'laptop' };
      const replacementActor: CompanionRuntimeActor = { id: 'actor-replacement', kind: 'bot', externalId: 'bot_mia', name: 'Mia', homeDeviceId: 'laptop' };
      const aActors: CompanionRuntimeActor[] = [oldActor];
      const aBots = [{ botId: 'bot_mia', actorId: oldActor.id, name: 'Mia' }];
      const aState = memoryState();
      aState.state.update('bot_mia', oldActor.id, entry => {
        entry.roomId = 'room-old';
        entry.mirror = { sessionId: 'sess-old', createdAt: 1, id: 'm0' };
      });

      const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-media-rebind-'));
      const skillFilePath = path.join(tmpDir, 'helper.txt');
      await fsp.writeFile(skillFilePath, 'old skill file bytes');

      let releaseRead!: () => void;
      const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
      let notifyReadStarted!: () => void;
      const readStarted = new Promise<void>(resolve => { notifyReadStarted = resolve; });

      const originalReadFile = fsp.readFile.bind(fsp);
      const readFileSpy = rebindMode === 'skill-file-read'
        ? vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: Parameters<typeof fsp.readFile>) => {
            if (args[0] === skillFilePath) {
              notifyReadStarted();
              await readGate;
            }
            return originalReadFile(...args);
          }) as typeof fsp.readFile)
        : null;

      const oldRoomMediaPosts: string[] = [];
      const fetchCalls: string[] = [];
      const aApi = fakeApi((route, method) => {
        if (route.startsWith('/conversations/room-old/media') && method === 'POST') {
          oldRoomMediaPosts.push(route);
          if (route === '/conversations/room-old/media') return { id: 'media-leaked', uploadUrl: 'https://upload.example/leaked' };
          return { ok: true };
        }
        if (route === '/preferences' && (!method || method === 'GET')) {
          return [{ key: 'companion.profile.v1', revision: 1, value: MIA }];
        }
        return { ok: true };
      });

      const mediaCore = createChatMediaCore({
        fetch: async url => {
          fetchCalls.push(url);
          return new Response(null, { status: 200 });
        },
        readMedia: async url => {
          if (rebindMode === 'conversation-attachment-read' && url === 'cindy-media://blobs/att.png') {
            notifyReadStarted();
            await readGate;
          }
          return { buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]) };
        },
        supportedMime: () => true,
        cacheGeneration: () => 0,
        captureCacheValidity: () => () => undefined,
        isTransientGetTransportReset: () => false,
        persistentImageCache: () => null,
      }, aApi.api, () => true, 'https://chat.example');

      const runtimeA = startCompanionCloud({
        api: aApi.api, endpoint: 'https://chat.example', humanActorId: 'human', selfDeviceId: 'laptop', current: () => true,
        bots: () => aBots,
        actors: () => aActors,
        media: { upload: mediaCore.upload, download: mediaCore.download },
        host: {
          homes: createCompanionHomeRegistry(),
          openState: () => aState.state,
          canonicalSession: async () => (rebindMode === 'conversation-attachment-read' ? 'sess-old' : null),
          rowsAfter: async (_sessionId, after) => (rebindMode === 'conversation-attachment-read' && after.id === 'm0'
            ? [{
                id: 'm1',
                clientId: 'user-1',
                role: 'user',
                content: JSON.stringify({
                  text: 'photo',
                  images: [{ url: 'cindy-media://blobs/att.png', mimeType: 'image/png', originalName: 'att.png', size: 4 }],
                }),
                agentMeta: null,
                createdAt: 2,
              }]
            : []),
          latestRows: async () => [],
          readValues: async (_botId, scope) => {
            if (scope === 'skills') return [];
            if (rebindMode === 'skill-file-read') {
              return [
                { key: 'companion.profile.v1', value: MIA },
                {
                  key: 'companion.skill-files.v1:demo',
                  value: null,
                  localFiles: [{ path: 'helper.txt', absolutePath: skillFilePath, size: 20, sha256: 'a'.repeat(64) }],
                },
              ];
            }
            return [{ key: 'companion.profile.v1', value: MIA }];
          },
          isBotBusy: async () => false,
          stopBotTurns: async () => undefined,
          deliverToCanonical: async () => ({ ok: true as const }),
          receiveCompanionVersion: async () => 6,
          listDevices: async () => [device('laptop', { isSelf: true }), device('desk')],
        },
        initialKick: false,
      });

      try {
        const pending = runtimeA.transfer('bot_mia', 'desk', {
          profileCorrection: { actorId: oldActor.id, version: 'v1', values: { identitySource: 'trimmed on B' } },
        });
        await readStarted;

        // Rebind bot_mia to replacementActor and overwrite the file with replacement content while read is paused.
        aActors.splice(0, aActors.length, replacementActor);
        aBots.splice(0, aBots.length, { botId: 'bot_mia', actorId: replacementActor.id, name: 'Mia' });
        await fsp.writeFile(skillFilePath, 'replacement secret bytes');
        aState.state.update('bot_mia', replacementActor.id, entry => {
          entry.roomId = 'room-replacement';
          entry.mirror = { sessionId: 'sess-replacement', createdAt: 999, id: 'm-replacement' };
          entry.prefs['companion.profile.v1'] = { hash: 'hash-replacement', revision: 7, local: true };
          entry.prefsSeeded = true;
        });

        releaseRead();
        expect(await pending).toEqual({ ok: false, code: 'FAILED', profileRepairError: 'changed' });
        expect(oldRoomMediaPosts).toEqual([]);
        expect(fetchCalls).toEqual([]);
        expect(aApi.calls.some(call => call.method === 'PATCH')).toBe(false);
        expect(aState.state.bot('bot_mia')).toEqual({
          actorId: replacementActor.id,
          roomId: 'room-replacement',
          mirror: { sessionId: 'sess-replacement', createdAt: 999, id: 'm-replacement' },
          prefs: {
            'companion.profile.v1': { hash: 'hash-replacement', revision: 7, local: true },
          },
          prefsSeeded: true,
        });
      } finally {
        readFileSpy?.mockRestore();
        runtimeA.dispose();
        await fsp.rm(tmpDir, { recursive: true, force: true });
      }
    },
  );

  // #11999 review (zqchris, P1), unit tier: when A cannot be confirmed on remote profile repair
  // save, keep the repair draft alive, write no ownership PATCH, and require bound force confirmation.
  it('holds remote profile repair save when A is unconfirmed and only takes over with bound force', async () => {
    const oversized = { ...MIA, soul: 'x'.repeat(12001) };
    const homeLink = {
      ...link(2),
      homeStatus: vi.fn(async (): Promise<CompanionHomeAnswer> => ({ kind: 'unconfirmed' })),
    };
    const t = setup({
      home: 'laptop',
      devices: [device('laptop', { name: 'Laptop' }), device('desk', { isSelf: true, name: 'Desk' })],
      homeLink,
      handler: (route) => {
        if (route === '/preferences') return [{ key: 'companion.profile.v1', revision: 1, value: oversized }];
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      },
    });
    t.host.materializer!.backupProfileSource = vi.fn(async () => undefined);
    const opened = await t.runtime.repairProfile('bot_mia', { action: 'read' });
    if (!opened.ok || !opened.draft) throw new Error('missing draft');

    // Ordinary save while A is unconfirmed: returns HOME_UNRESPONSIVE, writes no PATCH, keeps draft.
    const unconfirmed = await t.runtime.repairProfile('bot_mia', {
      action: 'save',
      token: opened.draft.token,
      values: { identitySource: 'trimmed on B' },
    });
    expect(unconfirmed).toEqual({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop', homeName: 'Laptop' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);

    // Wrong forceHomeDeviceId is refused without writing ownership.
    const wrongHome = await t.runtime.repairProfile('bot_mia', {
      action: 'save',
      token: opened.draft.token,
      values: { identitySource: 'trimmed on B' },
      force: true,
      forceHomeDeviceId: 'other',
    });
    expect(wrongHome).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'laptop', homeName: 'Laptop' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);

    // Bound force for the same home takes over with CAS and applies the edited profile.
    const forced = await t.runtime.repairProfile('bot_mia', {
      action: 'save',
      token: opened.draft.token,
      values: { identitySource: 'trimmed on B' },
      force: true,
      forceHomeDeviceId: 'laptop',
    });
    expect(forced).toEqual({ ok: true });
    expect(t.calls.find(call => call.method === 'PATCH')).toMatchObject({
      data: { homeDeviceId: 'desk', expectedHomeDeviceId: 'laptop' },
    });
    expect(t.local.host.createProfile).toHaveBeenCalledWith(
      expect.objectContaining({ identitySource: 'trimmed on B' }),
      expect.anything(),
    );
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

  // cloud-companions.md §3.1 (2026-11-21): a home listed online that does not answer in time is not
  // «offline». Before, the 5 s probe answered 0 and the move silently became a forced take-over.
  it('never takes over a home listed online that does not answer, unless the owner forces it', async () => {
    const homeLink = { ...link(2), homeStatus: vi.fn(async (): Promise<CompanionHomeAnswer> => ({ kind: 'unconfirmed' })) };
    const t = setup({ home: 'laptop', devices: [device('laptop'), device('desk', { isSelf: true, name: 'Desk' })], homeLink });
    expect(await t.runtime.homeChoices('bot_mia')).toEqual({ homeDeviceId: 'laptop', homeName: 'laptop', mode: 'takeOver', reason: 'HOME_UNRESPONSIVE',
      targets: [{ deviceId: 'desk', name: 'Desk', online: true, isSelf: true }] });
    // Chosen from a menu read while the home still answered (here or another computer): not moved, not taken over.
    expect(await t.runtime.switchHome('bot_mia', 'desk')).toEqual({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop', homeName: 'laptop' });
    expect(await t.runtime.switchHome('bot_mia', 'tablet', { force: true, forceHomeDeviceId: 'laptop' })).toEqual({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop', homeName: 'laptop' });
    // A force without the home it was confirmed for does not count.
    expect(await t.runtime.switchHome('bot_mia', 'desk', { force: true })).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'laptop', homeName: 'laptop' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(await t.runtime.switchHome('bot_mia', 'desk', { force: true, forceHomeDeviceId: 'laptop' })).toEqual({ ok: true });
    expect(t.calls.find(call => call.method === 'PATCH')).toMatchObject({ data: { homeDeviceId: 'desk', expectedHomeDeviceId: 'laptop' } });
    expect(homeLink.handOver).not.toHaveBeenCalled();
  });

  // One probe call as device-link really ends it: resolved with the home's reply to this request, or
  // thrown (by this computer, a middle layer or the transport). It runs through the real probe adapter.
  type ProbeStep = InvokeResultPayload | Error;
  const answer = (version: number): ProbeStep => ({ ok: true, result: { companionCloud: version } });
  const refused = (code: string, message = ''): ProbeStep => ({ ok: false, error: { code: code as DeviceLinkErrorCode, message } });
  const OLDER_CINDY = "channel 'maker:companion-cloud:caps' not allowed remotely";
  const thrown = (code?: DeviceLinkErrorCode): ProbeStep => (code ? new DeviceLinkError(code, 'thrown before any reply') : new Error('caps probe timed out'));
  const scripted = (steps: readonly ProbeStep[], asked: number[] = []) => (timeoutMs: number) => {
    const step = steps[asked.push(timeoutMs) - 1]!;
    return companionHomeProbe(async () => { if (step instanceof Error) throw step; return step; })(timeoutMs);
  };

  // Allow-list (#11999 review): only a version the home declared, or one of its known explicit refusals,
  // is confirmed; everything else is retried once with a longer wait and then stays unconfirmed.
  it.each([
    ['answers on the longer retry', [thrown(), answer(4)], 4, [8_000, 15_000]],
    ['link still connecting, then answers', [thrown('NOT_CONNECTED'), answer(2)], 2, [8_000, 15_000]],
    ['an older Cindy without the channel', [refused('CHANNEL_NOT_ALLOWED', OLDER_CINDY)], 'older-cindy', [8_000]],
    // The same code from the routing layer, or without the dispatcher's own answer, proves nothing (zqchris, 11-25).
    ['refused by the routing layer with the same code', [refused('CHANNEL_NOT_ALLOWED', 'Encrypted transport required'), refused('CHANNEL_NOT_ALLOWED')], 'HOME_UNRESPONSIVE', [8_000, 15_000]],
    ['answering that same-account control is off', [refused('REMOTE_DISABLED', 'remote control disabled')], 'control-off', [8_000]],
    ['answering that access to it was revoked', [refused('ACCESS_REVOKED', 'access revoked by target device')], 'access-revoked', [8_000]],
    // Thrown without the home's reply to this request — this computer's cached control-off state, the relay,
    // a closed link — never counts as its refusal (#11999 review, zqchris 11-25 17:36Z).
    ['control off only as this computer or the relay last knew it', [thrown('REMOTE_DISABLED'), thrown('REMOTE_DISABLED')], 'HOME_UNRESPONSIVE', [8_000, 15_000]],
    ['access revoked only as a closed link or session said', [thrown('ACCESS_REVOKED'), answer(4)], 4, [8_000, 15_000]],
    // Also the local offline gate and Agent-Net cancelling queued calls on a dropped session (Greptile P1).
    ['reported offline while listed online', [thrown('DEVICE_OFFLINE'), answer(4)], 4, [8_000, 15_000]],
    ["blocked by this computer's own transport policy", [thrown('CHANNEL_NOT_ALLOWED'), thrown('CHANNEL_NOT_ALLOWED')], 'HOME_UNRESPONSIVE', [8_000, 15_000]],
    ['failing with an error that has no code', [new Error('socket hang up'), new Error('socket hang up')], 'HOME_UNRESPONSIVE', [8_000, 15_000]],
    ['answering an unknown or new code', [refused('SOME_NEW_CODE'), thrown('ANOTHER_NEW_CODE' as DeviceLinkErrorCode)], 'HOME_UNRESPONSIVE', [8_000, 15_000]],
    ['answering without a version', [answer(0), answer(0)], 'HOME_UNRESPONSIVE', [8_000, 15_000]],
    ['still silent after the longer wait', [thrown(), thrown('DEVICE_UNRESPONSIVE' as DeviceLinkErrorCode)], 'HOME_UNRESPONSIVE', [8_000, 15_000]],
  ] as const)('reads the home version when it is %s', async (_, steps, expected, waits) => {
    const asked: number[] = [];
    const result = await askCompanionHome(scripted(steps, asked));
    expect(result).toEqual(expected === 'HOME_UNRESPONSIVE' ? { kind: 'unconfirmed' }
      : typeof expected === 'string' ? { from: 'peer', kind: 'refused', refusal: expected } : { kind: 'answered', version: expected });
    expect(asked).toEqual(waits);
  });

  // #11999 review (zqchris): a local transport failure is not the home's refusal. An error without a
  // `[CODE]` prefix, or an unknown / new code, must not move the home without the owner forcing it.
  it.each([
    ['an error without a code', [new Error('socket hang up'), new Error('socket hang up')]],
    ['an unknown code in the message', [new Error('[SOME_NEW_CODE] x'), new Error('[SOME_NEW_CODE] x')]],
    ['control off as this computer last cached it', [thrown('REMOTE_DISABLED'), thrown('REMOTE_DISABLED')]],
    ['an unknown code from the home', [refused('SOME_NEW_CODE'), refused('SOME_NEW_CODE')]],
    ['a new code thrown locally', [thrown('ANOTHER_NEW_CODE' as DeviceLinkErrorCode), thrown('ANOTHER_NEW_CODE' as DeviceLinkErrorCode)]],
    ['a timeout', [thrown(), thrown()]],
    ["this computer's own transport policy", [thrown('CHANNEL_NOT_ALLOWED'), thrown('CHANNEL_NOT_ALLOWED')]],
    ['an answer without a version', [answer(0), answer(0)]],
  ] as const)('writes no main computer change when the probe fails with %s', async (_, steps) => {
    const homeLink = { ...link(2), homeStatus: vi.fn(() => askCompanionHome(scripted(steps))) };
    const t = setup({ home: 'laptop', devices: [device('laptop'), device('desk', { isSelf: true, name: 'Desk' })], homeLink });
    expect(await t.runtime.switchHome('bot_mia', 'desk')).toEqual({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop', homeName: 'laptop' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(homeLink.handOver).not.toHaveBeenCalled();
  });

  // #11999 review (zqchris, 11-25): a force confirmed for home A must not take over home C when the home
  // changes between the force and the missing-profile confirmations (C also listed online, not answering).
  it('applies a confirmed force only to the home it was confirmed for', async () => {
    const homeLink = { ...link(2), homeStatus: vi.fn(async (): Promise<CompanionHomeAnswer> => ({ kind: 'unconfirmed' })) };
    const t = setup({ home: 'laptop', homeLink,
      devices: [device('laptop'), device('carbon'), device('desk', { isSelf: true, name: 'Desk' })],
      handler: (route, method) => {
        if (route === '/preferences' && method === 'GET') return [];
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        return {};
      } });
    const forcedForLaptop = { force: true, forceHomeDeviceId: 'laptop' };
    expect(await t.runtime.switchHome('bot_mia', 'desk', forcedForLaptop)).toEqual({ ok: false, code: 'PROFILE_SNAPSHOT_MISSING' });
    // Before the owner accepts the missing-profile confirmation, the home moves to another computer.
    t.actors[0]!.homeDeviceId = 'carbon';
    expect(await t.runtime.switchHome('bot_mia', 'desk', { ...forcedForLaptop, allowMissingProfile: true }))
      .toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'carbon', homeName: 'carbon' });
    // The final write is bound too: a take-over expecting the confirmed home refuses another one.
    expect(await t.runtime.takeOver('bot_mia', { allowMissingProfile: true, expectedHomeDeviceId: 'laptop' }))
      .toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'carbon' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    // Unchanged home: the same confirmation goes through, compared against the confirmed home.
    t.actors[0]!.homeDeviceId = 'laptop';
    expect(await t.runtime.switchHome('bot_mia', 'desk', { ...forcedForLaptop, allowMissingProfile: true })).toEqual({ ok: true });
    expect(t.calls.find(call => call.method === 'PATCH')).toMatchObject({ data: { homeDeviceId: 'desk', expectedHomeDeviceId: 'laptop' } });
  });

  // How long a home is asked (cloud-companions.md §3.1, author self-review 11-25): every decision that could
  // move it without the owner's force asks in full (8 s, then 15 s); only a move the owner confirmed forcing
  // past this very home asks once for 5 s. The home is asked through the real probe adapter on fake timers.
  const askedHome = (invoke: () => Promise<InvokeResultPayload>) => {
    const waits: number[] = [];
    const homeLink = { ...link(2), homeStatus: vi.fn((_id: string, mode: CompanionHomeProbeMode) =>
      askCompanionHome(timeoutMs => { waits.push(timeoutMs); return companionHomeProbe(invoke)(timeoutMs); }, mode)) };
    return { waits, homeLink };
  };
  const silent = () => new Promise<InvokeResultPayload>(() => {});
  const settledAfter = async <T,>(promise: Promise<T>, ms: number) => {
    let settled = false;
    void promise.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(ms);
    return settled;
  };
  const forcedForLaptop = { force: true, forceHomeDeviceId: 'laptop' };

  it('asks a home the owner forced past once, briefly, then takes it over as forced', async () => {
    vi.useFakeTimers();
    try {
      const invoke = vi.fn(silent);
      const { waits, homeLink } = askedHome(invoke);
      const t = setup({ home: 'laptop', homeLink, directory: async () => ({ devices: [device('laptop'), hereRow] }) });
      const moving = t.runtime.switchHome('bot_mia', 'desk', forcedForLaptop);
      expect(await settledAfter(moving, 4_999)).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await moving).toEqual({ ok: true });
      expect(waits).toEqual([5_000]);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(t.calls.find(call => call.method === 'PATCH')).toMatchObject({ data: { homeDeviceId: 'desk', expectedHomeDeviceId: 'laptop' } });
      expect(homeLink.handOver).not.toHaveBeenCalled();
    } finally { runtime?.dispose(); runtime = undefined; vi.useRealTimers(); }
  });

  it('lets a home that answers the brief check hand over itself instead of being forced', async () => {
    vi.useFakeTimers();
    try {
      const { waits, homeLink } = askedHome(async () => ({ ok: true, result: { companionCloud: COMPANION_CLOUD_VERSION } }));
      const t = setup({ home: 'laptop', homeLink, directory: async () => ({ devices: [device('laptop'), hereRow] }) });
      expect(await t.runtime.switchHome('bot_mia', 'desk', forcedForLaptop)).toEqual({ ok: true });
      expect(waits).toEqual([5_000]);
      expect(homeLink.handOver).toHaveBeenCalledWith('laptop', 'bot_mia', 'desk', forcedForLaptop);
      expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    } finally { runtime?.dispose(); runtime = undefined; vi.useRealTimers(); }
  });

  // Without a valid force for this very home (and for this computer), the check is never shortened:
  // a shorter wait there would be «timeout means take over» again.
  it.each([
    ['an ordinary confirmation', 'desk', undefined, 'HOME_UNRESPONSIVE'],
    ['the missing-profile confirmation without a force', 'desk', { allowMissingProfile: true }, 'HOME_UNRESPONSIVE'],
    ['the busy confirmation', 'desk', { whenBusy: 'wait' as const }, 'HOME_UNRESPONSIVE'],
    ['a force for another computer than this one', 'tablet', forcedForLaptop, 'HOME_UNRESPONSIVE'],
    ['a force without the home it was confirmed for', 'desk', { force: true }, 'HOME_CONFLICT'],
    ['a force confirmed for an earlier home', 'desk', { force: true, forceHomeDeviceId: 'carbon' }, 'HOME_CONFLICT'],
  ] as const)('asks a silent home in full on %s, and writes nothing', async (_, target, options, code) => {
    vi.useFakeTimers();
    try {
      const invoke = vi.fn(silent);
      const { waits, homeLink } = askedHome(invoke);
      const t = setup({ home: 'laptop', homeLink, directory: async () => ({ devices: [device('laptop'), hereRow] }) });
      const moving = t.runtime.switchHome('bot_mia', target, options);
      expect(await settledAfter(moving, 22_999)).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await moving).toMatchObject({ ok: false, code, homeDeviceId: 'laptop' });
      expect(waits).toEqual([8_000, 15_000]);
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    } finally { runtime?.dispose(); runtime = undefined; vi.useRealTimers(); }
  });

  // Overlapping checks of one home share the call in flight (the menu and the 近况 popover, a menu opened
  // again); a finished answer is never reused: the confirmation right after asks the home again.
  it('shares a home check in flight but asks again for every later decision', async () => {
    const invoke = vi.fn(async (): Promise<InvokeResultPayload> => ({ ok: true, result: { companionCloud: COMPANION_CLOUD_VERSION } }));
    const { homeLink } = askedHome(invoke);
    const t = setup({ home: 'laptop', homeLink, directory: async () => ({ devices: [device('laptop'), hereRow] }) });
    const [menu, popover] = await Promise.all([t.runtime.homeChoices('bot_mia'), t.runtime.homeChoices('bot_mia')]);
    expect(menu).toEqual(popover);
    expect(menu.mode).toBe('remote');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(await t.runtime.switchHome('bot_mia', 'desk')).toEqual({ ok: true });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  // A full and a brief check of one home never share: the forced confirmation does not wait out the
  // full check in flight, and its brief «unconfirmed» does not end the full check early.
  it('keeps a full check and a forced brief check of one home apart', async () => {
    vi.useFakeTimers();
    try {
      const invoke = vi.fn(silent);
      const { homeLink } = askedHome(invoke);
      const t = setup({ home: 'laptop', homeLink, directory: async () => ({ devices: [device('laptop'), hereRow] }) });
      const menu = t.runtime.homeChoices('bot_mia');
      const forced = t.runtime.switchHome('bot_mia', 'desk', forcedForLaptop);
      expect(await settledAfter(forced, 5_000)).toBe(true);
      expect(await forced).toEqual({ ok: true });
      expect(await settledAfter(menu, 17_999)).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await menu).toMatchObject({ mode: 'takeOver', reason: 'HOME_UNRESPONSIVE' });
      expect(invoke).toHaveBeenCalledTimes(3);
    } finally { runtime?.dispose(); runtime = undefined; vi.useRealTimers(); }
  });

  it('never shares a check, or its answer, between two homes', async () => {
    const answers = new Map<string, CompanionHomeAnswer>([['laptop', { kind: 'unconfirmed' }], ['carbon', { kind: 'answered', version: 4 }]]);
    const status = vi.fn(async (deviceId: string) => answers.get(deviceId)!);
    const check = coalesceHomeStatus(status);
    const [laptop, carbon] = await Promise.all([check('laptop', 'full'), check('carbon', 'full')]);
    expect(status.mock.calls).toEqual([['laptop', 'full'], ['carbon', 'full']]);
    expect([laptop, carbon]).toEqual([{ kind: 'unconfirmed' }, { kind: 'answered', version: 4 }]);
  });

  // #11999 review (zqchris, 11-25): an ordinary take-over is bound to the home its decision saw too. The home
  // changes to C (online, never probed) while the devices are read and A is reported offline: no take-over.
  it('does not take over a home that changed while the devices were read', async () => {
    const t = setup({ home: 'laptop', devices: [device('laptop', { online: false }), device('carbon'), device('desk', { isSelf: true, name: 'Desk' })],
      homeLink: link(2) });
    const readDirectory = t.host.readDeviceDirectory!;
    t.host.readDeviceDirectory = async () => { t.actors[0]!.homeDeviceId = 'carbon'; return readDirectory(); };
    expect(await t.runtime.switchHome('bot_mia', 'desk')).toEqual({ ok: false, code: 'HOME_CONFLICT', homeDeviceId: 'carbon' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  // #11999 review (zqchris, 11-25): every read of a home decision keeps its failure and how far it can be
  // trusted. A directory that failed, timed out, is stale (it marks rows offline), is partial or does not
  // list the home confirms nothing: the home is asked by its id. Without its explicit answer or a force,
  // no home change is written; with its answer, it hands over itself.
  const hereRow = device('desk', { isSelf: true, name: 'Desk' });
  it.each([
    ['the directory read throws', async (): Promise<CompanionDeviceDirectory> => { throw new Error('[DEVICE_LINK_NOT_CONNECTED] directory'); }],
    ['the directory read times out', async (): Promise<CompanionDeviceDirectory> => { throw Object.assign(new Error('directory read timed out'), { name: 'TimeoutError' }); }],
    ['a partial directory misses the home', async (): Promise<CompanionDeviceDirectory> => ({ devices: [hereRow], partial: true })],
    ['a stale directory marks the home offline', async (): Promise<CompanionDeviceDirectory> => ({ devices: [device('laptop', { online: false }), hereRow], stale: true })],
    // A partial read is merged over the last complete one: an old offline row may survive (zqchris, 11-25).
    ['a partial directory keeps an old offline row', async (): Promise<CompanionDeviceDirectory> => ({ devices: [device('laptop', { online: false }), hereRow], partial: true })],
    ['a fresh directory does not list the home', async (): Promise<CompanionDeviceDirectory> => ({ devices: [hereRow] })],
    ['there is no directory', null],
  ] as const)('asks the home itself when %s, and writes nothing without its answer or a force', async (_, directory) => {
    const unconfirmed = setup({ home: 'laptop', directory, homeLink: { ...link(2), homeStatus: vi.fn(async (): Promise<CompanionHomeAnswer> => ({ kind: 'unconfirmed' })) } });
    expect(await unconfirmed.runtime.switchHome('bot_mia', 'desk')).toMatchObject({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop' });
    expect(unconfirmed.calls.some(call => call.method === 'PATCH')).toBe(false);
    const homeLink = link(2);
    const answering = setup({ home: 'laptop', directory, homeLink });
    expect(await answering.runtime.switchHome('bot_mia', 'desk')).toEqual({ ok: true });
    expect(homeLink.handOver).toHaveBeenCalledWith('laptop', 'bot_mia', 'desk', undefined);
    expect(answering.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  // The maintainer's scenario: the menu read normally and offered a normal hand-over by A; at confirm time
  // the directory request fails. Before, it became an empty directory, A was «not listed», and A was taken over.
  it('does not take over A when the directory fails at confirm time after a normal menu', async () => {
    let failing = false;
    const homeLink = { ...link(2), homeStatus: vi.fn(async (): Promise<CompanionHomeAnswer> => ({ kind: 'answered', version: 2 })) };
    const t = setup({ home: 'laptop', homeLink, directory: async () => {
      if (failing) throw new Error('directory read timed out');
      return { devices: [device('laptop'), hereRow] };
    } });
    expect((await t.runtime.homeChoices('bot_mia')).mode).toBe('remote');
    failing = true;
    // A still answers: it hands over itself (its own busy check and sync); nothing is written here.
    expect(await t.runtime.switchHome('bot_mia', 'desk')).toEqual({ ok: true });
    expect(homeLink.handOver).toHaveBeenCalledWith('laptop', 'bot_mia', 'desk', undefined);
    // A stops answering as well: unconfirmed, still nothing written without the owner's force.
    homeLink.homeStatus.mockResolvedValue({ kind: 'unconfirmed' });
    expect(await t.runtime.switchHome('bot_mia', 'desk')).toMatchObject({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  it('treats a home check that rejects as unconfirmed, not as a refusal', async () => {
    const t = setup({ home: 'laptop', directory: async () => ({ devices: [device('laptop'), hereRow] }),
      homeLink: { ...link(2), homeStatus: vi.fn(async (): Promise<CompanionHomeAnswer> => { throw new Error('probe crashed'); }) } });
    expect(await t.runtime.switchHome('bot_mia', 'desk')).toMatchObject({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  // The probe adapter on the answers as device-link really shapes them (#11999 review, zqchris 11-25): only the
  // home dispatcher's own «not allowed remotely» for this channel means an older Cindy. The same code from the
  // routing layer (`Encrypted transport required`), another gate, a local transport policy or a handler error
  // is not a refusal: no main computer change is written without the owner's force.
  it.each([
    ['refused by the routing layer (encrypted transport required)', 'unconfirmed',
      async (): Promise<InvokeResultPayload> => ({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'Encrypted transport required' } })],
    ['refused by another gate with the same code', 'unconfirmed',
      async (): Promise<InvokeResultPayload> => ({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: "channel 'maker:companion-cloud:caps' not allowed" } })],
    ["blocked by this computer's transport policy", 'unconfirmed',
      async (): Promise<InvokeResultPayload> => { throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'Untrusted transport mode'); }],
    ['failing in its handler', 'unconfirmed',
      async (): Promise<InvokeResultPayload> => ({ ok: false, error: { code: 'IPC_ERROR', message: '[CHANNEL_NOT_ALLOWED] handler failed' } })],
    ['an older Cindy without the channel', 'refused',
      async (): Promise<InvokeResultPayload> => ({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: OLDER_CINDY } })],
    ['answering that same-account control is off', 'refused',
      async (): Promise<InvokeResultPayload> => ({ ok: false, error: { code: 'REMOTE_DISABLED', message: 'remote control disabled' } })],
    ['answering that access to it was revoked', 'refused',
      async (): Promise<InvokeResultPayload> => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'Remote control is no longer allowed' } })],
    ['control off only in this computer\'s cache (thrown before sending)', 'unconfirmed',
      async (): Promise<InvokeResultPayload> => { throw new DeviceLinkError('REMOTE_DISABLED', 'remote control is disabled by the target'); }],
    ['access revoked only by a link closed earlier (thrown)', 'unconfirmed',
      async (): Promise<InvokeResultPayload> => { throw new DeviceLinkError('ACCESS_REVOKED', 'access revoked by target device'); }],
    ['answering its version', 'answered',
      async (): Promise<InvokeResultPayload> => ({ ok: true, result: { companionCloud: COMPANION_CLOUD_VERSION } })],
  ] as const)('reads the real probe answer when the home is %s', async (_, expected, invoke) => {
    const homeLink = { ...link(2), homeStatus: vi.fn(() => askCompanionHome(companionHomeProbe(invoke))) };
    const t = setup({ home: 'laptop', devices: [device('laptop'), hereRow], homeLink });
    const result = await t.runtime.switchHome('bot_mia', 'desk');
    const patch = t.calls.find(call => call.method === 'PATCH');
    if (expected === 'unconfirmed') {
      expect(result).toMatchObject({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop' });
      expect(patch).toBeUndefined();
    } else if (expected === 'refused') {
      expect(result).toEqual({ ok: true });
      expect(patch).toMatchObject({ data: { homeDeviceId: 'desk', expectedHomeDeviceId: 'laptop' } });
    } else {
      expect(result).toEqual({ ok: true });
      expect(homeLink.handOver).toHaveBeenCalledWith('laptop', 'bot_mia', 'desk', undefined);
      expect(patch).toBeUndefined();
    }
  });

  // Source of an answer (#11999 review, zqchris 11-25 17:36Z): only the home's reply to this very request
  // may decide. Every code device-link can throw is thrown without such a reply — before the request is
  // written (cached control-off, local policy, link not ready, breaker, offline gate, admission), by a
  // middle layer (relay-error, Agent-Net transport) or after it without an answer (timeout, closed link):
  // through the real probe adapter none of them moves the home without the owner's force. A new code
  // added to DeviceLinkErrorCode must be listed here (type-checked).
  const THROWN_BY = {
    DEVICE_OFFLINE: 'relay-error / offline gate / Agent-Net session cancel',
    REMOTE_DISABLED: 'cached control-off (DeviceLinkClient, Agent-Net) / relay-error',
    VERSION_MISMATCH: 'relay-error', PAYLOAD_TOO_LARGE: 'relay-error / Agent-Net send', RATE_LIMITED: 'relay-error',
    BAD_REQUEST: 'relay-error', INTERNAL: 'relay-error',
    CHANNEL_NOT_ALLOWED: 'local transport policy (untrusted transport mode)',
    ACCESS_REVOKED: 'closed link (revoked) / Agent-Net UNAUTHORIZED / local share scope',
    INVOKE_TIMEOUT: 'no reply after the write', PEER_RESET: 'transport reset after the write',
    LINK_NOT_OPEN: 'no link or session / closed while waiting', NOT_CONNECTED: 'relay not connected / waiting for it',
    BACKPRESSURE: 'admission expired before any socket write',
    NOT_FOUND: 'never for this channel (exact read of a message)',
    MEDIA_FETCH_FAILED: 'never for this channel', VOICE_TRANSCRIBE_FAILED: 'never for this channel',
    VOICE_CREDENTIAL_SYNC_FAILED: 'never for this channel', VOICE_CREDENTIAL_SYNC_REMOVED: 'never for this channel',
    VOICE_DICTIONARY_LEARNING_FAILED: 'never for this channel', VOICE_DICTIONARY_GET_FAILED: 'never for this channel',
  } satisfies Record<DeviceLinkErrorCode, string>;
  // Desktop's breaker code, not (yet) in the shared union.
  const thrownBy: Record<string, string> = { ...THROWN_BY, DEVICE_UNRESPONSIVE: 'local breaker (desktop)' };
  const thrownWithoutReply: Array<[string, () => Error]> = [
    ...Object.keys(thrownBy).map((code): [string, () => Error] =>
      [`${code} (${thrownBy[code]})`, () => Object.assign(new DeviceLinkError(code as DeviceLinkErrorCode, 'thrown'), { inFlight: code === 'INVOKE_TIMEOUT' })]),
    ...['[DEVICE_LINK_STANDBY] owned by another instance', '[DEVICE_LINK_CONTROL_DISABLED] device control is disabled locally',
      '[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized', 'FILE_PEER_CANCELLED']
      .map((message): [string, () => Error] => [message, () => new Error(message)]),
  ];
  it.each(thrownWithoutReply)('never takes the home over when the probe throws %s', async (_, error) => {
    const invoke = vi.fn(async (): Promise<InvokeResultPayload> => { throw error(); });
    const homeLink = { ...link(2), homeStatus: vi.fn(() => askCompanionHome(companionHomeProbe(invoke))) };
    const t = setup({ home: 'laptop', homeLink, directory: async () => ({ devices: [device('laptop'), hereRow] }) });
    expect(await t.runtime.switchHome('bot_mia', 'desk')).toEqual({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop', homeName: 'laptop' });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(homeLink.handOver).not.toHaveBeenCalled();
  });

  // #11999 review (zqchris 11-25 18:40Z): a reply's code is untrusted text (inbound validation only checks
  // it is a string). A code named like an inherited object property is still an unknown code: retried,
  // then unconfirmed, nothing written.
  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'])('never takes the home over on a reply with the code %s', async code => {
    const invoke = vi.fn(async (): Promise<InvokeResultPayload> => ({ ok: false, error: { code: code as DeviceLinkErrorCode, message: '' } }));
    const homeLink = { ...link(2), homeStatus: vi.fn(() => askCompanionHome(companionHomeProbe(invoke))) };
    const t = setup({ home: 'laptop', homeLink, directory: async () => ({ devices: [device('laptop'), hereRow] }) });
    expect(await t.runtime.switchHome('bot_mia', 'desk')).toEqual({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop', homeName: 'laptop' });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(homeLink.handOver).not.toHaveBeenCalled();
  });

  // Replies that resolve but come from a gate in front of the home's dispatcher (its routing layer), or
  // that this computer builds for another channel: their content is not on the allow-list.
  it.each([
    ['the routing layer requiring encrypted transport', { code: 'CHANNEL_NOT_ALLOWED', message: 'Encrypted transport required' }],
    ['the routing layer shedding load', { code: 'BACKPRESSURE', message: 'Too many pending requests' }],
    ['a reply built locally for another channel', { code: 'IPC_ERROR', message: 'GITHUB_READ_UNSUPPORTED: update the target computer to use GitHub queries' }],
  ] as const)('never takes the home over on a reply from %s', async (_, error) => {
    const homeLink = { ...link(2), homeStatus: vi.fn(() => askCompanionHome(companionHomeProbe(async () => ({ ok: false, error })))) };
    const t = setup({ home: 'laptop', homeLink, directory: async () => ({ devices: [device('laptop'), hereRow] }) });
    expect(await t.runtime.switchHome('bot_mia', 'desk')).toMatchObject({ ok: false, code: 'HOME_UNRESPONSIVE' });
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
  });

  // The maintainer's scenario (zqchris 11-25 17:36Z), on the real DeviceLinkClient: A once published its
  // same-account control as off, then turned it back on while this computer missed the update. The
  // client's cached state throws REMOTE_DISABLED before anything is written; at confirm time the
  // directory is partial. Before, that cached error read as A's refusal and A was taken over without
  // its hand-over sync. Now: unconfirmed, nothing sent to A, nothing written.
  it('does not take A over on a control-off state only this computer still caches', async () => {
    class Socket implements WsLike {
      sent: Envelope[] = [];
      bufferedAmount = 0;
      private handlers = new Map<string, Array<(...args: unknown[]) => void>>();
      send(data: string): void { this.sent.push(JSON.parse(data) as Envelope); }
      close(code?: number): void { this.emit('close', code ?? 1000); }
      terminate(): void {}
      on(event: string, cb: (...args: never[]) => void): void { this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb as (...args: unknown[]) => void]); }
      emit(event: string, ...args: unknown[]): void { for (const cb of this.handlers.get(event) ?? []) cb(...args); }
      push(env: Envelope): void { this.emit('message', { toString: () => JSON.stringify(env) }); }
    }
    const sockets: Socket[] = [];
    const client = new DeviceLinkClient({
      getWsUrl: () => 'ws://test/api/device-link/ws', getToken: async () => 'jwt-token',
      getHello: () => ({ deviceName: 'Desk', platform: 'darwin', appVersion: '1.0.0', remoteControlEnabled: true, busy: false }),
      createWebSocket: () => { const socket = new Socket(); sockets.push(socket); return socket; },
      timing: { pingIntervalMs: 60_000, requestTimeoutMs: 50 },
    });
    try {
      client.start();
      await new Promise(resolve => setTimeout(resolve, 0));
      const socket = sockets.at(-1)!;
      socket.emit('open');
      socket.push({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId: 'desk', userId: 'u1' } });
      // A's old «control off», as this computer last heard it; A has since turned it back on.
      socket.push({ v: PROTOCOL_VERSION, kind: 'presence-changed', payload: { deviceId: 'laptop', online: true, busy: false, remoteControlEnabled: false } });
      const invokes = () => socket.sent.filter(env => env.kind === 'invoke').length;
      const homeLink = { ...link(2), homeStatus: vi.fn(() => askCompanionHome(companionHomeProbe(() =>
        client.invoke('laptop', { channel: COMPANION_CLOUD_CAPS_CHANNEL, args: [] })))) };
      const t = setup({ home: 'laptop', homeLink, directory: async () => ({ devices: [hereRow], partial: true }) });
      expect(await t.runtime.switchHome('bot_mia', 'desk')).toEqual({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop', homeName: '' });
      expect(invokes()).toBe(0);
      expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
      expect(homeLink.handOver).not.toHaveBeenCalled();
    } finally { client.stop(); }
  });

  // The explicit states still take it over without a force: a complete, fresh directory row saying
  // offline, and the home's own refusal (kept from the original design).
  it.each([
    ['a fresh directory row says the home is offline', { devices: [device('laptop', { online: false }), hereRow] }, link(2)],
    ['the home refuses (control off)', { devices: [device('laptop'), hereRow] }, link(0)],
  ] as Array<[string, CompanionDeviceDirectory, ReturnType<typeof link>]>)('takes it over when %s', async (_, directory, homeLink) => {
    const t = setup({ home: 'laptop', homeLink, directory: async () => directory });
    expect(await t.runtime.switchHome('bot_mia', 'desk')).toEqual({ ok: true });
    expect(t.calls.find(call => call.method === 'PATCH')).toMatchObject({ data: { homeDeviceId: 'desk', expectedHomeDeviceId: 'laptop' } });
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
  // #6578: old demoted copies still held names. Unlike a live remote home, disabled is definitive.
  // Unit: reconcile is the production entry; the worker transaction separately proves retained data.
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


  // An explicit local deletion must survive an unavailable actor registry. Persist the
  // known actor identity; a later registry must still prove home + installation ownership.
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
    // Keep a local row to avoid exercising automatic materialization in this retirement test.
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
        data: { operationId: 'companion.deleted.v1:actor-1', key: 'companion.deleted.v1:actor-1', expectedRevision: 0, value: 'actor-1' } }),
      expect.objectContaining({ route: '/actors/actor-1', method: 'PATCH',
        data: { disabled: true, homeDeviceId: null, expectedHomeDeviceId: 'desk' } }),
    ]);
    expect(t.actors[0]!.disabled).toBe(true);
    expect(t.actors[0]!.homeDeviceId).toBeNull();
    // A retired companion is never revived or demoted again.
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
    // Handed back later: the companion is not retired by the stale deletion.
    t.actors[0]!.homeDeviceId = 'desk';
    t.runtime.reconcile([]);
    await new Promise(resolve => setTimeout(resolve, 20));
    // Only the first, failed attempt ever asked to disable it.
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
    // Not confirmed while the claim is still being read: execution polling stays off.
    expect(t.runtime.installConfirmed('bot_mia')).toBe(false);
    await vi.waitFor(() => expect(t.runtime.isShadowed('bot_mia')).toBe(true));
    expect(t.runtime.installConfirmed('bot_mia')).toBe(false);
    expect(t.runtime.shadowIds()).toEqual(['bot_mia']);
    await t.runtime.syncNow();
    expect(t.calls.some(call => call.method === 'POST' && call.route === '/preferences' && (call.data as { key: string }).key !== 'companion.install.v1')).toBe(false);
    // Taking over from this installation overwrites the claim.
    expect(await t.runtime.takeOver('bot_mia')).toEqual({ ok: true });
    expect(t.runtime.isShadowed('bot_mia')).toBe(false);
    expect(t.calls.some(call => call.method === 'POST' && (call.data as { key?: string; value?: unknown }).key === 'companion.install.v1'
      && (call.data as { value: { installationId: string } }).value.installationId === 'install-a')).toBe(true);
  });

  it('deletes only the local copy when the installation check shows another Cindy here runs it', async () => {
    const t = guarded({ installationId: 'install-b', deviceId: 'desk' });
    // Deleted before the check finished: confirm first, never disable the other installation's companion.
    await t.runtime.retire('bot_mia');
    expect(t.calls.some(call => call.method === 'PATCH')).toBe(false);
    expect(t.state.bot('bot_mia')?.retirePending).toBeUndefined();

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

    // The other Cindy on this computer claimed it first: deleting here never disables it.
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
    // The user's explicit take-over still moves it to this installation.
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
    // Another computer's installation ran it; this device's own copy was never demoted.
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
});

describe('merging copies of Cindy', () => {
  function mergeSetup(options: { sourceHome: string; flush?: ReturnType<typeof vi.fn>; turnActive?: () => boolean;
    canonicalSession?: CompanionCloudHost['canonicalSession']; paused?: (botId: string) => boolean }) {
    const order: string[] = [];
    const flush = options.flush ?? vi.fn(async () => { order.push('flush'); return { ok: true as const }; });
    const homeLink = { version: vi.fn(async () => 2), targets: vi.fn(async () => []), handOver: vi.fn(async () => ({ ok: true as const })), flush };
    const t = setup({ home: 'desk', homeLink, ...(options.turnActive ? { turnActive: options.turnActive } : {}),
      ...(options.canonicalSession ? { canonicalSession: options.canonicalSession } : {}),
      ...(options.paused ? { paused: options.paused } : {}), handler: (route, method) => {
      if (route === '/preferences') return method === 'GET' ? [{ key: 'companion.profile.v1', value: { ...MIA, templateId: 'cindy' }, revision: 1 }] : { revision: 1 };
      if (route === '/conversations') return { id: ROOM };
      if (route.includes('/messages?')) return [];
      if (route.endsWith('/import')) return {};
      if (method === 'PATCH') { order.push(`patch ${route}`); return {}; }
      throw new Error(`unexpected ${method} ${route}`);
    } });
    t.actors.splice(0, t.actors.length,
      { id: 'actor-keep', kind: 'bot', externalId: 'cindy-default', name: 'Cindy', avatar: null, homeDeviceId: 'desk' },
      { id: 'actor-from', kind: 'bot', externalId: 'bot_lap', name: 'Cindy', avatar: null, homeDeviceId: options.sourceHome });
    return { ...t, order, flush };
  }

  it('has the other copy\'s computer send what it has not sent yet before reading it, and retires it last', async () => {
    const t = mergeSetup({ sourceHome: 'laptop' });
    expect(await t.runtime.mergeCindy('cindy-default', ['bot_lap'])).toMatchObject({ ok: true, merged: 1 });
    expect(t.flush).toHaveBeenCalledWith('laptop', 'bot_lap');
    // Once before reading it, once more right before retiring it.
    expect(t.order).toEqual(['flush', 'flush', 'patch /actors/actor-from']);
  });

  // Regression (unit): a cloud Cindy assigned here but never restored was rejected as OFFLINE.
  // Existing merge tests only had runnable sources; exercise the real merge entry and retirement.
  it('merges an absent, demoted source homed here after proving there is no local data', async () => {
    const t = mergeSetup({ sourceHome: 'desk' });
    t.state.update('bot_lap', 'actor-from', entry => { entry.demoted = true; });
    const probe = vi.fn(async () => false);
    Object.assign(t.host, { hasLocalData: probe });
    expect(await t.runtime.mergeCindy('cindy-default', ['bot_lap'])).toMatchObject({ ok: true, merged: 1 });
    expect(probe).toHaveBeenCalledTimes(2);
    expect(t.order).toEqual(['patch /actors/actor-from']);
    expect(t.local.host.createProfile).not.toHaveBeenCalled();
  });

  it('does not treat a previously synced local copy as a never-restored cloud copy', async () => {
    const t = mergeSetup({ sourceHome: 'desk' });
    t.state.update('bot_lap', 'actor-from', entry => { entry.demoted = true; entry.prefsSeeded = true; });
    Object.assign(t.host, { hasLocalData: async () => false });
    expect(await t.runtime.mergeCindy('cindy-default', ['bot_lap'])).toEqual({ ok: false, code: 'FAILED' });
    expect(t.order).toEqual([]);
  });

  it.each(['present', 'unreadable', 'unsupported', 'appeared-before-retire'])('preserves the source when local data is %s', async mode => {
    const t = mergeSetup({ sourceHome: 'desk' });
    t.state.update('bot_lap', 'actor-from', entry => { entry.demoted = true; });
    let reads = 0;
    if (mode !== 'unsupported') Object.assign(t.host, { hasLocalData: async () => {
      if (mode === 'unreadable') throw new Error('EACCES');
      return mode === 'present' || ++reads > 1;
    } });
    expect(await t.runtime.mergeCindy('cindy-default', ['bot_lap'])).toEqual({ ok: false, code: 'FAILED' });
    expect(t.order).toEqual([]);
    expect(t.actors.find(actor => actor.id === 'actor-from')?.disabled).not.toBe(true);
  });

  it('does not merge while the other copy is still replying, and leaves it active', async () => {
    const flush = vi.fn(async () => ({ ok: false as const, code: 'BUSY' }));
    const t = mergeSetup({ sourceHome: 'laptop', flush });
    expect(await t.runtime.mergeCindy('cindy-default', ['bot_lap'])).toEqual({ ok: false, code: 'BUSY' });
    expect(t.order).toEqual([]);
  });

  it('sends a copy homed here itself, and waits while it is busy', async () => {
    let busy = true;
    const t = mergeSetup({ sourceHome: 'desk', turnActive: () => busy });
    expect(await t.runtime.mergeCindy('cindy-default', ['bot_lap'])).toEqual({ ok: false, code: 'BUSY' });
    busy = false;
    expect(await t.runtime.mergeCindy('cindy-default', ['bot_lap'])).toMatchObject({ ok: true, merged: 1 });
    expect(t.flush).not.toHaveBeenCalled();
  });

  it('leaves the copies active when the kept Cindy has no task here to take the conversation', async () => {
    const t = mergeSetup({ sourceHome: 'laptop', canonicalSession: async () => null });
    expect(await t.runtime.mergeCindy('cindy-default', ['bot_lap'])).toMatchObject({ ok: false });
    expect(t.order).toEqual(['flush']);
  });

  it('re-checks every copy right before retiring it, and stops when one got busy meanwhile', async () => {
    let calls = 0;
    const flush = vi.fn(async () => (++calls === 1 ? { ok: true as const } : { ok: false as const, code: 'BUSY' }));
    const t = mergeSetup({ sourceHome: 'laptop', flush });
    expect(await t.runtime.mergeCindy('cindy-default', ['bot_lap'])).toEqual({ ok: false, code: 'BUSY' });
    expect(flush).toHaveBeenCalledTimes(2);
    expect(t.order.filter(step => step.startsWith('patch'))).toEqual([]);
  });

  it('does not count a copy as sent when a turn started during its flush', async () => {
    let checks = 0;
    // Idle when asked first, busy once the flush is done.
    const t = mergeSetup({ sourceHome: 'desk', turnActive: () => ++checks > 1 });
    expect(await t.runtime.flushHere('bot_lap')).toEqual({ ok: false, code: 'BUSY' });
  });

  it('stops the merge when a copy\'s main task cannot be told, instead of counting its history as sent', async () => {
    const t = mergeSetup({ sourceHome: 'desk', canonicalSession: async (botId) => {
      if (botId === 'bot_lap') throw new Error('COMPANION_TASK_CONFLICT');
      return 'session-1';
    } });
    expect(await t.runtime.mergeCindy('cindy-default', ['bot_lap'])).toMatchObject({ ok: false });
    expect(t.order.filter(step => step.startsWith('patch'))).toEqual([]);
  });

  it('asks to resume a paused copy, kept or merged, instead of failing part way', async () => {
    const source = mergeSetup({ sourceHome: 'desk', paused: (botId) => botId === 'bot_lap' });
    expect(await source.runtime.mergeCindy('cindy-default', ['bot_lap'])).toEqual({ ok: false, code: 'PAUSED' });
    runtime?.dispose();
    const kept = mergeSetup({ sourceHome: 'laptop', paused: (botId) => botId === 'cindy-default' });
    expect(await kept.runtime.mergeCindy('cindy-default', ['bot_lap'])).toEqual({ ok: false, code: 'PAUSED' });
    expect(kept.flush).not.toHaveBeenCalled();
  });

  it('answers a flush request only as the copy\'s home', async () => {
    const t = mergeSetup({ sourceHome: 'laptop' });
    expect(await t.runtime.flushHere('bot_lap')).toEqual({ ok: false, code: 'HOME_CONFLICT' });
    expect(await t.runtime.flushHere('cindy-default')).toEqual({ ok: true });
  });
});

// Filtering still needs Cindy's identity after all cloud copies have already been merged.
it('lists a single remaining Cindy by profile identity, without running a merge', async () => {
  const t = setup({ home: 'laptop', handler: (route, method) => {
    if (route === '/preferences' && method === 'GET') return [{ key: 'companion.profile.v1', value: { ...MIA, templateId: 'cindy' }, revision: 1 }];
    throw new Error(`unexpected ${method} ${route}`);
  } });
  expect(await t.runtime.cindyCopies()).toEqual([{ botId: 'bot_mia', name: 'Mia', homeDeviceId: 'laptop' }]);
  expect(t.calls.every(call => call.method === 'GET')).toBe(true);
});

// #11999 review (zqchris, P1), unit tier: COMPANION_CLOUD_TAKE_OVER IPC calls recoverHere, which
// must route remote homes through switchHome (never bypassing the three-state check or force gate)
// while preserving direct same-device recovery bound to self.
describe('recoverHere', () => {
  it('routes a remote home through switchHome so a stale directory cannot silently take over, and hands over once reachable', async () => {
    let reachable = false;
    const handOver = vi.fn(async (): Promise<CompanionCloudActionResult> => ({ ok: true }));
    const t = setup({
      home: 'laptop',
      directory: async () => ({
        stale: true,
        devices: [device('laptop', { online: false }), device('desk', { isSelf: true })],
      }),
      homeLink: {
        version: async () => (reachable ? 2 : 0),
        homeStatus: async () => (reachable ? { kind: 'answered', version: 2 } : { kind: 'unconfirmed' }),
        targets: async () => (reachable ? [{ deviceId: 'desk', name: 'Desk', online: true }] : []),
        handOver,
      },
    });
    expect(await t.runtime.recoverHere('bot_mia')).toEqual({ ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: 'laptop', homeName: 'laptop' });
    expect(t.calls.filter(call => call.method === 'PATCH')).toEqual([]);
    expect(handOver).not.toHaveBeenCalled();

    reachable = true;
    expect(await t.runtime.recoverHere('bot_mia')).toEqual({ ok: true });
    expect(handOver).toHaveBeenCalledWith('laptop', 'bot_mia', 'desk', undefined);
    expect(t.calls.filter(call => call.method === 'PATCH')).toEqual([]);
  });

  it('preserves direct recovery bound to self when this computer is already the home', async () => {
    const t = setup({ home: 'desk', devices: [device('desk', { isSelf: true })] });
    expect(await t.runtime.recoverHere('bot_mia')).toEqual({ ok: true });
    expect(t.calls.filter(call => call.method === 'PATCH')).toEqual([
      { route: '/actors/actor-1', method: 'PATCH', data: { homeDeviceId: 'desk', expectedHomeDeviceId: 'desk' } },
    ]);
  });
});

// #11999 review (zqchris, 2026-12-01T22:45Z P1-2), unit tier through startCompanionCloud + materializeCompanion:
// while an in-flight automatic take-over pauses inside materializer.readProfile, rebinding botId
// to a replacement actor and writing its roomId into state must trip the materialize write fence
// so the stale restore cannot overwrite persisted state, demote the local copy, or edit local files.
describe('materialize write fence on actor rebind', () => {
  it('aborts in-flight automatic materialize paused in readProfile without overwriting replacement actor roomId or demoting it', async () => {
    const t = setup({ home: 'desk' });
    let notifyReadProfile!: () => void;
    const readProfileStarted = new Promise<void>(resolve => { notifyReadProfile = resolve; });
    let releaseReadProfile!: () => void;
    vi.mocked(t.local.host.readProfile).mockImplementationOnce(async () => {
      notifyReadProfile();
      await new Promise<void>(resolve => { releaseReadProfile = resolve; });
      return { status: 'active', displayName: 'Mia', description: '' };
    });

    // Mark bot_mia demoted under old actor-1 so reconcile triggers automatic take-over (scheduleAuto -> materialize).
    t.state.update('bot_mia', 'actor-1', entry => { entry.demoted = true; });
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await readProfileStarted;

    // While readProfile is paused, bot_mia rebinds to actor-replacement and writes its roomId (not demoted).
    t.actors.splice(0, t.actors.length, {
      id: 'actor-replacement', kind: 'bot', externalId: 'bot_mia', name: 'Mia Replacement', avatar: null, homeDeviceId: 'desk',
    });
    t.state.update('bot_mia', 'actor-replacement', entry => {
      entry.roomId = 'room-replacement';
    });
    expect(t.runtime.isShadowed('bot_mia')).toBe(false);

    // Resume readProfile: stale materializeCompanion must abort before state.update / profile writes.
    releaseReadProfile();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    expect(t.state.bot('bot_mia')?.actorId).toBe('actor-replacement');
    expect(t.state.bot('bot_mia')?.roomId).toBe('room-replacement');
    expect(t.state.isDemoted('bot_mia')).toBe(false);
    expect(t.runtime.isShadowed('bot_mia')).toBe(false);
    const persisted = JSON.parse([...t.files.values()][0] ?? '{}');
    expect(persisted.bots?.bot_mia?.actorId).toBe('actor-replacement');
    expect(persisted.bots?.bot_mia?.roomId).toBe('room-replacement');
    expect(persisted.bots?.bot_mia?.demoted).toBeUndefined();
    expect(t.local.host.updateProfile).not.toHaveBeenCalled();
    expect(t.local.host.createProfile).not.toHaveBeenCalled();
    expect(t.local.host.writeSystemPrompt).not.toHaveBeenCalled();
  });

  it('propagates fence abort out of apply() when botId rebinds during readMemory without overwriting replacement state', async () => {
    const t = setup({
      home: 'desk',
      handler: (route, method) => {
        if (route === '/preferences') return method === 'GET' ? [
          { key: 'companion.profile.v1', value: MIA, revision: 1 },
          { key: 'companion.memory.v1:notes.md', value: { content: 'old memory' }, revision: 1 },
        ] : { revision: 1 };
        if (route === '/conversations') return { id: ROOM };
        if (route.includes('/messages?')) return [];
        if (route.endsWith('/import')) return {};
        if (method === 'PATCH') return {};
        throw new Error(`unexpected ${method} ${route}`);
      },
    });
    let notifyReadMemory!: () => void;
    const readMemoryStarted = new Promise<void>(resolve => { notifyReadMemory = resolve; });
    let releaseReadMemory!: () => void;
    vi.mocked(t.local.host.readMemory).mockImplementationOnce(async () => {
      notifyReadMemory();
      await new Promise<void>(resolve => { releaseReadMemory = resolve; });
      return null;
    });

    t.state.update('bot_mia', 'actor-1', entry => { entry.demoted = true; });
    await t.runtime.reconcile([{ id: 'bot_mia', status: 'active' }]);
    await readMemoryStarted;

    // Rebind bot_mia to replacement actor while materializeCompanion is inside apply('memory').
    t.actors.splice(0, t.actors.length, {
      id: 'actor-replacement', kind: 'bot', externalId: 'bot_mia', name: 'Mia Replacement', avatar: null, homeDeviceId: 'desk',
    });
    t.state.update('bot_mia', 'actor-replacement', entry => {
      entry.roomId = 'room-replacement';
    });

    releaseReadMemory();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    expect(t.local.host.restoreMemory).not.toHaveBeenCalled();
    expect(t.state.bot('bot_mia')?.actorId).toBe('actor-replacement');
    expect(t.state.bot('bot_mia')?.roomId).toBe('room-replacement');
    expect(t.state.isDemoted('bot_mia')).toBe(false);
    expect(t.runtime.isShadowed('bot_mia')).toBe(false);
  });
});
