// @vitest-environment jsdom
import { act, createElement, useEffect, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AppStateStatus } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const bgWorkEnd = vi.fn();
  const legacyUploadCancel = vi.fn(async () => undefined);
  return {
    auth: {
      user: { id: 'owner' },
      accountGeneration: 1,
      apiFetch: vi.fn(),
      getAccessToken: vi.fn(async () => 'fixture'),
    },
    link: {
      status: 'offline',
      connectionEpoch: 1,
      presenceVersion: 1,
      invoke: vi.fn(),
      openLink: vi.fn(),
      getPresenceAvailability: (): boolean => false,
      onRemoteResourceChanged: () => () => {},
      subscribe: vi.fn(),
      unsubscribe: vi.fn(),
    },
    legacy: {
      items: [] as unknown[],
      loading: false,
      refreshing: false,
      error: null as string | null,
      isOnline: vi.fn(() => false),
      refresh: vi.fn(),
    },
    disk: new Map<string, string>(),
    history: new Map<string, string>(),
    appState: 'active' as AppStateStatus,
    foreground: new Set<(state: AppStateStatus) => void>(),
    bgWorkEnd,
    bgWorkBegin: vi.fn(async (maxMs: number) => ({ budgetMs: maxMs, end: bgWorkEnd })),
    legacyUploadCancel,
    legacyUploadTask: vi.fn((..._args: unknown[]) => ({
      uploadAsync: () => new Promise<null>(() => undefined),
      cancelAsync: legacyUploadCancel,
    })),
  };
});

vi.mock('@/notifications/backgroundWork', () => ({
  beginBackgroundWork: (maxMs: number) => h.bgWorkBegin(maxMs),
}));
vi.mock('@/session/historyDiskStoreExpo', () => ({
  createHistoryDiskIO: () => ({
    read: async (key: string) => h.history.get(key) ?? null,
    write: async (key: string, value: string) => { h.history.set(key, value); },
    remove: async (key: string) => { h.history.delete(key); },
    files: async () => [...h.history.keys()],
  }),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => h.disk.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { h.disk.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { h.disk.delete(key); }),
    getAllKeys: vi.fn(async () => [...h.disk.keys()]),
    multiRemove: vi.fn(async (keys: string[]) => { keys.forEach(key => h.disk.delete(key)); }),
  },
}));
vi.mock('@/session/mobileDurableOutbox', async () => {
  const { createDurableOutbox } = await import('@/session/durableOutbox');
  const { default: storage } = await import('@react-native-async-storage/async-storage');
  return { mobileDurableOutbox: createDurableOutbox(storage) };
});
vi.mock('expo-crypto', () => ({ randomUUID: () => 'fixture-operation-id' }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('expo-file-system', () => ({ Directory: class {} }));
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///fixtures/',
  deleteAsync: vi.fn(async () => undefined),
  makeDirectoryAsync: vi.fn(async () => undefined),
  copyAsync: vi.fn(async () => undefined),
  getInfoAsync: async () => ({ exists: true, isDirectory: false, size: 90_000_000 }),
  FileSystemSessionType: { FOREGROUND: 1 },
  FileSystemUploadType: { BINARY_CONTENT: 0 },
  createUploadTask: (...args: unknown[]) => h.legacyUploadTask(...args),
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppRegistry: {},
  AppState: {
    get currentState() { return h.appState; },
    addEventListener: (_: string, fn: (state: AppStateStatus) => void) => {
      h.foreground.add(fn);
      return { remove: () => h.foreground.delete(fn) };
    },
  },
}));
vi.mock('expo-router', () => ({
  useIsFocused: () => true,
  useFocusEffect: (fn: () => void | (() => void)) => {
    useEffect(() => fn(), [fn]);
  },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
vi.mock('@/i18n', () => ({
  default: { t: (key: string) => key },
  i18n: { t: (key: string) => key },
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/config/env', async importOriginal => ({
  ...await importOriginal<typeof import('@/config/env')>(),
  BUILD_AUTH_REGION: 'global',
  getActiveMobileSessionRealm: () => 'global',
  getMobileEndpointForRealm: () => 'https://chat.example.invalid',
  loadMobileEndpointsForRealm: vi.fn(),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => h.link }));
vi.mock('@/device-link/revokedDevicesStore', async importOriginal => ({
  ...await importOriginal<typeof import('@/device-link/revokedDevicesStore')>(),
  useRevokedDevices: () => new Set<string>(),
}));
vi.mock('@/session/useRemoteResourceList', () => ({ useRemoteResourceList: () => h.legacy }));
vi.mock('@/device-link/remoteStatus', () => ({ formatRemoteError: String }));

import '@/session/mobileAttachmentUpload';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { peekChatMessages } from '@/chat/chatMessageCache';
import { enqueueChatMessage } from '@/chat/chatOutbox';
import { CHAT_BACKGROUND_SEND_BUDGET_MS, useChatOutboxDelivery } from '@/chat/useChatOutboxDelivery';
import { clearRemoteResourceCache } from '@/device-link/remoteResourceCache';
import { resetAppForegroundStateForTests } from '@/platform/appForegroundState';
import { mobileDurableOutbox } from '@/session/mobileDurableOutbox';
import {
  configureNativeBackgroundUploadRuntime,
  type NativeBackgroundUploadModule,
  type NativeBackgroundUploadOutcome,
  type NativeBackgroundUploadProgressEvent,
  type NativeBackgroundUploadQueryResult,
  type NativeBackgroundUploadStartOptions,
} from '@/session/nativeBackgroundUpload';
import { endOutboxBackgroundSend } from '@/session/outboxBackgroundSend';
import { clearHistoryDisk } from '@/session/remoteHistoryDiskCache';
import { buildOutboxItem } from '@/session/sessionOutbox';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roomId = '00000000-0000-4000-8000-000000000001';
const selfId = '00000000-0000-4000-8000-000000000002';
const mediaId = '00000000-0000-4000-8000-0000000000aa';
const room = {
  id: roomId,
  name: 'Discussion',
  kind: 'group',
  state: 'joined',
  revision: 1,
  archived: false,
  created_at: '2026-10-01',
  updated_at: '2026-10-09',
  response_mode: 'all',
  speaking_mode: 'auto',
};

let root: Root | undefined;

async function render(Component: () => ReactElement | null) {
  root ??= createRoot(document.createElement('div'));
  await act(async () => {
    root!.render(createElement(Component));
  });
}

async function setAppState(state: AppStateStatus) {
  h.appState = state;
  await act(async () => {
    h.foreground.forEach(fn => fn(state));
  });
}

async function enqueueLargeAttachment(account: string, clientId: string) {
  await enqueueChatMessage(
    mobileDurableOutbox,
    account,
    roomId,
    { clientId, text: '', mentions: { all: false, botIds: [] } },
    0,
    undefined,
    undefined,
    {
      item: buildOutboxItem({
        clientId,
        sessionId: roomId,
        text: '',
        permissionModeAtSend: 'default',
        readyAttachments: [],
        claimedUploads: [{ localId: 'picked', failed: false, kind: 'image', name: 'large.jpg' }],
      }),
      uploads: [{
        name: 'large.jpg',
        mimeType: 'image/jpeg',
        size: 90_000_000,
        slot: 0,
        fileName: 'slot-0.jpg',
        kind: 'image',
      }],
    },
  );
}

beforeEach(async () => {
  h.appState = 'active';
  resetAppForegroundStateForTests();
  setMobileAuthOwner(null);
  peekChatMessages(roomId);
  await clearHistoryDisk();
  await clearRemoteResourceCache();
  h.auth.user.id = 'owner';
  await mobileDurableOutbox.activate('');
  h.disk.clear();
  h.history.clear();
  setMobileAuthOwner('owner');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  vi.clearAllMocks();
  h.foreground.clear();
  h.auth.accountGeneration = 1;
  h.legacy.items = [];
  h.legacy.isOnline.mockReturnValue(false);
  configureNativeBackgroundUploadRuntime({ platform: 'unknown', native: null });
  vi.stubGlobal('WebSocket', class { close() {} });
  h.auth.apiFetch.mockImplementation(async (path: string, options?: { method?: string; body?: { content?: unknown }; assertCurrent?: () => void }) => {
    options?.assertCurrent?.();
    if (path.startsWith('/v1/conversations?')) return [room];
    if (path === '/v1/me') return { actor: { id: selfId, kind: 'human' } };
    if (path.startsWith('/v1/changes?')) return { head: '1', cursor: '1', changes: [], hasMore: false };
    if (path.endsWith('/members')) {
      return [{ id: selfId, kind: 'human', state: 'joined', name: 'Me', ownerActorId: selfId, ownerName: '', role: 'member', avatar: null }];
    }
    if (path.endsWith('/snapshot')) {
      return {
        room,
        members: [{ id: selfId, kind: 'human', state: 'joined', name: 'Me', ownerActorId: selfId, ownerName: '', role: 'member', avatar: null }],
        messages: [],
        cursor: '1',
      };
    }
    if (path.endsWith('/executions') || path.includes('/execution-failures?') || path.endsWith('/plans')) return [];
    if (path.endsWith('/media')) return { id: mediaId, uploadUrl: 'https://upload.example.invalid/signed' };
    if (path.endsWith('/complete')) return {};
    if (path.endsWith('/messages') && options?.method === 'POST') {
      return {
        id: selfId,
        seq: '2',
        authorId: selfId,
        author: { kind: 'human', name: 'Me' },
        content: options.body?.content ?? [],
        createdAt: '2026-11-26T01:01:00Z',
        deleted: false,
        threadRootId: null,
      };
    }
    if (path.includes('/messages?')) {
      return [{
        id: selfId,
        seq: '2',
        authorId: selfId,
        author: { kind: 'human', name: 'Me' },
        content: [],
        createdAt: '2026-11-26T01:01:00Z',
        deleted: false,
        threadRootId: null,
      }];
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.useFakeTimers();
});

afterEach(async () => {
  for (const row of mobileDurableOutbox.getSnapshot()) {
    endOutboxBackgroundSend(row);
  }
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = undefined;
  }
  h.appState = 'active';
  resetAppForegroundStateForTests();
  configureNativeBackgroundUploadRuntime({ platform: 'unknown', native: null });
  vi.useRealTimers();
});

describe('useChatOutboxDelivery native background upload budget', () => {
  it.each([
    { label: 'backgrounded at 3s with 40s upload', leaveAtSeconds: 3, uploadSeconds: 40 },
    { label: 'foreground with 40s upload', leaveAtSeconds: undefined, uploadSeconds: 40 },
    { label: 'backgrounded at 3s with 15s upload', leaveAtSeconds: 3, uploadSeconds: 15 },
    { label: 'backgrounded at 30s with 60s upload', leaveAtSeconds: 30, uploadSeconds: 60 },
  ])('completes a single native upload without cancelling ($label)', async ({ leaveAtSeconds, uploadSeconds }) => {
    const account = getMobileAuthOwner().accountKey;
    let onComplete: ((event: NativeBackgroundUploadOutcome) => void) | undefined;
    let onProgress: ((event: NativeBackgroundUploadProgressEvent) => void) | undefined;
    const active = new Map<string, {
      settle: (outcome: NativeBackgroundUploadOutcome) => void;
      timer: ReturnType<typeof setTimeout>;
    }>();
    const completed = new Map<string, NativeBackgroundUploadOutcome>();

    const startUpload = vi.fn((options: NativeBackgroundUploadStartOptions) => new Promise<NativeBackgroundUploadOutcome>(settle => {
      const began = Date.now();
      const timer = setTimeout(() => {
        active.delete(options.transferId);
        const outcome: NativeBackgroundUploadOutcome = { transferId: options.transferId, status: 200 };
        completed.set(options.transferId, outcome);
        onComplete?.(outcome);
        settle(outcome);
      }, uploadSeconds * 1000);
      active.set(options.transferId, { settle, timer });
      const tick = () => {
        if (!active.has(options.transferId)) return;
        const elapsedSeconds = Math.max(0, (Date.now() - began) / 1000);
        onProgress?.({
          transferId: options.transferId,
          totalBytesSent: Math.min(90_000_000, Math.floor((90_000_000 * elapsedSeconds) / uploadSeconds)),
          totalBytesExpectedToSend: 90_000_000,
        });
        setTimeout(tick, 1_000);
      };
      setTimeout(tick, 1_000);
    }));

    const cancelUpload = vi.fn(async (transferId: string) => {
      const task = active.get(transferId);
      if (!task) return;
      clearTimeout(task.timer);
      active.delete(transferId);
      task.settle({ transferId, status: 0, errorCode: 'UPLOAD_CANCELLED' });
    });

    function addListener(
      eventName: 'onUploadProgress',
      listener: (event: NativeBackgroundUploadProgressEvent) => void,
    ): { remove(): void };
    function addListener(
      eventName: 'onUploadComplete',
      listener: (event: NativeBackgroundUploadOutcome) => void,
    ): { remove(): void };
    function addListener(
      eventName: 'onUploadProgress' | 'onUploadComplete',
      listener:
        | ((event: NativeBackgroundUploadProgressEvent) => void)
        | ((event: NativeBackgroundUploadOutcome) => void),
    ): { remove(): void } {
      if (eventName === 'onUploadComplete') {
        onComplete = listener as (event: NativeBackgroundUploadOutcome) => void;
      } else if (eventName === 'onUploadProgress') {
        onProgress = listener as (event: NativeBackgroundUploadProgressEvent) => void;
      }
      return {
        remove() {
          if (eventName === 'onUploadComplete' && onComplete === listener) onComplete = undefined;
          if (eventName === 'onUploadProgress' && onProgress === listener) onProgress = undefined;
        },
      };
    }

    const nativeModule: NativeBackgroundUploadModule = {
      startUpload,
      cancelUpload,
      attachUpload: async () => null,
      acknowledgeUpload: async () => undefined,
      getUploadResult: async (transferId: string): Promise<NativeBackgroundUploadQueryResult> => {
        const done = completed.get(transferId);
        if (done) return { state: 'completed', ...done };
        return { state: active.has(transferId) ? 'active' : 'unknown', transferId };
      },
      addListener,
    };
    configureNativeBackgroundUploadRuntime({ platform: 'ios', native: nativeModule });

    const t0 = Date.now();
    let receivedAtSeconds: number | null = null;
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path: string, options?: { method?: string; body?: { content?: unknown }; assertCurrent?: () => void }) => {
      if (path.endsWith('/messages') && options?.method === 'POST') {
        receivedAtSeconds = Math.round((Date.now() - t0) / 1000);
      }
      return original(path, options);
    });

    function Bridge() {
      useChatOutboxDelivery(account);
      return null;
    }

    await render(Bridge);
    await act(async () => {
      await enqueueLargeAttachment(account, `upload-${uploadSeconds}-${leaveAtSeconds ?? 'fg'}`);
      await vi.advanceTimersByTimeAsync(1_000);
    });

    if (leaveAtSeconds !== undefined) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(leaveAtSeconds * 1_000 - 1_000);
      });
      await setAppState('background');
    }

    const remainingMs = Math.max(0, uploadSeconds * 1_000 - (Date.now() - t0));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(remainingMs);
    });

    expect(receivedAtSeconds).toBe(uploadSeconds);
    expect(startUpload).toHaveBeenCalledTimes(1);
    expect(cancelUpload).not.toHaveBeenCalled();
    expect(mobileDurableOutbox.getSnapshot()).toEqual([]);
  });

  it('still aborts a background send at 25s when there are no pending native uploads', async () => {
    const account = getMobileAuthOwner().accountKey;
    configureNativeBackgroundUploadRuntime({
      platform: 'ios',
      native: { startUpload: vi.fn() },
    });
    let postSignal: AbortSignal | undefined;
    const original = h.auth.apiFetch.getMockImplementation()!;
    h.auth.apiFetch.mockImplementation(async (path: string, options?: { method?: string; signal?: AbortSignal; assertCurrent?: () => void }) => {
      if (path.endsWith('/messages') && options?.method === 'POST') {
        postSignal = options.signal;
        return new Promise(() => undefined);
      }
      return original(path, options);
    });

    function Bridge() {
      useChatOutboxDelivery(account);
      return null;
    }

    await render(Bridge);
    await act(async () => {
      await enqueueChatMessage(
        mobileDurableOutbox,
        account,
        roomId,
        { clientId: 'plain-text-bg-timeout', text: 'hello', mentions: { all: false, botIds: [] } },
        0,
      );
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(postSignal).toBeDefined();
    expect(postSignal!.aborted).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await setAppState('background');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHAT_BACKGROUND_SEND_BUDGET_MS - 4_000);
    });
    expect(postSignal!.aborted).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(postSignal!.aborted).toBe(true);
  });

  it('still aborts a background attachment upload at 25s when native background upload is unsupported', async () => {
    const account = getMobileAuthOwner().accountKey;

    function Bridge() {
      useChatOutboxDelivery(account);
      return null;
    }

    await render(Bridge);
    await act(async () => {
      await enqueueLargeAttachment(account, 'non-native-bg-timeout');
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(h.legacyUploadTask).toHaveBeenCalledTimes(1);
    expect(h.legacyUploadCancel).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await setAppState('background');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHAT_BACKGROUND_SEND_BUDGET_MS - 4_000);
    });
    expect(h.legacyUploadCancel).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(h.legacyUploadCancel).toHaveBeenCalledTimes(1);
  });
});
