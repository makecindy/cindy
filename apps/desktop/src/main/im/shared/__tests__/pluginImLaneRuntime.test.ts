import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginTaskRoute } from '../../../../shared/pluginTasks.js';
import { createBotModelRouteReconciler } from '../../../maker-ipc/botModelRouteReconciler.js';
import { withSendToSessionLock } from '../../../maker-ipc/sendToSessionLock.js';

const m = vi.hoisted(() => ({
  dir: '',
  owner: 'owner-test',
  enabled: true,
  approval: 'original',
  readBotStatus: vi.fn(async () => [{ status: 'active' }]),
  lanes: new Map<string, string>(),
  changed: vi.fn(),
  bindingsChanged: vi.fn(),
  model: vi.fn(async (_id: string, _route: PluginTaskRoute | 'plugin-default', guard: () => void) => guard()),
  restart: vi.fn(async (_id: string, guard?: () => void) => guard?.()),
  newActivity: false,
  ensure: vi.fn(async (input: { botId: string; routeKey: string; assertCurrent(): void }) => {
    input.assertCurrent();
    const key = input.botId + ':' + input.routeKey;
    const existing = m.lanes.get(key);
    if (existing) return { ok: true, sessionId: existing, created: false };
    const sessionId = 'lane-' + (m.lanes.size + 1);
    m.lanes.set(key, sessionId);
    return { ok: true, sessionId, created: true };
  }),
}));

vi.mock('../../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => m.owner,
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: (name: string) => path.join(m.dir, m.owner, name),
}));
vi.mock('../../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));
vi.mock('../../../localDb/client/current.js', () => ({
  getDbClient: () => ({ drizzle: {
    select: (fields: { name?: unknown }) => ({ from: () => ({ where: () => 'name' in fields
      ? Promise.resolve([{ id: 'companion', name: 'Companion' }]) : { limit: m.readBotStatus } }) }),
  } }),
}));
vi.mock('../../../localDb/schema.js', () => ({ botProfiles: { id: 'id', status: 'status' } }));
vi.mock('../../../localDb/ipc/bots.js', () => ({
  ensureBotChannelLaneSession: m.ensure,
  findBotChannelLaneSession: async (botId: string, routeKey: string) => m.lanes.get(botId + ':' + routeKey) ?? null,
}));
vi.mock('../../../maker-ipc/botCanonicalSessionEnsure.js', () => ({
  ensureBotCanonicalSession: async (_id: string, opts: { beforeRecovery(): Promise<void> }) => {
    await opts.beforeRecovery();
    return { ok: true, sessionId: 'canonical' };
  },
}));
vi.mock('../../../maker-ipc/botCanonicalSessionRegistry.js', () => ({
  resolveBotCanonicalSession: async () => ({ status: 'resolved', sessionId: 'canonical' }),
}));
vi.mock('../../../maker-ipc/register.js', () => ({ broadcastSessionCreated: vi.fn() }));
vi.mock('../botImLaneRuntime.js', () => ({
  isBotImLaneRunning: () => false,
  readBotImLaneActivity: async () => ({ lastTurnFailed: false, lastActivityAt: 5, contextMessageCount: 2 }),
  readBotImLaneArchiveActivity: async () => ({ messageId: 'message-one', hasNewActivity: m.newActivity }),
  restartBotImLaneSession: m.restart,
}));

import {
  archivePluginImLane, assertPluginImBinding, bindPluginImConnection, configurePluginImLanes,
  ensurePluginImLane, findPluginImLane, listActivePluginImBindings, listPluginImLanes, listPluginImSettingsLanes, pluginImConnectionViews,
  pluginImPairingCandidateViews, readPluginImLaneModelOverride, setPluginImPairingCandidates, unbindPluginImConnectionsForBot,
  reportPluginImStatus, resetPluginImLane, setPluginImLaneModel, unbindPluginImConnection,
} from '../pluginImLaneRuntime.js';
import { connectPluginImBinding, relocatePluginImBindings } from '../pluginImConnectionStoreCore.js';

const botId = 'companion';
const pluginId = 'relay';
const binding = { channel: 'plugin', botId, pluginId } as const;
const group = { kind: 'ensureLane', botId, routeKey: 'community:one', chatType: 'group' } as const;
const model = { agentKind: 'pi', providerId: 'local-provider', model: 'chat-model', effort: 'high', fastMode: false } as const;

beforeEach(() => {
  m.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-im-connections-'));
  m.owner = 'owner-test';
  m.enabled = true;
  m.approval = 'original';
  m.lanes.clear();
  m.newActivity = false;
  vi.clearAllMocks();
  configurePluginImLanes({
    readPlugin: (id) => [pluginId, 'second'].includes(id) ? { name: 'Test Network', enabled: m.enabled, approval: m.approval } : undefined,
    send: m.bindingsChanged,
    changed: m.changed,
  });
});

afterEach(() => {
  configurePluginImLanes(undefined);
  fs.rmSync(m.dir, { recursive: true, force: true });
});

describe('bound IM plugin lanes', () => {
  it.each(['repair', 'clear'] as const)('can %s a legacy pairing that exceeds the relay sender limit', async action => {
    const legacySender = 'a'.repeat(129);
    const sender = 'b'.repeat(128);
    const route = 'r'.repeat(256);
    const legacy = await connectPluginImBinding({ ...binding, ownerSenderId: legacySender, ownerRouteKey: route }, 'Relay');
    const edit = { ...binding, connectionId: legacy.id };
    expect(pluginImConnectionViews(botId)).toMatchObject([{ ownerSenderId: legacySender, ownerRouteKey: route }]);
    await expect(bindPluginImConnection({ ...edit, ownerSenderId: legacySender, ownerRouteKey: route }))
      .rejects.toThrow('INVALID_IM_BINDING');
    const candidate = { label: 'Fixture', senderId: sender, routeKey: route };
    expect(setPluginImPairingCandidates(pluginId, [candidate])).toEqual({ reported: true });
    expect(() => setPluginImPairingCandidates(pluginId, [{ ...candidate, senderId: legacySender }]))
      .toThrow('INVALID_IM_PAIRING_CANDIDATES');
    expect(pluginImPairingCandidateViews()[pluginId]).toEqual([candidate]);
    const pair = action === 'repair' ? { ownerSenderId: sender, ownerRouteKey: route } : {};
    await bindPluginImConnection({ ...edit, ...pair });
    const current = assertPluginImBinding(pluginId, botId);
    expect(current.id).toBe(legacy.id);
    expect(current.ownerSenderId).toBe(pair.ownerSenderId);
    expect(current.ownerRouteKey).toBe(pair.ownerRouteKey);
    expect(current.generation).not.toBe(legacy.generation);
  });

  it('needs a fresh binding after source replacement and isolates the previous channel', async () => {
    const privateBinding = { ...binding, ownerSenderId: 'fixture-sender', ownerRouteKey: 'fixture-dm' };
    const request = { ...group, routeKey: privateBinding.ownerRouteKey, chatType: 'direct', senderId: privateBinding.ownerSenderId } as const;
    await bindPluginImConnection(privateBinding);
    const original = await ensurePluginImLane(pluginId, request);
    const captured = await findPluginImLane(pluginId, request);
    const archiveId = 'arch_' + 'a'.repeat(32);
    await relocatePluginImBindings(pluginId, archiveId, false, () => {});
    m.approval = 'replacement';

    await expect(listActivePluginImBindings(pluginId)).resolves.toEqual([]);
    await expect(listPluginImLanes(pluginId, { kind: 'listLanes', botId }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(findPluginImLane(pluginId, request)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(captured.assertCurrent).toThrow('IM_BINDING_REQUIRED');

    await bindPluginImConnection(privateBinding);
    const replacement = await ensurePluginImLane(pluginId, request);
    expect(replacement.sessionId).not.toBe(original.sessionId);
    expect(assertPluginImBinding(pluginId, botId).id).not.toBe(captured.binding.id);
    expect(captured.assertCurrent).toThrow('IM_BINDING_REQUIRED');
    await expect(relocatePluginImBindings(pluginId, archiveId, true, () => {}))
      .rejects.toThrow('IM_BINDING_ARCHIVE_CONFLICT');
    expect(await findPluginImLane(pluginId, request)).toMatchObject({ sessionId: replacement.sessionId });
  });

  it('rejects a binding confirmation that outlives the approved installation', async () => {
    const { promise, resolve } = Promise.withResolvers<Array<{ status: string }>>();
    m.readBotStatus.mockReturnValueOnce(promise);
    const pending = bindPluginImConnection(binding);
    m.approval = 'replacement';
    resolve([{ status: 'active' }]);
    await expect(pending).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(listActivePluginImBindings(pluginId)).resolves.toEqual([]);
    expect(m.bindingsChanged).not.toHaveBeenCalled();
  });

  it('restores the companion route under the send lock before clearing the lane override', async () => {
    await bindPluginImConnection(binding);
    const lane = await ensurePluginImLane(pluginId, { ...group, routeOverride: { route: model } }, m.model);
    const storageRoute = [...m.lanes.keys()][0]!.slice(botId.length + 1);
    const readOverride = () => readPluginImLaneModelOverride(botId, lane.sessionId, storageRoute);
    const companion = { harness: 'pi', providerId: 'companion-provider', model: 'companion-default', effort: 'low', fastMode: false } as const;
    let current = { ...model, agentKind: 'pi' as const } as Parameters<Parameters<typeof createBotModelRouteReconciler>[0]['apply']>[1];
    const apply = vi.fn<Parameters<typeof createBotModelRouteReconciler>[0]['apply']>(async (_id, route) => {
      expect(readOverride()?.model).toBe(model.model);
      current = route;
    });
    const reconcile = createBotModelRouteReconciler({ ownerEpoch: () => m.owner, withSessionLock: withSendToSessionLock,
      read: async (_id, _purpose, options) => ({ chain: [(!options?.ignorePluginImOverride && readOverride()) || companion],
        current, hasRuntimeOverride: true, localOnly: true }), apply });
    const updated = await setPluginImLaneModel(pluginId, { ...group, kind: 'setLaneModel', expectedRevision: lane.revision,
      route: 'plugin-default' }, m.model, reconcile.restorePluginImDefault);
    expect(updated.revision).toBe(lane.revision + 1);
    expect(updated.routeOverride).toBeUndefined();
    expect(readOverride()).toBeNull();
    expect(current).toMatchObject({ providerId: companion.providerId, model: companion.model });
    expect(m.model).toHaveBeenCalledOnce();
    await reconcile(lane.sessionId);
    expect(apply).toHaveBeenCalledOnce();
  });

  it('discovers only the caller’s active bindings, projects safe fields, and notifies affected instances', async () => {
    await bindPluginImConnection(binding);
    await bindPluginImConnection({ ...binding, pluginId: 'second' });
    const [{ id }] = pluginImConnectionViews(botId);
    const view = { id, botId, botName: 'Companion', ownerPaired: false, allowGroupPluginTools: false };
    await expect(listActivePluginImBindings(pluginId)).resolves.toEqual([view]);
    await bindPluginImConnection({ ...binding, connectionId: id, ownerSenderId: 'external', ownerRouteKey: 'dm' });
    await expect(listActivePluginImBindings(pluginId)).resolves.toEqual([{ ...view, ownerPaired: true }]);
    m.owner = 'another-owner';
    await expect(listActivePluginImBindings(pluginId)).resolves.toEqual([]);
    m.owner = 'owner-test';
    await unbindPluginImConnection(id);
    await expect(listActivePluginImBindings(pluginId)).resolves.toEqual([]);
    await expect(listActivePluginImBindings('second')).resolves.toMatchObject([{ ownerPaired: false }]);
    await unbindPluginImConnectionsForBot(botId);
    expect(m.bindingsChanged.mock.calls).toEqual([pluginId, 'second', pluginId, pluginId, 'second']
      .map(id => [id, { type: 'im-bindings-changed' }]));
  });

  it('keeps candidate reports ephemeral and separate from binding consent', async () => {
    const candidate = { label: '  A\u0000lice\n ', senderId: 'account', routeKey: 'private' };
    const sanitized = { ...candidate, label: 'Alice' };
    setPluginImPairingCandidates(pluginId, [candidate]);
    setPluginImPairingCandidates('second', [{ ...sanitized, label: 'Second' }]);
    expect(m.changed).toHaveBeenCalledTimes(2);
    expect(pluginImPairingCandidateViews()).toEqual({ [pluginId]: [sanitized], second: [{ ...sanitized, label: 'Second' }] });
    for (const invalid of [Array(11).fill(candidate), [{ ...candidate, senderId: '' }], [{ ...candidate, routeKey: 'bad\n' }],
      [{ ...candidate, label: '\u0000' }], [{ ...candidate, label: 'a'.repeat(81) }], [{ ...candidate, ownerPaired: true }]]) {
      expect(() => setPluginImPairingCandidates(pluginId, invalid)).toThrow('INVALID_IM_PAIRING_CANDIDATES');
    }
    expect(pluginImPairingCandidateViews()[pluginId]).toEqual([sanitized]);
    await bindPluginImConnection(binding);
    await expect(ensurePluginImLane(pluginId, { ...group, ...candidate, chatType: 'direct', target: 'canonical' }))
      .rejects.toThrow('IM_OWNER_CHAT_REQUIRED');
    expect(fs.readFileSync(path.join(m.dir, m.owner, 'plugin-im-connections.json'), 'utf8')).not.toContain(candidate.senderId);
    setPluginImPairingCandidates(pluginId, []);
    expect(Object.keys(pluginImPairingCandidateViews())).toEqual(['second']);
    m.owner = 'another-owner';
    expect(pluginImPairingCandidateViews()).toEqual({});
    m.enabled = false;
    expect(() => setPluginImPairingCandidates(pluginId, [candidate])).toThrow('IM_PLUGIN_UNAVAILABLE');
  });

  it('rotates the binding generation on each group tool consent change while preserving the guest workspace', async () => {
    await expect(bindPluginImConnection({ ...binding, allowGroupPluginTools: 'true' })).rejects.toThrow('INVALID_IM_BINDING');
    await bindPluginImConnection(binding);
    const lane = await ensurePluginImLane(pluginId, group);
    const before = await findPluginImLane(pluginId, group);
    const edit = { ...binding, connectionId: before.binding.id };
    await bindPluginImConnection({ ...edit, allowGroupPluginTools: true });
    expect(before.assertCurrent).toThrow('IM_BINDING_REQUIRED');
    const enabled = await findPluginImLane(pluginId, group);
    expect(enabled).toMatchObject({ sessionId: lane.sessionId, isOwnerLane: false, binding: { allowGroupPluginTools: true } });
    await expect(listActivePluginImBindings(pluginId)).resolves.toMatchObject([{ allowGroupPluginTools: true }]);
    await bindPluginImConnection({ ...edit, allowGroupPluginTools: false });
    expect(enabled.assertCurrent).toThrow('IM_BINDING_REQUIRED');
    expect(pluginImConnectionViews(botId)).toMatchObject([{ allowGroupPluginTools: false }]);
  });

  it('checks an identified sender before allocating either form of paired lane', async () => {
    await bindPluginImConnection({ ...binding, ownerSenderId: 'account', ownerRouteKey: 'private' });
    const dm = { ...group, routeKey: 'private', chatType: 'direct' } as const;
    for (const target of ['channel', 'canonical'] as const) {
      await expect(ensurePluginImLane(pluginId, { ...dm, senderId: 'other', target })).rejects.toThrow('IM_OWNER_CHAT_REQUIRED');
    }
    expect(m.ensure).not.toHaveBeenCalled();
    await expect(listPluginImLanes(pluginId, { kind: 'listLanes', botId })).resolves.toEqual([]);
    await expect(ensurePluginImLane(pluginId, { ...dm, senderId: 'account' })).resolves.toMatchObject({ isOwnerLane: true });
  });

  it('requires an enabled explicit binding and rejects a partial private pairing', async () => {
    await expect(ensurePluginImLane(pluginId, group)).rejects.toMatchObject({ code: 'PERMISSION_DENIED', message: expect.stringContaining('IM_BINDING_REQUIRED') });
    await expect(bindPluginImConnection({ ...binding, ownerSenderId: 'user' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await bindPluginImConnection(binding);
    await expect(ensurePluginImLane('different-plugin', group)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await reportPluginImStatus(pluginId, { kind: 'reportStatus', botId, status: 'connected', detail: 'Listening' });
    expect(pluginImConnectionViews(botId)).toMatchObject([{ pluginId, name: 'Test Network', status: { kind: 'connected', detail: 'Listening' } }]);
    const lane = await ensurePluginImLane(pluginId, group);
    m.enabled = false;
    await expect(findPluginImLane(pluginId, group)).rejects.toMatchObject({ code: 'PERMISSION_DENIED', message: expect.stringContaining('IM_PLUGIN_UNAVAILABLE') });
    const [view] = pluginImConnectionViews(botId);
    expect(view).toMatchObject({ availability: 'disabled', status: { kind: 'offline' } });
    await expect(listPluginImSettingsLanes(view.id)).resolves.toMatchObject({ lanes: [{ sessionId: lane.sessionId }] });
    m.enabled = true;
    await expect(findPluginImLane(pluginId, group)).resolves.toMatchObject({ sessionId: lane.sessionId });
  });

  it('reuses concurrent route requests and revisions protect model, archive and reset', async () => {
    await bindPluginImConnection(binding);
    const input = { ...group, routeOverride: { route: model }, permissionMode: 'ask' } as const;
    const [one, replay] = await Promise.all([
      ensurePluginImLane(pluginId, input, m.model), ensurePluginImLane(pluginId, input, m.model),
    ]);
    expect(replay).toEqual(one);
    expect(m.ensure).toHaveBeenCalledOnce();
    expect(m.ensure).toHaveBeenCalledWith(expect.objectContaining({ isolatedGuestWorkspace: true }));
    expect(m.model).toHaveBeenCalledOnce();
    const updated = await setPluginImLaneModel(pluginId, { ...group, kind: 'setLaneModel', expectedRevision: one.revision,
      route: { ...model, effort: 'low' } }, m.model);
    expect(updated).toMatchObject({ sessionId: one.sessionId, revision: 2, routeOverride: { effort: 'low' } });
    await expect(archivePluginImLane(pluginId, { ...group, expectedRevision: one.revision }))
      .rejects.toMatchObject({ message: expect.stringContaining('STALE_REVISION') });
    const archived = await archivePluginImLane(pluginId, { ...group, expectedRevision: updated.revision });
    expect(archived.revision).toBe(updated.revision);
    await expect(findPluginImLane(pluginId, group)).resolves.toMatchObject({ revision: updated.revision });
    const id = pluginImConnectionViews(botId)[0].id;
    await expect(listPluginImSettingsLanes(id)).resolves.toEqual({
      connectionId: id,
      lanes: [],
      archivedSessionIds: [one.sessionId],
    });
    m.newActivity = true;
    await expect(listPluginImSettingsLanes(id)).resolves.toMatchObject({ lanes: [{ sessionId: one.sessionId }] });
    await expect(resetPluginImLane(pluginId, { ...group, expectedRevision: archived.revision }))
      .resolves.toMatchObject({ sessionId: one.sessionId, revision: 3 });
    expect(m.restart).toHaveBeenCalledOnce();
    await expect(listPluginImLanes(pluginId, { kind: 'listLanes', botId })).resolves
      .toMatchObject([{ sessionId: one.sessionId, routeKey: group.routeKey }]);
    await expect(ensurePluginImLane(pluginId, { ...group, chatType: 'direct' })).rejects
      .toMatchObject({ message: expect.stringContaining('IM_LANE_ROUTE_CONFLICT') });
  });

  it('limits canonical routing to the trusted private route and revokes a captured binding', async () => {
    await bindPluginImConnection({ ...binding, ownerSenderId: 'account', ownerRouteKey: 'private' });
    const request = { ...group, routeKey: 'private', target: 'canonical', chatType: 'direct' } as const;
    await expect(ensurePluginImLane(pluginId, { ...request, chatType: 'group' }))
      .rejects.toMatchObject({ message: expect.stringContaining('IM_OWNER_CHAT_REQUIRED') });
    await expect(ensurePluginImLane(pluginId, request)).resolves.toMatchObject({ sessionId: 'canonical', isOwnerLane: true });
    const before = await findPluginImLane(pluginId, request);
    await expect(resetPluginImLane(pluginId, { ...request, expectedRevision: before.revision }))
      .rejects.toMatchObject({ message: expect.stringContaining('IM_CANONICAL_CONTROL_UNAVAILABLE') });
    await unbindPluginImConnection(before.binding.id);
    expect(() => before.assertCurrent()).toThrow('IM_BINDING_REQUIRED');
    expect(pluginImConnectionViews(botId)).toEqual([]);
    await bindPluginImConnection({ ...binding, ownerSenderId: 'different-account', ownerRouteKey: 'elsewhere' });
    expect(() => assertPluginImBinding(pluginId, botId, before.binding.generation)).toThrow('IM_BINDING_REQUIRED');
    await expect(ensurePluginImLane(pluginId, request)).rejects.toMatchObject({ message: expect.stringContaining('IM_OWNER_CHAT_REQUIRED') });
  });

  it('edits and clears private chat access without disconnecting or moving other conversations', async () => {
    const paired = { ...binding, ownerSenderId: 'account', ownerRouteKey: 'private' };
    await bindPluginImConnection(paired);
    const privateChat = { ...group, routeKey: 'private', chatType: 'direct' } as const;
    const privateLane = await ensurePluginImLane(pluginId, privateChat);
    const groupLane = await ensurePluginImLane(pluginId, group);
    const before = await findPluginImLane(pluginId, privateChat);
    const edit = { ...binding, connectionId: before.binding.id };
    await reportPluginImStatus(pluginId, { kind: 'reportStatus', botId, status: 'connected' });
    await bindPluginImConnection({ ...edit, ownerSenderId: 'new-account', ownerRouteKey: 'new-private' });
    expect(pluginImConnectionViews(botId)).toMatchObject([{
      id: before.binding.id, ownerSenderId: 'new-account', ownerRouteKey: 'new-private', status: { kind: 'connected' },
    }]);
    expect(() => before.assertCurrent()).toThrow('IM_BINDING_REQUIRED');
    await expect(ensurePluginImLane(pluginId, group)).resolves.toEqual(groupLane);
    const formerPrivate = await ensurePluginImLane(pluginId, privateChat);
    expect(formerPrivate.isOwnerLane).toBe(false);
    expect(formerPrivate.sessionId).not.toBe(privateLane.sessionId);
    const updated = assertPluginImBinding(pluginId, botId);
    await bindPluginImConnection(edit);
    const cleared = assertPluginImBinding(pluginId, botId);
    expect(cleared.ownerSenderId).toBeUndefined();
    expect(cleared.ownerRouteKey).toBeUndefined();
    expect(cleared.generation).not.toBe(updated.generation);
    await bindPluginImConnection(edit);
    expect(assertPluginImBinding(pluginId, botId).generation).toBe(cleared.generation);
    await unbindPluginImConnection(edit.connectionId);
    await expect(bindPluginImConnection(edit)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(pluginImConnectionViews(botId)).toEqual([]);
  });
});
