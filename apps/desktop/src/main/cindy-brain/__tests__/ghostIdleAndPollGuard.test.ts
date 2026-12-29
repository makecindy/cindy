import { afterEach, describe, expect, it, vi } from 'vitest';

import type { InstalledGhost } from '../../../shared/ghost.js';
import { GhostIdleReaper } from '../ghostIdleReaper.js';
import { PluginHostToolPollGuard } from '../hostToolPollGuard.js';
import { handlePluginHostToolRequest } from '../hostToolSlot.js';
import { MobilePluginPages } from '../mobilePageService.js';
import type { GhostRuntimeState } from '../runtime/GhostRuntime.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

function makeGhost(
  id: string,
  overrides: Partial<InstalledGhost['manifest']> = {},
): InstalledGhost {
  return {
    dir: `/mock/ghosts/${id}`,
    enabled: true,
    approval: { state: 'approved', revision: 'rev-1', approvedAt: 1 },
    manifest: {
      schemaVersion: 3,
      id,
      name: id,
      description: id,
      version: '1.0.0',
      entry: 'main.js',
      ...overrides,
    },
  } as InstalledGhost;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('GhostIdleReaper', () => {
  it('stops idle non-resident plugin logic pages after the grace period while keeping active/resident ones alive', () => {
    vi.useFakeTimers();
    let now = 1_000_000;
    const states: Record<string, GhostRuntimeState> = {
      'idle-plugin': 'running',
      'resident-plugin': 'running',
      'resident-node-plugin': 'running',
      'panel-plugin': 'running',
      'mobile-page-plugin': 'running',
      'busy-plugin': 'running',
      'event-plugin': 'running',
      'recent-plugin': 'running',
    };
    const ghosts: Record<string, InstalledGhost> = {
      'idle-plugin': makeGhost('idle-plugin', {
        node: { entry: 'worker.js', protocol: 'json-rpc-stdio', lifecycle: 'on-demand' },
        harnesses: [],
      }),
      'resident-plugin': makeGhost('resident-plugin', { launch: 'resident' }),
      'resident-node-plugin': makeGhost('resident-node-plugin', { node: { entry: 'worker.js', protocol: 'json-rpc-stdio', lifecycle: 'resident' } }),
      'panel-plugin': makeGhost('panel-plugin'),
      'mobile-page-plugin': makeGhost('mobile-page-plugin'),
      'busy-plugin': makeGhost('busy-plugin'),
      'event-plugin': makeGhost('event-plugin', {
        routineEvents: { events: [{ type: 'pr.opened', name: 'PR Opened', fields: [] }] },
      }),
      'recent-plugin': makeGhost('recent-plugin'),
    };
    const lastActivity: Record<string, number> = {
      'idle-plugin': now,
      'recent-plugin': now + 4 * 60_000,
    };
    const stopped: string[] = [];
    let mobilePageActive = true;

    const reaper = new GhostIdleReaper({
      listRuntimeStates: () => ({ ...states }),
      getGhost: (id) => ghosts[id] ?? null,
      stopRuntime: (id) => {
        stopped.push(id);
        states[id] = 'off';
      },
      isEventSubscribed: (id) => id === 'event-plugin',
      hasActivePanel: (id) => id === 'panel-plugin',
      hasActiveMobilePage: (id) => id === 'mobile-page-plugin' && mobilePageActive,
      isBusy: (id) => id === 'busy-plugin',
      getLastActivityAt: (id) => lastActivity[id] ?? null,
      idleTimeoutMs: 5 * 60_000,
      sweepIntervalMs: 60_000,
      now: () => now,
    });

    for (const id of Object.keys(states)) reaper.onRuntimeStateChanged(id, 'running');

    now += 4 * 60_000 + 59_000;
    expect(reaper.sweep()).toEqual([]);

    now += 2_000;
    expect(reaper.sweep()).toEqual(['idle-plugin', 'resident-node-plugin']);
    expect(stopped).toEqual(['idle-plugin', 'resident-node-plugin']);
    expect(states['resident-plugin']).toBe('running');
    expect(states['resident-node-plugin']).toBe('off');
    expect(states['panel-plugin']).toBe('running');
    expect(states['mobile-page-plugin']).toBe('running');
    expect(states['busy-plugin']).toBe('running');
    expect(states['event-plugin']).toBe('running');
    expect(states['recent-plugin']).toBe('running');

    now += 4 * 60_000;
    expect(reaper.sweep()).toEqual(['recent-plugin']);
    expect(states['mobile-page-plugin']).toBe('running');

    mobilePageActive = false;
    expect(reaper.sweep()).toEqual(['mobile-page-plugin']);
    expect(states['mobile-page-plugin']).toBe('off');

    reaper.dispose();
  });

  it('reclaims stale running sandboxes whose installation disappeared', () => {
    const states: Record<string, GhostRuntimeState> = { 'removed-plugin': 'running' };
    const stopped: string[] = [];
    const reaper = new GhostIdleReaper({
      listRuntimeStates: () => ({ ...states }),
      getGhost: () => null,
      stopRuntime: (id) => {
        stopped.push(id);
        states[id] = 'off';
      },
      isEventSubscribed: () => false,
      hasActivePanel: () => false,
      hasActiveMobilePage: () => false,
      isBusy: () => false,
      getLastActivityAt: () => null,
    });

    expect(reaper.sweep()).toEqual(['removed-plugin']);
    expect(stopped).toEqual(['removed-plugin']);
    reaper.dispose();
  });

  it('wires production getGhostIdleReaper to mobilePluginPages and reaps after page expiry or close', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);

    const activeGhost = makeGhost('mobile-active', {
      panel: { html: 'panel.html' },
      mobile: { channels: ['ui'] },
    });
    const idleGhost = makeGhost('mobile-idle', {
      panel: { html: 'panel.html' },
      mobile: { channels: ['ui'] },
    });
    const ghosts: Record<string, InstalledGhost> = {
      'mobile-active': activeGhost,
      'mobile-idle': idleGhost,
    };
    const states: Record<string, GhostRuntimeState> = {
      'mobile-active': 'running',
      'mobile-idle': 'running',
    };
    const stopped: string[] = [];
    const disconnect = vi.fn(async () => {});
    const mobilePluginPages = new MobilePluginPages({
      list: () => Object.values(ghosts),
      revision: () => 'r1',
      captureOwner: () => () => true,
      captureController: () => () => true,
      unread: () => null,
      clearUnread: () => {},
      setEnabled: async () => {},
      bundle: async () => [{ path: 'panel.html', mime: 'text/html', size: 3 }],
      asset: async () => ({ mime: 'text/html', base64: 'YWJj' }),
      connect: async () => {},
      post: async () => {},
      poll: async () => [],
      disconnect,
      fetch: async () => ({ status: 200, mime: 'application/json', base64: 'e30=' }),
    });
    const provider = mobilePluginPages.provider();
    const invoke = (id: string, actionId: string, input = {}) =>
      provider.invoke!(
        { controllerDeviceId: 'phone-a' },
        {
          collectionId: 'plugins',
          resourceRef: { collectionId: 'plugins', kind: 'plugin', id },
          actionId,
          input,
          client: { protocolVersion: 1, primitives: ['plugin-page'] },
        },
      );

    const { getGhostIdleReaper } = createGhostProductionCallbacks<{
      getGhostIdleReaper: () => GhostIdleReaper;
    }>({
      functions: ['getGhostIdleReaper'],
      initialize: 'let ghostIdleReaperSingleton = null;',
    })({
      GhostIdleReaper,
      runtimeSingleton: {
        listStates: () => ({ ...states }),
        stop: (id: string) => {
          stopped.push(id);
          states[id] = 'off';
        },
      },
      findGhostForInstanceId: (id: string) => ghosts[id] ?? null,
      subscribedEventPluginIds: () => new Set<string>(),
      panelGuestRegistrySingleton: null,
      mobilePluginPages,
      hasPendingGhostCalls: () => false,
      hasAdditionalGhostActivity: () => false,
      hasRunningGhostErrand: () => false,
      hasRunningGhostCindyWork: () => false,
      getGhostLastActivityAt: () => null,
      log: { info: () => {} },
    });

    const reaper = getGhostIdleReaper();
    reaper.onRuntimeStateChanged('mobile-active', 'running');
    reaper.onRuntimeStateChanged('mobile-idle', 'running');

    const opened = (await invoke('mobile-active', 'open:panel')).result as { pageId: string };

    for (let minute = 0; minute < 6; minute += 1) {
      vi.advanceTimersByTime(60_000);
      await invoke('mobile-active', 'poll', { pageId: opened.pageId, after: 0 });
    }
    expect(stopped).toEqual(['mobile-idle']);
    expect(states['mobile-idle']).toBe('off');
    expect(states['mobile-active']).toBe('running');

    await invoke('mobile-active', 'suspend', { pageId: opened.pageId });
    vi.advanceTimersByTime(60_000);
    expect(states['mobile-active']).toBe('running');

    vi.advanceTimersByTime(61_000);
    expect(reaper.sweep()).toEqual(['mobile-active']);
    expect(states['mobile-active']).toBe('off');
    expect(disconnect).toHaveBeenCalledWith('mobile-active', opened.pageId);

    states['mobile-active'] = 'running';
    reaper.onRuntimeStateChanged('mobile-active', 'running');
    const reopened = (await invoke('mobile-active', 'open:panel')).result as { pageId: string };
    for (let minute = 0; minute < 6; minute += 1) {
      vi.advanceTimersByTime(60_000);
      await invoke('mobile-active', 'poll', { pageId: reopened.pageId, after: 0 });
    }
    expect(states['mobile-active']).toBe('running');
    await invoke('mobile-active', 'close', { pageId: reopened.pageId });
    expect(reaper.sweep()).toEqual(['mobile-active']);
    expect(states['mobile-active']).toBe('off');

    reaper.dispose();
  });
});

describe('PluginHostToolPollGuard', () => {
  it('paces repeated identical idle history polls, warns throttled, and leaves pagination or foreground calls unpaced', async () => {
    let now = 10_000;
    const sleeps: number[] = [];
    const warns: Array<{ message: string; meta: Record<string, unknown> }> = [];
    let foreground = false;

    const guard = new PluginHostToolPollGuard({
      isForegroundActive: () => foreground,
      windowMs: 10_000,
      threshold: 4,
      minIntervalMs: 2_500,
      warnIntervalMs: 60_000,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      warn: (message, meta) => warns.push({ message, meta }),
    });

    for (let i = 0; i < 6; i++) {
      const res = await guard.pace({
        pluginId: 'conversation-map',
        server: 'cindy_helper',
        tool: 'list_sessions',
        argsJson: JSON.stringify({ cursor: `p-${i}` }),
        current: () => true,
      });
      expect(res.paced).toBe(false);
      now += 200;
    }
    expect(sleeps).toEqual([]);
    expect(warns).toEqual([]);

    for (let i = 0; i < 3; i++) {
      now += 550;
      const res = await guard.pace({
        pluginId: 'conversation-map',
        server: 'cindy_helper',
        tool: 'list_sessions',
        argsJson: '{}',
        current: () => true,
      });
      expect(res.paced).toBe(false);
      expect(res.suppressInfoLog).toBe(false);
    }

    now += 550;
    const paced1 = await guard.pace({
      pluginId: 'conversation-map',
      server: 'cindy_helper',
      tool: 'list_sessions',
      argsJson: '{}',
      current: () => true,
    });
    expect(paced1).toEqual({
      paced: true,
      delayMs: 1_950,
      suppressInfoLog: true,
      isIdlePoll: true,
    });
    expect(warns).toHaveLength(1);
    expect(warns[0]!.meta).toMatchObject({
      pluginId: 'conversation-map',
      server: 'cindy_helper',
      tool: 'list_sessions',
      pacedIntervalMs: 2_500,
    });

    now += 550;
    const paced2 = await guard.pace({
      pluginId: 'conversation-map',
      server: 'cindy_helper',
      tool: 'list_sessions',
      argsJson: '{}',
      current: () => true,
    });
    expect(paced2.paced).toBe(true);
    expect(paced2.delayMs).toBe(1_950);
    expect(paced2.isIdlePoll).toBe(true);
    expect(warns).toHaveLength(1);

    foreground = true;
    const fg = await guard.pace({
      pluginId: 'conversation-map',
      server: 'cindy_helper',
      tool: 'list_sessions',
      argsJson: '{}',
      current: () => true,
    });
    expect(fg).toEqual({ paced: false, delayMs: 0, suppressInfoLog: false, isIdlePoll: false });
  });

  it('staggers concurrent unawaited identical idle polls instead of waking in a thundering herd', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);

    const guard = new PluginHostToolPollGuard({
      windowMs: 10_000,
      threshold: 3,
      minIntervalMs: 2_500,
      warnIntervalMs: 60_000,
    });

    await guard.pace({
      pluginId: 'conversation-map',
      server: 'cindy_helper',
      tool: 'list_sessions',
      argsJson: '{}',
      current: () => true,
    });
    await vi.advanceTimersByTimeAsync(550);
    await guard.pace({
      pluginId: 'conversation-map',
      server: 'cindy_helper',
      tool: 'list_sessions',
      argsJson: '{}',
      current: () => true,
    });

    await vi.advanceTimersByTimeAsync(550);
    const wokeAt: number[] = [];
    const p1 = guard
      .pace({
        pluginId: 'conversation-map',
        server: 'cindy_helper',
        tool: 'list_sessions',
        argsJson: '{}',
        current: () => true,
      })
      .then((res) => {
        wokeAt.push(Date.now());
        return res;
      });
    const p2 = guard
      .pace({
        pluginId: 'conversation-map',
        server: 'cindy_helper',
        tool: 'list_sessions',
        argsJson: '{}',
        current: () => true,
      })
      .then((res) => {
        wokeAt.push(Date.now());
        return res;
      });
    const p3 = guard
      .pace({
        pluginId: 'conversation-map',
        server: 'cindy_helper',
        tool: 'list_sessions',
        argsJson: '{}',
        current: () => true,
      })
      .then((res) => {
        wokeAt.push(Date.now());
        return res;
      });

    await vi.advanceTimersByTimeAsync(1_950);
    expect(wokeAt).toEqual([103_050]);

    await vi.advanceTimersByTimeAsync(2_500);
    expect(wokeAt).toEqual([103_050, 105_550]);

    await vi.advanceTimersByTimeAsync(2_500);
    expect(wokeAt).toEqual([103_050, 105_550, 108_050]);

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.delayMs).toBe(1_950);
    expect(r2.delayMs).toBe(4_450);
    expect(r3.delayMs).toBe(6_950);
  });

  it('performs zero getGhost lookups during hostToolSlot pacing sleep and re-verifies once on wake', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(200_000);

    const guard = new PluginHostToolPollGuard({
      windowMs: 10_000,
      threshold: 2,
      minIntervalMs: 2_500,
    });
    const ghost = makeGhost('conversation-map', { agent: { hostTools: ['history'] } });
    let getGhostCalls = 0;
    let ownerGeneration = 1;
    let runtimeCalls = 0;

    const ports = {
      getGhost: () => {
        getGhostCalls += 1;
        return ghost;
      },
      owner: () => ({ dataOwnerId: 'owner-1', ownerGeneration }),
      createRuntime: () => ({
        describe: (name: string) => ({ name, category: 'history' as const }),
        call: async () => {
          runtimeCalls += 1;
          return { isError: false, content: [{ type: 'text' as const, text: '{"ok":true}' }] };
        },
        close: async () => {},
      }),
      paceIdlePoll: (input: {
        pluginId: string;
        server: string;
        tool: string;
        argsJson: string;
        current: () => boolean;
      }) => guard.pace(input),
    };
    const req = {
      type: 'host-tool-request',
      server: 'cindy_helper',
      tool: 'list_sessions',
      args: {},
    };

    const first = await handlePluginHostToolRequest('conversation-map', req, () => true, ports);
    expect(first.isError).toBe(false);
    expect(runtimeCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(500);
    const secondPromise = handlePluginHostToolRequest('conversation-map', req, () => true, ports);
    await Promise.resolve();
    const callsAtSleepStart = getGhostCalls;

    await vi.advanceTimersByTimeAsync(1_750);
    expect(getGhostCalls).toBe(callsAtSleepStart);
    expect(runtimeCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(250);
    const second = await secondPromise;
    expect(second.isError).toBe(false);
    expect(runtimeCalls).toBe(2);
    expect(getGhostCalls).toBeGreaterThan(callsAtSleepStart);

    await vi.advanceTimersByTimeAsync(500);
    const thirdPromise = handlePluginHostToolRequest('conversation-map', req, () => true, ports);
    await Promise.resolve();
    const callsBeforeAbortSleep = getGhostCalls;
    ownerGeneration = 2;
    await vi.advanceTimersByTimeAsync(250);
    const third = await thirdPromise;
    expect(third.isError).toBe(true);
    const firstBlock = third.content[0];
    expect(firstBlock && firstBlock.type === 'text' ? firstBlock.text : '').toContain('PERMISSION_DENIED');
    expect(runtimeCalls).toBe(2);
    expect(getGhostCalls - callsBeforeAbortSleep).toBeLessThanOrEqual(3);
  });

  it('keeps sticky idle-poll status after the 10s window drops below threshold so GhostIdleReaper can still reap the plugin', async () => {
    vi.useFakeTimers();
    let now = 500_000;
    let lastActivityAt = now;
    const states: Record<string, GhostRuntimeState> = { 'conversation-map': 'running' };
    const reaper = new GhostIdleReaper({
      listRuntimeStates: () => ({ ...states }),
      getGhost: () => makeGhost('conversation-map'),
      stopRuntime: (id) => {
        states[id] = 'off';
      },
      isEventSubscribed: () => false,
      hasActivePanel: () => false,
      hasActiveMobilePage: () => false,
      isBusy: () => false,
      getLastActivityAt: () => lastActivityAt,
      idleTimeoutMs: 5 * 60_000,
      now: () => now,
    });
    reaper.onRuntimeStateChanged('conversation-map', 'running');

    const guard = new PluginHostToolPollGuard({
      windowMs: 10_000,
      threshold: 6,
      minIntervalMs: 2_500,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });

    for (let i = 0; i < 5; i++) {
      now += 550;
      const res = await guard.pace({
        pluginId: 'conversation-map',
        server: 'cindy_helper',
        tool: 'list_sessions',
        argsJson: '{}',
        current: () => true,
      });
      expect(res.isIdlePoll).toBe(false);
      lastActivityAt = now;
    }
    const activityBeforeThrottling = lastActivityAt;

    for (let i = 0; i < 130; i++) {
      now += 550;
      const res = await guard.pace({
        pluginId: 'conversation-map',
        server: 'cindy_helper',
        tool: 'list_sessions',
        argsJson: '{}',
        current: () => true,
      });
      expect(res.isIdlePoll).toBe(true);
      expect(res.paced).toBe(true);
      if (!res.isIdlePoll) lastActivityAt = now;
    }
    expect(lastActivityAt).toBe(activityBeforeThrottling);
    expect(now - lastActivityAt).toBeGreaterThanOrEqual(5 * 60_000);

    expect(reaper.sweep()).toEqual(['conversation-map']);
    reaper.dispose();

    now += 10_500;
    const afterQuiet = await guard.pace({
      pluginId: 'conversation-map',
      server: 'cindy_helper',
      tool: 'list_sessions',
      argsJson: '{}',
      current: () => true,
    });
    expect(afterQuiet.isIdlePoll).toBe(false);
    expect(afterQuiet.paced).toBe(false);
  });

  it('enforces minIntervalMs execution spacing even when unawaited concurrent polls saturate maxDelayMs', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(300_000);

    const guard = new PluginHostToolPollGuard({
      windowMs: 10_000,
      threshold: 2,
      minIntervalMs: 2_500,
      maxDelayMs: 5_000,
    });

    const executedAt: number[] = [];
    await guard.pace({
      pluginId: 'conversation-map',
      server: 'cindy_helper',
      tool: 'list_sessions',
      argsJson: '{}',
      current: () => true,
    });
    executedAt.push(Date.now());

    const pending: Array<Promise<unknown>> = [];
    for (let i = 0; i < 7; i++) {
      await vi.advanceTimersByTimeAsync(550);
      pending.push(
        guard
          .pace({
            pluginId: 'conversation-map',
            server: 'cindy_helper',
            tool: 'list_sessions',
            argsJson: '{}',
            current: () => true,
          })
          .then(() => {
            executedAt.push(Date.now());
          }),
      );
    }

    for (let step = 0; step < 12; step++) {
      await vi.advanceTimersByTimeAsync(2_500);
    }
    await Promise.all(pending);

    expect(executedAt).toHaveLength(8);
    for (let i = 1; i < executedAt.length; i++) {
      expect(executedAt[i]! - executedAt[i - 1]!).toBeGreaterThanOrEqual(2_500);
    }
  });
});
