import { afterEach, describe, expect, it, vi } from 'vitest';

import { XdtHelperToolRegistry } from '../../../../../../packages/lizi-mcps/src/lizi_xdtHelperToolRegistry.js';
import { registerGetTaskDigestTool } from '../../../../../../packages/lizi-mcps/src/xdt-helper/get_task_digest.js';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { GhostIdleReaper } from '../ghostIdleReaper.js';
import { PluginHostToolPollGuard } from '../hostToolPollGuard.js';
import { handlePluginHostToolRequest, type PluginHostToolPorts } from '../hostToolSlot.js';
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
      'resident-node-plugin': 'running',
      'panel-plugin': 'running',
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

    now += 4 * 60_000 + 59_000;
    expect(reaper.sweep()).toEqual([]);

    now += 2_000;
    expect(reaper.sweep()).toEqual(['idle-plugin', 'resident-node-plugin']);
    expect(stopped).toEqual(['idle-plugin', 'resident-node-plugin']);
    expect(states['resident-plugin']).toBe('running');
    expect(states['resident-node-plugin']).toBe('off');
    expect(states['panel-plugin']).toBe('running');
    expect(states['busy-plugin']).toBe('running');
    expect(states['event-plugin']).toBe('running');
    expect(states['recent-plugin']).toBe('running');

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
  it.each([
    { interval: 1_000, valid: true, times: [0, 1000, 2000, 3000, 4000, 6500, 9000, 11500, 14000, 16500], idle: 5 },
    { interval: 3_000, valid: true, times: [0, 3000, 6000, 9000, 12000, 15000], idle: 0 },
    { interval: 1_000, valid: false, times: [0, 1000, 6500, 11500, 16500], idle: 8 },
    { interval: 3_000, valid: false, times: [0, 3000, 9000, 15000], idle: 2 },
    { interval: 3_000, valid: true, times: [0, 3000, 6000, 9000, 12000, 15000], idle: 0, businessError: true },
  ])('dispatches digest polls for 18 seconds (%j)', async ({ interval, valid, times, idle, businessError }) => {
    let now = 0;
    const guard = new PluginHostToolPollGuard({ now: () => now, sleep: async ms => { now += ms; } });
    const ghost = makeGhost('monitor', { agent: { hostTools: ['history'] } });
    const registry = new XdtHelperToolRegistry();
    const taskDigest = vi.fn().mockResolvedValue(businessError
      ? { ok: false, errorCode: 'INVALID_ARGS', message: 'Unknown device' }
      : { ok: true, digest: { session_id: 'task-1', title: 'Test', phase: 'idle' } });
    registerGetTaskDigestTool(registry, { history: {
      taskDigest, listWorkdirs: vi.fn(), listSessions: vi.fn(), getMessages: vi.fn(), searchChatHistory: vi.fn(),
    } });
    const executed: number[] = [];
    const close = vi.fn(async () => {});
    const decisions: boolean[] = [];
    const ports: PluginHostToolPorts = {
      getGhost: () => ghost,
      owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      createRuntime: () => ({
        describe: name => registry.get(name),
        call: (name, args) => {
          executed.push(now);
          return registry.call(name, args);
        },
        close,
      }),
      paceIdlePoll: async input => {
        const decision = await guard.pace(input);
        if (now < 18_000) decisions.push(decision.isIdlePoll);
        return decision;
      },
    };
    const poll = (args: Record<string, string>, current = () => now < 18_000) => handlePluginHostToolRequest('monitor', {
      type: 'host-tool-request', server: 'cindy_helper', tool: 'get_task_digest', args,
    }, current, ports);
    for (let tick = 0; tick < 18_000; tick += interval) {
      now = Math.max(now, tick);
      const result = await poll(valid ? { session_id: 'task-1' } : { id: 'task-1' });
      if (now >= 18_000) break;
      const expected = valid && !businessError ? '"ok":true' : '"INVALID_ARGS"';
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining(expected) });
    }
    expect(executed).toEqual(times);
    expect(decisions).toHaveLength(interval === 1_000 ? 10 : 6);
    expect(decisions.filter(Boolean)).toHaveLength(idle);
    expect(taskDigest).toHaveBeenCalledTimes(valid ? times.length : 0);
    expect(close).toHaveBeenCalledTimes(decisions.length + Number(now >= 18_000));
    if (!valid) {
      expect((await poll({ session_id: 'task-1' }, () => true)).isError).toBeFalsy();
      expect(taskDigest).toHaveBeenCalledOnce();
    }
  });

  it('checks for repeated schema errors again after a queued poll wakes', async () => {
    vi.useFakeTimers();
    const guard = new PluginHostToolPollGuard({ threshold: 3 });
    const poll = () => guard.pace({
      pluginId: 'monitor', server: 'cindy_helper', tool: 'list_sessions', argsJson: '{}', current: () => true,
    });
    const first = await poll();
    const second = await poll();
    const pending = poll();
    first.recordResult!(true);
    second.recordResult!(true);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(await pending).toMatchObject({ rejectInvalidArgs: true, delayMs: 2_500 });
    await vi.advanceTimersByTimeAsync(2_500);
    expect((await poll()).rejectInvalidArgs).toBeUndefined();
  });

  it.each(['get_task_digest', 'list_sessions', 'get_session_runtime'])('isolates consecutive input errors and resets on foreground activity for %s', async tool => {
    let foreground = false;
    let now = 0;
    const guard = new PluginHostToolPollGuard({ now: () => now, isForegroundActive: () => foreground });
    const poll = (argsJson = '{}', pluginId = 'monitor') => guard.pace({
      pluginId, server: 'cindy_helper', tool, argsJson, current: () => true,
    });
    (await poll()).recordResult!(true);
    now += 3_000;
    (await poll()).recordResult!(false);
    now += 3_000;
    (await poll()).recordResult!(true);
    now += 3_000;
    (await poll()).recordResult!(true);
    expect(await poll()).toMatchObject({ rejectInvalidArgs: true, isIdlePoll: true });
    expect((await poll('{"id":"second"}')).isIdlePoll).toBe(false);
    expect((await poll('{}', 'another')).isIdlePoll).toBe(false);
    foreground = true;
    expect(await poll()).toEqual({ paced: false, delayMs: 0, suppressInfoLog: false, isIdlePoll: false });
    foreground = false;
    now += 3_000;
    expect((await poll()).isIdlePoll).toBe(false);
  });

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
      recordResult: expect.any(Function),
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
