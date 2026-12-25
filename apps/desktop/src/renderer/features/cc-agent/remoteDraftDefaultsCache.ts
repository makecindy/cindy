import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { AgentKind } from '@/hooks/useAgentCapabilities';
import type { PermissionMode } from '@/lib/userPreferences.types';
import { equivalentPermissionModes, isSharedPermissionMode } from '@cindy/maker-shared/permission-mode';
import { isPluginEnginePermissionModeId, type PluginEnginePermissionModeId } from '../../../shared/pluginEngines';
import type { RemoteDraftDefaults } from './deviceLinkDraftDefaults';

const PENDING_PERMISSION_WRITE_TTL_MS = 10_000;

let owner = getDataOwnerGeneration();
let nextPendingPermissionToken = 0;
const cache = new Map<string, RemoteDraftDefaults | null>();
const selectedAgentKindCache = new Map<string, AgentKind>();
const pendingPermissionWrites = new Map<
  string,
  { token: number; permissionMode: PermissionMode; expiresAt: number }
>();
const permissionRollbackListeners = new Set<(deviceId: string) => void>();
const PERMISSION_BATCH_AGENTS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];

function currentCache() {
  if (!isDataOwnerGenerationCurrent(owner)) {
    cache.clear();
    selectedAgentKindCache.clear();
    pendingPermissionWrites.clear();
    owner = getDataOwnerGeneration();
  }
  return cache;
}

function isPersistablePluginPermissionMode(
  mode: unknown,
): mode is Exclude<PluginEnginePermissionModeId, 'plan'> {
  return isPluginEnginePermissionModeId(mode) && mode !== 'plan';
}

function expectedPermissionForAgent(agent: string, mode: PermissionMode): PermissionMode {
  return agent !== 'claude-code' && mode === 'acceptEdits' ? 'ask' : mode;
}

function permissionModesMatch(actual: string | undefined, expected: PermissionMode): boolean {
  if (!isSharedPermissionMode(actual) || !isSharedPermissionMode(expected)) return false;
  return equivalentPermissionModes(expected).includes(actual);
}

function patchPluginEnginePermission(
  selection: RemoteDraftDefaults['selectedPluginEngine'],
  mode: PermissionMode,
): RemoteDraftDefaults['selectedPluginEngine'] {
  if (!selection) return selection;
  const { permissionMode: _previous, ...rest } = selection;
  return isPersistablePluginPermissionMode(mode) ? { ...rest, permissionMode: mode } : rest;
}

function overlayPendingPermission(
  agent: string,
  value: RemoteDraftDefaults | null,
  permissionMode: PermissionMode,
): RemoteDraftDefaults | null {
  if (value === null) return null;
  return {
    ...value,
    permissionMode: expectedPermissionForAgent(agent, permissionMode),
    ...(value.selectedPluginEngine !== undefined
      ? { selectedPluginEngine: patchPluginEnginePermission(value.selectedPluginEngine, permissionMode) }
      : {}),
  };
}

function slotPendingConfirmation(
  agent: string,
  value: RemoteDraftDefaults,
  pendingMode: PermissionMode,
): { matches: boolean; canConfirm: boolean } {
  const expected = expectedPermissionForAgent(agent, pendingMode);
  const canConfirm = pendingMode !== 'acceptEdits' || agent === 'claude-code';
  const pluginMatches =
    !value.selectedPluginEngine?.permissionMode
    || !isPersistablePluginPermissionMode(pendingMode)
    || permissionModesMatch(value.selectedPluginEngine.permissionMode, pendingMode);
  return {
    matches: permissionModesMatch(value.permissionMode, expected) && pluginMatches,
    canConfirm,
  };
}

function readActivePendingPermission(deviceId: string) {
  currentCache();
  const pending = pendingPermissionWrites.get(deviceId);
  if (!pending) return undefined;
  if (Date.now() >= pending.expiresAt) {
    pendingPermissionWrites.delete(deviceId);
    return undefined;
  }
  return pending;
}

function isRejectedByTransaction(
  deviceId: string,
  value: RemoteDraftDefaults | null,
  transaction?: { deviceId: string; status: string; enabled?: boolean } | null,
): boolean {
  return Boolean(
    transaction?.deviceId === deviceId
    && transaction.status !== 'committed'
    && value?.worktreeEnabled !== transaction.enabled,
  );
}

export function rememberRemoteDraftPermission(deviceId: string, permissionMode: PermissionMode): number | null {
  if (!isSharedPermissionMode(permissionMode) || permissionMode === 'plan') return null;
  const defaults = currentCache();
  const token = ++nextPendingPermissionToken;
  pendingPermissionWrites.set(deviceId, {
    token,
    permissionMode,
    expiresAt: Date.now() + PENDING_PERMISSION_WRITE_TTL_MS,
  });
  for (const [key, entry] of defaults.entries()) {
    if (!key.startsWith(`${deviceId}:`) || !entry) continue;
    const agent = key.slice(deviceId.length + 1);
    defaults.set(key, overlayPendingPermission(agent, entry, permissionMode));
  }
  return token;
}

export function rollbackRemoteDraftPermission(deviceId: string, token: number | null): void {
  if (token === null) return;
  currentCache();
  const pending = pendingPermissionWrites.get(deviceId);
  if (!pending || pending.token !== token) return;
  pendingPermissionWrites.delete(deviceId);
  forgetRemoteDraftDefaults(deviceId);
  for (const listener of permissionRollbackListeners) listener(deviceId);
}

export function subscribeRemoteDraftPermissionRollback(listener: (deviceId: string) => void): () => void {
  permissionRollbackListeners.add(listener);
  return () => {
    permissionRollbackListeners.delete(listener);
  };
}

export function reconcileRemoteDraftPermissionBatch(
  deviceId: string,
  entries: ReadonlyArray<readonly [string, RemoteDraftDefaults | null]>,
  transaction?: { deviceId: string; status: string; enabled?: boolean } | null,
): void {
  const pending = readActivePendingPermission(deviceId);
  if (!pending) return;
  if (!PERMISSION_BATCH_AGENTS.every((agent) => entries.some(([entryAgent]) => entryAgent === agent))) return;
  let hasConfirmingSlot = false;
  for (const [agent, value] of entries) {
    if (isRejectedByTransaction(deviceId, value, transaction)) return;
    if (isUnpublishedRemoteDraftDefaults(value) || value === null) return;
    const { matches, canConfirm } = slotPendingConfirmation(agent, value, pending.permissionMode);
    if (!matches) return;
    if (canConfirm) hasConfirmingSlot = true;
  }
  if (hasConfirmingSlot) {
    pendingPermissionWrites.delete(deviceId);
  }
}

export function applyPendingRemoteDraftPermission(
  deviceId: string,
  agent: string,
  value: RemoteDraftDefaults | null,
): RemoteDraftDefaults | null {
  currentCache();
  const pending = pendingPermissionWrites.get(deviceId);
  if (!pending || Date.now() >= pending.expiresAt) return value;
  return overlayPendingPermission(agent, value, pending.permissionMode);
}

export function getRemoteDraftDefaults(deviceId: string, agent: string): RemoteDraftDefaults | null | undefined {
  return currentCache().get(`${deviceId}:${agent}`);
}

export function getCachedRemoteSelectedAgentKind(deviceId: string): AgentKind | undefined {
  currentCache();
  return selectedAgentKindCache.get(deviceId);
}

export function isUnpublishedRemoteDraftDefaults(value: RemoteDraftDefaults | null): boolean {
  return value !== null && Object.keys(value).length === 0;
}

export function getRemoteDraftEngineConfirmation(deviceId: string, value: RemoteDraftDefaults | null) {
  return {
    deviceId,
    selectedAgentKind: value?.selectedAgentKind,
    ...(isUnpublishedRemoteDraftDefaults(value) ? { unpublished: true as const } : {}),
  };
}

export function rememberRemoteDraftDefaults(
  deviceId: string,
  agent: string,
  value: RemoteDraftDefaults | null,
  transaction?: { deviceId: string; status: string; enabled?: boolean } | null,
  scope: 'all' | 'slot' | 'engine' = 'all',
): boolean {
  if (isRejectedByTransaction(deviceId, value, transaction)) return false;
  if (isUnpublishedRemoteDraftDefaults(value)) return false;
  const defaults = currentCache();
  let stored = value;
  if (scope !== 'engine') {
    const pending = readActivePendingPermission(deviceId);
    if (pending) {
      stored = overlayPendingPermission(agent, value, pending.permissionMode);
    }
    const { selectedAgentKind, ...slot } = stored ?? {};
    defaults.set(`${deviceId}:${agent}`, selectedAgentKind === undefined ? stored : slot);
  }
  if (scope !== 'slot') {
    const selectedAgentKind = stored?.selectedAgentKind;
    if (selectedAgentKind) selectedAgentKindCache.set(deviceId, selectedAgentKind);
    else selectedAgentKindCache.delete(deviceId);
  }
  return true;
}

export function forgetRemoteDraftDefaults(deviceId: string): void {
  for (const key of currentCache().keys()) {
    if (key.startsWith(`${deviceId}:`)) cache.delete(key);
  }
  selectedAgentKindCache.delete(deviceId);
}
