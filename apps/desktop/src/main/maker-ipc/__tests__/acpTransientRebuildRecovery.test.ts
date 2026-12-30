import { describe, expect, it, vi } from 'vitest';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import type { AgentInputSendOpts } from '../agent-input-coordinator.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import type { AgentEvent } from '@cindy/maker-core';
import {
  ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON,
  ACP_TRANSIENT_MODEL_CATALOG_MAX_CONSECUTIVE_ATTEMPTS,
} from '../interruptedTurnAutoResume.js';
import { redactEventForRenderer } from '../rendererEventRedaction.js';
import { readTerminalTurnErrorSignals } from '../terminalTurnErrorSignals.js';
import { parseStoredContent, serializeMessageContent } from '../../localDb/mapper.js';

const AGY_PROVIDER_ID = 'acp-plugin:_root__cindy-antigravity-acp:agy';
const AGY_STALE_CATALOG_MESSAGE =
  'ACP session/prompt failed (-32603): failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found';
const AGY_EXECUTOR_STEP_MESSAGE =
  'ACP session/prompt failed (-32603): agent executor error: expected tool step at index 250, got CORTEX_STEP_TYPE_UNSPECIFIED';
const UNREADABLE_MEDIA_PEER =
  'INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.';
const UNREADABLE_MEDIA_MESSAGE = `ACP session/prompt failed (-32603): ${UNREADABLE_MEDIA_PEER}`;

function readUnreadableMediaFailure(message = UNREADABLE_MEDIA_MESSAGE) {
  const event: AgentEvent = {
    type: 'error',
    data: {
      message,
      reason: 'acp-request-failed',
      errorStatus: 400,
      usageLimit: false,
      unreadableMedia: message === UNREADABLE_MEDIA_MESSAGE,
      isTerminal: true,
    },
  };
  return readTerminalTurnErrorSignals(event, redactEventForRenderer(event), {
    providerId: AGY_PROVIDER_ID,
    hasRecoverableSessionContext: true,
  });
}

function makeAgyItem(
  clientId: string,
  text: string,
  overrides: {
    providerId?: string;
    resumeSessionId?: string;
  } = {},
): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'gemini-4-neon',
    effort: 'high',
    permissionMode: 'ask',
    workingDir: '/repo',
    chatMessage: {
      clientId,
      role: 'user',
      content: text,
      isStreaming: false,
      createdAt: '2026-12-14T00:00:00.000Z',
    },
    createOpts: {
      agentKind: 'acp',
      workingDir: '/repo',
      providerId: overrides.providerId ?? AGY_PROVIDER_ID,
      model: 'gemini-4-neon',
      effort: 'high',
      permissionMode: 'ask',
      ...(overrides.resumeSessionId ? { resumeSessionId: overrides.resumeSessionId } : {}),
    },
  };
}

function createRebuildHarness(options: {
  hasAssistantProgressAfter?: () => Promise<boolean>;
  onResumableTurnError?: NonNullable<ConstructorParameters<typeof AgentInputCoordinator>[0]['onResumableTurnError']>;
  preserveAutoResumeOnClose?: boolean;
} = {}) {
  let running = false;
  let runtime: { id: number } | null = null;
  let nextRuntimeId = 1;
  const closedRuntimes: Array<{ id: number }> = [];
  const dispatched: Array<{ runtimeId: number; message: unknown }> = [];

  const sendToAgent = vi.fn(async (_sessionId: string, message: unknown, _createOpts: unknown, sendOpts: AgentInputSendOpts) => {
    if (!runtime) {
      runtime = { id: nextRuntimeId++ };
    }
    sendOpts.onVendorTurnReserved?.(dispatched.length + 1);
    await sendOpts.persistUserMessage?.onPersisting?.();
    await sendOpts.persistUserMessage?.onPersisted?.();
    running = true;
    dispatched.push({ runtimeId: runtime.id, message });
    return { kind: 'session-dispatch' as const, source: 'acp', dispatched: true as const };
  });

  const closeSessionForRebuild = vi.fn(async (sessionId: string) => {
    if (runtime) {
      closedRuntimes.push(runtime);
      runtime = null;
    }
    coordinator.onSessionClosed(sessionId, {
      preserveInputBoundary: true,
      preserveAutoResumeIntent: options.preserveAutoResumeOnClose === true,
      wakeQueuedInput: true,
    });
  });

  const coordinator = new AgentInputCoordinator({
    sendToAgent,
    steerToAgent: vi.fn(async () => {}),
    abortSession: vi.fn(async () => {
      running = false;
    }),
    isTurnRunning: () => running,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'acp',
    getSdkSessionId: async () => 'native-session-1',
    getTurnSessionIdentity: () => runtime,
    closeSessionForRebuild,
    hasAssistantProgressAfter: options.hasAssistantProgressAfter ?? (async () => false),
    onResumableTurnError: options.onResumableTurnError,
    createUserMessage: vi.fn(async () => ({}) as never),
    touchUserSend: vi.fn(async () => {}),
    emitProjection: vi.fn(),
  });

  return {
    coordinator,
    sendToAgent,
    closeSessionForRebuild,
    dispatched,
    closedRuntimes,
    getRuntime: () => runtime,
    replaceRuntime: () => {
      runtime = { id: nextRuntimeId++ };
      return runtime;
    },
    setRunning: (value: boolean) => {
      running = value;
    },
    waitForDispatched: async (sid: string, count: number) => {
      await vi.waitFor(() => {
        expect(dispatched).toHaveLength(count);
        expect(coordinator.hasActiveDispatchedTurn(sid)).toBe(true);
      });
    },
  };
}

describe('ACP transient runtime rebuild recovery', () => {
  it.each([
    [
      'stale Antigravity model catalog',
      AGY_STALE_CATALOG_MESSAGE,
      { reason: 'acp-request-failed', providerId: AGY_PROVIDER_ID, hasRecoverableSessionContext: false },
    ],
    [
      'Antigravity transient 404',
      'ACP session/prompt failed (-32603): NOT_FOUND (code 404): Requested entity was not found.',
      { reason: 'acp-request-failed', errorStatus: 404, providerId: AGY_PROVIDER_ID, hasRecoverableSessionContext: true },
    ],
    [
      'Antigravity transient 400',
      'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Request contains an invalid argument.',
      { reason: 'acp-request-failed', errorStatus: 400, providerId: AGY_PROVIDER_ID, hasRecoverableSessionContext: true },
    ],
    [
      'Antigravity executor missing tool step',
      AGY_EXECUTOR_STEP_MESSAGE,
      { reason: 'acp-request-failed', providerId: AGY_PROVIDER_ID, hasRecoverableSessionContext: true },
    ],
    [
      'Antigravity executor missing tool step without prior context',
      AGY_EXECUTOR_STEP_MESSAGE,
      { reason: 'acp-request-failed', providerId: AGY_PROVIDER_ID, hasRecoverableSessionContext: false },
    ],
  ])('closes and rebuilds the stale runtime on manual retryLastError for %s', async (_label, message, signals) => {
    const h = createRebuildHarness();
    const sid = 'manual-retry-rebuild';
    await h.coordinator.ensureQueueRestored(sid);

    h.coordinator.enqueue(sid, makeAgyItem('u1', 'fix the failing build'));
    await h.waitForDispatched(sid, 1);
    const initialRuntime = h.getRuntime();
    expect(initialRuntime?.id).toBe(1);

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', message, signals);

    const outcome = await h.coordinator.retryLastErrorWithOutcome(sid);
    expect(outcome.outcome).toBe('resumed');
    await h.waitForDispatched(sid, 2);

    expect(h.closeSessionForRebuild).toHaveBeenCalledTimes(1);
    expect(h.closedRuntimes).toEqual([initialRuntime]);
    expect(h.dispatched[1]?.runtimeId).toBe(2);
    expect(h.dispatched[1]?.message).toEqual({ type: 'user', content: 'fix the failing build' });
  });

  it('skips manual retry runtime close for ordinary errors or when the failing runtime was already replaced', async () => {
    const ordinary = createRebuildHarness();
    const sid = 'ordinary-retry';
    await ordinary.coordinator.ensureQueueRestored(sid);
    ordinary.coordinator.enqueue(sid, makeAgyItem('u1', 'hello'));
    await ordinary.waitForDispatched(sid, 1);
    ordinary.setRunning(false);
    ordinary.coordinator.onTurnEvent(
      sid,
      'error',
      'ACP session/prompt failed (-32603): unknown model key gemini-4-nonexistent: model not found',
      { reason: 'acp-request-failed', providerId: AGY_PROVIDER_ID },
    );
    await ordinary.coordinator.retryLastError(sid);
    await ordinary.waitForDispatched(sid, 2);
    expect(ordinary.closeSessionForRebuild).not.toHaveBeenCalled();
    expect(ordinary.dispatched[1]?.runtimeId).toBe(1);

    const replaced = createRebuildHarness();
    await replaced.coordinator.ensureQueueRestored(sid);
    replaced.coordinator.enqueue(sid, makeAgyItem('u2', 'retry after switch'));
    await replaced.waitForDispatched(sid, 1);
    replaced.setRunning(false);
    replaced.coordinator.onTurnEvent(sid, 'error', AGY_STALE_CATALOG_MESSAGE, {
      reason: 'acp-request-failed',
      providerId: AGY_PROVIDER_ID,
      hasRecoverableSessionContext: false,
    });
    const replacementRuntime = replaced.replaceRuntime();
    await replaced.coordinator.retryLastError(sid);
    await replaced.waitForDispatched(sid, 2);
    expect(replaced.closeSessionForRebuild).not.toHaveBeenCalled();
    expect(replaced.dispatched[1]?.runtimeId).toBe(replacementRuntime.id);
  });

  it('keeps deterministic catalog errors from poisoning or closing the runtime on follow-up and manual retry', async () => {
    const followUp = createRebuildHarness();
    const sid = 'deterministic-catalog';
    await followUp.coordinator.ensureQueueRestored(sid);
    followUp.coordinator.enqueue(sid, makeAgyItem('u1', 'first prompt'));
    await followUp.waitForDispatched(sid, 1);
    followUp.setRunning(false);
    followUp.coordinator.onTurnEvent(sid, 'error', AGY_STALE_CATALOG_MESSAGE, {
      reason: 'acp-request-failed',
      providerId: AGY_PROVIDER_ID,
      sdkError: 'model_not_found',
      hasRecoverableSessionContext: false,
    });
    followUp.coordinator.clearError(sid);
    followUp.coordinator.enqueue(sid, makeAgyItem('u2', 'continue please'));
    await followUp.waitForDispatched(sid, 2);
    expect(followUp.closeSessionForRebuild).not.toHaveBeenCalled();
    expect(followUp.dispatched[1]?.runtimeId).toBe(1);

    const manual = createRebuildHarness();
    await manual.coordinator.ensureQueueRestored(sid);
    manual.coordinator.enqueue(sid, makeAgyItem('u3', 'retry me'));
    await manual.waitForDispatched(sid, 1);
    manual.setRunning(false);
    manual.coordinator.onTurnEvent(sid, 'error', AGY_STALE_CATALOG_MESSAGE, {
      reason: 'acp-request-failed',
      providerId: AGY_PROVIDER_ID,
      errorStatus: 429,
      hasRecoverableSessionContext: false,
    });
    await manual.coordinator.retryLastError(sid);
    await manual.waitForDispatched(sid, 2);
    expect(manual.closeSessionForRebuild).not.toHaveBeenCalled();
    expect(manual.dispatched[1]?.runtimeId).toBe(1);
  });

  it.each([
    ['stale model catalog', AGY_STALE_CATALOG_MESSAGE, false],
    ['executor missing tool step', AGY_EXECUTOR_STEP_MESSAGE, true],
    ['executor missing tool step without prior context', AGY_EXECUTOR_STEP_MESSAGE, false],
  ])('rebuilds a poisoned agy runtime before dispatching a follow-up user message (%s)', async (_label, message, hasRecoverableSessionContext) => {
    const h = createRebuildHarness();
    const sid = `follow-up-after-poison-${String(hasRecoverableSessionContext)}`;
    await h.coordinator.ensureQueueRestored(sid);

    h.coordinator.enqueue(sid, makeAgyItem('u1', 'first prompt'));
    await h.waitForDispatched(sid, 1);
    const poisonedRuntime = h.getRuntime();
    expect(poisonedRuntime?.id).toBe(1);

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', message, {
      reason: 'acp-request-failed',
      providerId: AGY_PROVIDER_ID,
      hasRecoverableSessionContext,
    });

    h.coordinator.clearError(sid);
    h.coordinator.enqueue(sid, makeAgyItem('u2', 'continue please'));
    await h.waitForDispatched(sid, 2);

    expect(h.closeSessionForRebuild).toHaveBeenCalledTimes(1);
    expect(h.closedRuntimes).toEqual([poisonedRuntime]);
    expect(h.dispatched[1]?.runtimeId).toBe(2);
    expect(h.dispatched[1]?.message).toEqual({ type: 'user', content: 'continue please' });
  });

  it('replays the original prompt on fresh first-beat catalog auto-resume and stays continuation-only with prior context', async () => {
    const fresh = createRebuildHarness({
      hasAssistantProgressAfter: async () => false,
      preserveAutoResumeOnClose: true,
      onResumableTurnError: () => ({
        reason: ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON,
        attempt: 1,
        maxAttempts: ACP_TRANSIENT_MODEL_CATALOG_MAX_CONSECUTIVE_ATTEMPTS,
        sessionTotal: 1,
      }),
    });
    const sid = 'fresh-auto-resume';
    await fresh.coordinator.ensureQueueRestored(sid);
    fresh.coordinator.enqueue(sid, makeAgyItem('u1', 'write unit tests'));
    await fresh.waitForDispatched(sid, 1);

    fresh.setRunning(false);
    fresh.coordinator.onTurnEvent(sid, 'error', AGY_STALE_CATALOG_MESSAGE, {
      reason: 'acp-request-failed',
      providerId: AGY_PROVIDER_ID,
      hasRecoverableSessionContext: false,
    });
    await fresh.closeSessionForRebuild(sid);
    const freshOutcome = await fresh.coordinator.autoRetryLastError(sid, 1);
    expect(freshOutcome).toBe('resumed');
    await fresh.waitForDispatched(sid, 2);
    expect(fresh.dispatched[1]?.message).toEqual({ type: 'user', content: 'write unit tests' });

    const resumed = createRebuildHarness({
      hasAssistantProgressAfter: async () => false,
      preserveAutoResumeOnClose: true,
      onResumableTurnError: () => ({
        reason: ACP_TRANSIENT_MODEL_CATALOG_AUTO_RESUME_REASON,
        attempt: 1,
        maxAttempts: ACP_TRANSIENT_MODEL_CATALOG_MAX_CONSECUTIVE_ATTEMPTS,
        sessionTotal: 1,
      }),
    });
    const resumedSid = 'resumed-auto-resume';
    await resumed.coordinator.ensureQueueRestored(resumedSid);
    resumed.coordinator.enqueue(resumedSid, makeAgyItem('u2', 'deploy service'));
    await resumed.waitForDispatched(resumedSid, 1);

    resumed.setRunning(false);
    resumed.coordinator.onTurnEvent(resumedSid, 'error', AGY_STALE_CATALOG_MESSAGE, {
      reason: 'acp-request-failed',
      providerId: AGY_PROVIDER_ID,
      hasRecoverableSessionContext: true,
    });
    await resumed.closeSessionForRebuild(resumedSid);
    const resumedOutcome = await resumed.coordinator.autoRetryLastError(resumedSid, 1);
    expect(resumedOutcome).toBe('resumed');
    await resumed.waitForDispatched(resumedSid, 2);
    expect(resumed.dispatched[1]?.message).not.toEqual({ type: 'user', content: 'deploy service' });
    expect(String((resumed.dispatched[1]?.message as { content?: string })?.content)).toMatch(
      /continue from where it left off/i,
    );
  });

  it.each([
    ['structured unreadable-media signal', true],
    ['message-only unreadable-media rejection', false],
  ])('closes the poisoned ACP runtime once on manual retry for %s', async (_label, structured) => {
    const h = createRebuildHarness();
    const sid = `unreadable-media-manual-${String(structured)}`;
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, makeAgyItem('u1', 'fix the broken video handling'));
    await h.waitForDispatched(sid, 1);
    const poisonedRuntime = h.getRuntime();
    expect(poisonedRuntime?.id).toBe(1);

    h.setRunning(false);
    const failure = structured
      ? readUnreadableMediaFailure()
      : { message: UNREADABLE_MEDIA_MESSAGE, signals: { reason: 'acp-request-failed', errorStatus: 400, usageLimit: false } };
    h.coordinator.onTurnEvent(sid, 'error', failure.message, failure.signals);

    const outcome = await h.coordinator.retryLastErrorWithOutcome(sid);
    expect(outcome.outcome).toBe('resumed');
    await h.waitForDispatched(sid, 2);

    expect(h.closeSessionForRebuild).toHaveBeenCalledTimes(1);
    expect(h.closedRuntimes).toEqual([poisonedRuntime]);
    expect(h.dispatched[1]?.runtimeId).toBe(2);
    expect(h.dispatched[1]?.message).toEqual({ type: 'user', content: 'fix the broken video handling' });
  });

  it.each([
    ['structured unreadable-media signal', true],
    ['message-only unreadable-media rejection', false],
  ])('closes the poisoned ACP runtime once before dispatching a follow-up for %s', async (_label, structured) => {
    const h = createRebuildHarness();
    const sid = `unreadable-media-follow-up-${String(structured)}`;
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, makeAgyItem('u1', 'first prompt'));
    await h.waitForDispatched(sid, 1);
    const poisonedRuntime = h.getRuntime();
    expect(poisonedRuntime?.id).toBe(1);

    h.setRunning(false);
    const failure = structured
      ? readUnreadableMediaFailure()
      : { message: UNREADABLE_MEDIA_MESSAGE, signals: { reason: 'acp-request-failed', errorStatus: 400, usageLimit: false } };
    h.coordinator.onTurnEvent(sid, 'error', failure.message, failure.signals);

    h.coordinator.clearError(sid);
    h.coordinator.enqueue(sid, makeAgyItem('u2', 'continue please'));
    await h.waitForDispatched(sid, 2);

    expect(h.closeSessionForRebuild).toHaveBeenCalledTimes(1);
    expect(h.closedRuntimes).toEqual([poisonedRuntime]);
    expect(h.dispatched[1]?.runtimeId).toBe(2);
    expect(h.dispatched[1]?.message).toEqual({ type: 'user', content: 'continue please' });
  });

  it('omits failed unreadable-media attachments when rebuilding on manual retry', async () => {
    const h = createRebuildHarness();
    const sid = 'unreadable-media-attachment';
    await h.coordinator.ensureQueueRestored(sid);
    const item = makeAgyItem('u1', 'describe this clip');
    item.persistedContent = JSON.stringify({
      text: 'describe this clip',
      images: [{ url: '/repo/clip.mp4', mimeType: 'video/mp4' }],
      pastedTextRanges: [{ start: 0, end: 8, display: 'pasted' }],
    });
    item.files = [{
      id: 'f1',
      name: 'clip.mp4',
      path: '/repo/clip.mp4',
      ext: '.mp4',
      size: 16,
      category: 'file',
      mimeType: 'video/mp4',
      base64: 'Q09SUlVQVEVE',
    }];
    item.chatMessage = {
      ...item.chatMessage,
      images: [{ url: '/repo/clip.mp4', mimeType: 'video/mp4', originalName: 'clip.mp4' }],
    };
    h.coordinator.enqueue(sid, item);
    await h.waitForDispatched(sid, 1);
    expect(JSON.stringify(h.dispatched[0]?.message)).toContain('Q09SUlVQVEVE');

    h.setRunning(false);
    const failure = readUnreadableMediaFailure();
    h.coordinator.onTurnEvent(sid, 'error', failure.message, failure.signals);

    const outcome = await h.coordinator.retryLastErrorWithOutcome(sid);
    expect(outcome.outcome).toBe('resumed');
    await h.waitForDispatched(sid, 2);
    expect(h.closeSessionForRebuild).toHaveBeenCalledTimes(1);
    expect(h.dispatched[1]?.runtimeId).toBe(2);
    expect(h.dispatched[1]?.message).toEqual({ type: 'user', content: 'describe this clip' });
    expect(JSON.stringify(h.dispatched[1]?.message)).not.toContain('clip.mp4');
    expect(JSON.stringify(h.dispatched[1]?.message)).not.toContain('Q09SUlVQVEVE');
    const retryPersistedContent = h.sendToAgent.mock.calls[1]?.[3]?.persistUserMessage?.content;
    expect(typeof retryPersistedContent).toBe('string');
    const stored = serializeMessageContent('user', retryPersistedContent);
    expect(parseStoredContent('user', stored)).toEqual({
      text: 'describe this clip',
      images: [],
      files: [],
      pastedTextRanges: [{ start: 0, end: 8, display: 'pasted' }],
    });
  });

  it('keeps recovery instead of dispatching an empty message when retrying an attachment-only unreadable-media turn', async () => {
    const h = createRebuildHarness();
    const sid = 'unreadable-media-attachment-only';
    await h.coordinator.ensureQueueRestored(sid);
    const item = makeAgyItem('u1', '');
    item.persistedContent = JSON.stringify({ text: '', images: [{ url: '/repo/clip.mp4', mimeType: 'video/mp4' }] });
    item.files = [{
      id: 'f1',
      name: 'clip.mp4',
      path: '/repo/clip.mp4',
      ext: '.mp4',
      size: 16,
      category: 'file',
      mimeType: 'video/mp4',
      base64: 'Q09SUlVQVEVE',
    }];
    item.chatMessage = {
      ...item.chatMessage,
      content: '',
      images: [{ url: '/repo/clip.mp4', mimeType: 'video/mp4', originalName: 'clip.mp4' }],
    };
    h.coordinator.enqueue(sid, item);
    await h.waitForDispatched(sid, 1);
    expect(JSON.stringify(h.dispatched[0]?.message)).toContain('Q09SUlVQVEVE');

    h.setRunning(false);
    const failure = readUnreadableMediaFailure();
    h.coordinator.onTurnEvent(sid, 'error', failure.message, failure.signals);

    const outcome = await h.coordinator.retryLastErrorWithOutcome(sid);
    expect(outcome.outcome).toBe('no-progress');
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.closeSessionForRebuild).not.toHaveBeenCalled();
    expect(h.coordinator.getProjection(sid).error).toBe(UNREADABLE_MEDIA_MESSAGE);
    expect(h.coordinator.getProjection(sid).recovery?.kind).toBe('active-turn');

    h.coordinator.clearError(sid);
    h.coordinator.enqueue(sid, makeAgyItem('u2', 'describe the frames instead'));
    await h.waitForDispatched(sid, 2);
    expect(h.closeSessionForRebuild).toHaveBeenCalledTimes(1);
    expect(h.dispatched[1]?.runtimeId).toBe(2);
    expect(h.dispatched[1]?.message).toEqual({ type: 'user', content: 'describe the frames instead' });
  });

  it('keeps other 400s and quoted user text from poisoning the runtime', async () => {
    const cases: Array<[string, string]> = [
      ['other 400', 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Unable to process input: the request is malformed.'],
      ['quoted user text', `ACP session/prompt failed (-32603): User quoted: "${UNREADABLE_MEDIA_PEER}"`],
      ['user text ending with quote', `ACP session/prompt failed (-32603): ${UNREADABLE_MEDIA_PEER} was quoted by the user`],
    ];
    for (const [label, message] of cases) {
      const h = createRebuildHarness();
      const sid = `non-poison-${label}`;
      await h.coordinator.ensureQueueRestored(sid);
      h.coordinator.enqueue(sid, makeAgyItem('u1', 'first prompt'));
      await h.waitForDispatched(sid, 1);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', message, {
        reason: 'acp-request-failed',
        errorStatus: 400,
        usageLimit: false,
      });
      h.coordinator.clearError(sid);
      h.coordinator.enqueue(sid, makeAgyItem('u2', 'continue please'));
      await h.waitForDispatched(sid, 2);
      expect(h.closeSessionForRebuild, label).not.toHaveBeenCalled();
      expect(h.dispatched[1]?.runtimeId, label).toBe(1);
    }
  });
});
