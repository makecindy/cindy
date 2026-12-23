import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { CODEX_RESUME_NOT_READY_WIRE_MESSAGE } from '@cindy/maker-shared/agent-input-projection';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { flushComposerDraftWrites, readComposerDraftSync, saveComposerDraft } from '@/session/composerDraftStore';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import {
  captureSideChatsCacheScope,
  putCachedSideChats,
  clearSideChatsCache,
  getCachedSideChats,
  upsertCachedSideChatRow,
} from '@/session/sideChatsCache';
import {
  consumePendingSideChatMenuAction,
  discardPendingSideChat,
  readPendingSideChatIds,
  readPendingSideChats,
  resolveSideChatMenuAction,
  retrySideChatCreation,
  sideChatErrorKey,
  startSideChatCreation,
  subscribePendingSideChats,
} from '@/session/sideChatCreation';
import type { RemoteSession } from '@/session/types';

const storage = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => storage.get(key) ?? null,
  setItem: async (key: string, value: string) => { storage.set(key, value); },
  removeItem: async (key: string) => { storage.delete(key); },
} }));
vi.mock('@/session/newSessionCreation', () => ({ createNewSessionId: () => randomUUID() }));

const parent: RemoteSession = {
  id: 'main', userId: 'user', title: 'Task', workingDir: '/project', workspaceKind: 'project',
  agentKind: 'cc', model: 'selected', effort: 'high', permissionMode: 'default', fastMode: false,
  status: 'active', userSendAt: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};
const device = { deviceId: 'computer', deviceName: 'Mac' };
const noHostChildren = new Set<string>();
function slowFork() {
  let finish!: (row: RemoteSession) => void;
  const createSideChat = vi.fn((_parent: string, _id?: string) =>
    new Promise<RemoteSession>(resolve => { finish = resolve; }));
  return { createSideChat, acknowledge: (id: string) => finish({ ...parent, id, parentSessionId: parent.id, source: 'side-chat' }) };
}
beforeEach(() => {
  revokedDevicesStore.clearAll();
  storage.clear();
  setMobileAuthOwner(parent.userId);
  clearSideChatsCache();
  remoteSessionStore.clear();
});

it('opens a writable child before the fork replies, retains the draft and binds the same session', async () => {
  const maker = slowFork();
  const preview = startSideChatCreation(parent, device, maker);
  expect(remoteSessionStore.getSessions()).toContainEqual(expect.objectContaining({
    id: preview.id, model: parent.model, pendingLocalCreation: true,
  }));
  saveComposerDraft(preview.id, '追问');
  await vi.waitFor(() => expect(maker.createSideChat).toHaveBeenCalledExactlyOnceWith(parent.id, preview.id));
  await retrySideChatCreation(preview.id, device, maker);
  expect(maker.createSideChat).toHaveBeenCalledOnce();
  expect((await readPendingSideChats(parent, device.deviceId, noHostChildren)).map(row => row.id)).toEqual([preview.id]);
  maker.acknowledge(preview.id);
  await vi.waitFor(() => expect(remoteSessionStore.getSessions()[0].pendingLocalCreation).toBeUndefined());
  expect(readComposerDraftSync(preview.id)).toBe('追问');
  await flushComposerDraftWrites(preview.id);
  expect(await readPendingSideChats(parent, device.deviceId, noHostChildren)).toEqual([]);
});

it('recovers a failed fork after leaving, then retries it without creating a second child', async () => {
  const failed = { createSideChat: vi.fn().mockRejectedValue(new Error('NO_PRIOR_ASSISTANT')) };
  const preview = startSideChatCreation(parent, device, failed);
  await vi.waitFor(() => expect(remoteSessionStore.getSessions()[0].sideChatCreationError).toBe('session.sideChat.waitForReply'));
  remoteSessionStore.clear();
  expect(await readPendingSideChats(parent, 'other-device', noHostChildren)).toEqual([]);
  const [restored] = await readPendingSideChats(parent, device.deviceId, noHostChildren);
  expect(restored).toMatchObject({ id: preview.id, pendingLocalCreation: true, sideChatCreationError: 'session.sideChat.createFailed' });
  remoteSessionStore.upsertDeviceSession(device.deviceId, device.deviceName, restored);
  const retry = slowFork();
  const finished = retrySideChatCreation(restored.id, device, retry);
  await vi.waitFor(() => expect(retry.createSideChat).toHaveBeenCalledExactlyOnceWith(parent.id, preview.id));
  retry.acknowledge(preview.id);
  await finished;
  expect(remoteSessionStore.getSessions().map(row => row.id)).toEqual([preview.id]);
});

it('ignores an old account’s late reply and keeps its unfinished IDs private', async () => {
  const maker = slowFork();
  const preview = startSideChatCreation(parent, device, maker);
  await vi.waitFor(() => expect(maker.createSideChat).toHaveBeenCalledOnce());
  setMobileAuthOwner('other');
  remoteSessionStore.clear();
  maker.acknowledge(preview.id);
  expect(await readPendingSideChats(parent, device.deviceId, noHostChildren)).toEqual([]);
  expect(remoteSessionStore.getSessions()).toEqual([]);
});

it.each([
  [{ source: undefined, status: 'active' as const }, 'create'],
  [{ source: 'desktop', status: 'active' as const }, 'create'],
  [{ source: 'side-chat', status: 'active' as const }, 'picker'],
  [{ source: 'side-chat', status: 'archived' as const }, 'picker'],
  [{ source: 'desktop', status: 'archived' as const }, 'picker'],
  [{ source: 'desktop', status: 'deleted' as const }, 'picker'],
  [null, 'picker'],
])('resolves side-chat menu action for %j to %s', (session, expected) => {
  expect(resolveSideChatMenuAction(session)).toBe(expected);
});

it('consumes a pending menu tap once and re-evaluates live task state at dismissal', () => {
  const pending = { pending: true };
  const input = { canUseSideChats: true, usePickerFallback: false, session: parent };
  expect(consumePendingSideChatMenuAction(pending, input)).toBe('create');
  expect(pending.pending).toBe(false);
  expect(consumePendingSideChatMenuAction(pending, input)).toBeNull();

  pending.pending = true;
  expect(consumePendingSideChatMenuAction(pending, { ...input, usePickerFallback: true })).toBe('picker');

  pending.pending = true;
  expect(consumePendingSideChatMenuAction(pending, {
    ...input,
    session: { ...parent, status: 'archived' },
  })).toBe('picker');

  pending.pending = true;
  expect(consumePendingSideChatMenuAction(pending, { ...input, canUseSideChats: false })).toBeNull();
  expect(pending.pending).toBe(false);
});

it('exposes persisted draft IDs for summary counts across restart and reconciles confirmed IDs', async () => {
  const failed = { createSideChat: vi.fn().mockRejectedValue(new Error('OFFLINE')) };
  const preview = startSideChatCreation(parent, device, failed);
  await vi.waitFor(() => expect(remoteSessionStore.getSessions()[0].sideChatCreationError).toBe('session.sideChat.createFailed'));
  remoteSessionStore.clear();

  expect(await readPendingSideChatIds(device.deviceId, parent.id, noHostChildren)).toEqual([preview.id]);
  expect(await readPendingSideChatIds(device.deviceId, parent.id, new Set([preview.id]))).toEqual([]);
  expect(await readPendingSideChatIds(device.deviceId, parent.id, noHostChildren)).toEqual([]);
});

it('discards a failed pending draft offline, clears its draft text, and notifies subscribers', async () => {
  const failed = { createSideChat: vi.fn().mockRejectedValue(new Error('OFFLINE')) };
  const listener = vi.fn();
  const unsubscribe = subscribePendingSideChats(listener);
  try {
    const preview = startSideChatCreation(parent, device, failed);
    saveComposerDraft(preview.id, '未发出的追问');
    await vi.waitFor(() => expect(remoteSessionStore.getSessions()[0]?.sideChatCreationError).toBe('session.sideChat.createFailed'));
    listener.mockClear();

    await discardPendingSideChat(preview, device.deviceId);
    expect(listener).toHaveBeenCalledOnce();
    expect(readComposerDraftSync(preview.id)).toBeNull();
    expect(remoteSessionStore.getSessions()).toEqual([]);
    expect(await readPendingSideChatIds(device.deviceId, parent.id, noHostChildren)).toEqual([]);
    expect(await readPendingSideChats(parent, device.deviceId, noHostChildren)).toEqual([]);
    await retrySideChatCreation(preview.id, device, failed);
    expect(failed.createSideChat).toHaveBeenCalledOnce();
  } finally {
    unsubscribe();
  }
});

it('fences an in-flight fork when discarded and cleans up the late host child instead of resurrecting it', async () => {
  const maker = slowFork();
  const cleanupDiscarded = vi.fn(async () => {});
  const preview = startSideChatCreation(parent, device, maker, { cleanupDiscarded });
  await vi.waitFor(() => expect(maker.createSideChat).toHaveBeenCalledExactlyOnceWith(parent.id, preview.id));

  await discardPendingSideChat(preview, device.deviceId);
  expect(remoteSessionStore.getSessions()).toEqual([]);

  maker.acknowledge(preview.id);
  await vi.waitFor(() => expect(cleanupDiscarded).toHaveBeenCalledExactlyOnceWith(preview.id));
  expect(remoteSessionStore.getSessions()).toEqual([]);
  expect(await readPendingSideChatIds(device.deviceId, parent.id, noHostChildren)).toEqual([]);
});

it('upgrades sideChatsCache when optimistic creation succeeds and removes it on discard', async () => {
  const maker = slowFork();
  const preview = startSideChatCreation(parent, device, maker);
  upsertCachedSideChatRow(device.deviceId, parent.id, preview);
  expect(getCachedSideChats(device.deviceId, parent.id)?.rows[0]?.pendingLocalCreation).toBe(true);

  await vi.waitFor(() => expect(maker.createSideChat).toHaveBeenCalledExactlyOnceWith(parent.id, preview.id));
  maker.acknowledge(preview.id);
  await vi.waitFor(() => expect(getCachedSideChats(device.deviceId, parent.id)?.rows[0]?.pendingLocalCreation).toBeUndefined());
  expect(getCachedSideChats(device.deviceId, parent.id)?.rows.map(row => row.id)).toEqual([preview.id]);

  const failed = { createSideChat: vi.fn().mockRejectedValue(new Error('OFFLINE')) };
  const draft = startSideChatCreation(parent, device, failed);
  upsertCachedSideChatRow(device.deviceId, parent.id, draft);
  await vi.waitFor(() => expect(remoteSessionStore.getSessions().some(row => row.id === draft.id && row.sideChatCreationError)).toBe(true));
  expect(getCachedSideChats(device.deviceId, parent.id)?.rows.map(row => row.id)).toEqual([preview.id, draft.id]);

  await discardPendingSideChat(draft, device.deviceId);
  expect(getCachedSideChats(device.deviceId, parent.id)?.rows.map(row => row.id)).toEqual([preview.id]);
});

it.each(['confirm', 'discard', 'late'] as const)('fences cache writes across device reauthorization: %s', async action => {
  const relink = () => {
    revokedDevicesStore.markRevoked(device.deviceId);
    revokedDevicesStore.clearRevoked(device.deviceId);
  };
  relink();
  const maker = slowFork();
  const child = startSideChatCreation(parent, device, maker);
  await vi.waitFor(() => expect(maker.createSideChat).toHaveBeenCalled());
  if (action === 'late') relink();
  const sibling = { ...child, id: 'sibling', pendingLocalCreation: undefined };
  putCachedSideChats(captureSideChatsCacheScope(device.deviceId), device.deviceId, parent.id, { rows: [sibling] });
  if (action === 'discard') {
    upsertCachedSideChatRow(device.deviceId, parent.id, child);
    await discardPendingSideChat(child, device.deviceId);
  }
  maker.acknowledge(child.id);
  await vi.waitFor(async () => expect(await readPendingSideChatIds(device.deviceId, parent.id, noHostChildren)).toEqual([]));
  remoteSessionStore.clear();
  expect(getCachedSideChats(device.deviceId, parent.id)?.rows.map(row => row.id))
    .toEqual(action === 'confirm' ? [sibling.id, child.id] : [sibling.id]);
});

it('maps actionable side chat history errors without collapsing them into generic failures', () => {
  expect(sideChatErrorKey(new Error('[FORK_UNSUPPORTED_HISTORY] Could not create a side chat from this history')))
    .toBe('session.sideChat.unavailable');
  expect(sideChatErrorKey(new Error('[CODEX_FORK_STATE_UNAVAILABLE] Native history state is unavailable')))
    .toBe('session.sideChat.unavailable');
  expect(sideChatErrorKey(new Error(`[CODEX_FORK_STATE_UNAVAILABLE] ${CODEX_RESUME_NOT_READY_WIRE_MESSAGE}`)))
    .toBe('message.queue.codexResumeNotReady');
  expect(sideChatErrorKey(new Error('[PRECONDITION_FAILED] Could not create a side chat from this history')))
    .toBe('session.sideChat.createFailed');
});
