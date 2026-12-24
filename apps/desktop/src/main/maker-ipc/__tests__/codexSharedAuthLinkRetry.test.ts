import { describe, expect, it, vi } from 'vitest';
import { CONTINUE_AFTER_ERROR_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../agent-input-coordinator.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';

function makeQueuedItem(
  clientId: string,
  text: string,
  overrides: Partial<Omit<AgentInputQueuedMessage, 'createOpts'>> & {
    createOpts?: Partial<AgentInputQueuedMessage['createOpts']>;
  } = {},
): AgentInputQueuedMessage {
  const { createOpts: overrideCreateOpts, ...restOverrides } = overrides;
  const createOpts: AgentInputQueuedMessage['createOpts'] = {
    agentKind: 'codex',
    workingDir: '/tmp/workspace',
    model: 'gpt-5',
    ...(overrideCreateOpts ?? {}),
  };
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'gpt-5',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/tmp/workspace',
    chatMessage: {
      clientId,
      role: 'user',
      content: text,
      createdAt: new Date().toISOString(),
    },
    ...restOverrides,
    createOpts,
  };
}

function createHarness(options: {
  sendToAgent: AgentInputCoordinatorDeps['sendToAgent'];
  retryCodexSharedAuthLink?: () => Promise<void>;
  agentKind?: 'codex' | 'claude-code' | 'pi';
}) {
  const coordinator = new AgentInputCoordinator({
    sendToAgent: options.sendToAgent,
    steerToAgent: vi.fn(async () => {}),
    abortSession: vi.fn(async () => {}),
    isTurnRunning: () => false,
    closeSessionForRebuild: vi.fn(async () => {}),
    retryCodexSharedAuthLink: options.retryCodexSharedAuthLink,
    hasPendingInteraction: () => false,
    getAgentKind: () => options.agentKind ?? 'codex',
    getSdkSessionId: async () => undefined,
    createUserMessage: vi.fn(async () => ({}) as never),
    touchUserSend: vi.fn(async () => {}),
    emitProjection: vi.fn(),
  });
  return { coordinator };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe('AgentInputCoordinator manual retry for codex_shared_auth_link_unavailable', () => {
  it('bypasses shared link backoff once on manual retryLastError and succeeds once link recovers', async () => {
    let linked = false;
    const order: string[] = [];
    const retryCodexSharedAuthLink = vi.fn(async () => {
      order.push('retry-link');
      linked = true;
    });
    const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async () => {
      order.push(`send:${linked ? 'linked' : 'denied'}`);
      if (!linked) {
        return {
          kind: 'host-send',
          accepted: false,
          code: 'LAZY_CREATE_FAILED',
          message: 'codex not authenticated: codex_shared_auth_link_unavailable',
        };
      }
      return { kind: 'session-dispatch', source: 'test', dispatched: true };
    });

    const { coordinator } = createHarness({ sendToAgent, retryCodexSharedAuthLink });
    coordinator.enqueue('s-retry', makeQueuedItem('m1', 'hello'));
    await flushMicrotasks();

    expect(retryCodexSharedAuthLink).not.toHaveBeenCalled();
    expect(coordinator.getProjection('s-retry').error).toContain('codex_shared_auth_link_unavailable');

    await coordinator.retryLastError('s-retry');
    await flushMicrotasks();

    expect(retryCodexSharedAuthLink).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['send:denied', 'retry-link', 'send:linked']);
    expect(coordinator.getProjection('s-retry').error).toBeNull();
    coordinator.clearSession('s-retry');
  });

  it('does not bypass backoff for automatic retries, remote Codex sessions, or non-shared-link errors', async () => {
    const retryCodexSharedAuthLink = vi.fn(async () => {});
    const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async (_sid, _msg, createOpts) => ({
      kind: 'host-send',
      accepted: false,
      code: 'LAZY_CREATE_FAILED',
      message: createOpts.providerId === 'other'
        ? 'codex not authenticated: no_oauth'
        : 'codex not authenticated: codex_shared_auth_link_unavailable',
    }));

    const { coordinator } = createHarness({ sendToAgent, retryCodexSharedAuthLink });

    coordinator.enqueue('s-ssh', makeQueuedItem('m-ssh', 'hi', {
      createOpts: { remoteHostId: 'ssh-1' },
    }));
    coordinator.enqueue('s-peer', makeQueuedItem('m-peer', 'hi', {
      createOpts: { agentDeviceId: 'dev-1' },
    }));
    coordinator.enqueue('s-other', makeQueuedItem('m-other', 'hi', {
      createOpts: { providerId: 'other' },
    }));
    await flushMicrotasks();

    await coordinator.retryLastError('s-ssh');
    await coordinator.retryLastError('s-peer');
    await coordinator.retryLastError('s-other');
    await flushMicrotasks();
    expect(retryCodexSharedAuthLink).not.toHaveBeenCalled();

    coordinator.enqueue('s-auto', makeQueuedItem('m-auto', 'hi'));
    await flushMicrotasks();
    await coordinator.autoRetryLastError('s-auto', 1);
    await flushMicrotasks();
    expect(retryCodexSharedAuthLink).not.toHaveBeenCalled();

    for (const sid of ['s-ssh', 's-peer', 's-other', 's-auto']) coordinator.clearSession(sid);
  });

  it('retries shared link on manual continuation and after dismissing the error banner, but not for scheduled enqueues', async () => {
    let linked = false;
    const retryCodexSharedAuthLink = vi.fn(async () => {
      linked = true;
    });
    const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async () => {
      if (!linked) {
        return {
          kind: 'host-send',
          accepted: false,
          code: 'LAZY_CREATE_FAILED',
          message: 'codex not authenticated: codex_shared_auth_link_unavailable',
        };
      }
      return { kind: 'session-dispatch', source: 'test', dispatched: true };
    });

    const { coordinator } = createHarness({ sendToAgent, retryCodexSharedAuthLink });

    coordinator.enqueue('s-cont', makeQueuedItem('c1', 'initial'));
    await flushMicrotasks();
    coordinator.enqueue('s-cont', makeQueuedItem('c2', CONTINUE_AFTER_ERROR_PROMPT));
    await flushMicrotasks();
    expect(retryCodexSharedAuthLink).toHaveBeenCalledTimes(1);

    linked = false;
    retryCodexSharedAuthLink.mockClear();
    coordinator.enqueue('s-sched', makeQueuedItem('sc1', 'initial'));
    await flushMicrotasks();
    coordinator.clearError('s-sched');
    coordinator.enqueue('s-sched', makeQueuedItem('sc2', 'scheduled', {
      origin: { kind: 'scheduler', scheduleId: 'sched-1', scheduleName: 'nightly', runId: 'run-1' },
    }));
    await flushMicrotasks();
    expect(retryCodexSharedAuthLink).not.toHaveBeenCalled();

    coordinator.enqueue('s-dismiss', makeQueuedItem('d1', 'initial'));
    await flushMicrotasks();
    coordinator.clearError('s-dismiss');
    coordinator.enqueue('s-dismiss', makeQueuedItem('d2', 'manual follow-up'));
    await flushMicrotasks();
    expect(retryCodexSharedAuthLink).toHaveBeenCalledTimes(1);

    coordinator.clearSession('s-cont');
    coordinator.clearSession('s-sched');
    coordinator.clearSession('s-dismiss');
  });

  it('cancels pre-send dispatch when stop() is called while retryCodexSharedAuthLink is pending in drain', async () => {
    let releaseRetry!: () => void;
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    const retryCodexSharedAuthLink = vi.fn(async () => {
      await retryGate;
    });
    const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async () => ({
      kind: 'host-send',
      accepted: false,
      code: 'LAZY_CREATE_FAILED',
      message: 'codex not authenticated: codex_shared_auth_link_unavailable',
    }));

    const { coordinator } = createHarness({ sendToAgent, retryCodexSharedAuthLink });
    coordinator.enqueue('s-abort', makeQueuedItem('a1', 'initial'));
    await flushMicrotasks();
    expect(sendToAgent).toHaveBeenCalledTimes(1);

    coordinator.clearError('s-abort');
    coordinator.enqueue('s-abort', makeQueuedItem('a2', 'manual follow-up'));
    await flushMicrotasks();
    expect(retryCodexSharedAuthLink).toHaveBeenCalledTimes(1);
    expect(sendToAgent).toHaveBeenCalledTimes(1);

    coordinator.stop('s-abort');
    releaseRetry();
    await flushMicrotasks();

    expect(sendToAgent).toHaveBeenCalledTimes(1);
    coordinator.clearSession('s-abort');
  });
});
