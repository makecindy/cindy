// @vitest-environment jsdom
import React, { act, useCallback, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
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
import { CONNECT_READY_TIMEOUT_MS } from '@/device-link/networkWaitBudgets';
import { MOBILE_MAX_ATTACHMENTS } from '@/session/attachments';
import {
  __resetIncomingShareForTest,
  selectIncomingShareDestination,
  stageIncomingShareBatch,
  useIncomingShareBatchForDestination,
} from '@/session/incomingShare';
import type { NewSessionDeviceOption, NewSessionDraft } from '@/session/newSession';
import {
  readSyncedComposerDraftSync,
  resetSyncedComposerDraftStoreForTest,
  writeSyncedComposerDraft,
} from '@/session/syncedComposerDraftStore';
import type { RemoteSerializedAttachment } from '@/session/types';
import { useNewSessionIncomingShareDraft } from '@/session/useNewSessionIncomingShareDraft';
import { resetUseSyncedComposerDraftForTest } from '@/session/useSyncedComposerDraft';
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

const sharedFile: ResolvedSharePayload = {
  value: 'file:///share/spec.pdf',
  shareType: 'file',
  contentUri: 'file:///share/spec.pdf',
  contentType: 'file',
  contentMimeType: 'application/pdf',
  originalName: 'spec.pdf',
  contentSize: 128,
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

interface HarnessControls {
  attemptCreate: () => string | null;
}

interface HarnessProps {
  initialDeviceId: string;
  externalDeviceId?: string;
  connected?: boolean;
  connecting?: boolean;
  paused?: boolean;
  attachmentCount?: number;
  invoke: RemoteInvoke;
  onTextChange: (text: string) => void;
  onDeviceChange?: (deviceId: string) => void;
  onHydratedChange?: (hydrated: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
  onErrorChange?: (message: string | null) => void;
  controlsRef?: { current: HarnessControls | null };
}

function NewSessionShareDraftHarness({
  initialDeviceId,
  externalDeviceId,
  connected = true,
  connecting = false,
  paused = false,
  attachmentCount,
  invoke,
  onTextChange,
  onDeviceChange,
  onHydratedChange,
  onPendingChange,
  onErrorChange,
  controlsRef,
}: HarnessProps) {
  const [selectedDeviceId, setSelectedDeviceId] = useState(initialDeviceId);
  const effectiveDeviceId = externalDeviceId ?? selectedDeviceId;
  const [, setDraft] = useState<NewSessionDraft>(() => newSessionDraft());
  const [creating, setCreating] = useState(false);
  const [attachments, setAttachments] = useState<RemoteSerializedAttachment[]>([]);
  const firstMessageRef = useRef('');
  const firstMessageSelectionRef = useRef({ start: 0, end: 0 });
  const creatingRef = useRef(false);
  const attachmentsRef = useRef<RemoteSerializedAttachment[]>([]);
  const voiceDictionaryLearningTrackerRef = useRef<{ inspectDraft(text: string): void } | null>(null);
  const incomingShareBatch = useIncomingShareBatchForDestination('new');

  const setFirstMessage = useCallback((next: string) => {
    firstMessageRef.current = next;
    onTextChange(next);
  }, [onTextChange]);

  const setFirstMessageAndSelection = useCallback((next: string) => {
    firstMessageRef.current = next;
    onTextChange(next);
  }, [onTextChange]);

  const selectDevice = useCallback((option: NewSessionDeviceOption) => {
    setSelectedDeviceId(option.deviceId);
    onDeviceChange?.(option.deviceId);
  }, [onDeviceChange]);

  const { syncedComposerDraft, incomingSharePending } = useNewSessionIncomingShareDraft({
    localDeviceId: 'phone-1',
    selectedDeviceId: effectiveDeviceId,
    invoke,
    connected: connected && Boolean(effectiveDeviceId),
    connecting: connecting && Boolean(effectiveDeviceId),
    paused,
    focused: hoisted.focused,
    preferencesLoaded: true,
    creating,
    creatingRef,
    incomingShareBatch,
    deviceSettled: Boolean(effectiveDeviceId),
    selectDevice,
    firstMessageRef,
    firstMessageSelectionRef,
    setFirstMessage,
    setFirstMessageAndSelection,
    attachmentsRef,
    attachmentCount: attachmentCount ?? attachments.length,
    setAttachments,
    setAttachmentPreviews: () => undefined,
    setMediaAssetAttachments: () => undefined,
    editRecoveredDraft: () => undefined,
    voiceDictionaryLearningTrackerRef,
    setDraft,
    enqueueUploads: vi.fn(),
    getPendingUploadCount: () => 0,
    onAttachmentError: (message) => {
      onErrorChange?.(message);
    },
  });

  const incomingSharePendingRef = useRef(incomingSharePending);
  incomingSharePendingRef.current = incomingSharePending;

  onHydratedChange?.(syncedComposerDraft.hydrated);
  onPendingChange?.(incomingSharePending);

  if (controlsRef) {
    controlsRef.current = {
      attemptCreate: () => {
        if (creatingRef.current || incomingSharePendingRef.current) return null;
        creatingRef.current = true;
        setCreating(true);
        return firstMessageRef.current;
      },
    };
  }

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
    let latestPending = false;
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
          onPendingChange={(pending) => { latestPending = pending; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestText).toBe('Computer A old draft');
    expect(latestPending).toBe(false);

    const ack = vi.fn();
    const batch = stageIncomingShareBatch([sharedLink], ack, 'switch-b')!;
    await act(async () => {
      selectIncomingShareDestination(batch.id, 'new', { deviceId: 'computer-b', name: 'Computer B' });
      await Promise.resolve();
    });

    expect(latestDevice).toBe('computer-b');
    expect(latestPending).toBe(true);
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
    expect(latestPending).toBe(false);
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

  it('blocks session creation while a cached draft is visible and the pending share awaits slow remote hydration', async () => {
    let latestText = '';
    let latestPending = false;
    const controlsRef: { current: HarnessControls | null } = { current: null };

    writeSyncedComposerDraft(
      'computer-cached',
      COMPOSER_DRAFT_NEW_SESSION_KEY,
      {
        deviceId: 'computer-cached',
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        text: 'Cached draft visible immediately',
        attachments: [],
        revision: 2,
        updatedAt: 800,
      },
      { immediate: true },
    );

    const slowRemoteGet = createDeferred<{
      sessionKey: string;
      draft: ComposerDraftRecord | null;
      revision: number;
    }>();
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) return slowRemoteGet.promise;
      return { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, applied: true, revision: 3, draft: null };
    }) as unknown as RemoteInvoke;

    const ack = vi.fn();
    const batch = stageIncomingShareBatch([sharedLink], ack, 'slow-cached-share')!;
    selectIncomingShareDestination(batch.id, 'new', {
      deviceId: 'computer-cached',
      name: 'Cached Computer',
    });

    await act(async () => {
      root.render(
        <NewSessionShareDraftHarness
          initialDeviceId="computer-cached"
          invoke={invoke}
          onTextChange={(value) => { latestText = value; }}
          onPendingChange={(pending) => { latestPending = pending; }}
          controlsRef={controlsRef}
        />,
      );
      await Promise.resolve();
    });

    expect(latestText).toBe('Cached draft visible immediately');
    expect(latestPending).toBe(true);
    expect(ack).not.toHaveBeenCalled();

    let submittedBeforeHydration: string | null = null;
    await act(async () => {
      submittedBeforeHydration = controlsRef.current?.attemptCreate() ?? null;
    });
    expect(submittedBeforeHydration).toBeNull();

    await act(async () => {
      slowRemoteGet.resolve({
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        revision: 2,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'Cached draft visible immediately',
          attachments: [],
          revision: 2,
          updatedAt: 800,
          sourceDeviceId: 'desktop-cached',
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ack).toHaveBeenCalledOnce();
    expect(latestPending).toBe(false);
    expect(latestText).toBe(`Cached draft visible immediately\n\n${sharedLink.value}`);

    let submittedAfterHydration: string | null = null;
    await act(async () => {
      submittedAfterHydration = controlsRef.current?.attemptCreate() ?? null;
    });
    expect(submittedAfterHydration).toBe(`Cached draft visible immediately\n\n${sharedLink.value}`);
  });

  it('releases the pending create gate if share consumption is rejected by attachment limits', async () => {
    let latestPending = false;
    let latestError: string | null = null;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, revision: 1, draft: null };
      }
      return { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, applied: true, revision: 2, draft: null };
    }) as unknown as RemoteInvoke;

    const ack = vi.fn();
    const batch = stageIncomingShareBatch([sharedFile], ack, 'overflow-share')!;
    selectIncomingShareDestination(batch.id, 'new', { deviceId: 'computer-a', name: 'Computer A' });

    await act(async () => {
      root.render(
        <NewSessionShareDraftHarness
          initialDeviceId="computer-a"
          attachmentCount={MOBILE_MAX_ATTACHMENTS}
          invoke={invoke}
          onTextChange={() => undefined}
          onPendingChange={(pending) => { latestPending = pending; }}
          onErrorChange={(message) => { latestError = message; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ack).not.toHaveBeenCalled();
    expect(latestError).toBe('composer.upload.maxAttachments');
    expect(latestPending).toBe(false);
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

  it('waits while the relay is connecting before consuming a share so the host draft is fetched and merged instead of overwritten', async () => {
    let latestText = '';
    let latestPending = false;
    const callOrder: string[] = [];
    const mutations: Array<{ op?: string; text?: string; baseRevision?: number }> = [];
    const getDeferred = createDeferred<{
      sessionKey: string;
      draft: ComposerDraftRecord | null;
      revision: number;
    }>();
    const invoke = vi.fn(async (_deviceId: string, channel: string, args?: unknown[]) => {
      callOrder.push(channel);
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) return getDeferred.promise;
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mut = args?.[0] as { op?: string; text?: string; baseRevision?: number } | undefined;
        if (mut) mutations.push({ op: mut.op, text: mut.text, baseRevision: mut.baseRevision });
        return {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          applied: true,
          revision: 4,
          draft: {
            sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
            text: mut?.text ?? '',
            attachments: [],
            revision: 4,
            updatedAt: 2000,
            sourceDeviceId: 'phone-1',
          },
        };
      }
      return { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, applied: true, revision: 4, draft: null };
    }) as unknown as RemoteInvoke;

    const ack = vi.fn();
    const batch = stageIncomingShareBatch([sharedLink], ack, 'connecting-share')!;
    selectIncomingShareDestination(batch.id, 'new', {
      deviceId: 'computer-connecting',
      name: 'Connecting Computer',
    });

    await act(async () => {
      root.render(
        <NewSessionShareDraftHarness
          initialDeviceId="computer-connecting"
          connected={false}
          connecting={true}
          invoke={invoke}
          onTextChange={(value) => { latestText = value; }}
          onPendingChange={(pending) => { latestPending = pending; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ack).not.toHaveBeenCalled();
    expect(latestPending).toBe(true);
    expect(latestText).toBe('');
    expect(callOrder).toEqual([]);

    await act(async () => {
      root.render(
        <NewSessionShareDraftHarness
          initialDeviceId="computer-connecting"
          connected={true}
          connecting={false}
          invoke={invoke}
          onTextChange={(value) => { latestText = value; }}
          onPendingChange={(pending) => { latestPending = pending; }}
        />,
      );
      await Promise.resolve();
    });

    expect(ack).not.toHaveBeenCalled();
    expect(latestPending).toBe(true);
    expect(callOrder).toEqual([COMPOSER_DRAFT_GET_CHANNEL]);

    await act(async () => {
      getDeferred.resolve({
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        revision: 3,
        draft: {
          sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
          text: 'Existing computer draft',
          attachments: [],
          revision: 3,
          updatedAt: 1000,
          sourceDeviceId: 'desktop-connecting',
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ack).toHaveBeenCalledOnce();
    expect(latestPending).toBe(false);
    expect(latestText).toBe(`Existing computer draft\n\n${sharedLink.value}`);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(callOrder).toEqual([COMPOSER_DRAFT_GET_CHANNEL, COMPOSER_DRAFT_MUTATE_CHANNEL]);
    expect(mutations).toEqual([
      {
        op: 'setText',
        text: `Existing computer draft\n\n${sharedLink.value}`,
        baseRevision: 3,
      },
    ]);
  });

  it('falls back to consuming a share locally if connecting times out without reaching online', async () => {
    let latestText = '';
    let latestPending = false;
    const invoke = vi.fn(async () => ({
      sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      applied: true,
      revision: 1,
      draft: null,
    })) as unknown as RemoteInvoke;

    const ack = vi.fn();
    const batch = stageIncomingShareBatch([sharedLink], ack, 'connecting-timeout-share')!;
    selectIncomingShareDestination(batch.id, 'new', {
      deviceId: 'computer-stuck',
      name: 'Stuck Computer',
    });

    await act(async () => {
      root.render(
        <NewSessionShareDraftHarness
          initialDeviceId="computer-stuck"
          connected={false}
          connecting={true}
          invoke={invoke}
          onTextChange={(value) => { latestText = value; }}
          onPendingChange={(pending) => { latestPending = pending; }}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(ack).not.toHaveBeenCalled();
    expect(latestPending).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONNECT_READY_TIMEOUT_MS);
    });

    expect(ack).toHaveBeenCalledOnce();
    expect(latestPending).toBe(false);
    expect(latestText).toBe(sharedLink.value);
    expect(readSyncedComposerDraftSync('computer-stuck', COMPOSER_DRAFT_NEW_SESSION_KEY)?.dirtyText).toBe(true);
  });
});
