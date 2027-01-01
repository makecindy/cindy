import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { adaptPluginImToExecutionSubject, evaluateTurnExecutionPolicy } from '@cindy/maker-shared/execution-policy';
import { PLUGIN_IM_BINDINGS_CHANGED } from '@cindy/plugin-protocol';

import {
  isPluginImExternalId,
  isPluginImSenderId,
  normalizePluginImPairingCandidates,
  type BotImConnectionLanesPayload,
  type BotImPluginBindInput,
  type BotImPluginConnectionView,
} from '../../../shared/botImConnection.js';
import { normalizeBotModelRoute } from '../../../shared/botModelChain.js';
import type {
  PluginImBindingView, PluginImLaneRef, PluginImLaneRequestOf, PluginImLaneView, PluginTaskRoute,
} from '../../../shared/pluginTasks.js';
import { getDbClient } from '../../localDb/client/current.js';
import { ensureBotChannelLaneSession, findBotChannelLaneSession } from '../../localDb/ipc/bots.js';
import { botProfiles } from '../../localDb/schema.js';
import { ensureBotCanonicalSession } from '../../maker-ipc/botCanonicalSessionEnsure.js';
import { resolveBotCanonicalSession } from '../../maker-ipc/botCanonicalSessionRegistry.js';
import { broadcastSessionCreated } from '../../maker-ipc/register.js';
import { requireObject, throwIpcError } from '../../utils/ipcValidate.js';
import {
  isBotImLaneRunning, readBotImLaneActivity, readBotImLaneArchiveActivity, restartBotImLaneSession,
} from './botImLaneRuntime.js';
import {
  connectPluginImBinding, disconnectPluginImBindings, listPluginImBindings, pluginImOwnerGuard, readPluginImBindings,
  updatePluginImBinding, type PluginImBinding, type PluginImStoredLane,
} from './pluginImConnectionStoreCore.js';
import { clearPluginImPairingCandidates, pluginImCandidateViews, replacePluginImCandidates } from './pluginImPairingCandidates.js';

export type { PluginImBinding } from './pluginImConnectionStoreCore.js';
export type ApplyPluginImLaneModel = (
  sessionId: string, route: PluginTaskRoute, assertCurrent: () => void,
) => Promise<void>;
export type RestorePluginImLaneModel = (
  sessionId: string, assertCurrent: () => void, clearOverride: () => Promise<PluginImLaneView>,
) => Promise<PluginImLaneView>;

interface PluginDescriptor {
  name: string;
  enabled: boolean;
  approval: string;
}

interface PluginImPorts {
  readPlugin(pluginId: string): PluginDescriptor | undefined;
  changed(): void;
  send(pluginId: string, message: { type: typeof PLUGIN_IM_BINDINGS_CHANGED }): void;
}

let ports: PluginImPorts | undefined;
const operations = new Map<string, Promise<unknown>>();

export function configurePluginImLanes(next: PluginImPorts | undefined): void {
  ports = next;
  clearPluginImPairingCandidates();
}

export async function listActivePluginImBindings(pluginId: string): Promise<PluginImBindingView[]> {
  const assertOwner = pluginImOwnerGuard();
  const bindings = () => {
    assertOwner();
    if (!ports?.readPlugin(pluginId)?.enabled) throwIpcError('PERMISSION_DENIED', 'IM_PLUGIN_UNAVAILABLE');
    return readPluginImBindings().filter(entry => entry.active && entry.pluginId === pluginId);
  };
  const ids = bindings().map(entry => entry.botId);
  if (!ids.length) return [];
  const profiles = await getDbClient().drizzle.select({ id: botProfiles.id, name: botProfiles.displayName })
    .from(botProfiles).where(and(inArray(botProfiles.id, ids), eq(botProfiles.status, 'active')));
  const names = new Map(profiles.map(profile => [profile.id, profile.name]));
  return bindings().flatMap(entry => {
    const botName = names.get(entry.botId);
    return botName === undefined ? [] : [{ id: entry.id, botId: entry.botId, botName,
      ownerPaired: Boolean(entry.ownerSenderId && entry.ownerRouteKey), allowGroupPluginTools: entry.allowGroupPluginTools === true }];
  });
}

export function setPluginImPairingCandidates(pluginId: string, value: unknown): { reported: true } {
  const assertOwner = pluginImOwnerGuard();
  assertOwner();
  if (!ports?.readPlugin(pluginId)?.enabled) throwIpcError('PERMISSION_DENIED', 'IM_PLUGIN_UNAVAILABLE');
  const candidates = normalizePluginImPairingCandidates(value);
  if (!candidates) throwIpcError('INVALID_PARAMS', 'INVALID_IM_PAIRING_CANDIDATES');
  replacePluginImCandidates(pluginId, candidates);
  ports.changed();
  return { reported: true };
}

export function pluginImPairingCandidateViews() {
  return pluginImCandidateViews(id => ports?.readPlugin(id)?.enabled === true);
}

export function pluginImConnectionViews(botId?: string): BotImPluginConnectionView[] {
  if (!ports) return [];
  return listPluginImBindings().flatMap((binding) => {
    if (!binding.active || (botId !== undefined && botId !== binding.botId)) return [];
    const plugin = ports?.readPlugin(binding.pluginId);
    return [{
      id: binding.id,
      botId: binding.botId,
      pluginId: binding.pluginId,
      name: plugin?.name ?? binding.name,
      availability: plugin?.enabled ? 'enabled' : plugin ? 'disabled' : 'uninstalled',
      status: plugin?.enabled ? binding.status : { kind: 'offline' },
      ownerSenderId: binding.ownerSenderId,
      ownerRouteKey: binding.ownerRouteKey,
      allowGroupPluginTools: binding.allowGroupPluginTools === true,
    }];
  });
}

export function isActivePluginImConnection(id: string): boolean {
  return !!ports && listPluginImBindings().some((entry) => entry.id === id && entry.active);
}

async function requireActiveBot(botId: string): Promise<void> {
  const [bot] = await getDbClient().drizzle.select({ status: botProfiles.status })
    .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
  if (bot?.status !== 'active') throwIpcError('NOT_FOUND', 'BOT_UNAVAILABLE');
}

export async function bindPluginImConnection(payload: unknown): Promise<void> {
  const value = requireObject(payload);
  const { botId, pluginId, connectionId, ownerSenderId, ownerRouteKey, allowGroupPluginTools } = value;
  if (Object.keys(value).some((key) => !['channel', 'botId', 'pluginId', 'connectionId', 'ownerSenderId', 'ownerRouteKey', 'allowGroupPluginTools'].includes(key))
    || (allowGroupPluginTools !== undefined && typeof allowGroupPluginTools !== 'boolean')
    || !isPluginImExternalId(botId) || !isPluginImExternalId(pluginId)
    || (connectionId !== undefined && (typeof connectionId !== 'string' || !/^[a-f0-9]{12}$/.test(connectionId)))
    || ((ownerSenderId !== undefined || ownerRouteKey !== undefined)
      && (!isPluginImSenderId(ownerSenderId) || !isPluginImExternalId(ownerRouteKey)))) {
    throwIpcError('INVALID_PARAMS', 'INVALID_IM_BINDING');
  }
  const assertOwner = pluginImOwnerGuard();
  const plugin = ports?.readPlugin(pluginId);
  if (!plugin?.enabled) throwIpcError('PERMISSION_DENIED', 'IM_PLUGIN_UNAVAILABLE');
  const assertCurrent = () => {
    assertOwner();
    const current = ports?.readPlugin(pluginId);
    if (!current?.enabled || current.approval !== plugin.approval) {
      throwIpcError('PERMISSION_DENIED', 'IM_PLUGIN_UNAVAILABLE');
    }
  };
  assertCurrent();
  await requireActiveBot(botId);
  const input: BotImPluginBindInput = {
    channel: 'plugin', botId, pluginId, connectionId, allowGroupPluginTools,
    ...(isPluginImExternalId(ownerSenderId) && isPluginImExternalId(ownerRouteKey) ? { ownerSenderId, ownerRouteKey } : {}),
  };
  await connectPluginImBinding(input, plugin.name, assertCurrent);
  assertCurrent();
  ports?.send(pluginId, { type: PLUGIN_IM_BINDINGS_CHANGED });
  ports?.changed();
}

export async function unbindPluginImConnection(id: string): Promise<void> {
  await disconnectBindings(entry => entry.id === id);
}

export async function unbindPluginImConnectionsForBot(botId: string): Promise<void> {
  if (!ports || !listPluginImBindings().some((entry) => entry.botId === botId && entry.active)) return;
  await disconnectBindings(entry => entry.botId === botId);
}

async function disconnectBindings(matches: (entry: PluginImBinding) => boolean): Promise<void> {
  const assertOwner = pluginImOwnerGuard();
  const affected = await disconnectPluginImBindings(matches);
  assertOwner();
  for (const pluginId of affected) ports?.send(pluginId, { type: PLUGIN_IM_BINDINGS_CHANGED });
  ports?.changed();
}

export function assertPluginImBinding(pluginId: string, botId: string, expectedGeneration?: string): PluginImBinding {
  if (!ports?.readPlugin(pluginId)?.enabled) throwIpcError('PERMISSION_DENIED', 'IM_PLUGIN_UNAVAILABLE');
  const binding = readPluginImBindings().find((entry) => entry.active && entry.pluginId === pluginId && entry.botId === botId);
  if (!binding || (expectedGeneration !== undefined && binding.generation !== expectedGeneration)) {
    throwIpcError('PERMISSION_DENIED', 'IM_BINDING_REQUIRED');
  }
  return binding;
}

function bindingGuard(binding: PluginImBinding): () => void {
  const assertOwner = pluginImOwnerGuard();
  return () => {
    assertOwner();
    assertPluginImBinding(binding.pluginId, binding.botId, binding.generation);
  };
}

function routeFor(binding: PluginImBinding, lane: Pick<PluginImLaneView, 'routeKey' | 'chatType' | 'isOwnerLane' | 'permissionMode'>): string {
  const sender = lane.isOwnerLane ? binding.ownerSenderId : undefined;
  const key = createHash('sha256').update(JSON.stringify([lane.chatType, lane.routeKey, sender])).digest('hex');
  const permission = lane.isOwnerLane && lane.permissionMode ? `:${lane.permissionMode}` : '';
  return `im:plugin:${binding.id}:${lane.isOwnerLane ? 'owner' : 'guest'}:${key}${permission}`;
}

export function readPluginImLaneModelOverride(botId: string, sessionId: string, routeKey: string | null) {
  if (!routeKey?.startsWith('im:plugin:')) return null;
  const binding = listPluginImBindings().find((entry) => entry.botId === botId && routeKey.startsWith(`im:plugin:${entry.id}:`));
  const lane = binding?.lanes.find((entry) => entry.sessionId === sessionId);
  const route = lane?.routeOverride;
  if (!binding || !lane || !route || routeFor(binding, lane) !== routeKey) return null;
  return normalizeBotModelRoute({ ...route, harness: route.agentKind === 'cc' ? 'claude' : route.agentKind });
}

async function currentSession(binding: PluginImBinding, lane: PluginImStoredLane): Promise<string | null> {
  if (lane.target === 'channel') return findBotChannelLaneSession(binding.botId, routeFor(binding, lane));
  const result = await resolveBotCanonicalSession(binding.botId);
  return result.status === 'resolved' ? result.sessionId : null;
}

export async function findPluginImLane(pluginId: string, ref: PluginImLaneRef) {
  const binding = assertPluginImBinding(pluginId, ref.botId);
  const assertCurrent = bindingGuard(binding);
  const lane = binding.lanes.find((entry) => entry.routeKey === ref.routeKey);
  if (!lane) throwIpcError('NOT_FOUND', 'LANE_NOT_FOUND');
  await requireActiveBot(ref.botId);
  assertCurrent();
  if (await currentSession(binding, lane) !== lane.sessionId) throwIpcError('NOT_FOUND', 'LANE_NOT_FOUND');
  assertCurrent();
  return { ...lane, binding, assertCurrent };
}

function serial<T>(key: string, op: () => Promise<T>): Promise<T> {
  const result = (operations.get(key) ?? Promise.resolve()).catch(() => {}).then(op);
  operations.set(key, result);
  const finish = () => { if (operations.get(key) === result) operations.delete(key); };
  void result.then(finish, finish);
  return result;
}

function publicLane({ archived: _archived, ...lane }: PluginImStoredLane): PluginImLaneView {
  return lane;
}

export async function reportPluginImStatus(pluginId: string, request: PluginImLaneRequestOf<'reportStatus'>): Promise<{ reported: true }> {
  const binding = assertPluginImBinding(pluginId, request.botId);
  const assertCurrent = bindingGuard(binding);
  await requireActiveBot(request.botId);
  await updatePluginImBinding(binding, (current) => {
    current.status = { kind: request.status, ...(request.detail !== undefined ? { detail: request.detail } : {}) };
  }, assertCurrent);
  ports?.changed();
  return { reported: true };
}

export async function ensurePluginImLane(
  pluginId: string, request: PluginImLaneRequestOf<'ensureLane'>, applyModel?: ApplyPluginImLaneModel,
): Promise<PluginImLaneView> {
  const binding = assertPluginImBinding(pluginId, request.botId);
  const assertCurrent = bindingGuard(binding);
  return serial(binding.id, async () => {
    assertCurrent();
    await requireActiveBot(binding.botId);
    assertCurrent();
    const current = assertPluginImBinding(pluginId, binding.botId, binding.generation);
    const isOwnerLane = request.chatType === 'direct' && current.ownerRouteKey === request.routeKey;
    if (request.senderId !== undefined && current.ownerRouteKey === request.routeKey
      && (!isOwnerLane || request.senderId !== current.ownerSenderId)) throwIpcError('PERMISSION_DENIED', 'IM_OWNER_CHAT_REQUIRED');
    const target = request.target ?? 'channel';
    if (target === 'canonical' && !isOwnerLane) throwIpcError('PERMISSION_DENIED', 'IM_OWNER_CHAT_REQUIRED');
    const permissionMode = request.permissionMode ?? request.routeOverride?.permissionMode;
    if (request.permissionMode && request.routeOverride?.permissionMode && request.permissionMode !== request.routeOverride.permissionMode) {
      throwIpcError('INVALID_PARAMS', 'IM_PERMISSION_CONFLICT');
    }
    const laneModeCap = evaluateTurnExecutionPolicy(
      adaptPluginImToExecutionSubject({ senderIsOwner: isOwnerLane }),
    ).permissionModeCap;
    if ((laneModeCap !== undefined && permissionMode !== undefined && permissionMode !== laneModeCap)
      || request.routeOverride?.permissionGrant) {
      throwIpcError('PERMISSION_DENIED', 'CONFIRMATION_REQUIRED');
    }
    if (target === 'canonical' && (request.routeOverride || permissionMode)) {
      throwIpcError('INVALID_PARAMS', 'IM_CANONICAL_CONTROL_UNAVAILABLE');
    }
    const existing = current.lanes.find((lane) => lane.routeKey === request.routeKey);
    if (existing && (existing.target !== target || existing.chatType !== request.chatType || existing.isOwnerLane !== isOwnerLane)) {
      throwIpcError('INVALID_PARAMS', 'IM_LANE_ROUTE_CONFLICT');
    }
    if (existing && await currentSession(current, existing) === existing.sessionId) {
      assertCurrent();
      return publicLane(existing);
    }
    assertCurrent();
    const initial = { botId: binding.botId, routeKey: request.routeKey, chatType: request.chatType,
      target, title: request.title ?? request.routeKey, isOwnerLane, permissionMode, revision: (existing?.revision ?? 0) + 1 };
    const ensured = target === 'canonical'
      ? await ensureBotCanonicalSession(binding.botId, { onCreated: broadcastSessionCreated, beforeRecovery: async () => assertCurrent() })
      : await ensureBotChannelLaneSession({
        botId: binding.botId, title: initial.title, routeKey: routeFor(current, initial),
        isolatedGuestWorkspace: isOwnerLane ? undefined : true, assertCurrent,
      });
    assertCurrent();
    if (!ensured.ok) throwIpcError('PRECONDITION_FAILED', ensured.errorCode);
    const lane: PluginImStoredLane = { ...initial, sessionId: ensured.sessionId, routeOverride: request.routeOverride?.route };
    if (lane.routeOverride) {
      if (!applyModel) throwIpcError('PRECONDITION_FAILED', 'IM_LANE_MODEL_UNAVAILABLE');
      await applyModel(lane.sessionId, lane.routeOverride, assertCurrent);
    }
    const view = await updatePluginImBinding(binding, (entry) => {
      entry.lanes = [...entry.lanes.filter((item) => item.routeKey !== lane.routeKey), lane];
      return publicLane(lane);
    }, assertCurrent);
    ports?.changed();
    return view;
  });
}

export async function listPluginImLanes(pluginId: string, request: PluginImLaneRequestOf<'listLanes'>): Promise<PluginImLaneView[]> {
  const binding = assertPluginImBinding(pluginId, request.botId);
  const assertCurrent = bindingGuard(binding);
  await requireActiveBot(binding.botId);
  assertCurrent();
  const scoped = await Promise.all(binding.lanes.map(async (lane) => ({
    lane, live: await currentSession(binding, lane) === lane.sessionId,
  })));
  assertCurrent();
  return scoped.filter(({ live }) => live).map(({ lane }) => publicLane(lane));
}

type ManageRequest = PluginImLaneRef & { expectedRevision: number };

async function modifyLane(
  binding: PluginImBinding, lane: PluginImStoredLane, action: 'archive' | 'reset' | 'model',
  guard: () => void, changeModel?: { route: PluginTaskRoute | 'plugin-default'; apply: ApplyPluginImLaneModel; restore?: RestorePluginImLaneModel },
): Promise<PluginImLaneView> {
  if (lane.target === 'canonical') throwIpcError('PERMISSION_DENIED', 'IM_CANONICAL_CONTROL_UNAVAILABLE');
  guard();
  const activeSession = await currentSession(binding, lane);
  guard();
  if (activeSession !== lane.sessionId) throwIpcError('NOT_FOUND', 'LANE_NOT_FOUND');
  let archived = lane.archived;
  if (action === 'archive') {
    const { messageId } = await readBotImLaneArchiveActivity(lane.sessionId);
    archived = { messageId };
  } else if (action === 'reset') {
    await restartBotImLaneSession(lane.sessionId, guard);
    archived = undefined;
  } else if (changeModel && changeModel.route !== 'plugin-default') {
    await changeModel.apply(lane.sessionId, changeModel.route, guard);
  }
  const routeOverride = changeModel
    ? changeModel.route === 'plugin-default' ? undefined : changeModel.route
    : lane.routeOverride;
  const persist = () => updatePluginImBinding(binding, (current) => {
    const index = current.lanes.findIndex((item) => item.sessionId === lane.sessionId);
    if (current.lanes[index]?.revision !== lane.revision) throwIpcError('PRECONDITION_FAILED', 'STALE_REVISION');
    const updated = { ...lane, archived, routeOverride, revision: lane.revision + Number(action !== 'archive') };
    current.lanes[index] = updated;
    return publicLane(updated);
  }, guard);
  if (changeModel?.route === 'plugin-default') {
    if (!changeModel.restore) throwIpcError('PRECONDITION_FAILED', 'IM_LANE_MODEL_UNAVAILABLE');
    return changeModel.restore(lane.sessionId, guard, persist);
  }
  return persist();
}

function pluginMutation(
  pluginId: string, request: ManageRequest, action: 'archive' | 'reset' | 'model',
  changeModel?: Parameters<typeof modifyLane>[4],
): Promise<PluginImLaneView> {
  const binding = assertPluginImBinding(pluginId, request.botId);
  const guard = bindingGuard(binding);
  return serial(binding.id, async () => {
    guard();
    const { binding: _binding, assertCurrent: _assertCurrent, ...lane } = await findPluginImLane(pluginId, request);
    guard();
    if (lane.revision !== request.expectedRevision) throwIpcError('PRECONDITION_FAILED', 'STALE_REVISION');
    const updated = await modifyLane(binding, lane, action, guard, changeModel);
    ports?.changed();
    return updated;
  });
}

export const archivePluginImLane = (pluginId: string, request: ManageRequest) => pluginMutation(pluginId, request, 'archive');
export const resetPluginImLane = (pluginId: string, request: ManageRequest) => pluginMutation(pluginId, request, 'reset');
export function setPluginImLaneModel(pluginId: string, request: PluginImLaneRequestOf<'setLaneModel'>, apply?: ApplyPluginImLaneModel, restore?: RestorePluginImLaneModel) {
  if (!apply) throwIpcError('PRECONDITION_FAILED', 'IM_LANE_MODEL_UNAVAILABLE');
  return pluginMutation(pluginId, request, 'model', { route: request.route, apply, restore });
}

function connectionForSettings(id: string): PluginImBinding {
  const binding = readPluginImBindings().find((entry) => entry.id === id && entry.active);
  if (!binding) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  return binding;
}

export async function listPluginImSettingsLanes(id: string): Promise<BotImConnectionLanesPayload> {
  const guard = pluginImOwnerGuard();
  const binding = connectionForSettings(id);
  const rows = await Promise.all(binding.lanes.map(async (lane) => {
    if (await currentSession(binding, lane) !== lane.sessionId) return null;
    if (lane.archived && !(await readBotImLaneArchiveActivity(lane.sessionId, lane.archived.messageId)).hasNewActivity) return null;
    const activity = await readBotImLaneActivity(lane.sessionId);
    return {
      sessionId: lane.sessionId, kind: lane.isOwnerLane ? 'owner-dm' as const : lane.chatType === 'group' ? 'group' as const : 'guest-dm' as const,
      chatId: lane.routeKey, threadId: null, name: lane.title, contextMessageCount: activity.contextMessageCount,
      state: isBotImLaneRunning(lane.sessionId) ? 'running' as const : activity.lastTurnFailed ? 'failed' as const : 'idle' as const,
      lastActivityAt: activity.lastActivityAt,
    };
  }));
  guard();
  return { connectionId: id, lanes: rows.filter((row) => row !== null)
    .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)) };
}

export function managePluginImSettingsLane(id: string, sessionId: string, action: 'archive' | 'reset'): Promise<BotImConnectionLanesPayload> {
  const assertOwner = pluginImOwnerGuard();
  return serial(id, async () => {
    assertOwner();
    const binding = connectionForSettings(id);
    const lane = binding.lanes.find((entry) => entry.sessionId === sessionId);
    if (!lane) throwIpcError('NOT_FOUND', 'LANE_NOT_FOUND');
    const guard = () => {
      assertOwner();
      if (connectionForSettings(id).generation !== binding.generation) throwIpcError('PRECONDITION_FAILED', 'CONNECTION_CHANGED');
    };
    await modifyLane(binding, lane, action, guard);
    return listPluginImSettingsLanes(id);
  });
}
