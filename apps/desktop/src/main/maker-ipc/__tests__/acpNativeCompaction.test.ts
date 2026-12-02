/**
 * 测试价值
 * - 生产入口与可观察结果：compactAcpSessionNatively（register.ts compactAcpSessionFromHost 在交接重建前
 *   调用，界面压缩入口、任务里的 `/compact` 与 Agent 的 control_session 共用）。断言何时在原生会话里压缩
 *   （返回结果，不走交接、不关会话）、何时返回 null 交回原有交接重建，以及错误语义。
 * - Bug／规则依据：2026-11-30 群反馈，Antigravity 任务一键压缩关掉原生会话、换成交接摘要，丢上下文与缓存；
 *   docs/plans/acp-plugin-bridge.md「插件引擎原生压缩（2026-11-30）」。
 * - 现有覆盖缺口：插件引擎压缩此前只有交接重建一条路，没有任何测试经过宿主分流。
 * - 最小失败输入：本机、空闲、有原生会话、引擎上报了 `/compact` 的插件引擎任务（改前必走交接重建）。
 * - tier：unit（依赖注入的内存假会话，无 Electron、无数据库、无真实等待）。
 * - 实测耗时：pnpm --dir apps/desktop exec vitest run src/main/maker-ipc/__tests__/acpNativeCompaction.test.ts 约 1 秒。
 */
import { describe, expect, it, vi } from 'vitest';
import type { ManualCompactResult } from '@cindy/maker-core';
import {
  compactAcpSessionNatively,
  type AcpCompactableSession,
  type AcpCompactionRow,
} from '../acpNativeCompaction';

function notSupported(): Error {
  // Same name and capability as maker-core's NotSupportedError, thrown before anything is sent.
  return Object.assign(new Error("Capability 'manualCompact' not supported"), { name: 'NotSupportedError', capability: 'manualCompact' });
}

function harness(options: {
  row?: Partial<AcpCompactionRow> | null;
  live?: boolean;
  running?: boolean;
  pendingHandoff?: boolean;
  compact?: (instructions?: string) => Promise<ManualCompactResult>;
  restoreFails?: boolean;
} = {}) {
  const row: AcpCompactionRow | undefined = options.row === null ? undefined : {
    status: 'active', remoteHostId: null, agentDeviceId: null, sdkSessionId: 'native-1', contextTokens: 200_000, ...options.row,
  };
  const compactSession = vi.fn(async (instructions?: string, beforeDispatch?: () => Promise<void>) => {
    await beforeDispatch?.();
    return options.compact ? options.compact(instructions) : { tokensBefore: 120_000 };
  });
  const session: AcpCompactableSession = { agentKind: 'acp', isTurnRunning: () => options.running === true, compactSession };
  const live = options.live === false ? undefined : session;
  const restore = vi.fn(async () => {
    if (options.restoreFails) throw new Error('resume failed');
    return session;
  });
  const release = vi.fn(async () => {});
  const order: string[] = [];
  const hooks = {
    beforeMutation: vi.fn(async () => { order.push('beforeMutation'); }),
    beforeDelivery: vi.fn(async () => { order.push('beforeDelivery'); }),
  };
  const log = { info: vi.fn(), warn: vi.fn() };
  const run = (instructions?: string) => compactAcpSessionNatively('task-1', instructions, hooks, {
    readRow: async () => row,
    getLive: () => live,
    hasPendingHandoff: async () => options.pendingHandoff === true,
    restore,
    release,
    log,
  });
  return { run, compactSession, restore, release, hooks, order, log };
}

describe('plugin engine manual compaction in its own session', () => {
  it('compacts a live task natively, guarded like the built-in engines, and keeps the session', async () => {
    const h = harness();
    await expect(h.run()).resolves.toEqual({ result: { tokensBefore: 120_000 } });
    expect(h.compactSession).toHaveBeenCalledWith(undefined, h.hooks.beforeDelivery);
    expect(h.order).toEqual(['beforeMutation', 'beforeDelivery']);
    // release only closes a runtime restored for this action; the live one is left running.
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('restores a task that is not in memory first, and reports the saved usage when the engine has not yet', async () => {
    const h = harness({ live: false, compact: async () => ({}) });
    await expect(h.run()).resolves.toEqual({ result: { tokensBefore: 200_000 } });
    expect(h.restore).toHaveBeenCalledWith('task-1');
    expect(h.release).toHaveBeenCalledTimes(1);
    const noop = harness({ live: false, compact: async () => ({ noop: true }) });
    await expect(noop.run()).resolves.toEqual({ result: { noop: true } });
  });

  it.each([
    { name: 'the agent has no /compact', options: { compact: async () => { throw notSupported(); } }, restored: true },
    { name: 'the native session cannot be restored', options: { live: false, restoreFails: true }, restored: true },
    { name: 'a handoff waits for the next send', options: { pendingHandoff: true }, restored: false },
    { name: 'there is no native session yet', options: { live: false, row: { sdkSessionId: null } }, restored: false },
    // Their errors stay those of the handoff path (NOT_FOUND, PRECONDITION_FAILED, UNSUPPORTED_CAPABILITY).
    { name: 'the task is gone', options: { row: null }, restored: false },
    { name: 'the task is archived', options: { row: { status: 'archived' } }, restored: false },
    { name: 'a turn is running', options: { running: true }, restored: false },
    { name: 'the engine runs on another computer', options: { row: { agentDeviceId: 'device-2' } }, restored: false },
    { name: 'the task is on SSH', options: { row: { remoteHostId: 'ssh-1' } }, restored: false },
  ])('leaves the handoff rebuild in place when $name', async ({ options, restored }) => {
    const h = harness(options as Parameters<typeof harness>[0]);
    await expect(h.run()).resolves.toBeNull();
    expect(h.restore).toHaveBeenCalledTimes(restored ? 1 : 0);
    // Anything restored to look is closed again before the handoff path runs.
    expect(h.release).toHaveBeenCalledTimes(restored ? 1 : 0);
  });

  it('reports failures instead of falling back to the handoff, which would drop the native context', async () => {
    const focused = harness({
      compact: async () => { throw Object.assign(new Error('takes no focus instructions'), { code: 'UNSUPPORTED_CAPABILITY' }); },
    });
    await expect(focused.run('keep the API notes')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    const failed = harness({ live: false, compact: async () => { throw new Error('The agent process ended unexpectedly.'); } });
    await expect(failed.run()).rejects.toThrow('ended unexpectedly');
    expect(failed.release).toHaveBeenCalledTimes(1);
  });
});
