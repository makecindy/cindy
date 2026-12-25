// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_DRAFT_CHANGED_CHANNEL,
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  type ComposerDraftRecord,
} from '@cindy/device-link';
import { remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useAttachments } from '@/hooks/useAttachments';
import { readPersistedRemoteComposerDrafts } from '@/lib/composerDraftPersistence';
import {
  clearDraftAndNotify,
  getDraft,
  markRemoteDraftDeviceReconnected,
  plainTextToTiptapDoc,
  registerDraftFlush,
  resetComposerDraftSyncForTest,
  saveDraft,
  setComposerDraftOwner,
  subscribeDraft,
  watchRemoteComposerDraft,
} from '@/lib/composerDraftStore';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/cindy-brain/PluginUiContributions', () => ({
  readPluginUiEntries: () => [],
}));

describe('remote draft sync loop regression with useAttachments', () => {
  const originalElectronAPI = window.electronAPI;
  const deviceId = 'mac-studio';
  const draftKey = remoteNewMakerDraftKey(deviceId);
  const remoteMediaUrl = `cindy-media://blobs/${'b'.repeat(64)}.png`;

  async function watchMockDraftHost(invoke: ReturnType<typeof vi.fn>) {
    const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
    type DraftPush = { deviceId: string; channel: string; payload: unknown };
    const remoteListeners = new Set<(event: DraftPush) => void>();
    window.electronAPI = {
      composerDraft: { list: vi.fn(async () => ({ drafts: [], revision: 0, clearedBySessionKey: {} })) },
      deviceLink: {
        invoke,
        onRemotePush: (callback: (event: DraftPush) => void) => {
          remoteListeners.add(callback);
          return () => { remoteListeners.delete(callback); };
        },
      },
    } as unknown as typeof window.electronAPI;
    setComposerDraftOwner('loop-owner');
    const stopWatching = watchRemoteComposerDraft(deviceId, sessionKey);
    await vi.advanceTimersByTimeAsync(0);
    return {
      stopWatching,
      publishHostDraft: (payload: unknown) => {
        for (const listener of remoteListeners) {
          listener({ deviceId, channel: COMPOSER_DRAFT_CHANGED_CHANNEL, payload });
        }
      },
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    resetComposerDraftSyncForTest();
  });

  afterEach(() => {
    cleanup();
    resetComposerDraftSyncForTest();
    setComposerDraftOwner(null);
    setDataOwnerGeneration(null);
    window.electronAPI = originalElectronAPI;
    vi.useRealTimers();
    localStorage.clear();
  });

  it.each([
    { recovery: 'online' },
    { recovery: 'reopen' },
    { recovery: 'reconnect' },
    { recovery: 'reconnect before upload rejects' },
    { recovery: 'remove before reconnect' },
    { recovery: 'remote clear before reconnect' },
  ] as const)('syncs an image without looping setText or re-notifying listeners ($recovery)', async ({ recovery }) => {
    const isReconnect = recovery !== 'online' && recovery !== 'reopen';
    const remoteListeners = new Set<(push: { deviceId: string; channel: string; payload: unknown }) => void>();
    let remoteRecord: ComposerDraftRecord | null = isReconnect ? {
      sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      text: 'already synced',
      attachments: [],
      revision: 1,
      updatedAt: 1000,
    } : null;
    let nextRev = 2;
    let remoteClearRevision: number | undefined;
    const setTextCalls: string[] = [];
    let failAttachmentUpload = recovery !== 'online';
    let rejectInitialUpload: (() => void) | undefined;
    let attachmentUploads = 0;

    const remoteInvoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          draft: remoteRecord,
          revision: remoteRecord?.revision ?? remoteClearRevision ?? 0,
          ...(remoteClearRevision === undefined ? {} : { clearedAt: remoteClearRevision * 1000 }),
        };
      }
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args[0] as {
          op: string;
          text?: string;
          richDoc?: Record<string, unknown> | null;
          attachment?: {
            id: string;
            name: string;
            mimeType: string;
            size: number;
            ext: string;
            category: 'image' | 'pdf' | 'audio' | 'video' | 'text' | 'file';
          };
        };
        if (mut.op === 'addAttachment' && mut.attachment) {
          attachmentUploads += 1;
          if (failAttachmentUpload) {
            if (recovery === 'reconnect before upload rejects') {
              await new Promise<never>((_, reject) => {
                rejectInitialUpload = () => reject(new Error('Device offline'));
              });
            }
            throw new Error('Device offline');
          }
          const rev = nextRev++;
          const materialized = {
            ...mut.attachment,
            mediaUrl: remoteMediaUrl,
            addedAt: rev * 1000,
          };
          remoteRecord = {
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            text: remoteRecord?.text ?? '',
            ...(remoteRecord?.richDoc
              ? { richDoc: remoteRecord.richDoc, richDocText: remoteRecord.richDocText }
              : {}),
            attachments: [...(remoteRecord?.attachments ?? []), materialized],
            revision: rev,
            updatedAt: rev * 1000,
          };
          for (const cb of remoteListeners) {
            cb({
              deviceId,
              channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
              payload: {
                sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
                op: 'addAttachment',
                draft: remoteRecord,
                revision: rev,
                updatedAt: rev * 1000,
              },
            });
          }
          return { applied: true, draft: remoteRecord, revision: rev, attachment: materialized };
        }
        if (mut.op === 'setText') {
          setTextCalls.push(mut.text ?? '');
          if (remoteRecord && remoteRecord.text === (mut.text ?? '')) {
            return {
              applied: false,
              draft: { ...remoteRecord, attachments: remoteRecord.attachments.map((att) => ({ ...att })) },
              revision: remoteRecord.revision,
            };
          }
          const rev = nextRev++;
          remoteRecord = {
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            text: mut.text ?? '',
            ...(mut.richDoc ? { richDoc: mut.richDoc, richDocText: mut.text ?? '' } : {}),
            attachments: remoteRecord?.attachments ?? [],
            revision: rev,
            updatedAt: rev * 1000,
          };
          for (const cb of remoteListeners) {
            cb({
              deviceId,
              channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
              payload: {
                sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
                op: 'setText',
                draft: remoteRecord,
                revision: rev,
                updatedAt: rev * 1000,
              },
            });
          }
          return { applied: true, draft: remoteRecord, revision: rev };
        }
      }
      return { applied: true, draft: null, revision: 0 };
    });

    window.electronAPI = {
      composerDraft: {
        list: vi.fn(async () => ({ drafts: [], revision: 0, clearedBySessionKey: {} })),
        mutate: vi.fn(async () => ({ applied: true, draft: null, revision: 1 })),
        onChanged: () => () => {},
      },
      deviceLink: {
        invoke: remoteInvoke,
        onRemotePush: (cb: (push: { deviceId: string; channel: string; payload: unknown }) => void) => {
          remoteListeners.add(cb);
          return () => { remoteListeners.delete(cb); };
        },
      },
      getFilePath: (file: File) => (file as File & { path?: string }).path ?? '',
      readFileForAttachment: vi.fn(async () => ({ success: true, data: 'aGVsbG8=' })),
      reportDraftMediaUrls: vi.fn(),
    } as unknown as typeof window.electronAPI;

    setDataOwnerGeneration('loop-owner');
    setComposerDraftOwner('loop-owner');
    let stopWatching!: () => void;
    await act(async () => {
      stopWatching = watchRemoteComposerDraft(deviceId, COMPOSER_DRAFT_NEW_SESSION_KEY);
    });

    let renderCount = 0;
    const mountComposer = () => renderHook(() => {
      renderCount += 1;
      return useAttachments(undefined, draftKey);
    });

    let composer = mountComposer();
    const draftEvents = vi.fn();
    const unsubscribe = subscribeDraft(draftKey, draftEvents);

    const file = new File([new Uint8Array([1, 2, 3])], 'screenshot.png', { type: 'image/png' });
    Object.defineProperty(file, 'path', { value: '/tmp/screenshot.png' });

    await act(async () => {
      await composer.result.current.addFiles([file]);
    });

    expect(attachmentUploads).toBe(1);
    if (recovery !== 'online') {
      expect(composer.result.current.attachments[0]?.remoteMediaUrl).toBeUndefined();
      await act(async () => { await vi.advanceTimersByTimeAsync(450); });
      expect(setTextCalls).toEqual([]);
      if (recovery === 'reopen') {
        composer.unmount();
        failAttachmentUpload = false;
        composer = mountComposer();
      } else {
        if (recovery === 'remove before reconnect') {
          await act(async () => { composer.result.current.removeFile(composer.result.current.attachments[0]!.id); });
        }
        if (recovery === 'remote clear before reconnect') {
          remoteClearRevision = nextRev++;
          remoteRecord = null;
        }
        failAttachmentUpload = false;
        await act(async () => {
          markRemoteDraftDeviceReconnected('other-device');
          expect(attachmentUploads).toBe(1);
          markRemoteDraftDeviceReconnected(deviceId);
          rejectInitialUpload?.();
        });
      }
    }

    for (let step = 0; step < 8; step += 1) {
      await act(async () => {
        vi.advanceTimersByTime(450);
        await Promise.resolve();
        await Promise.resolve();
      });
    }

    expect(remoteInvoke.mock.calls.every(([targetDevice]) => targetDevice === deviceId)).toBe(true);
    const shouldKeepImage = recovery !== 'remove before reconnect' && recovery !== 'remote clear before reconnect';
    const expectedUploads = recovery === 'online' || !shouldKeepImage ? 1 : 2;
    expect(composer.result.current.attachments.map((file) => file.remoteMediaUrl))
      .toEqual(shouldKeepImage ? [remoteMediaUrl] : []);
    await act(async () => { markRemoteDraftDeviceReconnected(deviceId); });
    expect(attachmentUploads).toBe(expectedUploads);
    expect(setTextCalls).toEqual([]);
    const eventsAfterImage = draftEvents.mock.calls.length;
    const rendersAfterImage = renderCount;

    await act(async () => {
      saveDraft(draftKey, { text: plainTextToTiptapDoc('ship fix'), attachments: composer.result.current.attachments }, { silent: true });
    });

    for (let step = 0; step < 8; step += 1) {
      await act(async () => {
        vi.advanceTimersByTime(450);
        await Promise.resolve();
        await Promise.resolve();
      });
    }

    expect(setTextCalls).toEqual(['ship fix']);
    expect(attachmentUploads).toBe(expectedUploads);
    expect(draftEvents.mock.calls.length).toBe(eventsAfterImage);
    expect(renderCount).toBe(rendersAfterImage);

    unsubscribe();
    stopWatching();
  });

  it('preserves the host text when an attachment is saved after an equivalent empty text sync', async () => {
    const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
    const emptyText = plainTextToTiptapDoc('');
    const attachment = {
      id: 'image', name: 'image.png', mimeType: 'image/png', size: 128,
      ext: '.png', category: 'image' as const, mediaUrl: remoteMediaUrl, addedAt: 1000,
    };
    const initial = {
      sessionKey, text: '', richDoc: emptyText, richDocText: '',
      attachments: [attachment], revision: 1, updatedAt: 1000,
    };
    const empty = { ...initial, richDoc: undefined, richDocText: undefined, revision: 2, updatedAt: 2000 };
    const latest = { ...empty, text: 'host text after attachment', revision: 3, updatedAt: 3000 };
    const invoke = vi.fn()
      .mockResolvedValueOnce({ sessionKey, draft: initial, revision: 1 })
      .mockResolvedValue({ applied: false, draft: empty, revision: 2 });
    const { publishHostDraft, stopWatching } = await watchMockDraftHost(invoke);
    expect(getDraft(draftKey)?.text).toEqual(emptyText);
    const initialAttachments = getDraft(draftKey)!.attachments;
    const listener = vi.fn();
    const unsubscribe = subscribeDraft(draftKey, listener);

    publishHostDraft({ ...empty, op: 'setText', draft: empty });
    expect(listener).not.toHaveBeenCalled();
    expect(getDraft(draftKey)?.attachments).toBe(initialAttachments);

    const draft = getDraft(draftKey)!;
    saveDraft(draftKey, {
      ...draft,
      attachments: [...draft.attachments, { ...attachment, id: 'local', path: '/tmp/local.png' }],
    }, { silent: true });
    publishHostDraft({ ...latest, op: 'setText', draft: latest });

    expect(getDraft(draftKey)?.text).toEqual(plainTextToTiptapDoc(latest.text));
    expect(draft.text).toBeNull();
    await vi.advanceTimersByTimeAsync(450);
    expect(invoke.mock.calls.filter(([, channel, args]) =>
      channel === COMPOSER_DRAFT_MUTATE_CHANNEL && args[0].op === 'setText',
    )).toEqual([]);
    unsubscribe();
    stopWatching();
  });

  it.each(['unchanged', 'store', 'editor'] as const)(
    'reconciles a host clear with local text when reconnecting (%s)',
    async (localEdit) => {
      const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
      const oldText = plainTextToTiptapDoc('old draft');
      const newText = plainTextToTiptapDoc('new typing');
      const cleared = { sessionKey, draft: null, revision: 2, clearedAt: 2000 };
      let finishRead!: (value: typeof cleared) => void;
      const reconnectRead = new Promise<typeof cleared>((resolve) => { finishRead = resolve; });
      const invoke = vi.fn()
        .mockResolvedValueOnce({
          sessionKey,
          draft: { sessionKey, text: 'old draft', attachments: [], revision: 1, updatedAt: 1000 },
          revision: 1,
        })
        .mockReturnValueOnce(reconnectRead)
        .mockResolvedValue({ applied: true, draft: null, revision: 3 });
      const { stopWatching } = await watchMockDraftHost(invoke);
      expect(getDraft(draftKey)?.text).toEqual(oldText);

      markRemoteDraftDeviceReconnected(deviceId);
      await vi.advanceTimersByTimeAsync(0);
      expect(invoke.mock.calls).toEqual([
        [deviceId, COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]],
        [deviceId, COMPOSER_DRAFT_GET_CHANNEL, [sessionKey]],
      ]);
      const save = (text: typeof newText) => saveDraft(draftKey, { text, attachments: [] }, { silent: true });
      const unregisterFlush = localEdit === 'editor'
        ? registerDraftFlush(draftKey, vi.fn().mockImplementationOnce(() => save(newText)))
        : undefined;
      if (localEdit !== 'editor') save(localEdit === 'store' ? newText : oldText);
      finishRead(cleared);
      await vi.advanceTimersByTimeAsync(0);
      expect(getDraft(draftKey)?.text ?? null).toEqual(localEdit === 'unchanged' ? null : newText);

      await vi.advanceTimersByTimeAsync(450);
      const writes = invoke.mock.calls.filter(([, channel]) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL);
      expect(writes).toEqual(localEdit === 'unchanged' ? [] : [
        [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [
          expect.objectContaining({ op: 'setText', sessionKey, text: 'new typing', baseRevision: 2 }),
        ]],
      ]);
      unregisterFlush?.();
      stopWatching();
    },
  );

  it.each(['addAttachment', 'removeAttachment'] as const)(
    'keeps text awaiting save when the %s reply overtakes older snapshots',
    async (op) => {
      const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
      const localText = 'new local text';
      const attachment = {
        id: 'image', name: 'image.png', mimeType: 'image/png', size: 128,
        ext: '.png', category: 'image' as const, mediaUrl: remoteMediaUrl, addedAt: 1000,
      };
      const oldDraft = {
        sessionKey, text: 'last synced', revision: 1, updatedAt: 1000,
        attachments: op === 'removeAttachment' ? [attachment] : [],
      };
      const staleDraft = { ...oldDraft, text: localText, revision: 2 };
      const latestDraft = {
        ...oldDraft, text: 'later host text', revision: 3, updatedAt: 3000,
        attachments: op === 'addAttachment' ? [attachment] : [],
      };
      let finishRead!: (result: unknown) => void;
      const invoke = vi.fn()
        .mockResolvedValueOnce({ sessionKey, draft: oldDraft, revision: 1 })
        .mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }))
        .mockResolvedValueOnce({ applied: true, draft: latestDraft, revision: 3 })
        .mockResolvedValueOnce({ applied: true, draft: null, revision: 4 });
      const { stopWatching, publishHostDraft } = await watchMockDraftHost(invoke);
      markRemoteDraftDeviceReconnected(deviceId);
      await vi.advanceTimersByTimeAsync(0);

      const text = plainTextToTiptapDoc(localText);
      saveDraft(draftKey, {
        text,
        attachments: op === 'addAttachment' ? [{ ...attachment, path: '/tmp/image.png' }] : [],
      }, { silent: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(invoke).toHaveBeenLastCalledWith(
        deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ op })],
      );

      finishRead({ sessionKey, draft: staleDraft, revision: 2 });
      await vi.advanceTimersByTimeAsync(0);
      publishHostDraft({ sessionKey, op: 'setText', draft: staleDraft, revision: 2, updatedAt: 2000 });
      publishHostDraft({ sessionKey, op, draft: latestDraft, revision: 3, updatedAt: 3000 });

      expect(getDraft(draftKey)?.text).toEqual(text);
      await vi.advanceTimersByTimeAsync(450);
      expect(invoke.mock.calls.filter(([, channel, args]) =>
        channel === COMPOSER_DRAFT_MUTATE_CHANNEL && args[0].op === 'setText',
      )).toEqual([
        [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [
          expect.objectContaining({ op: 'setText', sessionKey, text: localText, baseRevision: 3 }),
        ]],
      ]);
      stopWatching();
    },
  );

  it('sends the queued edit after a delayed read of the same text and a different in-flight write', async () => {
    const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
    const original = { sessionKey, text: 'original text', attachments: [], revision: 1, updatedAt: Date.now() };
    const first = { ...original, text: 'first edit', revision: 2 };
    const final = { ...original, revision: 3 };
    let finishRead!: (value: unknown) => void;
    let finishWrite!: (value: unknown) => void;
    const invoke = vi.fn()
      .mockResolvedValueOnce({ sessionKey, draft: original, revision: 1 })
      .mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishWrite = resolve; }))
      .mockResolvedValue({ applied: true, draft: final, revision: 3 });
    const { stopWatching, publishHostDraft } = await watchMockDraftHost(invoke);
    markRemoteDraftDeviceReconnected(deviceId);
    await vi.advanceTimersByTimeAsync(0);

    const save = (text: string) => saveDraft(draftKey, {
      text: plainTextToTiptapDoc(text), attachments: [],
    }, { silent: true });
    save(first.text);
    await vi.advanceTimersByTimeAsync(450);
    save(original.text);
    await vi.advanceTimersByTimeAsync(450);

    finishRead({ sessionKey, draft: original, revision: 1 });
    await vi.advanceTimersByTimeAsync(0);
    publishHostDraft({ ...first, op: 'setText', draft: first });
    finishWrite({ applied: true, draft: first, revision: 2 });
    await vi.advanceTimersByTimeAsync(0);

    expect(invoke.mock.calls.filter(([, channel, args]) =>
      channel === COMPOSER_DRAFT_MUTATE_CHANNEL && args[0].op === 'setText',
    )).toEqual([
      [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ text: first.text, baseRevision: 1 })]],
      [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ text: final.text, baseRevision: 2 })]],
    ]);
    expect(getDraft(draftKey)?.text).toEqual(plainTextToTiptapDoc(final.text));
    expect(readPersistedRemoteComposerDrafts('owner:loop-owner:')[0]?.snapshot.dirtyText).toBeUndefined();
    stopWatching();
  });

  it.each(['setText', 'removeAttachment'] as const)(
    'retires a superseded write when a %s snapshot confirms the current edit',
    async (op) => {
      const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
      const oldDraft = { sessionKey, text: 'last synced', attachments: [], revision: 1, updatedAt: Date.now() };
      const sentDraft = { ...oldDraft, text: 'first edit', revision: 2 };
      const latestDraft = { ...oldDraft, text: 'new edit', revision: 3 };
      let finishWrite!: (result: unknown) => void;
      const invoke = vi.fn()
        .mockResolvedValueOnce({ sessionKey, draft: oldDraft, revision: 1 })
        .mockImplementationOnce(() => new Promise((resolve) => { finishWrite = resolve; }))
        .mockResolvedValue({ sessionKey, draft: latestDraft, revision: 3 });
      const { stopWatching, publishHostDraft } = await watchMockDraftHost(invoke);
      saveDraft(draftKey, { text: plainTextToTiptapDoc(sentDraft.text), attachments: [] }, { silent: true });
      await vi.advanceTimersByTimeAsync(450);

      const text = plainTextToTiptapDoc(latestDraft.text);
      saveDraft(draftKey, { text, attachments: [] }, { silent: true });
      publishHostDraft({ sessionKey, op, draft: latestDraft, revision: 3, updatedAt: latestDraft.updatedAt });
      finishWrite({ applied: true, draft: sentDraft, revision: 2 });
      await vi.advanceTimersByTimeAsync(450);
      markRemoteDraftDeviceReconnected(deviceId);
      await vi.advanceTimersByTimeAsync(0);

      expect(getDraft(draftKey)?.text).toEqual(text);
      expect(invoke.mock.calls.filter(([, channel]) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([
        [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ op: 'setText', text: sentDraft.text })]],
      ]);
      const persisted = readPersistedRemoteComposerDrafts('owner:loop-owner:');
      expect(persisted[0]?.snapshot).toMatchObject({ text, revision: 3 });
      expect(persisted[0]?.snapshot.dirtyText).toBeUndefined();
      stopWatching();
    },
  );

  it.each([
    { outcome: 'different host text', matchingHostText: false },
    { outcome: 'same text already on the host', matchingHostText: true },
  ])('reconciles retyped text after a rejected clear ($outcome)', async ({ matchingHostText }) => {
    const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
    const initialDraft = { sessionKey, text: 'retyped text', attachments: [], revision: 1, updatedAt: 1000 };
    const hostDraft = {
      ...initialDraft,
      text: matchingHostText ? initialDraft.text : 'later host edit',
      revision: 2,
      updatedAt: 2000,
    };
    let finishClear!: (result: unknown) => void;
    const invoke = vi.fn()
      .mockResolvedValueOnce({ sessionKey, draft: initialDraft, revision: 1 })
      .mockImplementationOnce(() => new Promise((resolve) => { finishClear = resolve; }))
      .mockResolvedValueOnce({ applied: true, draft: null, revision: 3 });
    const { stopWatching } = await watchMockDraftHost(invoke);
    clearDraftAndNotify(draftKey);
    const text = plainTextToTiptapDoc(initialDraft.text);
    saveDraft(draftKey, { text, attachments: [] }, { silent: true });
    if (matchingHostText) await vi.advanceTimersByTimeAsync(450);
    finishClear({ applied: false, draft: hostDraft, revision: 2 });
    await vi.advanceTimersByTimeAsync(0);

    expect(getDraft(draftKey)?.text).toEqual(text);
    await vi.advanceTimersByTimeAsync(450);
    const writes = invoke.mock.calls.filter(([, channel, args]) =>
      channel === COMPOSER_DRAFT_MUTATE_CHANNEL && args[0].op === 'setText',
    );
    expect(writes).toEqual(matchingHostText ? [] : [
      [deviceId, COMPOSER_DRAFT_MUTATE_CHANNEL, [
        expect.objectContaining({ op: 'setText', text: initialDraft.text, baseRevision: 2 }),
      ]],
    ]);
    stopWatching();
  });
});
