// @vitest-environment jsdom
import React, { act, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  type ComposerDraftChangedEvent,
  type ComposerDraftRecord,
} from '@cindy/device-link';
import type { ResolvedSharePayload } from 'expo-sharing';

const hoisted = vi.hoisted(() => ({
  focused: true,
  auth: {
    isAuthenticated: true,
    user: { id: 'acct-1' },
    getAccessToken: async () => 'token',
  },
  storageMap: new Map<string, string>(),
  draftPushListeners: new Set<(deviceId: string, event: ComposerDraftChangedEvent) => void>(),
}));

vi.mock('expo-router', () => ({ useIsFocused: () => hoisted.focused }));
vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => hoisted.auth }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/session/pastedImageAttachment', () => ({ resolvePastedImageAsset: vi.fn() }));
vi.mock('expo-file-system/legacy', () => ({ deleteAsync: vi.fn() }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => hoisted.storageMap.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      hoisted.storageMap.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      hoisted.storageMap.delete(key);
    }),
  },
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  subscribeRemoteComposerDraftChanged: (
    listener: (deviceId: string, event: ComposerDraftChangedEvent) => void,
  ) => {
    hoisted.draftPushListeners.add(listener);
    return () => {
      hoisted.draftPushListeners.delete(listener);
    };
  },
}));

import { setMobileAuthOwner, __testing as ownerTesting } from '@/auth/authOwnerGeneration';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import {
  __resetIncomingShareForTest,
  selectIncomingShareDestination,
  stageIncomingShareBatch,
  useIncomingShareBatchForDestination,
} from '@/session/incomingShare';
import type { NewSessionDeviceOption, NewSessionDraft } from '@/session/newSession';
import {
  appendNewSessionSharedText,
  isNewSessionIncomingShareReady,
} from '@/session/newSessionForm';
import {
  readSyncedComposerDraftSync,
  resetSyncedComposerDraftStoreForTest,
  writeSyncedComposerDraft,
} from '@/session/syncedComposerDraftStore';
import type { RemoteSerializedAttachment } from '@/session/types';
import { useIncomingShareComposer } from '@/session/useIncomingShareComposer';
import {
  resetUseSyncedComposerDraftForTest,
  useSyncedComposerDraft,
  type UseSyncedComposerDraftResult,
} from '@/session/useSyncedComposerDraft';
import { newSessionDraft } from './fixtures/newSession';

const sharedLink: ResolvedSharePayload = {
  value: 'https://example.com/shared-article',
  shareType: 'url',
  contentUri: 'https://example.com/shared-article',
  contentType: 'website',
  contentMimeType: 'text/uri-list',
  originalName: 'shared-article',
  contentSize: null,
};

function createDeferred<T>() {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function emitDraftPush(deviceId: string, event: ComposerDraftChangedEvent) {
  for (const listener of hoisted.draftPushListeners) listener(deviceId, event);
}

interface HarnessProps {
  initialDeviceId: string;
  externalDeviceId?: string;
  connected?: boolean;
  paused?: boolean;
  invoke: RemoteInvoke;
  onTextChange: (text: string) => void;
  onDeviceChange?: (deviceId: string) => void;
  onHydratedChange?: (hydrated: boolean) => void;
}

function NewSessionShareDraftHarness({
  initialDeviceId,
  externalDeviceId,
  connected = true,
  paused = false,
  invoke,
  onTextChange,
  onDeviceChange,
  onHydratedChange,
}: HarnessProps) {
  const [selectedDeviceId, setSelectedDeviceId] = useState(initialDeviceId);
  const effectiveDeviceId = externalDeviceId ?? selectedDeviceId;
  const [, setDraft] = useState<NewSessionDraft>(() => newSessionDraft());
  const firstMessageRef = useRef('');
  const creatingRef = useRef(false);
  const attachmentsRef = useRef<RemoteSerializedAttachment[]>([]);
  const voiceDictionaryLearningTrackerRef = useRef<{ inspectDraft(text: string): void } | null>(null);
  const syncedComposerDraftRef = useRef<UseSyncedComposerDraftResult | null>(null);
  const incomingShareBatch = useIncomingShareBatchForDestination('new');

  const setFirstMessage = useCallback((next: string) => {
    firstMessageRef.current = next;
    onTextChange(next);
  }, [onTextChange]);

  const selectDevice = useCallback((option: NewSessionDeviceOption) => {
    setSelectedDeviceId(option.deviceId);
    onDeviceChange?.(option.deviceId);
  }, [onDeviceChange]);

  const prevSyncedDeviceIdRef = useRef('');
  useEffect(() => {
    const prev = prevSyncedDeviceIdRef.current;
    prevSyncedDeviceIdRef.current = effectiveDeviceId;
    if (!prev || !effectiveDeviceId || prev === effectiveDeviceId || paused) return;
    firstMessageRef.current = '';
    onTextChange('');
    attachmentsRef.current = [];
  }, [effectiveDeviceId, paused, onTextChange]);

  const syncedComposerDraft = useSyncedComposerDraft({
    localDeviceId: 'phone-1',
    deviceId: effectiveDeviceId || undefined,
    sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
    invoke,
    connected: connected && Boolean(effectiveDeviceId),
    paused,
    getCurrentText: () => firstMessageRef.current,
    getCurrentAttachments: () => attachmentsRef.current,
    onApplyRemoteText: (text) => {
      firstMessageRef.current = text;
      onTextChange(text);
    },
    onApplyRemoteAttachments: (next) => {
      attachmentsRef.current = next;
    },
    onRemoteCleared: () => {
      firstMessageRef.current = '';
      onTextChange('');
      attachmentsRef.current = [];
    },
  });
  syncedComposerDraftRef.current = syncedComposerDraft;
  onHydratedChange?.(syncedComposerDraft.hydrated);

  useIncomingShareComposer({
    destination: 'new',
    ready: isNewSessionIncomingShareReady({
      focused: hoisted.focused,
      preferencesLoaded: true,
      creating: false,
      selectedDeviceId: effectiveDeviceId,
      targetDeviceId: incomingShareBatch?.newSessionDevice?.deviceId,
      deviceSettled: Boolean(effectiveDeviceId),
      draftSyncPaused: paused,
      draftHydrated: syncedComposerDraft.hydrated,
    }),
    deviceSelection: { selectedId: effectiveDeviceId, select: selectDevice },
    appendText: (text) => appendNewSessionSharedText({
      firstMessageRef,
      creatingRef,
      editRecoveredDraft: () => undefined,
      voiceDictionaryLearningTrackerRef,
      setFirstMessage,
      syncFirstMessage: (value) => syncedComposerDraftRef.current?.syncText(value, { immediate: true }),
      setDraft,
    }, text),
    attachmentCount: 0,
    enqueueUploads: vi.fn(),
    getPendingUploadCount: () => 0,
    onError: vi.fn(),
  });

  return null;
}

describe('new session incoming share draft persistence', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    vi.useFakeTimers();
    hoisted.focused = true;
    hoisted.storageMap.clear();
    hoisted.draftPushListeners.clear();
    ownerTesting.reset();
    setMobileAuthOwner('acct-1', 'global');
    __resetIncomingShareForTest();
    resetSyncedComposerDraftStoreForTest();
    resetUseSyncedComposerDraftForTest();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    __resetIncomingShareForTest();
    resetSyncedComposerDraftStoreForTest();
    resetUseSyncedComposerDraftForTest();
    vi.useRealTimers();
  });

  it('keeps shared text and merges with target computer draft when switching from computer A to computer B', async () => {
    let latestText = '';
    let latestDevice = 'computer-a';
    const computerBGet = createDeferred<{
      sessionKey: string;
      draft: ComposerDraftRecord | null;
      revision: number;
    }>();
    const invoke = vi.fn(async (deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        if (deviceId === 'computer-a') {
          return {
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            revision: 1,
            draft: {
              sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
              text: 'Computer A old draft',
              attachments: [],
              revision: 1,
              updatedAt: 500,
              sourceDeviceId: 'desktop-a',
            },
          };
        }
        return computerBGet.promise;
      }
      return { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, applied: true, revision: 3, draft: null };
    }) as unknown as RemoteInvoke;

    await act(async () => {
      root.render(
        <NewSessionShareDraftHarness
          initialDeviceId="computer-a"
          invoke={invoke}
          onTextChange={(value) => { latestText = value; }}
          onDeviceChange={(deviceId) => { latestDevice = deviceId; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestText).toBe('Computer A old draft');

    const ack = vi.fn();
    const batch = stageIncomingShareBatch([sharedLink], ack, 'switch-b')!;
    await act(async () => {
      selectIncomingShareDestination(batch.id, 'new', { deviceId: 'computer-b', name: 'Computer B' });
      await Promise.resolve();
    });

    expect(latestDevice).toBe('computer-b');
    expect(ack).not.toHaveBeenCalled();
    expect(latestText).toBe('');

    await act(async () => {
      computerBGet.resolve({
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        revision: 2,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'Computer B draft',
          attachments: [],
          revision: 2,
          updatedAt: 900,
          sourceDeviceId: 'desktop-b',
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ack).toHaveBeenCalledOnce();
    expect(latestText).toBe(`Computer B draft\n\n${sharedLink.value}`);
    const cachedB = readSyncedComposerDraftSync('computer-b', COMPOSER_DRAFT_NEW_SESSION_KEY);
    expect(cachedB?.text).toBe(`Computer B draft\n\n${sharedLink.value}`);
    expect(cachedB?.dirtyText).toBe(true);
  });

  it('waits for initial remote draft hydration, appends shared text, and resists stale remote overwrites', async () => {
    let latestText = '';
    const getDeferred = createDeferred<{
      sessionKey: string;
      draft: ComposerDraftRecord | null;
      revision: number;
    }>();
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) return getDeferred.promise;
      return { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, applied: true, revision: 4, draft: null };
    }) as unknown as RemoteInvoke;

    const ack = vi.fn();
    const batch = stageIncomingShareBatch([sharedLink], ack, 'hydrate-old-draft')!;
    selectIncomingShareDestination(batch.id, 'new', { deviceId: 'computer-a', name: 'Computer A' });

    await act(async () => {
      root.render(
        <NewSessionShareDraftHarness
          initialDeviceId="computer-a"
          invoke={invoke}
          onTextChange={(value) => { latestText = value; }}
        />,
      );
      await Promise.resolve();
    });

    expect(ack).not.toHaveBeenCalled();
    expect(latestText).toBe('');

    await act(async () => {
      getDeferred.resolve({
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        revision: 3,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'Existing host draft',
          attachments: [],
          revision: 3,
          updatedAt: 1000,
          sourceDeviceId: 'desktop-a',
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ack).toHaveBeenCalledOnce();
    expect(latestText).toBe(`Existing host draft\n\n${sharedLink.value}`);

    await act(async () => {
      emitDraftPush('computer-a', {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'setText',
        revision: 4,
        updatedAt: 1100,
        sourceDeviceId: 'desktop-a',
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'Late old remote draft',
          attachments: [],
          revision: 4,
          updatedAt: 1100,
          sourceDeviceId: 'desktop-a',
        },
      });
      await Promise.resolve();
    });

    expect(latestText).toBe(`Existing host draft\n\n${sharedLink.value}`);
  });

  it('persists shared text immediately across leave and cold remount without typing', async () => {
    let latestText = '';
    let hostText = 'Saved draft';
    let revision = 2;
    const invoke = vi.fn(async (_deviceId: string, channel: string, args?: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          revision,
          draft: {
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            text: hostText,
            attachments: [],
            revision,
            updatedAt: 1000,
            sourceDeviceId: 'desktop-a',
          },
        };
      }
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mutation = args?.[0] as { op?: string; text?: string } | undefined;
        if (mutation?.op === 'setText') {
          hostText = mutation.text ?? '';
          revision += 1;
          return {
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            applied: true,
            revision,
            draft: {
              sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
              text: hostText,
              attachments: [],
              revision,
              updatedAt: 2000,
              sourceDeviceId: 'phone-1',
            },
          };
        }
      }
      return { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, applied: true, revision, draft: null };
    }) as unknown as RemoteInvoke;

    const batch = stageIncomingShareBatch([sharedLink], vi.fn(), 'persist-unmount')!;
    selectIncomingShareDestination(batch.id, 'new', { deviceId: 'computer-a', name: 'Computer A' });

    await act(async () => {
      root.render(
        <NewSessionShareDraftHarness
          initialDeviceId="computer-a"
          invoke={invoke}
          onTextChange={(value) => { latestText = value; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latestText).toBe(`Saved draft\n\n${sharedLink.value}`);

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });

    resetSyncedComposerDraftStoreForTest();
    resetUseSyncedComposerDraftForTest();
    latestText = '';
    root = createRoot(container);

    await act(async () => {
      root.render(
        <NewSessionShareDraftHarness
          initialDeviceId="computer-a"
          connected={false}
          invoke={invoke}
          onTextChange={(value) => { latestText = value; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latestText).toBe(`Saved draft\n\n${sharedLink.value}`);
  });

  it('consumes and persists shared text when target computer is offline or remote draft fetch fails', async () => {
    let latestText = '';
    writeSyncedComposerDraft(
      'computer-offline',
      COMPOSER_DRAFT_NEW_SESSION_KEY,
      {
        deviceId: 'computer-offline',
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: 'Local offline draft',
        attachments: [],
        revision: 1,
        updatedAt: 500,
      },
      { immediate: true },
    );

    const invokeOffline = vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as RemoteInvoke;
    const offlineAck = vi.fn();
    const offlineBatch = stageIncomingShareBatch([sharedLink], offlineAck, 'offline-share')!;
    selectIncomingShareDestination(offlineBatch.id, 'new', {
      deviceId: 'computer-offline',
      name: 'Offline Computer',
    });

    await act(async () => {
      root.render(
        <NewSessionShareDraftHarness
          initialDeviceId="computer-offline"
          connected={false}
          invoke={invokeOffline}
          onTextChange={(value) => { latestText = value; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(offlineAck).toHaveBeenCalledOnce();
    expect(latestText).toBe(`Local offline draft\n\n${sharedLink.value}`);
    expect(readSyncedComposerDraftSync('computer-offline', COMPOSER_DRAFT_NEW_SESSION_KEY)?.dirtyText).toBe(true);

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });

    latestText = '';
    root = createRoot(container);
    const invokeFailing = vi.fn(async () => {
      throw new Error('request timed out');
    }) as unknown as RemoteInvoke;
    const failAck = vi.fn();
    const failBatch = stageIncomingShareBatch([sharedLink], failAck, 'failed-get-share')!;
    selectIncomingShareDestination(failBatch.id, 'new', {
      deviceId: 'computer-timeout',
      name: 'Timeout Computer',
    });

    await act(async () => {
      root.render(
        <NewSessionShareDraftHarness
          initialDeviceId="computer-timeout"
          connected={true}
          invoke={invokeFailing}
          onTextChange={(value) => { latestText = value; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(failAck).toHaveBeenCalledOnce();
    expect(latestText).toBe(sharedLink.value);
    expect(readSyncedComposerDraftSync('computer-timeout', COMPOSER_DRAFT_NEW_SESSION_KEY)?.dirtyText).toBe(true);
  });

  it('does not reuse stale hydration state when switching A -> B -> A before B finishes hydrating', async () => {
    let latestText = '';
    const getA2 = createDeferred<{
      sessionKey: string;
      draft: ComposerDraftRecord | null;
      revision: number;
    }>();
    const getB = createDeferred<{
      sessionKey: string;
      draft: ComposerDraftRecord | null;
      revision: number;
    }>();
    let getACalls = 0;
    const invoke = vi.fn(async (deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        if (deviceId === 'computer-a') {
          getACalls += 1;
          if (getACalls === 1) {
            return { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, revision: 1, draft: null };
          }
          return getA2.promise;
        }
        return getB.promise;
      }
      return { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, applied: true, revision: 5, draft: null };
    }) as unknown as RemoteInvoke;

    await act(async () => {
      root.render(
        <NewSessionShareDraftHarness
          initialDeviceId="computer-a"
          externalDeviceId="computer-a"
          invoke={invoke}
          onTextChange={(value) => { latestText = value; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      root.render(
        <NewSessionShareDraftHarness
          initialDeviceId="computer-a"
          externalDeviceId="computer-b"
          invoke={invoke}
          onTextChange={(value) => { latestText = value; }}
        />,
      );
      await Promise.resolve();
    });

    const ack = vi.fn();
    const batch = stageIncomingShareBatch([sharedLink], ack, 'aba-share')!;

    await act(async () => {
      selectIncomingShareDestination(batch.id, 'new', { deviceId: 'computer-a', name: 'Computer A' });
      root.render(
        <NewSessionShareDraftHarness
          initialDeviceId="computer-a"
          externalDeviceId="computer-a"
          invoke={invoke}
          onTextChange={(value) => { latestText = value; }}
        />,
      );
      await Promise.resolve();
    });

    expect(ack).not.toHaveBeenCalled();

    await act(async () => {
      getA2.resolve({
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        revision: 4,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'Updated A draft',
          attachments: [],
          revision: 4,
          updatedAt: 1500,
          sourceDeviceId: 'desktop-a',
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ack).toHaveBeenCalledOnce();
    expect(latestText).toBe(`Updated A draft\n\n${sharedLink.value}`);
  });

  it('wires useIncomingShareComposer after device-switch clear and draft hydration with syncFirstMessage in new.tsx', () => {
    const source = readFileSync(resolve(process.cwd(), 'app/sessions/new.tsx'), 'utf8');
    const clearIndex = source.indexOf('const prevSyncedDeviceIdRef = useRef');
    const syncedDraftIndex = source.indexOf('const syncedComposerDraft = useSyncedComposerDraft');
    const shareIndex = source.indexOf('useIncomingShareComposer({');
    expect(clearIndex).toBeGreaterThan(-1);
    expect(syncedDraftIndex).toBeGreaterThan(clearIndex);
    expect(shareIndex).toBeGreaterThan(syncedDraftIndex);

    const shareBlock = source.slice(shareIndex, shareIndex + 900);
    expect(shareBlock).toContain('isNewSessionIncomingShareReady');
    expect(shareBlock).toContain('draftHydrated: syncedComposerDraft.hydrated');
    expect(shareBlock).toContain('syncFirstMessage:');
    expect(shareBlock).toContain('syncText(value, { immediate: true })');
  });
});
