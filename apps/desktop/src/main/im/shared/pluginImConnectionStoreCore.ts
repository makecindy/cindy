import { randomBytes } from 'node:crypto';

import {
  BOT_IM_PLUGIN_STATUSES,
  isPluginImExternalId,
  type BotImPluginBindInput,
  type BotImPluginStatus,
} from '../../../shared/botImConnection.js';
import type { PluginImLaneView } from '../../../shared/pluginTasks.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../appSessionState.js';
import { desktopMakerLogger } from '../../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../../maker-host/override-settings-file.js';
import { throwIpcError } from '../../utils/ipcValidate.js';

export interface PluginImBinding {
  id: string;
  botId: string;
  pluginId: string;
  name: string;
  generation: string;
  active: boolean;
  ownerSenderId?: string;
  allowGroupPluginTools?: boolean;
  ownerRouteKey?: string;
  status: BotImPluginStatus;
  lanes: PluginImStoredLane[];
}

export interface PluginImStoredLane extends PluginImLaneView {
  archived?: { messageId: string | null };
}

const MAX_BYTES = 1024 * 1024;
const isId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{12}$/.test(value);
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

function normalizeDocument(value: unknown): { bindings: PluginImBinding[] } {
  if (!isRecord(value) || !Array.isArray(value.bindings)) return { bindings: [] };
  return {
    bindings: value.bindings.flatMap((entry: unknown): PluginImBinding[] => {
      if (!isRecord(entry) || !isId(entry.id) || !isId(entry.generation)
        || !isPluginImExternalId(entry.botId) || !isPluginImExternalId(entry.pluginId)
        || typeof entry.name !== 'string' || typeof entry.active !== 'boolean') return [];
      const status = isRecord(entry.status)
        ? BOT_IM_PLUGIN_STATUSES.find((kind) => kind === (entry.status as Record<string, unknown>).kind)
        : undefined;
      const owner = isPluginImExternalId(entry.ownerSenderId) && isPluginImExternalId(entry.ownerRouteKey)
        ? { ownerSenderId: entry.ownerSenderId, ownerRouteKey: entry.ownerRouteKey } : {};
      const lanes = Array.isArray(entry.lanes) ? entry.lanes.filter((lane: unknown): lane is PluginImStoredLane =>
        isRecord(lane) && lane.botId === entry.botId && isPluginImExternalId(lane.routeKey)
        && isPluginImExternalId(lane.sessionId) && typeof lane.title === 'string'
        && (lane.target === 'channel' || lane.target === 'canonical')
        && (lane.chatType === 'direct' || lane.chatType === 'group')
        && typeof lane.isOwnerLane === 'boolean' && Number.isSafeInteger(lane.revision)) : [];
      const detail = isRecord(entry.status) && typeof entry.status.detail === 'string' ? entry.status.detail : undefined;
      return [{
        id: entry.id, botId: entry.botId, pluginId: entry.pluginId, generation: entry.generation,
        active: entry.active, name: entry.name, ...owner, lanes, allowGroupPluginTools: entry.allowGroupPluginTools === true,
        status: { kind: status ?? 'idle', ...(detail ? { detail } : {}) },
      }];
    }),
  };
}

const file = createOverrideSettingsFile({
  filePath: () => ownerScopedUserDataPath('plugin-im-connections.json'),
  defaults: () => ({ bindings: [] as PluginImBinding[] }),
  normalize: normalizeDocument,
  log: desktopMakerLogger.child('plugin-im-connections'),
  label: 'plugin-im-connections',
  scopeKey: activeOwnerScopeKey,
  maxBytes: MAX_BYTES,
  preserveUnreadableFile: true,
  logLoadedValue: false,
});

export function pluginImOwnerGuard(): () => void {
  const owner = activeOwnerScopeKey();
  return () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) {
      throwIpcError('PRECONDITION_FAILED', 'OWNER_CHANGED');
    }
  };
}

export function readPluginImBindings(): PluginImBinding[] {
  if (isAppSessionBoundaryPending()) return [];
  const snapshot = file.inspect();
  if (snapshot.status === 'unreadable') throwIpcError('PRECONDITION_FAILED', 'IM_BINDINGS_UNAVAILABLE');
  return snapshot.value.bindings;
}

export function listPluginImBindings(): PluginImBinding[] {
  return isAppSessionBoundaryPending() ? [] : file.read().bindings;
}

async function updateBindings<T>(update: (entries: PluginImBinding[]) => T, assertCurrent = pluginImOwnerGuard()): Promise<T> {
  let result!: T;
  assertCurrent();
  await file.commitAtomic(({ value }) => {
    assertCurrent();
    const bindings = [...value.bindings];
    result = update(bindings);
    if (Buffer.byteLength(JSON.stringify({ bindings }, null, 2)) > MAX_BYTES - 1024) {
      throwIpcError('PRECONDITION_FAILED', 'IM_BINDINGS_CAPACITY_REACHED');
    }
    return { set: { bindings } };
  }, { assertCurrent });
  assertCurrent();
  return result;
}

export function connectPluginImBinding(input: BotImPluginBindInput, name: string, assertCurrent?: () => void): Promise<PluginImBinding> {
  return updateBindings((bindings) => {
    const index = bindings.findIndex((entry) => entry.botId === input.botId && entry.pluginId === input.pluginId);
    const previous = bindings[index];
    if (input.connectionId !== undefined && (!previous?.active || previous.id !== input.connectionId)) {
      throwIpcError('NOT_FOUND', 'IM_BINDING_REQUIRED');
    }
    const samePairedChat = previous?.ownerSenderId === input.ownerSenderId && previous?.ownerRouteKey === input.ownerRouteKey;
    const allowGroupPluginTools = input.allowGroupPluginTools === true;
    const sameTools = (previous?.allowGroupPluginTools === true) === allowGroupPluginTools;
    if (previous?.active && (input.connectionId === undefined || (samePairedChat && sameTools))) return previous;
    const binding: PluginImBinding = {
      id: previous?.id ?? randomBytes(6).toString('hex'),
      generation: randomBytes(6).toString('hex'),
      botId: input.botId,
      pluginId: input.pluginId,
      name,
      active: true,
      ownerSenderId: input.ownerSenderId,
      allowGroupPluginTools,
      ownerRouteKey: input.ownerRouteKey,
      status: previous?.active ? previous.status : { kind: 'idle' },
      lanes: previous?.lanes.filter((lane) => samePairedChat || (!lane.isOwnerLane && lane.routeKey !== input.ownerRouteKey)) ?? [],
    };
    if (previous) bindings[index] = binding;
    else bindings.push(binding);
    return binding;
  }, assertCurrent);
}

export function disconnectPluginImBindings(filter: (binding: PluginImBinding) => boolean): Promise<string[]> {
  return updateBindings((bindings) => {
    const pluginIds = new Set<string>();
    for (const [index, binding] of bindings.entries()) {
      if (!binding.active || !filter(binding)) continue;
      bindings[index] = { ...binding, active: false };
      pluginIds.add(binding.pluginId);
    }
    return [...pluginIds];
  });
}

export function updatePluginImBinding<T>(
  expected: PluginImBinding,
  update: (binding: PluginImBinding) => T,
  assertCurrent: () => void,
): Promise<T> {
  return updateBindings((bindings) => {
    const binding = bindings.find(({ id }) => id === expected.id);
    if (!binding?.active || binding.generation !== expected.generation) {
      throwIpcError('PERMISSION_DENIED', 'IM_BINDING_REQUIRED');
    }
    return update(binding);
  }, assertCurrent);
}
