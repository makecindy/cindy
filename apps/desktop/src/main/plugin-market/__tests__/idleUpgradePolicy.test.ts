import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getPluginIdleUpgradeBlockReason,
  isStatefulPluginForIdleUpdate,
  PLUGIN_IDLE_UPDATE_AUTONOMOUS_GRACE_MS,
  PLUGIN_IDLE_UPDATE_POLL_INTERVAL_MS,
  PLUGIN_IDLE_UPDATE_QUIET_PERIOD_MS,
  PLUGIN_IDLE_UPDATE_RECENT_USE_COOLDOWN_MS,
  PLUGIN_IDLE_UPDATE_RESUME_COOLDOWN_MS,
  PLUGIN_IDLE_UPDATE_STATEFUL_SYSTEM_IDLE_SECONDS,
  PluginIdleUpgradeCoordinator,
  type PluginIdleSystemState,
  type PluginIdleUpgradeReadinessInput,
  type PluginIdleUpgradeTarget,
} from '../idleUpgradePolicy.js';

function baseInput(
  overrides: Partial<PluginIdleUpgradeReadinessInput> = {},
): PluginIdleUpgradeReadinessInput {
  return {
    trigger: 'foreground',
    pluginBusy: false,
    globalTasksBusy: false,
    nowMs: 1_000_000,
    lastGlobalBusyAtMs: null,
    lastResumeAtMs: null,
    lastPluginActivityAtMs: null,
    statefulPlugin: false,
    idleState: 'active',
    idleTimeSeconds: 0,
    ...overrides,
  };
}

describe('isStatefulPluginForIdleUpdate', () => {
  it.each([
    ['stateless on-demand tool plugin', {}, false],
    ['on-demand node worker', { node: { entry: 'worker.mjs', lifecycle: 'on-demand' as const } }, false],
    ['resident browser logic page', { launch: 'resident' as const }, true],
    ['resident node worker', { node: { entry: 'worker.mjs', lifecycle: 'resident' as const } }, true],
    ['liveScreen provider', { liveScreen: true as const }, true],
    ['browser extension bridge', { browserExtension: { extensionIds: ['ext-1'] } }, true],
    ['pure execution harness plugin', { harnesses: [{ id: 'h1', name: 'H1', entry: 'h.mjs' }] }, false],
    ['resident-logic execution harness plugin without visible bridge', { launch: 'resident' as const, harnesses: [{ id: 'h1', name: 'H1', entry: 'h.mjs' }] }, false],
    ['execution harness plugin with resident node worker', { node: { entry: 'worker.mjs', lifecycle: 'resident' as const }, harnesses: [{ id: 'h1', name: 'H1', entry: 'h.mjs' }] }, true],
    ['IM entrance plugin', { imEntrance: true }, true],
    ['event subscriber plugin', { subscribe: { hooks: ['turn.completed'] } }, true],
  ])('classifies %s -> %s', (_label, manifest, expected) => {
    expect(isStatefulPluginForIdleUpdate(manifest as Parameters<typeof isStatefulPluginForIdleUpdate>[0])).toBe(expected);
  });
});

describe('getPluginIdleUpgradeBlockReason', () => {
  it.each([
    ['blocks when plugin itself is busy on foreground', { pluginBusy: true }, 'plugin-busy'],
    ['blocks when plugin itself is busy even on owner-ready', { trigger: 'owner-ready' as const, pluginBusy: true }, 'plugin-busy'],
    ['blocks when global tasks are running on foreground', { globalTasksBusy: true }, 'global-tasks-busy'],
    ['blocks when global tasks are running even on owner-ready', { trigger: 'owner-ready' as const, globalTasksBusy: true }, 'global-tasks-busy'],
    [
      'blocks when plugin was used within recent cooldown',
      { nowMs: 1_000_000, lastPluginActivityAtMs: 1_000_000 - PLUGIN_IDLE_UPDATE_RECENT_USE_COOLDOWN_MS + 1 },
      'plugin-recently-used',
    ],
    [
      'allows stateless plugin once plugin recent cooldown expires',
      { nowMs: 1_000_000, lastPluginActivityAtMs: 1_000_000 - PLUGIN_IDLE_UPDATE_RECENT_USE_COOLDOWN_MS },
      null,
    ],
    [
      'blocks within global busy quiet period after tasks stop',
      { nowMs: 1_000_000, lastGlobalBusyAtMs: 1_000_000 - PLUGIN_IDLE_UPDATE_QUIET_PERIOD_MS + 1 },
      'global-recent-busy',
    ],
    [
      'allows stateless plugin once global quiet period expires',
      { nowMs: 1_000_000, lastGlobalBusyAtMs: 1_000_000 - PLUGIN_IDLE_UPDATE_QUIET_PERIOD_MS },
      null,
    ],
    [
      'blocks right after system resume cooldown',
      { nowMs: 1_000_000, lastResumeAtMs: 1_000_000 - PLUGIN_IDLE_UPDATE_RESUME_COOLDOWN_MS + 1 },
      'recent-resume',
    ],
    [
      'allows stateless plugin once resume cooldown expires',
      { nowMs: 1_000_000, lastResumeAtMs: 1_000_000 - PLUGIN_IDLE_UPDATE_RESUME_COOLDOWN_MS },
      null,
    ],
    [
      'blocks stateful plugin on foreground while user is active',
      { statefulPlugin: true, idleState: 'active' as const, idleTimeSeconds: 0 },
      'stateful-user-active',
    ],
    [
      'blocks stateful plugin fail-closed when screen state is unknown',
      { statefulPlugin: true, idleState: 'unknown' as const, idleTimeSeconds: 999 },
      'stateful-user-active',
    ],
    [
      'blocks stateful plugin when idle time is below threshold',
      {
        statefulPlugin: true,
        idleState: 'idle' as const,
        idleTimeSeconds: PLUGIN_IDLE_UPDATE_STATEFUL_SYSTEM_IDLE_SECONDS - 1,
      },
      'stateful-user-active',
    ],
    [
      'allows stateful plugin when screen is idle for threshold seconds',
      {
        statefulPlugin: true,
        idleState: 'idle' as const,
        idleTimeSeconds: PLUGIN_IDLE_UPDATE_STATEFUL_SYSTEM_IDLE_SECONDS,
      },
      null,
    ],
    [
      'allows stateful plugin immediately when screen is locked (idleTimeSeconds = 0)',
      {
        statefulPlugin: true,
        idleState: 'locked' as const,
        idleTimeSeconds: 0,
      },
      null,
    ],
    [
      'allows cold owner-ready upgrade for stateful plugin even when startup recorded recent activity',
      {
        trigger: 'owner-ready' as const,
        statefulPlugin: true,
        idleState: 'active' as const,
        idleTimeSeconds: 0,
        lastPluginActivityAtMs: 999_500,
      },
      null,
    ],
    [
      'blocks during autonomous burst grace window',
      {
        nowMs: 1_000_000,
        lastPluginAutonomousActivityAtMs: 1_000_000 - PLUGIN_IDLE_UPDATE_AUTONOMOUS_GRACE_MS + 1,
      },
      'plugin-recently-used',
    ],
    [
      'allows once autonomous burst grace expires even within interactive cooldown window',
      {
        nowMs: 1_000_000,
        lastPluginAutonomousActivityAtMs: 1_000_000 - PLUGIN_IDLE_UPDATE_AUTONOMOUS_GRACE_MS,
      },
      null,
    ],
  ])('%s', (_name, overrides, expected) => {
    expect(getPluginIdleUpgradeBlockReason(baseInput(overrides))).toBe(expected);
  });
});

interface TestPendingEntry extends PluginIdleUpgradeTarget {
  label: string;
}

describe('PluginIdleUpgradeCoordinator', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createCoordinator(overrides: {
    syncGlobalBusy?: (activityOnly: boolean) => boolean;
    asyncGlobalBusy?: () => Promise<boolean>;
    pluginBusy?: (id: string) => boolean;
    pluginLastActivityAt?: (id: string) => number | null;
    systemIdle?: () => { idleState: PluginIdleSystemState; idleTimeSeconds: number };
    ownerKey?: () => string | null;
    drainReady?: (entries: TestPendingEntry[]) => Promise<void>;
  } = {}) {
    const drained: TestPendingEntry[][] = [];
    const coordinator = new PluginIdleUpgradeCoordinator<TestPendingEntry>({
      readSyncGlobalBusy: overrides.syncGlobalBusy ?? (() => false),
      readAsyncGlobalBusy: overrides.asyncGlobalBusy ?? (async () => false),
      readPluginBusy: overrides.pluginBusy ?? (() => false),
      readPluginLastActivityAt: overrides.pluginLastActivityAt ?? (() => null),
      readSystemIdle:
        overrides.systemIdle ?? (() => ({ idleState: 'active', idleTimeSeconds: 0 })),
      currentOwnerKey: overrides.ownerKey ?? (() => 'owner-1'),
      drainReady:
        overrides.drainReady ??
        (async (entries) => {
          drained.push(entries);
          for (const entry of entries) coordinator.resolve(entry.key);
        }),
    });
    return { coordinator, drained };
  }

  it('arms polling only while pending upgrades exist and drains once quiet period expires', async () => {
    let syncBusy = true;
    const { coordinator, drained } = createCoordinator({
      syncGlobalBusy: () => syncBusy,
    });

    expect(vi.getTimerCount()).toBe(0);
    coordinator.defer({
      key: 'k1',
      ownerKey: 'owner-1',
      runtimeId: 'p1',
      statefulPlugin: false,
      label: 'p1',
    });
    expect(coordinator.pendingCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(PLUGIN_IDLE_UPDATE_POLL_INTERVAL_MS);
    expect(drained).toHaveLength(0);

    syncBusy = false;
    coordinator.notifyGlobalBusyActivity();

    await vi.advanceTimersByTimeAsync(PLUGIN_IDLE_UPDATE_QUIET_PERIOD_MS - 1_000);
    expect(drained).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(PLUGIN_IDLE_UPDATE_POLL_INTERVAL_MS);
    expect(drained).toHaveLength(1);
    expect(drained[0]?.map((e) => e.key)).toEqual(['k1']);
    expect(coordinator.pendingCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails closed when global or plugin probes throw and re-samples sync busy after async check', async () => {
    const throwing = createCoordinator({
      asyncGlobalBusy: async () => {
        throw new Error('sqlite unavailable');
      },
    });
    await expect(
      throwing.coordinator.evaluateAsync({ runtimeId: 'p1', statefulPlugin: false }, 'periodic'),
    ).resolves.toBe('global-tasks-busy');

    let syncBusy = false;
    const racing = createCoordinator({
      syncGlobalBusy: () => syncBusy,
      asyncGlobalBusy: async () => {
        syncBusy = true;
        return false;
      },
    });
    await expect(
      racing.coordinator.evaluateAsync({ runtimeId: 'p1', statefulPlugin: false }, 'periodic'),
    ).resolves.toBe('global-tasks-busy');
  });

  it('respects resume cooldown and clears stale pending entries when owner changes', async () => {
    let owner = 'owner-1';
    const { coordinator, drained } = createCoordinator({
      ownerKey: () => owner,
    });

    coordinator.notifySystemResume();
    coordinator.defer({
      key: 'k1',
      ownerKey: 'owner-1',
      runtimeId: 'p1',
      statefulPlugin: false,
      label: 'p1',
    });

    await vi.advanceTimersByTimeAsync(PLUGIN_IDLE_UPDATE_POLL_INTERVAL_MS);
    expect(drained).toHaveLength(0);

    owner = 'owner-2';
    coordinator.notifyOwnerChanged();
    expect(coordinator.pendingCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('allows ordinary updates during unrelated turns without allowing a default takeover in the same queue', async () => {
    const { coordinator, drained } = createCoordinator({ syncGlobalBusy: activityOnly => !activityOnly });
    const entry = { key: 'ordinary', ownerKey: 'owner-1', runtimeId: 'p1', statefulPlugin: true, label: 'p1', activityOnly: true };
    const takeover = { ...entry, key: 'default', runtimeId: 'p2', statefulPlugin: false, activityOnly: false };
    coordinator.defer(takeover);
    coordinator.defer(entry);
    await coordinator.tick();
    expect(drained).toEqual([[entry]]);
    expect(coordinator.evaluateSyncForCommit(entry, 'idle-drain')).toBeNull();
    expect(coordinator.evaluateSyncForCommit(takeover, 'idle-drain')).toBe('global-tasks-busy');
    coordinator.dispose();
  });

  it('drains only ready plugins while keeping recently-used or stateful plugins queued', async () => {
    const now = Date.now();
    const lastUsed = new Map<string, number>([['p-recent', now]]);
    let idleState: PluginIdleSystemState = 'active';
    let idleTimeSeconds = 0;

    const { coordinator, drained } = createCoordinator({
      pluginLastActivityAt: (id) => lastUsed.get(id) ?? null,
      systemIdle: () => ({ idleState, idleTimeSeconds }),
    });

    coordinator.defer({
      key: 'k-ready',
      ownerKey: 'owner-1',
      runtimeId: 'p-ready',
      statefulPlugin: false,
      label: 'ready',
    });
    coordinator.defer({
      key: 'k-recent',
      ownerKey: 'owner-1',
      runtimeId: 'p-recent',
      statefulPlugin: false,
      label: 'recent',
    });
    coordinator.defer({
      key: 'k-stateful',
      ownerKey: 'owner-1',
      runtimeId: 'p-stateful',
      statefulPlugin: true,
      label: 'stateful',
    });

    await coordinator.tick();
    expect(drained).toHaveLength(1);
    expect(drained[0]?.map((e) => e.key)).toEqual(['k-ready']);
    expect(coordinator.pendingCount()).toBe(2);

    await vi.advanceTimersByTimeAsync(PLUGIN_IDLE_UPDATE_RECENT_USE_COOLDOWN_MS);
    expect(drained.flat().map((e) => e.key)).toEqual(['k-ready', 'k-recent']);
    expect(coordinator.pendingCount()).toBe(1);

    idleState = 'locked';
    idleTimeSeconds = 0;
    coordinator.notifyScreenLocked();
    await vi.waitFor(() => expect(coordinator.pendingCount()).toBe(0));
    expect(drained.flat().map((e) => e.key)).toEqual(['k-ready', 'k-recent', 'k-stateful']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('logs throttled info only when the block reason for a pending entry changes', async () => {
    let busy = true;
    const info = vi.fn();
    const coordinator = new PluginIdleUpgradeCoordinator<TestPendingEntry>({
      readSyncGlobalBusy: () => false,
      readAsyncGlobalBusy: async () => false,
      readPluginBusy: () => busy,
      readPluginLastActivityAt: () => null,
      readSystemIdle: () => ({ idleState: 'active', idleTimeSeconds: 0 }),
      currentOwnerKey: () => 'owner-1',
      drainReady: async () => {},
      log: { info },
    });

    coordinator.defer(
      { key: 'k-log', ownerKey: 'owner-1', runtimeId: 'p-log', statefulPlugin: true, label: 'log' },
      'plugin-busy',
    );
    await coordinator.tick();
    await coordinator.tick();
    expect(info.mock.calls.filter(([msg]) => msg === 'idle plugin upgrade waiting')).toHaveLength(1);

    busy = false;
    await coordinator.tick();
    const waitingLogs = info.mock.calls.filter(([msg]) => msg === 'idle plugin upgrade waiting');
    expect(waitingLogs).toHaveLength(2);
    expect(waitingLogs[1]?.[1]).toMatchObject({ key: 'k-log', reason: 'stateful-user-active' });
    coordinator.dispose();
  });
});
