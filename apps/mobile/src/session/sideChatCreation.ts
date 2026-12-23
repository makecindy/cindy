import AsyncStorage from '@react-native-async-storage/async-storage';
import { isCodexResumeNotReadyProjectionError } from '@cindy/maker-shared/agent-input-projection';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { clearComposerDraft } from './composerDraftStore';
import { createNewSessionId } from './newSessionCreation';
import { remoteSessionStore } from './remoteSessionStore';
import {
  captureSideChatsCacheScope,
  isSideChatsCacheScopeCurrent,
  removeCachedSideChatRow,
  upsertCachedSideChatRow,
} from './sideChatsCache';
import type { RemoteSession } from './types';

type Device = { deviceId: string; deviceName: string };
type Maker = Pick<MobileMakerTransport, 'createSideChat'>;
type SavedChild = { id: string; createdAt: string };
export interface RunSideChatCreationOptions {
  cleanupDiscarded?: (childId: string) => Promise<void>;
}
const writes = new Map<string, Promise<void>>();
const running = new Set<string>();
const discarded = new Set<string>();
const pendingListeners = new Set<() => void>();

function notifyPendingListeners() {
  for (const listener of pendingListeners) listener();
}

export function subscribePendingSideChats(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => { pendingListeners.delete(listener); };
}

function storageKey(owner: MobileAuthOwnerGeneration, deviceId: string, parentId: string) {
  return 'cindy.sideChatCreation.v1.' + JSON.stringify([owner.accountKey, deviceId, parentId]);
}

function operationKey(key: string, owner: MobileAuthOwnerGeneration, childId: string) {
  return JSON.stringify([key, owner.generation, childId]);
}

async function readSaved(key: string): Promise<SavedChild[]> {
  const raw = await AsyncStorage.getItem(key);
  if (!raw) return [];
  let rows: unknown;
  try { rows = JSON.parse(raw); } catch { return []; }
  return Array.isArray(rows) ? rows.filter((row): row is SavedChild =>
    typeof row?.id === 'string' && typeof row.createdAt === 'string') : [];
}

function updateSaved(key: string, update: (rows: SavedChild[]) => SavedChild[]): Promise<void> {
  const next = (writes.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const before = await readSaved(key);
    const rows = update(before);
    if (rows.length) await AsyncStorage.setItem(key, JSON.stringify(rows));
    else await AsyncStorage.removeItem(key);
    if (before.length !== rows.length || before.some((row, index) => row.id !== rows[index]?.id)) {
      notifyPendingListeners();
    }
  });
  writes.set(key, next);
  return next.finally(() => { if (writes.get(key) === next) writes.delete(key); });
}

function preview(parent: RemoteSession, saved: SavedChild): RemoteSession {
  return {
    ...saved, parentSessionId: parent.id, source: 'side-chat', status: 'active',
    title: parent.title, userId: parent.userId, agentKind: parent.agentKind,
    model: parent.model, providerId: parent.providerId, permissionMode: parent.permissionMode,
    effort: parent.effort, fastMode: parent.fastMode, workspaceKind: parent.workspaceKind,
    workingDir: parent.workingDir, agentDeviceId: parent.agentDeviceId, extraDirs: parent.extraDirs,
    updatedAt: saved.createdAt, userSendAt: null, pendingLocalCreation: true,
  };
}

export function sideChatErrorKey(error: unknown): NonNullable<RemoteSession['sideChatCreationError']> {
  const raw = String(error);
  if (/CHANNEL_NOT_ALLOWED|UNSUPPORTED_CAPABILITY|No handler/.test(raw)) return 'session.sideChat.unsupported';
  if (/NO_PRIOR_ASSISTANT/.test(raw)) return 'session.sideChat.waitForReply';
  if (/CODEX_FORK_STATE_UNAVAILABLE/.test(raw)) {
    return isCodexResumeNotReadyProjectionError(raw)
      ? 'message.queue.codexResumeNotReady'
      : 'session.sideChat.unavailable';
  }
  if (/FORK_UNSUPPORTED_HISTORY/.test(raw)) return 'session.sideChat.unavailable';
  return 'session.sideChat.createFailed';
}

export function startSideChatCreation(
  parent: RemoteSession,
  device: Device,
  maker: Maker,
  options?: RunSideChatCreationOptions,
): RemoteSession {
  const child = preview(parent, { id: createNewSessionId(), createdAt: new Date().toISOString() });
  void runSideChatCreation(child, device, maker, options);
  return child;
}

export function readSideChatCreationSession(childId: string, deviceIds: readonly string[]): RemoteSession | undefined {
  return remoteSessionStore.getSessions().find(row => row.id === childId
    && deviceIds.some(deviceId => row.deviceLinkDeviceId === deviceId || row.canonicalDeviceId === deviceId));
}

function cacheDeviceIdsForSideChat(
  deviceId: string,
  parentId: string,
  row?: RemoteSession | null,
): string[] {
  const storedParent = readSideChatCreationSession(parentId, [deviceId]);
  const ids = new Set<string>();
  for (const candidate of [
    deviceId,
    row?.canonicalDeviceId,
    row?.deviceLinkDeviceId,
    storedParent?.canonicalDeviceId,
    storedParent?.deviceLinkDeviceId,
  ]) {
    const trimmed = candidate?.trim();
    if (trimmed) ids.add(trimmed);
  }
  return [...ids];
}

function captureCacheTargets(deviceId: string, parentId: string, row?: RemoteSession) {
  const ids = cacheDeviceIdsForSideChat(deviceId, parentId, row);
  const source = captureSideChatsCacheScope(deviceId.trim());
  const authorized = revokedDevicesStore.captureRevocationCheck();
  return (confirmed?: RemoteSession) => {
    if (!isSideChatsCacheScopeCurrent(source)) return [];
    const targets = confirmed ? cacheDeviceIdsForSideChat(deviceId, parentId, confirmed) : ids;
    return targets.filter(authorized).map(captureSideChatsCacheScope).filter(scope => scope !== null);
  };
}

export async function retrySideChatCreation(
  childId: string,
  device: Device,
  maker: Maker,
  options?: RunSideChatCreationOptions,
): Promise<void> {
  const child = readSideChatCreationSession(childId, [device.deviceId]);
  if (!child?.sideChatCreationError || child.status !== 'active') return;
  await runSideChatCreation(child, device, maker, options);
}

async function runSideChatCreation(
  child: RemoteSession,
  device: Device,
  maker: Maker,
  options?: RunSideChatCreationOptions,
): Promise<void> {
  if (!child.pendingLocalCreation || child.source !== 'side-chat' || !child.parentSessionId) return;
  const parentId = child.parentSessionId;
  const owner = getMobileAuthOwner();
  const { deviceId, deviceName } = device;
  const cacheTargets = captureCacheTargets(deviceId, parentId, child);
  const key = storageKey(owner, deviceId, parentId);
  const operation = operationKey(key, owner, child.id);
  if (running.has(operation) || discarded.has(operation)) return;
  running.add(operation);
  const pending = { ...child, sideChatCreationError: undefined };
  remoteSessionStore.upsertDeviceSession(deviceId, deviceName, pending);
  try {
    await updateSaved(key, rows => rows.some(row => row.id === child.id) ? rows : [
      ...rows, { id: child.id, createdAt: child.createdAt },
    ]);
    if (!isMobileAuthOwnerCurrent(owner)) return;
    if (discarded.has(operation)) {
      await updateSaved(key, rows => rows.filter(row => row.id !== child.id)).catch(() => {});
      return;
    }
    const ready = await maker.createSideChat(parentId, child.id);
    if (!isMobileAuthOwnerCurrent(owner)) return;
    if (discarded.has(operation)) {
      await updateSaved(key, rows => rows.filter(row => row.id !== child.id)).catch(() => {});
      if (ready.id === child.id && ready.source === 'side-chat' && ready.parentSessionId === parentId) {
        void options?.cleanupDiscarded?.(child.id).catch(() => {});
      }
      return;
    }
    if (ready.id !== child.id || ready.source !== 'side-chat' || ready.parentSessionId !== parentId) {
      throw new Error('Unexpected side chat identity');
    }
    remoteSessionStore.upsertDeviceSession(deviceId, deviceName, ready);
    const confirmed = readSideChatCreationSession(child.id, [deviceId]) ?? ready;
    for (const cacheScope of cacheTargets(confirmed)) {
      upsertCachedSideChatRow(cacheScope.deviceId, parentId, confirmed, cacheScope);
    }
  } catch (error) {
    if (!isMobileAuthOwnerCurrent(owner) || discarded.has(operation)) return;
    const mirrored = readSideChatCreationSession(child.id, [deviceId]);
    if (!mirrored || mirrored.pendingLocalCreation) {
      remoteSessionStore.upsertDeviceSession(deviceId, deviceName, { ...pending, sideChatCreationError: sideChatErrorKey(error) });
      return;
    }
    for (const cacheScope of cacheTargets(mirrored)) {
      upsertCachedSideChatRow(cacheScope.deviceId, parentId, mirrored, cacheScope);
    }
  } finally {
    running.delete(operation);
    discarded.delete(operation);
  }
  await updateSaved(key, rows => rows.filter(row => row.id !== child.id)).catch(() => {});
}

export async function removePendingSideChatId(
  deviceId: string,
  parentId: string,
  childId: string,
): Promise<void> {
  const owner = getMobileAuthOwner();
  const key = storageKey(owner, deviceId, parentId);
  await updateSaved(key, rows => rows.filter(row => row.id !== childId)).catch(() => {});
}

export async function discardPendingSideChat(
  child: Pick<RemoteSession, 'id' | 'parentSessionId'>,
  deviceId: string,
  options?: { applyStoreRemoval?: boolean },
): Promise<void> {
  const parentId = child.parentSessionId;
  if (!parentId) return;
  const owner = getMobileAuthOwner();
  const stored = readSideChatCreationSession(child.id, [deviceId]);
  const cacheTargets = captureCacheTargets(deviceId, parentId, stored);
  const key = storageKey(owner, deviceId, parentId);
  const operation = operationKey(key, owner, child.id);
  if (running.has(operation)) discarded.add(operation);
  clearComposerDraft(child.id);
  await updateSaved(key, rows => rows.filter(row => row.id !== child.id)).catch(() => {});
  if (!isMobileAuthOwnerCurrent(owner)) return;
  for (const cacheScope of cacheTargets()) {
    removeCachedSideChatRow(cacheScope.deviceId, parentId, child.id, cacheScope);
  }
  if (options?.applyStoreRemoval !== false) {
    remoteSessionStore.applySessionPatch(deviceId, child.id, { status: 'deleted' });
  }
}

export type SideChatMenuAction = 'create' | 'picker';

export interface PendingSideChatMenuState {
  pending: boolean;
}

export function resolveSideChatMenuAction(
  session: Pick<RemoteSession, 'source' | 'status'> | null | undefined,
): SideChatMenuAction {
  return session && session.source !== 'side-chat' && session.status === 'active'
    ? 'create'
    : 'picker';
}

export function consumePendingSideChatMenuAction(
  state: PendingSideChatMenuState,
  input: {
    canUseSideChats: boolean;
    usePickerFallback: boolean;
    session: Pick<RemoteSession, 'source' | 'status'> | null | undefined;
  },
): SideChatMenuAction | null {
  if (!state.pending) return null;
  state.pending = false;
  if (!input.canUseSideChats) return null;
  if (input.usePickerFallback) return 'picker';
  return resolveSideChatMenuAction(input.session);
}

export async function readPendingSideChatIds(
  deviceId: string,
  parentId: string,
  hostIds?: ReadonlySet<string>,
): Promise<string[]> {
  const owner = getMobileAuthOwner();
  const key = storageKey(owner, deviceId, parentId);
  await writes.get(key)?.catch(() => {});
  const saved = await readSaved(key).catch((): SavedChild[] => []);
  if (!isMobileAuthOwnerCurrent(owner)) return [];
  if (hostIds && saved.some(row => hostIds.has(row.id))) {
    void updateSaved(key, rows => rows.filter(row => !hostIds.has(row.id))).catch(() => {});
  }
  return saved
    .filter(row => !hostIds?.has(row.id) && !discarded.has(operationKey(key, owner, row.id)))
    .map(row => row.id);
}

export async function readPendingSideChats(parent: RemoteSession, deviceId: string, hostIds: ReadonlySet<string>): Promise<RemoteSession[]> {
  const owner = getMobileAuthOwner();
  const key = storageKey(owner, deviceId, parent.id);
  await writes.get(key)?.catch(() => {});
  const saved = await readSaved(key).catch((): SavedChild[] => []);
  if (!isMobileAuthOwnerCurrent(owner)) return [];
  if (saved.some(row => hostIds.has(row.id))) {
    void updateSaved(key, rows => rows.filter(row => !hostIds.has(row.id))).catch(() => {});
  }
  const children = new Map<string, RemoteSession>();
  for (const row of saved) {
    if (!hostIds.has(row.id) && !discarded.has(operationKey(key, owner, row.id))) {
      children.set(row.id, { ...preview(parent, row), sideChatCreationError: 'session.sideChat.createFailed' });
    }
  }
  for (const row of remoteSessionStore.getSessions()) {
    if ((row.deviceLinkDeviceId === deviceId || row.canonicalDeviceId === deviceId) && row.parentSessionId === parent.id
      && row.source === 'side-chat' && row.pendingLocalCreation && !hostIds.has(row.id)
      && !discarded.has(operationKey(key, owner, row.id))) children.set(row.id, row);
  }
  return [...children.values()];
}
