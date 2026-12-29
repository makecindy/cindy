// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prCheckRerunFixture } from '@cindy/maker-shared/fixtures';

const h = vi.hoisted(() => ({
  accountGeneration: 1,
  online: true,
  connectionEpoch: 1,
  invoke: vi.fn(),
}));

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  Pressable: ({ children, onPress }: { children?: unknown; onPress?: () => void }) =>
    createElement('button', { onClick: onPress }, children as never),
  StyleSheet: { create: <T extends Record<string, unknown>>(s: T) => s },
  View: ({ children }: { children?: unknown }) => createElement('div', null, children as never),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children?: unknown }) => createElement('span', null, children as never),
}));

vi.mock('@/theme', () => ({
  useThemedStyles: (make: (c: Record<string, string>) => Record<string, unknown>) =>
    make({
      text: '#111',
      textSecondary: '#555',
      textMuted: '#888',
      border: '#ccc',
      surface: '#fff',
      surfaceSecondary: '#f5f5f5',
      accent: '#00f',
      success: '#0a0',
      danger: '#d00',
      warning: '#c80',
    }),
}));

vi.mock('@/config/env', () => ({
  DEVICE_LINK_API_BASE_URL: 'https://official.example.invalid',
  getActiveMobileSessionRealm: () => 'global',
  getOfficialDeviceLinkApiBaseUrl: () => 'https://official.example.invalid',
  setDeviceLinkApiBaseOverride: () => undefined,
}));

vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'user-a' }, accountGeneration: h.accountGeneration }),
}));

vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    status: h.online ? 'online' : 'offline',
    connectionEpoch: h.connectionEpoch,
    getPresenceAvailability: () => h.online,
    invoke: h.invoke,
  }),
  subscribeRemoteBotChanges: () => () => undefined,
}));

vi.mock('@/device-link/localNetworkStatus', () => ({
  useLocalNetworkStatus: () => ({ isOffline: false }),
}));

vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { useFocusEffect: (fn: () => void) => useEffect(fn, [fn]) };
});

vi.mock('@/session/CompanionSheet', () => ({
  CompanionSheet: ({ children }: { children?: unknown }) => createElement('div', null, children as never),
}));

vi.mock('@/session/historyDiskStoreExpo', () => ({
  createHistoryDiskIO: () => ({
    read: async () => null,
    write: async () => undefined,
    remove: async () => undefined,
    files: async () => [],
  }),
}));

import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { setActiveSelfHostedRelay, type SelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { clearRegisteredProjectsCache, resetRegisteredProjectsCacheForTests } from '@/session/registeredProjectsCache';
import {
  clearSessionPrDetailsCache,
  SessionPrDetailsBody,
} from '@/session/SessionPrDetailsSheet';
import { useRegisteredProjects } from '@/session/useNewSessionWorkspace';
import {
  clearRemoteCompanionQueryCache,
  useRemoteCompanionQuery,
} from '@/session/useRemoteCompanionQuery';
import type { HomeSessionPrInfo } from '@/session/homeSessionPrStore';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const RELAY_A: SelfHostedRelayRoute = {
  relayId: 'relay-alpha',
  name: 'Alpha Relay',
  baseUrl: 'https://relay-a.example.invalid',
  credential: 'cred-a',
  signing: null,
};

describe('Step 5 hooks and sheets SWR behavior', () => {
  let root: Root;

  beforeEach(() => {
    h.accountGeneration = 1;
    h.online = true;
    h.connectionEpoch = 1;
    h.invoke.mockReset();
    setActiveSelfHostedRelay(null);
    setMobileAuthOwner('user-a', 'cn');
    resetRegisteredProjectsCacheForTests();
    clearRemoteCompanionQueryCache();
    clearSessionPrDetailsCache();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    setActiveSelfHostedRelay(null);
    setMobileAuthOwner(null);
    clearRegisteredProjectsCache();
    clearRemoteCompanionQueryCache();
    clearSessionPrDetailsCache();
  });

  it('useRegisteredProjects serves frame-0 SWR rows across remount and clears on auth and relay switch', async () => {
    const snapshots: Array<{ rows: string[]; authoritative: boolean }> = [];
    let removeLocalRowRef: ((path: string) => void) | null = null;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'local-db:recent-workdirs:list') {
        return [
          { path: '/work/alpha', lastUsedAt: '2026-01-02T00:00:00.000Z', exists: true },
          { path: '/work/beta', lastUsedAt: '2026-01-01T00:00:00.000Z', exists: true },
        ];
      }
      return [];
    });

    function Probe({ deviceId }: { deviceId: string }) {
      const result = useRegisteredProjects(deviceId, invoke, true, 1);
      snapshots.push({ rows: result.rows.map((r) => r.path), authoritative: result.authoritative });
      removeLocalRowRef = result.removeLocalRow;
      return null;
    }

    const container = document.createElement('div');
    root = createRoot(container);
    await act(async () => {
      root.render(createElement(Probe, { deviceId: 'dev-1' }));
    });
    expect(snapshots[snapshots.length - 1]?.rows).toEqual(['/work/alpha', '/work/beta']);

    await act(async () => {
      removeLocalRowRef?.('/work/alpha');
    });
    expect(snapshots[snapshots.length - 1]?.rows).toEqual(['/work/beta']);

    await act(async () => {
      root.unmount();
    });

    const slowGate = Promise.withResolvers<unknown[]>();
    const slowInvoke = vi.fn(() => slowGate.promise);
    const remountSnapshots: string[][] = [];
    function RemountProbe({ deviceId }: { deviceId: string }) {
      const result = useRegisteredProjects(deviceId, slowInvoke, true, 1);
      remountSnapshots.push(result.rows.map((r) => r.path));
      return null;
    }

    root = createRoot(document.createElement('div'));
    await act(async () => {
      root.render(createElement(RemountProbe, { deviceId: 'dev-1' }));
    });
    expect(remountSnapshots[0]).toEqual(['/work/beta']);

    await act(async () => {
      setActiveSelfHostedRelay(RELAY_A);
    });
    expect(remountSnapshots[remountSnapshots.length - 1]).toEqual([]);
    await act(async () => {
      slowGate.resolve([]);
    });
  });

  it('useRemoteCompanionQuery serves frame-0 SWR LRU for non-persist callers and clears on auth and relay switch', async () => {
    h.invoke.mockResolvedValueOnce({ label: 'initial-v1' });
    const observed: Array<{ value: { label: string } | null; error: boolean }> = [];

    function Probe() {
      const state = useRemoteCompanionQuery<{ label: string }>('dev-1', 'companion:profile:get', ['bot-1']);
      observed.push({ value: state.value, error: state.error });
      return null;
    }

    root = createRoot(document.createElement('div'));
    await act(async () => {
      root.render(createElement(Probe));
    });
    expect(observed[observed.length - 1]?.value).toEqual({ label: 'initial-v1' });

    await act(async () => {
      root.unmount();
    });

    const gate = Promise.withResolvers<{ label: string }>();
    h.invoke.mockImplementationOnce(() => gate.promise);
    const remountObserved: Array<{ value: { label: string } | null; error: boolean }> = [];
    function RemountProbe() {
      const state = useRemoteCompanionQuery<{ label: string }>('dev-1', 'companion:profile:get', ['bot-1']);
      remountObserved.push({ value: state.value, error: state.error });
      return null;
    }

    root = createRoot(document.createElement('div'));
    await act(async () => {
      root.render(createElement(RemountProbe));
    });
    expect(remountObserved[0]?.value).toEqual({ label: 'initial-v1' });
    expect(remountObserved[0]?.error).toBe(false);

    await act(async () => {
      gate.resolve({ label: 'fresh-v2' });
    });
    expect(remountObserved[remountObserved.length - 1]?.value).toEqual({ label: 'fresh-v2' });

    await act(async () => {
      root.unmount();
    });

    setActiveSelfHostedRelay(RELAY_A);
    const relayGate = Promise.withResolvers<{ label: string }>();
    h.invoke.mockImplementationOnce(() => relayGate.promise);
    const afterRelayObserved: Array<{ value: { label: string } | null; error: boolean }> = [];
    function RelayProbe() {
      const state = useRemoteCompanionQuery<{ label: string }>('dev-1', 'companion:profile:get', ['bot-1']);
      afterRelayObserved.push({ value: state.value, error: state.error });
      return null;
    }

    root = createRoot(document.createElement('div'));
    await act(async () => {
      root.render(createElement(RelayProbe));
    });
    expect(afterRelayObserved[0]?.value).toBeNull();
    await act(async () => {
      relayGate.resolve({ label: 'relay-v1' });
    });
  });

  function prRow(total: number, failed: number, headSha?: string): HomeSessionPrInfo {
    return {
      ref: {
        id: 'pr-77',
        url: 'https://github.com/acme/cindy/pull/77',
        provider: 'github',
        owner: 'acme',
        repo: 'cindy',
        prNumber: 77,
        sessionId: 'sess-1',
        firstSeenAt: 100,
        lastSeenAt: 1000,
      },
      status: {
        ok: true,
        provider: 'github',
        owner: 'acme',
        repo: 'cindy',
        prNumber: 77,
        status: 'open',
        title: 'Fix mobile cache fluidity',
        headSha,
        checks: { total, passed: total - failed, failed, pending: 0, skipped: 0 },
        observedAt: 1000,
      } as unknown as HomeSessionPrInfo['status'],
    };
  }

  async function renderDetails(row: HomeSessionPrInfo) {
    const container = document.createElement('div');
    root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(SessionPrDetailsBody, {
          row,
          deviceId: 'dev-1',
          visible: true,
          onOpen: () => undefined,
        }),
      );
    });
    return container;
  }

  it.each([[101, 100], [1, 1]] as const)('counts effective checks after a same-head rerun with %i raw rows', async (total, effective) => {
    const { headSha, page } = prCheckRerunFixture(total);
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const [{ args: request }] = args as [{ args: Parameters<typeof page>[0] }];
      return page(request);
    });
    const container = await renderDetails(prRow(total, 1, headSha));
    expect(container.textContent?.match(/session\.githubPrs\.details\.passed/g)).toHaveLength(effective);
    expect(container.textContent).toContain('session.githubPrs.details.checks · ' + effective);
    expect(container.textContent).not.toContain('session.githubPrs.details.notPassed');
  });

  it('keeps the aggregate when GitHub denies access to the checks', async () => {
    h.invoke.mockRejectedValue(new Error('GITHUB_READ_FORBIDDEN'));
    const container = await renderDetails(prRow(4, 2));
    expect(h.invoke).toHaveBeenCalled();
    expect(container.textContent).toContain('session.githubPrs.details.checks · 4');
    expect(container.textContent).toContain('2 session.githubPrs.details.notPassed');
    expect(container.textContent).not.toContain('session.githubPrs.details.failed');
  });

  it('SessionPrDetailsBody seeds cached PrDetails on frame 0 when reopened and clears on relay switch', async () => {
    const githubReadResponse = (args: unknown[]) => {
      const [{ args: request }] = args as [{ args: { kind: string } }];
      const items = request.kind === 'checks'
        ? [
            { id: 'run-1', name: 'ci/unit', status: 'COMPLETED', conclusion: 'SUCCESS' },
            { id: 'run-2', name: 'ci/host', status: 'COMPLETED', conclusion: 'CANCELLED' },
            { id: 'run-3', name: 'ci/test', status: 'COMPLETED', conclusion: 'TIMED_OUT' },
          ]
        : [{ author: { login: 'bob' }, state: 'APPROVED' }];
      return { ok: true, items, has_more: false };
    };
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args: unknown[]) =>
      githubReadResponse(args),
    );

    const row = prRow(4, 3);
    const container = await renderDetails(row);
    expect(container.textContent).toContain('ci/unit');
    expect(container.textContent).toContain('session.githubPrs.details.checks · 4');
    expect(container.textContent).toContain('3 session.githubPrs.details.notPassed');
    expect(container.textContent).toContain('session.githubPrs.details.cancelled');
    expect(container.textContent).toContain('session.githubPrs.details.timedOut');

    await act(async () => {
      root.unmount();
    });

    const pending = Promise.withResolvers<unknown>();
    h.invoke.mockImplementation(() => pending.promise);

    const reopenContainer = document.createElement('div');
    root = createRoot(reopenContainer);
    await act(async () => {
      root.render(
        createElement(SessionPrDetailsBody, {
          row,
          deviceId: 'dev-1',
          visible: true,
          onOpen: () => undefined,
        }),
      );
    });
    expect(reopenContainer.textContent).toContain('ci/unit');

    await act(async () => {
      root.unmount();
    });

    setActiveSelfHostedRelay(RELAY_A);
    const pendingAfterRelay = Promise.withResolvers<unknown>();
    h.invoke.mockImplementation(() => pendingAfterRelay.promise);

    const relayContainer = document.createElement('div');
    root = createRoot(relayContainer);
    await act(async () => {
      root.render(
        createElement(SessionPrDetailsBody, {
          row,
          deviceId: 'dev-1',
          visible: true,
          onOpen: () => undefined,
        }),
      );
    });
    expect(relayContainer.textContent).not.toContain('ci/unit');
    expect(relayContainer.textContent).toContain('3 session.githubPrs.details.notPassed');
    expect(relayContainer.textContent).not.toContain('plugins.prStatus.checksFailed');
    pending.resolve({ ok: true, items: [], has_more: false });
    pendingAfterRelay.resolve({ ok: true, items: [], has_more: false });
  });
});
