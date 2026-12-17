import { describe, expect, it, vi } from 'vitest';
import type { ManualCompactResult } from '@cindy/maker-core';
import { capToolResultTextForPersist } from '../../../shared/toolResultPersistCap';
import {
  buildManualAcpCompactionHandoff,
  compactAcpSessionNatively, NativeSessionUnrecoverableError,
  type AcpCompactableSession,
  type AcpCompactionRow,
} from '../acpNativeCompaction';

function notSupported(): Error {
  return Object.assign(new Error("Capability 'manualCompact' not supported"), { name: 'NotSupportedError', capability: 'manualCompact' });
}

function harness(options: {
  row?: Partial<AcpCompactionRow> | null;
  live?: boolean;
  running?: boolean;
  pendingHandoff?: boolean;
  compact?: (instructions?: string) => Promise<ManualCompactResult>;
  restoreFails?: boolean;
  restorePolicy?: 'host';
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
    restorePolicy: options.restorePolicy,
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
  it('Host keeps a route admission failure on cold restore', async () => {
    const h = harness({ live: false, restorePolicy: 'host' });
    const error = Object.assign(new Error('engine route is unavailable'), { code: 'PRECONDITION_FAILED' });
    h.restore.mockRejectedValueOnce(error);
    await expect(h.run()).rejects.toBe(error);
    expect(h.release).toHaveBeenCalledOnce();
    expect(h.compactSession).not.toHaveBeenCalled();
  });

  it('Host restores only the captured native id or propagates the original failure', async () => {
    const h = harness({ live: false, restorePolicy: 'host' });
    const { AcpResumeUnavailableError } = await import('@cindy/maker-core');
    for (const error of [
      new NativeSessionUnrecoverableError('another-id'),
      new Error('The native session cannot be recovered'),
      Object.assign(new Error('local task missing'), { code: 'NOT_FOUND' }),
      Object.assign(new Error('provider offline'), { code: 'PRECONDITION_FAILED' }),
      new AcpResumeUnavailableError('native-1', 'unsupported'),
      new AcpResumeUnavailableError('native-1', 'failed', new Error('transport lost')),
    ]) {
      h.restore.mockRejectedValueOnce(error);
      await expect(h.run()).rejects.toBe(error);
    }
    h.restore.mockRejectedValueOnce(new NativeSessionUnrecoverableError('native-1'));
    await expect(h.run()).resolves.toBeNull();
    await expect(h.run()).resolves.toMatchObject({ result: { tokensBefore: 120_000 } });
    expect(h.release).toHaveBeenCalledTimes(8);
  });

  it('compacts a live task natively, guarded like the built-in engines, and keeps the session', async () => {
    const h = harness();
    await expect(h.run()).resolves.toEqual({ result: { tokensBefore: 120_000 } });
    expect(h.compactSession).toHaveBeenCalledWith(undefined, h.hooks.beforeDelivery);
    expect(h.order).toEqual(['beforeMutation', 'beforeDelivery']);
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
    { name: 'the task is gone', options: { row: null }, restored: false },
    { name: 'the task is archived', options: { row: { status: 'archived' } }, restored: false },
    { name: 'a turn is running', options: { running: true }, restored: false },
    { name: 'the engine runs on another computer', options: { row: { agentDeviceId: 'device-2' } }, restored: false },
    { name: 'the task is on SSH', options: { row: { remoteHostId: 'ssh-1' } }, restored: false },
  ])('leaves the handoff rebuild in place when $name', async ({ options, restored }) => {
    const h = harness(options as Parameters<typeof harness>[0]);
    await expect(h.run()).resolves.toBeNull();
    expect(h.restore).toHaveBeenCalledTimes(restored ? 1 : 0);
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

  it('omits short and over-8KB truncated ACP audio base64 during manual compaction fallback handoff', () => {
    const shortData = 'UklGRgAAAABXQVZF';
    const longPrefix = 'UklGRkxPTkdBVURJTw';
    const shortFullText = JSON.stringify({
      content: [
        { type: 'text', text: 'receipt 42' },
        { type: 'audio', mimeType: 'audio/wav', transcript: 'spoken receipt', data: shortData },
      ],
    }, null, 2);
    const longFullText = capToolResultTextForPersist(JSON.stringify({
      content: [
        { type: 'text', text: 'receipt 99' },
        { type: 'audio', mimeType: 'audio/wav', transcript: 'long spoken receipt', data: longPrefix + 'WXYZ'.repeat(3500) },
      ],
    }, null, 2));
    const built = buildManualAcpCompactionHandoff([
      { role: 'user', content: 'Check receipts', createdAt: 1 },
      { role: 'tool_result', content: { fullText: shortFullText }, createdAt: 2 },
      { role: 'tool_result', content: { fullText: longFullText }, createdAt: 3 },
    ], {
      sessionId: 'acp-compact-1',
      targetContextWindow: 200_000,
      instructions: 'keep receipt ids',
    });
    expect(built.handoff).not.toContain(shortData);
    expect(built.handoff).not.toContain(longPrefix);
    expect(built.handoff).toContain('[audio omitted]');
    expect(built.handoff).toContain('spoken receipt');
    expect(built.handoff).toContain('long spoken receipt');
    expect(built.handoff).toContain('receipt 42');
    expect(built.handoff).toContain('receipt 99');
    expect(built.handoff).toContain('[Compaction Focus]\nkeep receipt ids');
  });
});
