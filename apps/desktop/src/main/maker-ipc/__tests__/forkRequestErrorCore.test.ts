import { describe, expect, it, vi } from 'vitest';
import { CODEX_RESUME_NOT_READY_WIRE_MESSAGE } from '@cindy/maker-shared/agent-input-projection';
import { forkRequestIpcError, sideChatIpcError } from '../forkRequestErrorCore.js';
import { createIpcError } from '../../../shared/ipc-errors.js';
import { forkError } from '../../maker-orchestration/sessionBranchCreationCore.js';
import { sharedTaskRecoveryI18nKey } from '../../../shared/sharedTaskRecovery.js';
import { extractIpcError } from '../../../shared/ipcError.js';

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

describe('sideChatIpcError', () => {
  it('preserves actionable history error codes without leaking internal paths or details', () => {
    const unsupported = sideChatIpcError(forkError('UNSUPPORTED_HISTORY', 'secret /Users/alice/.codex/rollout.jsonl'));
    expect(extractIpcError(new Error(unsupported.message))).toEqual({
      code: 'FORK_UNSUPPORTED_HISTORY',
      message: 'Could not create a side chat from this history',
    });

    const codexUnavailable = sideChatIpcError(
      forkError('CODEX_FORK_STATE_UNAVAILABLE', 'rollout missing at /Users/alice/.codex/sessions/1.jsonl'),
    );
    expect(extractIpcError(new Error(codexUnavailable.message))).toEqual({
      code: 'CODEX_FORK_STATE_UNAVAILABLE',
      message: 'Native history state is unavailable',
    });
    expect(codexUnavailable.message).not.toContain('/Users/alice');

    const codexNotReady = sideChatIpcError(
      forkError('CODEX_FORK_STATE_UNAVAILABLE', CODEX_RESUME_NOT_READY_WIRE_MESSAGE),
    );
    expect(extractIpcError(new Error(codexNotReady.message))).toEqual({
      code: 'CODEX_FORK_STATE_UNAVAILABLE',
      message: CODEX_RESUME_NOT_READY_WIRE_MESSAGE,
    });
  });

  it('preserves readiness, capability, missing source, shared recovery, and generic fallbacks', () => {
    expect(extractIpcError(new Error(sideChatIpcError(forkError('NO_PRIOR_ASSISTANT', 'wait')).message)))
      .toEqual({ code: 'NO_PRIOR_ASSISTANT', message: 'Wait for the first completed reply' });
    expect(extractIpcError(new Error(sideChatIpcError(forkError('SOURCE_NEVER_RAN', 'wait')).message)))
      .toEqual({ code: 'NO_PRIOR_ASSISTANT', message: 'Wait for the first completed reply' });
    expect(extractIpcError(new Error(sideChatIpcError(forkError('REMOTE_NOT_SUPPORTED', 'remote')).message)))
      .toEqual({ code: 'UNSUPPORTED_CAPABILITY', message: 'Native history is on another execution host' });
    expect(extractIpcError(new Error(sideChatIpcError(forkError('SOURCE_NOT_FOUND', 'gone')).message)))
      .toEqual({ code: 'NOT_FOUND', message: 'Source task is unavailable' });
    expect(sideChatIpcError(new Error('[REMOTE_AGENT_BUSY] secret host')).message)
      .toBe('[PRECONDITION_FAILED] [REMOTE_AGENT_BUSY] Could not create a side chat from this history');
    expect(sideChatIpcError(new Error('[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_offline] secret')).message)
      .toContain('[SHARED_TASK_RECOVERY_offline]');
    expect(sideChatIpcError(new Error('unexpected failure')).message)
      .toBe('[PRECONDITION_FAILED] Could not create a side chat from this history');

    const denied = createIpcError('PERMISSION_DENIED', 'Owner changed');
    expect(sideChatIpcError(denied)).toBe(denied);
  });
});

describe.each([
  ['fork', (error: unknown) => forkRequestIpcError(error, vi.fn())],
  ['side chat', (error: unknown) => sideChatIpcError(error)],
])('%s on a computer whose app is not running', (_name, map) => {
  it.each([
    '[REMOTE_AGENT_UNAVAILABLE] CINDY_UPSTREAM_DISCONNECTED\nrequestedTarget=private-device',
    '[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_unknown] [SHARED_TASK_STAGE_capability] [SHARED_TASK_CODE_APP_NOT_RUNNING] private-device',
  ])('keeps only the controlled reason: %s', (raw) => {
    const mapped = map(new Error(raw));
    expect(sharedTaskRecoveryI18nKey(mapped)).toBe('ccAgent.remoteSession.agentAppNotRunning');
    expect(mapped.message).toContain('[REMOTE_AGENT_UNAVAILABLE]');
    expect(mapped.message).not.toMatch(/private-device|CINDY_UPSTREAM_DISCONNECTED/);
  });
});

it('reports a closed app on the Agent computer without its raw error', () => {
  const report = vi.fn();
  sideChatIpcError(new Error('[REMOTE_AGENT_UNAVAILABLE] CINDY_UPSTREAM_DISCONNECTED\nrequestedTarget=private-device'), report);
  expect(report).toHaveBeenCalledExactlyOnceWith(undefined, '[SHARED_TASK_CODE_APP_NOT_RUNNING]');
  sideChatIpcError(new Error('disk failed'), report);
  expect(report).toHaveBeenLastCalledWith(undefined, 'disk failed');
});
