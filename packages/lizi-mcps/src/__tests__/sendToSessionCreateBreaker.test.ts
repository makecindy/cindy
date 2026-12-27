import { describe, expect, it, vi } from 'vitest';

import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { XdtHelperToolResult } from '../lizi_xdtHelperToolRegistry.js';
import {
  registerSendToSessionTool,
  type SendToSessionCallback,
} from '../xdt-helper/send_to_session.js';
import { createSendToSessionCreateDeduplicator } from '../xdt-helper/sendToSessionCreateIdempotency.js';
import {
  computeSendToSessionMaxConcurrentRunning,
  createSendToSessionCreateBreaker,
  formatSendToSessionCreateBreakerMessage,
  type SendToSessionCreateBreakerReason,
  type SendToSessionCreateBreakerTrippedEvent,
} from '../xdt-helper/sendToSessionCreateBreaker.js';

type SendResult = Awaited<ReturnType<SendToSessionCallback>>;

function parseToolResult(result: XdtHelperToolResult): Record<string, unknown> {
  const [block] = result.content;
  if (!block || block.type !== 'text') {
    throw new Error('Expected text content block');
  }
  return JSON.parse(block.text) as Record<string, unknown>;
}

function createdResult(id: string): SendResult {
  return {
    ok: true,
    targetSessionId: id,
    agentKind: 'claude-code',
    wakeKind: 'created',
    targetTitle: id,
    targetLastUserSendAt: null,
  };
}

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

describe('computeSendToSessionMaxConcurrentRunning', () => {
  it('scales concurrency cap by machine memory and tightens under severe memory pressure', () => {
    expect(computeSendToSessionMaxConcurrentRunning({
      totalMemBytes: 16 * GIB,
      freeMemBytes: 4 * GIB,
      cpuCount: 8,
      platform: 'darwin',
      envOverride: '',
    })).toBe(10);

    expect(computeSendToSessionMaxConcurrentRunning({
      totalMemBytes: 24 * GIB,
      freeMemBytes: 6 * GIB,
      cpuCount: 10,
      platform: 'darwin',
      envOverride: '',
    })).toBe(12);

    expect(computeSendToSessionMaxConcurrentRunning({
      totalMemBytes: 32 * GIB,
      freeMemBytes: 8 * GIB,
      cpuCount: 12,
      platform: 'darwin',
      envOverride: '',
    })).toBe(16);

    expect(computeSendToSessionMaxConcurrentRunning({
      totalMemBytes: 128 * GIB,
      freeMemBytes: 40 * GIB,
      cpuCount: 24,
      platform: 'darwin',
      envOverride: '',
    })).toBe(24);

    expect(computeSendToSessionMaxConcurrentRunning({
      totalMemBytes: 64 * GIB,
      freeMemBytes: 128 * MIB,
      cpuCount: 16,
      platform: 'darwin',
      envOverride: '',
    })).toBe(12);

    expect(computeSendToSessionMaxConcurrentRunning({
      totalMemBytes: 32 * GIB,
      freeMemBytes: 512 * MIB,
      cpuCount: 12,
      platform: 'linux',
      envOverride: '',
    })).toBe(8);
  });

  it('honors valid integer envOverride clamped to 64 and ignores invalid values', () => {
    expect(computeSendToSessionMaxConcurrentRunning({ envOverride: '5' })).toBe(5);
    expect(computeSendToSessionMaxConcurrentRunning({ envOverride: '120' })).toBe(64);
    expect(computeSendToSessionMaxConcurrentRunning({
      totalMemBytes: 16 * GIB,
      freeMemBytes: 4 * GIB,
      cpuCount: 8,
      platform: 'darwin',
      envOverride: '0',
    })).toBe(10);
  });
});

describe('createSendToSessionCreateBreaker', () => {
  it('allows normal relaxed power-user bursts without tripping and blocks excess caller burst with retry_after_seconds', async () => {
    let clock = 1_000_000;
    const tripped: SendToSessionCreateBreakerTrippedEvent[] = [];
    const breaker = createSendToSessionCreateBreaker({
      now: () => clock,
      listActiveSessionIds: () => ['a', 'b', 'c', 'd', 'e'],
      limits: { maxConcurrentRunning: 12 },
      onTripped: (event) => tripped.push(event),
    });

    let seq = 0;
    const sendToSession = vi.fn<SendToSessionCallback>(async () => createdResult(`task-${++seq}`));
    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'buddy-a', agentKind: 'claude-code', workingDir: '/repo' }),
      sendToSession,
      createBreaker: breaker,
    });

    for (let i = 0; i < 12; i += 1) {
      clock += 1_000;
      const payload = parseToolResult(await registry.call('send_to_session', { message: `job ${i}` }));
      expect(payload.ok).toBe(true);
    }

    clock += 1_000;
    const blocked = parseToolResult(await registry.call('send_to_session', { message: 'job 13' }));
    const blockedData = blocked.data as Record<string, unknown>;
    expect(blocked.ok).toBe(false);
    expect(blocked.errorCode).toBe('RATE_LIMITED');
    expect(blockedData.breaker_reason).toBe('caller_burst_limit');
    expect(blockedData.current).toBe(12);
    expect(blockedData.limit).toBe(12);
    expect(String(blockedData.hint)).not.toContain('派生任务沿来源链累计深度');
    expect(String(blockedData.hint)).not.toContain('手动新建独立任务');
    expect(typeof blockedData.retry_after_seconds).toBe('number');
    expect(Number(blockedData.retry_after_seconds)).toBeGreaterThan(500);
    expect(sendToSession).toHaveBeenCalledTimes(12);
    expect(tripped).toHaveLength(1);

    const existingMsg = parseToolResult(
      await registry.call('send_to_session', { target_session_id: 'task-1', message: 'follow up' }),
    );
    expect(existingMsg.ok).toBe(true);
    expect(sendToSession).toHaveBeenCalledTimes(13);

    clock += 10 * 60_000;
    const recovered = parseToolResult(await registry.call('send_to_session', { message: 'after window' }));
    expect(recovered.ok).toBe(true);
    expect(sendToSession).toHaveBeenCalledTimes(14);
  });

  it('enforces host-wide limits even when rotating across multiple callers', async () => {
    let clock = 2_000_000;
    const breaker = createSendToSessionCreateBreaker({
      now: () => clock,
      limits: {
        callerBurstLimit: 4,
        hostBurstLimit: 6,
        callerHourlyLimit: 20,
        hostHourlyLimit: 20,
        callerDailyLimit: 40,
        hostDailyLimit: 40,
      },
    });
    let seq = 0;
    const runCreate = (callerKey: string) =>
      breaker.run({
        callerKey,
        isLocalTarget: true,
        execute: async () => createdResult(`t-${++seq}`),
        cancelledResult: () => ({ ok: false as const, errorCode: 'REQUEST_CANCELLED' as const, message: 'cancelled' }),
        rejectedResult: (r) => ({ ok: false as const, errorCode: 'RATE_LIMITED' as const, message: r.message, breakerRejection: r }),
      });

    for (let i = 0; i < 3; i += 1) {
      expect((await runCreate('session:a')).ok).toBe(true);
      expect((await runCreate('session:b')).ok).toBe(true);
    }

    const hit = await runCreate('session:c');
    expect(hit.ok).toBe(false);
    if (!hit.ok) {
      expect(hit.errorCode).toBe('RATE_LIMITED');
      expect(hit.breakerRejection?.reason).toBe('host_burst_limit');
      expect(hit.breakerRejection?.current).toBe(6);
      expect(hit.breakerRejection?.limit).toBe(6);
    }
  });

  it('counts concurrent in-flight creations atomically to stop single-turn parallel storms', async () => {
    const breaker = createSendToSessionCreateBreaker({
      limits: {
        callerBurstLimit: 3,
        hostBurstLimit: 10,
      },
    });
    const releases: Array<() => void> = [];
    let started = 0;

    const calls = Array.from({ length: 6 }, (_, i) =>
      breaker.run({
        callerKey: 'session:storm',
        isLocalTarget: true,
        execute: () =>
          new Promise<SendResult>((resolve) => {
            started += 1;
            releases.push(() => resolve(createdResult(`storm-${i}`)));
          }),
        cancelledResult: () => ({ ok: false as const, errorCode: 'REQUEST_CANCELLED' as const, message: 'cancelled' }),
        rejectedResult: (r) => ({ ok: false as const, errorCode: 'RATE_LIMITED' as const, message: r.message, breakerRejection: r }),
      }),
    );

    await Promise.resolve();
    expect(started).toBe(3);
    for (const release of releases) release();
    const results = await Promise.all(calls);
    const okCount = results.filter((r) => r.ok).length;
    const blocked = results.filter((r) => !r.ok);
    expect(okCount).toBe(3);
    expect(blocked).toHaveLength(3);
    for (const item of blocked) {
      if (!item.ok) {
        expect(item.errorCode).toBe('RATE_LIMITED');
        expect(item.breakerRejection?.reason).toBe('caller_burst_limit');
      }
    }
  });

  it('gates local creates by live running concurrency without blocking remote-device creates', async () => {
    let running = 10;
    const breaker = createSendToSessionCreateBreaker({
      listActiveSessionIds: () => Array.from({ length: running }, (_, index) => `running-${index}`),
      limits: { maxConcurrentRunning: 10 },
    });
    let seq = 0;
    const sendToSession = vi.fn<SendToSessionCallback>(async () => createdResult(`task-${++seq}`));
    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'disp-1', agentKind: 'claude-code', workingDir: '/repo' }),
      sendToSession,
      createBreaker: breaker,
      isLocalDevice: (device) => device === 'self-device-id',
    });

    const localBlocked = parseToolResult(await registry.call('send_to_session', { message: 'local job' }));
    expect(localBlocked.ok).toBe(false);
    expect(localBlocked.errorCode).toBe('RATE_LIMITED');
    expect((localBlocked.data as Record<string, unknown>).breaker_reason).toBe('concurrency_limit');

    const selfDeviceBlocked = parseToolResult(
      await registry.call('send_to_session', { device: 'self-device-id', message: 'self job' }),
    );
    expect(selfDeviceBlocked.ok).toBe(false);
    expect((selfDeviceBlocked.data as Record<string, unknown>).breaker_reason).toBe('concurrency_limit');

    const remoteAllowed = parseToolResult(
      await registry.call('send_to_session', { device: 'other-computer', message: 'offload job' }),
    );
    expect(remoteAllowed.ok).toBe(true);

    running = 9;
    const localRecovered = parseToolResult(await registry.call('send_to_session', { message: 'local resumed' }));
    expect(localRecovered.ok).toBe(true);
  });

  it('blocks recursive delegation chains at maxDelegationDepth', async () => {
    const breaker = createSendToSessionCreateBreaker({
      readDelegationDepth: async (sessionId) => (sessionId === 'deep-child' ? 4 : 1),
      limits: { maxDelegationDepth: 4 },
    });
    const sendToSession = vi.fn<SendToSessionCallback>(async () => createdResult('task-next'));
    const registry = new XdtHelperToolRegistry();
    let currentSessionId = 'shallow-child';
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: currentSessionId, agentKind: 'claude-code', workingDir: '/repo' }),
      sendToSession,
      createBreaker: breaker,
    });

    const ok = parseToolResult(await registry.call('send_to_session', { message: 'allowed hop' }));
    expect(ok.ok).toBe(true);

    currentSessionId = 'deep-child';
    const blocked = parseToolResult(await registry.call('send_to_session', { message: 'too deep' }));
    const blockedData = blocked.data as Record<string, unknown>;
    expect(blocked.ok).toBe(false);
    expect(blocked.errorCode).toBe('RATE_LIMITED');
    expect(blockedData.breaker_reason).toBe('delegation_depth_limit');
    expect(blockedData.current).toBe(4);
    expect(blockedData.limit).toBe(4);
    const depthHint = String(blockedData.hint);
    expect(depthHint).toContain('当前任务的嵌套派单深度已达 4 层（上限 4 层）');
    expect(depthHint).toContain('派生任务沿来源链累计深度');
    expect(depthHint).toContain('界面手动新建独立任务');
    expect(depthHint).toContain('从 0 层重新计算');
    expect(depthHint).toContain('继续给已有任务发消息');
    expect(depthHint).toContain('请勿循环重试');
    expect(sendToSession).toHaveBeenCalledTimes(1);

    const otherReasons: SendToSessionCreateBreakerReason[] = [
      'concurrency_limit',
      'caller_burst_limit',
      'host_burst_limit',
      'caller_hourly_limit',
      'host_hourly_limit',
      'caller_daily_limit',
      'host_daily_limit',
    ];
    for (const reason of otherReasons) {
      const message = formatSendToSessionCreateBreakerMessage({ reason, current: 4, limit: 4 });
      expect(message).not.toContain('派生任务沿来源链累计深度');
      expect(message).not.toContain('手动新建独立任务');
      expect(message).not.toContain('从 0 层重新计算');
    }
  });

  it('reads maxDelegationDepth dynamically, honors 0 as unlimited depth, and falls back to 4 on invalid values', async () => {
    let maxDepth: number = 4;
    const seenMaxHops: number[] = [];
    const breaker = createSendToSessionCreateBreaker({
      readDelegationDepth: async (sessionId, maxHops) => {
        seenMaxHops.push(maxHops);
        return sessionId === 'deep-child' ? 4 : 1;
      },
      limits: { maxDelegationDepth: () => maxDepth, callerBurstLimit: 100, hostBurstLimit: 100 },
    });
    let seq = 0;
    const sendToSession = vi.fn<SendToSessionCallback>(async () => createdResult(`task-${++seq}`));
    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'deep-child', agentKind: 'claude-code', workingDir: '/repo' }),
      sendToSession,
      createBreaker: breaker,
    });

    const blockedAtFour = parseToolResult(await registry.call('send_to_session', { message: 'blocked at four' }));
    expect(blockedAtFour.ok).toBe(false);
    expect(blockedAtFour.errorCode).toBe('RATE_LIMITED');
    expect((blockedAtFour.data as Record<string, unknown>).breaker_reason).toBe('delegation_depth_limit');
    expect((blockedAtFour.data as Record<string, unknown>).current).toBe(4);
    expect((blockedAtFour.data as Record<string, unknown>).limit).toBe(4);
    expect(sendToSession).not.toHaveBeenCalled();

    maxDepth = 5;
    const allowedAtFive = parseToolResult(await registry.call('send_to_session', { message: 'allowed at five' }));
    expect(allowedAtFive.ok).toBe(true);
    expect(sendToSession).toHaveBeenCalledTimes(1);
    expect(seenMaxHops).toEqual([4, 5]);

    maxDepth = Number.NaN;
    const invalidFallsBack = parseToolResult(await registry.call('send_to_session', { message: 'invalid fallback' }));
    expect(invalidFallsBack.ok).toBe(false);
    expect(invalidFallsBack.errorCode).toBe('RATE_LIMITED');
    expect((invalidFallsBack.data as Record<string, unknown>).breaker_reason).toBe('delegation_depth_limit');
    expect((invalidFallsBack.data as Record<string, unknown>).limit).toBe(4);
    expect(seenMaxHops).toEqual([4, 5, 4]);
    expect(sendToSession).toHaveBeenCalledTimes(1);

    maxDepth = 0;
    const unlimitedBreaker = createSendToSessionCreateBreaker({
      readDelegationDepth: async (_sessionId, maxHops) => {
        seenMaxHops.push(maxHops);
        return 99;
      },
      limits: { maxDelegationDepth: () => maxDepth, callerBurstLimit: 1, hostBurstLimit: 10 },
    });
    const unlimitedSend = vi.fn<SendToSessionCallback>(async () => createdResult('unlimited-created'));
    const unlimitedRegistry = new XdtHelperToolRegistry();
    registerSendToSessionTool(unlimitedRegistry, {
      getSessionContext: () => ({ sessionId: 'deep-child', agentKind: 'claude-code', workingDir: '/repo' }),
      sendToSession: unlimitedSend,
      createBreaker: unlimitedBreaker,
    });
    const unlimited = parseToolResult(await unlimitedRegistry.call('send_to_session', { message: 'deep allowed' }));
    expect(unlimited.ok).toBe(true);
    expect(unlimitedSend).toHaveBeenCalledTimes(1);
    expect(seenMaxHops).toEqual([4, 5, 4]);
    const burstStillActive = parseToolResult(await unlimitedRegistry.call('send_to_session', { message: 'burst blocked' }));
    expect(burstStillActive.ok).toBe(false);
    expect((burstStillActive.data as Record<string, unknown>).breaker_reason).toBe('caller_burst_limit');
    expect(unlimitedSend).toHaveBeenCalledTimes(1);

    const busyBreaker = createSendToSessionCreateBreaker({
      listActiveSessionIds: () => ['busy-task'],
      limits: { maxDelegationDepth: () => 0, maxConcurrentRunning: 1 },
    });
    const concurrencyBlocked = await busyBreaker.run<SendResult>({
      callerKey: 'session:deep-child',
      callerSessionId: 'deep-child',
      isLocalTarget: true,
      execute: async () => createdResult('never'),
      cancelledResult: () => ({ ok: false as const, errorCode: 'REQUEST_CANCELLED' as const, message: 'cancelled' }),
      rejectedResult: (r) => ({ ok: false as const, errorCode: 'RATE_LIMITED' as const, message: r.message, breakerRejection: r }),
    });
    expect(concurrencyBlocked.ok).toBe(false);
    if (!concurrencyBlocked.ok) {
      expect(concurrencyBlocked.breakerRejection?.reason).toBe('concurrency_limit');
    }
  });

  it('allows creation when the checks fail and logs only throttled, controlled diagnostics', async () => {
    let clock = 0;
    const onCheckDegraded = vi.fn();
    const breaker = createSendToSessionCreateBreaker({
      now: () => clock,
      readDelegationDepth: async () => {
        throw new Error('query contained private data', {
          cause: Object.assign(new Error('database path'), { code: 'SQLITE_BUSY' }),
        });
      },
      listActiveSessionIds: () => { throw new Error('private runtime error'); },
      onCheckDegraded,
    });
    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'caller', agentKind: 'claude-code', workingDir: '/repo' }),
      sendToSession: async () => createdResult('task-next'),
      createBreaker: breaker,
    });

    for (const elapsed of [0, 1, 60_000]) {
      clock = elapsed;
      expect(parseToolResult(await registry.call('send_to_session', { message: 'create' })).ok).toBe(true);
    }
    const events = [
      [{ stage: 'delegation_depth', errorCode: 'SQLITE_BUSY' }],
      [{ stage: 'active_session_count', errorCode: 'CHECK_FAILED' }],
    ];
    expect(onCheckDegraded.mock.calls).toEqual([...events, ...events]);
  });

  it('does not log a cancelled delegation depth lookup as degraded', async () => {
    const controller = new AbortController();
    const onCheckDegraded = vi.fn();
    const breaker = createSendToSessionCreateBreaker({
      readDelegationDepth: async () => {
        controller.abort();
        throw controller.signal.reason;
      },
      onCheckDegraded,
    });
    const execute = vi.fn(async () => createdResult('task-next'));
    const cancelled = { ok: false as const, errorCode: 'REQUEST_CANCELLED' as const, message: 'cancelled' };
    expect(await breaker.run<SendResult>({
      callerKey: 'caller',
      callerSessionId: 'caller',
      isLocalTarget: true,
      signal: controller.signal,
      execute,
      rejectedResult: () => { throw new Error('Unexpected rejection'); },
      cancelledResult: () => cancelled,
    })).toEqual(cancelled);
    expect(execute).not.toHaveBeenCalled();
    expect(onCheckDegraded).not.toHaveBeenCalled();
  });

  it('counts each live or reserved slot once and charges allocations when delivery fails', async () => {
    const caller = 'caller';
    const activeSessions = new Set([caller]);
    const breaker = createSendToSessionCreateBreaker({
      listActiveSessionIds: () => activeSessions,
      limits: { maxConcurrentRunning: 3, callerBurstLimit: 2 },
    });
    const registry = new XdtHelperToolRegistry();
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const sendToSession = vi.fn<SendToSessionCallback>(async ({ message, onLocalSessionAllocationChanged }) => {
      if (message === 'first') {
        onLocalSessionAllocationChanged?.('first-task');
        activeSessions.add('first-task');
        entered.resolve();
        await finish.promise;
        activeSessions.delete('first-task');
        return { ok: false, errorCode: 'AGENT_NOT_READY', message: 'First send failed' };
      }
      return createdResult('second-task');
    });
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: caller, agentKind: 'claude-code', workingDir: '/repo' }),
      sendToSession,
      createBreaker: breaker,
    });

    const first = registry.call('send_to_session', { message: 'first' });
    await entered.promise;
    try {
      expect(parseToolResult(await registry.call('send_to_session', { message: 'second' })).ok).toBe(true);
    } finally {
      finish.resolve();
    }
    expect(parseToolResult(await first).errorCode).toBe('AGENT_NOT_READY');
    const blocked = parseToolResult(await registry.call('send_to_session', { message: 'third' }));
    expect(blocked).toMatchObject({ errorCode: 'RATE_LIMITED', data: { breaker_reason: 'caller_burst_limit', current: 2 } });
    expect(sendToSession).toHaveBeenCalledTimes(2);
  });

  it('releases creation quota only when a provisional allocation was confirmed rolled back', async () => {
    const breaker = createSendToSessionCreateBreaker({
      limits: { callerBurstLimit: 1, hostBurstLimit: 1 },
    });
    const registry = new XdtHelperToolRegistry();
    const sendToSession = vi.fn<SendToSessionCallback>(async ({ message, onLocalSessionAllocationChanged }) => {
      onLocalSessionAllocationChanged?.(message);
      if (message === 'rolled-back') onLocalSessionAllocationChanged?.(null);
      return { ok: false, errorCode: 'WORKTREE_UNAVAILABLE', message: 'Worktree failed' };
    });
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'caller', agentKind: 'claude-code', workingDir: '/repo' }),
      sendToSession,
      createBreaker: breaker,
    });

    for (const message of ['rolled-back', 'rolled-back', 'retained']) {
      expect(parseToolResult(await registry.call('send_to_session', { message })).errorCode).toBe('WORKTREE_UNAVAILABLE');
    }
    expect(parseToolResult(await registry.call('send_to_session', { message: 'blocked' })).errorCode).toBe('RATE_LIMITED');
    expect(sendToSession).toHaveBeenCalledTimes(3);
  });

  it('does not consume quota on definite validation failures, does consume on uncertain outcomes, and isolates account scopes', async () => {
    let scopeKey = 'account-1';
    const breaker = createSendToSessionCreateBreaker({
      getScopeKey: () => scopeKey,
      limits: { callerBurstLimit: 2, hostBurstLimit: 10 },
    });

    const failInvalid = await breaker.run<SendResult>({
      callerKey: 'session:1',
      isLocalTarget: true,
      execute: async () => ({ ok: false as const, errorCode: 'INVALID_ARGS' as const, message: 'bad args' }),
      cancelledResult: () => ({ ok: false as const, errorCode: 'REQUEST_CANCELLED' as const, message: 'cancelled' }),
      rejectedResult: (r) => ({ ok: false as const, errorCode: 'RATE_LIMITED' as const, message: r.message, breakerRejection: r }),
    });
    expect(failInvalid.ok).toBe(false);

    await expect(
      breaker.run<SendResult>({
        callerKey: 'session:1',
        isLocalTarget: true,
        execute: async () => {
          throw new Error('boom');
        },
        cancelledResult: () => ({ ok: false as const, errorCode: 'REQUEST_CANCELLED' as const, message: 'cancelled' }),
        rejectedResult: (r) => ({ ok: false as const, errorCode: 'RATE_LIMITED' as const, message: r.message, breakerRejection: r }),
      }),
    ).rejects.toThrow('boom');

    const uncertain = await breaker.run<SendResult>({
      callerKey: 'session:1',
      isLocalTarget: true,
      execute: async () => ({
        ok: false as const,
        errorCode: 'DELIVERY_UNKNOWN' as const,
        message: 'unknown',
      }),
      cancelledResult: () => ({ ok: false as const, errorCode: 'REQUEST_CANCELLED' as const, message: 'cancelled' }),
      rejectedResult: (r) => ({ ok: false as const, errorCode: 'RATE_LIMITED' as const, message: r.message, breakerRejection: r }),
    });
    expect(uncertain.ok).toBe(false);

    const okOne = await breaker.run({
      callerKey: 'session:1',
      isLocalTarget: true,
      execute: async () => createdResult('t-ok'),
      cancelledResult: () => ({ ok: false as const, errorCode: 'REQUEST_CANCELLED' as const, message: 'cancelled' }),
      rejectedResult: (r) => ({ ok: false as const, errorCode: 'RATE_LIMITED' as const, message: r.message, breakerRejection: r }),
    });
    expect(okOne.ok).toBe(true);

    const tripped = await breaker.run({
      callerKey: 'session:1',
      isLocalTarget: true,
      execute: async () => createdResult('t-blocked'),
      cancelledResult: () => ({ ok: false as const, errorCode: 'REQUEST_CANCELLED' as const, message: 'cancelled' }),
      rejectedResult: (r) => ({ ok: false as const, errorCode: 'RATE_LIMITED' as const, message: r.message, breakerRejection: r }),
    });
    expect(tripped.ok).toBe(false);
    if (!tripped.ok) expect(tripped.errorCode).toBe('RATE_LIMITED');

    scopeKey = 'account-2';
    const otherAccount = await breaker.run({
      callerKey: 'session:1',
      isLocalTarget: true,
      execute: async () => createdResult('t-other-account'),
      cancelledResult: () => ({ ok: false as const, errorCode: 'REQUEST_CANCELLED' as const, message: 'cancelled' }),
      rejectedResult: (r) => ({ ok: false as const, errorCode: 'RATE_LIMITED' as const, message: r.message, breakerRejection: r }),
    });
    expect(otherAccount.ok).toBe(true);

    scopeKey = 'account-1';
    breaker.clear();
    const afterClear = await breaker.run({
      callerKey: 'session:1',
      isLocalTarget: true,
      execute: async () => createdResult('t-after-clear'),
      cancelledResult: () => ({ ok: false as const, errorCode: 'REQUEST_CANCELLED' as const, message: 'cancelled' }),
      rejectedResult: (r) => ({ ok: false as const, errorCode: 'RATE_LIMITED' as const, message: r.message, breakerRejection: r }),
    });
    expect(afterClear.ok).toBe(true);
  });

  it('allows cached idempotency_key replays without double-counting and throttles repeated onTripped logs', async () => {
    let clock = 5_000_000;
    const tripped: SendToSessionCreateBreakerTrippedEvent[] = [];
    const breaker = createSendToSessionCreateBreaker({
      now: () => clock,
      limits: { callerBurstLimit: 1, hostBurstLimit: 10, logThrottleMs: 60_000 },
      onTripped: (event) => tripped.push(event),
    });
    const dedup = createSendToSessionCreateDeduplicator({ now: () => clock });
    let seq = 0;
    const sendToSession = vi.fn<SendToSessionCallback>(async () => createdResult(`idem-${++seq}`));
    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'disp-idem', agentKind: 'claude-code', workingDir: '/repo' }),
      sendToSession,
      createDeduplicator: dedup,
      createBreaker: breaker,
    });

    const first = parseToolResult(
      await registry.call('send_to_session', { message: 'job 1', idempotency_key: 'k-1' }),
    );
    expect(first.ok).toBe(true);
    expect(first.target_session_id).toBe('idem-1');

    const replay = parseToolResult(
      await registry.call('send_to_session', { message: 'job 1', idempotency_key: 'k-1' }),
    );
    expect(replay.ok).toBe(true);
    expect(replay.target_session_id).toBe('idem-1');
    expect(sendToSession).toHaveBeenCalledTimes(1);

    const blocked1 = parseToolResult(
      await registry.call('send_to_session', { message: 'job 2', idempotency_key: 'k-2' }),
    );
    const blocked2 = parseToolResult(
      await registry.call('send_to_session', { message: 'job 3', idempotency_key: 'k-3' }),
    );
    expect(blocked1.errorCode).toBe('RATE_LIMITED');
    expect(blocked2.errorCode).toBe('RATE_LIMITED');
    expect(tripped).toHaveLength(1);

    clock += 60_000;
    const blocked3 = parseToolResult(
      await registry.call('send_to_session', { message: 'job 4', idempotency_key: 'k-4' }),
    );
    expect(blocked3.errorCode).toBe('RATE_LIMITED');
    expect(tripped).toHaveLength(2);
  });
});
