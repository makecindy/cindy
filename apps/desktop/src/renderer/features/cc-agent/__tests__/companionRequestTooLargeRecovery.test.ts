// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { COMPACT_STILL_TOO_LARGE_MARKER } from '@cindy/maker-shared/context-overflow-error';
import { createSessionScopedRequestGuard } from '../sessionScopedRequestGuard';
import {
  compactAndRecoverCompanionSession,
  type CompactAndRecoverCompanionDeps,
} from '../companionRequestTooLargeRecovery';

function makeDeps(overrides: Partial<CompactAndRecoverCompanionDeps> = {}) {
  const guard = createSessionScopedRequestGuard();
  guard.setCurrentSession('companion-1');
  const errorState = { current: '413 {"error":{"type":"request_too_large"}}' };
  const deps: CompactAndRecoverCompanionDeps = {
    source: 'live',
    session: {
      id: 'companion-1',
      source: 'bot',
      agentKind: 'pi',
      remoteHostId: null,
      agentDeviceId: null,
    },
    remoteDeviceId: null,
    isRunning: false,
    liveError: errorState.current,
    tailErrorClientId: 'tail-err-1',
    guard,
    compactSession: vi.fn(async () => ({ tokensBefore: 120_000, estimatedTokensAfter: 18_000 })),
    getCurrentLiveError: () => errorState.current,
    clearLiveError: vi.fn(async () => undefined),
    hideTailError: vi.fn(),
    toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
    log: { warn: vi.fn() },
    t: (key: string) => key,
    ...overrides,
  };
  return { deps, errorState };
}

describe('compactAndRecoverCompanionSession', () => {
  it('invokes compactSession IPC and clears live error on success', async () => {
    const { deps } = makeDeps();
    await compactAndRecoverCompanionSession(deps);
    expect(deps.compactSession).toHaveBeenCalledExactlyOnceWith('companion-1');
    expect(deps.clearLiveError).toHaveBeenCalledTimes(1);
    expect(deps.toast.success).toHaveBeenCalledWith('chat.errorBanner.compactAndRecoverSuccess');
  });

  it('invokes compactSession IPC and hides tail error banner on success', async () => {
    const { deps } = makeDeps({ source: 'tail' });
    await compactAndRecoverCompanionSession(deps);
    expect(deps.compactSession).toHaveBeenCalledExactlyOnceWith('companion-1');
    expect(deps.hideTailError).toHaveBeenCalledExactlyOnceWith('tail-err-1');
    expect(deps.clearLiveError).not.toHaveBeenCalled();
    expect(deps.toast.success).toHaveBeenCalledWith('chat.errorBanner.compactAndRecoverSuccess');
  });

  it('does not clear error when a newer error arrived while compact was running', async () => {
    const errorState = { current: '413 {"error":{"type":"request_too_large"}}' };
    const { deps } = makeDeps({
      liveError: errorState.current,
      getCurrentLiveError: () => errorState.current,
      compactSession: vi.fn(async () => {
        errorState.current = 'newer error';
        return { tokensBefore: 120_000, estimatedTokensAfter: 18_000 };
      }),
    });
    await compactAndRecoverCompanionSession(deps);
    expect(deps.clearLiveError).not.toHaveBeenCalled();
  });

  it('keeps error and warns when compact returns noop', async () => {
    const { deps } = makeDeps({
      compactSession: vi.fn(async () => ({ noop: true })),
    });
    await compactAndRecoverCompanionSession(deps);
    expect(deps.clearLiveError).not.toHaveBeenCalled();
    expect(deps.toast.warning).toHaveBeenCalledWith('chat.errorBanner.requestStillTooLarge');
  });

  it('keeps error and shows still-too-large toast when IPC fails with COMPACT_STILL_TOO_LARGE', async () => {
    const { deps } = makeDeps({
      compactSession: vi.fn(async () => {
        throw new Error(`[PRECONDITION_FAILED] ${COMPACT_STILL_TOO_LARGE_MARKER} still too large`);
      }),
    });
    await compactAndRecoverCompanionSession(deps);
    expect(deps.clearLiveError).not.toHaveBeenCalled();
    expect(deps.toast.error).toHaveBeenCalledWith('chat.errorBanner.requestStillTooLarge');
  });
});
