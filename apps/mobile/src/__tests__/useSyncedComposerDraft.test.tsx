// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS,
  buildAttachmentOssRef,
  type ComposerDraftAttachment,
  type ComposerDraftChangedEvent,
} from '@cindy/device-link';
import { CONNECT_READY_TIMEOUT_MS } from '@/device-link/networkWaitBudgets';

const storageMap = new Map<string, string>();
const draftPushListeners = new Set<(deviceId: string, event: ComposerDraftChangedEvent) => void>();

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => storageMap.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      storageMap.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      storageMap.delete(key);
    }),
  },
}));

vi.mock('@/device-link/DeviceLinkContext', () => ({
  subscribeRemoteComposerDraftChanged: (
    listener: (deviceId: string, event: ComposerDraftChangedEvent) => void,
  ) => {
    draftPushListeners.add(listener);
    return () => {
      draftPushListeners.delete(listener);
    };
  },
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import {
  hasSyncedComposerDraft,
  hasSyncedComposerDraftSync,
  preserveRecoveredLocalDraft,
  readSyncedComposerDraft,
  readSyncedComposerDraftSync,
  recordPendingRemoteDraftAttachmentRemoval,
  resetSyncedComposerDraftStoreForTest,
  writeSyncedComposerDraft,
} from '@/session/syncedComposerDraftStore';
import {
  resetUseSyncedComposerDraftForTest,
  useRemoteDraftImagePreviews,
  useSyncedComposerDraft,
  type UseSyncedComposerDraftOptions,
  type UseSyncedComposerDraftResult,
} from '@/session/useSyncedComposerDraft';
import {
  appendComposerNode,
  applyRemoteSyncedDraftText,
  composerDocumentProjectedText,
  composerDocumentQuotes,
  textComposerDocument,
} from '@/session/composerDocument';
import type { RemoteSerializedAttachment } from '@/session/types';

function emitPush(deviceId: string, event: ComposerDraftChangedEvent) {
  for (const listener of draftPushListeners) listener(deviceId, event);
}

describe('useSyncedComposerDraft', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    storageMap.clear();
    draftPushListeners.clear();
    resetSyncedComposerDraftStoreForTest();
    resetUseSyncedComposerDraftForTest();
    setMobileAuthOwner('acct-1', 'global');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  function mountHook(initial: UseSyncedComposerDraftOptions) {
    let latest!: UseSyncedComposerDraftResult;
    let currentProps = initial;
    function Harness(props: UseSyncedComposerDraftOptions) {
      latest = useSyncedComposerDraft(props);
      return null;
    }
    act(() => {
      root.render(React.createElement(Harness, currentProps));
    });
    return {
      get current() {
        return latest;
      },
      rerender(patch: Partial<UseSyncedComposerDraftOptions>) {
        currentProps = { ...currentProps, ...patch };
        act(() => {
          root.render(React.createElement(Harness, currentProps));
        });
      },
    };
  }

  it('leaves the attachment list alone when the computer echoes typed text and still applies real attachment changes', async () => {
    const sessionKey = 'typing-task';
    const photo: ComposerDraftAttachment = {
      id: 'photo', name: 'photo.png', ext: 'png', size: 12, category: 'image', mimeType: 'image/png',
      mediaUrl: 'cindy-media://photo.png', addedAt: 1,
    } as ComposerDraftAttachment;
    let text = '';
    let attachments: RemoteSerializedAttachment[] = [];
    let hostAttachments: ComposerDraftAttachment[] = [];
    let revision = 1;
    const applied: string[][] = [];
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, draft: null, revision };
      const mutation = args[0] as { text?: string };
      revision += 1;
      const draft = { sessionKey, text: mutation.text ?? '', attachments: hostAttachments.map((item) => ({ ...item })),
        revision, updatedAt: revision, sourceDeviceId: 'phone' };
      emitPush('mac', { sessionKey, op: 'setText', revision, updatedAt: revision, sourceDeviceId: 'phone', draft });
      return { sessionKey, applied: true, revision, draft };
    });
    const hook = mountHook({
      deviceId: 'mac', localDeviceId: 'phone', sessionKey, connected: true, invoke: invoke as unknown as RemoteInvoke,
      getCurrentText: () => text, getCurrentAttachments: () => attachments,
      onApplyRemoteText: next => { text = next; },
      onApplyRemoteAttachments: next => { attachments = next; applied.push(next.map(({ id }) => id)); },
      onRemoteCleared: () => { text = ''; },
    });
    const type = async (next: string) => {
      text = next;
      act(() => hook.current.syncText(next));
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    };
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await type('h');
    await type('he');
    expect(invoke.mock.calls.filter(([, channel]) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toHaveLength(2);
    expect(applied).toEqual([]);

    hostAttachments = [photo];
    await type('hel');
    expect(applied).toEqual([['photo']]);
    await type('hell');
    expect(applied).toEqual([['photo']]);

    hostAttachments = [];
    await type('hello');
    expect(applied).toEqual([['photo'], []]);
    expect(attachments).toEqual([]);
  });

  it('keeps unsent edits during transport rebind and accepts subsequent live changes on the new link', async () => {
    const sessionKey = 'companion-main';
    let text = 'unsent on phone';
    const draft = { sessionKey, text: 'outdated', attachments: [], revision: 2, updatedAt: 1000 };
    const invoke = vi.fn(async () => ({ sessionKey, draft, revision: 2 }));
    const hook = mountHook({
      deviceId: 'retired', sessionKey, connected: false, invoke: invoke as unknown as RemoteInvoke,
      getCurrentText: () => text, getCurrentAttachments: () => [],
      onApplyRemoteText: next => { text = next; },
      onApplyRemoteAttachments: vi.fn(), onRemoteCleared: () => { text = ''; },
    });
    hook.rerender({ deviceId: 'current', connected: true, preserveLocalDraftOnRebind: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(invoke).toHaveBeenCalledWith('current', COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]);
    expect(text).toBe('unsent on phone');
    const event: ComposerDraftChangedEvent = {
      sessionKey, op: 'setText', revision: 3, updatedAt: 2000,
      draft: { ...draft, text: 'new edit', revision: 3, updatedAt: 2000 },
    };
    act(() => emitPush('retired', event));
    expect(text).toBe('unsent on phone');
    act(() => emitPush('current', event));
    expect(text).toBe('new edit');
  });

  it('hydrates remote draft, preserves local typing on remote attachment add, and tracks presence', async () => {
    let text = '';
    let attachments: RemoteSerializedAttachment[] = [];
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return {
          sessionKey: 'sess-1',
          draft: {
            sessionKey: 'sess-1',
            text: 'draft from desktop',
            attachments: [],
            revision: 2,
            updatedAt: 1000,
          },
          revision: 2,
        };
      }
      return { applied: true, draft: null, revision: 3 };
    });

    const hook = mountHook({
      deviceId: 'mac-mini',
      sessionKey: 'sess-1',
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => text,
      getCurrentAttachments: () => attachments,
      onApplyRemoteText: (next) => {
        text = next;
      },
      onApplyRemoteAttachments: (next) => {
        attachments = next;
      },
      onRemoteCleared: () => {
        text = '';
        attachments = [];
      },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(text).toBe('draft from desktop');
    expect(hasSyncedComposerDraftSync('sess-1', 'mac-mini')).toBe(true);
    expect(await hasSyncedComposerDraft('sess-1')).toBe(true);

    text = 'draft from desktop + phone edits';
    hook.current.syncText(text);

    act(() => {
      emitPush('mac-mini', {
        sessionKey: 'sess-1',
        op: 'addAttachment',
        revision: 3,
        updatedAt: 2000,
        draft: {
          sessionKey: 'sess-1',
          text: 'draft from desktop',
          attachments: [
            {
              id: 'img-1',
              name: 'screen.png',
              mimeType: 'image/png',
              size: 1024,
              ext: '.png',
              category: 'image',
              mediaUrl: `cindy-media://blobs/${'d'.repeat(64)}.png`,
              addedAt: 2000,
            },
          ],
          revision: 3,
          updatedAt: 2000,
        },
      });
    });

    expect(text).toBe('draft from desktop + phone edits');
    expect(attachments).toHaveLength(1);
    expect(attachments[0].url).toBe(`cindy-media://blobs/${'d'.repeat(64)}.png`);
  });

  it.each(['push-first', 'ack-first'])('keeps inline quotes on a matching text echo (%s)', async (order) => {
    const deviceId = 'phone-host';
    const sessionKey = 'quote-session';
    const quote = { text: '原回复' };
    let document = appendComposerNode(textComposerDocument(''), { type: 'quote', quote });
    let acknowledge!: () => void;
    const draft = { sessionKey, text: '你好', attachments: [], revision: 1, updatedAt: 1000 };
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, revision: 0, draft: null };
      await new Promise<void>((resolve) => { acknowledge = resolve; });
      return { applied: true, revision: draft.revision, draft };
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
      getCurrentText: () => composerDocumentProjectedText(document),
      getCurrentAttachments: () => [],
      onApplyRemoteText: (text) => { document = textComposerDocument(text); },
      onApplyRemoteAttachments: () => {},
      onRemoteCleared: () => { document = textComposerDocument(''); },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    document = appendComposerNode(document, { type: 'text', text: draft.text });
    hook.current.syncText(composerDocumentProjectedText(document));
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
    expect(invoke).toHaveBeenCalledWith(deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [
      expect.objectContaining({ op: 'setText', sessionKey, text: draft.text }),
    ]);

    const push = () => emitPush(deviceId, {
      sessionKey, op: 'setText', revision: draft.revision, updatedAt: draft.updatedAt, draft,
    });
    if (order === 'push-first') act(push);
    await act(async () => { acknowledge(); });
    if (order === 'ack-first') act(push);
    expect(composerDocumentQuotes(document)).toEqual([quote]);
    expect(composerDocumentProjectedText(document)).toBe('你好');
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.revision).toBe(draft.revision);

    const changed = { ...draft, text: '来自另一台设备', revision: 2, updatedAt: 2000 };
    act(() => emitPush(deviceId, {
      sessionKey, op: 'setText', revision: changed.revision, updatedAt: changed.updatedAt, draft: changed,
    }));
    expect(document).toEqual(textComposerDocument(changed.text));
  });

  it.each([
    ['timeout', 'local edit'],
    ['late receipt', 'local edit'],
    ['timeout', ''],
    ['late receipt', ''],
  ] as const)('accepts a newer peer draft after an echoed edit (%s, text: %j)', async (receipt, editedText) => {
    const deviceId = 'mac-mini';
    const sessionKey = 'echoed-edit';
    const initial = { sessionKey, text: 'initial', attachments: [], revision: 1, updatedAt: 1000 };
    const echoed = { ...initial, text: editedText, revision: 2, updatedAt: 2000 };
    const peer = { ...initial, text: 'newer peer draft', revision: 3, updatedAt: 3000 };
    const echoedDraft = editedText ? echoed : null;
    let hostDraft = initial;
    let text = '';
    let settleWrite!: () => void;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { draft: hostDraft, revision: hostDraft.revision };
      return new Promise((resolve, reject) => {
        settleWrite = () => {
          if (receipt === 'timeout') reject(new Error('timeout'));
          else resolve({ applied: true, revision: echoed.revision, draft: echoedDraft });
        };
      });
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
      getCurrentText: () => text,
      getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => { text = next; },
      onApplyRemoteAttachments: () => {},
      onRemoteCleared: vi.fn(),
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    text = editedText;
    hook.current.syncText(editedText);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    act(() => emitPush(deviceId, {
      sessionKey, op: 'setText', draft: echoedDraft, revision: echoed.revision, updatedAt: echoed.updatedAt,
    }));
    if (receipt === 'timeout') await act(async () => { settleWrite(); });

    hostDraft = peer;
    act(() => emitPush(deviceId, {
      sessionKey, op: 'setText', draft: peer, revision: peer.revision, updatedAt: peer.updatedAt,
    }));
    if (receipt === 'late receipt') await act(async () => { settleWrite(); });
    expect.soft(text).toBe(peer.text);
    expect.soft(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({
      text: peer.text, revision: peer.revision,
    });
    expect.soft(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();

    hook.rerender({ connected: false });
    hook.rerender({ connected: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(invoke.mock.calls.filter(([, channel]) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toHaveLength(1);
  });

  it('keeps a queued revert when an older matching GET arrives during a different write', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'queued-revert';
    const draft = (text: string, revision: number) => ({ sessionKey, text, revision, updatedAt: revision * 1000, attachments: [] });
    let text = 'initial text';
    let resolveGet!: (value: unknown) => void;
    let resolveFirstWrite!: (value: unknown) => void;
    const writes: string[] = [];
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) return new Promise(resolve => { resolveGet = resolve; });
      const { text: submitted } = args[0] as { text: string };
      writes.push(submitted);
      if (writes.length === 1) return new Promise(resolve => { resolveFirstWrite = resolve; });
      return { applied: true, revision: 3, draft: draft(submitted, 3) };
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
      getCurrentText: () => text, getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => { text = next; },
      onApplyRemoteAttachments: () => {}, onRemoteCleared: () => { text = ''; },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    text = 'temporary edit';
    hook.current.syncText(text);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(writes).toEqual(['temporary edit']);
    text = 'initial text';
    hook.current.syncText(text);
    await act(async () => { resolveGet({ sessionKey, revision: 1, draft: draft('initial text', 1) }); });
    expect.soft(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBe(true);

    const first = draft('temporary edit', 2);
    act(() => emitPush(deviceId, { sessionKey, op: 'setText', draft: first, revision: 2, updatedAt: 2000 }));
    await act(async () => { resolveFirstWrite({ applied: true, revision: 2, draft: first }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(writes).toEqual(['temporary edit', 'initial text']);
    expect(text).toBe('initial text');
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'initial text', revision: 3 });
  });

  it.each([
    ['retained writer', 'accepted'], ['unmounted writer', 'accepted'],
    ['retained writer', 'accepted before peer edit'], ['unmounted writer', 'accepted before peer edit'],
    ['retained writer', 'accepted before host-local edit'], ['unmounted writer', 'accepted before host-local edit'],
    ['retained writer', 'accepted before attachment snapshot'], ['unmounted editor', 'accepted before attachment snapshot'],
    ['unmounted editor', 'accepted before empty attachment snapshot'],
    ['unmounted editor', 'accepted before whitespace attachment snapshot'],
    ['unmounted editor', 'accepted before reconnect attachment removal'],
    ['unmounted editor', 'accepted before rejected attachment add'],
    ['retained writer', 'accepted before crossed hydration'], ['unmounted editor', 'accepted before crossed hydration'],
    ['retained writer', 'accepted before same-text hydration'], ['unmounted editor', 'accepted before same-text hydration'],
    ['unmounted editor', 'accepted before same-text attachment snapshot'],
    ['retained writer', 'accepted before local attachment hydration'], ['unmounted editor', 'accepted before local attachment hydration'],
    ['unmounted editor', 'accepted before post-edit local attachment hydration'],
    ['unmounted writer', 'accepted before tombstone hydration'],
    ['retained writer', 'tombstoned'], ['unmounted writer', 'tombstoned'],
    ['retained writer', 'conflict'], ['unmounted writer', 'conflict'],
    ['retained writer', 'matching peer conflict'], ['unmounted writer', 'matching peer conflict'],
  ] as const)(
    'keeps an edit queued across another same-session writer and a matching stale GET (%s, %s)', async (mode, receipt) => {
      const deviceId = 'mac-mini';
      const sessionKey = 'shared-text-write';
      const draft = (text: string, revision: number, attachments: ComposerDraftAttachment[] = []) =>
        ({ sessionKey, text, revision, updatedAt: revision * 1000, attachments });
      const reconnectRemoval = receipt === 'accepted before reconnect attachment removal';
      const rejectedAdd = receipt === 'accepted before rejected attachment add';
      const emptyAttachmentText = receipt === 'accepted before empty attachment snapshot' ? ''
        : receipt === 'accepted before whitespace attachment snapshot' ? ' ' : undefined;
      const sameTextAttachment = receipt === 'accepted before same-text attachment snapshot';
      const attachmentSnapshot = receipt === 'accepted before attachment snapshot' || sameTextAttachment || emptyAttachmentText !== undefined;
      const tombstoneHydration = receipt === 'accepted before tombstone hydration';
      const postEditHydration = receipt === 'accepted before post-edit local attachment hydration';
      const localAttachmentHydration = postEditHydration || receipt === 'accepted before local attachment hydration';
      const sameTextHydration = receipt === 'accepted before same-text hydration';
      const hydrationSnapshot = receipt === 'accepted before crossed hydration' || localAttachmentHydration || sameTextHydration;
      const interveningPeer = reconnectRemoval || rejectedAdd || attachmentSnapshot || hydrationSnapshot || receipt === 'accepted before peer edit' || receipt === 'accepted before host-local edit';
      const matchingConflict = receipt === 'matching peer conflict';
      const conflict = receipt === 'conflict' || matchingConflict;
      const attachment: ComposerDraftAttachment = { id: 'file', name: 'image.png', mimeType: 'image/png', size: 123, ext: '.png', category: 'image', addedAt: 5000 };
      const initial = draft('queued edit', 1, reconnectRemoval ? [attachment] : []);
      const peerText = matchingConflict || sameTextHydration || sameTextAttachment ? 'older write' : emptyAttachmentText ?? 'peer edit';
      const peer = draft(peerText, reconnectRemoval || rejectedAdd || sameTextAttachment || emptyAttachmentText !== undefined ? 5 : attachmentSnapshot || localAttachmentHydration || sameTextHydration ? 4 : interveningPeer ? 3 : 2,
        sameTextAttachment || emptyAttachmentText !== undefined ? [attachment] : []);
      const older = draft('older write', 2);
      const tombstone = { draft: null, revision: 3, clearedAt: 3000 };
      let resolveGet!: (value: unknown) => void;
      let resolveWriterGet: ((value: unknown) => void) | undefined;
      let resolveWrite!: (value: unknown) => void;
      let peerCleared = false;
      const removals: string[] = [];
      let adds = 0;
      const writes: Array<{ text: string; baseRevision?: number }> = [];
      const composers = Array.from({ length: 2 }, () => ({ text: '', result: undefined as UseSyncedComposerDraftResult | undefined }));
      function Composer({ index, connected = true }: { index: number; connected?: boolean }) {
        const state = composers[index];
        const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
          if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
            if (peerCleared) return { sessionKey, ...tombstone };
            if (index === 0 && (hydrationSnapshot || reconnectRemoval) && writes.length > 0) {
              return new Promise(resolve => { resolveWriterGet = resolve; });
            }
            return index === 0
              ? { sessionKey, revision: 1, draft: initial }
              : new Promise(resolve => { resolveGet = resolve; });
          }
          const { op, text, baseRevision, attachmentId } = args[0] as { op: string; text: string; baseRevision?: number; attachmentId: string };
          if (op === 'removeAttachment') {
            removals.push(attachmentId);
            return { applied: true, revision: peer.revision, draft: peer };
          }
          if (op === 'addAttachment') {
            adds++;
            return { applied: false, revision: peer.revision, draft: peer };
          }
          writes.push({ text, baseRevision });
          if (writes.length === 1) return new Promise(resolve => { resolveWrite = resolve; });
          if (peerCleared && (baseRevision ?? 0) < tombstone.revision) return { applied: false, ...tombstone };
          if ((conflict || interveningPeer) && baseRevision !== peer.revision) return { applied: false, revision: peer.revision, draft: peer };
          const revision = peerCleared ? 4 : interveningPeer ? peer.revision + 1 : 3;
          return { applied: true, revision, draft: draft(text, revision) };
        };
        state.result = useSyncedComposerDraft({
          deviceId, sessionKey, localDeviceId: 'mobile', connected, invoke: invoke as RemoteInvoke,
          getCurrentText: () => state.text, getCurrentAttachments: () => [],
          onApplyRemoteText: (text) => { state.text = text; },
          onApplyRemoteAttachments: () => {}, onRemoteCleared: () => { state.text = ''; },
        });
        return null;
      }
      const render = (showWriter: boolean, showEditor = true, writerConnected = true, editorConnected = true) => act(() => root.render(<>
        {showWriter && <Composer key="writer" index={0} connected={writerConnected} />}
        {showEditor && <Composer key="retained" index={1} connected={editorConnected} />}
      </>));
      render(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      composers[0].text = 'older write';
      composers[0].result!.syncText(composers[0].text);
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(writes).toEqual([{ text: 'older write', baseRevision: 1 }]);
      if (mode === 'unmounted writer') render(false);
      if (hydrationSnapshot && !postEditHydration) {
        render(true, true, false);
        render(true);
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        expect(resolveWriterGet).toBeDefined();
      }

      composers[1].text = 'queued edit';
      composers[1].result!.syncText(composers[1].text);
      await act(async () => { resolveGet({ sessionKey, revision: 1, draft: initial }); });
      expect.soft(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(writes).toHaveLength(1);
      if (mode === 'unmounted editor') render(true, false);
      if (postEditHydration) {
        render(true, false, false);
        render(true, false);
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        expect(resolveWriterGet).toBeDefined();
      }

      if (tombstoneHydration) {
        render(false, true, true, false);
        peerCleared = true;
        render(false);
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      }
      if ((mode === 'retained writer' && receipt === 'accepted') || interveningPeer) {
        act(() => emitPush(deviceId, { sessionKey, op: 'setText', draft: older, revision: 2, updatedAt: 2000,
          sourceDeviceId: sameTextAttachment ? 'mobile' : undefined }));
        expect.soft(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'queued edit', dirtyText: true });
      }
      if (hydrationSnapshot) {
        const snapshot = localAttachmentHydration ? { ...peer, sourceDeviceId: 'mobile' } : peer;
        await act(async () => { resolveWriterGet!({ sessionKey, revision: snapshot.revision, draft: snapshot }); });
      } else if (reconnectRemoval) {
        render(true, false, false);
        recordPendingRemoteDraftAttachmentRemoval(deviceId, sessionKey, attachment.id);
        render(true, false);
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        expect(removals).toEqual([attachment.id]);
        expect(resolveWriterGet).toBeDefined();
      } else if (rejectedAdd) {
        const path = buildAttachmentOssRef({ ossKey: 'uploads/image.png', mimeType: attachment.mimeType, originalName: attachment.name, size: attachment.size, sha256: 'f'.repeat(64) });
        await act(async () => { composers[0].result!.syncUploadedAttachment({ ...attachment, path, url: path, category: 'image' }); });
        expect(adds).toBe(1);
      } else if (interveningPeer) {
        const sourceDeviceId = receipt === 'accepted before peer edit' ? 'peer' : undefined;
        act(() => emitPush(deviceId, {
          sessionKey, op: attachmentSnapshot ? 'addAttachment' : 'setText', draft: peer,
          revision: peer.revision, updatedAt: peer.updatedAt, sourceDeviceId,
        }));
      }
      expect.soft(composers[1].text).toBe('queued edit');
      await act(async () => {
        resolveWrite(receipt === 'accepted' || interveningPeer || tombstoneHydration
          ? { applied: true, revision: 2, draft: older }
          : conflict ? { applied: false, revision: peer.revision, draft: matchingConflict ? { ...peer, sourceDeviceId: 'peer' } : peer }
            : { applied: false, revision: 2, draft: null, clearedAt: 2000 });
      });
      const expected = conflict || interveningPeer ? peer : draft('queued edit', 3);
      expect(writes[0]).toEqual({ text: 'older write', baseRevision: 1 });
      expect(writes[1].text).toBe('queued edit');
      if (sameTextHydration) expect(writes[1].baseRevision).toBeLessThan(peer.revision);
      else expect(writes[1].baseRevision).toBe(conflict ? 1 : 2);
      if (tombstoneHydration) {
        expect(composers[1].text).toBe('');
        expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toBeUndefined();
        return;
      }
      expect(composers[mode === 'unmounted editor' ? 0 : 1].text).toBe(expected.text);
      expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject(expected === peer ? peer : { text: expected.text, revision: expected.revision });
      expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
    },
  );

  it('transfers an unmounted queued edit to the surviving writer', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'handoff-after-blocking-writer';
    const draft = (text: string, revision: number) => ({ sessionKey, text, revision, updatedAt: revision * 1000, attachments: [] });
    let resolveFirstWrite!: (value: unknown) => void;
    let resolveHandoff!: (value: unknown) => void;
    const writes: Array<{ text: string; baseRevision?: number }> = [];
    const composers = Array.from({ length: 2 }, () => ({ text: '', result: undefined as UseSyncedComposerDraftResult | undefined }));
    function Composer({ index }: { index: number }) {
      const state = composers[index];
      const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, revision: 1, draft: draft('initial', 1) };
        const { text, baseRevision } = args[0] as { text: string; baseRevision?: number };
        writes.push({ text, baseRevision });
        if (text === 'A') return new Promise(resolve => { resolveFirstWrite = resolve; });
        return new Promise(resolve => { resolveHandoff = resolve; });
      };
      state.result = useSyncedComposerDraft({
        deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
        getCurrentText: () => state.text, getCurrentAttachments: () => [],
        onApplyRemoteText: text => { state.text = text; },
        onApplyRemoteAttachments: () => {}, onRemoteCleared: () => { state.text = ''; },
      });
      return null;
    }
    const render = (showQueuedComposer: boolean) => act(() => root.render(<>
      <Composer key="surviving" index={0} />
      {showQueuedComposer && <Composer key="queued" index={1} />}
    </>));

    render(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    composers[0].text = 'A';
    composers[0].result!.syncText('A');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(writes).toEqual([{ text: 'A', baseRevision: 1 }]);

    composers[1].text = 'B';
    composers[1].result!.syncText('B');
    render(false);
    await act(async () => { resolveFirstWrite({ applied: true, revision: 2, draft: draft('A', 2) }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(writes.map(write => write.text)).toEqual(['A', 'B']);
    expect.soft(composers[0].text).toBe('B');
    await act(async () => { resolveHandoff({ applied: true, revision: 3, draft: draft('B', 3) }); });
    expect.soft(composers[0].text).toBe('B');
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'B', revision: 3 });
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
  });


  it.each([
    'sender closes', 'editor closes', 'editor closes with newer peer draft',
    'editor closes with clock skew', 'editor types after peer draft', 'editor closes with attachment snapshot',
    'editor closes with same-text attachment snapshot',
  ] as const)(
    'settles a queued edit after the pending clear (%s)', async (scenario) => {
    const deviceId = 'mac-mini';
    const sessionKey = 'handoff-during-clear';
    const draft = (text: string, revision: number) => ({ sessionKey, text, revision, updatedAt: revision * 1000, attachments: [] });
    let hostDraft: ReturnType<typeof draft> | null = draft('sent message', 1);
    const sameTextAttachment = scenario === 'editor closes with same-text attachment snapshot';
    const attachmentSnapshot = sameTextAttachment || scenario === 'editor closes with attachment snapshot';
    const writes: Array<{ op: string; text?: string; baseRevision?: number }> = [];
    let resolveClear!: (value: unknown) => void;
    const composers = Array.from({ length: 2 }, () => ({ text: '', result: undefined as UseSyncedComposerDraftResult | undefined }));
    function Composer({ index }: { index: number }) {
      const state = composers[index];
      const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, revision: hostDraft?.revision ?? 2, draft: hostDraft };
        const mut = args[0] as { op: string; text?: string; baseRevision?: number };
        writes.push({ op: mut.op, text: mut.text, baseRevision: mut.baseRevision });
        if (mut.op === 'clear') return new Promise(resolve => { resolveClear = resolve; });
        if (attachmentSnapshot && hostDraft && mut.baseRevision !== hostDraft.revision) {
          return { applied: false, revision: hostDraft.revision, draft: hostDraft };
        }
        hostDraft = draft(mut.text ?? '', (mut.baseRevision ?? 0) + 1);
        return { applied: true, revision: hostDraft.revision, draft: hostDraft };
      };
      state.result = useSyncedComposerDraft({
        deviceId, sessionKey, localDeviceId: 'mobile', connected: true, invoke: invoke as RemoteInvoke,
        getCurrentText: () => state.text, getCurrentAttachments: () => [],
        onApplyRemoteText: text => { state.text = text; },
        onApplyRemoteAttachments: () => {}, onRemoteCleared: () => { state.text = ''; },
      });
      return null;
    }
    const render = (showSender: boolean, showEditor = true) => act(() => root.render(<>
      {showSender && <Composer key="sender" index={0} />}
      {showEditor && <Composer key="editor" index={1} />}
    </>));

    render(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    composers[0].text = '';
    composers[0].result!.clearSyncedDraft('sent');
    const senderCloses = scenario === 'sender closes';
    const editor = composers[senderCloses ? 0 : 1];
    const pushPeer = (updatedAt: number) => {
      hostDraft = { ...draft('peer draft', 3), updatedAt };
      act(() => emitPush(deviceId, { sessionKey, op: 'setText', draft: hostDraft, revision: 3, updatedAt, sourceDeviceId: 'peer' }));
    };
    if (scenario === 'editor types after peer draft') pushPeer(Date.now() + 1);
    editor.text = 'NEXT';
    editor.result!.syncText('NEXT');
    render(!senderCloses, senderCloses);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    const newerPeer = scenario === 'editor closes with newer peer draft' || scenario === 'editor closes with clock skew';
    if (attachmentSnapshot) {
      if (sameTextAttachment) {
        act(() => emitPush(deviceId, { sessionKey, op: 'setText', draft: draft('peer draft', 3), revision: 3, updatedAt: 3000, sourceDeviceId: 'mobile' }));
      }
      const snapshot = draft('peer draft', sameTextAttachment ? 5 : 4);
      hostDraft = snapshot;
      act(() => emitPush(deviceId, { sessionKey, op: 'addAttachment', draft: snapshot, revision: snapshot.revision, updatedAt: snapshot.updatedAt }));
    } else if (newerPeer) {
      pushPeer(Date.now() + (scenario === 'editor closes with clock skew' ? -10_000 : 1));
    }
    await act(async () => { resolveClear({ applied: true, revision: 2, draft: null, clearedAt: 2000 }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });

    const expected = newerPeer || attachmentSnapshot ? 'peer draft' : 'NEXT';
    expect(writes.filter(write => write.op === 'setText').map(write => write.text)).toEqual(newerPeer ? [] : ['NEXT']);
    if (attachmentSnapshot) expect(writes.at(-1)?.baseRevision).toBe(2);
    expect(hostDraft?.text).toBe(expected);
    expect(composers[senderCloses ? 1 : 0].text).toBe(expected);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: expected });
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
  });

  it('flushes a waiting edit after an uncertain writer failure', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'handoff-after-ambiguous-failure';
    const draft = (text: string, revision: number) => ({ sessionKey, text, revision, updatedAt: revision * 1000, attachments: [] });
    let hostDraft = draft('initial', 1);
    const writes: Array<{ text: string; baseRevision?: number }> = [];
    let resolveFirstWrite!: (value: unknown) => void;
    const composers = Array.from({ length: 2 }, () => ({ text: '', result: undefined as UseSyncedComposerDraftResult | undefined }));
    function Composer({ index }: { index: number }) {
      const state = composers[index];
      const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, revision: hostDraft.revision, draft: hostDraft };
        const { text, baseRevision } = args[0] as { text: string; baseRevision?: number };
        writes.push({ text, baseRevision });
        if (text === 'A') return new Promise(resolve => { resolveFirstWrite = resolve; });
        hostDraft = draft(text, (baseRevision ?? 0) + 1);
        return { applied: true, revision: hostDraft.revision, draft: hostDraft };
      };
      state.result = useSyncedComposerDraft({
        deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
        getCurrentText: () => state.text, getCurrentAttachments: () => [],
        onApplyRemoteText: text => { state.text = text; },
        onApplyRemoteAttachments: () => {}, onRemoteCleared: () => { state.text = ''; },
      });
      return null;
    }
    const render = () => act(() => root.render(<>
      <Composer key="writer" index={0} />
      <Composer key="waiting" index={1} />
    </>));

    render();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    composers[0].text = 'A';
    composers[0].result!.syncText('A');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(writes.map(write => write.text)).toEqual(['A']);

    composers[1].text = 'B';
    composers[1].result!.syncText('B');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(writes.map(write => write.text)).toEqual(['A']);

    await act(async () => { resolveFirstWrite(null); });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });

    expect(writes.map(write => write.text)).toEqual(['A', 'B']);
    expect(hostDraft.text).toBe('B');
  });

  it('hands an unmounted failed write to the surviving composer', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'handoff-after-unmount-failure';
    const draft = (text: string, revision: number) => ({ sessionKey, text, revision, updatedAt: revision * 1000, attachments: [] });
    let hostDraft = draft('initial', 1);
    const writes: string[] = [];
    const composers = Array.from({ length: 2 }, () => ({ text: '', result: undefined as UseSyncedComposerDraftResult | undefined }));
    let connected = true;
    function Composer({ index }: { index: number }) {
      const state = composers[index];
      const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, revision: hostDraft.revision, draft: hostDraft };
        const { text } = args[0] as { text: string };
        writes.push(text);
        if (writes.length <= 2) return null;
        hostDraft = draft(text, hostDraft.revision + 1);
        return { applied: true, revision: hostDraft.revision, draft: hostDraft };
      };
      state.result = useSyncedComposerDraft({
        deviceId, sessionKey, connected, invoke: invoke as RemoteInvoke,
        getCurrentText: () => state.text, getCurrentAttachments: () => [],
        onApplyRemoteText: text => { state.text = text; },
        onApplyRemoteAttachments: () => {}, onRemoteCleared: () => { state.text = ''; },
      });
      return null;
    }
    const render = (showWriter: boolean) => act(() => root.render(<>
      {showWriter && <Composer key="writer" index={0} />}
      <Composer key="retained" index={1} />
    </>));

    render(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    composers[0].text = 'A';
    composers[0].result!.syncText('A');
    render(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(writes).toEqual(['A', 'A']);
    hostDraft = draft('C', 3);
    act(() => emitPush(deviceId, { sessionKey, op: 'setText', draft: hostDraft, revision: 3, updatedAt: 3000 }));
    connected = false;
    render(false);
    connected = true;
    render(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });

    expect(writes).toEqual(['A', 'A']);
    expect(hostDraft.text).toBe('C');
  });

  it.each([
    ['retained writer', 'peer update before failure'],
    ['mounted request', 'peer update before failure'],
    ['unmount request', 'peer update before failure'],
    ['unmount request', 'peer deletion before failure'],
    ['unmount request', 'peer deletion after failure'],
    ['unmount request', 'local empty echo after failure'],
  ] as const)('reconciles failed shared text with the remote version (%s, %s)', async (request, event) => {
    const deviceId = 'mac-mini';
    const sessionKey = 'failed-text-supersession';
    const draft = (text: string, revision: number) => ({ sessionKey, text, revision, updatedAt: revision * 1000, attachments: [] });
    let hostDraft: ReturnType<typeof draft> | null = draft('initial', 1);
    const displayed = { writer: '', retained: '' };
    let writer!: UseSyncedComposerDraftResult;
    let retained!: UseSyncedComposerDraftResult;
    let failWrite!: (error: Error) => void;
    let recover = false;
    const writes: Array<{ text: string; baseRevision?: number }> = [];
    const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, revision: hostDraft?.revision ?? 3, draft: hostDraft };
      const { text, baseRevision } = args[0] as { text: string; baseRevision?: number };
      writes.push({ text, baseRevision });
      if (writes.length === 1) return new Promise<unknown>((_resolve, reject) => { failWrite = reject; });
      if (!recover) return null;
      hostDraft = draft(text, (baseRevision ?? 0) + 1);
      return { applied: true, revision: hostDraft.revision, draft: hostDraft };
    };
    function Composer({ role }: { role: keyof typeof displayed }) {
      const hook = useSyncedComposerDraft({
        deviceId, sessionKey, connected: true, localDeviceId: 'mobile', invoke: invoke as RemoteInvoke,
        getCurrentText: () => displayed[role], getCurrentAttachments: () => [],
        onApplyRemoteText: text => { displayed[role] = text; }, onApplyRemoteAttachments: () => {},
        onRemoteCleared: () => { displayed[role] = ''; },
      });
      if (role === 'writer') writer = hook;
      else retained = hook;
      return null;
    }
    const render = (showWriter: boolean) => act(() => root.render(<>
      {showWriter && <Composer key="writer" role="writer" />}
      <Composer key="retained" role="retained" />
    </>));
    render(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    act(() => { displayed.writer = 'A'; writer.syncText('A'); });
    if (request !== 'unmount request') await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    if (request !== 'retained writer') render(false);
    expect(writes).toEqual([{ text: 'A', baseRevision: 1 }]);

    const updateBeforeFailure = event === 'peer update before failure' || event === 'peer deletion before failure';
    const expectedRemoteText = event === 'peer update before failure' ? 'B' : '';
    const localEcho = event === 'local empty echo after failure';
    const publish = () => {
      hostDraft = expectedRemoteText ? draft(expectedRemoteText, 3) : null;
      act(() => emitPush(deviceId, {
        sessionKey, op: 'setText', draft: hostDraft, revision: 3, updatedAt: 3000,
        sourceDeviceId: localEcho ? 'mobile' : 'peer',
        ...(hostDraft ? {} : { clearedAt: 3000 }),
      }));
    };
    if (updateBeforeFailure) publish();
    recover = updateBeforeFailure;
    await act(async () => { failWrite(new Error('timeout')); });
    if (!updateBeforeFailure) {
      expect(writes).toHaveLength(2);
      publish();
      recover = true;
      await act(async () => { await retained.flushPendingText(); });
    }

    expect(writes).toHaveLength(updateBeforeFailure ? 1 : localEcho ? 3 : 2);
    expect(hostDraft?.text ?? '').toBe(localEcho ? 'A' : expectedRemoteText);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
    if (!localEcho) expect(displayed.retained).toBe(expectedRemoteText);
    if (request === 'retained writer') expect(displayed.writer).toBe(expectedRemoteText);
  });

  it('bounds automatic retries of a shared edit after repeated writer failures', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'bounded-writer-failures';
    const draft = { sessionKey, text: 'initial', revision: 1, updatedAt: 1000, attachments: [] };
    const writes: string[] = [];
    const composers = Array.from({ length: 2 }, () => ({ text: '', result: undefined as UseSyncedComposerDraftResult | undefined }));
    function Composer({ index }: { index: number }) {
      const state = composers[index];
      const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, revision: draft.revision, draft };
        writes.push((args[0] as { text: string }).text);
        return null;
      };
      state.result = useSyncedComposerDraft({
        deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
        getCurrentText: () => state.text, getCurrentAttachments: () => [],
        onApplyRemoteText: text => { state.text = text; },
        onApplyRemoteAttachments: () => {}, onRemoteCleared: () => { state.text = ''; },
      });
      return null;
    }
    act(() => root.render(<><Composer index={0} /><Composer index={1} /></>));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    composers[0].text = 'A';
    composers[0].result!.syncText('A');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });

    expect(writes).toHaveLength(2);
  });

  it.each([
    ['mounted', 'original cache'], ['unmounted', 'original cache'],
    ['mounted', 'newer dirty cache'], ['unmounted', 'newer dirty cache'],
  ] as const)('settles a tombstone rejection for retained composers (%s writer, %s)', async (lifecycle, cacheState) => {
    const deviceId = 'mac-mini';
    const sessionKey = 'unmounted-tombstone';
    const draft = (text: string, revision: number) => ({ sessionKey, text, revision, updatedAt: revision * 1000, attachments: [] });
    let hostDraft = draft('offline draft', 1);
    const writes: string[] = [];
    let resolveWrite!: (value: unknown) => void;
    let tombstoned = false;
    const composers = Array.from({ length: 2 }, () => ({ text: '', result: undefined as UseSyncedComposerDraftResult | undefined }));
    let connected = true;
    function Composer({ index }: { index: number }) {
      const state = composers[index];
      const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return tombstoned ? { sessionKey, revision: 2, draft: null, clearedAt: 2000 }
            : { sessionKey, revision: hostDraft.revision, draft: hostDraft };
        }
        const { text } = args[0] as { text: string };
        writes.push(text);
        if (index === 0) return new Promise(resolve => { resolveWrite = resolve; });
        hostDraft = draft(text, hostDraft.revision + 1);
        return { applied: true, revision: hostDraft.revision, draft: hostDraft };
      };
      state.result = useSyncedComposerDraft({
        deviceId, sessionKey, connected, invoke: invoke as RemoteInvoke,
        getCurrentText: () => state.text, getCurrentAttachments: () => [],
        onApplyRemoteText: text => { state.text = text; },
        onApplyRemoteAttachments: () => {}, onRemoteCleared: () => { state.text = ''; },
      });
      return null;
    }
    const render = (showWriter: boolean) => act(() => root.render(<>
      {showWriter && <Composer key="writer" index={0} />}
      <Composer key="retained" index={1} />
    </>));

    writeSyncedComposerDraft(deviceId, sessionKey, { deviceId, ...draft('stale offline edit', 1), dirtyText: true }, { immediate: true });
    tombstoned = true;
    const showWriter = lifecycle === 'mounted';
    render(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(composers[1].text).toBe('stale offline edit');
    if (!showWriter) render(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(writes).toEqual(['stale offline edit']);
    if (cacheState === 'newer dirty cache') {
      act(() => emitPush(deviceId, { sessionKey, op: 'removeAttachment', draft: null, revision: 3, updatedAt: 3000 }));
      expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'stale offline edit', revision: 3, dirtyText: true });
    }

    await act(async () => { resolveWrite({ applied: false, draft: null, revision: 2, clearedAt: 2000 }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(composers[1].text).toBe('');
    if (showWriter) expect(composers[0].text).toBe('');
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toBeUndefined();

    connected = false;
    render(showWriter);
    connected = true;
    render(showWriter);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(writes).toEqual(['stale offline edit']);
  });

  it.each([
    ['unmounted', '', false, false], ['unmounted', '  ', false, false], ['mounted', '', false, false], ['mounted', '  ', false, false],
    ['unmounted', '', true, false], ['mounted', '', true, false],
    ['unmounted', '', false, true], ['unmounted', '  ', false, true],
    ['mounted', '', false, true], ['mounted', '  ', false, true],
  ] as const)('replays an empty text settlement without broadcasting a clear (%s, %j, clear ACK: %s, applied: %s)', async (mode, emptyText, afterClear, applied) => {
    const deviceId = 'mac-mini';
    const sessionKey = 'unmounted-empty-noop';
    const retainedClear = vi.fn();
    let connected = true;
    let revision = applied ? 1 : 2;
    let retainedText = '';
    const writes: string[] = [];
    let writer!: UseSyncedComposerDraftResult;
    let retainedComposer!: UseSyncedComposerDraftResult;
    function Composer({ retained }: { retained?: boolean }) {
      const result = useSyncedComposerDraft({
        deviceId, sessionKey, connected,
        invoke: (async (_deviceId: string, channel: string, args: unknown[]) => {
          if (channel === COMPOSER_DRAFT_GET_CHANNEL) return revision === 1
            ? { sessionKey, draft: { sessionKey, text: 'initial', attachments: [], revision, updatedAt: 1000 }, revision }
            : { sessionKey, draft: null, revision, clearedAt: 2000 };
          const { op, text } = args[0] as { op: string; text: string };
          if (op === 'clear') return { applied: true, draft: null, revision: 2, clearedAt: 2000 };
          writes.push(text);
          revision = 2;
          return { applied, draft: null, revision, clearedAt: 2000 };
        }) as RemoteInvoke,
        getCurrentText: () => retained ? retainedText : '', getCurrentAttachments: () => [],
        onApplyRemoteText: next => { if (retained) retainedText = next; }, onApplyRemoteAttachments: () => {},
        onRemoteCleared: retained ? retainedClear : () => {},
      });
      if (retained) retainedComposer = result;
      else writer = result;
      return null;
    }
    const render = (showWriter: boolean) => act(() => root.render(<>
      {showWriter && <Composer key="writer" />}
      <Composer key="retained" retained />
    </>));
    render(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    if (afterClear) {
      await act(async () => { retainedComposer.clearSyncedDraft('sent'); });
      expect(retainedClear).not.toHaveBeenCalled();
    }
    act(() => {
      retainedText = 'A';
      retainedComposer.syncText(retainedText);
      writer.syncText('typed');
      writer.syncText(emptyText);
    });
    if (mode === 'unmounted') render(false);
    else act(() => writer.flushPendingText());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });

    expect(writes).toEqual([emptyText]);
    expect(retainedText).toBe('');
    expect(retainedClear).not.toHaveBeenCalled();
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toBeUndefined();
    revision = 5;
    connected = false;
    render(mode !== 'unmounted');
    connected = true;
    render(mode !== 'unmounted');
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(retainedClear).not.toHaveBeenCalled();
  });

  it.each(['queued at unmount', 'text receipt first', 'clear receipt first'] as const)(
    'preserves an unmounted edit until the final local clear settles (%s)', async (order) => {
      const deviceId = 'mac-mini';
      const sessionKey = 'unmount-behind-local-clear';
      const clears: Array<(result: unknown) => void> = [];
      const writes: Array<{ text: string; baseRevision?: number }> = [];
      const draft = (revision: number) => ({ sessionKey, text: 'NEXT', revision, updatedAt: revision * 1000, attachments: [] });
      let resolveText!: (result: unknown) => void;
      let writer!: UseSyncedComposerDraftResult;
      let retainedText = '';
      function Composer({ retained }: { retained?: boolean }) {
        const result = useSyncedComposerDraft({
          deviceId, sessionKey, connected: true, localDeviceId: 'mobile',
          invoke: (async (_deviceId: string, channel: string, args: unknown[]) => {
            if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, draft: null, revision: 0 };
            const { op, text, baseRevision } = args[0] as { op: string; text: string; baseRevision?: number };
            if (op === 'clear') return new Promise<unknown>(resolve => { clears.push(resolve); });
            writes.push({ text, baseRevision });
            if (baseRevision === 1) return new Promise<unknown>(resolve => { resolveText = resolve; });
            return { applied: true, revision: 4, draft: draft(4) };
          }) as RemoteInvoke,
          getCurrentText: () => retained ? retainedText : '', getCurrentAttachments: () => [],
          onApplyRemoteText: text => { if (retained) retainedText = text; }, onApplyRemoteAttachments: () => {},
          onRemoteCleared: () => { if (retained) retainedText = ''; },
        });
        if (!retained) writer = result;
        return null;
      }
      const render = (showWriter: boolean) => act(() => root.render(<>
        {showWriter && <Composer key="writer" />}
        <Composer key="retained" retained />
      </>));
      render(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      act(() => { writer.clearSyncedDraft('sent'); writer.clearSyncedDraft('sent'); });
      expect(clears).toHaveLength(2);
      await act(async () => { clears[1]({ applied: true, revision: 1, draft: null, clearedAt: 1000 }); });
      act(() => { writer.syncText('NEXT'); });
      const queued = order === 'queued at unmount';
      if (!queued) await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      render(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      expect.soft(writes).toEqual(queued ? [] : [{ text: 'NEXT', baseRevision: 1 }]);
      if (order === 'text receipt first') await act(async () => { resolveText({ applied: true, revision: 2, draft: draft(2) }); });
      expect.soft(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'NEXT', dirtyText: true });

      await act(async () => { clears[0]({ applied: true, revision: 3, draft: null, clearedAt: 3000 }); });
      if (order === 'clear receipt first') await act(async () => { resolveText({ applied: true, revision: 2, draft: draft(2) }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });

      expect(writes).toEqual([
        ...(queued ? [] : [{ text: 'NEXT', baseRevision: 1 }]),
        { text: 'NEXT', baseRevision: 3 },
      ]);
      expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'NEXT', revision: 4 });
      expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
    },
  );

  it('retries a capped shared edit after the connection recovers', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'retry-after-reconnect';
    const draft = (text: string, revision: number) => ({ sessionKey, text, revision, updatedAt: revision * 1000, attachments: [] });
    let hostDraft = draft('initial', 1);
    const writes: string[] = [];
    const composers = Array.from({ length: 2 }, () => ({ text: '', result: undefined as UseSyncedComposerDraftResult | undefined }));
    let connected = true;
    function Composer({ index }: { index: number }) {
      const state = composers[index];
      const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, revision: hostDraft.revision, draft: hostDraft };
        const { text } = args[0] as { text: string };
        writes.push(text);
        if (writes.length <= 2) return null;
        hostDraft = draft(text, hostDraft.revision + 1);
        return { applied: true, revision: hostDraft.revision, draft: hostDraft };
      };
      state.result = useSyncedComposerDraft({
        deviceId, sessionKey, connected, invoke: invoke as RemoteInvoke,
        getCurrentText: () => state.text, getCurrentAttachments: () => [],
        onApplyRemoteText: text => { state.text = text; },
        onApplyRemoteAttachments: () => {}, onRemoteCleared: () => { state.text = ''; },
      });
      return null;
    }
    const render = () => act(() => root.render(<><Composer index={0} /><Composer index={1} /></>));

    render();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    composers[0].text = 'A';
    composers[0].result!.syncText('A');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(writes).toHaveLength(2);

    connected = false;
    render();
    connected = true;
    render();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });

    expect(writes).toEqual(['A', 'A', 'A']);
    expect(hostDraft.text).toBe('A');
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
  });

  it.each(['cached', 'cold', 'cold offline', 'cached edit during GET'] as const)('preserves a failed edit across an older hydration snapshot (%s)', async (cache) => {
    const deviceId = 'mac-mini';
    const sessionKey = 'failed-edit-older-hydration';
    const crossedGet = cache === 'cached edit during GET';
    if (cache === 'cached') writeSyncedComposerDraft(deviceId, sessionKey, {
      deviceId, sessionKey, text: 'A', attachments: [], revision: 1, updatedAt: 1000, dirtyText: true,
    }, { immediate: true });
    if (crossedGet) writeSyncedComposerDraft(deviceId, sessionKey, {
      deviceId, sessionKey, text: 'cached host', attachments: [], revision: 1, updatedAt: 1000,
    }, { immediate: true });
    const writes: string[] = [];
    let hostDraft = { sessionKey, text: 'old host', revision: crossedGet ? 2 : 1, updatedAt: 1000, attachments: [] };
    let text = 'A';
    let resolveGet!: (draft: typeof hostDraft) => void;
    const firstGet = new Promise<typeof hostDraft>(resolve => { resolveGet = resolve; });
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        const draft = (cache === 'cold' || crossedGet) && writes.length < 2 ? await firstGet : hostDraft;
        return { sessionKey, revision: draft.revision, draft: { ...draft, sourceDeviceId: 'peer' } };
      }
      const { text } = args[0] as { text: string };
      writes.push(text);
      if (writes.length === 1) return null;
      hostDraft = { sessionKey, text, revision: hostDraft.revision + 1, updatedAt: 2000, attachments: [] };
      return { applied: true, revision: hostDraft.revision, draft: hostDraft };
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: cache !== 'cold offline', invoke: invoke as RemoteInvoke,
      getCurrentText: () => text, getCurrentAttachments: () => [],
      onApplyRemoteText: next => { text = next; }, onApplyRemoteAttachments: () => {}, onRemoteCleared: () => {},
    });

    if (cache !== 'cached') {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      if (crossedGet) expect(invoke).toHaveBeenCalledWith(deviceId, COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]);
      act(() => { text = 'A'; hook.current.syncText('A'); });
    }
    if (cache === 'cold offline') {
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      hook.rerender({ connected: true });
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    if (crossedGet) expect(writes).toEqual(['A']);
    resolveGet(hostDraft);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(writes).toEqual(['A']);
    expect(text).toBe('A');
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'A', dirtyText: true });

    hook.rerender({ connected: false });
    hook.rerender({ connected: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(writes).toEqual(['A', 'A']);
    expect(hostDraft.text).toBe('A');
  });

  it.each([
    'same-device push', 'same-device GET', 'peer push', 'same-device push then attachment', 'peer push then attachment',
    'same-device push then attachment and GET', 'attachment-only reconnect GET', 'peer text reconnect GET',
  ] as const)(
    'reconciles a failed edit with a higher revision (%s)', async (incoming) => {
      vi.setSystemTime(1000);
      const deviceId = 'mac-mini';
      const localDeviceId = 'mobile';
      const sessionKey = 'failed-edit-late-record';
      const initial = { sessionKey, text: 'initial', revision: 1, updatedAt: 1000, attachments: [] as ComposerDraftAttachment[] };
      const reconnectGet = incoming.endsWith('reconnect GET');
      const isPeer = incoming.startsWith('peer') && !reconnectGet;
      const withAttachmentPush = incoming.includes('attachment') && !reconnectGet;
      const delayedGet = incoming.endsWith('GET') && !reconnectGet;
      const sourceDeviceId = isPeer ? 'other-mobile' : localDeviceId;
      const older = { ...initial, text: 'A1', revision: 2, updatedAt: 2000 };
      const writes: Array<{ text: string; baseRevision: number }> = [];
      let hostDraft: typeof initial & { sourceDeviceId?: string } = initial;
      let hostTextWriteAt = initial.updatedAt;
      let recovered = false;
      let settleSecondWrite!: (result: unknown) => void;
      let text = initial.text;
      let resolveInitialGet!: (draft: typeof older & { sourceDeviceId: string }) => void;
      const initialGet = new Promise<typeof older & { sourceDeviceId: string }>((resolve) => {
        resolveInitialGet = resolve;
      });
      writeSyncedComposerDraft(deviceId, sessionKey, { ...initial, deviceId }, { immediate: true });
      const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          const draft = delayedGet && !recovered ? await initialGet : hostDraft;
          return { sessionKey, revision: draft.revision, draft };
        }
        const write = args[0] as { text: string; baseRevision: number; updatedAt: number };
        writes.push({ text: write.text, baseRevision: write.baseRevision });
        if (write.text === 'A1') {
          hostDraft = older;
          hostTextWriteAt = write.updatedAt;
        }
        if (withAttachmentPush && writes.length === 2) return new Promise<unknown>(resolve => { settleSecondWrite = resolve; });
        if (!recovered) return null;
        if (write.baseRevision < older.revision && write.updatedAt < hostTextWriteAt) {
          return { applied: false, revision: hostDraft.revision, draft: hostDraft };
        }
        hostDraft = { ...hostDraft, text: write.text, revision: hostDraft.revision + 1 };
        return { applied: true, revision: hostDraft.revision, draft: hostDraft };
      };
      const hook = mountHook({
        deviceId, localDeviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
        getCurrentText: () => text, getCurrentAttachments: () => [],
        onApplyRemoteText: next => { text = next; }, onApplyRemoteAttachments: () => {}, onRemoteCleared: () => {},
      });

      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      for (const edit of ['A1', 'A2']) {
        act(() => { text = edit; hook.current.syncText(edit); });
        await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      }
      expect(writes).toEqual([{ text: 'A1', baseRevision: 1 }, { text: 'A2', baseRevision: 1 }]);
      expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'A2', dirtyText: true });

      await act(async () => {
        if (incoming === 'same-device GET') {
          resolveInitialGet({ ...older, sourceDeviceId });
        } else {
          emitPush(deviceId, { sessionKey, op: 'setText', draft: older, revision: 2, updatedAt: 2000, sourceDeviceId });
        }
      });

      const observedRevision = withAttachmentPush || reconnectGet ? 3 : 2;
      if (withAttachmentPush) {
        hostDraft = { ...older, revision: 3, updatedAt: 3000 };
        act(() => emitPush(deviceId, { sessionKey, op: 'addAttachment', draft: hostDraft, revision: 3, updatedAt: 3000, sourceDeviceId: 'other-mobile' }));
        await act(async () => { settleSecondWrite(null); });
        if (delayedGet) {
          await act(async () => { resolveInitialGet({ ...hostDraft, sourceDeviceId: 'other-mobile' }); });
        }
      }
      const peerText = incoming === 'peer text reconnect GET' ? 'peer edit' : isPeer ? 'A1' : null;
      if (reconnectGet) {
        const attachment: ComposerDraftAttachment = { id: 'file', name: 'image.png', mimeType: 'image/png', size: 123, ext: '.png', category: 'image', addedAt: 3000 };
        hostDraft = {
          ...older, revision: 3, updatedAt: 3000, text: peerText ?? older.text, sourceDeviceId: 'other-mobile',
          attachments: peerText ? [] : [attachment],
        };
        hook.rerender({ connected: false });
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        hook.rerender({ connected: true });
        await act(async () => { await vi.advanceTimersByTimeAsync(500); });
        expect(writes.slice(2)).toEqual([{ text: 'A2', baseRevision: 2 }]);
        expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.attachments).toEqual(hostDraft.attachments);
      }
      expect(text).toBe(peerText ?? 'A2');
      expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text, revision: observedRevision });
      expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBe(peerText ? undefined : true);

      recovered = true;
      const writesBeforeRecovery = writes.length;
      hook.rerender({ connected: false });
      hook.rerender({ connected: true });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(writes.slice(writesBeforeRecovery)).toEqual(peerText ? [] : [{
        text: 'A2', baseRevision: incoming === 'same-device GET' || withAttachmentPush ? 1 : observedRevision,
      }]);
      expect(hostDraft.text).toBe(peerText ?? 'A2');
      expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
    },
  );

  it('keeps a new scope edit when an old scope write is tombstoned', async () => {
    const deviceId = 'mac-mini';
    const writes: Array<{ sessionKey: string; text: string }> = [];
    let resolveOldWrite!: (value: unknown) => void;
    let text = '';
    const hook = mountHook({
      deviceId,
      sessionKey: 'scope-old',
      connected: true,
      invoke: (async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey: args[0], revision: 0, draft: null };
        const mut = args[0] as { sessionKey: string; text?: string };
        writes.push({ sessionKey: mut.sessionKey, text: mut.text ?? '' });
        if (mut.text === 'A') return new Promise<unknown>(resolve => { resolveOldWrite = resolve; });
        return {
          applied: true,
          revision: 1,
          draft: { sessionKey: mut.sessionKey, text: mut.text ?? '', attachments: [], revision: 1, updatedAt: 1000 },
        };
      }) as RemoteInvoke,
      getCurrentText: () => text,
      getCurrentAttachments: () => [],
      onApplyRemoteText: next => { text = next; },
      onApplyRemoteAttachments: () => {},
      onRemoteCleared: () => { text = ''; },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    text = 'A';
    hook.current.syncText('A');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(writes).toEqual([{ sessionKey: 'scope-old', text: 'A' }]);

    text = 'B';
    hook.rerender({ sessionKey: 'scope-new' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    hook.current.syncText('B');
    await act(async () => { resolveOldWrite({ applied: false, draft: null, revision: 2, clearedAt: 2000 }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });

    expect(writes).toEqual([
      { sessionKey: 'scope-old', text: 'A' },
      { sessionKey: 'scope-new', text: 'B' },
    ]);
    expect(text).toBe('B');
  });

  it('replays a newer peer draft when a stale tombstone arrives for an unmounted write', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'stale-tombstone-with-newer-peer';
    const draft = (text: string, revision: number) => ({ sessionKey, text, revision, updatedAt: revision * 1000, attachments: [] });
    let hostDraft = draft('initial', 1);
    const writes: string[] = [];
    let resolveWrite!: (value: unknown) => void;
    const composers = Array.from({ length: 2 }, () => ({ text: '', result: undefined as UseSyncedComposerDraftResult | undefined }));
    function Composer({ index }: { index: number }) {
      const state = composers[index];
      const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, revision: hostDraft.revision, draft: hostDraft };
        const { text } = args[0] as { text: string };
        writes.push(text);
        if (index === 0) return new Promise(resolve => { resolveWrite = resolve; });
        hostDraft = draft(text, hostDraft.revision + 1);
        return { applied: true, revision: hostDraft.revision, draft: hostDraft };
      };
      state.result = useSyncedComposerDraft({
        deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
        getCurrentText: () => state.text, getCurrentAttachments: () => [],
        onApplyRemoteText: text => { state.text = text; },
        onApplyRemoteAttachments: () => {}, onRemoteCleared: () => { state.text = ''; },
      });
      return null;
    }
    const render = (showWriter: boolean) => act(() => root.render(<>
      {showWriter && <Composer key="writer" index={0} />}
      <Composer key="retained" index={1} />
    </>));

    render(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    composers[0].text = 'A';
    composers[0].result!.syncText('A');
    render(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(writes).toEqual(['A']);

    hostDraft = draft('C', 3);
    act(() => emitPush(deviceId, { sessionKey, op: 'setText', draft: hostDraft, revision: 3, updatedAt: 3000 }));
    expect(composers[1].text).toBe('C');

    await act(async () => { resolveWrite({ applied: false, draft: null, revision: 2, clearedAt: 2000 }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(composers[1].text).toBe('C');
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'C', revision: 3 });
    expect(writes).toEqual(['A']);
  });

  it.each(['ack-first', 'push-first'] as const)('writes only the latest queued edit across retained composers (%s)', async order => {
    const deviceId = 'mac-mini';
    const sessionKey = 'ordered-retained-writes';
    const draft = (text: string, revision: number) => ({ sessionKey, text, revision, updatedAt: revision * 1000, attachments: [] });
    let hostDraft = draft('initial', 1);
    const writes: Array<{ text: string; baseRevision?: number }> = [];
    const receipts: Array<() => void> = [];
    const composers = Array.from({ length: 2 }, () => ({ text: '', result: undefined as UseSyncedComposerDraftResult | undefined }));
    const push = (record: typeof hostDraft) => emitPush(deviceId, {
      sessionKey, op: 'setText', draft: record, revision: record.revision, updatedAt: record.updatedAt,
    });
    const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, revision: hostDraft.revision, draft: hostDraft };
      const { text, baseRevision } = args[0] as { text: string; baseRevision?: number };
      writes.push({ text, baseRevision });
      const applied = baseRevision === hostDraft.revision;
      if (applied) hostDraft = draft(text, hostDraft.revision + 1);
      const record = hostDraft;
      return new Promise(resolve => {
        receipts.push(() => resolve({ applied, revision: record.revision, draft: record }));
      });
    };
    function Composer({ index }: { index: number }) {
      const state = composers[index];
      state.result = useSyncedComposerDraft({
        deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
        getCurrentText: () => state.text, getCurrentAttachments: () => [],
        onApplyRemoteText: text => { state.text = text; },
        onApplyRemoteAttachments: () => {}, onRemoteCleared: () => { state.text = ''; },
      });
      return null;
    }
    act(() => root.render(<><Composer index={0} /><Composer index={1} /></>));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const type = (index: number, text: string) => {
      composers[index].text = text;
      composers[index].result!.syncText(text);
    };
    type(0, 'A1');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    type(0, 'A2');
    type(1, 'B');
    act(() => composers[0].result!.syncRemovedAttachment('local-only'));
    expect.soft(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'B', dirtyText: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(writes).toEqual([{ text: 'A1', baseRevision: 1 }]);

    for (let count = 0; count < 2; count += 1) {
      const record = hostDraft;
      if (order === 'push-first') act(() => push(record));
      await act(async () => { receipts.shift()!(); });
      if (order === 'ack-first') act(() => push(record));
    }
    expect(writes).toEqual([{ text: 'A1', baseRevision: 1 }, { text: 'B', baseRevision: 2 }]);
    expect(hostDraft.text).toBe('B');
    expect(composers.map(composer => composer.text)).toEqual(['B', 'B']);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'B', revision: 3 });
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
  });

  it.each(['receipt first', 'peer first', 'peer then attachment receipt'])('settles a shared text receipt after its writer unmounts (%s)', async order => {
    const deviceId = 'mac-mini';
    const sessionKey = 'unmounted-receipt';
    const draft = (text: string, revision: number, attachments: ComposerDraftAttachment[] = []) => ({ sessionKey, text, revision, updatedAt: revision * 1000, attachments });
    const withAttachment = order === 'peer then attachment receipt';
    const attachment: ComposerDraftAttachment = { id: 'file', name: 'image.png', mimeType: 'image/png', size: 123, ext: '.png', category: 'image', addedAt: 4000 };
    let hostDraft = draft('initial', withAttachment ? 2 : 1);
    const writes: Array<{ text: string; baseRevision?: number }> = [];
    let resolveWrite!: (value: unknown) => void;
    const composers = Array.from({ length: 2 }, () => ({ text: '', result: undefined as UseSyncedComposerDraftResult | undefined }));
    function Composer({ index }: { index: number }) {
      const state = composers[index];
      const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, revision: hostDraft.revision, draft: hostDraft };
        const { op, text, baseRevision } = args[0] as { op: string; text: string; baseRevision?: number };
        if (op === 'addAttachment') {
          hostDraft = draft('B', 4, [attachment]);
          return { applied: true, revision: 4, draft: hostDraft };
        }
        writes.push({ text, baseRevision });
        if (index === 0) return new Promise(resolve => { resolveWrite = resolve; });
        hostDraft = draft(text, hostDraft.revision + 1);
        return { applied: true, revision: hostDraft.revision, draft: hostDraft };
      };
      state.result = useSyncedComposerDraft({
        deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
        getCurrentText: () => state.text, getCurrentAttachments: () => [],
        onApplyRemoteText: text => { state.text = text; },
        onApplyRemoteAttachments: () => {}, onRemoteCleared: () => { state.text = ''; },
      });
      return null;
    }
    const render = (showWriter: boolean) => act(() => root.render(<>
      {showWriter && <Composer key="writer" index={0} />}
      <Composer key="retained" index={1} />
    </>));
    render(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    composers[0].text = 'A';
    composers[0].result!.syncText('A');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(writes).toEqual([{ text: 'A', baseRevision: withAttachment ? 2 : 1 }]);
    render(false);
    hostDraft = draft('B', 3);
    if (order !== 'receipt first') act(() => emitPush(deviceId, { sessionKey, op: 'setText', draft: hostDraft, revision: 3, updatedAt: 3000 }));
    if (withAttachment) {
      const path = buildAttachmentOssRef({ ossKey: 'uploads/image.png', mimeType: attachment.mimeType, originalName: attachment.name, size: attachment.size, sha256: 'f'.repeat(64) });
      await act(async () => { composers[1].result!.syncUploadedAttachment({ ...attachment, path, url: path, category: 'image' }); });
      expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'A', revision: 4, attachments: [attachment], dirtyText: true });
    }
    await act(async () => { resolveWrite({ applied: true, revision: 2, draft: draft('A', 2) }); });
    if (order === 'receipt first') act(() => emitPush(deviceId, { sessionKey, op: 'setText', draft: hostDraft, revision: 3, updatedAt: 3000 }));
    expect.soft(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
    expect(writes).toHaveLength(1);
    expect(composers[1].text).toBe('B');
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'B', revision: withAttachment ? 4 : 3, attachments: withAttachment ? [attachment] : [] });
  });

  it.each([
    ['mounted', 'newer push'], ['unmounted', 'newer push'],
    ['mounted', 'newer receipt'], ['unmounted', 'newer receipt'],
  ] as const)('reconciles the retained composer with the settled snapshot (%s writer, %s)', async (lifecycle, source) => {
    const deviceId = 'mac-mini';
    const sessionKey = 'shared-restored-edit-settlement';
    const draft = (text: string, revision: number) => ({ sessionKey, text, revision, updatedAt: revision * 1000, attachments: [] });
    writeSyncedComposerDraft(deviceId, sessionKey, { ...draft('A', 1), deviceId, dirtyText: true }, { immediate: true });
    const newer = source === 'newer push' ? draft('B', 3) : draft('C', 4);
    const displayed = { writer: '', retained: '' };
    let resolveWrite!: (result: unknown) => void;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { revision: 0, draft: null };
      return new Promise<unknown>(resolve => { resolveWrite = resolve; });
    });
    function Composer({ role }: { role: keyof typeof displayed }) {
      useSyncedComposerDraft({
        deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
        getCurrentText: () => displayed[role], getCurrentAttachments: () => [],
        onApplyRemoteText: text => { displayed[role] = text; }, onApplyRemoteAttachments: () => {},
        onRemoteCleared: () => { displayed[role] = ''; },
      });
      return null;
    }
    const render = (showWriter: boolean) => act(() => root.render(<>
      {showWriter && <Composer key="writer" role="writer" />}
      <Composer key="retained" role="retained" />
    </>));
    render(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(displayed).toEqual({ writer: 'A', retained: 'A' });
    expect(invoke.mock.calls.filter(([, channel]) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toHaveLength(1);

    if (lifecycle === 'unmounted') render(false);
    act(() => emitPush(deviceId, { sessionKey, op: 'setText', draft: draft('B', 3), revision: 3, updatedAt: 3000 }));
    expect(displayed.retained).toBe('A');
    await act(async () => {
      resolveWrite(source === 'newer push'
        ? { applied: true, revision: 2, draft: draft('A', 2) }
        : { applied: false, revision: 4, draft: newer });
    });

    expect(displayed.retained).toBe(newer.text);
    if (lifecycle === 'mounted') expect(displayed.writer).toBe(newer.text);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: newer.text, revision: newer.revision });
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
    expect(invoke.mock.calls.filter(([, channel]) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toHaveLength(1);
  });

  it('wakes a queued edit after a superseded handoff receipt', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'superseded-handoff';
    const draft = (text: string, revision: number) => ({ sessionKey, text, revision, updatedAt: revision * 1000, attachments: [] });
    let hostDraft = draft('initial', 1);
    const writes: Array<{ text: string; baseRevision?: number }> = [];
    let resolveHandoff!: (value: unknown) => void;
    const composers = Array.from({ length: 2 }, () => ({ text: '', result: undefined as UseSyncedComposerDraftResult | undefined }));
    function Composer({ index }: { index: number }) {
      const state = composers[index];
      const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, revision: hostDraft.revision, draft: hostDraft };
        const { text, baseRevision } = args[0] as { text: string; baseRevision?: number };
        writes.push({ text, baseRevision });
        if (text === 'A') return new Promise(resolve => { resolveHandoff = resolve; });
        hostDraft = draft(text, (baseRevision ?? 0) + 1);
        return { applied: true, revision: hostDraft.revision, draft: hostDraft };
      };
      state.result = useSyncedComposerDraft({
        deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
        getCurrentText: () => state.text, getCurrentAttachments: () => [],
        onApplyRemoteText: text => { state.text = text; },
        onApplyRemoteAttachments: () => {}, onRemoteCleared: () => { state.text = ''; },
      });
      return null;
    }
    const render = (showWriter: boolean) => act(() => root.render(<>
      {showWriter && <Composer key="writer" index={0} />}
      <Composer key="retained" index={1} />
    </>));
    render(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    composers[0].text = 'A';
    composers[0].result!.syncText('A');
    render(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(writes).toEqual([{ text: 'A', baseRevision: 1 }]);

    composers[1].text = 'B';
    composers[1].result!.syncText('B');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(writes).toHaveLength(1);

    await act(async () => { resolveHandoff({ applied: true, revision: 2, draft: draft('A', 2) }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(writes.map(write => write.text)).toEqual(['A', 'B']);
    expect(hostDraft.text).toBe('B');
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'B' });
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
  });

  it.each(['receipt first', 'peer first'])('accepts a peer draft across an empty no-op without a matching push (%s)', async (order) => {
    const deviceId = 'mac-mini';
    const sessionKey = 'uncommitted-handoff';
    const draft = (text: string, revision: number) => ({ sessionKey, text, revision, updatedAt: revision * 1000, attachments: [] });
    let hostDraft = draft('initial', 1);
    const writes: Array<{ text: string; baseRevision?: number }> = [];
    const composers = Array.from({ length: 2 }, () => ({ text: '', result: undefined as UseSyncedComposerDraftResult | undefined }));
    function Composer({ index }: { index: number }) {
      const state = composers[index];
      const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, revision: hostDraft.revision, draft: hostDraft };
        const { text, baseRevision } = args[0] as { text: string; baseRevision?: number };
        writes.push({ text, baseRevision });
        hostDraft = draft(text, 2);
        return { applied: true, revision: 2, draft: hostDraft };
      };
      state.result = useSyncedComposerDraft({
        deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
        getCurrentText: () => state.text, getCurrentAttachments: () => [],
        onApplyRemoteText: text => { state.text = text; },
        onApplyRemoteAttachments: () => {}, onRemoteCleared: () => { state.text = ''; },
      });
      return null;
    }
    const render = (showWriter: boolean) => act(() => root.render(<>
      {showWriter && <Composer key="writer" index={0} />}
      <Composer key="retained" index={1} />
    </>));
    render(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    composers[0].text = 'A';
    composers[0].result!.syncText('A');
    render(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(writes).toEqual([{ text: 'A', baseRevision: 1 }]);
    expect.soft(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();

    const peer = draft('B', 3);
    hostDraft = peer;
    act(() => emitPush(deviceId, { sessionKey, op: 'setText', draft: peer, revision: 3, updatedAt: 3000 }));
    expect(composers[1].text).toBe('B');
    expect(writes).toHaveLength(1);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'B', revision: 3 });
  });

  it.each(['receipt first', 'peer first'])('accepts a peer draft across an empty no-op without a matching push (%s)', async (order) => {
    const deviceId = 'mac-mini';
    const sessionKey = 'empty-no-op';
    const peerDraft = { sessionKey, text: 'newer peer draft', revision: 2, updatedAt: 2000, attachments: [] };
    let hostDraft: typeof peerDraft | null = null;
    let text = '';
    let confirmEmpty!: () => void;
    const onRemoteCleared = vi.fn();
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { draft: hostDraft, revision: hostDraft?.revision ?? 1 };
      return new Promise((resolve) => {
        confirmEmpty = () => resolve({ applied: false, draft: null, revision: 1 });
      });
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
      getCurrentText: () => text,
      getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => { text = next; },
      onApplyRemoteAttachments: () => {},
      onRemoteCleared,
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    hook.current.syncText('typed');
    hook.current.syncText('');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    if (order === 'receipt first') await act(async () => { confirmEmpty(); });

    hostDraft = peerDraft;
    act(() => emitPush(deviceId, {
      sessionKey, op: 'setText', draft: peerDraft, revision: 2, updatedAt: 2000,
    }));
    if (order === 'peer first') await act(async () => { confirmEmpty(); });
    expect.soft(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
    expect(onRemoteCleared).not.toHaveBeenCalled();
    expect.soft(text).toBe(peerDraft.text);
    hook.rerender({ connected: false });
    hook.rerender({ connected: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: peerDraft.text, revision: 2 });
    expect(invoke.mock.calls.filter(([, channel]) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toHaveLength(1);
  });

  it.each(['active draft', 'offline clear then image', 'offline clear then large file'] as const)('restores completed uploads across conversation switches (%s)', async scenario => {
    const pendingClear = scenario !== 'active draft';
    const largeFileOnly = scenario === 'offline clear then large file';
    const sessionKey = 'attachment-draft';
    const deviceId = 'mac-mini';
    let visible: RemoteSerializedAttachment[] = [];
    let hostAttachments: ComposerDraftAttachment[] = [];
    let revision = 1;
    let clearedAt: number | undefined;
    const makeUpload = (id: string, category: 'image' | 'file', size: number): RemoteSerializedAttachment => {
      const ext = category === 'image' ? '.png' : '.bin';
      const name = `${id}${ext}`;
      const mimeType = category === 'image' ? 'image/png' : 'application/octet-stream';
      const path = buildAttachmentOssRef({ ossKey: `uploads/${name}`, mimeType, originalName: name, size, sha256: 'f'.repeat(64) });
      return { id, name, category, size, ext, mimeType, path, url: path };
    };
    const photo = makeUpload('photo', 'image', 2048);
    const largeFile = makeUpload('large', 'file', 80 * 1024 * 1024);
    const existing: ComposerDraftAttachment = {
      ...makeUpload('existing', 'image', 2048), category: 'image',
      mediaUrl: `cindy-media://blobs/${'a'.repeat(64)}.png`, addedAt: 1,
    };
    hostAttachments = [existing];
    const hostDraft = () => hostAttachments.length
      ? { sessionKey, text: '', attachments: hostAttachments, revision, updatedAt: revision }
      : null;
    const mutations: string[] = [];
    const invoke = async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey: args[0], draft: args[0] === sessionKey ? hostDraft() : null, revision, clearedAt };
      }
      const mutation = args[0] as { op: string; attachment?: ComposerDraftAttachment };
      mutations.push(mutation.op);
      revision += 1;
      if (mutation.op === 'clear') {
        hostAttachments = [];
        clearedAt = Date.now();
      }
      if (mutation.attachment) {
        hostAttachments = [...hostAttachments, {
          ...mutation.attachment, mediaUrl: `cindy-media://blobs/${'e'.repeat(64)}.png`, addedAt: revision,
        }];
        clearedAt = undefined;
      }
      return { applied: true, revision, draft: hostDraft(), clearedAt };
    };
    const hook = mountHook({
      deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
      getCurrentText: () => '', getCurrentAttachments: () => visible,
      onApplyRemoteText: () => {}, onApplyRemoteAttachments: next => { visible = next; },
      onRemoteCleared: () => { visible = []; },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(visible.map(attachment => attachment.id)).toEqual([existing.id]);
    if (pendingClear) {
      hook.rerender({ connected: false });
      act(() => { hook.current.clearSyncedDraft(); });
      visible = [];
    }
    const uploads = largeFileOnly ? [largeFile] : pendingClear ? [photo] : [largeFile, photo];
    visible = [...visible, ...uploads];
    const expectedIds = visible.map(attachment => attachment.id).sort();
    await act(async () => {
      for (const attachment of uploads) hook.current.syncUploadedAttachment(attachment);
    });

    const reopenDraft = async (ids = expectedIds) => {
      visible = [];
      hook.rerender({ sessionKey: 'another-task' });
      await act(async () => {});
      expect(visible).toEqual([]);
      hook.rerender({ sessionKey });
      await act(async () => {});
      expect(visible.map(attachment => attachment.id).sort()).toEqual(ids);
    };
    await reopenDraft();
    if (pendingClear) {
      expect(mutations).toEqual([]);
      hook.rerender({ connected: true });
      await act(async () => {});
    }
    await reopenDraft();
    const expectedHostIds = largeFileOnly ? [] : pendingClear ? [photo.id] : [existing.id, photo.id];
    const expectedMutations = largeFileOnly ? ['clear'] : pendingClear ? ['clear', 'addAttachment'] : ['addAttachment'];
    expect(hostAttachments.map(attachment => attachment.id)).toEqual(expectedHostIds);
    expect(mutations).toEqual(expectedMutations);
    if (largeFileOnly) {
      revision += 1;
      await reopenDraft();
      revision += 1;
      clearedAt = (clearedAt ?? 0) + 1;
      await reopenDraft([]);
    }
  });

  it.each([
    'already observed', 'while away', 'while away with failed GET',
  ] as const)('distinguishes a host clear %s around an empty draft', async kind => {
    const deviceId = 'mac-mini';
    const sessionKey = 'empty-draft';
    const photo = {
      id: 'photo', name: 'photo.png', ext: '.png', mimeType: 'image/png', category: 'image', size: 2048,
      path: buildAttachmentOssRef({
        ossKey: 'uploads/photo.png', mimeType: 'image/png', originalName: 'photo.png', size: 2048, sha256: 'f'.repeat(64),
      }),
    } satisfies RemoteSerializedAttachment;
    let revision = kind === 'already observed' ? 1 : 0;
    let clearedAt = kind === 'already observed' ? 1000 : undefined;
    let failGet = false;
    let visible: RemoteSerializedAttachment[] = [];
    const add = Promise.withResolvers<{ applied: boolean; revision: number; draft: null }>();
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        if (failGet && args[0] === sessionKey) throw new Error('temporary draft read failure');
        return { sessionKey: args[0], revision, draft: null, ...(args[0] === sessionKey ? { clearedAt } : {}) };
      }
      return add.promise;
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
      getCurrentText: () => '', getCurrentAttachments: () => visible,
      onApplyRemoteText: () => {}, onApplyRemoteAttachments: next => { visible = next; },
      onRemoteCleared: () => { visible = []; },
    });
    await act(async () => {});
    visible = [photo];
    await act(async () => { hook.current.syncUploadedAttachment(photo); });
    expect(invoke.mock.calls.filter(([, channel]) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toHaveLength(1);
    visible = [];
    hook.rerender({ sessionKey: 'other-draft' });
    await act(async () => {
      add.resolve({ applied: true, revision: 1, draft: null });
      if (kind !== 'already observed') {
        revision = 2;
        clearedAt = 2000;
        failGet = kind === 'while away with failed GET';
      }
    });
    hook.rerender({ sessionKey });
    await act(async () => {});
    if (failGet) {
      expect(visible).toEqual([photo]);
      expect(invoke.mock.calls.filter(([, channel]) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toHaveLength(1);
      failGet = false;
      hook.rerender({ connected: false });
      hook.rerender({ connected: true });
      await act(async () => {});
    }
    expect(visible).toEqual(kind === 'already observed' ? [photo] : []);
    if (kind !== 'already observed') {
      expect(invoke.mock.calls.filter(([, channel]) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toHaveLength(1);
    }
  });

  it('replays offline-cached images when text is edited while reconnect GET is in flight', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'reconnect-text-edit-image';
    const photo = {
      id: 'photo-offline', name: 'photo.png', ext: '.png', mimeType: 'image/png', category: 'image', size: 2048,
      path: buildAttachmentOssRef({
        ossKey: 'uploads/photo-offline.png', mimeType: 'image/png', originalName: 'photo.png', size: 2048, sha256: 'f'.repeat(64),
      }),
    } satisfies RemoteSerializedAttachment;
    let text = '';
    let visible: RemoteSerializedAttachment[] = [];
    let hostText = '';
    let hostAttachments: ComposerDraftAttachment[] = [];
    let revision = 0;
    const reconnectGet = Promise.withResolvers<{ sessionKey: string; draft: null; revision: number }>();
    const mutations: Array<{ op: string; text?: string; attachmentId?: string }> = [];
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return reconnectGet.promise;
      }
      const mutation = args[0] as { op: string; text?: string; attachment?: ComposerDraftAttachment };
      mutations.push({ op: mutation.op, text: mutation.text, attachmentId: mutation.attachment?.id });
      revision += 1;
      if (mutation.op === 'setText') {
        hostText = mutation.text ?? '';
      }
      if (mutation.op === 'addAttachment' && mutation.attachment) {
        hostAttachments = [...hostAttachments, {
          ...mutation.attachment, mediaUrl: `cindy-media://blobs/${'d'.repeat(64)}.png`, addedAt: revision,
        }];
      }
      return {
        applied: true,
        revision,
        draft: { sessionKey, text: hostText, attachments: hostAttachments, revision, updatedAt: revision },
      };
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: false, invoke: invoke as unknown as RemoteInvoke,
      getCurrentText: () => text, getCurrentAttachments: () => visible,
      onApplyRemoteText: next => { text = next; }, onApplyRemoteAttachments: next => { visible = next; },
      onRemoteCleared: () => { text = ''; visible = []; },
    });
    await act(async () => {});
    visible = [photo];
    act(() => { hook.current.syncUploadedAttachment(photo); });
    hook.rerender({ connected: true });
    await act(async () => {});
    expect(invoke).toHaveBeenCalledWith(deviceId, COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]);

    text = 'typed during reconnect';
    act(() => { hook.current.syncText(text); });
    await act(async () => {
      reconnectGet.resolve({ sessionKey, draft: null, revision: 0 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mutations).toEqual([]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mutations).toEqual([
      { op: 'setText', text: 'typed during reconnect', attachmentId: undefined },
      { op: 'addAttachment', text: undefined, attachmentId: photo.id },
    ]);
    expect(hostText).toBe('typed during reconnect');
    expect(hostAttachments.map(attachment => attachment.id)).toEqual([photo.id]);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.localAttachments).toEqual([]);
  });

  it('replays offline-cached images when reconnect clear is rejected by a newer host draft', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'rejected-clear-newer-draft';
    const photo = {
      id: 'photo-after-clear', name: 'after.png', ext: '.png', mimeType: 'image/png', category: 'image', size: 2048,
      path: buildAttachmentOssRef({
        ossKey: 'uploads/after.png', mimeType: 'image/png', originalName: 'after.png', size: 2048, sha256: 'c'.repeat(64),
      }),
    } satisfies RemoteSerializedAttachment;
    let text = '';
    let visible: RemoteSerializedAttachment[] = [];
    let hostText = 'initial desktop draft';
    let hostAttachments: ComposerDraftAttachment[] = [];
    let revision = 1;
    const mutations: Array<{ op: string; attachmentId?: string }> = [];
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return {
          sessionKey,
          revision,
          draft: { sessionKey, text: hostText, attachments: hostAttachments, revision, updatedAt: revision },
        };
      }
      const mutation = args[0] as { op: string; attachment?: ComposerDraftAttachment };
      mutations.push({ op: mutation.op, attachmentId: mutation.attachment?.id });
      if (mutation.op === 'clear') {
        revision = 3;
        hostText = 'newer desktop draft';
        return {
          applied: false,
          revision,
          draft: { sessionKey, text: hostText, attachments: hostAttachments, revision, updatedAt: revision },
        };
      }
      if (mutation.op === 'addAttachment' && mutation.attachment) {
        revision += 1;
        hostAttachments = [...hostAttachments, {
          ...mutation.attachment, mediaUrl: `cindy-media://blobs/${'b'.repeat(64)}.png`, addedAt: revision,
        }];
        return {
          applied: true,
          revision,
          draft: { sessionKey, text: hostText, attachments: hostAttachments, revision, updatedAt: revision },
        };
      }
      return { applied: true, revision, draft: null };
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: true, invoke: invoke as unknown as RemoteInvoke,
      getCurrentText: () => text, getCurrentAttachments: () => visible,
      onApplyRemoteText: next => { text = next; }, onApplyRemoteAttachments: next => { visible = next; },
      onRemoteCleared: () => { text = ''; visible = []; },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(text).toBe('initial desktop draft');

    hook.rerender({ connected: false });
    act(() => { hook.current.clearSyncedDraft(); });
    text = '';
    visible = [photo];
    act(() => { hook.current.syncUploadedAttachment(photo); });

    hook.rerender({ connected: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mutations).toEqual([
      { op: 'clear', attachmentId: undefined },
      { op: 'addAttachment', attachmentId: photo.id },
    ]);
    expect(text).toBe('newer desktop draft');
    expect(hostAttachments.map(attachment => attachment.id)).toEqual([photo.id]);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.localAttachments).toEqual([]);
  });

  it('replays offline-cached images when a matching live push settles pending text during debounce', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'live-push-settles-text-replay';
    const photo = {
      id: 'photo-debounce', name: 'debounce.png', ext: '.png', mimeType: 'image/png', category: 'image', size: 2048,
      path: buildAttachmentOssRef({
        ossKey: 'uploads/debounce.png', mimeType: 'image/png', originalName: 'debounce.png', size: 2048, sha256: 'e'.repeat(64),
      }),
    } satisfies RemoteSerializedAttachment;
    let text = '';
    let visible: RemoteSerializedAttachment[] = [];
    const reconnectGet = Promise.withResolvers<{ sessionKey: string; draft: null; revision: number }>();
    const mutations: Array<{ op: string; attachmentId?: string }> = [];
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return reconnectGet.promise;
      }
      const mutation = args[0] as { op: string; attachment?: ComposerDraftAttachment };
      mutations.push({ op: mutation.op, attachmentId: mutation.attachment?.id });
      return {
        applied: true,
        revision: 3,
        draft: {
          sessionKey,
          text: 'matched text',
          attachments: mutation.attachment ? [{
            ...mutation.attachment, mediaUrl: `cindy-media://blobs/${'a'.repeat(64)}.png`, addedAt: 3,
          }] : [],
          revision: 3,
          updatedAt: 3,
        },
      };
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: false, invoke: invoke as unknown as RemoteInvoke,
      getCurrentText: () => text, getCurrentAttachments: () => visible,
      onApplyRemoteText: next => { text = next; }, onApplyRemoteAttachments: next => { visible = next; },
      onRemoteCleared: () => { text = ''; visible = []; },
    });
    await act(async () => {});
    visible = [photo];
    act(() => { hook.current.syncUploadedAttachment(photo); });
    hook.rerender({ connected: true });
    await act(async () => {});

    text = 'matched text';
    act(() => { hook.current.syncText(text); });
    await act(async () => {
      reconnectGet.resolve({ sessionKey, draft: null, revision: 0 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mutations).toEqual([]);

    await act(async () => {
      emitPush(deviceId, {
        sessionKey,
        op: 'setText',
        revision: 2,
        updatedAt: 2,
        draft: { sessionKey, text: 'matched text', attachments: [], revision: 2, updatedAt: 2 },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mutations).toEqual([{ op: 'addAttachment', attachmentId: photo.id }]);
  });

  it('persists empty host state from non-clear removeAttachment pushes across pause and resume', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'non-clear-push-large-file';
    const largeFile: RemoteSerializedAttachment = {
      id: 'large-only', name: 'archive.bin', ext: '.bin', mimeType: 'application/octet-stream', category: 'file',
      size: 80 * 1024 * 1024,
      path: buildAttachmentOssRef({
        ossKey: 'uploads/archive.bin', mimeType: 'application/octet-stream', originalName: 'archive.bin',
        size: 80 * 1024 * 1024, sha256: 'a'.repeat(64),
      }),
    };
    const syncedImage: ComposerDraftAttachment = {
      id: 'synced-img', name: 'img.png', ext: '.png', mimeType: 'image/png', category: 'image', size: 1024,
      mediaUrl: `cindy-media://blobs/${'b'.repeat(64)}.png`, addedAt: 1,
    };
    let revision = 1;
    let clearedAt: number | undefined;
    let hostAttachments: ComposerDraftAttachment[] = [syncedImage];
    let visible: RemoteSerializedAttachment[] = [];
    const releaseLarge = vi.fn();
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return {
          sessionKey,
          revision,
          clearedAt,
          draft: hostAttachments.length
            ? { sessionKey, text: '', attachments: hostAttachments, revision, updatedAt: revision }
            : null,
        };
      }
      return { applied: true, revision, draft: null };
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: true, invoke: invoke as unknown as RemoteInvoke,
      getCurrentText: () => '', getCurrentAttachments: () => visible,
      onApplyRemoteText: () => {}, onApplyRemoteAttachments: next => { visible = next; },
      onRemoteCleared: () => { visible = []; },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(visible.map(attachment => attachment.id)).toEqual([syncedImage.id]);

    visible = [...visible, largeFile];
    act(() => {
      hook.current.syncUploadedAttachment(largeFile, () => ({
        candidate: { kind: 'file', uri: 'file:///stage/archive.bin', name: 'archive.bin', size: largeFile.size, mimeType: largeFile.mimeType },
        retain: () => releaseLarge,
        release: releaseLarge,
      }));
    });

    revision = 2;
    clearedAt = 2000;
    hostAttachments = [];
    act(() => {
      emitPush(deviceId, {
        sessionKey, op: 'removeAttachment', draft: null, revision, updatedAt: 2000, clearedAt,
      });
    });
    expect(visible.map(attachment => attachment.id)).toEqual([largeFile.id]);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.localAttachmentHostState).toEqual({
      revision: 2, clearedAt: 2000,
    });

    hook.rerender({ paused: true });
    await act(async () => {});
    hook.rerender({ paused: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(visible.map(attachment => attachment.id)).toEqual([largeFile.id]);
    expect(releaseLarge).not.toHaveBeenCalled();

    revision = 3;
    clearedAt = 3000;
    hook.rerender({ paused: true });
    await act(async () => {});
    hook.rerender({ paused: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(visible).toEqual([]);
    expect(releaseLarge).toHaveBeenCalledOnce();
  });

  it('persists empty host state when clearing text next to a phone-only large file', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'empty-set-text-large-file';
    const largeFile: RemoteSerializedAttachment = {
      id: 'large-with-text', name: 'video.bin', ext: '.bin', mimeType: 'application/octet-stream', category: 'file',
      size: 80 * 1024 * 1024,
      path: buildAttachmentOssRef({
        ossKey: 'uploads/video.bin', mimeType: 'application/octet-stream', originalName: 'video.bin',
        size: 80 * 1024 * 1024, sha256: 'e'.repeat(64),
      }),
    };
    let text = '';
    let hostText = 'initial text';
    let revision = 1;
    let clearedAt: number | undefined;
    let visible: RemoteSerializedAttachment[] = [];
    const releaseLarge = vi.fn();
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return {
          sessionKey,
          revision,
          clearedAt,
          draft: hostText
            ? { sessionKey, text: hostText, attachments: [], revision, updatedAt: revision }
            : null,
        };
      }
      const mutation = args[0] as { op: string; text?: string };
      if (mutation.op === 'setText' && !(mutation.text ?? '').trim()) {
        hostText = '';
        revision = 2;
        clearedAt = 2500;
        return { applied: true, revision, draft: null, clearedAt };
      }
      return { applied: true, revision, draft: null };
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: true, invoke: invoke as unknown as RemoteInvoke,
      getCurrentText: () => text, getCurrentAttachments: () => visible,
      onApplyRemoteText: next => { text = next; }, onApplyRemoteAttachments: next => { visible = next; },
      onRemoteCleared: () => { text = ''; visible = []; },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(text).toBe('initial text');

    visible = [largeFile];
    act(() => {
      hook.current.syncUploadedAttachment(largeFile, () => ({
        candidate: { kind: 'file', uri: 'file:///stage/video.bin', name: 'video.bin', size: largeFile.size, mimeType: largeFile.mimeType },
        retain: () => releaseLarge,
        release: releaseLarge,
      }));
    });

    text = '';
    act(() => { hook.current.syncText(''); });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.localAttachmentHostState).toEqual({
      revision: 2, clearedAt: 2500,
    });

    hook.rerender({ paused: true });
    await act(async () => {});
    hook.rerender({ paused: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(visible.map(attachment => attachment.id)).toEqual([largeFile.id]);
    expect(releaseLarge).not.toHaveBeenCalled();
  });

  it('preserves unsent local attachment sources when clearSyncedDraft sent clears an earlier snapshot', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'sent-clear-unsent-share';
    const makeImage = (id: string): RemoteSerializedAttachment => {
      const name = `${id}.png`;
      const path = buildAttachmentOssRef({
        ossKey: `uploads/${name}`, mimeType: 'image/png', originalName: name, size: 1024, sha256: 'c'.repeat(64),
      });
      return { id, name, ext: '.png', mimeType: 'image/png', category: 'image', size: 1024, path, url: path };
    };
    const sentPhoto = makeImage('sent-photo');
    const latePhoto = makeImage('late-photo');
    const releaseSent = vi.fn();
    const releaseLate = vi.fn();
    let visible: RemoteSerializedAttachment[] = [];
    const mutations: Array<{ op: string; attachmentId?: string }> = [];
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey, draft: null, revision: 1 };
      }
      const mutation = args[0] as { op: string; attachment?: ComposerDraftAttachment };
      mutations.push({ op: mutation.op, attachmentId: mutation.attachment?.id });
      if (mutation.op === 'clear') {
        return { applied: true, revision: 2, draft: null, clearedAt: 2000 };
      }
      return {
        applied: true,
        revision: 3,
        draft: {
          sessionKey,
          text: '',
          attachments: mutation.attachment ? [{
            ...mutation.attachment, mediaUrl: `cindy-media://blobs/${'d'.repeat(64)}.png`, addedAt: 3,
          }] : [],
          revision: 3,
          updatedAt: 3,
        },
      };
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: false, invoke: invoke as unknown as RemoteInvoke,
      getCurrentText: () => '', getCurrentAttachments: () => visible,
      onApplyRemoteText: () => {}, onApplyRemoteAttachments: next => { visible = next; },
      onRemoteCleared: () => { visible = []; },
    });
    await act(async () => {});

    visible = [sentPhoto];
    act(() => {
      hook.current.syncUploadedAttachment(sentPhoto, () => ({
        candidate: { kind: 'image', uri: 'file:///stage/sent.png', name: 'sent.png', size: 1024, mimeType: 'image/png' },
        retain: () => releaseSent,
        release: releaseSent,
      }));
    });
    visible = [sentPhoto, latePhoto];
    act(() => {
      hook.current.syncUploadedAttachment(latePhoto, () => ({
        candidate: { kind: 'image', uri: 'file:///stage/late.png', name: 'late.png', size: 1024, mimeType: 'image/png' },
        retain: () => releaseLate,
        release: releaseLate,
      }));
    });

    visible = [latePhoto];
    act(() => { hook.current.clearSyncedDraft('sent'); });

    expect(releaseSent).toHaveBeenCalledOnce();
    expect(releaseLate).not.toHaveBeenCalled();
    const cached = readSyncedComposerDraftSync(deviceId, sessionKey);
    expect(cached?.localAttachments?.map(item => item.attachment.id)).toEqual([latePhoto.id]);
    expect(cached?.localAttachments?.[0]?.source?.candidate.uri).toBe('file:///stage/late.png');

    hook.rerender({ connected: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mutations).toEqual([
      { op: 'clear', attachmentId: undefined },
      { op: 'addAttachment', attachmentId: latePhoto.id },
    ]);
  });

  it('rekeys staged local attachment sources when an open task deviceId is rebound to its canonical ID', async () => {
    const aliasDeviceId = 'mac-alias';
    const canonicalDeviceId = 'mac-canonical';
    const sessionKey = 'rebound-large-file';
    const largeFile: RemoteSerializedAttachment = {
      id: 'large-rebind', name: 'bundle.bin', ext: '.bin', mimeType: 'application/octet-stream', category: 'file',
      size: 80 * 1024 * 1024,
      path: buildAttachmentOssRef({
        ossKey: 'uploads/bundle.bin', mimeType: 'application/octet-stream', originalName: 'bundle.bin',
        size: 80 * 1024 * 1024, sha256: 'b'.repeat(64),
      }),
    };
    const releaseLarge = vi.fn();
    let visible: RemoteSerializedAttachment[] = [];
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey, draft: null, revision: 0 };
      }
      return { applied: true, revision: 1, draft: null };
    });
    const hook = mountHook({
      deviceId: aliasDeviceId, sessionKey, connected: true, invoke: invoke as unknown as RemoteInvoke,
      getCurrentText: () => '', getCurrentAttachments: () => visible,
      onApplyRemoteText: () => {}, onApplyRemoteAttachments: next => { visible = next; },
      onRemoteCleared: () => { visible = []; },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    visible = [largeFile];
    act(() => {
      hook.current.syncUploadedAttachment(largeFile, () => ({
        candidate: { kind: 'file', uri: 'file:///stage/bundle.bin', name: 'bundle.bin', size: largeFile.size, mimeType: largeFile.mimeType },
        retain: () => releaseLarge,
        release: releaseLarge,
      }));
    });
    expect(readSyncedComposerDraftSync(aliasDeviceId, sessionKey)?.localAttachments?.[0]?.source?.candidate.uri).toBe('file:///stage/bundle.bin');

    hook.rerender({ deviceId: canonicalDeviceId, preserveLocalDraftOnRebind: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(releaseLarge).not.toHaveBeenCalled();
    expect(readSyncedComposerDraftSync(aliasDeviceId, sessionKey)?.localAttachments).toBeUndefined();
    expect(readSyncedComposerDraftSync(canonicalDeviceId, sessionKey)?.localAttachments?.[0]?.source?.candidate.uri).toBe('file:///stage/bundle.bin');
  });

  it('replays cached image-only offline draft attachments after draft-preserving device rebind and reconnect', async () => {
    const aliasDeviceId = 'dev-rebind-replay-alias';
    const canonicalDeviceId = 'dev-rebind-replay-canon';
    const sessionKey = 'sess-rebind-replay';
    const photoRef = buildAttachmentOssRef({
      ossKey: 'uploads/rebind.png',
      mimeType: 'image/png',
      originalName: 'rebind.png',
      size: 2048,
      sha256: 'c'.repeat(64),
    });
    const photo: RemoteSerializedAttachment = {
      id: 'att-rebind-photo',
      name: 'rebind.png',
      mimeType: 'image/png',
      ext: '.png',
      category: 'image',
      size: 2048,
      path: photoRef,
      url: photoRef,
    };
    const photo2Ref = buildAttachmentOssRef({
      ossKey: 'uploads/rebind-2.png',
      mimeType: 'image/png',
      originalName: 'rebind-2.png',
      size: 1024,
      sha256: 'd'.repeat(64),
    });
    const photo2: RemoteSerializedAttachment = {
      id: 'att-rebind-photo-2',
      name: 'rebind-2.png',
      mimeType: 'image/png',
      ext: '.png',
      category: 'image',
      size: 1024,
      path: photo2Ref,
      url: photo2Ref,
    };
    const releasePhoto = vi.fn();
    const releasePhoto2 = vi.fn();
    let visible: RemoteSerializedAttachment[] = [];
    let hostAttachments: ComposerDraftAttachment[] = [];
    let hostRevision = 1;
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return {
          sessionKey,
          draft: hostAttachments.length
            ? { sessionKey, text: '', attachments: hostAttachments, revision: hostRevision, updatedAt: 200 }
            : null,
          revision: hostRevision,
          clearedAt: 100,
        };
      }
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; attachment?: { id: string; name: string; mimeType: string; size: number; remoteRef: string } };
        if (mut.op === 'addAttachment' && mut.attachment) {
          hostRevision += 1;
          const materialized: ComposerDraftAttachment = {
            id: mut.attachment.id,
            name: mut.attachment.name,
            mimeType: mut.attachment.mimeType,
            size: mut.attachment.size,
            ext: '.png',
            category: 'image',
            mediaUrl: `cindy-media://blobs/${'c'.repeat(64)}.png`,
            addedAt: 200,
          };
          hostAttachments = [...hostAttachments, materialized];
          return {
            applied: true,
            revision: hostRevision,
            attachment: materialized,
            draft: {
              sessionKey,
              text: '',
              attachments: hostAttachments,
              revision: hostRevision,
              updatedAt: 200,
            },
          };
        }
      }
      return { applied: true, revision: hostRevision, draft: null };
    });

    const hook = mountHook({
      deviceId: aliasDeviceId, sessionKey, connected: false, invoke: invoke as unknown as RemoteInvoke,
      getCurrentText: () => '', getCurrentAttachments: () => visible,
      onApplyRemoteText: () => {}, onApplyRemoteAttachments: next => { visible = next; },
      onRemoteCleared: () => { visible = []; },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    visible = [photo];
    act(() => {
      hook.current.syncUploadedAttachment(photo, () => ({
        candidate: { kind: 'image', uri: 'file:///stage/rebind.png', name: 'rebind.png', size: photo.size, mimeType: photo.mimeType },
        retain: () => releasePhoto,
        release: releasePhoto,
      }));
    });

    hook.rerender({ deviceId: canonicalDeviceId, connected: true, preserveLocalDraftOnRebind: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(invoke).toHaveBeenCalledWith(canonicalDeviceId, COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]);
    expect(invoke).toHaveBeenCalledWith(
      canonicalDeviceId,
      COMPOSER_DRAFT_MUTATE_CHANNEL,
      [expect.objectContaining({ op: 'addAttachment', sessionKey, attachment: expect.objectContaining({ id: photo.id, remoteRef: photoRef }) })],
    );
    expect(releasePhoto).toHaveBeenCalledOnce();
    expect(readSyncedComposerDraftSync(canonicalDeviceId, sessionKey)?.localAttachments ?? []).toEqual([]);

    hook.rerender({ deviceId: canonicalDeviceId, connected: false, preserveLocalDraftOnRebind: true });
    visible = [...visible, photo2];
    act(() => {
      hook.current.syncUploadedAttachment(photo2, () => ({
        candidate: { kind: 'image', uri: 'file:///stage/rebind-2.png', name: 'rebind-2.png', size: photo2.size, mimeType: photo2.mimeType },
        retain: () => releasePhoto2,
        release: releasePhoto2,
      }));
    });
    hook.rerender({ deviceId: canonicalDeviceId, connected: true, preserveLocalDraftOnRebind: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(invoke).toHaveBeenCalledWith(
      canonicalDeviceId,
      COMPOSER_DRAFT_MUTATE_CHANNEL,
      [expect.objectContaining({ op: 'addAttachment', sessionKey, attachment: expect.objectContaining({ id: photo2.id, remoteRef: photo2Ref }) })],
    );
    expect(releasePhoto2).toHaveBeenCalledOnce();
    expect(readSyncedComposerDraftSync(canonicalDeviceId, sessionKey)?.localAttachments ?? []).toEqual([]);
  });

  it('materializes host-confirmed attachments on draft-preserving rebind GET before releasing cached sources', async () => {
    const aliasDeviceId = 'dev-rebind-mat-alias';
    const canonicalDeviceId = 'dev-rebind-mat-canon';
    const sessionKey = 'sess-rebind-mat';
    const photoRef = buildAttachmentOssRef({
      ossKey: 'uploads/rebind-mat.png',
      mimeType: 'image/png',
      originalName: 'rebind-mat.png',
      size: 2048,
      sha256: 'e'.repeat(64),
    });
    const materializedUrl = `cindy-media://blobs/${'e'.repeat(64)}.png`;
    const photo: RemoteSerializedAttachment = {
      id: 'att-rebind-mat',
      name: 'rebind-mat.png',
      mimeType: 'image/png',
      ext: '.png',
      category: 'image',
      size: 2048,
      path: photoRef,
      url: photoRef,
    };
    const callOrder: string[] = [];
    const releasePhoto = vi.fn(() => { callOrder.push('release'); });
    let text = 'unsent phone text';
    let visible: RemoteSerializedAttachment[] = [];
    const onAttachmentMaterialized = vi.fn((attachmentId: string, materialized: RemoteSerializedAttachment) => {
      callOrder.push('materialize');
      visible = visible.map((item) =>
        item.id === attachmentId
          ? { ...item, path: materialized.path, ...(materialized.url ? { url: materialized.url } : {}) }
          : item,
      );
    });
    let resolveOldAdd!: (value: unknown) => void;
    const invoke = vi.fn(async (targetDeviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        if (targetDeviceId === aliasDeviceId) {
          return { sessionKey, draft: null, revision: 0 };
        }
        return {
          sessionKey,
          revision: 2,
          draft: {
            sessionKey,
            text: 'older desktop text',
            revision: 2,
            updatedAt: 200,
            attachments: [{
              id: photo.id,
              name: photo.name,
              mimeType: photo.mimeType,
              size: photo.size,
              ext: '.png',
              category: 'image',
              mediaUrl: materializedUrl,
              addedAt: 200,
            }],
          },
        };
      }
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL && targetDeviceId === aliasDeviceId) {
        const mut = args[0] as { op: string };
        if (mut.op === 'addAttachment') {
          return new Promise((resolve) => { resolveOldAdd = resolve; });
        }
      }
      return { applied: true, revision: 2, draft: null };
    });

    const hook = mountHook({
      deviceId: aliasDeviceId, sessionKey, connected: true, invoke: invoke as unknown as RemoteInvoke,
      getCurrentText: () => text, getCurrentAttachments: () => visible,
      onApplyRemoteText: next => { text = next; },
      onApplyRemoteAttachments: next => { visible = next; },
      onRemoteCleared: () => { visible = []; },
      onAttachmentMaterialized,
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    visible = [photo];
    act(() => {
      hook.current.syncUploadedAttachment(photo, () => ({
        candidate: { kind: 'image', uri: 'file:///stage/rebind-mat.png', name: 'rebind-mat.png', size: photo.size, mimeType: photo.mimeType },
        retain: () => releasePhoto,
        release: releasePhoto,
      }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    hook.rerender({ deviceId: canonicalDeviceId, connected: true, preserveLocalDraftOnRebind: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    resolveOldAdd?.({ applied: true, revision: 2, draft: null });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(text).toBe('unsent phone text');
    expect(onAttachmentMaterialized).toHaveBeenCalledWith(
      photo.id,
      expect.objectContaining({ id: photo.id, path: materializedUrl, url: materializedUrl }),
    );
    expect(visible[0]?.path).toBe(materializedUrl);
    expect(visible[0]?.url).toBe(materializedUrl);
    expect(releasePhoto).toHaveBeenCalledOnce();
    expect(callOrder).toEqual(['materialize', 'release']);
    expect(readSyncedComposerDraftSync(canonicalDeviceId, sessionKey)?.localAttachments ?? []).toEqual([]);
  });

  it('pre-uploads small attachments via addAttachment and skips non-image files over 20 MiB', async () => {
    const text = 'check attachments';
    const attachments: RemoteSerializedAttachment[] = [];
    const onMaterialized = vi.fn();
    const targetUrl = `cindy-media://blobs/${'e'.repeat(64)}.png`;
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { draft: null, revision: 0 };
      }
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; attachment?: { id: string; name: string } };
        if (mut.op === 'addAttachment') {
          return {
            applied: true,
            revision: 1,
            attachment: {
              id: mut.attachment!.id,
              name: mut.attachment!.name,
              mimeType: 'image/png',
              size: 2048,
              ext: '.png',
              category: 'image',
              mediaUrl: targetUrl,
              addedAt: 1000,
            },
            draft: {
              sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
              text,
              attachments: [
                {
                  id: mut.attachment!.id,
                  name: mut.attachment!.name,
                  mimeType: 'image/png',
                  size: 2048,
                  ext: '.png',
                  category: 'image',
                  mediaUrl: targetUrl,
                  addedAt: 1000,
                },
              ],
              revision: 1,
              updatedAt: 1000,
            },
          };
        }
      }
      return { applied: true, draft: null, revision: 1 };
    });

    const hook = mountHook({
      deviceId: 'mac-mini',
      sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => text,
      getCurrentAttachments: () => attachments,
      onApplyRemoteText: () => undefined,
      onApplyRemoteAttachments: () => undefined,
      onRemoteCleared: () => undefined,
      onAttachmentMaterialized: onMaterialized,
    });

    await act(async () => {
      await Promise.resolve();
    });

    const ossImageRef = buildAttachmentOssRef({
      ossKey: 'uploads/img-1.png',
      mimeType: 'image/png',
      originalName: 'photo.png',
      size: 2048,
      sha256: 'f'.repeat(64),
    });
    const ossBigPdfRef = buildAttachmentOssRef({
      ossKey: 'uploads/huge.pdf',
      mimeType: 'application/pdf',
      originalName: 'huge.pdf',
      size: 25 * 1024 * 1024,
      sha256: '1'.repeat(64),
    });

    hook.current.syncUploadedAttachment({
      id: 'att-img',
      name: 'photo.png',
      path: ossImageRef,
      url: ossImageRef,
      ext: '.png',
      size: 2048,
      category: 'image',
      mimeType: 'image/png',
    });
    hook.current.syncUploadedAttachment({
      id: 'att-big',
      name: 'huge.pdf',
      path: ossBigPdfRef,
      url: ossBigPdfRef,
      ext: '.pdf',
      size: 25 * 1024 * 1024,
      category: 'pdf',
      mimeType: 'application/pdf',
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const mutateCalls = invoke.mock.calls.filter(([, ch]) => ch === COMPOSER_DRAFT_MUTATE_CHANNEL);
    expect(mutateCalls).toHaveLength(1);
    expect(onMaterialized).toHaveBeenCalledWith(
      'att-img',
      expect.objectContaining({ id: 'att-img', url: targetUrl, path: targetUrl }),
    );
    expect(readSyncedComposerDraftSync('mac-mini', COMPOSER_DRAFT_NEW_SESSION_KEY)?.localAttachments).toBeUndefined();
  });

  it('records pendingClear when sending offline and flushes it before pulling on reconnect', async () => {
    let text = 'pre-offline text';
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string };
        if (mut.op === 'clear') {
          return { applied: true, draft: null, revision: 5, clearedAt: 3000 };
        }
      }
      return { draft: null, revision: 5, clearedAt: 3000 };
    });

    const hook = mountHook({
      deviceId: 'mac-mini',
      sessionKey: 'sess-offline',
      invoke: invoke as unknown as RemoteInvoke,
      connected: false,
      getCurrentText: () => text,
      getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => {
        text = next;
      },
      onApplyRemoteAttachments: () => undefined,
      onRemoteCleared: () => {
        text = '';
      },
    });

    hook.current.clearSyncedDraft('sent');
    expect(invoke).not.toHaveBeenCalled();

    hook.rerender({ connected: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(invoke.mock.calls[0]?.[1]).toBe(COMPOSER_DRAFT_MUTATE_CHANNEL);
    expect(invoke.mock.calls[0]?.[2]?.[0]).toMatchObject({
      op: 'clear',
      sessionKey: 'sess-offline',
      reason: 'sent',
    });
  });

  it('degrades gracefully when host returns CHANNEL_NOT_ALLOWED', async () => {
    const invoke = vi.fn(async () => {
      throw new Error('[CHANNEL_NOT_ALLOWED] old host');
    });

    const hook = mountHook({
      deviceId: 'legacy-mac',
      sessionKey: 'sess-legacy',
      invoke,
      connected: true,
      getCurrentText: () => 'hello',
      getCurrentAttachments: () => [],
      onApplyRemoteText: () => undefined,
      onApplyRemoteAttachments: () => undefined,
      onRemoteCleared: () => undefined,
    });

    await act(async () => {
      await Promise.resolve();
    });

    hook.current.syncText('still works offline locally');
    await act(async () => {
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(hasSyncedComposerDraftSync('sess-legacy', 'legacy-mac')).toBe(true);
  });

  it('re-probes a legacy host once its unsupported verdict expires so an upgraded host resumes syncing', async () => {
    let hostUpgraded = false;
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (!hostUpgraded) throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] old host');
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const text = (args[0] as { text?: string }).text ?? '';
        return {
          applied: true,
          revision: 2,
          draft: { sessionKey: 'sess-legacy', text, attachments: [], revision: 2, updatedAt: 2000 },
        };
      }
      return { sessionKey: 'sess-legacy', revision: 1, draft: null };
    });
    const settle = async () => {
      await act(async () => {
        for (let round = 0; round < 20; round += 1) await Promise.resolve();
      });
    };

    const hook = mountHook({
      deviceId: 'legacy-mac',
      sessionKey: 'sess-legacy',
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => '',
      getCurrentAttachments: () => [],
      onApplyRemoteText: () => undefined,
      onApplyRemoteAttachments: () => undefined,
      onRemoteCleared: () => undefined,
    });
    await settle();
    hook.current.syncText('typed while the host is legacy');
    vi.advanceTimersByTime(500);
    await settle();
    expect(invoke).toHaveBeenCalledTimes(1);

    hostUpgraded = true;
    vi.advanceTimersByTime(COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS);
    hook.current.syncText('typed after the host upgraded');
    vi.advanceTimersByTime(500);
    await settle();

    expect(invoke).toHaveBeenLastCalledWith('legacy-mac', COMPOSER_DRAFT_MUTATE_CHANNEL, [
      expect.objectContaining({ op: 'setText', text: 'typed after the host upgraded' }),
    ]);
  });

  it('persists offline attachment removals, preserves dirtyText, and replays removals before get on reconnect', async () => {
    let text = 'initial text';
    let attachments: RemoteSerializedAttachment[] = [];
    const blobUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    let hostRemoved = false;
    const ops: string[] = [];

    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        ops.push('get');
        return {
          sessionKey: 'sess-rem',
          revision: hostRemoved ? 4 : 2,
          draft: {
            sessionKey: 'sess-rem',
            text: hostRemoved ? 'offline edited text' : 'initial text',
            attachments: hostRemoved
              ? []
              : [
                  {
                    id: 'att-1',
                    name: 'a.png',
                    mimeType: 'image/png',
                    size: 128,
                    ext: '.png',
                    category: 'image',
                    mediaUrl: blobUrl,
                    addedAt: 1000,
                  },
                ],
            revision: hostRemoved ? 4 : 2,
            updatedAt: 1000,
          },
        };
      }
      const mut = args[0] as { op: string; attachmentId?: string; text?: string };
      ops.push(mut.op);
      if (mut.op === 'removeAttachment' && mut.attachmentId === 'att-1') {
        hostRemoved = true;
        return {
          applied: true,
          revision: 3,
          draft: {
            sessionKey: 'sess-rem',
            text: 'initial text',
            attachments: [],
            revision: 3,
            updatedAt: 2000,
          },
        };
      }
      if (mut.op === 'setText') {
        return {
          applied: true,
          revision: 4,
          draft: {
            sessionKey: 'sess-rem',
            text: mut.text ?? '',
            attachments: [],
            revision: 4,
            updatedAt: 2100,
          },
        };
      }
      return { applied: true, draft: null, revision: 4 };
    });

    const hook = mountHook({
      deviceId: 'mac-mini',
      sessionKey: 'sess-rem',
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => text,
      getCurrentAttachments: () => attachments,
      onApplyRemoteText: (next) => {
        text = next;
      },
      onApplyRemoteAttachments: (next) => {
        attachments = next;
      },
      onRemoteCleared: () => {
        text = '';
        attachments = [];
      },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(attachments).toHaveLength(1);

    hook.rerender({ connected: false });
    text = 'offline edited text';
    hook.current.syncText(text);
    attachments = [];
    hook.current.syncRemovedAttachment('att-1');

    const persisted = await readSyncedComposerDraft('mac-mini', 'sess-rem');
    expect(persisted?.dirtyText).toBe(true);
    expect(persisted?.pendingRemovedAttachmentIds).toEqual(['att-1']);

    ops.length = 0;
    hook.rerender({ connected: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(ops.indexOf('removeAttachment')).toBeGreaterThanOrEqual(0);
    expect(ops.indexOf('removeAttachment')).toBeLessThan(ops.indexOf('get'));
    expect(ops.indexOf('setText')).toBeGreaterThanOrEqual(0);
    expect(ops.indexOf('setText')).toBeLessThan(ops.indexOf('get'));
    expect(attachments).toEqual([]);
    expect(text).toBe('offline edited text');
  });

  it.each(['latest B', ''])('keeps cold-recovery text %j across unpausing with a stale pending send clear', async (draft) => {
    const deviceId = 'mac-mini';
    const sessionKey = 'sess-cold-recovery';
    const pendingClear = { baseRevision: 5, clearedAt: 1000, reason: 'sent' as const, requiresAck: true as const };
    writeSyncedComposerDraft(deviceId, sessionKey, {
      deviceId, sessionKey, text: '', attachments: [], revision: 5, updatedAt: 1000, pendingClear,
    }, { immediate: true });
    const onRemoteCleared = vi.fn();
    const onApplyRemoteText = vi.fn();
    const invoke = vi.fn<RemoteInvoke>();
    const hook = mountHook({
      deviceId, sessionKey, invoke: invoke as unknown as RemoteInvoke, connected: false, paused: true,
      getCurrentText: () => draft,
      getCurrentAttachments: () => [],
      onApplyRemoteText,
      onApplyRemoteAttachments: () => undefined,
      onRemoteCleared,
    });
    preserveRecoveredLocalDraft(deviceId, sessionKey, draft, 3000);
    hook.rerender({ paused: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(onRemoteCleared).not.toHaveBeenCalled();
    expect(onApplyRemoteText).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(await readSyncedComposerDraft(deviceId, sessionKey)).toMatchObject({
      text: draft, dirtyText: true, pendingClear, revision: 5,
    });
  });

  it.each([
    { clearedAt: 4000, text: '', dirtyText: undefined },
    { clearedAt: 1000, text: 'a newer synced draft', dirtyText: true },
  ])('keeps an existing synced draft or newer clear during recovery', ({ clearedAt, text, dirtyText }) => {
    const deviceId = 'mac-mini';
    const sessionKey = 'sess-cold-recovery';
    const cached = {
      deviceId, sessionKey, text, dirtyText, attachments: [], revision: 5, updatedAt: clearedAt,
      pendingClear: { baseRevision: 5, clearedAt, reason: 'sent' as const },
    };
    writeSyncedComposerDraft(deviceId, sessionKey, cached, { immediate: true });
    preserveRecoveredLocalDraft(deviceId, sessionKey, 'latest B', 3000);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toBe(cached);
  });

  it.each(['latest B', '', '\n'])('supersedes an older unsynced edit with a newer recovered draft %j', async (draft) => {
    const deviceId = 'mac-mini';
    const sessionKey = 'sess-cold-recovery';
    const olderClear = { baseRevision: 5, clearedAt: 1000, reason: 'sent' as const, requiresAck: true as const };
    writeSyncedComposerDraft(deviceId, sessionKey, {
      deviceId, sessionKey, text: 'older B', attachments: [], revision: 5, updatedAt: 4000, dirtyText: true, pendingClear: olderClear,
    }, { immediate: true });
    let visible = draft;
    const invoke = vi.fn<RemoteInvoke>();
    const hook = mountHook({
      deviceId, sessionKey, invoke: invoke as unknown as RemoteInvoke, connected: false, paused: true,
      getCurrentText: () => visible,
      getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => { visible = next; },
      onApplyRemoteAttachments: () => undefined,
      onRemoteCleared: () => { visible = ''; },
    });
    preserveRecoveredLocalDraft(deviceId, sessionKey, draft, 3000, 5000);
    hook.rerender({ paused: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(visible).toBe(draft);
    expect(invoke).not.toHaveBeenCalled();
    expect(await readSyncedComposerDraft(deviceId, sessionKey)).toMatchObject({
      text: draft, dirtyText: true, pendingClear: olderClear, revision: 5, updatedAt: 5000,
    });
    preserveRecoveredLocalDraft(deviceId, sessionKey, 'early draft', 3000, 4500);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.text).toBe(draft);
  });

  it('retains pendingClear when typing next draft offline and flushes clear before setText on reconnect', async () => {
    let text = 'old text';
    const ops: string[] = [];
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        ops.push(mut.op);
        if (mut.op === 'clear') {
          return { applied: true, draft: null, revision: 6, clearedAt: 2000 };
        }
        if (mut.op === 'setText') {
          return {
            applied: true,
            revision: 7,
            draft: {
              sessionKey: 'sess-next',
              text: mut.text ?? '',
              attachments: [],
              revision: 7,
              updatedAt: 2500,
            },
          };
        }
      }
      ops.push('get');
      return {
        sessionKey: 'sess-next',
        revision: 7,
        draft: {
          sessionKey: 'sess-next',
          text: 'brand new draft',
          attachments: [],
          revision: 7,
          updatedAt: 2500,
        },
      };
    });

    const hook = mountHook({
      deviceId: 'mac-mini',
      sessionKey: 'sess-next',
      invoke: invoke as unknown as RemoteInvoke,
      connected: false,
      getCurrentText: () => text,
      getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => {
        text = next;
      },
      onApplyRemoteAttachments: () => undefined,
      onRemoteCleared: () => {
        text = '';
      },
    });

    hook.current.clearSyncedDraft('sent');
    text = 'brand new draft';
    hook.current.syncText(text);

    const persisted = await readSyncedComposerDraft('mac-mini', 'sess-next');
    expect(persisted?.pendingClear?.reason).toBe('sent');
    expect(persisted?.dirtyText).toBe(true);
    expect(persisted?.text).toBe('brand new draft');

    hook.rerender({ connected: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(ops.slice(0, 3)).toEqual(['clear', 'setText', 'get']);
    expect(text).toBe('brand new draft');
  });

  it('rejects stale hydrate response older than an already applied push revision', async () => {
    let text = '';
    let resolveGet!: (value: unknown) => void;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return new Promise((resolve) => {
          resolveGet = resolve;
        });
      }
      return { applied: true, draft: null, revision: 4 };
    });

    mountHook({
      deviceId: 'mac-mini',
      sessionKey: 'sess-race',
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => text,
      getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => {
        text = next;
      },
      onApplyRemoteAttachments: () => undefined,
      onRemoteCleared: () => {
        text = '';
      },
    });

    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      emitPush('mac-mini', {
        sessionKey: 'sess-race',
        op: 'setText',
        revision: 3,
        updatedAt: 3000,
        draft: {
          sessionKey: 'sess-race',
          text: 'newer pushed text',
          attachments: [],
          revision: 3,
          updatedAt: 3000,
        },
      });
    });
    expect(text).toBe('newer pushed text');

    await act(async () => {
      resolveGet({
        sessionKey: 'sess-race',
        revision: 2,
        draft: {
          sessionKey: 'sess-race',
          text: 'older hydrate text',
          attachments: [],
          revision: 2,
          updatedAt: 2000,
        },
      });
      await Promise.resolve();
    });

    expect(text).toBe('newer pushed text');
  });

  it('does not disable text sync when addAttachment throws UNSUPPORTED_CAPABILITY', async () => {
    const ops: string[] = [];
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey: 'sess-cap', draft: null, revision: 0 };
      }
      const mut = args[0] as { op: string; text?: string };
      ops.push(mut.op);
      if (mut.op === 'addAttachment') {
        throw new Error('[UNSUPPORTED_CAPABILITY] remote attachment unavailable');
      }
      return {
        applied: true,
        revision: 1,
        draft: {
          sessionKey: 'sess-cap',
          text: mut.text ?? '',
          attachments: [],
          revision: 1,
          updatedAt: 1000,
        },
      };
    });

    const hook = mountHook({
      deviceId: 'host-no-attach',
      sessionKey: 'sess-cap',
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => 'hello text',
      getCurrentAttachments: () => [],
      onApplyRemoteText: () => undefined,
      onApplyRemoteAttachments: () => undefined,
      onRemoteCleared: () => undefined,
    });

    await act(async () => {
      await Promise.resolve();
    });

    const ossRef = buildAttachmentOssRef({
      ossKey: 'uploads/a.png',
      mimeType: 'image/png',
      originalName: 'a.png',
      size: 100,
      sha256: 'c'.repeat(64),
    });
    hook.current.syncUploadedAttachment({
      id: 'att-fail',
      name: 'a.png',
      path: ossRef,
      url: ossRef,
      ext: '.png',
      size: 100,
      category: 'image',
      mimeType: 'image/png',
    });
    await act(async () => {
      await Promise.resolve();
    });

    hook.current.syncText('hello text');
    await act(async () => {
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });

    expect(ops).toContain('addAttachment');
    expect(ops).toContain('setText');
  });

  it('compensates with removeAttachment when an attachment is removed while its addAttachment is in flight', async () => {
    let attachments: RemoteSerializedAttachment[] = [];
    let resolveAdd!: (value: unknown) => void;
    const ops: Array<{ op: string; id?: string }> = [];
    const blobUrl = `cindy-media://blobs/${'4'.repeat(64)}.png`;

    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey: 'sess-inflight', draft: null, revision: 0 };
      }
      const mut = args[0] as { op: string; attachmentId?: string; attachment?: { id: string } };
      ops.push({ op: mut.op, id: mut.attachmentId ?? mut.attachment?.id });
      if (mut.op === 'addAttachment') {
        return new Promise((resolve) => {
          resolveAdd = resolve;
        });
      }
      return { applied: true, draft: null, revision: 3 };
    });

    const hook = mountHook({
      deviceId: 'mac-mini',
      sessionKey: 'sess-inflight',
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => '',
      getCurrentAttachments: () => attachments,
      onApplyRemoteText: () => undefined,
      onApplyRemoteAttachments: (next) => {
        attachments = next;
      },
      onRemoteCleared: () => {
        attachments = [];
      },
    });

    await act(async () => {
      await Promise.resolve();
    });

    const ossRef = buildAttachmentOssRef({
      ossKey: 'uploads/inflight.png',
      mimeType: 'image/png',
      originalName: 'inflight.png',
      size: 256,
      sha256: '4'.repeat(64),
    });
    hook.current.syncUploadedAttachment({
      id: 'att-m-inflight',
      name: 'inflight.png',
      path: ossRef,
      url: ossRef,
      ext: '.png',
      size: 256,
      category: 'image',
      mimeType: 'image/png',
    });
    await act(async () => {
      await Promise.resolve();
    });

    hook.current.syncRemovedAttachment('att-m-inflight');

    await act(async () => {
      resolveAdd({
        applied: true,
        revision: 2,
        attachment: {
          id: 'att-m-inflight',
          name: 'inflight.png',
          mimeType: 'image/png',
          size: 256,
          ext: '.png',
          category: 'image',
          mediaUrl: blobUrl,
          addedAt: 2000,
        },
        draft: {
          sessionKey: 'sess-inflight',
          text: '',
          attachments: [
            {
              id: 'att-m-inflight',
              name: 'inflight.png',
              mimeType: 'image/png',
              size: 256,
              ext: '.png',
              category: 'image',
              mediaUrl: blobUrl,
              addedAt: 2000,
            },
          ],
          revision: 2,
          updatedAt: 2000,
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ops).toContainEqual({ op: 'removeAttachment', id: 'att-m-inflight' });
    expect(attachments).toEqual([]);
  });

  it('preserves edits made after a locally initiated clear across both push-first and ack-first echoes, while still honoring genuine remote clears', async () => {
    let text = 'first message';
    let clearedCount = 0;
    let resolveClear!: (value: unknown) => void;
    const sentTexts: string[] = [];

    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return {
          sessionKey: 'sess-clear-echo',
          revision: 1,
          draft: {
            sessionKey: 'sess-clear-echo',
            text: 'first message',
            attachments: [],
            revision: 1,
            updatedAt: 1000,
          },
        };
      }
      const mut = args[0] as { op: string; text?: string };
      if (mut.op === 'clear') {
        return new Promise((resolve) => {
          resolveClear = resolve;
        });
      }
      if (mut.op === 'setText') {
        sentTexts.push(mut.text ?? '');
        return {
          applied: true,
          revision: 3,
          draft: {
            sessionKey: 'sess-clear-echo',
            text: mut.text ?? '',
            attachments: [],
            revision: 3,
            updatedAt: 3000,
          },
        };
      }
      return { applied: true, draft: null, revision: 2 };
    });

    const hook = mountHook({
      deviceId: 'mac-mini',
      sessionKey: 'sess-clear-echo',
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => text,
      getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => {
        text = next;
      },
      onApplyRemoteAttachments: () => undefined,
      onRemoteCleared: () => {
        clearedCount += 1;
        text = '';
      },
    });

    await act(async () => {
      await Promise.resolve();
    });

    text = '';
    hook.current.clearSyncedDraft('sent');
    text = 'typed right after send';
    hook.current.syncText(text);

    act(() => {
      emitPush('mac-mini', {
        sessionKey: 'sess-clear-echo',
        op: 'clear',
        draft: null,
        revision: 2,
        updatedAt: 2000,
        clearedAt: 2000,
      });
    });

    expect(clearedCount).toBe(0);
    expect(text).toBe('typed right after send');

    await act(async () => {
      resolveClear({ applied: true, draft: null, revision: 2, clearedAt: 2000 });
      await Promise.resolve();
    });

    act(() => {
      emitPush('mac-mini', {
        sessionKey: 'sess-clear-echo',
        op: 'clear',
        draft: null,
        revision: 2,
        updatedAt: 2000,
        clearedAt: 2000,
      });
    });
    expect(clearedCount).toBe(0);
    expect(text).toBe('typed right after send');

    await act(async () => {
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });
    expect(sentTexts).toEqual(['typed right after send']);

    act(() => {
      emitPush('mac-mini', {
        sessionKey: 'sess-clear-echo',
        op: 'clear',
        draft: null,
        revision: 4,
        updatedAt: 4000,
        clearedAt: 4000,
      });
    });
    expect(clearedCount).toBe(1);
    expect(text).toBe('');
  });

  function mountSentDraftRace(localDeviceId = 'mobile', deferFirstText = false, initialRevision = 1) {
    const deviceId = 'mac-mini';
    const sessionKey = 'sess-clear-race';
    let text = 'already sent';
    const clears: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
    let resolveText!: (value: unknown) => void;
    let firstTextDeferred = false;
    const draft = (revision: number, value: string) => ({
      sessionKey, revision, text: value, updatedAt: revision * 1000, attachments: [],
    });
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        const scope = String(args[0]);
        return scope === sessionKey
          ? { sessionKey, revision: initialRevision, draft: initialRevision ? draft(initialRevision, 'already sent') : null }
          : { sessionKey: scope, revision: 1, draft: { ...draft(1, 'other task draft'), sessionKey: scope } };
      }
      const mutation = args[0] as { op: string; sessionKey: string; text?: string; baseRevision?: number };
      if (mutation.op === 'clear') {
        return new Promise((resolve, reject) => {
          clears.push({ resolve, reject });
        });
      }
      if (mutation.op === 'setText' && deferFirstText && !firstTextDeferred) {
        firstTextDeferred = true;
        return new Promise((resolve) => {
          resolveText = resolve;
        });
      }
      const revision = Math.max(4, (mutation.baseRevision ?? 0) + 1);
      return { applied: true, revision, draft: { ...draft(revision, mutation.text ?? ''), sessionKey: mutation.sessionKey } };
    });
    const hook = mountHook({
      deviceId, sessionKey, invoke: invoke as unknown as RemoteInvoke, connected: true,
      ...(localDeviceId ? { localDeviceId } : {}),
      getCurrentText: () => text, getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => { text = next; },
      onApplyRemoteAttachments: () => undefined,
      onRemoteCleared: () => { text = ''; },
    });
    const push = (revision: number, value: string | null, sourceDeviceId: string | null = localDeviceId) => act(() => {
      emitPush(deviceId, {
        sessionKey, op: value === null ? 'clear' : 'setText',
        draft: value === null ? null : draft(revision, value),
        revision, updatedAt: revision * 1000,
        ...(value === null ? { clearedAt: revision * 1000 } : {}),
        ...(sourceDeviceId ? { sourceDeviceId } : {}),
      });
    });
    return {
      deviceId, sessionKey, invoke, hook, draft, push,
      text: () => text,
      beginClear: async () => {
        await act(async () => { await Promise.resolve(); });
        text = '';
        act(() => hook.current.clearSyncedDraft('sent'));
      },
      type: (value: string) => {
        text = value;
        act(() => hook.current.syncText(value));
      },
      resolve: (value: unknown, index = clears.length - 1) => act(async () => { clears[index].resolve(value); }),
      resolveText: (value: unknown) => act(async () => { resolveText(value); }),
      reject: (index = clears.length - 1) => act(async () => { clears[index].reject(new Error('timeout')); }),
    };
  }

  it.each(['buffered push', 'conflict receipt', 'no match'] as const)(
    'dispatches only the latest unsynchronized edit after clear settlement (%s)', async (outcome) => {
      const race = mountSentDraftRace();
      await race.beginClear();
      race.type('older edit');
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      race.type('latest edit');

      if (outcome === 'buffered push') race.push(3, 'latest edit', 'peer');
      await race.resolve(outcome === 'conflict receipt'
        ? { applied: false, revision: 3, draft: race.draft(3, 'latest edit') }
        : { applied: true, revision: 2, draft: null, clearedAt: 2000 });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });

      const textWrites = race.invoke.mock.calls.flatMap(([, channel, args]) => {
        const mutation = args[0] as { op: string; text?: string };
        return channel === COMPOSER_DRAFT_MUTATE_CHANNEL && mutation.op === 'setText' ? [mutation.text] : [];
      });
      expect(textWrites).toEqual(outcome === 'no match' ? ['latest edit'] : []);
      expect(race.text()).toBe('latest edit');
      expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({ text: 'latest edit' });
      expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.dirtyText).toBeUndefined();
    },
  );

  it.each([
    { incomingRevision: 1, incoming: 'already sent', applied: true, expected: '' },
    { incomingRevision: 3, incoming: 'new remote draft', applied: true, expected: 'new remote draft' },
    { incomingRevision: 2, incoming: 'new remote draft', applied: false, expected: 'new remote draft' },
  ])('does not replay a remote record before resolving a sent clear (revision=$incomingRevision applied=$applied)', async ({
    incomingRevision, incoming, applied, expected,
  }) => {
    const race = mountSentDraftRace();
    await race.beginClear();
    const mutations = race.invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL);
    expect(mutations).toEqual([[race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
      sessionKey: race.sessionKey, op: 'clear', reason: 'sent', baseRevision: 1,
    })]]]);
    race.push(incomingRevision, incoming);
    expect(race.text()).toBe('');
    await race.resolve({
      applied, revision: 2,
      draft: applied ? null : race.draft(incomingRevision, incoming),
      ...(applied ? { clearedAt: 2000 } : {}),
    });
    expect(race.text()).toBe(expected);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.text ?? '').toBe(expected);
  });

  it.each(['before', 'after'] as const)('resolves buffered records when the clear push arrives %s the timed-out response', async timing => {
    const race = mountSentDraftRace();
    await race.beginClear();
    race.push(1, 'already sent');
    expect(race.text()).toBe('');
    if (timing === 'before') race.push(2, null);
    race.push(3, 'new remote draft');
    await race.reject();
    if (timing === 'after') race.push(2, null);
    expect(race.text()).toBe('new remote draft');
    race.push(4, 'later remote draft');
    expect(race.text()).toBe('later remote draft');
  });

  it('waits for the same sent clear before pushing follow-up text without issuing a second clear', async () => {
    const race = mountSentDraftRace();
    await race.beginClear();
    race.type('typed after sending');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const mutations = () => race.invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL);
    expect(mutations()).toEqual([[race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
      sessionKey: race.sessionKey, op: 'clear', reason: 'sent', baseRevision: 1,
    })]]]);
    race.push(1, 'already sent');
    race.push(3, 'new remote draft');
    expect(race.text()).toBe('typed after sending');
    await race.resolve({ applied: true, revision: 2, draft: null, clearedAt: 2000 });
    expect(race.text()).toBe('typed after sending');
    expect(mutations()).toEqual([
      [race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ op: 'clear', sessionKey: race.sessionKey })]],
      [race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
        op: 'setText', sessionKey: race.sessionKey, baseRevision: 3, text: 'typed after sending',
      })]],
    ]);
  });

  it('applies the sent clear conflict receipt after a peer clear even without a draft push', async () => {
    const race = mountSentDraftRace();
    await race.beginClear();
    race.push(2, null, 'peer');
    expect(race.text()).toBe('');

    await race.resolve({
      applied: false,
      revision: 3,
      draft: race.draft(3, 'draft typed on peer'),
    });

    expect.soft(race.text()).toBe('draft typed on peer');
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
      text: 'draft typed on peer',
      revision: 3,
    });
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeUndefined();
  });

  it('preserves new local typing across both a peer clear and its own sent clear push', async () => {
    const race = mountSentDraftRace();
    await race.beginClear();
    race.type('NEXT');

    race.push(2, null, 'peer');
    expect(race.text()).toBe('NEXT');
    race.push(3, null);
    expect.soft(race.text()).toBe('NEXT');
    await race.resolve({ applied: true, revision: 3, draft: null, clearedAt: 3000 });
    expect.soft(race.text()).toBe('NEXT');

    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const mutations = race.invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL);
    expect(mutations).toEqual([
      [race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
        sessionKey: race.sessionKey, op: 'clear', baseRevision: 1,
      })]],
      [race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
        sessionKey: race.sessionKey, op: 'setText', text: 'NEXT', baseRevision: 3,
      })]],
    ]);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
      text: 'NEXT', revision: 4,
    });
  });

  it.each(['before', 'after'] as const)('resumes dirty text when a clear push arrives %s the timeout of its debounced sync dependency', async order => {
    const race = mountSentDraftRace();
    await race.beginClear();
    race.type('NEXT');
    const mutations = () => race.invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(mutations()).toHaveLength(1);

    if (order === 'before') race.push(2, null);
    await race.reject();
    if (order === 'after') {
      expect(mutations()).toHaveLength(1);
      expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
        text: 'NEXT', dirtyText: true, pendingClear: expect.objectContaining({ baseRevision: 1 }),
      });

      race.push(2, null);
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(race.text()).toBe('NEXT');
    expect(mutations()).toEqual([
      [race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
        sessionKey: race.sessionKey, op: 'clear', baseRevision: 1,
      })]],
      [race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
        sessionKey: race.sessionKey, op: 'setText', text: 'NEXT', baseRevision: 2,
      })]],
    ]);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
      text: 'NEXT', revision: 4,
    });
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.dirtyText).toBeUndefined();
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeUndefined();
  });

  it.each(['conflict', 'timeout'] as const)('does not redirect pending clear recovery into another task on %s after a peer clear', async outcome => {
    const race = mountSentDraftRace();
    await race.beginClear();
    race.type('NEXT');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    race.push(2, null, 'peer');
    expect(race.text()).toBe('NEXT');

    race.hook.rerender({ sessionKey: 'sess-other' });
    await act(async () => { await Promise.resolve(); });
    expect(race.text()).toBe('other task draft');
    if (outcome === 'timeout') {
      await race.reject();
    } else {
      await race.resolve({
        applied: false,
        revision: 3,
        draft: race.draft(3, 'draft typed on peer'),
      });
    }
    race.push(3, null);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });

    expect(race.text()).toBe('other task draft');
    expect(readSyncedComposerDraftSync(race.deviceId, 'sess-other')).toMatchObject({
      text: 'other task draft', revision: 1,
    });
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
      text: 'NEXT', dirtyText: true,
    });
    const mutations = race.invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL);
    expect(mutations).toEqual([
      [race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
        sessionKey: race.sessionKey, op: 'clear', baseRevision: 1,
      })]],
    ]);
  });

  it.each(['peer', null])('waits for its own clear rather than source %s after the clear RPC times out', async sourceDeviceId => {
    const race = mountSentDraftRace('mobile');
    await race.beginClear();
    race.type('NEXT');
    const mutations = () => race.invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(mutations()).toHaveLength(1);
    race.push(2, null, sourceDeviceId);
    await race.reject();
    expect(mutations()).toHaveLength(1);
    expect(race.text()).toBe('NEXT');
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
      text: 'NEXT', dirtyText: true, pendingClear: expect.objectContaining({ baseRevision: 1 }),
    });

    race.push(3, null, 'mobile');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(race.text()).toBe('NEXT');
    expect(mutations()).toEqual([
      [race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
        sessionKey: race.sessionKey, op: 'clear', baseRevision: 1,
      })]],
      [race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
        sessionKey: race.sessionKey, op: 'setText', text: 'NEXT', baseRevision: 3,
      })]],
    ]);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
      text: 'NEXT', revision: 4,
    });
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.dirtyText).toBeUndefined();
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeUndefined();
  });

  it('requires a real clear receipt when retry timeouts make same-device clear pushes ambiguous', async () => {
    const race = mountSentDraftRace('mobile');
    await race.beginClear();
    const mutations = () => race.invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL);
    await race.reject();
    expect(mutations()).toHaveLength(1);
    race.type('NEXT');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(mutations()).toHaveLength(2);
    expect(mutations()[1]).toEqual(mutations()[0]);

    race.push(2, null, 'mobile');
    await race.reject();
    expect(mutations()).toHaveLength(2);
    expect(race.text()).toBe('NEXT');
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
      text: 'NEXT', dirtyText: true, pendingClear: expect.objectContaining({ baseRevision: 1 }),
    });

    race.push(3, null, 'mobile');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(mutations()).toHaveLength(2);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeDefined();

    act(() => race.hook.current.flushPendingText());
    expect(mutations()).toHaveLength(3);
    expect(mutations()[2]).toEqual(mutations()[0]);
    await race.resolve({ applied: false, revision: 3, draft: null, clearedAt: 3000 });
    expect(race.text()).toBe('NEXT');
    expect(mutations()).toHaveLength(4);
    expect(mutations()[3]).toEqual([race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
      sessionKey: race.sessionKey, op: 'setText', text: 'NEXT', baseRevision: 3,
    })]]);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
      text: 'NEXT', revision: 4,
    });
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.dirtyText).toBeUndefined();
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeUndefined();
  });

  it.each(['ack-first', 'push-first'] as const)('clears a retained same-session composer without erasing the initiating composer edits (%s)', async order => {
    const deviceId = 'mac-mini';
    const sessionKey = 'sess-retained';
    const initialDraft = {
      sessionKey,
      text: 'sent text',
      attachments: [{
        id: 'att-1', name: 'screen.png', mimeType: 'image/png', size: 128,
        ext: '.png', category: 'image', mediaUrl: `cindy-media://blobs/${'c'.repeat(64)}.png`, addedAt: 1000,
      }],
      revision: 1,
      updatedAt: 1000,
    };
    let resolveClear!: (value: unknown) => void;
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey, revision: 1, draft: initialDraft };
      }
      const mutation = args[0] as { op: string; text?: string };
      if (mutation.op === 'clear') {
        return new Promise(resolve => { resolveClear = resolve; });
      }
      return {
        applied: true, revision: 3,
        draft: { sessionKey, text: mutation.text ?? '', attachments: [], revision: 3, updatedAt: 3000 },
      };
    });
    const composers = Array.from({ length: 2 }, () => ({
      text: '', attachments: [] as RemoteSerializedAttachment[], result: undefined as UseSyncedComposerDraftResult | undefined,
      cleared: vi.fn(),
    }));
    function Composer({ index }: { index: number }) {
      const state = composers[index];
      state.result = useSyncedComposerDraft({
        deviceId, sessionKey, invoke: invoke as unknown as RemoteInvoke, connected: true, localDeviceId: 'mobile',
        getCurrentText: () => state.text,
        getCurrentAttachments: () => state.attachments,
        onApplyRemoteText: next => { state.text = next; },
        onApplyRemoteAttachments: next => { state.attachments = next; },
        onRemoteCleared: () => {
          state.cleared();
          state.text = '';
          state.attachments = [];
        },
      });
      return null;
    }
    act(() => root.render(<><Composer index={0} /><Composer index={1} /></>));
    await act(async () => { await Promise.resolve(); });
    const [retained, initiating] = composers;
    expect(retained.text).toBe('sent text');
    expect(initiating.text).toBe('sent text');
    expect(retained.attachments).toHaveLength(1);
    expect(initiating.attachments).toHaveLength(1);

    act(() => {
      initiating.text = '';
      initiating.attachments = [];
      initiating.result!.clearSyncedDraft('sent');
      initiating.text = 'NEXT';
      initiating.result!.syncText('NEXT');
    });
    const push = () => act(() => emitPush(deviceId, {
      sessionKey, op: 'clear', revision: 2, draft: null, updatedAt: 2000,
      clearedAt: 2000, sourceDeviceId: 'mobile',
    }));
    const ack = () => act(async () => {
      resolveClear({ applied: true, revision: 2, draft: null, clearedAt: 2000 });
    });
    if (order === 'ack-first') {
      await ack();
      push();
    } else {
      push();
      await ack();
    }
    expect.soft(retained.text).toBe('');
    expect.soft(retained.attachments).toEqual([]);
    expect.soft(retained.cleared).toHaveBeenCalledTimes(1);
    expect(initiating.text).toBe('NEXT');
    expect(initiating.cleared).not.toHaveBeenCalled();
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({
      text: 'NEXT', dirtyText: true,
    });

    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(initiating.text).toBe('NEXT');
    expect(invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([
      [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ sessionKey, op: 'clear', baseRevision: 1 })]],
      [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ sessionKey, op: 'setText', text: 'NEXT', baseRevision: 2 })]],
    ]);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({
      text: 'NEXT', revision: 3,
    });
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
  });

  it('settles a recovered clear when the concurrent hydration read finishes before its receipt', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'cold-clear';
    const pendingClear = { baseRevision: 1, clearedAt: 2000, reason: 'sent' };
    const stored = JSON.stringify({ deviceId, sessionKey, text: '', attachments: [], revision: 1, updatedAt: 2000, pendingClear });
    const reads: Array<(value: string) => void> = [];
    const read = () => new Promise<string>((resolve) => { reads.push(resolve); });
    vi.mocked(AsyncStorage.getItem).mockImplementationOnce(read).mockImplementationOnce(read);
    let resolveClear!: (value: unknown) => void;
    let text = '';
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey, revision: 2, draft: null };
      return new Promise((resolve) => { resolveClear = resolve; });
    });
    mountHook({
      deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
      getCurrentText: () => text,
      getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => { text = next; },
      onApplyRemoteAttachments: () => {},
      onRemoteCleared: () => { text = ''; },
    });
    expect(reads).toHaveLength(2);
    await act(async () => { reads[1](stored); });
    expect(invoke).toHaveBeenCalledWith(deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ op: 'clear' })]);
    const canonicalClear = readSyncedComposerDraftSync(deviceId, sessionKey)?.pendingClear;
    expect(canonicalClear).toEqual(pendingClear);
    const peerDraft = { sessionKey, revision: 3, updatedAt: 3000, text: 'peer draft', attachments: [] };
    act(() => emitPush(deviceId, { sessionKey, op: 'setText', revision: 3, updatedAt: 3000, draft: peerDraft }));
    expect(text).toBe('');

    await act(async () => { reads[0](stored); });
    expect.soft(readSyncedComposerDraftSync(deviceId, sessionKey)?.pendingClear).toBe(canonicalClear);
    await act(async () => { resolveClear({ applied: true, revision: 2, draft: null, clearedAt: 2000 }); });
    expect.soft(readSyncedComposerDraftSync(deviceId, sessionKey)?.pendingClear).toBeUndefined();
    expect(text).toBe(peerDraft.text);
    expect(invoke.mock.calls.filter(([, channel]) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toHaveLength(1);
  });

  it.each(['push-first', 'ack-first', 'cold-storage-push-first', 'settled-dirty-late-echo'] as const)(
    'preserves restored follow-up text when reopening a session and receiving a local clear echo (%s)',
    async mode => {
      const deviceId = 'mac-mini';
      const sessionKey = `sess-reopen-${mode}`;
      if (mode === 'settled-dirty-late-echo') {
        writeSyncedComposerDraft(
          deviceId,
          sessionKey,
          {
            deviceId,
            sessionKey,
            text: 'NEXT',
            attachments: [],
            revision: 2,
            updatedAt: 2100,
            dirtyText: true,
          },
          { immediate: true },
        );
      } else {
        writeSyncedComposerDraft(
          deviceId,
          sessionKey,
          {
            deviceId,
            sessionKey,
            text: 'NEXT',
            attachments: [],
            revision: 1,
            updatedAt: 2100,
            dirtyText: true,
            pendingClear: { baseRevision: 1, clearedAt: 2000, reason: 'sent' },
          },
          { immediate: true },
        );
        if (mode === 'cold-storage-push-first') {
          await act(async () => { await Promise.resolve(); });
          resetSyncedComposerDraftStoreForTest();
        }
      }

      let resolveClear!: (value: unknown) => void;
      const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return { sessionKey, revision: 3, draft: { sessionKey, text: 'NEXT', attachments: [], revision: 3, updatedAt: 3000 } };
        }
        const mutation = args[0] as { op: string; text?: string };
        if (mutation.op === 'clear') {
          return new Promise(resolve => { resolveClear = resolve; });
        }
        return {
          applied: true,
          revision: 3,
          draft: { sessionKey, text: mutation.text ?? '', attachments: [], revision: 3, updatedAt: 3000 },
        };
      });

      let text = '';
      const onRemoteCleared = vi.fn(() => { text = ''; });
      mountHook({
        deviceId,
        sessionKey,
        localDeviceId: 'mobile',
        invoke: invoke as unknown as RemoteInvoke,
        connected: true,
        getCurrentText: () => text,
        getCurrentAttachments: () => [],
        onApplyRemoteText: next => { text = next; },
        onApplyRemoteAttachments: () => {},
        onRemoteCleared,
      });

      if (mode === 'cold-storage-push-first') {
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      }
      expect(text).toBe('NEXT');

      const emitEcho = () => act(() => emitPush(deviceId, {
        sessionKey, op: 'clear', revision: 2, draft: null, updatedAt: 2000,
        clearedAt: 2000, sourceDeviceId: 'mobile',
      }));

      if (mode === 'settled-dirty-late-echo') {
        emitEcho();
        await act(async () => { await Promise.resolve(); });
        expect(text).toBe('NEXT');
        expect(onRemoteCleared).not.toHaveBeenCalled();
        expect(invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([
          [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
            sessionKey, op: 'setText', text: 'NEXT', baseRevision: 2,
          })]],
        ]);
        return;
      }

      const ackClear = () => act(async () => {
        resolveClear({ applied: true, revision: 2, draft: null, clearedAt: 2000 });
        await Promise.resolve();
        await Promise.resolve();
      });

      if (mode === 'ack-first') {
        await ackClear();
        emitEcho();
      } else {
        emitEcho();
        expect(text).toBe('NEXT');
        expect(onRemoteCleared).not.toHaveBeenCalled();
        await ackClear();
      }

      expect(text).toBe('NEXT');
      expect(onRemoteCleared).not.toHaveBeenCalled();
      expect(invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([
        [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
          sessionKey, op: 'clear', baseRevision: 1,
        })]],
        [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
          sessionKey, op: 'setText', text: 'NEXT', baseRevision: 2,
        })]],
      ]);
      const cached = readSyncedComposerDraftSync(deviceId, sessionKey);
      expect(cached).toMatchObject({ text: 'NEXT', revision: 3 });
      expect(cached?.dirtyText).toBeUndefined();
      expect(cached?.pendingClear).toBeUndefined();
    },
  );

  it.each(['buffered-push', 'conflict-ack', 'initiator-next-preserved', 'unmounted-push', 'unmounted-conflict', 'unmounted-timeout'] as const)(
    'replays settled clear drafts to retained same-scope composers without clobbering active edits (%s)',
    async mode => {
      const deviceId = 'mac-mini';
      const sessionKey = `sess-retained-replay-${mode}`;
      const initialDraft = {
        sessionKey, text: 'sent text', attachments: [], revision: 1, updatedAt: 1000,
      };
      const peerDraft = {
        sessionKey, text: 'peer draft', attachments: [], revision: 3, updatedAt: 3000,
      };
      let resolveClear!: (value: unknown) => void;
      let rejectClear!: (reason: Error) => void;
      const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return { sessionKey, revision: 1, draft: initialDraft };
        }
        const mutation = args[0] as { op: string; text?: string };
        if (mutation.op === 'clear') {
          return new Promise((resolve, reject) => { resolveClear = resolve; rejectClear = reject; });
        }
        return {
          applied: true,
          revision: 4,
          draft: { sessionKey, text: mutation.text ?? '', attachments: [], revision: 4, updatedAt: 4000 },
        };
      });
      const composers = Array.from({ length: 2 }, () => ({
        text: '',
        attachments: [] as RemoteSerializedAttachment[],
        result: undefined as UseSyncedComposerDraftResult | undefined,
      }));
      function Composer({ index }: { index: number }) {
        const state = composers[index];
        state.result = useSyncedComposerDraft({
          deviceId,
          sessionKey,
          localDeviceId: 'mobile',
          invoke: invoke as unknown as RemoteInvoke,
          connected: true,
          getCurrentText: () => state.text,
          getCurrentAttachments: () => state.attachments,
          onApplyRemoteText: next => { state.text = next; },
          onApplyRemoteAttachments: next => { state.attachments = next; },
          onRemoteCleared: () => {
            state.text = '';
            state.attachments = [];
          },
        });
        return null;
      }
      const render = (showSender: boolean) => act(() => root.render(<>
        <Composer key="retained" index={0} />
        {showSender && <Composer key="sender" index={1} />}
      </>));
      render(true);
      await act(async () => { await Promise.resolve(); });
      const [retained, initiating] = composers;
      expect(retained.text).toBe('sent text');
      expect(initiating.text).toBe('sent text');

      act(() => {
        initiating.text = '';
        initiating.result!.clearSyncedDraft('sent');
        if (mode === 'initiator-next-preserved') {
          initiating.text = 'NEXT';
          initiating.result!.syncText('NEXT');
        }
      });
      expect(retained.text).toBe('');
      if (mode.startsWith('unmounted-')) render(false);

      if (mode !== 'conflict-ack' && mode !== 'unmounted-conflict') {
        act(() => emitPush(deviceId, {
          sessionKey, op: 'setText', revision: 3, draft: peerDraft, updatedAt: 3000, sourceDeviceId: 'peer',
        }));
        expect(retained.text).toBe('');
        expect(initiating.text).toBe(mode === 'initiator-next-preserved' ? 'NEXT' : '');
      }

      if (mode === 'unmounted-timeout') {
        act(() => emitPush(deviceId, {
          sessionKey, op: 'clear', revision: 2, draft: null, updatedAt: 2000, sourceDeviceId: 'mobile',
        }));
      }
      await act(async () => {
        if (mode === 'unmounted-timeout') rejectClear(new Error('timeout'));
        else resolveClear(
          mode === 'conflict-ack' || mode === 'unmounted-conflict'
            ? { applied: false, revision: 3, draft: peerDraft }
            : { applied: true, revision: 2, draft: null, clearedAt: 2000 },
        );
        await Promise.resolve();
      });
      expect.soft(readSyncedComposerDraftSync(deviceId, sessionKey)?.pendingClear).toBeUndefined();

      if (mode === 'initiator-next-preserved') {
        expect(initiating.text).toBe('NEXT');
        expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({
          text: 'NEXT', dirtyText: true, revision: 3,
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(500); });
        expect(invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([
          [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ sessionKey, op: 'clear', baseRevision: 1 })]],
          [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ sessionKey, op: 'setText', text: 'NEXT', baseRevision: 3 })]],
        ]);
        expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({
          text: 'NEXT', revision: 4,
        });
        expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
      } else {
        expect(initiating.text).toBe(mode.startsWith('unmounted-') ? '' : 'peer draft');
        expect(retained.text).toBe('peer draft');
        expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({
          text: 'peer draft', revision: 3,
        });
      }
    },
  );

  it.each(['buffered-add-attachment', 'conflict-ack-matching-text', 'buffered-text-then-attachment'] as const)(
    'preserves inline quotes and buffered op semantics when a sent clear settles (%s)',
    async mode => {
      const deviceId = 'mac-mini';
      const sessionKey = `sess-quote-clear-${mode}`;
      const quote = { text: '引用的消息' };
      const att = {
        id: 'att-peer',
        name: 'photo.png',
        mimeType: 'image/png',
        size: 512,
        ext: '.png',
        category: 'image' as const,
        mediaUrl: `cindy-media://blobs/${'a'.repeat(64)}.png`,
        addedAt: 3000,
      };
      let document = textComposerDocument('already sent');
      let attachments: RemoteSerializedAttachment[] = [];
      let resolveClear!: (value: unknown) => void;
      const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return {
            sessionKey,
            revision: 1,
            draft: { sessionKey, text: 'already sent', attachments: [], revision: 1, updatedAt: 1000 },
          };
        }
        const mutation = args[0] as { op: string };
        if (mutation.op === 'clear') {
          return new Promise(resolve => { resolveClear = resolve; });
        }
        return { applied: true, revision: 5, draft: null };
      });
      const hook = mountHook({
        deviceId,
        sessionKey,
        localDeviceId: 'mobile',
        invoke: invoke as unknown as RemoteInvoke,
        connected: true,
        getCurrentText: () => composerDocumentProjectedText(document),
        getCurrentAttachments: () => attachments,
        onApplyRemoteText: next => { document = textComposerDocument(next); },
        onApplyRemoteAttachments: next => { attachments = next; },
        onRemoteCleared: () => {
          document = textComposerDocument('');
          attachments = [];
        },
      });
      await act(async () => { await Promise.resolve(); });

      act(() => {
        document = textComposerDocument('');
        hook.current.clearSyncedDraft('sent');
        if (mode !== 'buffered-text-then-attachment') {
          document = appendComposerNode(document, { type: 'quote', quote });
        }
      });

      if (mode === 'buffered-add-attachment') {
        act(() => emitPush(deviceId, {
          sessionKey,
          op: 'addAttachment',
          revision: 3,
          updatedAt: 3000,
          sourceDeviceId: 'peer',
          draft: { sessionKey, text: '', attachments: [att], revision: 3, updatedAt: 3000 },
        }));
      } else if (mode === 'buffered-text-then-attachment') {
        act(() => emitPush(deviceId, {
          sessionKey,
          op: 'setText',
          revision: 3,
          updatedAt: 3000,
          sourceDeviceId: 'peer',
          draft: { sessionKey, text: 'from desktop', attachments: [], revision: 3, updatedAt: 3000 },
        }));
        act(() => emitPush(deviceId, {
          sessionKey,
          op: 'addAttachment',
          revision: 4,
          updatedAt: 4000,
          sourceDeviceId: 'peer',
          draft: { sessionKey, text: 'from desktop', attachments: [att], revision: 4, updatedAt: 4000 },
        }));
      }

      await act(async () => {
        resolveClear(
          mode === 'conflict-ack-matching-text'
            ? {
                applied: false,
                revision: 2,
                draft: { sessionKey, text: '', attachments: [att], revision: 2, updatedAt: 2500 },
              }
            : { applied: true, revision: 2, draft: null, clearedAt: 2000 },
        );
        await Promise.resolve();
      });

      expect(attachments).toHaveLength(1);
      expect(attachments[0].id).toBe('att-peer');
      if (mode === 'buffered-text-then-attachment') {
        expect(composerDocumentProjectedText(document)).toBe('from desktop');
      } else {
        expect(composerDocumentProjectedText(document)).toBe('');
        expect(composerDocumentQuotes(document)).toEqual([quote]);
      }
    },
  );

  it.each(['ack-first', 'push-first'] as const)('preserves post-send edits when a superseded clear commits later with %s echo', async order => {
    const race = mountSentDraftRace('mobile');
    await race.beginClear();
    race.type('second message');
    await race.beginClear();
    race.type('NEXT');
    race.push(2, null, 'mobile');
    await race.resolve({ applied: true, revision: 2, draft: null, clearedAt: 2000 }, 1);
    expect(race.text()).toBe('NEXT');
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeUndefined();

    const olderClearReceipt = { applied: true, revision: 3, draft: null, clearedAt: 3000 };
    if (order === 'ack-first') {
      await race.resolve(olderClearReceipt, 0);
      race.push(3, null, 'mobile');
    } else {
      race.push(3, null, 'mobile');
      expect.soft(race.text()).toBe('NEXT');
      await race.resolve(olderClearReceipt, 0);
    }
    expect.soft(race.text()).toBe('NEXT');
    race.push(3, null, 'mobile');
    expect.soft(race.text()).toBe('NEXT');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });

    const mutations = race.invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL);
    expect(mutations).toEqual([
      [race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
        sessionKey: race.sessionKey, op: 'clear', baseRevision: 1,
      })]],
      [race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
        sessionKey: race.sessionKey, op: 'clear', baseRevision: 1,
      })]],
      [race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
        sessionKey: race.sessionKey, op: 'setText', text: 'NEXT', baseRevision: 3,
      })]],
    ]);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
      text: 'NEXT', revision: 4,
    });
    race.push(5, null, 'peer');
    expect(race.text()).toBe('');
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toBeUndefined();
  });

  it.each(['snapshot', 'write receipt', 'matching no-op receipt'] as const)(
    'keeps a matching post-send edit provisional until a superseded clear finishes (%s)', async confirmation => {
      const race = mountSentDraftRace('mobile', confirmation !== 'snapshot', 0);
      await race.beginClear();
      await race.beginClear();
      race.type('NEXT');
      await race.resolve({ applied: true, revision: 1, draft: null, clearedAt: 1000 }, 1);

      if (confirmation === 'snapshot') {
        race.push(2, 'NEXT', 'peer');
      } else {
        await act(async () => { await vi.advanceTimersByTimeAsync(500); });
        await race.resolveText({
          applied: confirmation === 'write receipt', revision: 2, draft: race.draft(2, 'NEXT'),
        });
      }
      expect.soft(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
        text: 'NEXT', revision: 2, dirtyText: true,
      });

      await race.resolve({ applied: true, revision: 3, draft: null, clearedAt: 3000 }, 0);
      race.push(3, null, 'mobile');
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });

      const mutations = race.invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL);
      expect(mutations).toHaveLength(confirmation === 'snapshot' ? 3 : 4);
      expect(mutations.at(-1)?.[2]).toEqual([expect.objectContaining({ op: 'setText', text: 'NEXT', baseRevision: 3 })]);
      expect(race.text()).toBe('NEXT');
      expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({ text: 'NEXT', revision: 4 });
      expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.dirtyText).toBeUndefined();
    },
  );

  it.each([
    ['mounted', 'conflict'], ['unmounted', 'conflict'],
    ['mounted', 'older success with peer'], ['unmounted', 'older success with peer'],
    ['mounted', 'older success without echo'], ['unmounted', 'older success without echo'],
    ['mounted', 'timeout'], ['unmounted', 'timeout'],
    ['mounted', 'missing receipt'], ['unmounted', 'missing receipt'],
    ['mounted', 'matching text no-op'], ['unmounted', 'matching text no-op'],
    ['mounted', 'text conflict'], ['unmounted', 'text conflict'],
  ] as const)('settles a definitive text receipt against a superseded clear (%s, %s)', async (writer, outcome) => {
    const race = mountSentDraftRace('mobile', true, 0);
    await race.beginClear();
    await race.beginClear();
    race.type('NEXT');
    await race.resolve({ applied: true, revision: 2, draft: null, clearedAt: 2000 }, 1);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const peerBeforeCallback = outcome === 'older success with peer' || outcome === 'timeout' || outcome === 'missing receipt';
    if (outcome === 'matching text no-op' && writer === 'unmounted') race.push(4, 'peer draft', 'peer');
    if (writer === 'unmounted' && !peerBeforeCallback) race.hook.rerender({ sessionKey: 'other' });
    await race.resolveText(outcome === 'text conflict'
      ? { applied: false, revision: 4, draft: race.draft(4, 'peer draft') }
      : { applied: outcome !== 'matching text no-op', revision: 3, draft: race.draft(3, 'NEXT') });
    if (peerBeforeCallback || ((outcome === 'conflict' || outcome === 'matching text no-op') && writer === 'mounted')) {
      race.push(4, 'peer draft', 'peer');
    }
    if (writer === 'unmounted' && peerBeforeCallback) race.hook.rerender({ sessionKey: 'other' });
    if (outcome === 'timeout') await race.reject(0);
    else if (outcome === 'missing receipt') await race.resolve(null, 0);
    else await race.resolve(outcome === 'conflict'
      ? { applied: false, revision: 4, draft: race.draft(4, 'peer draft') }
      : { applied: true, revision: 1, draft: null, clearedAt: 1000 }, 0);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });

    const expected = outcome === 'older success without echo' ? { text: 'NEXT', revision: 3 } : { text: 'peer draft', revision: 4 };
    expect(race.invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL)).toHaveLength(3);
    expect(race.text()).toBe(writer === 'mounted' ? expected.text : 'other task draft');
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject(expected);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.dirtyText).toBeUndefined();
  });

  it('keeps the superseded clear revision with a queued edit while its session is closed', async () => {
    const race = mountSentDraftRace('mobile', false, 0);
    await race.beginClear();
    await race.beginClear();
    race.type('NEXT');
    await race.resolve({ applied: true, revision: 1, draft: null, clearedAt: 1000 }, 1);
    race.push(2, 'NEXT', 'peer');
    race.hook.rerender({ sessionKey: 'other' });
    await act(async () => { await Promise.resolve(); });
    await race.resolve({ applied: true, revision: 3, draft: null, clearedAt: 3000 }, 0);

    expect(race.text()).toBe('other task draft');
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
      text: 'NEXT', revision: 3, dirtyText: true,
    });
    race.hook.rerender({ sessionKey: race.sessionKey });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(race.invoke).toHaveBeenCalledWith(race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
      op: 'setText', sessionKey: race.sessionKey, text: 'NEXT', baseRevision: 3,
    })]);
  });

  it.each(['receipt', 'push after timeout', 'edit after receipt'] as const)(
    'restores the next draft from storage after a sent clear (%s)', async mode => {
      const race = mountSentDraftRace();
      await race.beginClear();
      if (mode !== 'edit after receipt') race.type('NEXT');
      if (mode === 'push after timeout') {
        await race.reject();
        race.push(2, null);
      } else {
        await race.resolve({ applied: true, revision: 2, draft: null, clearedAt: 2000 });
      }
      if (mode === 'edit after receipt') race.type('NEXT');
      race.hook.rerender({ connected: false });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      act(() => root.render(null));
      resetUseSyncedComposerDraftForTest();
      resetSyncedComposerDraftStoreForTest();

      const cleared = { sessionKey: race.sessionKey, revision: 2, draft: null, clearedAt: 2000 };
      const saved = race.draft(3, 'NEXT');
      let accepted = false;
      const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return accepted ? { sessionKey: race.sessionKey, revision: 3, draft: saved } : cleared;
        }
        const mutation = args[0] as { baseRevision?: number; text?: string };
        accepted = mutation.baseRevision === 2 && mutation.text === 'NEXT';
        return accepted ? { applied: true, revision: 3, draft: saved } : { ...cleared, applied: false };
      });
      let text = '';
      mountHook({
        deviceId: race.deviceId, sessionKey: race.sessionKey, connected: true,
        invoke: invoke as unknown as RemoteInvoke,
        getCurrentText: () => text, getCurrentAttachments: () => [],
        onApplyRemoteText: next => { text = next; },
        onApplyRemoteAttachments: () => undefined,
        onRemoteCleared: () => { text = ''; },
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(text).toBe('NEXT');
      expect(accepted).toBe(true);
      expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.dirtyText).toBeUndefined();
    },
  );

  it('restores the confirmed clear baseline before flushing a reopened draft', async () => {
    const race = mountSentDraftRace();
    await race.beginClear();
    race.type('NEXT');
    await race.resolve({ applied: true, revision: 2, draft: null, clearedAt: 2000 });
    race.hook.rerender({ sessionKey: 'other', connected: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    const baselines: Array<number | undefined> = [];
    race.invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) throw new Error('GET unavailable');
      const { text, baseRevision } = args[0] as { text: string; baseRevision?: number };
      baselines.push(baseRevision);
      if (baseRevision === 2) return { applied: true, revision: 3, draft: race.draft(3, text) };
      if (baselines.length > 3) throw new Error('unchanged submission baseline');
      return { applied: false, revision: 2, draft: null, clearedAt: 2000 };
    });
    race.hook.rerender({ sessionKey: race.sessionKey, connected: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });

    expect(baselines).toEqual([2]);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({ text: 'NEXT', revision: 3 });
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.dirtyText).toBeUndefined();
  });

  it.each(['clear-first', 'conflict-first', 'older-record'] as const)('resends dirty text after a superseded clear invalidates its in-flight write (%s)', async order => {
    const race = mountSentDraftRace('mobile', true);
    await race.beginClear();
    race.type('second message');
    await race.beginClear();
    race.type('NEXT');
    race.push(2, null, 'mobile');
    await race.resolve({ applied: true, revision: 2, draft: null, clearedAt: 2000 }, 1);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });

    const mutations = () => race.invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL);
    expect(mutations()).toHaveLength(3);
    expect(mutations()[2]).toEqual([race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
      sessionKey: race.sessionKey, op: 'setText', text: 'NEXT', baseRevision: 2,
    })]]);
    const clearRevision = order === 'older-record' ? 4 : 3;
    const conflict = order === 'older-record'
      ? { applied: false, revision: 3, draft: race.draft(3, 'peer draft cleared later') }
      : { applied: false, revision: 3, draft: null, clearedAt: 3000 };
    const oldClear = { applied: true, revision: clearRevision, draft: null, clearedAt: clearRevision * 1000 };
    if (order !== 'conflict-first') {
      race.push(clearRevision, null, 'mobile');
      await race.resolve(oldClear, 0);
      await race.resolveText(conflict);
    } else {
      await race.resolveText(conflict);
      race.push(clearRevision, null, 'mobile');
      await race.resolve(oldClear, 0);
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(race.text()).toBe('NEXT');
    expect(mutations()).toHaveLength(4);
    expect(mutations()[3]).toEqual([race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
      sessionKey: race.sessionKey, op: 'setText', text: 'NEXT', baseRevision: clearRevision,
    })]]);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
      text: 'NEXT', revision: clearRevision + 1,
    });
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.dirtyText).toBeUndefined();
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeUndefined();
  });

  it.each(['buffered-push', 'conflict-ack'] as const)('preserves pending empty edits when clear settlement replays a %s', async origin => {
    const race = mountSentDraftRace('mobile');
    await race.beginClear();
    if (origin === 'buffered-push') race.push(3, 'peer draft', 'peer');
    race.type('NEXT');
    race.type('');
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
      text: '', dirtyText: true,
    });
    if (origin === 'buffered-push') {
      await race.resolve({ applied: true, revision: 2, draft: null, clearedAt: 2000 });
    } else {
      await race.resolve({ applied: false, revision: 3, draft: race.draft(3, 'peer draft') });
    }
    expect.soft(race.text()).toBe('');
    expect.soft(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
      text: '', dirtyText: true, revision: 3,
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(race.text()).toBe('');
    const mutations = race.invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL);
    expect(mutations).toEqual([
      [race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
        sessionKey: race.sessionKey, op: 'clear', baseRevision: 1,
      })]],
      [race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
        sessionKey: race.sessionKey, op: 'setText', text: '', baseRevision: 3,
      })]],
    ]);
    const cached = readSyncedComposerDraftSync(race.deviceId, race.sessionKey);
    expect(cached?.text ?? '').toBe('');
    expect(cached?.dirtyText).toBeUndefined();
    expect(cached?.pendingClear).toBeUndefined();
  });

  it.each(['push-first', 'ack-first'] as const)('keeps the second sent clear pending when the superseded clear resolves %s', async order => {
    const race = mountSentDraftRace();
    await race.beginClear();
    race.type('second message');
    await race.beginClear();
    const mutations = race.invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL);
    expect(mutations).toHaveLength(2);
    for (const mutation of mutations) {
      expect(mutation).toEqual([race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
        sessionKey: race.sessionKey, op: 'clear', reason: 'sent', baseRevision: 1,
      })]]);
    }
    const oldReceipt = { applied: true, revision: 2, draft: null, clearedAt: 2000 };
    if (order === 'push-first') race.push(2, null);
    else await race.resolve(oldReceipt, 0);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeDefined();
    race.push(3, 'second message');
    expect(race.text()).toBe('');
    if (order === 'push-first') await race.resolve(oldReceipt, 0);
    else race.push(2, null);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeDefined();
    await race.resolve({ applied: true, revision: 4, draft: null, clearedAt: 4000 }, 1);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeUndefined();
    expect(race.text()).toBe('');
    race.push(3, 'second message');
    expect(race.text()).toBe('');
    race.push(5, 'new remote draft');
    expect(race.text()).toBe('new remote draft');
  });

  it('does not replay a buffered draft superseded by a newer clear before the second send acknowledgement', async () => {
    const race = mountSentDraftRace();
    await race.beginClear();
    race.type('second message');
    await race.beginClear();
    await race.resolve({ applied: true, revision: 2, draft: null, clearedAt: 2000 }, 1);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeUndefined();
    await race.beginClear();
    expect.soft(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toMatchObject({ requiresAck: true });
    await race.reject();
    race.push(3, null);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeDefined();
    await race.resolve({ applied: true, revision: 4, draft: null, clearedAt: 4000 }, 0);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeDefined();
    expect(race.text()).toBe('');
  });

  it('does not replay a buffered draft superseded by a newer clear before the second send acknowledgement', async () => {
    const race = mountSentDraftRace();
    await race.beginClear();
    race.type('second message');
    await race.beginClear();
    await race.resolve({ applied: true, revision: 2, draft: null, clearedAt: 2000 }, 0);
    race.push(4, null);
    race.push(5, 'remote draft cleared afterwards');
    race.push(6, null);
    expect(race.text()).toBe('');
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeDefined();
    await race.resolve({ applied: true, revision: 4, draft: null, clearedAt: 4000 }, 1);
    expect(race.text()).toBe('');
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeUndefined();
    race.push(5, 'remote draft cleared afterwards');
    expect(race.text()).toBe('');
    race.push(7, 'latest remote draft');
    expect(race.text()).toBe('latest remote draft');
  });

  it('retains a failed sent clear and retries it before delivering a follow-up draft to the original task', async () => {
    const race = mountSentDraftRace();
    await race.beginClear();
    await race.reject();
    race.push(1, 'already sent');
    expect(race.text()).toBe('');
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeDefined();
    race.type('typed after timeout');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const mutations = () => race.invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL);
    expect(mutations()).toHaveLength(2);
    expect(mutations()[1]).toEqual(mutations()[0]);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)).toMatchObject({
      text: 'typed after timeout', dirtyText: true, pendingClear: expect.objectContaining({ baseRevision: 1 }),
    });
    await race.resolve({ applied: true, revision: 2, draft: null, clearedAt: 2000 });
    expect(race.text()).toBe('typed after timeout');
    expect(mutations()[2]).toEqual([race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
      sessionKey: race.sessionKey, op: 'setText', text: 'typed after timeout', baseRevision: 2,
    })]]);
    expect(readSyncedComposerDraftSync(race.deviceId, race.sessionKey)?.pendingClear).toBeUndefined();
  });

  it('keeps typing after a sent clear and ignores its delayed acknowledgement in a different task', async () => {
    const race = mountSentDraftRace();
    await race.beginClear();
    race.type('typed after sending');
    race.push(1, 'already sent');
    expect(race.text()).toBe('typed after sending');
    race.hook.rerender({ sessionKey: 'sess-other' });
    await act(async () => { await Promise.resolve(); });
    expect(race.text()).toBe('other task draft');
    await race.resolve({ applied: true, revision: 2, draft: null, clearedAt: 2000 });
    race.push(2, null);
    race.push(3, 'old task later draft');
    expect(race.text()).toBe('other task draft');
    const mutations = race.invoke.mock.calls.filter(call => call[1] === COMPOSER_DRAFT_MUTATE_CHANNEL);
    expect(mutations).toEqual([[race.deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({
      sessionKey: race.sessionKey, op: 'clear', reason: 'sent', baseRevision: 1,
    })]]]);
  });

  it('tracks per-scope hydration across online, offline, failure, and immediate text persistence', async () => {
    let text = '';
    let resolveRemote!: (value: unknown) => void;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return await new Promise<unknown>((resolve) => {
          resolveRemote = resolve;
        });
      }
      return { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, applied: true, revision: 2, draft: null };
    });

    const hook = mountHook({
      localDeviceId: 'phone-1',
      deviceId: 'mac-a',
      sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => text,
      getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => { text = next; },
      onApplyRemoteAttachments: () => {},
      onRemoteCleared: () => { text = ''; },
    });

    expect(hook.current.hydrated).toBe(false);

    await act(async () => {
      await Promise.resolve();
    });
    expect(hook.current.hydrated).toBe(false);

    await act(async () => {
      resolveRemote({
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        revision: 1,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'Remote draft A',
          attachments: [],
          revision: 1,
          updatedAt: 1000,
          sourceDeviceId: 'desktop-a',
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hook.current.hydrated).toBe(true);
    expect(text).toBe('Remote draft A');

    vi.mocked(AsyncStorage.setItem).mockClear();
    act(() => {
      hook.current.syncText('Remote draft A\n\nShared link', { immediate: true });
    });
    expect(AsyncStorage.setItem).toHaveBeenCalled();

    hook.rerender({ deviceId: 'mac-b', connected: false });
    expect(hook.current.hydrated).toBe(false);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hook.current.hydrated).toBe(true);
  });

  it('keeps concurrent remote image preview resolutions alive across preview state updates and discards stale scope results', async () => {
    const resolvers = new Map<string, (url: string) => void>();
    const fetchCalls: string[] = [];
    const blob1 = `cindy-media://blobs/${'1'.repeat(64)}.png`;
    const blob2 = `cindy-media://blobs/${'2'.repeat(64)}.png`;
    const blob3 = `cindy-media://blobs/${'3'.repeat(64)}.png`;

    let latestPreviews: Record<string, string> = {};

    function Harness(props: {
      scopeKey: string;
      enabled: boolean;
      attachments: ReadonlyArray<{ id: string; category: string; url?: string }>;
    }) {
      const [previews, setPreviews] = React.useState<Record<string, string>>({});
      latestPreviews = previews;
      useRemoteDraftImagePreviews({
        enabled: props.enabled,
        scopeKey: props.scopeKey,
        attachments: props.attachments,
        attachmentPreviews: previews,
        setAttachmentPreviews: setPreviews,
        resolvePreviewUrl: (url) => {
          fetchCalls.push(url);
          return new Promise<string>((resolve) => {
            resolvers.set(url, resolve);
          });
        },
      });
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    const twoImages = [
      { id: 'img-1', category: 'image', url: blob1 },
      { id: 'img-2', category: 'image', url: blob2 },
    ];

    act(() => {
      root.render(React.createElement(Harness, { scopeKey: 'dev1:s1', enabled: true, attachments: twoImages }));
    });
    expect(fetchCalls).toEqual([blob1, blob2]);

    await act(async () => {
      resolvers.get(blob1)?.('file:///thumb-1.png');
      await Promise.resolve();
    });
    expect(latestPreviews).toEqual({ 'img-1': 'file:///thumb-1.png' });

    await act(async () => {
      resolvers.get(blob2)?.('file:///thumb-2.png');
      await Promise.resolve();
    });
    expect(latestPreviews).toEqual({
      'img-1': 'file:///thumb-1.png',
      'img-2': 'file:///thumb-2.png',
    });
    expect(fetchCalls).toEqual([blob1, blob2]);

    act(() => {
      root.render(
        React.createElement(Harness, {
          scopeKey: 'dev1:s1',
          enabled: true,
          attachments: [...twoImages, { id: 'img-3', category: 'image', url: blob3 }],
        }),
      );
    });
    expect(fetchCalls).toEqual([blob1, blob2, blob3]);

    act(() => {
      root.render(
        React.createElement(Harness, {
          scopeKey: 'dev2:s2',
          enabled: true,
          attachments: [],
        }),
      );
    });
    await act(async () => {
      resolvers.get(blob3)?.('file:///stale-3.png');
      await Promise.resolve();
    });
    expect(latestPreviews['img-3']).toBeUndefined();

    act(() => {
      root.unmount();
    });
  });

  it('preserves pending debounced text when removing the last synced attachment emits removeAttachment with draft=null', async () => {
    let text = '';
    let attachments: RemoteSerializedAttachment[] = [];
    let clearedCount = 0;
    const sentTexts: Array<{ text: string; baseRevision?: number }> = [];
    const blobUrl = `cindy-media://blobs/${'8'.repeat(64)}.png`;

    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return {
          sessionKey: 'sess-rem-last',
          revision: 1,
          draft: {
            sessionKey: 'sess-rem-last',
            text: '',
            attachments: [
              {
                id: 'att-only',
                name: 'only.png',
                mimeType: 'image/png',
                size: 128,
                ext: '.png',
                category: 'image',
                mediaUrl: blobUrl,
                addedAt: 1000,
              },
            ],
            revision: 1,
            updatedAt: 1000,
          },
        };
      }
      const mut = args[0] as { op: string; text?: string; baseRevision?: number };
      if (mut.op === 'removeAttachment') {
        return { applied: true, draft: null, revision: 2, clearedAt: 2000 };
      }
      if (mut.op === 'setText') {
        sentTexts.push({ text: mut.text ?? '', baseRevision: mut.baseRevision });
        return {
          applied: true,
          revision: 3,
          draft: {
            sessionKey: 'sess-rem-last',
            text: mut.text ?? '',
            attachments: [],
            revision: 3,
            updatedAt: 3000,
          },
        };
      }
      return { applied: true, draft: null, revision: 2 };
    });

    const hook = mountHook({
      deviceId: 'mac-mini',
      sessionKey: 'sess-rem-last',
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => text,
      getCurrentAttachments: () => attachments,
      onApplyRemoteText: (next) => {
        text = next;
      },
      onApplyRemoteAttachments: (next) => {
        attachments = next;
      },
      onRemoteCleared: () => {
        clearedCount += 1;
        text = '';
        attachments = [];
      },
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(attachments).toHaveLength(1);

    text = 'typed before debounce';
    hook.current.syncText(text);
    attachments = [];
    hook.current.syncRemovedAttachment('att-only');

    act(() => {
      emitPush('mac-mini', {
        sessionKey: 'sess-rem-last',
        op: 'removeAttachment',
        draft: null,
        revision: 2,
        updatedAt: 2000,
        clearedAt: 2000,
      });
    });

    expect(clearedCount).toBe(0);
    expect(text).toBe('typed before debounce');
    expect(attachments).toEqual([]);

    await act(async () => {
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });
    expect(sentTexts).toEqual([{ text: 'typed before debounce', baseRevision: 1 }]);
  });

  it.each(['applied remove', 'already removed on reconnect', 'rejected add'] as const)('remembers an empty attachment receipt before reconnect (%s)', async (mode) => {
    const deviceId = 'mac-mini';
    const sessionKey = 'last-attachment-removal-clear';
    const blobUrl = `cindy-media://blobs/${'9'.repeat(64)}.png`;
    const attachment = { id: 'att-only', name: 'only.png', mimeType: 'image/png', size: 128, ext: '.png', category: 'image' as const, path: blobUrl, mediaUrl: blobUrl, addedAt: 1000 };
    const localAttachment = { ...attachment, id: 'local-only' };
    let attachments: RemoteSerializedAttachment[] = [attachment];
    let getCalls = 0;
    const cleared = vi.fn(() => { attachments = []; });
    const operations: string[] = [];
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        getCalls += 1;
        return getCalls === 1
          ? { sessionKey, revision: 1, draft: { sessionKey, text: '', attachments: [attachment], revision: 1, updatedAt: 1000 } }
          : { sessionKey, draft: null, revision: mode === 'rejected add' ? 2 : 3, clearedAt: 2000 };
      }
      operations.push((args[0] as { op: string }).op);
      return { applied: mode === 'applied remove', draft: null, revision: 2, clearedAt: 2000 };
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: true,
      invoke: invoke as RemoteInvoke,
      getCurrentText: () => '', getCurrentAttachments: () => attachments,
      onApplyRemoteText: () => {}, onApplyRemoteAttachments: () => {}, onRemoteCleared: cleared,
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    if (mode === 'already removed on reconnect') hook.rerender({ connected: false });
    await act(async () => {
      if (mode === 'rejected add') {
        const path = buildAttachmentOssRef({
          ossKey: 'uploads/only.png', mimeType: attachment.mimeType, originalName: attachment.name,
          size: attachment.size, sha256: '9'.repeat(64),
        });
        hook.current.syncUploadedAttachment({ ...attachment, id: 'inflight-add', path, url: path });
      } else hook.current.syncRemovedAttachment(attachment.id);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(cleared).not.toHaveBeenCalled();
    attachments = [localAttachment];
    hook.rerender({ connected: false });
    hook.rerender({ connected: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(operations).toEqual([mode === 'rejected add' ? 'addAttachment' : 'removeAttachment']);
    expect(getCalls).toBe(2);
    expect(cleared).not.toHaveBeenCalled();
    expect(attachments).toEqual([localAttachment]);
  });

  it('ignores a stale attachment-removal clear time', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'stale-removal-clear-time';
    const blobUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const attachment = { id: 'att-only', name: 'only.png', mimeType: 'image/png', size: 128, ext: '.png', category: 'image' as const, path: blobUrl, mediaUrl: blobUrl, addedAt: 1000 };
    const localAttachment = { ...attachment, id: 'att-local', name: 'local.png', addedAt: 5000 };
    let attachments: RemoteSerializedAttachment[] = [];
    let getCalls = 0;
    const cleared = vi.fn(() => { attachments = []; });
    let resolveRemoval!: (result: unknown) => void;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        getCalls += 1;
        return getCalls === 1
          ? { sessionKey, revision: 1, draft: { sessionKey, text: '', attachments: [attachment], revision: 1, updatedAt: 1000 } }
          : { sessionKey, draft: null, revision: 5, clearedAt: 3000 };
      }
      return new Promise(resolve => { resolveRemoval = resolve; });
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: true,
      invoke: invoke as RemoteInvoke,
      getCurrentText: () => '', getCurrentAttachments: () => attachments,
      onApplyRemoteText: () => {}, onApplyRemoteAttachments: () => {}, onRemoteCleared: cleared,
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    attachments = [attachment];
    act(() => hook.current.syncRemovedAttachment(attachment.id));
    act(() => emitPush(deviceId, { sessionKey, op: 'clear', draft: null, revision: 3, updatedAt: 3000, clearedAt: 3000 }));
    expect(cleared).toHaveBeenCalledTimes(1);
    attachments = [localAttachment];
    await act(async () => { resolveRemoval({ applied: true, draft: null, revision: 2, clearedAt: 2000 }); });
    hook.rerender({ connected: false });
    hook.rerender({ connected: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(getCalls).toBe(2);
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(attachments).toEqual([localAttachment]);
  });

  it('preserves newer local edits when an empty setText push arrives with draft=null', async () => {
    const sentTexts: Array<{ text: string; baseRevision?: number }> = [];
    let resolveEmptyWrite!: (value: unknown) => void;
    const emptyWriteResponse = new Promise((resolve) => {
      resolveEmptyWrite = resolve;
    });
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return {
          sessionKey: 'sess-empty-text',
          revision: 1,
          draft: {
            sessionKey: 'sess-empty-text',
            text: 'initial text',
            attachments: [],
            revision: 1,
            updatedAt: 1000,
          },
        };
      }
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string; baseRevision?: number };
        if (mut.op === 'setText') {
          sentTexts.push({ text: mut.text ?? '', baseRevision: mut.baseRevision });
          if (mut.text === '') {
            return emptyWriteResponse;
          }
          return {
            applied: true,
            revision: 3,
            draft: {
              sessionKey: 'sess-empty-text',
              text: mut.text ?? '',
              attachments: [],
              revision: 3,
              updatedAt: 3000,
            },
          };
        }
      }
      return { applied: true, draft: null, revision: 1 };
    });

    let text = '';
    let clearedCount = 0;
    const hook = mountHook({
      deviceId: 'mac-mini',
      sessionKey: 'sess-empty-text',
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => text,
      getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => {
        text = next;
      },
      onApplyRemoteAttachments: () => {},
      onRemoteCleared: () => {
        clearedCount += 1;
        text = '';
      },
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(text).toBe('initial text');

    text = '';
    hook.current.syncText('');
    await act(async () => {
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });
    expect(sentTexts).toEqual([{ text: '', baseRevision: 1 }]);

    text = 'initial text';
    hook.current.syncText(text);

    act(() => {
      emitPush('mac-mini', {
        sessionKey: 'sess-empty-text',
        op: 'setText',
        draft: null,
        revision: 2,
        updatedAt: 2000,
        clearedAt: 2000,
      });
    });

    expect(clearedCount).toBe(0);
    expect(text).toBe('initial text');

    await act(async () => {
      resolveEmptyWrite({ applied: true, draft: null, revision: 2, clearedAt: 2000 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(text).toBe('initial text');
    expect(sentTexts).toEqual([
      { text: '', baseRevision: 1 },
      { text: 'initial text', baseRevision: 2 },
    ]);
  });

  it('does not clear or mutate the shared draft when paused (connected or offline)', async () => {
    writeSyncedComposerDraft(
      'mac-mini',
      COMPOSER_DRAFT_NEW_SESSION_KEY,
      {
        deviceId: 'mac-mini',
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: 'desktop new-session draft',
        attachments: [],
        revision: 4,
        updatedAt: 4000,
      },
      { immediate: true },
    );

    const invoke = vi.fn(async () => ({ applied: true, draft: null, revision: 5 }));
    const hook = mountHook({
      deviceId: 'mac-mini',
      sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      paused: true,
      getCurrentText: () => 'suggested prompt',
      getCurrentAttachments: () => [],
      onApplyRemoteText: () => {},
      onApplyRemoteAttachments: () => {},
      onRemoteCleared: () => {},
    });

    await act(async () => {
      hook.current.syncText('suggested prompt edited');
      hook.current.clearSyncedDraft('sent');
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });

    expect(invoke).not.toHaveBeenCalled();
    const cachedAfterConnectedClear = await readSyncedComposerDraft(
      'mac-mini',
      COMPOSER_DRAFT_NEW_SESSION_KEY,
    );
    expect(cachedAfterConnectedClear).toMatchObject({
      text: 'desktop new-session draft',
      revision: 4,
    });
    expect(cachedAfterConnectedClear?.pendingClear).toBeUndefined();

    hook.rerender({ connected: false, paused: true });
    await act(async () => {
      hook.current.clearSyncedDraft('sent');
      await Promise.resolve();
    });

    const cachedAfterOfflineClear = await readSyncedComposerDraft(
      'mac-mini',
      COMPOSER_DRAFT_NEW_SESSION_KEY,
    );
    expect(cachedAfterOfflineClear).toMatchObject({
      text: 'desktop new-session draft',
      revision: 4,
    });
    expect(cachedAfterOfflineClear?.pendingClear).toBeUndefined();
  });

  it('preserves newer cache writes and clears that happen while async draft hydration is pending', async () => {
    const oldSerialized = JSON.stringify({
      deviceId: 'mac-mini',
      sessionKey: 'sess-cold-race',
      text: 'old draft',
      attachments: [],
      revision: 1,
      updatedAt: 1000,
    });
    let resolveGetItem!: (value: string | null) => void;
    const delayedRead = new Promise<string | null>((resolve) => {
      resolveGetItem = resolve;
    });
    vi.mocked(AsyncStorage.getItem).mockImplementationOnce(() => delayedRead);

    const readPromise = readSyncedComposerDraft('mac-mini', 'sess-cold-race');
    writeSyncedComposerDraft('mac-mini', 'sess-cold-race', {
      deviceId: 'mac-mini',
      sessionKey: 'sess-cold-race',
      text: 'new typing',
      attachments: [],
      revision: 1,
      updatedAt: 2000,
      dirtyText: true,
    });

    resolveGetItem(oldSerialized);
    const hydrated = await readPromise;
    expect(hydrated?.text).toBe('new typing');
    expect(readSyncedComposerDraftSync('mac-mini', 'sess-cold-race')?.text).toBe('new typing');

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    const persistedKey = [...storageMap.keys()].find((k) => k.includes('sess-cold-race'));
    expect(persistedKey).toBeDefined();
    expect(JSON.parse(storageMap.get(persistedKey!)!).text).toBe('new typing');

    resetSyncedComposerDraftStoreForTest();
    let resolveClearRace!: (value: string | null) => void;
    const delayedClearRaceRead = new Promise<string | null>((resolve) => {
      resolveClearRace = resolve;
    });
    vi.mocked(AsyncStorage.getItem).mockImplementationOnce(() => delayedClearRaceRead);

    const clearReadPromise = readSyncedComposerDraft('mac-mini', 'sess-cold-race');
    writeSyncedComposerDraft('mac-mini', 'sess-cold-race', null, { immediate: true });
    resolveClearRace(oldSerialized);

    expect(await clearReadPromise).toBeUndefined();
    expect(readSyncedComposerDraftSync('mac-mini', 'sess-cold-race')).toBeUndefined();
  });

  it('skips onApplyRemoteText on matching hydrate after pending text flush and on reconnect', async () => {
    const deviceId = 'phone-host';
    const sessionKey = 'quote-hydrate-session';
    const quote = { text: '原回复片段' };
    let document = appendComposerNode(textComposerDocument(''), { type: 'quote', quote });
    let hostDraft: { sessionKey: string; text: string; attachments: []; revision: number; updatedAt: number } | null = null;
    const onApplyRemoteText = vi.fn((text: string) => {
      document = applyRemoteSyncedDraftText(document, text);
    });
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        if (mut.op === 'setText') {
          hostDraft = {
            sessionKey,
            text: mut.text ?? '',
            attachments: [],
            revision: (hostDraft?.revision ?? 0) + 1,
            updatedAt: 1000,
          };
          return { applied: true, revision: hostDraft.revision, draft: hostDraft };
        }
      }
      return { sessionKey, revision: hostDraft?.revision ?? 0, draft: hostDraft };
    });

    const hook = mountHook({
      deviceId,
      sessionKey,
      connected: false,
      invoke: invoke as RemoteInvoke,
      getCurrentText: () => composerDocumentProjectedText(document),
      getCurrentAttachments: () => [],
      onApplyRemoteText,
      onApplyRemoteAttachments: () => {},
      onRemoteCleared: () => {
        document = textComposerDocument('');
      },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    const getCalls = () => invoke.mock.calls.filter(([, ch]) => ch === COMPOSER_DRAFT_GET_CHANNEL).length;

    document = appendComposerNode(document, { type: 'text', text: '继续补充' });
    hook.current.syncText(composerDocumentProjectedText(document));

    hook.rerender({ connected: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getCalls()).toBe(1);
    expect(onApplyRemoteText).not.toHaveBeenCalled();
    expect(composerDocumentQuotes(document)).toEqual([quote]);
    expect(composerDocumentProjectedText(document)).toBe('继续补充');

    hook.rerender({ connected: false });
    hook.rerender({ connected: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getCalls()).toBe(2);
    expect(onApplyRemoteText).not.toHaveBeenCalled();
    expect(composerDocumentQuotes(document)).toEqual([quote]);
    expect(composerDocumentProjectedText(document)).toBe('继续补充');

    hostDraft = {
      sessionKey,
      text: '桌面端改写',
      attachments: [],
      revision: 2,
      updatedAt: 2000,
    };
    hook.rerender({ connected: false });
    hook.rerender({ connected: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getCalls()).toBe(3);
    expect(onApplyRemoteText).toHaveBeenCalledTimes(1);
    expect(onApplyRemoteText).toHaveBeenCalledWith('桌面端改写');
    expect(document).toEqual(textComposerDocument('桌面端改写'));
  });

  it('replays a clear seen while a text acknowledgment was pending', async () => {
    const deviceId = 'phone-host';
    const sessionKey = 'clear-observed-before-text-ack';
    const initial = { sessionKey, text: 'initial', attachments: [], revision: 1, updatedAt: 1000 };
    const written = { ...initial, text: 'written', revision: 2, updatedAt: 2000 };
    const cleared = { sessionKey, draft: null, revision: 3, clearedAt: 3000 };
    let hostCleared = false;
    let resolveWrite!: (result: unknown) => void;
    let text = '';
    const onRemoteCleared = vi.fn(() => { text = ''; });
    const hook = mountHook({
      deviceId, sessionKey, connected: true,
      invoke: (async (_deviceId: string, channel: string) => channel === COMPOSER_DRAFT_GET_CHANNEL
        ? hostCleared ? cleared : { sessionKey, draft: initial, revision: initial.revision }
        : new Promise<unknown>(resolve => { resolveWrite = resolve; })) as RemoteInvoke,
      getCurrentText: () => text, getCurrentAttachments: () => [],
      onApplyRemoteText: next => { text = next; }, onApplyRemoteAttachments: () => {}, onRemoteCleared,
    });
    const reconnect = async () => {
      hook.rerender({ connected: false });
      hook.rerender({ connected: true });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    };
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    text = written.text;
    hook.current.syncText(text);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    hostCleared = true;
    await reconnect();
    expect(onRemoteCleared).not.toHaveBeenCalled();
    await act(async () => { resolveWrite({ applied: true, draft: written, revision: written.revision }); });
    await reconnect();
    expect(text).toBe('');
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toBeUndefined();
    await reconnect();
    expect(onRemoteCleared).toHaveBeenCalledTimes(1);
  });

  it.each(['empty text write', 'empty text no-op', 'sent clear ACK', 'sent clear ACK then echo', 'superseded ACK', 'superseded ACK then echo'] as const)('keeps a quote-only draft across reconnects even when another session bumps host revision (%s)', async mode => {
    const deviceId = 'phone-host';
    const sessionKey = 'quote-only-after-delete';
    const quote = { text: '保留的引用' };
    let document = appendComposerNode(textComposerDocument('临时输入'), { type: 'quote', quote });
    let clearedCount = 0;
    let hostRevision = 1;
    let hostDraft: { sessionKey: string; text: string; attachments: []; revision: number; updatedAt: number } | null = {
      sessionKey,
      text: '临时输入',
      attachments: [],
      revision: 1,
      updatedAt: 1000,
    };
    let hostClearedAt: number | undefined;
    const clearReceipts: Array<(value: unknown) => void> = [];
    const superseded = mode.startsWith('superseded');
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        if (superseded && mut.op === 'clear') return new Promise(resolve => { clearReceipts.push(resolve); });
        if (mut.op === 'clear' || (mut.op === 'setText' && !(mut.text ?? '').trim())) {
          if (!hostDraft) {
            return { applied: false, draft: null, revision: hostRevision, ...(hostClearedAt !== undefined ? { clearedAt: hostClearedAt } : {}) };
          }
          hostRevision += 1;
          hostDraft = null;
          hostClearedAt = 2000;
          return { applied: true, draft: null, revision: hostRevision, clearedAt: hostClearedAt };
        }
      }
      return {
        sessionKey,
        draft: hostDraft,
        revision: hostRevision,
        ...(hostClearedAt !== undefined ? { clearedAt: hostClearedAt } : {}),
      };
    });

    const hook = mountHook({
      deviceId,
      sessionKey,
      localDeviceId: 'mobile',
      connected: true,
      invoke: invoke as RemoteInvoke,
      getCurrentText: () => composerDocumentProjectedText(document),
      getCurrentAttachments: () => [],
      onApplyRemoteText: (text) => {
        document = applyRemoteSyncedDraftText(document, text);
      },
      onApplyRemoteAttachments: () => {},
      onRemoteCleared: () => {
        clearedCount += 1;
        document = textComposerDocument('');
      },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    const getCalls = () => invoke.mock.calls.filter(([, ch]) => ch === COMPOSER_DRAFT_GET_CHANNEL).length;
    expect(getCalls()).toBe(1);

    if (mode === 'empty text write' || mode === 'empty text no-op') {
      if (mode === 'empty text no-op') {
        hook.rerender({ connected: false });
        hostDraft = null;
        hostRevision = 2;
        hostClearedAt = 2000;
      }
      document = appendComposerNode(textComposerDocument(''), { type: 'quote', quote });
      hook.current.syncText('');
      await act(async () => { await vi.runOnlyPendingTimersAsync(); });
      if (mode === 'empty text no-op') {
        hook.rerender({ connected: true });
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      }
    } else {
      document = textComposerDocument('');
      await act(async () => { hook.current.clearSyncedDraft('sent'); });
      if (superseded) {
        await act(async () => { hook.current.clearSyncedDraft('sent'); });
        hostDraft = null;
        hostRevision = 2;
        hostClearedAt = 2000;
        await act(async () => { clearReceipts[1]({ applied: true, draft: null, revision: hostRevision, clearedAt: hostClearedAt }); });
        hostRevision = 3;
        hostClearedAt = 2500;
        await act(async () => { clearReceipts[0]({ applied: true, draft: null, revision: hostRevision, clearedAt: hostClearedAt }); });
      }
      if (mode.endsWith('then echo')) {
        act(() => emitPush(deviceId, {
          sessionKey, op: 'clear', draft: null, revision: hostRevision, updatedAt: hostClearedAt ?? 0, clearedAt: hostClearedAt, sourceDeviceId: 'mobile',
        }));
      }
      document = appendComposerNode(textComposerDocument(''), { type: 'quote', quote });
    }
    expect(composerDocumentQuotes(document)).toEqual([quote]);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
    const settledGetCalls = getCalls();

    hook.rerender({ connected: false });
    hook.rerender({ connected: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getCalls()).toBe(settledGetCalls + 1);
    expect(clearedCount).toBe(0);
    expect(composerDocumentQuotes(document)).toEqual([quote]);

    hostRevision = 5;
    hook.rerender({ connected: false });
    hook.rerender({ connected: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getCalls()).toBe(settledGetCalls + 2);
    expect(clearedCount).toBe(0);
    expect(composerDocumentQuotes(document)).toEqual([quote]);

    hostRevision = 6;
    hostClearedAt = 3000;
    hook.rerender({ connected: false });
    hook.rerender({ connected: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getCalls()).toBe(settledGetCalls + 3);
    expect(clearedCount).toBe(1);
    expect(composerDocumentQuotes(document)).toEqual([]);
  });

  it('keeps inline quotes when whitespace-only text trims to an empty host draft on echo and reconnect', async () => {
    const deviceId = 'phone-host';
    const sessionKey = 'quote-whitespace-echo';
    const quote = { text: '空格旁边的引用' };
    let document = appendComposerNode(textComposerDocument('先打字'), { type: 'quote', quote });
    let clearedCount = 0;
    let hostRevision = 1;
    let hostDraft: { sessionKey: string; text: string; attachments: []; revision: number; updatedAt: number } | null = {
      sessionKey,
      text: '先打字',
      attachments: [],
      revision: 1,
      updatedAt: 1000,
    };
    let hostClearedAt: number | undefined;
    const onApplyRemoteText = vi.fn((text: string) => {
      document = applyRemoteSyncedDraftText(document, text);
    });
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as { op: string; text?: string };
        if (mut.op === 'setText' && !(mut.text ?? '').trim()) {
          hostRevision += 1;
          hostDraft = null;
          hostClearedAt = 2000;
          return { applied: true, draft: null, revision: hostRevision, clearedAt: hostClearedAt };
        }
      }
      return {
        sessionKey,
        draft: hostDraft,
        revision: hostRevision,
        ...(hostClearedAt !== undefined ? { clearedAt: hostClearedAt } : {}),
      };
    });

    const hook = mountHook({
      deviceId,
      sessionKey,
      connected: true,
      invoke: invoke as RemoteInvoke,
      getCurrentText: () => composerDocumentProjectedText(document),
      getCurrentAttachments: () => [],
      onApplyRemoteText,
      onApplyRemoteAttachments: () => {},
      onRemoteCleared: () => {
        clearedCount += 1;
        document = textComposerDocument('');
      },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    document = appendComposerNode(
      appendComposerNode(textComposerDocument(''), { type: 'quote', quote }),
      { type: 'text', text: ' ' },
    );
    hook.current.syncText(composerDocumentProjectedText(document));
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });

    act(() => {
      emitPush(deviceId, {
        sessionKey,
        op: 'setText',
        draft: null,
        revision: hostRevision,
        updatedAt: 2000,
        clearedAt: 2000,
      });
    });

    expect(onApplyRemoteText).not.toHaveBeenCalled();
    expect(clearedCount).toBe(0);
    expect(composerDocumentQuotes(document)).toEqual([quote]);
    expect(composerDocumentProjectedText(document)).toBe(' ');
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();

    const getCalls = () => invoke.mock.calls.filter(([, ch]) => ch === COMPOSER_DRAFT_GET_CHANNEL).length;
    expect(getCalls()).toBe(1);

    hostRevision = 5;
    hook.rerender({ connected: false });
    hook.rerender({ connected: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getCalls()).toBe(2);
    expect(clearedCount).toBe(0);
    expect(composerDocumentQuotes(document)).toEqual([quote]);
    expect(composerDocumentProjectedText(document)).toBe(' ');
  });

  it('clears dirtyText when an empty setText is rejected by an already-empty host without losing newer typing', async () => {
    const deviceId = 'phone-host';
    const sessionKey = 'empty-noop-settext';
    let text = '';
    const sentTexts: string[] = [];
    let resolveFirst!: (value: unknown) => void;
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey, draft: null, revision: 1, clearedAt: 1000 };
      }
      const mut = args[0] as { op: string; text?: string };
      sentTexts.push(mut.text ?? '');
      if (sentTexts.length === 1) {
        return { applied: false, draft: null, revision: 1, clearedAt: 1000 };
      }
      if (sentTexts.length === 2) {
        return await new Promise((resolve) => { resolveFirst = resolve; });
      }
      return {
        applied: true,
        revision: 2,
        draft: { sessionKey, text: mut.text ?? '', attachments: [], revision: 2, updatedAt: 3000 },
      };
    });

    const hook = mountHook({
      deviceId,
      sessionKey,
      connected: true,
      invoke: invoke as RemoteInvoke,
      getCurrentText: () => text,
      getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => { text = next; },
      onApplyRemoteAttachments: () => {},
      onRemoteCleared: () => { text = ''; },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    hook.current.syncText('');
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
    expect(sentTexts).toEqual(['']);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();

    hook.rerender({ connected: false });
    hook.rerender({ connected: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sentTexts).toEqual(['']);

    hook.current.syncText('');
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
    expect(sentTexts).toEqual(['', '']);

    text = '新输入';
    hook.current.syncText(text);
    await act(async () => {
      resolveFirst({ applied: false, draft: null, revision: 1, clearedAt: 1000 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sentTexts).toEqual(['', '', '新输入']);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.text).toBe('新输入');
  });

  it('retires a tombstone-rejected offline draft instead of resurrecting it on reconnect, and ignores duplicate clear pushes', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'sess-tombstone-resurrect';
    let hostRevision = 1;
    let hostClearedRevision: number | undefined;
    let hostClearedAt: number | undefined;
    let hostDraft: {
      sessionKey: string;
      text: string;
      attachments: [];
      revision: number;
      updatedAt: number;
    } | null = {
      sessionKey,
      text: 'draft v1',
      attachments: [],
      revision: 1,
      updatedAt: 1000,
    };

    const readHostDraft = () => hostDraft;
    const setTextCalls: Array<{ text: string; baseRevision?: number }> = [];
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return {
          sessionKey,
          draft: hostDraft,
          revision: hostDraft ? hostDraft.revision : hostRevision,
          ...(hostClearedAt !== undefined ? { clearedAt: hostClearedAt } : {}),
        };
      }
      const mut = args[0] as { op: string; text?: string; baseRevision?: number; updatedAt?: number };
      if (mut.op === 'setText') {
        setTextCalls.push({ text: mut.text ?? '', baseRevision: mut.baseRevision });
        if (
          !hostDraft &&
          hostClearedRevision !== undefined &&
          mut.baseRevision !== undefined &&
          mut.baseRevision < hostClearedRevision
        ) {
          return {
            applied: false,
            draft: null,
            revision: hostClearedRevision,
            ...(hostClearedAt !== undefined ? { clearedAt: hostClearedAt } : {}),
          };
        }
        hostRevision += 1;
        hostClearedRevision = undefined;
        hostClearedAt = undefined;
        hostDraft = {
          sessionKey,
          text: mut.text ?? '',
          attachments: [],
          revision: hostRevision,
          updatedAt: mut.updatedAt ?? 3000,
        };
        return { applied: true, draft: hostDraft, revision: hostRevision };
      }
      return { applied: true, draft: null, revision: hostRevision };
    });

    let text = '';
    const onRemoteCleared = vi.fn(() => {
      text = '';
    });
    const hook = mountHook({
      deviceId,
      sessionKey,
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => text,
      getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => {
        text = next;
      },
      onApplyRemoteAttachments: () => {},
      onRemoteCleared,
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(text).toBe('draft v1');

    hook.rerender({ connected: false });
    act(() => {
      text = 'draft v1 + offline edit';
      hook.current.syncText(text);
    });

    hostDraft = null;
    hostRevision = 2;
    hostClearedRevision = 2;
    hostClearedAt = 2000;

    hook.rerender({ connected: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(setTextCalls).toEqual([{ text: 'draft v1 + offline edit', baseRevision: 1 }]);
    expect(text).toBe('');
    expect(onRemoteCleared).toHaveBeenCalledTimes(1);
    expect(hostDraft).toBeNull();
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toBeUndefined();

    hook.rerender({ connected: false });
    hook.rerender({ connected: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setTextCalls).toEqual([{ text: 'draft v1 + offline edit', baseRevision: 1 }]);
    expect(hostDraft).toBeNull();

    act(() => {
      text = 'fresh after clear';
      hook.current.syncText(text);
    });
    act(() => {
      emitPush(deviceId, {
        sessionKey,
        op: 'clear',
        draft: null,
        revision: 2,
        updatedAt: 2000,
        clearedAt: 2000,
      });
    });
    expect(text).toBe('fresh after clear');
    expect(onRemoteCleared).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(setTextCalls).toEqual([
      { text: 'draft v1 + offline edit', baseRevision: 1 },
      { text: 'fresh after clear', baseRevision: 2 },
    ]);
    expect(readHostDraft()?.text).toBe('fresh after clear');
  });

  it.each([
    ['push', 'ordered'], ['reconnect', 'ordered'],
    ['push', 'stale clear replay'], ['reconnect', 'stale clear replay'],
    ['push', 'stale clear with matching timestamp'], ['reconnect', 'stale clear with matching timestamp'],
  ] as const)('applies a later clear after a confirmed write (%s, %s)', async (delivery, ordering) => {
    const deviceId = 'mac-mini';
    const sessionKey = 'clear-after-confirmed-text';
    let text = '';
    let host = { sessionKey, draft: null, revision: 1, clearedAt: 110_000 };
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) return host;
      return {
        applied: true, revision: 2,
        draft: { sessionKey, text: 'NEXT', attachments: [], revision: 2, updatedAt: 100_000 },
      };
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
      getCurrentText: () => text, getCurrentAttachments: () => [],
      onApplyRemoteText: next => { text = next; }, onApplyRemoteAttachments: () => {},
      onRemoteCleared: () => { text = ''; },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    text = 'NEXT';
    act(() => hook.current.syncText(text));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({ text: 'NEXT', revision: 2 });
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();

    if (ordering !== 'ordered') {
      act(() => emitPush(deviceId, { ...host, op: 'clear', updatedAt: host.clearedAt, sourceDeviceId: 'peer' }));
      expect(text).toBe('NEXT');
    }
    host = { sessionKey, draft: null, revision: 3, clearedAt: ordering === 'stale clear with matching timestamp' ? 110_000 : 100_500 };
    if (delivery === 'push') {
      act(() => emitPush(deviceId, { ...host, op: 'clear', updatedAt: host.clearedAt, sourceDeviceId: 'peer' }));
    } else {
      hook.rerender({ connected: false });
      hook.rerender({ connected: true });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    }
    expect(text).toBe('');
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toBeUndefined();
  });

  it('applies a repeat-timestamp clear after an attachment receipt restores the draft', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'clear-after-confirmed-attachment';
    const path = buildAttachmentOssRef({
      ossKey: 'uploads/test.png', mimeType: 'image/png', originalName: 'test.png', size: 100, sha256: 'c'.repeat(64),
    });
    const attachment = { id: 'only', name: 'test.png', ext: '.png', mimeType: 'image/png', size: 100, category: 'image' as const, path, url: path, addedAt: 100_000 };
    let attachments: RemoteSerializedAttachment[] = [];
    const tombstone = { sessionKey, draft: null, clearedAt: 110_000 };
    let clearRevision = 1;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { ...tombstone, revision: clearRevision };
      const record = { sessionKey, text: '', attachments: [attachment], revision: 2, updatedAt: 100_000 };
      return { applied: true, revision: 2, draft: record };
    });
    const hook = mountHook({
      deviceId, sessionKey, connected: true, invoke: invoke as RemoteInvoke,
      getCurrentText: () => '', getCurrentAttachments: () => attachments,
      onApplyRemoteText: () => {}, onApplyRemoteAttachments: next => { attachments = next; },
      onRemoteCleared: () => { attachments = []; },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    attachments = [attachment];
    await act(async () => { hook.current.syncUploadedAttachment(attachment); });
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({
      text: '', revision: 2, attachments: [expect.objectContaining({ id: attachment.id })],
    });
    clearRevision = 3;
    hook.rerender({ connected: false });
    hook.rerender({ connected: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(attachments).toEqual([]);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toBeUndefined();
  });

  it('preserves and syncs newer typing made while a tombstone-rejected setText is in flight', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'sess-tombstone-inflight-edit';
    writeSyncedComposerDraft(
      deviceId,
      sessionKey,
      {
        deviceId,
        sessionKey,
        text: 'stale offline draft',
        attachments: [],
        revision: 1,
        updatedAt: 1000,
        dirtyText: true,
      },
      { immediate: true },
    );

    let resolveStaleWrite!: (value: unknown) => void;
    const setTextCalls: Array<{ text: string; baseRevision?: number }> = [];
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey, draft: null, revision: 2, clearedAt: 2000 };
      }
      const mut = args[0] as { op: string; text?: string; baseRevision?: number };
      if (mut.op === 'setText') {
        setTextCalls.push({ text: mut.text ?? '', baseRevision: mut.baseRevision });
        if (mut.text === 'stale offline draft') {
          return new Promise((resolve) => {
            resolveStaleWrite = resolve;
          });
        }
        return {
          applied: true,
          revision: 3,
          draft: {
            sessionKey,
            text: mut.text ?? '',
            attachments: [],
            revision: 3,
            updatedAt: 3000,
          },
        };
      }
      return { applied: true, draft: null, revision: 2 };
    });

    let text = '';
    const onRemoteCleared = vi.fn(() => {
      text = '';
    });
    const hook = mountHook({
      deviceId,
      sessionKey,
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => text,
      getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => {
        text = next;
      },
      onApplyRemoteAttachments: () => {},
      onRemoteCleared,
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(setTextCalls).toEqual([{ text: 'stale offline draft', baseRevision: 1 }]);

    act(() => {
      text = 'brand new message';
      hook.current.syncText(text);
    });

    await act(async () => {
      resolveStaleWrite({ applied: false, draft: null, revision: 2, clearedAt: 2000 });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onRemoteCleared).not.toHaveBeenCalled();
    expect(text).toBe('brand new message');
    expect(setTextCalls).toEqual([
      { text: 'stale offline draft', baseRevision: 1 },
      { text: 'brand new message', baseRevision: 2 },
    ]);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({
      text: 'brand new message',
      revision: 3,
    });
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
  });

  it.each(['peer-text-rev3', 'peer-attachment-rev3'] as const)(
    'discards stale offline draft without overwriting a newer peer update (%s)',
    async (mode) => {
      const deviceId = 'mac-mini';
      const sessionKey = `sess-tombstone-newer-peer-${mode}`;
      let resolveStaleWrite!: (value: unknown) => void;
      const setTextCalls: Array<{ text: string; baseRevision?: number }> = [];
      const peerAtt = {
        id: 'att-rev3',
        name: 'peer.png',
        mimeType: 'image/png',
        size: 256,
        ext: '.png',
        category: 'image' as const,
        mediaUrl: `cindy-media://blobs/${'b'.repeat(64)}.png`,
        addedAt: 3000,
      };
      const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          return {
            sessionKey,
            revision: 1,
            draft: { sessionKey, text: 'draft v1', attachments: [], revision: 1, updatedAt: 1000 },
          };
        }
        const mut = args[0] as { op: string; text?: string; baseRevision?: number };
        if (mut.op === 'setText') {
          setTextCalls.push({ text: mut.text ?? '', baseRevision: mut.baseRevision });
          return new Promise((resolve) => {
            resolveStaleWrite = resolve;
          });
        }
        return { applied: true, draft: null, revision: 1 };
      });

      let text = '';
      let attachments: RemoteSerializedAttachment[] = [];
      const onRemoteCleared = vi.fn(() => {
        text = '';
        attachments = [];
      });
      const hook = mountHook({
        deviceId,
        sessionKey,
        invoke: invoke as unknown as RemoteInvoke,
        connected: true,
        getCurrentText: () => text,
        getCurrentAttachments: () => attachments,
        onApplyRemoteText: (next) => {
          text = next;
        },
        onApplyRemoteAttachments: (next) => {
          attachments = next;
        },
        onRemoteCleared,
      });

      await act(async () => {
        await Promise.resolve();
      });
      expect(text).toBe('draft v1');

      act(() => {
        text = 'draft v1 + offline edit';
        hook.current.syncText(text);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(setTextCalls).toEqual([{ text: 'draft v1 + offline edit', baseRevision: 1 }]);

      act(() => {
        if (mode === 'peer-text-rev3') {
          emitPush(deviceId, {
            sessionKey,
            op: 'setText',
            revision: 3,
            updatedAt: 3000,
            draft: { sessionKey, text: 'newer peer text', attachments: [], revision: 3, updatedAt: 3000 },
          });
        } else {
          emitPush(deviceId, {
            sessionKey,
            op: 'addAttachment',
            revision: 3,
            updatedAt: 3000,
            draft: { sessionKey, text: '', attachments: [peerAtt], revision: 3, updatedAt: 3000 },
          });
        }
      });

      await act(async () => {
        resolveStaleWrite({ applied: false, draft: null, revision: 2, clearedAt: 2000 });
        await Promise.resolve();
      });

      expect(onRemoteCleared).not.toHaveBeenCalled();
      if (mode === 'peer-text-rev3') {
        expect(text).toBe('newer peer text');
        expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({
          text: 'newer peer text',
          revision: 3,
        });
      } else {
        expect(text).toBe('');
        expect(attachments).toHaveLength(1);
        expect(attachments[0].id).toBe('att-rev3');
        expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({
          text: '',
          revision: 3,
        });
      }
      expect(readSyncedComposerDraftSync(deviceId, sessionKey)?.dirtyText).toBeUndefined();
    },
  );

  it('does not let a tombstone-rejected offline removeAttachment bump baseRevision and resurrect offline text', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'sess-tombstone-remove-att';
    const blobUrl = `cindy-media://blobs/${'9'.repeat(64)}.png`;
    let hostRevision = 1;
    let hostClearedRevision: number | undefined;
    let hostClearedAt: number | undefined;
    let hostDraft: {
      sessionKey: string;
      text: string;
      attachments: Array<{
        id: string;
        name: string;
        mimeType: string;
        size: number;
        ext: string;
        category: 'image';
        mediaUrl: string;
        addedAt: number;
      }>;
      revision: number;
      updatedAt: number;
    } | null = {
      sessionKey,
      text: 'draft v1',
      attachments: [
        {
          id: 'att-1',
          name: 'old.png',
          mimeType: 'image/png',
          size: 128,
          ext: '.png',
          category: 'image',
          mediaUrl: blobUrl,
          addedAt: 1000,
        },
      ],
      revision: 1,
      updatedAt: 1000,
    };

    const mutations: Array<{ op: string; baseRevision?: number; text?: string }> = [];
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return {
          sessionKey,
          draft: hostDraft,
          revision: hostDraft ? hostDraft.revision : hostRevision,
          ...(hostClearedAt !== undefined ? { clearedAt: hostClearedAt } : {}),
        };
      }
      const mut = args[0] as { op: string; baseRevision?: number; text?: string };
      mutations.push({ op: mut.op, baseRevision: mut.baseRevision, text: mut.text });
      if (mut.op === 'removeAttachment' && !hostDraft) {
        return {
          applied: false,
          draft: null,
          revision: hostClearedRevision ?? hostRevision,
          ...(hostClearedAt !== undefined ? { clearedAt: hostClearedAt } : {}),
        };
      }
      if (mut.op === 'setText') {
        if (
          !hostDraft &&
          hostClearedRevision !== undefined &&
          mut.baseRevision !== undefined &&
          mut.baseRevision < hostClearedRevision
        ) {
          return {
            applied: false,
            draft: null,
            revision: hostClearedRevision,
            ...(hostClearedAt !== undefined ? { clearedAt: hostClearedAt } : {}),
          };
        }
        hostRevision += 1;
        hostDraft = {
          sessionKey,
          text: mut.text ?? '',
          attachments: [],
          revision: hostRevision,
          updatedAt: 3000,
        };
        return { applied: true, draft: hostDraft, revision: hostRevision };
      }
      return { applied: true, draft: null, revision: hostRevision };
    });

    let text = '';
    let attachments: RemoteSerializedAttachment[] = [];
    const onRemoteCleared = vi.fn(() => {
      text = '';
      attachments = [];
    });
    const hook = mountHook({
      deviceId,
      sessionKey,
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => text,
      getCurrentAttachments: () => attachments,
      onApplyRemoteText: (next) => {
        text = next;
      },
      onApplyRemoteAttachments: (next) => {
        attachments = next;
      },
      onRemoteCleared,
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(attachments).toHaveLength(1);

    hook.rerender({ connected: false });
    act(() => {
      attachments = [];
      hook.current.syncRemovedAttachment('att-1');
      text = 'draft v1 + offline edit';
      hook.current.syncText(text);
    });

    hostDraft = null;
    hostRevision = 2;
    hostClearedRevision = 2;
    hostClearedAt = 2000;

    hook.rerender({ connected: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mutations).toEqual([
      { op: 'removeAttachment', baseRevision: 1, text: undefined },
      { op: 'setText', baseRevision: 1, text: 'draft v1 + offline edit' },
    ]);
    expect(hostDraft).toBeNull();
    expect(text).toBe('');
    expect(onRemoteCleared).toHaveBeenCalledTimes(1);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toBeUndefined();
  });

  it('retires an empty setText no-op without wiping local inline quotes or looping on reconnect', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'sess-empty-noop';
    const quote = { text: '保留引用' };
    let document = appendComposerNode(textComposerDocument(''), { type: 'quote', quote });
    let setTextCount = 0;
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey, draft: null, revision: 2, clearedAt: 2000 };
      }
      const mut = args[0] as { op: string };
      if (mut.op === 'setText') {
        setTextCount += 1;
        return { applied: false, draft: null, revision: 2, clearedAt: 2000 };
      }
      return { applied: true, draft: null, revision: 2 };
    });

    const onRemoteCleared = vi.fn(() => {
      document = textComposerDocument('');
    });
    const hook = mountHook({
      deviceId,
      sessionKey,
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => composerDocumentProjectedText(document),
      getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => {
        document = textComposerDocument(next);
      },
      onApplyRemoteAttachments: () => {},
      onRemoteCleared,
    });

    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      hook.current.syncText('');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(setTextCount).toBe(1);
    expect(onRemoteCleared).not.toHaveBeenCalled();
    expect(composerDocumentQuotes(document)).toEqual([quote]);
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toBeUndefined();

    hook.rerender({ connected: false });
    hook.rerender({ connected: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setTextCount).toBe(1);
    expect(onRemoteCleared).not.toHaveBeenCalled();
    expect(composerDocumentQuotes(document)).toEqual([quote]);
  });

  it('applies newer peer text when a stale empty no-op response arrives', async () => {
    const deviceId = 'mac-mini';
    const sessionKey = 'sess-empty-noop-newer-peer';
    let resolveNoop!: (value: unknown) => void;
    let setTextCount = 0;
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey, draft: null, revision: 1 };
      }
      const mut = args[0] as { op: string };
      if (mut.op === 'setText') {
        setTextCount += 1;
        return new Promise((resolve) => {
          resolveNoop = resolve;
        });
      }
      return { applied: true, draft: null, revision: 1 };
    });

    let document = textComposerDocument('');
    const onRemoteCleared = vi.fn(() => {
      document = textComposerDocument('');
    });
    const hook = mountHook({
      deviceId,
      sessionKey,
      invoke: invoke as unknown as RemoteInvoke,
      connected: true,
      getCurrentText: () => composerDocumentProjectedText(document),
      getCurrentAttachments: () => [],
      onApplyRemoteText: (next) => {
        document = textComposerDocument(next);
      },
      onApplyRemoteAttachments: () => {},
      onRemoteCleared,
    });

    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      hook.current.syncText('');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(setTextCount).toBe(1);

    act(() => {
      emitPush(deviceId, {
        sessionKey,
        op: 'setText',
        revision: 3,
        updatedAt: 3000,
        draft: { sessionKey, text: 'newer peer text', attachments: [], revision: 3, updatedAt: 3000 },
      });
    });

    await act(async () => {
      resolveNoop({ applied: false, draft: null, revision: 2, clearedAt: 2000 });
      await Promise.resolve();
    });

    expect(onRemoteCleared).not.toHaveBeenCalled();
    expect(composerDocumentProjectedText(document)).toBe('newer peer text');
    expect(readSyncedComposerDraftSync(deviceId, sessionKey)).toMatchObject({
      text: 'newer peer text',
      revision: 3,
    });
    expect(setTextCount).toBe(1);
  });

  it('waits while connecting before declaring hydrated, then settles on remote GET, offline, or connect timeout', async () => {
    let resolveGet!: (value: unknown) => void;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return new Promise((resolve) => {
          resolveGet = resolve;
        });
      }
      return { applied: true, draft: null, revision: 1 };
    });

    const hook = mountHook({
      deviceId: 'mac-connecting',
      sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      invoke: invoke as unknown as RemoteInvoke,
      connected: false,
      connecting: true,
      getCurrentText: () => '',
      getCurrentAttachments: () => [],
      onApplyRemoteText: () => {},
      onApplyRemoteAttachments: () => {},
      onRemoteCleared: () => {},
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hook.current.hydrated).toBe(false);
    expect(invoke).not.toHaveBeenCalled();

    hook.rerender({ connected: true, connecting: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(hook.current.hydrated).toBe(false);
    expect(invoke).toHaveBeenCalledWith(
      'mac-connecting',
      COMPOSER_DRAFT_GET_CHANNEL,
      [COMPOSER_DRAFT_NEW_SESSION_KEY],
    );

    await act(async () => {
      resolveGet({ sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, draft: null, revision: 1 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hook.current.hydrated).toBe(true);

    hook.rerender({ deviceId: 'mac-offline-fallthrough', connected: false, connecting: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hook.current.hydrated).toBe(false);

    hook.rerender({ deviceId: 'mac-offline-fallthrough', connected: false, connecting: false });
    await act(async () => {
      await Promise.resolve();
    });
    expect(hook.current.hydrated).toBe(true);

    hook.rerender({ deviceId: 'mac-stuck-connecting', connected: false, connecting: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hook.current.hydrated).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONNECT_READY_TIMEOUT_MS);
    });
    expect(hook.current.hydrated).toBe(true);
  });
});
