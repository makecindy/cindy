import { describe, expect, it, vi } from 'vitest';
import { forkRequestIpcError } from '../forkRequestErrorCore.js';
import { createIpcError } from '../../../shared/ipc-errors.js';
import { forkError } from '../../maker-orchestration/sessionBranchCreationCore.js';

describe('forkRequestIpcError', () => {
  it.each([
    ['REMOTE_AGENT_OFFLINE', 'offline'],
    ['REMOTE_AGENT_TIMEOUT', 'timeout'],
    ['REMOTE_AGENT_ACCESS_DENIED', 'denied'],
    ['REMOTE_AGENT_UNRESPONSIVE', 'timeout'],
    ['REMOTE_AGENT_LINK_BUSY', 'rate'],
  ])('keeps the recovery reason for IPC-wrapped %s', (code, reason) => {
    const report = vi.fn();
    const mapped = forkRequestIpcError({ code: 'IPC_ERROR', message: `[${code}] private native detail` }, report);
    expect(mapped.message).toContain(`[SHARED_TASK_RECOVERY_${reason}]`);
    expect(mapped.message).not.toContain('private native detail');
    expect(report).toHaveBeenCalledExactlyOnceWith(code);
  });

  it('allows recovery from an opaque IPC_ERROR without exposing its message', () => {
    const mapped = forkRequestIpcError(Object.assign(new Error('private native detail'), { code: 'IPC_ERROR' }), vi.fn());
    expect(mapped.message).toContain('[REMOTE_AGENT_UNAVAILABLE]');
    expect(mapped.message).toContain('[SHARED_TASK_RECOVERY_unknown]');
    expect(mapped.message).not.toContain('private native detail');
  });

  it('preserves an authoritative permission refusal', () => {
    const refusal = createIpcError('PERMISSION_DENIED', 'Owner changed');
    expect(forkRequestIpcError(refusal, vi.fn())).toBe(refusal);
  });

  it('preserves a classified shared-task stage without forwarding native details', () => {
    const mapped = forkRequestIpcError(new Error('[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_relay] [SHARED_TASK_STAGE_executor] private native detail'), vi.fn());
    expect(mapped.message).toContain('[SHARED_TASK_RECOVERY_relay]');
    expect(mapped.message).toContain('[SHARED_TASK_STAGE_executor]');
    expect(mapped.message).not.toContain('private native detail');
  });

  it('keeps typed Codex history failures and ordinary remote rejections', () => {
    expect(forkRequestIpcError(forkError('CODEX_FORK_STATE_UNAVAILABLE', 'Native anchor unavailable'), vi.fn()).message)
      .toBe('[CODEX_FORK_STATE_UNAVAILABLE] Native anchor unavailable');
    expect(forkRequestIpcError(new Error('[REMOTE_AGENT_FORK_FAILED] private native detail'), vi.fn()).message)
      .toBe('[PRECONDITION_FAILED] [REMOTE_AGENT_FORK_FAILED] The native history is unavailable');
  });

  it('keeps an unclassified failure generic and reports its code only', () => {
    const report = vi.fn();
    const mapped = forkRequestIpcError(Object.assign(new Error('private native detail'), { code: 'EIO' }), report);
    expect(mapped.message).toBe('[PRECONDITION_FAILED] Could not prepare this fork request');
    expect(report).toHaveBeenCalledExactlyOnceWith('EIO');
  });
});
