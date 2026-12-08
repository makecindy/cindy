// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  buildAttachmentOssRef,
  type ComposerDraftChangedEvent,
} from '@cindy/device-link';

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

import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  hasSyncedComposerDraft,
  hasSyncedComposerDraftSync,
  resetSyncedComposerDraftStoreForTest,
} from '@/session/syncedComposerDraftStore';
import {
  resetUseSyncedComposerDraftForTest,
  useSyncedComposerDraft,
  type UseSyncedComposerDraftOptions,
  type UseSyncedComposerDraftResult,
} from '@/session/useSyncedComposerDraft';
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
      invoke,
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
      invoke,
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
      invoke,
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
});
