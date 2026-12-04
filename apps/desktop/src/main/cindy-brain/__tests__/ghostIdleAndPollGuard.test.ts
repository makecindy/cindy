// - Bug / 规则依据: 性能报告 GLOBAL-BGGY-NGBV（非常驻插件隐藏逻辑页永不闲置回收导致 20+ Tab 堆积，
//   以及外部插件空载每 ~0.55s 轮询 cindy_helper 历史工具）。
// - 覆盖缺口: 此前 GhostRuntime 仅支持被动 stop，缺少闲置熄灯与空载重复轮询节流观测回归。
// - 最小失败输入: 非常驻运行态插件静置超过宽限期 vs 常驻/面板挂载/在途活动插件；
//   同参空载连续轮询 vs 分页/前景交互调用。
// - Tier: unit（全进程内依赖注入 + vi.useFakeTimers，零真实等待/子进程）。

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { InstalledGhost } from '../../../shared/ghost.js';
import { GhostIdleReaper } from '../ghostIdleReaper.js';
import { PluginHostToolPollGuard } from '../hostToolPollGuard.js';
import { handlePluginHostToolRequest } from '../hostToolSlot.js';
import type { GhostRuntimeState } from '../runtime/GhostRuntime.js';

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
      'panel-plugin': 'running',
      'busy-plugin': 'running',
      'event-plugin': 'running',
      'recent-plugin': 'running',
    };
    const ghosts: Record<string, InstalledGhost> = {
      'idle-plugin': makeGhost('idle-plugin'),
      'resident-plugin': makeGhost('resident-plugin', { launch: 'resident' }),
      'panel-plugin': makeGhost('panel-plugin'),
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

    const reaper = new GhostIdleReaper({
      listRuntimeStates: () => ({ ...states }),
      getGhost: (id) => ghosts[id] ?? null,
      stopRuntime: (id) => {
        stopped.push(id);
        states[id] = 'off';
      },
      isEventSubscribed: (id) => id === 'event-plugin',
      hasActivePanel: (id) => id === 'panel-plugin',
      isBusy: (id) => id === 'busy-plugin',
      getLastActivityAt: (id) => lastActivity[id] ?? null,
      idleTimeoutMs: 5 * 60_000,
      sweepIntervalMs: 60_000,
      now: () => now,
    });

    for (const id of Object.keys(states)) reaper.onRuntimeStateChanged(id, 'running');

    // Before the 5-minute grace window expires, nothing is stopped.
    now += 4 * 60_000 + 59_000;
    expect(reaper.sweep()).toEqual([]);

    // Past 5 minutes: only idle-plugin is reclaimed; all protected plugins remain running.
    now += 2_000;
    expect(reaper.sweep()).toEqual(['idle-plugin']);
    expect(stopped).toEqual(['idle-plugin']);
    expect(states['resident-plugin']).toBe('running');
    expect(states['panel-plugin']).toBe('running');
    expect(states['busy-plugin']).toBe('running');
    expect(states['event-plugin']).toBe('running');
    expect(states['recent-plugin']).toBe('running');

    // Once recent-plugin ages past 5 minutes from its last activity, it is reclaimed too.
    now += 4 * 60_000;
    expect(reaper.sweep()).toEqual(['recent-plugin']);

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
      isBusy: () => false,
      getLastActivityAt: () => null,
    });

    expect(reaper.sweep()).toEqual(['removed-plugin']);
    expect(stopped).toEqual(['removed-plugin']);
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

    // Pagination (distinct args) is never paced even at high frequency.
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

    // Identical idle polls below threshold pass immediately.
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

    // 4th identical poll within 10s crosses threshold -> paced to 2500ms interval + 1 WARN + INFO suppressed.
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

    // 5th identical poll within warn window is paced too, without duplicate WARN spam.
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

    // Active foreground user gesture bypasses pacing immediately.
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

    // Two initial polls pass immediately (2nd at t=100_550 sets nextAllowedAt=103_050).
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

    // At t=101_100, fire 3 concurrent unawaited polls (simulating setInterval without await).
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

    // Advance past 1st wake slot (103_050): only p1 should have woken.
    await vi.advanceTimersByTimeAsync(1_950);
    expect(wokeAt).toEqual([103_050]);

    // Advance 2_500ms to 2nd wake slot (105_550): only p2 wakes.
    await vi.advanceTimersByTimeAsync(2_500);
    expect(wokeAt).toEqual([103_050, 105_550]);

    // Advance 2_500ms to 3rd wake slot (108_050): p3 wakes.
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

    // 1st call passes unpaced (sets nextAllowedAt = 202_500).
    const first = await handlePluginHostToolRequest('conversation-map', req, () => true, ports);
    expect(first.isError).toBe(false);
    expect(runtimeCalls).toBe(1);

    // 2nd call at t=200_500 enters 2_000ms defaultCancellableSleep (8 x 250ms ticks).
    await vi.advanceTimersByTimeAsync(500);
    const secondPromise = handlePluginHostToolRequest('conversation-map', req, () => true, ports);
    await Promise.resolve();
    const callsAtSleepStart = getGhostCalls;

    // Advance 1_750ms (7 x 250ms sleep ticks): zero getGhost disk lookups during sleep.
    await vi.advanceTimersByTimeAsync(1_750);
    expect(getGhostCalls).toBe(callsAtSleepStart);
    expect(runtimeCalls).toBe(1);

    // Final 250ms wakes the call, re-verifies authorization, and executes runtime once.
    await vi.advanceTimersByTimeAsync(250);
    const second = await secondPromise;
    expect(second.isError).toBe(false);
    expect(runtimeCalls).toBe(2);
    expect(getGhostCalls).toBeGreaterThan(callsAtSleepStart);

    // 3rd call at t=203_000 sleeps 2_000ms, but ownerGeneration flips at 250ms -> wakes early and denies without running runtime.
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
    // Only the post-wake assertCurrent / catch checks ran (no 250ms polling reads).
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

    // First 5 polls at 550ms cadence are below threshold and refresh activity.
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

    // Sustained 550ms polling for >5 minutes: even after the 10s window drops from 6 to ~4
    // requests per 10s due to 2.5s pacing, every poll stays `isIdlePoll: true` and never
    // refreshes `lastActivityAt`.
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

    // GhostIdleReaper reaps the continuously idle-polling plugin once 5 minutes have elapsed.
    expect(reaper.sweep()).toEqual(['conversation-map']);
    reaper.dispose();

    // After a genuine quiet window (>= 10s with no arrivals), idle-poll latch clears cleanly.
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
    // 1st call executes immediately at t=300_000.
    await guard.pace({
      pluginId: 'conversation-map',
      server: 'cindy_helper',
      tool: 'list_sessions',
      argsJson: '{}',
      current: () => true,
    });
    executedAt.push(Date.now());

    // Fire 7 unawaited calls every 550ms, saturating maxDelayMs (5_000ms) well before they finish.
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

    // Advance fake clock until all 7 queued calls have been serially paced out.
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
