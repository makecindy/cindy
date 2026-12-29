import { describe, expect, it, vi } from 'vitest';
import { TurnDispatchUnconfirmedError } from '@cindy/maker-core';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../agent-input-coordinator.js';
import { modelGroupFailureScope } from '../botCandidateRecovery.js';
import { getRemoteNewMakerDefaults, setNewMakerDraftCache } from '../../maker-host/newMakerDefaultsCache.js';

function queuedItem(clientId: string, agentKind: 'claude-code' | 'codex' | 'pi' | 'acp'): AgentInputQueuedMessage {
  const model = agentKind === 'acp' ? 'gemini-4-neon' : 'claude-opus-5-6';
  const providerId = agentKind === 'acp' ? 'acp-plugin:agy:agy' : 'anthropic';
  return {
    clientId,
    text: 'run task',
    persistedContent: 'run task',
    model,
    effort: 'high',
    permissionMode: 'default',
    workingDir: '/tmp/workspace',
    chatMessage: { role: 'user', content: 'run task', clientId },
    createOpts: {
      agentKind,
      workingDir: '/tmp/workspace',
      model,
      providerId,
    },
  };
}

function makeDeps(overrides: Partial<AgentInputCoordinatorDeps> = {}): AgentInputCoordinatorDeps {
  return {
    emitProjection: () => {},
    isTurnRunning: () => false,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'claude-code',
    getSdkSessionId: async () => undefined,
    createUserMessage: async () => ({}) as never,
    touchUserSend: async () => undefined,
    sendToAgent: async (_sid, _wireMsg, _createOpts, sendOpts) => {
      await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
      return { kind: 'session-dispatch' as const, source: 'test', dispatched: true as const };
    },
    steerToAgent: async () => {},
    abortSession: async () => {},
    closeSessionForRebuild: async () => {},
    ...overrides,
  };
}

describe('smart routing send-time failover and remote draft defaults', () => {
  it.each([
    {
      label: 'pre-persist thrown REMOTE_AGENT_OFFLINE on claude-code',
      agentKind: 'claude-code' as const,
      persisted: false,
      errorMessage: '[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline',
    },
    {
      label: 'persisted thrown REMOTE_AGENT_OFFLINE on claude-code',
      agentKind: 'claude-code' as const,
      persisted: true,
      errorMessage: '[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline',
    },
    {
      label: 'persisted thrown REMOTE_AGENT_UNRESPONSIVE on acp',
      agentKind: 'acp' as const,
      persisted: true,
      errorMessage: '[REMOTE_AGENT_UNRESPONSIVE] [DEVICE_UNRESPONSIVE] target device unresponsive',
    },
    {
      label: 'persisted thrown REMOTE_AGENT_SHARE_UNAVAILABLE on codex',
      agentKind: 'codex' as const,
      persisted: true,
      errorMessage: '[REMOTE_AGENT_SHARE_UNAVAILABLE] the shared provider is not available right now',
    },
    {
      label: 'pre-persist thrown REMOTE_AGENT_UNAVAILABLE on pi',
      agentKind: 'pi' as const,
      persisted: false,
      errorMessage: '[REMOTE_AGENT_UNAVAILABLE] remote agent unavailable',
    },
  ])('hands $label to smart-routing recovery instead of stopping', async ({ agentKind, persisted, errorMessage }) => {
    const sid = `sess-${agentKind}-${persisted ? 'persisted' : 'pre'}`;
    const onResumableTurnError = vi.fn(() => ({
      attempt: 1,
      maxAttempts: 3,
      sessionTotal: 1,
      delayMs: 0,
      reason: 'LAZY_CREATE_FAILED',
    }));
    const persistTerminalSendError = vi.fn();
    const coordinator = new AgentInputCoordinator(
      makeDeps({
        getAgentKind: () => agentKind,
        isResumableTurnErrorCandidate: (signals) => modelGroupFailureScope(signals) !== null,
        onResumableTurnError,
        persistTerminalSendError,
        sendToAgent: async (_sessionId, _message, _createOpts, opts) => {
          if (persisted) {
            await opts?.persistUserMessage?.onPersisted?.(opts.signal);
          }
          throw new Error(errorMessage);
        },
      }),
    );

    coordinator.enqueue(sid, queuedItem('m-1', agentKind));
    await vi.waitFor(() => expect(onResumableTurnError).toHaveBeenCalledOnce());

    expect(onResumableTurnError).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ reason: 'LAZY_CREATE_FAILED', message: errorMessage }),
      expect.objectContaining({ clientId: 'm-1' }),
    );
    expect(coordinator.getProjection(sid).autoResumePending).toMatchObject({
      sessionTotal: 1,
      reason: 'LAZY_CREATE_FAILED',
    });
    if (persisted) {
      expect(persistTerminalSendError).toHaveBeenCalledWith(sid, errorMessage, 1);
    }
  });

  it('hands persisted host-send LAZY_CREATE_FAILED failures to smart-routing recovery', async () => {
    const sid = 'sess-host-send-persisted';
    const message = '[REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE] target device offline';
    const onResumableTurnError = vi.fn(() => ({
      attempt: 1,
      maxAttempts: 3,
      sessionTotal: 2,
      delayMs: 0,
      reason: 'LAZY_CREATE_FAILED',
    }));
    const coordinator = new AgentInputCoordinator(
      makeDeps({
        isResumableTurnErrorCandidate: (signals) => modelGroupFailureScope(signals) !== null,
        onResumableTurnError,
        sendToAgent: async (_sessionId, _message, _createOpts, opts) => {
          await opts?.persistUserMessage?.onPersisted?.(opts.signal);
          return {
            kind: 'host-send' as const,
            accepted: false as const,
            dispatched: false as const,
            code: 'LAZY_CREATE_FAILED',
            message,
          };
        },
      }),
    );

    coordinator.enqueue(sid, queuedItem('m-host-send', 'claude-code'));
    await vi.waitFor(() => expect(onResumableTurnError).toHaveBeenCalledOnce());
    expect(coordinator.getProjection(sid).autoResumePending).toMatchObject({
      sessionTotal: 2,
      reason: 'LAZY_CREATE_FAILED',
    });
  });

  it('never triggers smart-routing recovery on TurnDispatchUnconfirmedError or non-recoverable sessions', async () => {
    const unconfirmedSid = 'sess-unconfirmed';
    const onResumableUnconfirmed = vi.fn();
    const unconfirmedCoordinator = new AgentInputCoordinator(
      makeDeps({
        isResumableTurnErrorCandidate: () => true,
        onResumableTurnError: onResumableUnconfirmed,
        sendToAgent: async (_sessionId, _message, _createOpts, opts) => {
          await opts?.persistUserMessage?.onPersisted?.(opts.signal);
          throw new TurnDispatchUnconfirmedError('remote send acceptance unconfirmed');
        },
      }),
    );

    unconfirmedCoordinator.enqueue(unconfirmedSid, queuedItem('m-unconfirmed', 'claude-code'));
    await vi.waitFor(() => expect(unconfirmedCoordinator.getProjection(unconfirmedSid).error).toContain('unconfirmed'));
    expect(onResumableUnconfirmed).not.toHaveBeenCalled();

    const singleSourceSid = 'sess-single-source';
    const onResumableSingle = vi.fn();
    const singleCoordinator = new AgentInputCoordinator(
      makeDeps({
        isResumableTurnErrorCandidate: () => false,
        onResumableTurnError: onResumableSingle,
        sendToAgent: async () => {
          throw new Error('[REMOTE_AGENT_OFFLINE] target device offline');
        },
      }),
    );

    singleCoordinator.enqueue(singleSourceSid, queuedItem('m-single', 'claude-code'));
    await vi.waitFor(() => expect(singleCoordinator.getProjection(singleSourceSid).error).toContain('REMOTE_AGENT_OFFLINE'));
    expect(onResumableSingle).not.toHaveBeenCalled();
  });

  it('preserves expanded source routes in getRemoteNewMakerDefaults instead of stripping them to null', () => {
    setNewMakerDraftCache(
      {
        lastByVendor: {
          cc: { model: 'claude-opus-5-6', providerId: 'anthropic', effort: 'high' },
        },
        fastModeByModel: {},
        effortByModel: {},
        selectedModelGroup: { type: 'route', id: 'src:merged:opus' },
        worktreeEnabled: true,
      },
      'owner-test',
    );
    expect(getRemoteNewMakerDefaults('claude-code').selectedModelGroup).toEqual({
      type: 'route',
      id: 'src:merged:opus',
    });

    setNewMakerDraftCache(
      {
        lastByVendor: {},
        fastModeByModel: {},
        effortByModel: {},
        selectedModelGroup: { type: 'route', id: 'auto:anthropic' },
        worktreeEnabled: true,
      },
      'owner-test',
    );
    expect(getRemoteNewMakerDefaults('claude-code').selectedModelGroup).toBeNull();
  });
});
