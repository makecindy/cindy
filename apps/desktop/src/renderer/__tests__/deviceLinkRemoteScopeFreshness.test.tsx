// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, deviceId: 'self', dataOwnerId: 'owner-a' }),
}));
vi.mock('@/hooks/useAgentCapabilities', () => ({
  getDeviceCapabilitiesGeneration: () => 0,
  getInterestedDeviceCapabilityTargets: () => [],
  prefetchDeviceCapabilities: vi.fn(),
  evictDeviceCapabilities: vi.fn(),
}));
vi.mock('@/hooks/useDeviceProviders', () => ({
  getInterestedDeviceProviderTargets: () => [],
  prefetchDeviceProviders: vi.fn(),
  evictDeviceProviders: vi.fn(() => 1),
  isDeviceProvidersGenerationCurrent: vi.fn(() => true),
}));
vi.mock('@/hooks/useGitSafetySettings', () => ({
  prefetchDeviceGitSafetySettings: vi.fn(),
  evictDeviceGitSafetySettings: vi.fn(),
}));
vi.mock('@/features/device-link/mirrorCacheClient', () => ({
  cancelSessionListPersist: vi.fn(),
  clearCachedDevice: vi.fn(),
  clearMirrorCacheAccountState: vi.fn(),
  readCachedSessionList: vi.fn(async () => []),
  scheduleSessionListPersist: vi.fn(),
  sessionListOwnerTokensReady: () => true,
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { useDeviceLinkRemoteProjects } from '@/features/device-link/useDeviceLinkRemoteProjects';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { markScheduleRunsReadAndSync } from '@/features/scheduler/lib/scheduleRunReadSync';
import { clearSystemSessionAttention, registerViewedSessionSource } from '@/lib/sessionAttentionStore';
import { applyRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { MACHINE_ALL, MACHINE_LOCAL, setSelectedMachineIdTransient } from '@/features/device-link/selectedMachineStore';

const LIST = 'local-db:sessions:list';
const RUN_READ = 'maker:schedule:mark-run-read';
const peers = ['slow', 'healthy'].map((deviceId) => ({
  deviceId, name: deviceId, platform: 'darwin', appVersion: null, lastSeenAt: null, online: true,
  remoteControlEnabled: true, busy: false, controlEnabled: true, isSelf: false,
}));
const task = (id: string) => ({
  id, title: id, workingDir: null, model: 'gpt-x', status: 'active', agentKind: 'codex',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
});
const listeners = new Map<string, Set<(event: any) => void>>();
const emit = (name: string, event: unknown) => { for (const fn of [...(listeners.get(name) ?? [])]) fn(event); };
const failing = new Set<string>();
const invoke = vi.fn();
const listDevices = vi.fn();
const calls = (peer: string, channel: string) =>
  invoke.mock.calls.filter(([p, c]) => p === peer && c === channel).length;
const activity = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}
async function minutes(count: number) {
  for (let i = 0; i < count; i++) { activity(); await advance(60_000); }
}

beforeEach(() => {
  vi.useFakeTimers();
  setDataOwnerGeneration('owner-a', 1);
  failing.clear();
  invoke.mockReset().mockImplementation(async (peer: string, channel: string) => {
    if (failing.has(channel)) throw new Error('[DEVICE_LINK_TIMEOUT] synthetic timeout');
    if (channel === LIST) return [task(`task-on-${peer}`)];
    return channel === 'maker:schedule:list-sidebar-index-runs' ? { runs: [] } : [];
  });
  listDevices.mockReset().mockResolvedValue({ devices: peers });
  const events = Object.fromEntries([
    'onResponsivenessChanged', 'onUntrustedTransportChanged', 'onPresenceChanged', 'onRemotePush', 'onStatusChanged',
    'onAccessRevoked', 'onControlTargetChanged', 'onPeerLinkReset', 'onPeerLinkReopened', 'onDeviceDirectoryInvalidated',
  ].map((name) => [name, (fn: (event: any) => void) => {
    const set = listeners.get(name) ?? new Set();
    set.add(fn);
    listeners.set(name, set);
    return () => { set.delete(fn); };
  }]));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { deviceLink: {
    ...events, invoke, listDevices,
    subscribe: vi.fn(async () => ({})),
    unsubscribe: vi.fn(async () => {}),
    getState: vi.fn(async () => ({ linkStatus: 'online', disabledControlDeviceIds: [] })),
  } } });
});
afterEach(() => {
  cleanup();
  act(() => setSelectedMachineIdTransient(MACHINE_ALL));
  remoteProjectsStore.clear();
  setDataOwnerGeneration(null);
  vi.useRealTimers();
});

it.each([
  { label: 'all', selection: MACHINE_ALL },
  { label: 'local only', selection: [MACHINE_LOCAL] },
])('a schedule run-read that failed in transit is replayed ($label)', async ({ selection }) => {
  act(() => setSelectedMachineIdTransient(selection as any));
  renderHook(() => useDeviceLinkRemoteProjects());
  await advance(0);
  await minutes(1);
  failing.add(RUN_READ);
  await act(async () => { await markScheduleRunsReadAndSync(['run-1'], 'slow'); });
  failing.clear();
  const before = calls('slow', RUN_READ);
  expect(remoteProjectsStore.getPendingScheduleRunReads('slow')).toEqual(['run-1']);
  await minutes(5);
  expect(calls('slow', RUN_READ) - before).toBe(1);
  expect(remoteProjectsStore.getPendingScheduleRunReads('slow')).toEqual([]);
});

it.each([
  { label: 'all', selection: MACHINE_ALL },
  { label: 'local only', selection: [MACHINE_LOCAL] },
])('a task read receipt that failed in transit is replayed ($label)', async ({ selection }) => {
  act(() => setSelectedMachineIdTransient(selection as any));
  renderHook(() => useDeviceLinkRemoteProjects());
  await advance(0);
  await minutes(1);
  applyRemoteSessionActivity('slow', {
    sessionId: 'task-on-slow', phase: 'completed', compactDetail: '', attention: true, completionToken: 'token-1',
  } as any);
  const READ = invoke.mock.calls.length;
  const receipts = () => invoke.mock.calls.slice(READ).filter(([p, c]) => p === 'slow' && /attention|receipt|read/i.test(c) && c !== RUN_READ);
  const base = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (peer: string, channel: string, ...rest: unknown[]) => {
    if (/attention|receipt/i.test(channel)) throw new Error('[DEVICE_LINK_TIMEOUT] synthetic timeout');
    return base(peer, channel, ...rest);
  });
  act(() => clearSystemSessionAttention('task-on-slow', 'explicit', 'slow'));
  await advance(45_000);
  invoke.mockImplementation(base);
  const before = receipts().length;
  expect(before).toBeGreaterThan(0);
  await minutes(5);
  expect(receipts().length - before).toBeGreaterThan(0);
});

it('repeated narrow/widen does not multiply requests', async () => {
  renderHook(() => useDeviceLinkRemoteProjects());
  await advance(0);
  await minutes(1);
  invoke.mockClear();
  activity();
  for (let i = 0; i < 10; i++) {
    act(() => setSelectedMachineIdTransient([MACHINE_LOCAL]));
    await advance(100);
    act(() => setSelectedMachineIdTransient(MACHINE_ALL));
    await advance(100);
  }
  expect(calls('slow', LIST)).toBeLessThanOrEqual(1);
  expect(calls('healthy', LIST)).toBeLessThanOrEqual(1);
});

it('a revoked peer is not contacted again when the selection widens or an owner switch follows', async () => {
  act(() => setSelectedMachineIdTransient([MACHINE_LOCAL]));
  renderHook(() => useDeviceLinkRemoteProjects());
  await advance(0);
  await minutes(1);
  act(() => emit('onAccessRevoked', { deviceId: 'slow' }));
  invoke.mockClear();
  activity();
  act(() => setSelectedMachineIdTransient(MACHINE_ALL));
  await advance(0);
  await minutes(3);
  expect(calls('slow', LIST)).toBe(0);
  expect(calls('healthy', LIST)).toBeGreaterThan(0);
});

it('an owner switch starts from one bootstrap per peer and drops the previous scope', async () => {
  act(() => setSelectedMachineIdTransient([MACHINE_LOCAL]));
  renderHook(() => useDeviceLinkRemoteProjects());
  await advance(0);
  await minutes(2);
  onTestFinished(registerViewedSessionSource('task-on-slow', null, getDataOwnerGeneration(), { deviceId: 'slow' }));
  invoke.mockClear();
  act(() => {
    setDataOwnerGeneration('owner-b', 2);
    setSelectedMachineIdTransient(['healthy']);
  });
  await advance(0);
  expect({ slow: calls('slow', LIST), healthy: calls('healthy', LIST) }).toEqual({ slow: 1, healthy: 1 });
  invoke.mockClear();
  await minutes(3);
  expect(calls('slow', LIST)).toBe(0);
  expect(calls('healthy', LIST)).toBeGreaterThanOrEqual(2);
});

it('opening a task on a stale hidden peer lists it on the next tick and widening then reuses that read', async () => {
  act(() => setSelectedMachineIdTransient([MACHINE_LOCAL]));
  renderHook(() => useDeviceLinkRemoteProjects());
  await advance(0);
  await minutes(4);
  invoke.mockClear();
  onTestFinished(registerViewedSessionSource('task-on-slow', null, getDataOwnerGeneration(), { deviceId: 'slow' }));
  activity();
  await advance(11_000);
  expect({ slow: calls('slow', LIST), healthy: calls('healthy', LIST) }).toEqual({ slow: 1, healthy: 0 });
  act(() => setSelectedMachineIdTransient(MACHINE_ALL));
  await advance(0);
  expect({ slow: calls('slow', LIST), healthy: calls('healthy', LIST) }).toEqual({ slow: 1, healthy: 1 });
});

it('a peer hidden briefly keeps its regular refresh cadence', async () => {
  renderHook(() => useDeviceLinkRemoteProjects());
  await advance(0);
  await minutes(3);
  invoke.mockClear();
  activity();
  act(() => setSelectedMachineIdTransient([MACHINE_LOCAL]));
  await advance(2_000);
  act(() => setSelectedMachineIdTransient(MACHINE_ALL));
  await advance(0);
  expect(calls('slow', LIST)).toBe(0);
  await advance(60_000);
  expect(calls('slow', LIST)).toBe(1);
});

it('widening while a list request is in flight does not send another one', async () => {
  act(() => setSelectedMachineIdTransient([MACHINE_LOCAL]));
  renderHook(() => useDeviceLinkRemoteProjects());
  await advance(0);
  await minutes(3);
  const base = invoke.getMockImplementation()!;
  let release!: (rows: unknown[]) => void;
  invoke.mockClear();
  invoke.mockImplementation((peer: string, channel: string, ...rest: unknown[]) =>
    peer === 'slow' && channel === LIST
      ? new Promise((resolve) => { release = resolve; })
      : base(peer, channel, ...rest));
  activity();
  for (let i = 0; i < 3; i++) {
    act(() => setSelectedMachineIdTransient(MACHINE_ALL));
    await advance(100);
    act(() => setSelectedMachineIdTransient([MACHINE_LOCAL]));
    await advance(100);
  }
  act(() => setSelectedMachineIdTransient(MACHINE_ALL));
  await advance(0);
  expect({ slow: calls('slow', LIST), healthy: calls('healthy', LIST) }).toEqual({ slow: 1, healthy: 1 });
  await act(async () => { release([task('late-task')]); });
  await advance(0);
  expect(remoteProjectsStore.getDeviceSessions('slow').map((row) => row.id)).toContain('late-task');
});

describe('a window return withheld from a hidden peer', () => {
  const visibility = (state: 'visible' | 'hidden') => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const returnToWindow = async () => {
    act(() => visibility('hidden'));
    await advance(100);
    act(() => visibility('visible'));
    await advance(0);
  };
  const select = async (selection: any) => {
    act(() => setSelectedMachineIdTransient(selection));
    await advance(0);
  };
  const lists = () => ({ slow: calls('slow', LIST), healthy: calls('healthy', LIST) });
  const startAfterRegularRead = async () => {
    renderHook(() => useDeviceLinkRemoteProjects());
    await advance(0);
    await minutes(3);
    await advance(11_000);
    await select([MACHINE_LOCAL]);
    invoke.mockClear();
  };
  afterEach(() => visibility('visible'));

  it.each([10, 30, 50])('is made up once when the peer is selected %is after its last read', async (gap) => {
    await startAfterRegularRead();
    act(() => visibility('hidden'));
    await advance(gap * 1_000);
    act(() => visibility('visible'));
    await advance(0);
    expect(lists()).toEqual({ slow: 0, healthy: 0 });
    await select(['slow']);
    expect(lists()).toEqual({ slow: 1, healthy: 0 });
    await select([MACHINE_LOCAL]);
    await select(['slow']);
    expect(lists()).toEqual({ slow: 1, healthy: 0 });
  });

  it('is made up despite the backoff left by an earlier failure, which still paces later selections', async () => {
    renderHook(() => useDeviceLinkRemoteProjects());
    await advance(0);
    await minutes(2);
    failing.add(LIST);
    await minutes(6);
    await select([MACHINE_LOCAL]);
    await advance(15_000);
    await returnToWindow();
    invoke.mockClear();
    await select(['slow']);
    await advance(15_000);
    const attempts = calls('slow', LIST);
    expect(attempts).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) {
      await select([MACHINE_LOCAL]);
      await select(['slow']);
    }
    expect(calls('slow', LIST)).toBe(attempts);
  });

  it('collapses repeated returns and repeated switches into one read', async () => {
    await startAfterRegularRead();
    for (let i = 0; i < 10; i++) await returnToWindow();
    for (let i = 0; i < 10; i++) {
      await select(MACHINE_ALL);
      await select([MACHINE_LOCAL]);
    }
    expect(lists()).toEqual({ slow: 1, healthy: 1 });
  });

  it('never lists more often than one read per return when returns and switches alternate', async () => {
    await startAfterRegularRead();
    for (let i = 0; i < 10; i++) {
      await returnToWindow();
      await select(MACHINE_ALL);
      await select([MACHINE_LOCAL]);
      await select(MACHINE_ALL);
      await select([MACHINE_LOCAL]);
    }
    expect(calls('slow', LIST)).toBeLessThanOrEqual(10);
    expect(calls('healthy', LIST)).toBeLessThanOrEqual(10);
  });

  it('is dropped once a later read has covered it', async () => {
    await startAfterRegularRead();
    await returnToWindow();
    const close = registerViewedSessionSource('task-on-slow', null, getDataOwnerGeneration(), { deviceId: 'slow' });
    activity();
    await advance(11_000);
    close();
    expect(lists()).toEqual({ slow: 1, healthy: 0 });
    await select(['slow']);
    expect(lists()).toEqual({ slow: 1, healthy: 0 });
  });

  it('is not made up for a peer that revoked access', async () => {
    await startAfterRegularRead();
    await returnToWindow();
    act(() => emit('onAccessRevoked', { deviceId: 'slow' }));
    await select(MACHINE_ALL);
    expect(lists()).toEqual({ slow: 0, healthy: 1 });
    await minutes(2);
    expect(calls('slow', LIST)).toBe(0);
  });

  it('does not carry over to the next owner', async () => {
    await startAfterRegularRead();
    await returnToWindow();
    act(() => setDataOwnerGeneration('owner-b', 2));
    await advance(0);
    expect(lists()).toEqual({ slow: 1, healthy: 1 });
    await select(MACHINE_ALL);
    expect(lists()).toEqual({ slow: 1, healthy: 1 });
  });
});
