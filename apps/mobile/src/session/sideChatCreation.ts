import AsyncStorage from '@react-native-async-storage/async-storage';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { clearComposerDraft } from './composerDraftStore';
import { createNewSessionId } from './newSessionCreation';
import { remoteSessionStore } from './remoteSessionStore';
import type { RemoteSession } from './types';

type Device = { deviceId: string; deviceName: string };
type Maker = Pick<MobileMakerTransport, 'createSideChat'>;
type SavedChild = { id: string; createdAt: string };
export interface RunSideChatCreationOptions {
  /** Best-effort host cleanup if the user discarded this draft while its fork RPC was in flight. */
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

// Serialize only mutations to this parent's list. The editor and network fork
// each have their own lifetime. Store identities only; normal composer/outbox
// storage owns the user's text and attachment bytes.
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

export function sideChatErrorKey(error: unknown) {
  if (/CHANNEL_NOT_ALLOWED|UNSUPPORTED_CAPABILITY|No handler/.test(String(error))) return 'session.sideChat.unsupported';
  if (/NO_PRIOR_ASSISTANT/.test(String(error))) return 'session.sideChat.waitForReply';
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
  } catch (error) {
    if (!isMobileAuthOwnerCurrent(owner) || discarded.has(operation)) return;
    // The host list may already have confirmed this child while its creation reply was in transit.
    const mirrored = readSideChatCreationSession(child.id, [deviceId]);
    if (!mirrored || mirrored.pendingLocalCreation) {
      remoteSessionStore.upsertDeviceSession(deviceId, deviceName, { ...pending, sideChatCreationError: sideChatErrorKey(error) });
      return;
    }
  } finally {
    running.delete(operation);
    discarded.delete(operation);
  }
  // A missed cleanup is reconciled against the host list when the picker opens.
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

/** Discard an unconfirmed local side-chat draft, fencing any in-flight creation RPC. */
export async function discardPendingSideChat(
  child: Pick<RemoteSession, 'id' | 'parentSessionId'>,
  deviceId: string,
  options?: { applyStoreRemoval?: boolean },
): Promise<void> {
  const parentId = child.parentSessionId;
  if (!parentId) return;
  const owner = getMobileAuthOwner();
  const key = storageKey(owner, deviceId, parentId);
  const operation = operationKey(key, owner, child.id);
  if (running.has(operation)) discarded.add(operation);
  clearComposerDraft(child.id);
  await updateSaved(key, rows => rows.filter(row => row.id !== child.id)).catch(() => {});
  if (!isMobileAuthOwnerCurrent(owner)) return;
  if (options?.applyStoreRemoval !== false) {
    remoteSessionStore.applySessionPatch(deviceId, child.id, { status: 'deleted' });
  }
}

export type SideChatMenuAction = 'create' | 'picker';

export interface PendingSideChatMenuState {
  pending: boolean;
}

/**
 * Resolve what tapping the session menu's side-chat entry should do:
 * - Active main tasks jump straight into a new side chat; existing follow-ups
 *   already have their own summary bar above the composer.
 * - Inside a side chat or on a non-active task, open the picker so the user
 *   can switch between sibling follow-ups or inspect archived history.
 */
export function resolveSideChatMenuAction(
  session: Pick<RemoteSession, 'source' | 'status'> | null | undefined,
): SideChatMenuAction {
  return session && session.source !== 'side-chat' && session.status === 'active'
    ? 'create'
    : 'picker';
}

/**
 * Consume a pending side-chat menu tap once the menu sheet finishes dismissing.
 * Clearing the flag atomically prevents duplicate native dismissal callbacks
 * from creating two follow-ups, while re-evaluating against live task state
 * avoids starting a doomed fork if the task became archived or ineligible.
 */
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

/** Read unfinished draft IDs saved for this parent so the summary bar stays discoverable after restart. */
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

/** Restore unfinished drafts to the picker, including after an app restart.
 * Merely looking at the list must never start another fork. */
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
