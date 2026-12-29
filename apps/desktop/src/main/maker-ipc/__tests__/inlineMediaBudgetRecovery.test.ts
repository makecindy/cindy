import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@cindy/maker-core';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import type { AgentInputSendOpts } from '../agent-input-coordinator.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import { isBotCandidateUnavailable } from '../botCandidateRecovery.js';
import { INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS, InterruptedTurnAutoResumeGuard } from '../interruptedTurnAutoResume.js';
import { createInterruptedTurnAutoResumeHooks } from '../interruptedTurnAutoResumeHooks.js';
import { redactEventForRenderer } from '../rendererEventRedaction.js';
import { readTerminalTurnErrorSignals } from '../terminalTurnErrorSignals.js';

const PREFIX = 'ACP session/prompt failed (-32603): ';
const EXECUTOR = 'agent executor error: generating and executing: ';
const BUDGET = 'request inline media budget exceeded: request media exceeds limit 25165824';
const at = (index: number, detail = BUDGET) => `resolving message[${index}] media: mediaresolve: ${detail}`;
const budgetMessage = (index: number) => `${PREFIX}${EXECUTOR}${at(index)}`;
const classified = { reason: 'acp-request-failed', sdkError: 'invalid_request', usageLimit: false };
const STATUS_LIKE_INDEXES = [502, 503, 504, 529] as const;

type FailureData = { message: string; reason: string; sdkError?: string; usageLimit?: boolean; errorStatus?: number; unreadableMedia?: boolean };

function makeItem(): AgentInputQueuedMessage {
  return {
    clientId: 'u1', text: 'continue', persistedContent: 'continue', model: 'model-a', effort: 'high',
    permissionMode: 'ask', workingDir: '/repo',
    chatMessage: { clientId: 'u1', role: 'user', content: 'continue', isStreaming: false, createdAt: '2026-12-14T00:00:00.000Z' },
    createOpts: {
      agentKind: 'acp', workingDir: '/repo', providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      model: 'model-a', effort: 'high', permissionMode: 'ask', resumeSessionId: 'native-1',
    },
  };
}

async function runTurnFailures(data: FailureData, options: {
  bot?: boolean; group?: 'enabled' | 'disabled'; switches: number;
}) {
  const sid = 'companion';
  const event: AgentEvent = { type: 'error', data: { ...data, isTerminal: true } };
  const { message, signals } = readTerminalTurnErrorSignals(event, redactEventForRenderer(event), {
    providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy', hasRecoverableSessionContext: true,
  });
  let running = false;
  let switches = options.switches;
  let attemptToken: number | undefined;
  let scheduled: ((attempt: { isCurrent(): boolean }) => Promise<void>) | undefined;
  const runtime = {};
  const send = vi.fn(async (_id: string, _message: unknown, _createOpts: unknown, opts: AgentInputSendOpts) => {
    opts.onVendorTurnReserved?.(send.mock.calls.length);
    await opts.persistUserMessage?.onPersisting?.();
    await opts.persistUserMessage?.onPersisted?.();
    running = true;
    return { kind: 'session-dispatch' as const, source: 'acp', dispatched: true as const };
  });
  const fallback = vi.fn(async () => ({ session: null, outcome: switches-- > 0 ? 'switched' as const : 'exhausted' as const }));
  const surfaceError = vi.fn();
  const closeSession = vi.fn(async () => {});
  const guard = new InterruptedTurnAutoResumeGuard({ isEnabled: () => true, log: { debug: vi.fn(), warn: vi.fn() } });
  const coordinator: AgentInputCoordinator = new AgentInputCoordinator({
    sendToAgent: send,
    steerToAgent: vi.fn(async () => {}),
    abortSession: vi.fn(async () => { running = false; }),
    isTurnRunning: () => running,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'acp',
    getSdkSessionId: async () => 'native-1',
    getTurnSessionIdentity: () => runtime,
    closeSessionForRebuild: closeSession,
    hasAssistantProgressAfter: async () => false,
    isResumableTurnErrorCandidate: (...args) => hooks.canRecoverTurn(...args),
    onResumableTurnError: (...args) => hooks.onResumableTurnError!(...args),
    createUserMessage: vi.fn(async () => ({}) as never),
    touchUserSend: vi.fn(async () => {}),
    emitProjection: vi.fn(),
  });
  const hooks = createInterruptedTurnAutoResumeHooks({
    inputCoordinator: coordinator,
    interruptedTurnAutoResumeGuard: guard,
    autoResumeBookkeeping: {
      beginAttempt: vi.fn(), finalizeSuppressedError: surfaceError,
      schedule: (_id: string, token: number, _delay: number, run: typeof scheduled) => {
        attemptToken = token;
        scheduled = run;
      },
    },
    botFallbackInputs: { has: () => options.bot !== false },
    modelGroupInputs: { get: () => options.group, isInterruptedTurnAutoResumeEnabled: () => true },
    saveTurnStartedAtForDeferred: vi.fn(), beginSchedulerAutoResume: vi.fn(),
    getStableSessionForTurnBoundary: () => runtime,
    pendingContinuationOnlyAutoResumeRebuilds: new WeakMap(),
    pendingSessionRuntimeFallbackRebuilds: new WeakMap(),
    closeSessionForRebuild: closeSession,
    maybeApplySessionRuntimeFallback: fallback,
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
  } as never);

  await coordinator.ensureQueueRestored(sid);
  coordinator.enqueue(sid, makeItem());
  for (let turn = 1; turn <= INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS + 2; turn++) {
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledTimes(turn);
      expect(coordinator.hasActiveDispatchedTurn(sid)).toBe(true);
    });
    if (attemptToken !== undefined) guard.noteAttemptSettled(sid, attemptToken);
    running = false;
    scheduled = undefined;
    coordinator.onTurnEvent(sid, 'error', message, signals);
    const resume = scheduled as ((attempt: { isCurrent(): boolean }) => Promise<void>) | undefined;
    if (!resume) break;
    await resume({ isCurrent: () => true });
    if (surfaceError.mock.calls.length > 0) break;
  }
  return {
    sends: send.mock.calls.length, fallbacks: fallback.mock.calls.length,
    closes: closeSession.mock.calls.length, surfaced: surfaceError.mock.calls.length,
    error: coordinator.getProjection(sid).error,
  };
}

describe('inline media budget companion recovery', () => {
  it.each(STATUS_LIKE_INDEXES)('does not read message index %i as a service status', index => {
    for (const message of [budgetMessage(index), `${PREFIX}${at(index)}`]) {
      expect(isBotCandidateUnavailable({ ...classified, message })).toBe(false);
    }
  });

  it.each([
    ['nested 503', { message: `${budgetMessage(204)}; upstream 503 Service Unavailable` }],
    ['nested 503 after a status-like index', { message: `${budgetMessage(503)}; upstream 503 Service Unavailable` }],
    ['nested 529', { message: `${budgetMessage(529)}; upstream 529` }],
    ['nested connection reset', { message: `${budgetMessage(503)}; read ECONNRESET` }],
    ['quota text', { message: `${budgetMessage(503)}; quota exhausted` }],
    ['usage limit signal', { message: budgetMessage(503), usageLimit: true }],
    ['real status 503', { message: budgetMessage(204), errorStatus: 503 }],
    ['real status 401', { message: budgetMessage(503), errorStatus: 401 }],
    ['overloaded reason', { message: budgetMessage(529), reason: 'acp-overloaded', errorStatus: 529 }],
    ['sign-in reason', { message: budgetMessage(503), reason: 'acp-auth-required' }],
    ['unclassified budget text', { message: budgetMessage(503), sdkError: undefined }],
    ['another request tag', { message: budgetMessage(503), sdkError: 'invalid_request_error' }],
    ['another failure reason', { message: budgetMessage(503), reason: 'turn-failed' }],
    ['limit text without the budget error', { message: `${PREFIX}${EXECUTOR}${at(503, 'request media exceeds limit 25165824')}` }],
    ['budget text without the limit', { message: `${PREFIX}${EXECUTOR}${at(503, 'request inline media budget exceeded')}` }],
    ['invalid media', { message: `${PREFIX}${EXECUTOR}${at(503, 'Invalid media')}` }],
    ['missing model', { message: 'model_not_found: The model does not exist' }],
  ])('keeps the existing source switch for %s', (_label, signals) => {
    expect(isBotCandidateUnavailable({ ...classified, ...signals })).toBe(true);
  });

  it.each([204, ...STATUS_LIKE_INDEXES])('sends once and keeps the original error for message index %i', async index => {
    const message = budgetMessage(index);
    await expect(runTurnFailures({ ...classified, message }, { switches: 20 })).resolves.toEqual({
      sends: 1, fallbacks: 0, closes: 0, surfaced: 0, error: message,
    });
  });

  it.each([
    ['model group enabled', { group: 'enabled' as const }],
    ['model group disabled', { group: 'disabled' as const }],
    ['no companion fallback', { bot: false }],
  ])('sends once with %s', async (_label, route) => {
    await expect(runTurnFailures({ ...classified, message: budgetMessage(503) }, { ...route, switches: 20 }))
      .resolves.toMatchObject({ sends: 1, fallbacks: 0, closes: 0 });
  });

  it.each([
    ['service failure', { reason: 'acp-request-failed', errorStatus: 503, message: `${PREFIX}503 Service Unavailable` }],
    ['nested service failure', { ...classified, message: `${budgetMessage(503)}; upstream 503 Service Unavailable` }],
  ])('still switches source for a %s within the existing limits', async (_label, failure) => {
    await expect(runTurnFailures(failure, { switches: 0 })).resolves.toMatchObject({ sends: 1, fallbacks: 1, surfaced: 1 });
    await expect(runTurnFailures(failure, { switches: 1 })).resolves.toMatchObject({ sends: 2, fallbacks: 2, surfaced: 1 });
    await expect(runTurnFailures(failure, { switches: 20 })).resolves.toMatchObject({
      sends: INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS + 1,
      fallbacks: INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS,
    });
  });

  const unreadableMediaMessage = `${PREFIX}INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.`;

  it.each([
    ['message only', {}],
    ['structured signal', { unreadableMedia: true }],
  ])('sends once without auto retry or source switch for unreadable media rejection (%s)', async (_label, structured) => {
    await expect(runTurnFailures(
      { reason: 'acp-request-failed', errorStatus: 400, usageLimit: false, ...structured, message: unreadableMediaMessage },
      { switches: 20 },
    )).resolves.toEqual({
      sends: 1, fallbacks: 0, closes: 0, surfaced: 0, error: unreadableMediaMessage,
    });
  });

  it.each([
    ['model group enabled', { group: 'enabled' as const }],
    ['model group disabled', { group: 'disabled' as const }],
    ['no companion fallback', { bot: false }],
  ])('sends once for unreadable media rejection with %s', async (_label, route) => {
    await expect(runTurnFailures(
      { reason: 'acp-request-failed', errorStatus: 400, usageLimit: false, unreadableMedia: true, message: unreadableMediaMessage },
      { ...route, switches: 20 },
    )).resolves.toEqual({
      sends: 1, fallbacks: 0, closes: 0, surfaced: 0, error: unreadableMediaMessage,
    });
  });
});
