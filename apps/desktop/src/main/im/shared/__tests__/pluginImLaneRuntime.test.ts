import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginTaskRoute } from '../../../../shared/pluginTasks.js';

const m = vi.hoisted(() => ({
  dir: '',
  owner: 'owner-test',
  enabled: true,
  lanes: new Map<string, string>(),
  changed: vi.fn(),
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
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ status: 'active' }] }) }) }),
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
  ensurePluginImLane, findPluginImLane, listPluginImLanes, listPluginImSettingsLanes, pluginImConnectionViews,
  reportPluginImStatus, resetPluginImLane, setPluginImLaneModel, unbindPluginImConnection,
} from '../pluginImLaneRuntime.js';

const botId = 'companion';
const pluginId = 'relay';
const binding = { channel: 'plugin', botId, pluginId };
const group = { kind: 'ensureLane', botId, routeKey: 'community:one', chatType: 'group' } as const;
const model = { agentKind: 'pi', providerId: 'local-provider', model: 'chat-model', effort: 'high', fastMode: false } as const;

beforeEach(() => {
  m.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-im-connections-'));
  m.owner = 'owner-test';
  m.enabled = true;
  m.lanes.clear();
  m.newActivity = false;
  vi.clearAllMocks();
  configurePluginImLanes({
    readPlugin: (id) => id === pluginId ? { name: 'Test Network', enabled: m.enabled } : undefined,
    changed: m.changed,
  });
});

afterEach(() => {
  configurePluginImLanes(undefined);
  fs.rmSync(m.dir, { recursive: true, force: true });
});

describe('bound IM plugin lanes', () => {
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
    const id = pluginImConnectionViews(botId)[0].id;
    await expect(listPluginImSettingsLanes(id)).resolves.toEqual({ connectionId: id, lanes: [] });
    m.newActivity = true;
    await expect(listPluginImSettingsLanes(id)).resolves.toMatchObject({ lanes: [{ sessionId: one.sessionId }] });
    await expect(resetPluginImLane(pluginId, { ...group, expectedRevision: archived.revision }))
      .resolves.toMatchObject({ sessionId: one.sessionId, revision: 4 });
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
});
