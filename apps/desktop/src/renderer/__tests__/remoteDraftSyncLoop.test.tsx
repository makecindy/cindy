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
import {
  plainTextToTiptapDoc,
  resetComposerDraftSyncForTest,
  saveDraft,
  setComposerDraftOwner,
  subscribeDraft,
  syncRemoteComposerDraft,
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
    { offlineAtPaste: false },
    { offlineAtPaste: true },
  ])('syncs an image without looping setText or re-notifying listeners (offline at paste: $offlineAtPaste)', async ({ offlineAtPaste }) => {
    const remoteListeners = new Set<(push: { deviceId: string; channel: string; payload: unknown }) => void>();
    let remoteRecord: ComposerDraftRecord | null = null;
    let nextRev = 1;
    const setTextCalls: string[] = [];
    let failAttachmentUpload = offlineAtPaste;
    let attachmentUploads = 0;

    const remoteInvoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          draft: remoteRecord,
          revision: remoteRecord?.revision ?? 0,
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
          if (failAttachmentUpload) throw new Error('Device offline');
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
    await act(async () => {
      await syncRemoteComposerDraft(deviceId, COMPOSER_DRAFT_NEW_SESSION_KEY);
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
    if (offlineAtPaste) {
      expect(composer.result.current.attachments[0]?.remoteMediaUrl).toBeUndefined();
      composer.unmount();
      failAttachmentUpload = false;
      composer = mountComposer();
    }

    for (let step = 0; step < 8; step += 1) {
      await act(async () => {
        vi.advanceTimersByTime(450);
        await Promise.resolve();
        await Promise.resolve();
      });
    }

    expect(composer.result.current.attachments[0]?.remoteMediaUrl).toBe(remoteMediaUrl);
    expect(attachmentUploads).toBe(offlineAtPaste ? 2 : 1);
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
    expect(attachmentUploads).toBe(offlineAtPaste ? 2 : 1);
    expect(draftEvents.mock.calls.length).toBe(eventsAfterImage);
    expect(renderCount).toBe(rendersAfterImage);

    unsubscribe();
  });
});
