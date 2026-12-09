// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { JSONContent } from '@tiptap/core';
import {
  COMPOSER_DRAFT_CHANGED_CHANNEL,
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS,
  type ComposerDraftChangedEvent,
  type ComposerDraftMutation,
} from '@cindy/device-link';
import {
  createComposerDraftSyncBridge,
  IME_COMMIT_SETTLE_MS,
  type DraftSyncAdapter,
} from '@/lib/composerDraftSyncBridge';
import {
  writePersistedComposerDraft,
  readPersistedComposerDrafts,
  readPersistedRemoteComposerDrafts,
  writePersistedLocalComposerDraftReplay,
} from '@/lib/composerDraftPersistence';
import { createComposerDraftStore } from '../../main/maker-host/composerDraftsCore';
import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
import {
  composerDocumentToPlainText,
  plainTextToComposerDocument,
} from '@/lib/composerListDocument';
import type { AttachedFile } from '@/lib/fileTypes';
import {
  isRemoteMaterializationValid,
  serializeAttachedFiles,
} from '@/lib/messageAttachmentPayload';
import {
  flushComposerDraftPersistence,
  getDraft,
  markComposerDraftTextEdited,
  mergeIncomingAttachments,
  recheckLocalComposerDraftReplayRoutes,
  registerDraftFlush,
  resetComposerDraftSyncForTest,
  saveDraft,
  setComposerDraftImeComposing,
  setComposerDraftOwner,
  setComposerDraftRemoteSessionResolver,
  syncRemoteComposerDraft,
} from '@/lib/composerDraftStore';
import { isRemoteMediaUrl, parseRemoteMediaUrl } from '../../shared/remoteMediaUrl';

describe('composerDraftSyncBridge', () => {
  let ownerId = 'user-1';
  const currentOwnerPrefix = () => `owner:${encodeURIComponent(ownerId)}:`;
  const ownerPrefix = `owner:${encodeURIComponent('user-1')}:`;
  let activeText = new Map<string, JSONContent | null>();
  let activeAttachments = new Map<string, AttachedFile[]>();
  let pendingLocalTimerKeys = new Set<string>();
  let appliedCalls: Array<{ localKey: string; update: Parameters<DraftSyncAdapter['applySyncedState']>[1] }> = [];
  let taggedCalls: Array<{ localKey: string; attachmentId: string; info: { deviceId: string; mediaUrl?: string; stagedPath?: string; sourceUrl?: string; sourcePath?: string } }> = [];
  let localPushCb: ((event: unknown, ownerStamp?: { dataOwnerId: string | null; ownerGeneration: number }) => void) | null = null;
  let remotePushCb: ((push: { deviceId: string; channel: string; payload: unknown }) => void) | null = null;
  let localMutate: ReturnType<typeof vi.fn>;
  let localList: ReturnType<typeof vi.fn>;
  let remoteInvoke: ReturnType<typeof vi.fn>;
  let resolveRemoteDevice: (sessionId: string) => string | null;

  function observeHostConnection() {
    type State = import('@cindy/maker-shared/host-event-stream').HostConnectionState;
    let notify: ((state: State) => void) | undefined;
    Object.assign(window.electronAPI!, { hostClientMode: true, hostConnection: {
      onStateChanged(listener: (state: State) => void) {
        notify = listener;
        listener({ status: 'connected', connection: 1, recovery: 0 });
        return () => { notify = undefined; };
      },
    } });
    return (state: State) => notify?.(state);
  }

  function createBridge(overrides: Partial<DraftSyncAdapter> = {}) {
    return createComposerDraftSyncBridge({
      getActiveOwnerId: () => ownerId,
      getOwnerPrefix: currentOwnerPrefix,
      getDraftSnapshot: (localKey) => ({
        text: activeText.get(localKey) ?? null,
        attachments: activeAttachments.get(localKey) ?? [],
        hasPendingLocalTextTimer: pendingLocalTimerKeys.has(localKey),
      }),
      flushEditor: () => undefined,
      applySyncedState: (localKey, update) => {
        appliedCalls.push({ localKey, update });
        if (update.text !== undefined) activeText.set(localKey, update.text);
        if (update.attachments !== undefined) activeAttachments.set(localKey, update.attachments);
      },
      tagAttachmentMaterialized: (localKey, attachmentId, info) => {
        taggedCalls.push({ localKey, attachmentId, info });
      },
      resolveRemoteSessionDeviceId: (sessionId) => resolveRemoteDevice(sessionId),
      ...overrides,
    });
  }

  beforeEach(() => {
    ownerId = 'user-1';
    localStorage.clear();
    activeText = new Map();
    activeAttachments = new Map();
    pendingLocalTimerKeys = new Set();
    appliedCalls = [];
    taggedCalls = [];
    localPushCb = null;
    remotePushCb = null;
    localMutate = vi.fn(async (mutation: ComposerDraftMutation) => ({
      applied: true,
      draft: null,
      revision: 1,
      ...(mutation.op === 'addAttachment'
        ? {
            attachment: {
              id: mutation.attachment.id,
              name: mutation.attachment.name,
              mimeType: mutation.attachment.mimeType,
              size: mutation.attachment.size,
              ext: mutation.attachment.ext,
              category: mutation.attachment.category,
              mediaUrl: `cindy-media://blobs/${'c'.repeat(64)}.png`,
              addedAt: 1000,
            },
          }
        : {}),
    }));
    localList = vi.fn(async () => ({
      drafts: [],
      revision: 1,
      clearedBySessionKey: {},
    }));
    remoteInvoke = vi.fn();
    resolveRemoteDevice = (sessionId) => sessionId.startsWith('remote-sess') ? 'mac-mini' : null;

    Object.assign(window, {
      electronAPI: {
        composerDraft: {
          get: vi.fn(),
          list: localList,
          mutate: localMutate,
          onChanged: (cb: typeof localPushCb) => {
            localPushCb = cb;
            return () => {
              localPushCb = null;
            };
          },
        },
        deviceLink: {
          invoke: remoteInvoke,
          onRemotePush: (cb: typeof remotePushCb) => {
            remotePushCb = cb;
            return () => {
              remotePushCb = null;
            };
          },
        },
      },
    });
  });

  afterEach(() => {
    delete (window as { electronAPI?: unknown }).electronAPI;
    localStorage.clear();
  });

  it.each(['hydrate', 'reconnect', 'in-flight reconnect'])('recovers the first list on %s without repeating import', async trigger => {
    type State = import('@cindy/maker-shared/host-event-stream').HostConnectionState;
    let notify: ((s: State) => void) | undefined;
    Object.assign(window.electronAPI!, { hostClientMode: true, hostConnection: {
      onStateChanged(cb: (s: State) => void) {
        notify = cb;
        cb({ status: 'connected', connection: 1, recovery: 0 });
        return () => { notify = undefined; };
      },
    } });
    writePersistedComposerDraft(ownerPrefix + 'legacy', plainTextToComposerDocument('import once'));
    const record = { sessionKey: 'task', text: 'recovered', revision: 2, updatedAt: 100, attachments: [] };
    let release!: (v: unknown) => void;
    if (trigger === 'in-flight reconnect') localList.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    else localList.mockRejectedValueOnce(new Error('temporarily unreadable'));
    localList.mockResolvedValue({ drafts: [record], revision: 2 });
    const bridge = createBridge();
    const hydrate = () => bridge.hydrateOwner(ownerId, ownerPrefix);
    const first = hydrate();
    if (trigger === 'in-flight reconnect') await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(1));
    else await first;
    if (trigger === 'hydrate') await Promise.all([hydrate(), hydrate()]);
    else {
      notify?.({ status: 'disconnected', connection: 1, recovery: 0 });
      for (let i = 0; i < 2; i++) notify?.({ status: 'connected', connection: 2, recovery: 1 });
    }
    await vi.waitFor(() => expect(composerDocumentToPlainText(activeText.get('task') ?? null)).toBe('recovered'));
    if (trigger === 'in-flight reconnect') {
      release({ drafts: [{ ...record, text: 'obsolete', revision: 3 }], revision: 3 });
      await first;
    }
    await hydrate();
    expect(composerDocumentToPlainText(activeText.get('task')!)).toBe('recovered');
    expect(localList).toHaveBeenCalledTimes(2);
    expect(localMutate).toHaveBeenCalledTimes(1);
    bridge.resetForTest();
  });

  it.each([false, true])('reconciles a missed clear after reconnect with new local attachment = %s', async added => {
    const listeners = new Set<(state: import('@cindy/maker-shared/host-event-stream').HostConnectionState) => void>();
    Object.assign(window.electronAPI!, { hostClientMode: true, hostConnection: {
      onStateChanged(listener: (state: import('@cindy/maker-shared/host-event-stream').HostConnectionState) => void) {
        listeners.add(listener);
        listener({ status: 'connected', connection: 1, recovery: 0 });
        return () => listeners.delete(listener);
      },
    } });
    const key = 'local-session';
    const record = { sessionKey: key, text: 'old', revision: 1, updatedAt: 1000, attachments: [] };
    localList.mockResolvedValueOnce({ drafts: [record], revision: 1, clearedBySessionKey: {} });
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    expect(composerDocumentToPlainText(activeText.get(key)!)).toBe('old');
    localList.mockResolvedValue({ drafts: [], revision: 2, clearedBySessionKey: { [key]: 2000 } });
    const attachment: AttachedFile = {
      id: 'local', name: 'note.txt', path: 'clipboard://note', mimeType: 'text/plain', ext: '.txt', size: 2, category: 'text',
    };
    if (added) activeAttachments.set(key, [attachment]);
    for (const listener of listeners) listener({ status: 'disconnected', connection: 1, recovery: 0 });
    for (const listener of listeners) listener({ status: 'connected', connection: 2, recovery: 1 });
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    if (added) {
      expect(composerDocumentToPlainText(activeText.get(key)!)).toBe('old');
      expect(activeAttachments.get(key)).toEqual([attachment]);
    } else {
      expect(activeText.get(key)).toBeNull();
    }
    expect(localMutate).not.toHaveBeenCalled();
    bridge.resetForTest();
  });

  it.each(['old', 'new'])('persists retyped text %j after a missed clear, not after a failed list', async text => {
    const notify = observeHostConnection();
    const key = 'local-session';
    const record = { sessionKey: key, text: 'old', revision: 1, updatedAt: 1000, attachments: [] };
    localList.mockResolvedValueOnce({ drafts: [record], revision: 1, clearedBySessionKey: {} });
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    notify({ status: 'disconnected', connection: 1, recovery: 0 });
    const nextDocument = plainTextToComposerDocument(text);
    activeText.set(key, nextDocument);
    bridge.markLocalTextEdit(key);
    localMutate.mockImplementation(async (mutation: ComposerDraftMutation) => {
      if (mutation.op !== 'setText' || mutation.baseRevision !== 2) {
        return { applied: false, draft: null, revision: 2, clearedAt: 2000 };
      }
      return { applied: true, draft: { ...record, text: mutation.text, revision: 3 }, revision: 3 };
    });
    await bridge.pushText(key, nextDocument);

    localList.mockRejectedValueOnce(new Error('draft read failed'));
    notify({ status: 'connected', connection: 2, recovery: 1 });
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    expect(activeText.get(key)).toEqual(nextDocument);
    expect(localMutate.mock.calls).toEqual(text === 'old' ? [] : [[expect.objectContaining({ baseRevision: 1 })]]);

    localList.mockResolvedValue({ drafts: [], revision: 2, clearedBySessionKey: { [key]: 2000 } });
    notify({ status: 'disconnected', connection: 2, recovery: 1 });
    notify({ status: 'connected', connection: 3, recovery: 2 });
    await vi.waitFor(() => expect(localMutate).toHaveBeenLastCalledWith(expect.objectContaining({
      op: 'setText', sessionKey: key, text, baseRevision: 2,
    })));
    expect(localMutate).toHaveBeenCalledTimes(text === 'old' ? 1 : 2);
    expect(activeText.get(key)).toEqual(nextDocument);
    expect(appliedCalls.some(({ update }) => update.op === 'clear')).toBe(false);
    bridge.resetForTest();
  });

  it.each(['before commit', 'after commit'] as const)('reconciles a replay disconnected %s without losing or duplicating it', async disconnect => {
    const notify = observeHostConnection();
    const key = 'local-session';
    const original = { sessionKey: key, text: 'old', revision: 1, updatedAt: 1000, attachments: [] };
    localList.mockResolvedValueOnce({ drafts: [original], revision: 1, clearedBySessionKey: {} });
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    notify({ status: 'disconnected', connection: 1, recovery: 0 });
    const nextDocument = plainTextToComposerDocument('new');
    activeText.set(key, nextDocument);
    bridge.markLocalTextEdit(key);
    const tombstone = { drafts: [], revision: 2, clearedBySessionKey: { [key]: 2000 } };
    const written = { ...original, revision: 3, updatedAt: 3000, text: 'new', richDocText: 'new', richDoc: nextDocument };
    localList.mockResolvedValue(tombstone);
    localMutate.mockImplementationOnce(async () => {
      if (disconnect === 'after commit') {
        localList.mockResolvedValue({ drafts: [written], revision: 3, clearedBySessionKey: {} });
      }
      throw new Error('disconnected before receipt');
    });
    localMutate.mockResolvedValue({ applied: true, draft: written, revision: 3 });
    notify({ status: 'connected', connection: 2, recovery: 1 });
    await vi.waitFor(() => expect(localMutate).toHaveBeenCalledOnce());
    expect(localMutate).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'setText', text: 'new', baseRevision: 2 }));
    expect(activeText.get(key)).toEqual(nextDocument);

    notify({ status: 'disconnected', connection: 2, recovery: 1 });
    notify({ status: 'connected', connection: 3, recovery: 2 });
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(3));
    expect(activeText.get(key)).toEqual(nextDocument);
    if (disconnect === 'before commit') {
      await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(2));
      expect(localMutate).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'setText', text: 'new', baseRevision: 2 }));
      await localMutate.mock.results[1]?.value;
    } else {
      await bridge.pushText(key, nextDocument);
      expect(localMutate).toHaveBeenCalledOnce();
    }
    localList.mockResolvedValue({ drafts: [], revision: 4, clearedBySessionKey: { [key]: 4000 } });
    notify({ status: 'disconnected', connection: 3, recovery: 2 });
    notify({ status: 'connected', connection: 4, recovery: 3 });
    await vi.waitFor(() => expect(activeText.get(key)).toBeNull());
    expect(localMutate).toHaveBeenCalledTimes(disconnect === 'before commit' ? 2 : 1);
    bridge.resetForTest();
  });

  it('keeps and persists retyped identical text when its edit shares the tombstone timestamp', async () => {
    const notify = observeHostConnection();
    const key = 'local-session';
    const original = { sessionKey: key, text: 'old', revision: 1, updatedAt: 1000, attachments: [] };
    localList.mockResolvedValueOnce({ drafts: [original], revision: 1, clearedBySessionKey: {} });
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    notify({ status: 'disconnected', connection: 1, recovery: 0 });
    const clearedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(clearedAt);
    try {
      bridge.markLocalTextEdit(key);
    } finally {
      clock.mockRestore();
    }
    const retyped = plainTextToComposerDocument('old');
    activeText.set(key, retyped);
    await bridge.pushText(key, retyped);
    expect(localMutate).not.toHaveBeenCalled();
    localList.mockResolvedValue({ drafts: [], revision: 2, clearedBySessionKey: { [key]: clearedAt } });
    localMutate.mockResolvedValueOnce({ applied: true, draft: { ...original, revision: 3 }, revision: 3 });
    notify({ status: 'connected', connection: 2, recovery: 1 });
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    expect(activeText.get(key)).toEqual(retyped);
    expect(localMutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'setText', text: 'old', baseRevision: 2 }));
    bridge.resetForTest();
  });

  async function prepareLocalReplay() {
    const notify = observeHostConnection();
    const key = 'local-session';
    const original = { sessionKey: key, text: 'old', revision: 1, updatedAt: 1000, attachments: [] };
    localList.mockResolvedValueOnce({ drafts: [original], revision: 1, clearedBySessionKey: {} });
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    notify({ status: 'disconnected', connection: 1, recovery: 0 });
    const text = plainTextToComposerDocument('new');
    activeText.set(key, text);
    bridge.markLocalTextEdit(key);
    localList.mockResolvedValue({ drafts: [], revision: 2, clearedBySessionKey: { [key]: 2000 } });
    return { bridge, notify, key, text, original };
  }

  it('continues an unconfirmed replay when the current list completes before the old write', async () => {
    const { bridge, notify, key, text, original } = await prepareLocalReplay();
    const firstWrite = Promise.withResolvers<never>();
    const written = { ...original, revision: 3, text: 'new', richDocText: 'new', richDoc: text };
    localMutate.mockReturnValueOnce(firstWrite.promise);
    localMutate.mockResolvedValue({ applied: true, revision: 3, draft: written });
    notify({ status: 'connected', connection: 2, recovery: 1 });
    await vi.waitFor(() => expect(localMutate).toHaveBeenCalledOnce());
    notify({ status: 'disconnected', connection: 2, recovery: 1 });
    notify({ status: 'connected', connection: 3, recovery: 2 });
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(3));
    expect(localMutate).toHaveBeenCalledOnce();
    firstWrite.reject(new Error('write did not commit'));
    await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(2));
    expect(localList).toHaveBeenCalledTimes(4);
    expect(localMutate).toHaveBeenLastCalledWith(expect.objectContaining({ sessionKey: key, baseRevision: 2, text: 'new' }));
    expect(activeText.get(key)).toEqual(text);
    bridge.resetForTest();
  });

  it('recovers a retained local replay after the window is reopened', async () => {
    const { bridge, notify, key, text, original } = await prepareLocalReplay();
    localMutate.mockRejectedValueOnce(new Error('write did not commit'));
    notify({ status: 'connected', connection: 2, recovery: 1 });
    await vi.waitFor(() => expect(localMutate).toHaveBeenCalledOnce());
    bridge.resetForTest();
    activeText.clear();

    const written = { ...original, revision: 3, text: 'new', richDocText: 'new', richDoc: text };
    localMutate.mockResolvedValueOnce({ applied: true, revision: 3, draft: written });
    const reopened = createBridge();
    await reopened.hydrateOwner(ownerId, currentOwnerPrefix());
    await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(2));
    expect(localMutate).toHaveBeenLastCalledWith(expect.objectContaining({ sessionKey: key, baseRevision: 2, text: 'new' }));
    expect(activeText.get(key)).toEqual(text);
    reopened.resetForTest();
  });

  it.each(['acknowledged base', 'lost receipt', 'unrelated base', 'lost receipt ABA', 'unrelated base after reconnect'] as const)('restores newer pending text over a reopened %s', async base => {
    const { bridge, notify, key, text, original } = await prepareLocalReplay();
    const savedFirst = { ...original, revision: 3, text: 'new', richDocText: 'new', richDoc: text };
    const aba = base === 'lost receipt ABA', lostReceipt = base.startsWith('lost receipt');
    const firstWrite = Promise.withResolvers<{ applied: boolean; revision: number; draft: typeof savedFirst }>();
    localMutate.mockReturnValueOnce(firstWrite.promise).mockRejectedValueOnce(new Error('newer text did not commit'));
    notify({ status: 'connected', connection: 2, recovery: 1 });
    await vi.waitFor(() => expect(localMutate).toHaveBeenCalledOnce());
    if (lostReceipt) {
      notify({ status: 'disconnected', connection: 2, recovery: 1 });
      notify({ status: 'connected', connection: 3, recovery: 2 });
      await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(3));
    }
    const newer = plainTextToComposerDocument('newer');
    activeText.set(key, newer);
    bridge.markLocalTextEdit(key);
    await bridge.pushText(key, newer);
    if (lostReceipt) {
      const revision = aba ? 5 : 3;
      localList.mockResolvedValue({ drafts: [{ ...savedFirst, revision }], revision, clearedBySessionKey: {} });
      firstWrite.reject(new Error('first write committed without a receipt'));
      await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(4));
    } else {
      firstWrite.resolve({ applied: true, revision: 3, draft: savedFirst });
    }
    await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(aba ? 1 : 2));
    bridge.resetForTest();
    activeText.clear();

    const hostDraft = base.startsWith('unrelated') ? { ...original, revision: 4, text: 'other window' } : { ...savedFirst, revision: aba ? 5 : 3 };
    localList.mockResolvedValue({ drafts: [hostDraft], revision: hostDraft.revision, clearedBySessionKey: {} });
    localMutate.mockResolvedValue({ applied: true, revision: 5, draft: null });
    const reopened = createBridge();
    await reopened.hydrateOwner(ownerId, currentOwnerPrefix());
    expect(activeText.get(key)).toEqual(newer);
    if (hostDraft.revision === 3) {
      expect(localMutate).toHaveBeenCalledTimes(3);
      expect(localMutate).toHaveBeenLastCalledWith(expect.objectContaining({ sessionKey: key, baseRevision: 3, text: 'newer' }));
    } else if (!aba) {
      await reopened.pushText(key, newer);
      expect(localMutate).toHaveBeenCalledTimes(2);
      const explicit = plainTextToComposerDocument('explicit edit');
      activeText.set(key, explicit);
      reopened.markLocalTextEdit(key);
      if (base === 'unrelated base after reconnect') {
        const reads = localList.mock.calls.length;
        notify({ status: 'disconnected', connection: 1, recovery: 0 });
        notify({ status: 'connected', connection: 2, recovery: 1 });
        await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(reads + 1));
      }
      await reopened.pushText(key, explicit);
      expect(localMutate).toHaveBeenCalledTimes(3);
      expect(localMutate).toHaveBeenLastCalledWith(expect.objectContaining({ sessionKey: key, baseRevision: 4, text: 'explicit edit' }));
    }
    reopened.resetForTest();
  });

  it.each(['host reconnect', 'route change'] as const)('resumes a local replay after returning to the local route on %s', async trigger => {
    const { bridge, notify, key, text, original } = await prepareLocalReplay();
    const firstWrite = Promise.withResolvers<never>();
    localMutate.mockReturnValueOnce(firstWrite.promise);
    const writing = bridge.pushText(key, text);
    notify({ status: 'connected', connection: 2, recovery: 1 });
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    resolveRemoteDevice = () => 'mac-mini';
    if (trigger === 'route change') bridge.recheckLocalReplayRoutes?.();
    firstWrite.reject(new Error('write did not commit'));
    await writing;
    const written = { ...original, revision: 3, text: 'new', richDocText: 'new', richDoc: text };
    localMutate.mockResolvedValueOnce({ applied: true, revision: 3, draft: written });
    resolveRemoteDevice = () => null;
    if (trigger === 'route change') bridge.recheckLocalReplayRoutes?.();
    else {
      notify({ status: 'disconnected', connection: 2, recovery: 1 });
      notify({ status: 'connected', connection: 3, recovery: 2 });
    }
    await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(2));
    expect(localMutate).toHaveBeenLastCalledWith(expect.objectContaining({ sessionKey: key, baseRevision: 2, text: 'new' }));
    expect(remoteInvoke).not.toHaveBeenCalled();
    expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())).toEqual([]);
    bridge.resetForTest();
  });

  it('sends a normal online remote edit once and only replays the captured local text on return', async () => {
    const { bridge, notify, key, text } = await prepareLocalReplay();
    localMutate.mockRejectedValueOnce(new Error('write did not commit'));
    notify({ status: 'connected', connection: 2, recovery: 1 });
    await vi.waitFor(() => expect(localMutate).toHaveBeenCalledOnce());
    resolveRemoteDevice = () => 'mac-mini';
    bridge.recheckLocalReplayRoutes();
    const remoteText = plainTextToComposerDocument('remote edit');
    activeText.set(key, remoteText);
    bridge.markLocalTextEdit(key);
    remoteInvoke.mockResolvedValue({ applied: true, revision: 4, draft: null });
    await bridge.pushText(key, remoteText);
    resolveRemoteDevice = () => null;
    bridge.recheckLocalReplayRoutes();
    await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(2));
    expect([remoteInvoke.mock.calls, localMutate.mock.calls.map(([mutation]) => mutation.text)]).toEqual([
      [['mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ op: 'setText', text: 'remote edit' })]]],
      ['new', 'new'],
    ]);
    expect(activeText.get(key)).toEqual(text);
    bridge.resetForTest();
  });

  it('restores the pending edit without clearing the cold Host draft when initial composition is cancelled', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-drafts-core-ime-'));
    const bridge = createBridge();
    try {
      const makeStore = () => createComposerDraftStore({
        resolveOwnerScope: () => ownerId, resolveFilePath: () => path.join(dir, 'composer-drafts.json'),
      });
      const store = makeStore();
      const key = 'local-session';
      const context = { caller: 'local' } as const;
      await store.mutate({ op: 'setText', sessionKey: key, text: 'A' }, context);
      await store.clearForLifecycle(key, 'sent');
      const base = await store.mutate({ op: 'setText', sessionKey: key, text: 'B' }, context);
      const newer = plainTextToComposerDocument('C');
      expect(writePersistedLocalComposerDraftReplay(currentOwnerPrefix(), currentOwnerPrefix() + key, {
        v: 1, text: newer!, revision: base.revision - 1, confirmedRevision: base.revision,
        clearedAt: Date.now(), updatedAt: Date.now(),
      })).toBe(true);
      const firstList = Promise.withResolvers<Awaited<ReturnType<typeof store.list>>>();
      localList.mockReturnValueOnce(firstList.promise).mockImplementation(() => store.list());
      localMutate.mockImplementation((mutation) => mutation.text === 'C'
        ? Promise.resolve(null) : store.mutate(mutation, context));
      const hydrating = bridge.hydrateOwner(ownerId, currentOwnerPrefix());
      bridge.setImeComposing(true, key);
      activeText.set(key, plainTextToComposerDocument('pinyin'));
      bridge.markLocalTextEdit(key);
      firstList.resolve(await store.list());
      await hydrating;
      expect(activeText.get(key)).toEqual(plainTextToComposerDocument('pinyin'));
      activeText.set(key, plainTextToComposerDocument(''));
      bridge.markLocalTextEdit(key);
      bridge.setImeComposing(false);
      bridge.flushImeDeferredText();
      await vi.waitFor(() => expect(localMutate).toHaveBeenCalled());
      await Promise.all(localMutate.mock.results.map(result => result.value));
      const cold = await makeStore().list();
      expect({ draft: cold.drafts[0]?.text, tombstone: cold.clearedBySessionKey?.[key], editor: activeText.get(key) }).toEqual({
        draft: 'B', tombstone: undefined, editor: newer,
      });
      expect(localMutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'C', baseRevision: base.revision }));
    } finally {
      bridge.resetForTest();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  describe('window persistence before composition or route changes', () => {
    const key = 'replay-session';
    const edit = (text: string) => {
      markComposerDraftTextEdited(key);
      saveDraft(key, { text: plainTextToComposerDocument(text), attachments: [] }, { silent: true, textEditAlreadyRecorded: true });
    };
    const recoverC = async (listed: Awaited<ReturnType<ReturnType<typeof createComposerDraftStore>['list']>>) => {
      const base = listed.drafts[0]!;
      const text = plainTextToComposerDocument('C')!, now = Date.now();
      writePersistedLocalComposerDraftReplay(ownerPrefix, ownerPrefix + key, {
        v: 1, text, confirmedRevision: base.revision, revision: base.revision - 1, clearedAt: now, updatedAt: now,
      });
      localList.mockResolvedValue(listed);
      localMutate.mockRejectedValueOnce(new Error('write did not commit'));
      setComposerDraftOwner(ownerId);
      await vi.waitFor(() => expect(getDraft(key)?.text).toEqual(text));
    };
    afterEach(() => {
      setComposerDraftOwner(null);
      setComposerDraftRemoteSessionResolver(undefined);
      resetComposerDraftSyncForTest();
    });
    it('writes the explicit clear made before a cancelled composition without restoring C', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-drafts-core-ime-'));
      try {
        const makeStore = () => createComposerDraftStore({ resolveOwnerScope: () => ownerId, resolveFilePath: () => path.join(dir, 'drafts.json') });
        const store = makeStore();
        const context = { caller: 'local' } as const;
        for (const text of ['A', 'B']) await store.mutate({ op: 'setText', sessionKey: key, text }, context);
        const listed = await store.list();
        const notify = observeHostConnection();
        await recoverC(listed);
        const pendingList = Promise.withResolvers<typeof listed>();
        localList.mockReturnValueOnce(pendingList.promise);
        localMutate.mockImplementation((mutation) => store.mutate(mutation, context));
        notify({ status: 'connected', connection: 2, recovery: 1 });
        edit('');
        setComposerDraftImeComposing(true, key);
        edit('pinyin');
        pendingList.resolve(listed);
        await pendingList.promise;
        edit('');
        setComposerDraftImeComposing(false);
        await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(2));
        await localMutate.mock.results[1]?.value;
        expect((await makeStore().list()).drafts).toEqual([]);
        expect(localMutate.mock.calls.map(([mutation]) => mutation.text)).toEqual(['C', '']);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
    it.each([['W', 'D'], ['D', 'E'], ['D', null]] as const)('saves remote %s then %s while restoring only the local snapshot', async (first, next) => {
      const listed = { drafts: [{ sessionKey: key, text: 'B', revision: 3, updatedAt: Date.now(), attachments: [] }], revision: 3 };
      await recoverC(listed);
      const setRoute = (device: string | null) => {
        setComposerDraftRemoteSessionResolver(() => device);
        recheckLocalComposerDraftReplayRoutes();
      };
      setRoute('mac-mini');
      remoteInvoke.mockResolvedValue({ applied: true, revision: 4, draft: null });
      const held = Promise.withResolvers<{ applied: boolean; revision: number; draft: null }>();
      if (next) remoteInvoke.mockReturnValueOnce(held.promise);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        edit(first);
        if (first === 'W') { await vi.advanceTimersByTimeAsync(400); edit('D'); }
        setRoute(null);
        await vi.advanceTimersByTimeAsync(400);
        if (next === 'E') { setRoute('mac-mini'); edit('E'); await vi.advanceTimersByTimeAsync(400); setRoute(null); }
      } finally { vi.useRealTimers(); held.resolve({ applied: true, revision: 1, draft: null }); }
      await vi.waitFor(() => expect(localMutate).toHaveBeenCalledTimes(2));
      expect(remoteInvoke.mock.calls).toEqual((next ? [first, next] : [first]).map(text => ['mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ text })]]));
      expect(localMutate.mock.calls.map(([mutation]) => mutation.text)).toEqual(['C', 'C']);
    });

    it('matches main’s existing remote continuation after a return to local with a receipt in flight', async () => {
      await recoverC({ drafts: [{ sessionKey: key, text: 'B', revision: 3, updatedAt: Date.now(), attachments: [] }], revision: 3 });
      setComposerDraftRemoteSessionResolver(() => 'mac-mini');
      recheckLocalComposerDraftReplayRoutes();
      remoteInvoke.mockResolvedValueOnce({ sessionKey: key, revision: 0, draft: null });
      await syncRemoteComposerDraft('mac-mini', key);
      remoteInvoke.mockClear();
      const held = Promise.withResolvers<{ applied: boolean; revision: number; draft: null }>();
      remoteInvoke.mockReturnValueOnce(held.promise).mockResolvedValue({ applied: true, revision: 2, draft: null });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        edit('D');
        await vi.advanceTimersByTimeAsync(400);
        expect(remoteInvoke).toHaveBeenCalledExactlyOnceWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ text: 'D', baseRevision: 0 })]);
        setComposerDraftRemoteSessionResolver(() => null);
        recheckLocalComposerDraftReplayRoutes();
        edit('L');
        await vi.advanceTimersByTimeAsync(400);
        expect(remoteInvoke).toHaveBeenCalledTimes(1);
      } finally { vi.useRealTimers(); held.resolve({ applied: true, revision: 1, draft: null }); }
      await vi.waitFor(() => expect(localMutate.mock.calls.map(([mutation]) => mutation.text)).toEqual(['C', 'C']));
      expect(remoteInvoke).toHaveBeenCalledTimes(2);
      expect(remoteInvoke).toHaveBeenLastCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ text: 'L', baseRevision: 1 })]);
    });
  });

  it('does not defer the new account’s recovery behind the old account’s composition', async () => {
    const notify = observeHostConnection();
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    bridge.setImeComposing(true, 'old-session');
    ownerId = 'user-2';
    bridge.resetOwnerState();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    const key = 'new-session';
    localList.mockResolvedValue({ drafts: [{ sessionKey: key, text: 'B', revision: 3, updatedAt: 2000, attachments: [] }], revision: 3 });
    notify({ status: 'connected', connection: 2, recovery: 1 });
    await vi.waitFor(() => expect(activeText.get(key)).toEqual(plainTextToComposerDocument('B')));
    bridge.resetForTest();
  });

  it('keeps queued local replay state out of the remote draft queue', async () => {
    const { bridge, notify, key, text } = await prepareLocalReplay();
    const firstWrite = Promise.withResolvers<never>();
    localMutate.mockReturnValueOnce(firstWrite.promise);
    const writing = bridge.pushText(key, text);
    notify({ status: 'connected', connection: 2, recovery: 1 });
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    resolveRemoteDevice = () => 'mac-mini';
    firstWrite.reject(new Error('write did not commit'));
    await writing;
    expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix())).toEqual([]);
    expect(localMutate).toHaveBeenCalledOnce();
    expect(activeText.get(key)).toEqual(text);
    bridge.resetForTest();
  });

  it('projects attachments with text confirmed by a list after a lost receipt', async () => {
    const { bridge, notify, key, text, original } = await prepareLocalReplay();
    const attachment = {
      id: 'other-window', name: 'note.txt', mimeType: 'text/plain', ext: '.txt', size: 2,
      category: 'text', mediaUrl: 'cindy-media://blobs/' + 'c'.repeat(64) + '.txt', addedAt: 3000,
    };
    const written = { ...original, revision: 3, text: 'new', richDocText: 'new', richDoc: text, attachments: [attachment] };
    localMutate.mockImplementationOnce(async () => {
      localList.mockResolvedValue({ drafts: [written], revision: 3, clearedBySessionKey: {} });
      throw new Error('write receipt lost');
    });
    notify({ status: 'connected', connection: 2, recovery: 1 });
    await vi.waitFor(() => expect(localMutate).toHaveBeenCalledOnce());
    notify({ status: 'disconnected', connection: 2, recovery: 1 });
    notify({ status: 'connected', connection: 3, recovery: 2 });
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(3));
    expect(activeAttachments.get(key)).toEqual([expect.objectContaining({ id: attachment.id })]);
    expect(activeText.get(key)).toEqual(text);
    expect(localMutate).toHaveBeenCalledOnce();
    bridge.resetForTest();
  });

  it.each(['add', 'remove', 'rejected remove'])('reconciles a missed clear only after attachment %s is acknowledged', async operation => {
    const notify = observeHostConnection();
    const key = 'local-session';
    const mediaUrl = 'cindy-media://blobs/' + 'c'.repeat(64) + '.png';
    const attachment = {
      id: 'attachment', name: 'draft.png', mimeType: 'image/png', ext: '.png', size: 2,
      category: 'image', mediaUrl, addedAt: 1000,
    };
    const record = {
      sessionKey: key, text: 'old', revision: 1, updatedAt: 1000,
      attachments: operation === 'add' ? [] : [attachment],
    };
    localList.mockResolvedValueOnce({ drafts: [record], revision: 1, clearedBySessionKey: {} });
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    const attachments: AttachedFile[] = operation === 'add' ? [{ ...attachment, category: 'image', url: mediaUrl, path: mediaUrl }] : [];
    activeAttachments.set(key, attachments);
    localMutate.mockResolvedValueOnce({ applied: operation !== 'rejected remove', draft: record, revision: 2 });
    await bridge.syncAttachmentDiff(key, attachments);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(localMutate).toHaveBeenCalledOnce();
    expect(localMutate).toHaveBeenCalledWith(expect.objectContaining({
      op: operation === 'add' ? 'addAttachment' : 'removeAttachment', sessionKey: key, baseRevision: 1,
    }));
    localList.mockResolvedValue({ drafts: [], revision: 3, clearedBySessionKey: { [key]: 2000 } });
    notify({ status: 'disconnected', connection: 1, recovery: 0 });
    notify({ status: 'connected', connection: 2, recovery: 1 });
    await vi.waitFor(() => expect(localList).toHaveBeenCalledTimes(2));
    if (operation === 'rejected remove') expect(composerDocumentToPlainText(activeText.get(key) ?? null)).toBe('old');
    else await vi.waitFor(() => expect(activeText.get(key)).toBeNull());
    expect(activeAttachments.get(key)).toEqual([]);
    expect(localMutate).toHaveBeenCalledOnce();
    bridge.resetForTest();
  });

  it('migrates legacy localStorage drafts to Host and removes legacy keys after confirmation', async () => {
    writePersistedComposerDraft(
      `${ownerPrefix}${NEW_MAKER_DRAFT_KEY}`,
      plainTextToComposerDocument('legacy new task'),
    );
    expect(readPersistedComposerDrafts(ownerPrefix)).toHaveLength(1);

    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);

    expect(localMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        op: 'importLegacy',
        entries: [
          expect.objectContaining({
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            text: 'legacy new task',
          }),
        ],
      }),
    );
    expect(readPersistedComposerDrafts(ownerPrefix)).toHaveLength(0);
  });

  it('defers incoming remote events during IME composition and applies them on composition end', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    bridge.setImeComposing(true);

    const event: ComposerDraftChangedEvent = {
      sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      op: 'setText',
      revision: 3,
      updatedAt: 2000,
      sourceDeviceId: 'iphone-1',
      draft: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: 'from iphone',
        attachments: [],
        revision: 3,
        updatedAt: 2000,
      },
    };
    localPushCb?.(event, { dataOwnerId: ownerId, ownerGeneration: 1 });
    expect(appliedCalls).toHaveLength(0);

    bridge.setImeComposing(false);
    expect(appliedCalls).toHaveLength(1);
    expect(appliedCalls[0].localKey).toBe(NEW_MAKER_DRAFT_KEY);
  });

  describe('text typed through an IME', () => {
    const sessionKey = 'remote-sess-ime';
    const typedText = '仓库的管理应该去';
    const composingText = "仓库的管理应该去ge'ren'hua";
    const committedText = '仓库的管理应该去个人化';
    const doc = plainTextToComposerDocument;
    let editorText = new Map<string, JSONContent | null>();
    let sentTexts: string[] = [];
    let hostRevision = 0;

    beforeEach(() => {
      vi.useFakeTimers();
      editorText = new Map();
      sentTexts = [];
      hostRevision = 0;
      remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        const mutation = args[0] as ComposerDraftMutation;
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL && mutation.op === 'setText') {
          sentTexts.push(mutation.text);
        }
        hostRevision += 1;
        return { applied: true, draft: null, revision: hostRevision };
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    function type(text: string) {
      editorText.set(sessionKey, doc(text));
    }

    async function persistTimerFires(bridge: ReturnType<typeof createBridge>) {
      pendingLocalTimerKeys.delete(sessionKey);
      await bridge.pushText(sessionKey, activeText.get(sessionKey) ?? null);
    }

    function createEditorBridge() {
      return createBridge({
        flushEditor: (localKey) => {
          const latest = editorText.get(localKey) ?? null;
          if (JSON.stringify(latest) === JSON.stringify(activeText.get(localKey) ?? null)) return;
          activeText.set(localKey, latest);
          pendingLocalTimerKeys.add(localKey);
        },
      });
    }

    async function startComposing() {
      const bridge = createEditorBridge();
      await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
      type(typedText);
      bridge.setImeComposing(true, sessionKey);
      type(composingText);
      activeText.set(sessionKey, doc(composingText));
      return bridge;
    }

    it('syncs the text committed before the composition while the pinyin is still being typed', async () => {
      const bridge = await startComposing();
      await persistTimerFires(bridge);

      expect(sentTexts).toEqual([typedText]);
    });

    it('syncs only the committed text after the composition ends, even when a save from the composition lands late', async () => {
      const bridge = await startComposing();
      type(committedText);
      bridge.setImeComposing(false);
      await persistTimerFires(bridge);
      await vi.advanceTimersByTimeAsync(IME_COMMIT_SETTLE_MS);
      expect(pendingLocalTimerKeys.has(sessionKey)).toBe(true);
      await persistTimerFires(bridge);

      expect(sentTexts).toEqual([typedText, committedText]);
    });

    it('syncs a commit that keeps the composed text as is without waiting for another save', async () => {
      const bridge = await startComposing();
      await persistTimerFires(bridge);
      type(composingText);
      bridge.setImeComposing(false);
      await vi.advanceTimersByTimeAsync(IME_COMMIT_SETTLE_MS);

      expect(sentTexts).toEqual([typedText, composingText]);
    });

    it('restores the last acknowledged local text when the IME commit supersedes a pending write', async () => {
      const draftKey = 'local-ime-draft';
      const bridge = createEditorBridge();
      await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

      const finalDoc = doc(committedText);
      await bridge.pushText(draftKey, finalDoc);

      let acknowledgeWrite!: (value: unknown) => void;
      localMutate.mockImplementationOnce(() => new Promise(resolve => { acknowledgeWrite = resolve; }));
      const earlierDoc = doc(typedText);
      const earlierWrite = bridge.pushText(draftKey, earlierDoc);

      activeText.set(draftKey, earlierDoc);
      editorText.set(draftKey, earlierDoc);
      bridge.setImeComposing(true, draftKey);
      activeText.set(draftKey, finalDoc);
      editorText.set(draftKey, finalDoc);
      bridge.setImeComposing(false);
      await bridge.pushText(draftKey, finalDoc);
      await vi.advanceTimersByTimeAsync(IME_COMMIT_SETTLE_MS);

      expect(localMutate).toHaveBeenCalledTimes(2);
      acknowledgeWrite({ applied: true, draft: null, revision: 2 });
      await earlierWrite;

      expect(localMutate.mock.calls.map(([mutation]) => mutation.text)).toEqual([
        committedText, typedText, committedText,
      ]);
    });

    it('keeps syncing committed words, never pinyin, while the user keeps typing through the IME', async () => {
      const bridge = await startComposing();
      type(committedText);
      bridge.setImeComposing(false);
      bridge.setImeComposing(true, sessionKey);
      type(`${committedText}gai'zao`);
      activeText.set(sessionKey, doc(`${committedText}gai'zao`));
      await persistTimerFires(bridge);
      type(`${committedText}改造`);
      bridge.setImeComposing(false);
      await vi.advanceTimersByTimeAsync(IME_COMMIT_SETTLE_MS);
      await persistTimerFires(bridge);

      expect(sentTexts).toEqual([committedText, `${committedText}改造`]);
    });

    it('keeps the text being composed when another device edits the same draft meanwhile', async () => {
      const bridge = await startComposing();
      remotePushCb?.({
        deviceId: 'mac-mini',
        channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: {
          sessionKey, op: 'setText', revision: 5, updatedAt: 2000,
          draft: { sessionKey, text: 'typed on phone', attachments: [], revision: 5, updatedAt: 2000 },
        },
      });

      type(committedText);
      activeText.set(sessionKey, doc(committedText));
      bridge.setImeComposing(false);

      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(committedText);
    });

    it('keeps the text being composed when a refresh finds the draft cleared elsewhere', async () => {
      const bridge = await startComposing();
      await persistTimerFires(bridge);
      remoteInvoke.mockImplementationOnce(async () => ({
        sessionKey, revision: 9, draft: null, clearedAt: 3000,
      }));
      await bridge.syncRemoteDraft('mac-mini', sessionKey);

      expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(composingText);
    });

    it('does not bring back a draft the user sent before the composition settled', async () => {
      const bridge = await startComposing();
      bridge.setImeComposing(false);
      editorText.delete(sessionKey);
      activeText.delete(sessionKey);
      await bridge.pushClear(sessionKey, 'sent');
      await bridge.pushText(sessionKey, doc(composingText));
      await vi.advanceTimersByTimeAsync(IME_COMMIT_SETTLE_MS);

      expect(sentTexts).toEqual([]);
    });

    it('saves the word just committed when the page closes before the composition settles', async () => {
      const draftKey = 'ime-page-close';
      let editorDoc = doc(typedText);
      const saveEditor = () => saveDraft(draftKey, { text: editorDoc, attachments: [] }, { silent: true });
      setComposerDraftOwner('ime-page-close-owner');
      await vi.advanceTimersByTimeAsync(0);
      const unregister = registerDraftFlush(draftKey, saveEditor);
      try {
        saveEditor();
        setComposerDraftImeComposing(true, draftKey);
        editorDoc = doc(composingText);
        saveEditor();
        editorDoc = doc(committedText);
        setComposerDraftImeComposing(false);
        localMutate.mockClear();
        flushComposerDraftPersistence();

        const sent = localMutate.mock.calls
          .map(([mutation]) => mutation as ComposerDraftMutation)
          .flatMap((mutation) => (mutation.op === 'setText' ? [mutation.text] : []));
        expect(sent).toEqual([committedText]);
      } finally {
        unregister();
        resetComposerDraftSyncForTest();
        setComposerDraftOwner(null);
      }
    });

    it('saves the text being composed when the page is closing', async () => {
      const bridge = await startComposing();
      bridge.flushImeDeferredText();

      expect(sentTexts).toEqual([composingText]);
    });
  });

  it('notifies provisional draft cleanup when a remote peer clears local __new__', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const clearedSpy = vi.fn();
    bridge.onRemoteNewSessionDraftCleared(clearedSpy);

    localPushCb?.(
      {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'clear',
        draft: null,
        revision: 5,
        updatedAt: 3000,
        clearedAt: 3000,
        sourceDeviceId: 'iphone-1',
      },
      { dataOwnerId: ownerId, ownerGeneration: 1 },
    );

    expect(clearedSpy).toHaveBeenCalledTimes(1);
  });

  it('queues offline remote clear and flushes it when the remote device reconnects', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);
    const key = remoteNewMakerDraftKey('mac-mini');

    remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
    await bridge.pushClear(key, 'sent');

    remoteInvoke.mockResolvedValueOnce({
      applied: true,
      draft: null,
      revision: 7,
      clearedAt: 4000,
    });
    bridge.markRemoteDeviceReconnected('mac-mini');
    await Promise.resolve();
    await Promise.resolve();

    expect(remoteInvoke).toHaveBeenLastCalledWith(
      'mac-mini',
      COMPOSER_DRAFT_MUTATE_CHANNEL,
      [
        expect.objectContaining({
          op: 'clear',
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          reason: 'sent',
        }),
      ],
    );
  });

  it('degrades gracefully when remote host returns CHANNEL_NOT_ALLOWED', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);

    remoteInvoke.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] unsupported'));
    await bridge.syncRemoteDraft('old-mac', COMPOSER_DRAFT_NEW_SESSION_KEY);

    await bridge.pushText(remoteNewMakerDraftKey('old-mac'), plainTextToComposerDocument('local only'));
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
    expect(remoteInvoke).toHaveBeenCalledWith('old-mac', COMPOSER_DRAFT_GET_CHANNEL, [
      COMPOSER_DRAFT_NEW_SESSION_KEY,
    ]);
  });

  it('handles incoming remote push events scoped to the remote device', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, ownerPrefix);

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'setText',
        revision: 2,
        updatedAt: 5000,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'typed on mac mini',
          attachments: [],
          revision: 2,
          updatedAt: 5000,
        },
      },
    });

    expect(appliedCalls).toHaveLength(1);
    expect(appliedCalls[0].localKey).toBe(remoteNewMakerDraftKey('mac-mini'));
  });

  it('persists offline remote text and CHANNEL_NOT_ALLOWED edits across reload and flushes dirty text on reconnect', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge1 = createBridge();
    await bridge1.hydrateOwner(ownerId, currentOwnerPrefix());

    remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
    await bridge1.pushText(key, plainTextToComposerDocument('offline edit survives reload'));

    activeText.clear();
    appliedCalls = [];
    const bridge2 = createBridge();
    await bridge2.hydrateOwner(ownerId, currentOwnerPrefix());
    expect(composerDocumentToPlainText(activeText.get(key) ?? null)).toBe(
      'offline edit survives reload',
    );

    remoteInvoke.mockReset();
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        return {
          applied: true,
          revision: 4,
          draft: {
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            text: mut.text ?? '',
            attachments: [],
            revision: 4,
            updatedAt: 9000,
          },
        };
      }
      return {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        revision: 4,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'offline edit survives reload',
          attachments: [],
          revision: 4,
          updatedAt: 9000,
        },
      };
    });

    bridge2.markRemoteDeviceReconnected('mac-mini');
    await vi.waitFor(() => {
      expect(
        remoteInvoke.mock.calls.some(
          ([, ch, args]) =>
            ch === COMPOSER_DRAFT_MUTATE_CHANNEL &&
            (args[0] as { op: string; text?: string }).op === 'setText' &&
            (args[0] as { text?: string }).text === 'offline edit survives reload',
        ),
      ).toBe(true);
    });

    const oldKey = remoteNewMakerDraftKey('legacy-mac');
    remoteInvoke.mockReset();
    remoteInvoke.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] old host'));
    await bridge2.syncRemoteDraft('legacy-mac', COMPOSER_DRAFT_NEW_SESSION_KEY);
    await bridge2.pushText(oldKey, plainTextToComposerDocument('legacy local fallback'));

    activeText.clear();
    const bridge3 = createBridge();
    await bridge3.hydrateOwner(ownerId, currentOwnerPrefix());
    expect(composerDocumentToPlainText(activeText.get(oldKey) ?? null)).toBe(
      'legacy local fallback',
    );
  });

  it('does not replay previous account pending clears after switching owners', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
    await bridge.pushClear(key, 'sent');

    ownerId = 'user-2';
    bridge.resetOwnerState();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    remoteInvoke.mockReset();
    bridge.markRemoteDeviceReconnected('mac-mini');
    await Promise.resolve();
    await Promise.resolve();
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it('rewrites remote draft image URLs to cindy-remote-media:// for preview while preserving remoteMediaUrl for send reuse', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    const rawBlob = `cindy-media://blobs/${'9'.repeat(64)}.png`;

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'addAttachment',
        revision: 3,
        updatedAt: 5000,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: '',
          attachments: [
            {
              id: 'img-remote-1',
              name: 'screen.png',
              mimeType: 'image/png',
              size: 512,
              ext: '.png',
              category: 'image',
              mediaUrl: rawBlob,
              addedAt: 5000,
            },
          ],
          revision: 3,
          updatedAt: 5000,
        },
      },
    });

    const syncedFiles = activeAttachments.get(remoteNewMakerDraftKey('mac-mini')) ?? [];
    expect(syncedFiles).toHaveLength(1);
    const file = syncedFiles[0]!;
    expect(isRemoteMediaUrl(file.url)).toBe(true);
    expect(parseRemoteMediaUrl(file.url!)).toEqual({
      origin: { kind: 'device', deviceId: 'mac-mini' },
      origUrl: rawBlob,
    });
    expect(file.remoteMediaUrl).toBe(rawBlob);
    expect(isRemoteMaterializationValid(file, 'mac-mini')).toBe(true);

    const serialized = serializeAttachedFiles([file], 'mac-mini');
    expect(serialized?.[0]?.url).toBe(rawBlob);
    expect(serialized?.[0]?.remoteMaterializedOnTarget).toBe(true);

    const burned: AttachedFile = {
      ...file,
      url: `cindy-media://blobs/${'8'.repeat(64)}.png`,
      annotated: true,
    };
    expect(isRemoteMaterializationValid(burned, 'mac-mini')).toBe(false);
    const burnedSerialized = serializeAttachedFiles([burned], 'mac-mini');
    expect(burnedSerialized?.[0]?.url).toBe(burned.url);
    expect(burnedSerialized?.[0]?.remoteMaterializedOnTarget).toBeUndefined();
  });

  it('rejects stale hydrate response older than an already applied push revision', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    let resolveGet!: (value: unknown) => void;
    remoteInvoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveGet = resolve;
        }),
    );

    const hydratePromise = bridge.syncRemoteDraft('mac-mini', COMPOSER_DRAFT_NEW_SESSION_KEY);
    await Promise.resolve();

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'setText',
        revision: 3,
        updatedAt: 5000,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'fresh rev 3',
          attachments: [],
          revision: 3,
          updatedAt: 5000,
        },
      },
    });
    expect(
      composerDocumentToPlainText(activeText.get(remoteNewMakerDraftKey('mac-mini')) ?? null),
    ).toBe('fresh rev 3');

    resolveGet({
      sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      revision: 2,
      draft: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: 'stale rev 2',
        attachments: [],
        revision: 2,
        updatedAt: 4000,
      },
    });
    await hydratePromise;

    expect(
      composerDocumentToPlainText(activeText.get(remoteNewMakerDraftKey('mac-mini')) ?? null),
    ).toBe('fresh rev 3');
  });

  it('keeps pendingClear when typing next draft offline and flushes clear before setText on reconnect', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    remoteInvoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));
    await bridge.pushClear(key, 'sent');
    await bridge.pushText(key, plainTextToComposerDocument('next message'));

    const ops: string[] = [];
    remoteInvoke.mockReset();
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        ops.push(mut.op);
        if (mut.op === 'clear') {
          return { applied: true, draft: null, revision: 6, clearedAt: 5000 };
        }
        return {
          applied: true,
          revision: 7,
          draft: {
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            text: mut.text ?? '',
            attachments: [],
            revision: 7,
            updatedAt: 5100,
          },
        };
      }
      ops.push('get');
      return {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        revision: 7,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'next message',
          attachments: [],
          revision: 7,
          updatedAt: 5100,
        },
      };
    });

    bridge.markRemoteDeviceReconnected('mac-mini');
    await vi.waitFor(() => {
      expect(ops.slice(0, 3)).toEqual(['clear', 'setText', 'get']);
    });
  });

  it('does not disable text sync when remote addAttachment returns UNSUPPORTED_CAPABILITY', async () => {
    const key = remoteNewMakerDraftKey('host-no-attach');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    remoteInvoke.mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] attachment unsupported'));
    await bridge.syncAttachmentDiff(key, [
      {
        id: 'att-1',
        name: 'a.png',
        path: '/tmp/a.png',
        ext: '.png',
        size: 100,
        category: 'image',
        mimeType: 'image/png',
        url: `cindy-media://blobs/${'a'.repeat(64)}.png`,
      },
    ]);
    await Promise.resolve();

    remoteInvoke.mockResolvedValueOnce({
      applied: true,
      revision: 1,
      draft: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: 'still synced',
        attachments: [],
        revision: 1,
        updatedAt: 6000,
      },
    });
    await bridge.pushText(key, plainTextToComposerDocument('still synced'));
    expect(remoteInvoke).toHaveBeenCalledTimes(2);
    expect(remoteInvoke.mock.calls[1]?.[2]?.[0]).toMatchObject({
      op: 'setText',
      text: 'still synced',
    });
  });

  it('preserves local annotation strokes and locally burned images when merging synchronized attachments', () => {
    const rawBlob = `cindy-media://blobs/${'7'.repeat(64)}.png`;
    const remotePreview = `cindy-remote-media://m/bWFjLW1pbmk/Y2luZHktbWVkaWE`;
    const incoming: AttachedFile[] = [
      {
        id: 'img-annot',
        name: 'shot.png',
        path: rawBlob,
        ext: '.png',
        size: 1024,
        category: 'image',
        mimeType: 'image/png',
        url: remotePreview,
        remoteTargetDeviceId: 'mac-mini',
        remoteMediaUrl: rawBlob,
        remoteMaterializedSourceUrl: remotePreview,
      },
    ];
    const strokes = [{ points: [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.6 }] }];
    const existingWithStrokes: AttachedFile[] = [
      {
        ...incoming[0]!,
        annotationStrokes: strokes,
        annotationSourceUrl: remotePreview,
      },
    ];

    const merged = mergeIncomingAttachments(existingWithStrokes, incoming, 'mac-mini');
    expect(merged).toHaveLength(1);
    expect(merged[0]?.annotationStrokes).toEqual(strokes);
    expect(merged[0]?.annotationSourceUrl).toBe(remotePreview);

    const burnedLocal: AttachedFile[] = [
      {
        ...incoming[0]!,
        url: `cindy-media://blobs/${'6'.repeat(64)}.png`,
        annotated: true,
        annotationSourceUrl: remotePreview,
        remoteTargetDeviceId: undefined,
        remoteMediaUrl: undefined,
        remoteMaterializedSourceUrl: undefined,
      },
    ];
    const mergedBurned = mergeIncomingAttachments(burnedLocal, incoming, 'mac-mini');
    expect(mergedBurned[0]?.annotated).toBe(true);
    expect(mergedBurned[0]?.url).toBe(burnedLocal[0]!.url);
  });

  it('compensates with removeAttachment and suppresses resurrection when an attachment is removed while its addAttachment is in flight', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    let resolveAdd!: (value: unknown) => void;
    remoteInvoke.mockImplementation((_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string };
        if (mut.op === 'addAttachment') {
          return new Promise((resolve) => {
            resolveAdd = resolve;
          });
        }
        if (mut.op === 'removeAttachment') {
          return Promise.resolve({ applied: true, draft: null, revision: 5 });
        }
      }
      return Promise.resolve({ applied: true, draft: null, revision: 5 });
    });

    const blobUrl = `cindy-media://blobs/${'5'.repeat(64)}.png`;
    await bridge.syncAttachmentDiff(key, [
      {
        id: 'att-inflight',
        name: 'fast.png',
        path: blobUrl,
        ext: '.png',
        size: 512,
        category: 'image',
        mimeType: 'image/png',
        url: blobUrl,
      },
    ]);

    await bridge.syncAttachmentDiff(key, []);

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'addAttachment',
        revision: 4,
        updatedAt: 7000,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: '',
          attachments: [
            {
              id: 'att-inflight',
              name: 'fast.png',
              mimeType: 'image/png',
              size: 512,
              ext: '.png',
              category: 'image',
              mediaUrl: blobUrl,
              addedAt: 7000,
            },
          ],
          revision: 4,
          updatedAt: 7000,
        },
      },
    });
    expect(activeAttachments.get(key) ?? []).toEqual([]);

    resolveAdd({
      applied: true,
      revision: 4,
      attachment: {
        id: 'att-inflight',
        name: 'fast.png',
        mimeType: 'image/png',
        size: 512,
        ext: '.png',
        category: 'image',
        mediaUrl: blobUrl,
        addedAt: 7000,
      },
    });

    await vi.waitFor(() => {
      expect(
        remoteInvoke.mock.calls.some(
          ([, ch, args]) =>
            ch === COMPOSER_DRAFT_MUTATE_CHANNEL &&
            (args[0] as { op: string; attachmentId?: string }).op === 'removeAttachment' &&
            (args[0] as { attachmentId?: string }).attachmentId === 'att-inflight',
        ),
      ).toBe(true);
    });
    expect(taggedCalls).toHaveLength(0);
  });

  it('keeps newer dirty text in persisted snapshot when acknowledging an older overlapping setText', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    let resolveFirst!: (value: unknown) => void;
    let rejectSecond!: (err: unknown) => void;
    let setTextCalls = 0;
    remoteInvoke.mockImplementation((_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        if (mut.op === 'setText') {
          setTextCalls += 1;
          if (setTextCalls === 1) {
            return new Promise((resolve) => {
              resolveFirst = resolve;
            });
          }
          return new Promise((_resolve, reject) => {
            rejectSecond = reject;
          });
        }
      }
      return Promise.resolve({ draft: null, revision: 1 });
    });

    const p1 = bridge.pushText(key, plainTextToComposerDocument('A'));
    const p2 = bridge.pushText(key, plainTextToComposerDocument('AB'));

    resolveFirst({
      applied: true,
      revision: 1,
      draft: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: 'A',
        attachments: [],
        revision: 1,
        updatedAt: 1000,
      },
    });
    await p1;

    rejectSecond(new Error('[NOT_CONNECTED] offline'));
    await p2;

    const flushedAfterRestart: string[] = [];
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        if (mut.op === 'setText' && mut.text) {
          flushedAfterRestart.push(mut.text);
          return {
            applied: true,
            revision: 2,
            draft: {
              sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
              text: mut.text,
              attachments: [],
              revision: 2,
              updatedAt: 2000,
            },
          };
        }
      }
      return { draft: null, revision: 2 };
    });

    const restarted = createBridge();
    await restarted.hydrateOwner(ownerId, currentOwnerPrefix());
    await restarted.markRemoteDeviceReconnected('mac-mini');
    expect(flushedAfterRestart).toEqual(['AB']);
  });

  it.each([
    { incomingRevision: 1, applied: true, nextText: null },
    { incomingRevision: 3, applied: true, nextText: 'next draft' },
    { incomingRevision: 2, applied: false, nextText: 'next draft' },
  ])('reconciles remote draft revision $incomingRevision with a sent clear (applied=$applied)', async ({
    incomingRevision, applied, nextText,
  }) => {
    const sessionKey = 'remote-sess-partner';
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    let confirmClear!: (value: unknown) => void;
    remoteInvoke.mockImplementationOnce(() => new Promise(resolve => { confirmClear = resolve; }));
    const cleared = bridge.pushClear(sessionKey, 'sent');
    const draft = {
      sessionKey, text: nextText ?? 'already sent', attachments: [],
      revision: incomingRevision, updatedAt: 2000,
    };
    remotePushCb?.({
      deviceId: 'mac-mini', channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: { sessionKey, op: 'setText', draft, revision: incomingRevision, updatedAt: 2000 },
    });
    expect(activeText.get(sessionKey)).toBeUndefined();
    confirmClear({ revision: 2, applied, draft: applied ? null : draft });
    await cleared;
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe(nextText ?? '');
  });

  it.each(['before', 'after'])('continues syncing when the clear push arrives %s the RPC timeout', async (timing) => {
    const sessionKey = 'remote-sess-partner';
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    const push = (op: 'clear' | 'setText', revision: number, text?: string) => {
      remotePushCb?.({
        deviceId: 'mac-mini', channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
        payload: {
          sessionKey, op, revision, updatedAt: 2000,
          draft: text ? { sessionKey, text, attachments: [], revision, updatedAt: 2000 } : null,
        },
      });
    };

    let rejectClear!: (error: Error) => void;
    remoteInvoke.mockImplementationOnce(() => new Promise((_, reject) => { rejectClear = reject; }));
    const clear = bridge.pushClear(sessionKey, 'sent');
    push('setText', 1, 'already sent');
    if (timing === 'before') push('clear', 2);
    push('setText', 3, 'next draft');
    rejectClear(new Error('timeout'));
    await clear;
    if (timing === 'after') push('clear', 2);
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('next draft');

    push('setText', 4, 'later draft');
    expect(composerDocumentToPlainText(activeText.get(sessionKey) ?? null)).toBe('later draft');
  });

  it('preserves post-clear edits when the locally initiated clear push echoes before or after RPC completion, while honoring later remote clears', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    const clearResolvers: Array<(value: unknown) => void> = [];
    remoteInvoke.mockImplementation((_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        if (mut.op === 'clear') {
          return new Promise((resolve) => {
            clearResolvers.push(resolve);
          });
        }
        if (mut.op === 'setText') {
          return Promise.resolve({
            applied: true,
            revision: 3,
            draft: {
              sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
              text: mut.text ?? '',
              attachments: [],
              revision: 3,
              updatedAt: 3000,
            },
          });
        }
      }
      return Promise.resolve({ draft: null, revision: 2 });
    });

    const clearPromise = bridge.pushClear(key, 'sent');
    const nextDoc = plainTextToComposerDocument('next message after clear');
    activeText.set(key, nextDoc);
    const pushTextPromise = bridge.pushText(key, nextDoc);

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'clear',
        draft: null,
        revision: 2,
        updatedAt: 2000,
        clearedAt: 2000,
      },
    });

    expect(clearResolvers).toHaveLength(1);
    expect(composerDocumentToPlainText(activeText.get(key) ?? null)).toBe('next message after clear');

    for (const resolve of clearResolvers) {
      resolve({ applied: true, draft: null, revision: 2, clearedAt: 2000 });
    }
    await clearPromise;
    await pushTextPromise;
    expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', COMPOSER_DRAFT_MUTATE_CHANNEL, [
      expect.objectContaining({ op: 'setText', baseRevision: 2, text: 'next message after clear' }),
    ]);

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'clear',
        draft: null,
        revision: 2,
        updatedAt: 2000,
        clearedAt: 2000,
      },
    });
    expect(composerDocumentToPlainText(activeText.get(key) ?? null)).toBe('next message after clear');

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'clear',
        draft: null,
        revision: 4,
        updatedAt: 4000,
        clearedAt: 4000,
      },
    });
    expect(activeText.get(key)).toBeNull();
  });

  it('migrates legacy remote-session drafts to their owning device and keeps local/remote revisions independent', async () => {
    writePersistedComposerDraft(
      `${currentOwnerPrefix()}remote-sess-legacy`,
      plainTextToComposerDocument('legacy remote draft'),
    );
    writePersistedComposerDraft(
      `${currentOwnerPrefix()}local-sess-legacy`,
      plainTextToComposerDocument('legacy local draft'),
    );
    localList.mockResolvedValue({
      drafts: [
        {
          sessionKey: 'remote-sess-legacy',
          text: 'stale local copy',
          attachments: [],
          revision: 100,
          updatedAt: 5000,
        },
      ],
    });

    const syncedToRemote: Array<{ sessionKey: string; text?: string }> = [];
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; sessionKey: string; text?: string };
        if (mut.op === 'setText') {
          syncedToRemote.push({ sessionKey: mut.sessionKey, text: mut.text });
          return {
            applied: true,
            revision: 1,
            draft: {
              sessionKey: mut.sessionKey,
              text: mut.text ?? '',
              attachments: [],
              revision: 1,
              updatedAt: 6000,
            },
          };
        }
      }
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return {
          sessionKey: 'remote-sess-legacy',
          revision: 2,
          draft: {
            sessionKey: 'remote-sess-legacy',
            text: 'updated on remote',
            attachments: [],
            revision: 2,
            updatedAt: 7000,
          },
        };
      }
      return { applied: true, draft: null, revision: 1 };
    });

    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    const importCalls = localMutate.mock.calls.filter(
      ([mut]) => (mut as { op: string }).op === 'importLegacy',
    );
    expect(importCalls).toHaveLength(1);
    const importedKeys = (
      (importCalls[0]?.[0] as { entries: Array<{ sessionKey: string }> }).entries
    ).map((entry) => entry.sessionKey);
    expect(importedKeys).toEqual(['local-sess-legacy']);
    expect(readPersistedComposerDrafts(currentOwnerPrefix())).toEqual([]);
    expect(composerDocumentToPlainText(activeText.get('remote-sess-legacy') ?? null)).toBe(
      'legacy remote draft',
    );

    await bridge.syncRemoteDraft('mac-mini', 'remote-sess-legacy');
    expect(syncedToRemote).toEqual([
      { sessionKey: 'remote-sess-legacy', text: 'legacy remote draft' },
    ]);
    expect(composerDocumentToPlainText(activeText.get('remote-sess-legacy') ?? null)).toBe(
      'updated on remote',
    );
  });

  it('preserves unsynced local text when removeAttachment broadcasts draft=null', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    const unsyncedDoc = plainTextToComposerDocument('typed before debounce');
    activeText.set(key, unsyncedDoc);
    activeAttachments.set(key, [
      {
        id: 'att-last',
        name: 'last.png',
        path: '/tmp/last.png',
        ext: '.png',
        size: 128,
        category: 'image',
        mimeType: 'image/png',
        url: `cindy-media://blobs/${'9'.repeat(64)}.png`,
      },
    ]);

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'removeAttachment',
        draft: null,
        revision: 2,
        updatedAt: 2000,
        clearedAt: 2000,
      },
    });

    expect(composerDocumentToPlainText(activeText.get(key) ?? null)).toBe('typed before debounce');
    expect(activeAttachments.get(key)).toEqual([]);
  });

  it('preserves unsynced local text when an empty setText push arrives with draft=null', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    let resolveEmpty!: (value: unknown) => void;
    const emptyPromise = new Promise((resolve) => {
      resolveEmpty = resolve;
    });
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        if (mut.op === 'setText' && mut.text === '') return emptyPromise;
        return {
          applied: true,
          revision: 3,
          draft: {
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            text: mut.text ?? '',
            attachments: [],
            revision: 3,
            updatedAt: 3000,
          },
        };
      }
      return { applied: true, draft: null, revision: 1 };
    });

    const emptyPush = bridge.pushText(key, null);
    await Promise.resolve();

    const newerDoc = plainTextToComposerDocument('typed right after clearing');
    activeText.set(key, newerDoc);
    void bridge.pushText(key, newerDoc);

    remotePushCb?.({
      deviceId: 'mac-mini',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'setText',
        draft: null,
        revision: 2,
        updatedAt: 2000,
        clearedAt: 2000,
      },
    });

    expect(composerDocumentToPlainText(activeText.get(key) ?? null)).toBe(
      'typed right after clearing',
    );
    resolveEmpty({ applied: true, draft: null, revision: 2, clearedAt: 2000 });
    await emptyPush;
    await Promise.resolve();
    expect(composerDocumentToPlainText(activeText.get(key) ?? null)).toBe(
      'typed right after clearing',
    );
  });

  it('aborts stale pushText and syncAttachmentDiff when cleared while replaying a pending remote clear', async () => {
    const key = remoteNewMakerDraftKey('mac-mini');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    remoteInvoke.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
    await bridge.pushClear(key, 'manual');

    let resolveFirstReplay!: (value: unknown) => void;
    const firstReplayPromise = new Promise((resolve) => {
      resolveFirstReplay = resolve;
    });
    let replayClearCalls = 0;
    const dispatchedOps: string[] = [];
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string };
        dispatchedOps.push(mut.op);
        if (mut.op === 'clear') {
          replayClearCalls += 1;
          if (replayClearCalls === 1) return firstReplayPromise;
          return { applied: true, draft: null, revision: 5, clearedAt: 5000 };
        }
        return {
          applied: true,
          revision: 6,
          draft: {
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            text: 'stale',
            attachments: [],
            revision: 6,
            updatedAt: 6000,
          },
        };
      }
      return { applied: true, draft: null, revision: 5 };
    });

    const staleTextDoc = plainTextToComposerDocument('stale pre-clear text');
    activeText.set(key, staleTextDoc);
    const pendingTextPush = bridge.pushText(key, staleTextDoc);
    const pendingAttSync = bridge.syncAttachmentDiff(key, [
      {
        id: 'att-stale',
        name: 'stale.png',
        path: '/tmp/stale.png',
        ext: '.png',
        size: 64,
        category: 'image',
        mimeType: 'image/png',
        url: `cindy-media://blobs/${'8'.repeat(64)}.png`,
      },
    ]);
    await Promise.resolve();

    activeText.set(key, null);
    await bridge.pushClear(key, 'sent');

    resolveFirstReplay({ applied: true, draft: null, revision: 4, clearedAt: 4000 });
    await pendingTextPush;
    await pendingAttSync;

    expect(dispatchedOps).not.toContain('setText');
    expect(dispatchedOps).not.toContain('addAttachment');
  });

  it('preserves pending local rich-document edits when incoming draft has identical plain text', async () => {
    const key = 'sess-rich-mention';
    const firstMentionDoc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'mention',
              attrs: { id: '/first/config.json', label: 'config.json' },
            },
          ],
        },
      ],
    };
    const secondMentionDoc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'mention',
              attrs: { id: '/second/config.json', label: 'config.json' },
            },
          ],
        },
      ],
    };
    expect(composerDocumentToPlainText(firstMentionDoc)).toBe(
      composerDocumentToPlainText(secondMentionDoc),
    );

    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    let resolveFirstPush!: (value: unknown) => void;
    const firstPushPromise = new Promise((resolve) => {
      resolveFirstPush = resolve;
    });
    localMutate.mockImplementationOnce(() => firstPushPromise);

    activeText.set(key, firstMentionDoc);
    const inFlightFirst = bridge.pushText(key, firstMentionDoc);
    await Promise.resolve();

    activeText.set(key, secondMentionDoc);
    pendingLocalTimerKeys.add(key);

    localPushCb?.({
      sessionKey: key,
      op: 'setText',
      draft: {
        sessionKey: key,
        text: composerDocumentToPlainText(firstMentionDoc),
        richDoc: firstMentionDoc,
        richDocText: composerDocumentToPlainText(firstMentionDoc),
        attachments: [],
        revision: 1,
        updatedAt: 1000,
      },
      revision: 1,
      updatedAt: 1000,
    });

    expect(activeText.get(key)).toEqual(secondMentionDoc);

    localMutate.mockResolvedValueOnce({
      applied: true,
      revision: 2,
      draft: {
        sessionKey: key,
        text: composerDocumentToPlainText(secondMentionDoc),
        richDoc: secondMentionDoc,
        richDocText: composerDocumentToPlainText(secondMentionDoc),
        attachments: [],
        revision: 2,
        updatedAt: 2000,
      },
    });
    resolveFirstPush({
      applied: true,
      revision: 1,
      draft: {
        sessionKey: key,
        text: composerDocumentToPlainText(firstMentionDoc),
        richDoc: firstMentionDoc,
        richDocText: composerDocumentToPlainText(firstMentionDoc),
        attachments: [],
        revision: 1,
        updatedAt: 1000,
      },
    });
    await inFlightFirst;

    pendingLocalTimerKeys.delete(key);
    await bridge.pushText(key, secondMentionDoc);
    expect(localMutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: 'setText',
        sessionKey: key,
        richDoc: secondMentionDoc,
      }),
    );
    expect(activeText.get(key)).toEqual(secondMentionDoc);
  });

  it('replays a reconnect backlog to a legacy peer serially and stops after its first CHANNEL_NOT_ALLOWED', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    remoteInvoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));
    for (let index = 0; index < 10; index += 1) {
      await bridge.pushText(`remote-sess-${index}`, plainTextToComposerDocument(`offline ${index}`));
    }

    remoteInvoke.mockReset();
    remoteInvoke.mockRejectedValue(
      new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] blocked non-allowlisted channel'),
    );
    await bridge.markRemoteDeviceReconnected('mac-mini');
    await bridge.markRemoteDeviceReconnected('mac-mini');

    expect(remoteInvoke).toHaveBeenCalledTimes(2);
    const persisted = readPersistedRemoteComposerDrafts(currentOwnerPrefix());
    expect(persisted.map(({ snapshot }) => composerDocumentToPlainText(snapshot.text)).sort()).toEqual(
      Array.from({ length: 10 }, (_, index) => `offline ${index}`).sort(),
    );
    expect(persisted.every(({ snapshot }) => snapshot.dirtyText === true)).toBe(true);
  });

  it('keeps at most one draft call in flight while replaying a reconnect backlog to a supported peer', async () => {
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    remoteInvoke.mockRejectedValue(new Error('[NOT_CONNECTED] offline'));
    for (let index = 0; index < 10; index += 1) {
      await bridge.pushText(`remote-sess-${index}`, plainTextToComposerDocument(`offline ${index}`));
    }

    let inFlight = 0;
    let maxInFlight = 0;
    const flushedTexts: string[] = [];
    remoteInvoke.mockReset();
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mutation = args[0] as Extract<ComposerDraftMutation, { sessionKey: string }>;
        const text = mutation.op === 'setText' ? mutation.text : '';
        flushedTexts.push(text);
        return {
          applied: true,
          revision: 2,
          draft: { sessionKey: mutation.sessionKey, text, attachments: [], revision: 2, updatedAt: 2000 },
        };
      }
      return { sessionKey: (args as string[])[0], revision: 2, draft: null };
    });

    await bridge.markRemoteDeviceReconnected('mac-mini');

    expect(maxInFlight).toBe(1);
    expect(flushedTexts.sort()).toEqual(
      Array.from({ length: 10 }, (_, index) => `offline ${index}`).sort(),
    );
    expect(readPersistedRemoteComposerDrafts(currentOwnerPrefix()).some(({ snapshot }) => snapshot.dirtyText)).toBe(false);
  });

  it('lets a legacy peer verdict expire so an upgraded peer resumes syncing without a reconnect signal', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-09T09:07:00Z') });
    try {
      const key = remoteNewMakerDraftKey('old-mac');
      const bridge = createBridge();
      await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

      remoteInvoke.mockRejectedValue(new Error('[CHANNEL_NOT_ALLOWED] old host'));
      await bridge.syncRemoteDraft('old-mac', COMPOSER_DRAFT_NEW_SESSION_KEY);
      await bridge.pushText(key, plainTextToComposerDocument('kept locally'));
      vi.setSystemTime(Date.now() + COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS - 1);
      await bridge.pushText(key, plainTextToComposerDocument('still kept locally'));
      expect(remoteInvoke).toHaveBeenCalledTimes(1);

      vi.setSystemTime(Date.now() + 1);
      remoteInvoke.mockReset();
      remoteInvoke.mockResolvedValue({
        applied: true,
        revision: 3,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'after upgrade',
          attachments: [],
          revision: 3,
          updatedAt: Date.now(),
        },
      });
      await bridge.pushText(key, plainTextToComposerDocument('after upgrade'));

      expect(remoteInvoke).toHaveBeenCalledWith('old-mac', COMPOSER_DRAFT_MUTATE_CHANNEL, [
        expect.objectContaining({ op: 'setText', text: 'after upgrade' }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a CHANNEL_NOT_ALLOWED answer that arrives after the peer link was reopened', async () => {
    const key = remoteNewMakerDraftKey('old-mac');
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());

    let rejectGet!: (error: Error) => void;
    remoteInvoke.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectGet = reject;
        }),
    );
    const staleSync = bridge.syncRemoteDraft('old-mac', COMPOSER_DRAFT_NEW_SESSION_KEY);
    await bridge.markRemoteDeviceReconnected('old-mac');
    rejectGet(new Error('[CHANNEL_NOT_ALLOWED] answered over the previous link'));
    await staleSync;

    remoteInvoke.mockResolvedValueOnce({
      applied: true,
      revision: 2,
      draft: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: 'typed after reopen',
        attachments: [],
        revision: 2,
        updatedAt: 2000,
      },
    });
    await bridge.pushText(key, plainTextToComposerDocument('typed after reopen'));

    expect(remoteInvoke).toHaveBeenCalledTimes(2);
    expect(remoteInvoke).toHaveBeenLastCalledWith('old-mac', COMPOSER_DRAFT_MUTATE_CHANNEL, [
      expect.objectContaining({ op: 'setText', text: 'typed after reopen' }),
    ]);
  });

  it('ignores a stale capability result after peer presence was evicted and recreated', async () => {
    const deviceId = 'old-mac';
    const bridge = createBridge();
    await bridge.hydrateOwner(ownerId, currentOwnerPrefix());
    bridge.observeRemoteDevicePresence({ deviceId, online: true });

    let rejectGet!: (error: Error) => void;
    remoteInvoke.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectGet = reject; }),
    );
    const staleSync = bridge.syncRemoteDraft(deviceId, COMPOSER_DRAFT_NEW_SESSION_KEY);
    for (let index = 0; index < 256; index += 1) {
      bridge.observeRemoteDevicePresence({ deviceId: `historical-${index}`, online: false });
    }
    bridge.observeRemoteDevicePresence({ deviceId, online: true });
    rejectGet(new Error('[CHANNEL_NOT_ALLOWED] answered after eviction'));
    await staleSync;

    remoteInvoke.mockResolvedValueOnce({ applied: true, revision: 2, draft: null });
    await bridge.pushText(remoteNewMakerDraftKey(deviceId), plainTextToComposerDocument('keep syncing'));

    expect(remoteInvoke).toHaveBeenCalledTimes(2);
    expect(remoteInvoke).toHaveBeenLastCalledWith(deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [
      expect.objectContaining({ op: 'setText', text: 'keep syncing' }),
    ]);
  });
});
