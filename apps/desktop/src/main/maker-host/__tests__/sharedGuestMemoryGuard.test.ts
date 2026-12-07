/*
 * 测试价值
 * - 生产入口与可观察结果：withBlockedSharedGuestMemory / assertSharedGuestMemoryAllowed /
 *   isSharedGuestMemoryBlocked（共享任务访客轮次在引擎不支持逐轮权限策略或无法从 Full access
 *   降级时的 fail-closed 兜底守卫）。
 * - Bug／规则依据：docs/product-rules/cindy-memory.md §7 — 访客轮次绝不能绕过所有者确认
 *   读写 cindy_memory；无法挂载逐轮确认策略时必须在 MCP 层直接拒绝并在轮次结束/关闭后自动释放。
 * - 最小失败输入：不支持 turnPermissionPolicy 的模拟会话发出访客轮次 → 期间拒绝记忆访问 →
 *   终态事件 / 状态关闭 / 进入下一轮后立即恢复放行；未 accepted 或抛错不残留拦截。
 * - tier：unit（纯内存，无 I/O，耗时 < 20ms）。
 */

import { describe, expect, it } from 'vitest';
import type { AgentEvent, Session, SessionStatus } from '@cindy/maker-core';

import {
  assertSharedGuestMemoryAllowed,
  isSharedGuestMemoryBlocked,
  withBlockedSharedGuestMemory,
} from '../sharedGuestMemoryGuard.js';

function createMockSession(id: string) {
  let generation = 1;
  let status: SessionStatus = 'active';
  let terminal: { generation: number; kind: 'none' | 'done' | 'error' } = { generation: 0, kind: 'none' };
  const eventListeners = new Set<(event: AgentEvent) => void>();
  const statusListeners = new Set<(next: SessionStatus) => void>();

  const session = {
    id,
    instanceId: `inst-${id}`,
    getStatus: () => status,
    getTurnGeneration: () => generation,
    getObservedCurrentTurnTerminal: () => terminal,
    onEvent: (fn: (event: AgentEvent) => void) => {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    onStatusChange: (fn: (next: SessionStatus) => void) => {
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    },
  } as unknown as Session;

  return {
    session,
    advanceGeneration() {
      generation += 1;
    },
    emitDone() {
      terminal = { generation, kind: 'done' };
      const event = {
        type: 'done',
        source: 'claude-code',
        sessionInstanceId: session.instanceId,
        sessionTurnGeneration: generation,
        data: {},
      } as unknown as AgentEvent;
      for (const fn of [...eventListeners]) fn(event);
    },
    setStatus(next: SessionStatus) {
      status = next;
      for (const fn of [...statusListeners]) fn(next);
    },
  };
}

describe('sharedGuestMemoryGuard', () => {
  it('blocks cindy_memory during an unguarded guest turn and releases on terminal done event', async () => {
    const mock = createMockSession('shared-guest-1');
    expect(isSharedGuestMemoryBlocked('shared-guest-1')).toBe(false);

    const res = await withBlockedSharedGuestMemory(mock.session, async (opts) => {
      await opts.afterTurnReserved?.();
      expect(isSharedGuestMemoryBlocked('shared-guest-1')).toBe(true);
      expect(() => assertSharedGuestMemoryAllowed('shared-guest-1')).toThrow(/owner confirmation/i);
      return { accepted: true };
    });
    expect(res.accepted).toBe(true);
    expect(isSharedGuestMemoryBlocked('shared-guest-1')).toBe(true);

    mock.emitDone();
    expect(isSharedGuestMemoryBlocked('shared-guest-1')).toBe(false);
    expect(() => assertSharedGuestMemoryAllowed('shared-guest-1')).not.toThrow();
  });

  it('releases immediately when send is rejected, not accepted, closed, or superseded by a newer turn', async () => {
    const mock = createMockSession('shared-guest-2');

    await withBlockedSharedGuestMemory(mock.session, async (opts) => {
      await opts.afterTurnReserved?.();
      expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(true);
      return { accepted: false, reason: 'cancelled-before-dispatch' };
    });
    expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(false);

    await expect(
      withBlockedSharedGuestMemory(mock.session, async (opts) => {
        await opts.afterTurnReserved?.();
        expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(true);
        throw new Error('dispatch failed');
      }),
    ).rejects.toThrow('dispatch failed');
    expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(false);

    await withBlockedSharedGuestMemory(mock.session, async (opts) => {
      await opts.afterTurnReserved?.();
      return { accepted: true };
    });
    expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(true);
    mock.advanceGeneration();
    expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(false);

    await withBlockedSharedGuestMemory(mock.session, async (opts) => {
      await opts.afterTurnReserved?.();
      return { accepted: true };
    });
    expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(true);
    mock.setStatus('closed');
    expect(isSharedGuestMemoryBlocked('shared-guest-2')).toBe(false);
  });
});
