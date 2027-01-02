// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HistoryViewPage, HistoryViewSnapshot } from '@cindy/maker-shared/message-window';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { cacheSessionMessages, clearCachedSessionMessages } from '@/session/mobileSessionMessageCache';
import { clearHistoryDisk, flushParkedHistoryDiskWrites, historyDiskAuthority, prefetchHistoryDiskIndex, writeHistoryDisk } from '@/session/remoteHistoryDiskCache';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { clearRemoteHistoryViews, getRemoteHistoryView, mountRemoteHistoryView } from '@/session/remoteHistoryViews';
import { forgetCachedSessionHistory, useCachedSessionHistory } from '@/session/useCachedSessionHistory';
import type { RemoteMessage, RemoteSession } from '@/session/types';

const state = vi.hoisted(() => ({
  userId: 'user-1',
  accountGeneration: 1,
  diskFiles: new Map<string, string>(),
  asyncStorage: new Map<string, string>(),
}));

vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({
    user: state.userId ? { id: state.userId } : null,
    accountGeneration: state.accountGeneration,
  }),
}));

vi.mock('@/session/historyDiskStoreExpo', () => ({
  createHistoryDiskIO: (dir = 'history-views-v1') => ({
    exists: async (name: string) => state.diskFiles.has(`${dir}/${name}`),
    files: async () => [...state.diskFiles.keys()]
      .filter(k => k.startsWith(`${dir}/`))
      .map(k => k.slice(dir.length + 1)),
    read: async (name: string) => state.diskFiles.get(`${dir}/${name}`) ?? null,
    write: async (name: string, text: string) => { state.diskFiles.set(`${dir}/${name}`, text); },
    remove: async (name: string) => { state.diskFiles.delete(`${dir}/${name}`); },
  }),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => state.asyncStorage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { state.asyncStorage.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { state.asyncStorage.delete(key); }),
    getAllKeys: vi.fn(async () => [...state.asyncStorage.keys()]),
    multiRemove: vi.fn(async (keys: readonly string[]) => { keys.forEach(k => state.asyncStorage.delete(k)); }),
  },
}));

function makeMessage(id: string): RemoteMessage {
  return {
    id,
    clientId: id,
    sessionId: 's1',
    role: 'assistant',
    content: 'cached reply',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-12-05T00:00:00.000Z',
  };
}

function makeSnapshot(): HistoryViewSnapshot<RemoteMessage> {
  return {
    items: [{ type: 'messages', key: 'm1', messages: [makeMessage('m1')] }],
    details: new Map(),
    expanded: new Set(),
    hasMore: false,
    nextCursor: null,
    ready: true,
    loading: false,
    error: null,
  };
}

let root: Root;
let container: HTMLDivElement;
const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let originalActEnvironment: boolean | undefined;

beforeEach(async () => {
  originalActEnvironment = reactActEnvironment.IS_REACT_ACT_ENVIRONMENT;
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  state.userId = 'user-1';
  state.accountGeneration = 1;
  state.diskFiles.clear();
  state.asyncStorage.clear();
  setMobileAuthOwner('user-1');
  revokedDevicesStore.clearAll();
  clearRemoteHistoryViews();
  await clearHistoryDisk();
  await clearCachedSessionMessages();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  act(() => root.unmount());
  container.remove();
  revokedDevicesStore.clearAll();
  clearRemoteHistoryViews();
  await clearHistoryDisk();
  await clearCachedSessionMessages();
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = originalActEnvironment;
});

function Probe({ deviceId, sessionId, enabled = true, onValue }: {
  deviceId: string; sessionId: string; enabled?: boolean; onValue?: (value: boolean) => void;
}) {
  const cached = useCachedSessionHistory(deviceId, sessionId, enabled);
  onValue?.(cached);
  return createElement('span', {}, cached ? 'cached' : 'miss');
}

describe('useCachedSessionHistory', () => {
  it('returns true synchronously when the history disk index is warm, and clears immediately on forget', async () => {
    const authority = historyDiskAuthority('device-a', 's1');
    expect(await writeHistoryDisk(authority, makeSnapshot())).toBe(true);
    prefetchHistoryDiskIndex();

    const firstRenderValues: boolean[] = [];
    await act(async () => {
      root.render(<Probe deviceId="device-a" sessionId="s1" onValue={v => firstRenderValues.push(v)} />);
    });
    expect(firstRenderValues[0]).toBe(true);
    expect(container.textContent).toBe('cached');

    forgetCachedSessionHistory('device-a', 's1');
    await act(async () => {
      root.render(<Probe deviceId="device-a" sessionId="s1" />);
    });
    expect(container.textContent).toBe('miss');
  });

  it('returns true synchronously from a retained in-memory history view', async () => {
    const page: HistoryViewPage<RemoteMessage> = {
      version: 1,
      items: [{ type: 'messages', key: 'm1', messages: [makeMessage('m1')] }],
      hasMore: false,
      nextCursor: null,
    };
    const reader = {
      readHistoryView: vi.fn(async () => page),
      readWorkDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
      setHistoryExpanded: vi.fn(async () => undefined),
    };
    const entry = getRemoteHistoryView('device-a', 's1', reader);
    const release = mountRemoteHistoryView(entry, reader, true);
    await entry.view.refresh();
    release();

    const firstRenderValues: boolean[] = [];
    await act(async () => {
      root.render(<Probe deviceId="device-a" sessionId="s1" onValue={v => firstRenderValues.push(v)} />);
    });
    expect(firstRenderValues[0]).toBe(true);
    expect(container.textContent).toBe('cached');
  });

  it('falls back to legacy session message cache for older hosts without history-views disk entries', async () => {
    await cacheSessionMessages('device-a', 's-legacy', [makeMessage('m1')]);
    await act(async () => {
      root.render(<Probe deviceId="device-a" sessionId="s-legacy" />);
    });
    await vi.waitFor(() => expect(container.textContent).toBe('cached'));
  });

  it('enforces account, device revocation, and enabled boundaries', async () => {
    await writeHistoryDisk(historyDiskAuthority('device-a', 's1'), makeSnapshot());

    await act(async () => {
      revokedDevicesStore.markRevoked('device-a');
      root.render(<Probe deviceId="device-a" sessionId="s1" />);
    });
    expect(container.textContent).toBe('miss');

    await act(async () => {
      revokedDevicesStore.clearRevoked('device-a');
      state.userId = 'user-2';
      state.accountGeneration = 2;
      setMobileAuthOwner('user-2');
      root.render(<Probe deviceId="device-a" sessionId="s1" />);
    });
    expect(container.textContent).toBe('miss');

    await act(async () => {
      state.userId = 'user-1';
      state.accountGeneration = 1;
      setMobileAuthOwner('user-1');
      root.render(<Probe deviceId="device-a" sessionId="s1" enabled={false} />);
    });
    expect(container.textContent).toBe('miss');
  });
  it.each(['device removal', 'task deletion'] as const)('does not write a mounted history view back to disk after %s', async (removal) => {
    const page: HistoryViewPage<RemoteMessage> = {
      version: 1,
      items: [{ type: 'messages', key: 'm1', messages: [makeMessage('m1')] }],
      hasMore: false,
      nextCursor: null,
    };
    const reader = {
      readHistoryView: vi.fn(async () => page),
      readWorkDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
      setHistoryExpanded: vi.fn(async () => undefined),
    };
    const session = { id: 's1', status: 'active' } as RemoteSession;
    if (removal === 'task deletion') remoteSessionStore.setDeviceSessions('device-a', 'Mac', [session]);
    const entry = getRemoteHistoryView('device-a', 's1', reader);
    const release = mountRemoteHistoryView(entry, reader, true);
    try {
      await entry.view.refresh();
      expect(entry.view.getSnapshot().ready).toBe(true);
      const persisted = () => [...state.diskFiles.keys()].filter(key => key !== 'history-views-v1/index.json');
      await vi.waitFor(() => expect(persisted()).not.toEqual([]), { timeout: 5000 });

      if (removal === 'device removal') remoteSessionStore.removeDevice('device-a');
      else remoteSessionStore.applySessionPatch('device-a', 's1', { status: 'deleted' });
      await flushParkedHistoryDiskWrites();
      await clearHistoryDisk('device-b', 'unrelated');

      expect(persisted()).toEqual([]);
    } finally {
      release();
      remoteSessionStore.clear();
    }
  });
});
