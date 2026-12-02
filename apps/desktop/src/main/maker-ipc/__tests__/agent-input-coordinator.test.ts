import { createBotModelRouteApplier } from '../botModelRouteReconciler.js';
import { BotCapabilityRefreshDeferredError } from '../botCompactRuntimeRefresh.js';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { createSharedTaskDelivery } from '../../mcp-integrations/sharedTaskDelivery.js';
import { stampSharedTaskInput } from '../sharedTaskInput.js';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { buildTaskDeepLink } from '../../../shared/deepLinkSchemes.js';
import { schedulePendingInteractionTimeout, type PendingInteractionTimeoutEntry } from '../interactionTimeout.js';
import { desktopContextRecoveryAbortSignal } from '../contextRecoveryAssembly.desktop.js';
import { acceptedAttachmentReplay } from '../attachmentReplay.js';
import { normalizeUserMessage } from '../normalizeAttachments.desktop.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../localDb/client/current.js';
import { saveAgentInputQueueSnapshot, awaitAgentInputQueueSnapshotPersistence, readInputDeliveryReceipts, loadAgentInputQueueSnapshot, loadAgentInputQueueSnapshotCounts, saveCancelledInputDelivery } from '../../localDb/agentInputQueueSnapshots.js';
import { createInputEnqueueHarness, createInputRetryHarness, createInputStopHarness, createSavedQuotaRestoreHarness } from './inputEnqueueHarness.js';
import { runSessionExecutionAction } from '../sessionExecutionActions.js';
import { createSharedPermission } from '../sharedPermission.js';
import type { InteractionDecision } from '@cindy/maker-core';
import { ACP_IMAGE_PROMPT_TOO_LARGE, TurnDispatchRejectedError } from '@cindy/maker-core';
import { toDesktopSessionDispatchOutcome } from '../../maker-host/send-outcome.js';
import { getMainClassicalStyle, getResolvedMainLocale } from '../../i18n.desktop.js';
import { mcpAppModelContext } from '../../mcp-apps/runtime.js';
import { telegramQuestionOrigin, stampTelegramQuestionAnswer, TELEGRAM_QUESTION_ORIGIN, hasTelegramQuestionRoute } from '../telegramQuestionReply';
import { FORWARDED_REQUEST_RECEIPT } from '../../../shared/forwardedRequest.js';
import { BOT_GROUP_CLIENT_ID } from '../../../shared/botGroupChat.js';
import { authorizeGroupTool, registerGroupToolAuthority } from '../botGroupToolAuthorization.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ScriptTarget, transpileModule } from 'typescript';
import { AgentStartupStoppedError, ASYNC_QUESTION_ANSWER, AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_USER_INTENT, appendAutoReviewUserIntent } from '@cindy/maker-core';
import { REPLY_QUOTE_SOURCE_CONTENT } from '../chatReplyQuoteNote';
import { AUTO_REVIEW_DELEGATED_CONTINUATION, restoreAutoReviewUserIntent, type AutoReviewHistoryMessage } from '../autoReviewUserIntent.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { admitTaskAction, bindTaskActionInput, settleTaskActionInput, taskActionInputGuard } from '../taskActionAuthorization.js';
import { isBotCandidateUnavailable } from '../botCandidateRecovery.js';
import { computeModelGroupSwitchOffer } from '../../model-groups/switchOffer.js';
import { createSessionRuntimeFallback } from '../sessionRuntimeFallback.js';
import { performSessionAgentSwitch, type AgentSwitchSessionRow } from '../sessionAgentSwitchHandler.js';
import * as delegationHistory from '../botDelegationHistory.js';
import { modelGroupCandidateKey, type ModelGroupCandidate } from '../../../shared/modelGroups.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import { RemoteAccountReadUnavailable } from '../../subscription-accounts/remotePreflight.js';
import { canRecoverUndeliveredOrcaReport } from '../../../shared/sharedTaskRecovery.js';
import { AutoResumeBookkeeping } from '../autoResumeBookkeeping.js';
import { createInterruptedTurnAutoResumeHooks } from '../interruptedTurnAutoResumeHooks.js';
import { ProviderGroupUsageLimitError, providerGroupSwitchCause } from '../../provider-group/failurePolicy.js';
import { SUPERSEDE_ASYNC_QUESTIONS, type Session } from '@cindy/maker-core';
import { createSessionBindingLifecycle, createSessionCloseTeardown } from '../sessionBindingLifecycle.js';
import { captureProductTurnFailureOwner, createDeferredProductTurnFailureGate } from '../productTurnFailureOwner.js';
import { createProviderGroupHeldRecovery, createProviderGroupHeldTurnErrors } from '../../provider-group/heldTurnErrors.js';
import { createProviderGroupHeldWorkerTerminals } from '../../provider-group/heldWorkerTerminals.js';
import { UpstreamMergeController, type UpstreamMergeDependencies } from '../../cindy-make/upstreamMergeController.js';
import { createProviderGroupService, type ProviderGroupServiceDeps } from '../../provider-group/service.js';
import { createProviderGroupGuestSwitch } from '../../provider-group/guestSwitch.js';
import { createProviderGroupRouter } from '../../provider-group/router.js';
import type { ProviderGroupConfig } from '../../../shared/providerGroup.js';
import { createAutomaticContinueEligibility } from '../automaticContinueEligibility.js';
import { createBotModelSelectionCoordinator } from '../botModelSelectionCoordinator.js';
import { acquireSendToSessionLock, withSendToSessionLock } from '../sendToSessionLock.js';
import * as dbCurrent from '../../localDb/client/current.js';
import { prepareBotPermissionDispatch, retryBotWelcomePermissionDispatch, withBotPermissionChangeForBot } from '../botPermissionDispatch.js';
import { GitSnapshotCoordinator, type GitSnapshotCoordinatorDeps } from '../../git-snapshot/gitSnapshotCoordinator.js';
import { UsageLimitAutoResume, USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES } from '../usageLimitAutoResume.js';
import { MCP_APP_MESSAGE_CLIENT_PREFIX, MCP_APP_MESSAGE_GUARD } from '../../mcp-apps/message.js';
import { runSchedulerQueuedPreparation } from '../schedulerQueuedPreparation.js';
import {
  createPiTranslateContext, disposePiTranslateContext, translatePiEvent,
} from '../../../../../../packages/maker-core/src/agents/pi/translator.js';
import type { AgentEvent } from '../../../../../../packages/maker-core/src/types/events.js';
import type { Logger } from '../../../../../../packages/maker-core/src/interfaces/logger.js';
import {
  InterruptedTurnAutoResumeGuard, INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS,
  isInterruptedTurnError,
} from '../interruptedTurnAutoResume.js';
import { createQueuedDispatchReceipts } from '../queuedDispatchReceipts.js';
import { discardQueuedInvitationWelcomes } from '../queuedInvitationWelcome.js';
import { createOrcaInterAgentDispatcher } from '../orcaInterAgentDispatcher.js';
import { buildOrcaQueueDispatchNote } from '../orcaQueueNote.js';
import { createOrcaWorkerReportQueue } from '../orcaWorkerReportQueue.js';
import {
  createOrcaTeamService,
  type OrcaTeamServiceDeps,
  type OrcaWorkerRecordSnapshot,
} from '../orcaTeamService.js';
import { createSessionControlService, rebuildSessionQueueItem } from '../sessionControlService.js';
import type {
  AgentInputCoordinatorDeps,
  AgentInputHostSendFailureCode,
  AgentInputSendResult,
} from '../agent-input-coordinator.desktop.js';
import type {
  AgentInputCreateOpts,
  AgentInputProjection,
  AgentInputQueuedMessage,
} from '../../../shared/agentInputQueue.js';
import { HOST_ONLY_AGENT_PREFIX, USAGE_LIMIT_RESET_AUTO_RESUME_REASON, isAutomaticInputOriginKind } from '../../../shared/agentInputQueue.js';
import { buildRemoteWorkerQueuedMessage, createOrcaRemoteWorkerRuntime, type RemoteWorkerTurnEnd } from '../orcaRemoteWorkerRuntime.js';
import { stampMobileClientOrigin } from '../mobileClientPromptNote.js';
import {
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  CONTINUE_AFTER_ERROR_PROMPT,
  UI_ACTION_TRIGGER_PREFIX,
} from '../../../shared/interruptedTurn.js';
import type { RecoveryContextSnapshot } from '../recoveryCoordinator.js';
import {
  stampTrustedDesktopQueuedOrigin,
  stampTrustedDeviceLinkQueuedOrigin,
  createMakerSendTransaction,
  type MakerSendTransactionSession,
  TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT,
  TRUSTED_DESKTOP_QUEUE_ORIGIN,
} from '../makerSendTransaction.js';


const mocks = vi.hoisted(() => {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return {
    createMessage: vi.fn(async (...args: unknown[]) => {
      void args;
      return {};
    }),
    touchUserSendInDb: vi.fn(async () => {}),
    logger,
  };
});

describe('task action dispatch authorization', () => {
  // Unit integration, shared-task-mode.md: the new native handoff must join the
  // existing busy input queue and dispatch once when idle, preserving author/runtime.
  // Adjacent tests enqueue local items directly and miss the guest composer path.
  // Filtered standalone: 67.03s (65.67s existing fixture collection; new case 85ms).
  it('drains a received shared-task handoff once after the original turn ends', async () => {
    const h = createHarness(), sid = 'shared-target';
    h.setRunning(true);
    await h.coordinator.ensureQueueRestored(sid);
    const peer = sharedTaskHostPeer('share', 'owner-desktop');
    const author = { sharedTaskId: 'share', sessionId: sid, memberId: 'member', accountId: 'guest', displayName: 'Guest' };
    const capture = { author, isCurrent: () => true, authorize: () => true };
    const task = { agentKind: 'pi' as const, model: 'original', workingDir: '/original', permissionMode: 'ask' };
    const delivery = createSharedTaskDelivery({
      caller: () => ({ key: 'source-input', current: true, accountScoped: true, planMode: false }),
      captureGroupAccess: async () => null, assertActionCurrent: async () => {},
      invoke: async (target, channel, args, options) => {
        expect(target).toBe(peer);
        options.preSend();
        if (channel === 'local-db:sessions:get') return { ok: true, result: { id: sid, status: 'active', agentKind: 'pi', clearedAt: null } };
        if (channel === 'maker:input:get-projection') {
          const [clientId] = (args[1] as { deliveryClientIds: string[] }).deliveryClientIds;
          return { ok: true, result: { inputDeliveryVersion: 1, deliveryReceipts: [{ clientId,
            state: h.coordinator.getProjection(sid).pendingQueue.some(item => item.clientId === clientId) ? 'pending' : 'unknown' }] } };
        }
        expect(channel).toBe('maker:input:enqueue');
        const item = stampSharedTaskInput(args[1] as AgentInputQueuedMessage, capture, task);
        return { ok: true, result: runDeviceLinkInvokeContext({ controllerDeviceId: 'guest-device', channel, sharedTask: capture },
          () => h.coordinator.enqueue(sid, item)) };
      },
    });
    const receipt = await delivery({ target: buildTaskDeepLink(sid, peer), message: 'Chosen result',
      context: { sessionId: 'local-source', sessionInstanceId: 'source-instance', agentKind: 'codex', workingDir: '/source' } });
    expect(receipt).toMatchObject({ ok: true, wake_kind: 'queued', delivery_state: 'pending' });
    expect(h.sendToAgent).not.toHaveBeenCalled();
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sendToAgent).toHaveBeenCalledOnce());
    expect(h.sendToAgent.mock.calls[0]).toMatchObject([sid, expect.anything(), task, {
      persistUserMessage: { content: 'Chosen result', sharedTaskAuthor: author },
    }]);
  });
  // Unit regression through the production coordinator: revocation/restore cannot
  // deliver an automatic message, while the following owner input still runs.
  // teammate-authority.md「延迟投递只认真实撤权」: the revoked item settles before the
  // send transaction, so the receiving task gets no user row or failed reply for it.
  it.each(['revoked', 'restored'] as const)('discards %s automatic input without blocking owner input', async mode => {
    const h = createHarness(), sid = 'task-action-target';
    let current = true;
    const dispatched = vi.fn();
    h.sendToAgent.mockImplementation(async (_id, _message, _opts, sendOpts) => {
      await sendOpts[MCP_APP_MESSAGE_GUARD]?.();
      dispatched();
      return sendSuccess();
    });
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    const queued = makeItem('automatic', 'Continue');
    bindTaskActionInput(sid, queued, async () => { if (!current) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'); });
    h.coordinator.enqueue(sid, mode === 'restored' ? JSON.parse(JSON.stringify(queued)) : queued);
    h.coordinator.enqueue(sid, makeItem('owner', 'Owner message'));
    await flush();
    expect(dispatched).not.toHaveBeenCalled();
    current = false;
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(h.sendToAgent.mock.calls[0]![3].persistUserMessage?.clientId).toBe('owner');
    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledWith(sid, expect.objectContaining({ clientId: 'automatic' }));
    expect(h.onUndispatchedUserTurn).not.toHaveBeenCalled();
    expect(mocks.logger.info).toHaveBeenCalledWith(
      'discarding revoked task action input before dispatch',
      expect.objectContaining({
        sessionId: sid, clientId: 'automatic', stage: 'pre-check',
        errorCode: mode === 'restored' ? 'TASK_ACTION_AUTHORIZATION_REQUIRED' : 'TASK_ACTION_AUTHORIZATION_EXPIRED',
      }),
    );
    expect(h.coordinator.getProjection(sid)).toMatchObject({ error: null, pendingQueue: [] });
  });

  // Reviews on #7969. A queued task message is judged until its row is persisted: the drain
  // pre-check, then the send transaction's re-check right before persistence. A proven revocation
  // leaves the queue without a trace; a check that merely failed (group transport, database not
  // ready) keeps it as a retryable queue head. Once persisted the message is delivered: a refusal
  // there could only leave a user row with a failed reply, and a queued task action cannot be
  // retried (its guard is bound to the original clientId).
  it.each([
    { name: 'a failed pre-check', call: 1, error: 'failed', outcome: 'retained' },
    { name: 'a failed re-check before persistence', call: 2, error: 'failed', outcome: 'retained' },
    { name: 'a revocation before persistence', call: 2, error: 'revoked', outcome: 'discarded' },
    { name: 'a group revocation before persistence', call: 2, error: 'group-revoked', outcome: 'discarded' },
    { name: 'a revocation after persistence', call: 3, error: 'revoked', outcome: 'delivered' },
  ] as const)('$name is $outcome', async ({ call, error, outcome }) => {
    const h = createHarness(), sid = `task-action-judged-${call}-${error}`;
    const dispatched = vi.fn();
    h.sendToAgent.mockImplementation(async (_id, _message, _opts, sendOpts) => {
      await sendOpts[MCP_APP_MESSAGE_GUARD]?.();
      await sendOpts.persistUserMessage?.onPersisted?.();
      await sendOpts[MCP_APP_MESSAGE_GUARD]?.();
      dispatched();
      return sendSuccess();
    });
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    let calls = 0;
    const queued = makeItem('automatic', 'Continue');
    bindTaskActionInput(sid, queued, async () => {
      if (++calls !== call) return;
      if (error === 'group-revoked')
        throw Object.assign(new Error('private message body must not reach logs'), { code: 'GROUP_AUTHORIZATION_REQUIRED' });
      throw error === 'revoked'
        ? new Error('TASK_ACTION_AUTHORIZATION_EXPIRED')
        : Object.assign(new Error('verification unavailable'), { code: 'GROUP_AUTHORIZATION_UNAVAILABLE' });
    });
    h.coordinator.enqueue(sid, queued);
    await flush();
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    if (outcome === 'delivered') {
      await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
      await flush();
      expect(calls).toBe(2); // pre-check and the re-check before persistence; none afterwards
      expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
    } else if (outcome === 'discarded') {
      await vi.waitFor(() => expect(h.onDiscardedQueuedMessage).toHaveBeenCalledOnce());
      expect(dispatched).not.toHaveBeenCalled();
      expect(h.coordinator.getProjection(sid)).toMatchObject({ error: null, recovery: null, pendingQueue: [] });
      // #8516: a revocation at the second guard used to discard without a reason log.
      // This production coordinator unit case also ensures arbitrary group error text stays private.
      const errorCode = error === 'group-revoked' ? 'GROUP_AUTHORIZATION_REQUIRED' : 'TASK_ACTION_AUTHORIZATION_EXPIRED';
      expect(mocks.logger.info).toHaveBeenCalledWith(
        'discarding revoked task action input before dispatch',
        { sessionId: sid, clientId: 'automatic', stage: 'before-persistence', reason: errorCode, errorCode },
      );
    } else {
      await vi.waitFor(() => expect(h.coordinator.getProjection(sid).recovery).toEqual({ kind: 'queue-head', clientId: 'automatic' }));
      expect(dispatched).not.toHaveBeenCalled();
      expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
      expect(h.coordinator.getProjection(sid).pendingQueue).toHaveLength(1);
    }
    if (outcome !== 'discarded') {
      expect(mocks.logger.info.mock.calls.filter(([event]) =>
        event === 'discarding revoked task action input before dispatch')).toHaveLength(0);
    }
    // No outcome may leave a persisted user row with a failed reply behind.
    expect(h.onUndispatchedUserTurn).not.toHaveBeenCalled();
  });

  // The guard is judged only before the first persist. A recovery copy of an accepted turn
  // (automatic or manual "continue", zero-output resend) has a new clientId and text, so it must
  // not inherit the original delivery guard, the "requires authorization" mark or the
  // teammate-origin heuristic; it runs under the receiving task's own permissions.
  describe('recovery of an accepted task action turn', () => {
    const TAKEOVER = { error: 'API Error: Connection closed mid-response.', attempt: 1, maxAttempts: 5, sessionTotal: 1 } as const;

    const settled = vi.fn(async () => {});
    async function failAcceptedTurn(mode: 'auto' | 'manual', progress: boolean) {
      const h = createHarness(), sid = `accepted-task-action-${mode}-${progress}`;
      const queued = makeItem('teammate-sent', 'Please fix the build', {
        origin: { kind: 'session', senderSessionId: 'sender', senderBotId: 'bot', displayText: 'Please fix the build' },
        autoReviewUserText: { kind: 'agent-request', request: { userText: 'Fix the build' } },
      });
      bindTaskActionInput(sid, queued, Object.assign(async () => {}, { onSettled: settled }));
      if (mode === 'auto') h.setResumableTurnErrorTakeover(TAKEOVER);
      h.setHasAssistantProgressAfter(async () => progress);
      h.coordinator.enqueue(sid, queued);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', TAKEOVER.error, { sdkError: 'server_error' });
      await flush();
      expect(h.coordinator.getProjection(sid).recovery?.kind).toBe('active-turn');
      return { h, sid };
    }

    it.each([
      ['auto', true], ['auto', false], ['manual', true], ['manual', false],
    ] as const)('dispatches the %s recovery copy (progress: %s) instead of discarding it', async (mode, progress) => {
      const { h, sid } = await failAcceptedTurn(mode, progress);
      if (mode === 'auto') await expect(h.coordinator.autoRetryLastError(sid, TAKEOVER.sessionTotal)).resolves.toBe('resumed');
      else await h.coordinator.retryLastError(sid);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
      expect(h.sendToAgent.mock.calls[1]![1]).toEqual({
        type: 'user', content: progress ? CONTINUE_AFTER_ERROR_PROMPT : 'Please fix the build',
      });
      // Attribution survives; only the delivery guard is gone.
      expect(h.onDispatchedUserTurn.mock.calls[1]![1]).toMatchObject({
        origin: { senderBotId: 'bot' },
        autoReviewUserText: { kind: 'agent-request', request: { userText: 'Fix the build' } },
      });
      // The original's settle callback (receiver claim / sender receipt) still runs for the copy.
      await settleTaskActionInput(h.onDispatchedUserTurn.mock.calls[1]![1]);
      expect(settled).toHaveBeenCalledOnce();
    });

    it('still judges a never-persisted queue head when its retry follows a failed check', async () => {
      const h = createHarness(), sid = 'task-action-queue-head-retry';
      let revoked = false;
      const queued = makeItem('teammate-sent', 'Please fix the build', {
        origin: { kind: 'session', senderSessionId: 'sender', senderBotId: 'bot', displayText: 'Please fix the build' },
      });
      bindTaskActionInput(sid, queued, async () => {
        throw revoked ? new Error('TASK_ACTION_AUTHORIZATION_EXPIRED')
          : Object.assign(new Error('verification unavailable'), { code: 'GROUP_AUTHORIZATION_UNAVAILABLE' });
      });
      h.coordinator.enqueue(sid, queued);
      await vi.waitFor(() => expect(h.coordinator.getProjection(sid).recovery).toEqual({ kind: 'queue-head', clientId: 'teammate-sent' }));
      revoked = true;
      await h.coordinator.retryLastError(sid);
      await vi.waitFor(() => expect(h.onDiscardedQueuedMessage).toHaveBeenCalledWith(sid, expect.objectContaining({ clientId: 'teammate-sent' })));
      expect(h.sendToAgent).not.toHaveBeenCalled();
    });
  });
});

// #6399 queue-edit regression: run the actual trusted IPC finalizer plus the
// coordinator edit/dispatch path. The old immutable body discarded owner edits.
// Guard tier wiring is exercised here alongside the existing coordinator cases.
describe('trusted owner queue edits', () => {
  const registerSource = readFileSync(resolve(__dirname, '..', 'register.ts'), 'utf8');
  const start = registerSource.indexOf('  function stampQueuedEditProvenance(');
  const end = registerSource.indexOf('  ipcMain.handle(', start);
  const loadFinalizer = new Function('inputCoordinator', 'getDeviceLinkInvokeContext',
    'captureDataOwnerBroadcastScope', 'isDataOwnerBroadcastScopeCurrent',
    'bindTaskActionInput', 'taskActionInputGuard', 'stampTrustedDeviceLinkQueuedOrigin',
    'stampTrustedDesktopQueuedOrigin', 'stampMobileClientOrigin',
    transpileModule(registerSource.slice(start, end) + '\nreturn stampQueuedEditProvenance;',
      { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText);

  it.each(['text', 'content', 'guest'] as const)('handles a %s edit without inheriting stale body authorization', async mode => {
    const h = createHarness(), sid = 'edited-target';
    const finalized = loadFinalizer(h.coordinator, () => mode === 'guest' ? { sharedTask: {} } : null,
      () => 'account', () => true, bindTaskActionInput, taskActionInputGuard,
      stampTrustedDeviceLinkQueuedOrigin, stampTrustedDesktopQueuedOrigin, stampMobileClientOrigin);
    const dispatched = vi.fn();
    h.sendToAgent.mockImplementation(async (_id, message, _opts, sendOpts) => {
      await sendOpts[MCP_APP_MESSAGE_GUARD]?.();
      dispatched(message);
      return sendSuccess();
    });
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    const queued = { ...makeItem('edited', 'Original body'), origin: {
      kind: 'session' as const, senderSessionId: 'sender', senderBotId: 'bot', displayText: 'Original body',
    } };
    bindTaskActionInput(sid, queued, async () => {});
    h.coordinator.enqueue(sid, queued);
    await flush();
    const finalize = (item: AgentInputQueuedMessage) => finalized(sid, item, mode === 'guest', { isMobile: false });
    if (mode === 'content') h.coordinator.updateContentWithResult(sid, 'edited', makeItem('edited', 'Edited body'), finalize);
    else h.coordinator.updateText(sid, 'edited', 'Edited body', undefined, undefined, false, finalize);
    expect(h.coordinator.getProjection(sid).pendingQueue[0]?.origin).toMatchObject({ kind: 'session', senderSessionId: 'sender' });
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    if (mode === 'guest') {
      await vi.waitFor(() => expect(h.onDiscardedQueuedMessage).toHaveBeenCalled());
      expect(dispatched).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
      expect(JSON.stringify(dispatched.mock.calls)).toContain('Edited body');
      expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
    }
  });
});

describe('retired V1 teammate queue restoration (#10239)', () => {
  // Production restore/resume must remove V1 inputs before transcript persistence
  // or accepted callbacks. Existing recovery tests did not cover these old IDs.
  // Minimal input: one retired row followed by owner input; in-memory unit tier.
  const retiredIds = [
    'bot-dm:old:message',
    'bot-delegation-start:old',
    'bot-delegation-resume:old',
    'bot-delegation-unpause:old',
    'bot-delegation-interject:old',
  ];

  it.each(retiredIds)('discards %s before accepting the following owner input', async clientId => {
    const h = createHarness(), sid = 'retired-mixed';
    const retired = makeItem(clientId, 'Obsolete input');
    h.setLoadQueueSnapshot(async () => [retired, makeItem('following', 'Next user message')]);
    await h.coordinator.ensureQueueRestored(sid);
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['following']);
    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledExactlyOnceWith(sid, retired);
    expect(h.sendToAgent).not.toHaveBeenCalled();
    h.coordinator.resume(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(h.onAcceptedQueuedMessage).toHaveBeenCalledExactlyOnceWith(sid, expect.objectContaining({ clientId: 'following' }), true);
    expect(h.onUserMessagePersisting).toHaveBeenCalledExactlyOnceWith(sid, expect.objectContaining({ clientId: 'following' }));
    expect(h.persistTerminalSendError).not.toHaveBeenCalled();
    expect(h.coordinator.getProjection(sid)).toMatchObject({ error: null, recovery: null, pendingQueue: [] });
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual([]);
  });

  it('settles a retired-only snapshot once and allows the next live input', async () => {
    const h = createHarness(), sid = 'retired-only';
    h.setLoadQueueSnapshot(async () => retiredIds.map(id => makeItem(id, 'Obsolete input')));
    await h.coordinator.ensureQueueRestored(sid);
    await h.coordinator.ensureQueueRestored(sid);
    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledTimes(retiredIds.length);
    expect(h.coordinator.getProjection(sid)).toMatchObject({ error: null, recovery: null, pendingQueue: [], queuePaused: false });
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual([]);
    expect(h.onAcceptedQueuedMessage).not.toHaveBeenCalled();
    expect(h.onUserMessagePersisting).not.toHaveBeenCalled();
    h.coordinator.enqueue(sid, makeItem('next-live', 'Continue normally'));
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(h.persistTerminalSendError).not.toHaveBeenCalled();
  });

  it('keeps completion receipts and similar non-retired IDs in their original order', async () => {
    const h = createHarness(), sid = 'retired-controls';
    const ids = ['bot-delegation-completion:old', 'bot-delegation-result:old:1', 'bot-delegation-started:valid', 'bot-dm-thread:valid', 'plugin-target:valid', 'ordinary'];
    h.setLoadQueueSnapshot(async () => ids.map(id => makeItem(id, 'Valid input')));
    await h.coordinator.ensureQueueRestored(sid);
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(ids);
    expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
    h.coordinator.resume(sid);
    await flush();
    expect(h.onAcceptedQueuedMessage).toHaveBeenCalledExactlyOnceWith(sid, expect.objectContaining({ clientId: ids[0] }), true);
    expect(h.persistTerminalSendError).not.toHaveBeenCalled();
  });
});

describe('MCP App queued message grants', () => {
  function appItem(guard: () => Promise<void>) {
    return {
      ...makeItem(`${MCP_APP_MESSAGE_CLIENT_PREFIX}fixture`, '\\/compact'),
      sourcePlugin: { pluginId: 'mcp-app:example', name: 'example' },
      autoReviewUserText: { kind: 'delegated-continuation' as const },
      [MCP_APP_MESSAGE_GUARD]: guard,
    };
  }

  function guardedHarness() {
    const h = createHarness();
    const dispatched = vi.fn();
    h.sendToAgent.mockImplementation(async (_id, _message, _opts, sendOpts) => {
      await sendOpts[MCP_APP_MESSAGE_GUARD]?.();
      dispatched();
      return sendSuccess();
    });
    h.steerToAgent.mockImplementation(async (_id, _message, sendOpts) => {
      await sendOpts[MCP_APP_MESSAGE_GUARD]?.();
      dispatched();
    });
    return { ...h, dispatched };
  }

  it.each([
    { persisted: false, returned: false },
    { persisted: true, returned: false },
    { persisted: false, returned: true },
    { persisted: true, returned: true },
  ])('discards a revoked App input and dispatches the following user message: %j', async ({ persisted, returned }) => {
    const h = guardedHarness(), sid = 'app-busy';
    let visible = true;
    const guard = vi.fn(async () => { if (!visible) throw new Error('MCP_APP_CARD_UNAVAILABLE'); });
    const send = h.sendToAgent.getMockImplementation()!;
    h.sendToAgent.mockImplementation(async (sessionId, message, createOpts, sendOpts) => {
      if (persisted && sendOpts[MCP_APP_MESSAGE_GUARD]) {
        await sendOpts.persistUserMessage?.onPersisted?.();
      }
      try {
        return await send(sessionId, message, createOpts, sendOpts);
      } catch (error) {
        if (!returned) throw error;
        return { kind: 'session-dispatch', source: 'test', dispatched: false,
          reason: 'cancelled-before-dispatch', message: String(error), context: 'send' };
      }
    });
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    h.coordinator.enqueue(sid, appItem(guard));
    h.coordinator.enqueue(sid, makeItem('following', 'Next user message'));
    expect(Object.getOwnPropertySymbols(h.coordinator.getProjection(sid).pendingQueue[0]!)).not.toContain(MCP_APP_MESSAGE_GUARD);
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    visible = false;
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'app-fixture-idle');
    await vi.waitFor(() => expect(h.dispatched).toHaveBeenCalledOnce());
    await flush();
    expect(guard).toHaveBeenCalledOnce();
    expect(h.dispatched).toHaveBeenCalledOnce();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]![3].persistUserMessage?.clientId).toBe('following');
    const revoked = expect.objectContaining({ clientId: `${MCP_APP_MESSAGE_CLIENT_PREFIX}fixture` });
    expect(h.onRejectedUserTurn).toHaveBeenCalledExactlyOnceWith(sid, revoked);
    if (persisted) {
      expect(h.onUndispatchedUserTurn).toHaveBeenCalledExactlyOnceWith(sid, revoked, 'failed');
      expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
    } else {
      expect(h.onDiscardedQueuedMessage).toHaveBeenCalledExactlyOnceWith(sid, revoked);
      expect(h.onUndispatchedUserTurn).not.toHaveBeenCalled();
    }
    expect(h.coordinator.getProjection(sid)).toMatchObject({ error: null, recovery: null, pendingQueue: [] });
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).not.toContain(`${MCP_APP_MESSAGE_CLIENT_PREFIX}fixture`);
  });

  it('settles an App-only queue after revocation without requiring retry before the next user message', async () => {
    const h = guardedHarness(), sid = 'app-revoked-only';
    const guard = vi.fn(async () => { throw new Error('MCP_APP_CARD_UNAVAILABLE'); });
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, appItem(guard));
    await flush();
    expect(guard).toHaveBeenCalledOnce();
    expect(h.coordinator.getProjection(sid)).toMatchObject({ error: null, recovery: null, pendingQueue: [] });
    expect(h.coordinator.hasPendingQueuedWork(sid)).toBe(false);
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual([]);
    h.coordinator.wakeSession(sid, 'later-idle');
    h.coordinator.enqueue(sid, makeItem('later', 'Next user message'));
    await flush();
    expect(h.dispatched).toHaveBeenCalledOnce();
    expect(guard).toHaveBeenCalledOnce();
    expect(h.sendToAgent.mock.calls[1]![3].persistUserMessage?.clientId).toBe('later');
  });

  it('keeps send failures retryable when the live App guard itself succeeded', async () => {
    const h = guardedHarness(), sid = 'app-send-failure';
    const guard = vi.fn(async () => {});
    h.sendToAgent.mockImplementationOnce(async (_id, _message, _opts, sendOpts) => {
      await sendOpts[MCP_APP_MESSAGE_GUARD]?.();
      throw new Error('MCP_APP_CARD_UNAVAILABLE');
    });
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, appItem(guard));
    await flush();
    expect(guard).toHaveBeenCalledOnce();
    expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
    expect(h.coordinator.getProjection(sid).recovery).toEqual({ kind: 'queue-head', clientId: `${MCP_APP_MESSAGE_CLIENT_PREFIX}fixture` });
    expect(h.coordinator.getProjection(sid).pendingQueue).toHaveLength(1);
  });

  it('keeps the grant through queue copies and asynchronous drain preparation', async () => {
    const h = guardedHarness(), sid = 'app-preparing';
    let visible = true;
    const guard = vi.fn(async () => { if (!visible) throw new Error('MCP_APP_CARD_UNAVAILABLE'); });
    h.getSdkSessionId.mockImplementationOnce(async () => { visible = false; return 'sdk-session'; });
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, appItem(guard));
    await flush();
    expect(guard).toHaveBeenCalledOnce();
    expect(h.dispatched).not.toHaveBeenCalled();
  });

  it.each([false, true])('drops crash-restored App grants and lets the following message run (legacy=%s)', async (legacy) => {
    const h = guardedHarness(), sid = 'app-restored';
    const guard = vi.fn(async () => {});
    const restored = JSON.parse(JSON.stringify(appItem(guard)));
    if (legacy) restored.clientId = 'legacy-app-row';
    else delete restored.sourcePlugin;
    h.setLoadQueueSnapshot(async () => [restored, makeItem('following', 'Next user message')]);
    await h.coordinator.ensureQueueRestored(sid);
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['following']);
    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledExactlyOnceWith(sid, restored);
    h.coordinator.resume(sid);
    await flush();
    expect(h.dispatched).toHaveBeenCalledOnce();
    expect(h.sendToAgent.mock.calls[0]![3].persistUserMessage?.clientId).toBe('following');
    expect(guard).not.toHaveBeenCalled();
    expect(h.coordinator.getProjection(sid)).toMatchObject({ error: null, recovery: null, pendingQueue: [] });
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).not.toContain(restored.clientId);
  });

  it('drops crash-restored App-only snapshots without pausing or creating retry recovery', async () => {
    const h = guardedHarness(), sid = 'app-restored-only';
    const restored = JSON.parse(JSON.stringify(appItem(async () => {})));
    h.setLoadQueueSnapshot(async () => [restored]);
    await h.coordinator.ensureQueueRestored(sid);
    await flush();
    expect(h.coordinator.getProjection(sid)).toMatchObject({
      error: null, recovery: null, pendingQueue: [], queuePaused: false,
    });
    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledExactlyOnceWith(sid, restored);
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual([]);
    expect(h.dispatched).not.toHaveBeenCalled();
  });

  it('dispatches a live App queue grant while keeping it out of queue snapshots', async () => {
    const h = guardedHarness(), sid = 'app-live';
    const guard = vi.fn(async () => {});
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, appItem(guard));
    await flush();
    expect(guard).toHaveBeenCalledOnce();
    expect(h.dispatched).toHaveBeenCalledOnce();
    const snapshots = JSON.stringify(h.persistQueueSnapshot.mock.calls);
    expect(snapshots).not.toContain('MCP_APP_MESSAGE_GUARD');
  });

  it.each([true, false])('uses the Main-owned App row when a projection is steered (visible=%s)', async (visible) => {
    const h = guardedHarness(), sid = 'app-steer';
    const guard = vi.fn(async () => { if (!visible) throw new Error('MCP_APP_CARD_UNAVAILABLE'); });
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    h.coordinator.enqueue(sid, appItem(guard));
    const projected = JSON.parse(JSON.stringify(h.coordinator.getProjection(sid).pendingQueue[0]));
    expect(await h.coordinator.steer(sid, projected, { removeFromQueue: true })).toBe(visible);
    expect(guard).toHaveBeenCalledOnce();
    expect(h.dispatched).toHaveBeenCalledTimes(visible ? 1 : 0);
    expect(h.sendToAgent).not.toHaveBeenCalled();
  });

  it('checks the live App row after asynchronous steer preparation', async () => {
    const h = guardedHarness(), sid = 'app-steer-preparing';
    let visible = true;
    const guard = vi.fn(async () => { if (!visible) throw new Error('MCP_APP_CARD_UNAVAILABLE'); });
    const prepared = deferred<void>();
    h.steerToAgent.mockImplementationOnce(async (_id, _message, sendOpts) => {
      await prepared.promise;
      await sendOpts[MCP_APP_MESSAGE_GUARD]?.();
      h.dispatched();
    });
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    h.coordinator.enqueue(sid, appItem(guard));
    const projected = JSON.parse(JSON.stringify(h.coordinator.getProjection(sid).pendingQueue[0]));
    const steering = h.coordinator.steer(sid, projected, { removeFromQueue: true });
    await vi.waitFor(() => expect(h.steerToAgent).toHaveBeenCalledOnce());
    visible = false;
    prepared.resolve();
    expect(await steering).toBe(false);
    expect(guard).toHaveBeenCalledOnce();
    expect(h.dispatched).not.toHaveBeenCalled();
  });
});

describe('INPUT_ENQUEUE crash-restored remote Worker pause', () => {
  // #13225, unit: exercise the production handler against a wrong peer and a temporary state read failure.
  it.each(['lead-computer', 'other-computer', 'database-unavailable', 'released-before-enqueue'])('authorizes ACP input from the linked Lead (%s)', async controllerDeviceId => {
    const h = createHarness();
    let reads = 0;
    const enqueue = createInputEnqueueHarness(h.coordinator, {
      controllerDeviceId: controllerDeviceId === 'released-before-enqueue' ? 'lead-computer' : controllerDeviceId,
      getInputSessionRow: async () => {
        if (controllerDeviceId === 'database-unavailable') throw Object.assign(new Error('Temporary state read failure'), { code: 'INTERNAL' });
        return { clearedAt: null, agentKind: 'acp', orcaRemoteLead: JSON.stringify({
          leadDeviceId: 'lead-computer', leadSessionId: 'lead-task', workerLabel: 'reviewer',
          // The third read runs under the release lock, after both preparation reads.
          ...(controllerDeviceId === 'released-before-enqueue' && ++reads >= 3 ? { releasedAt: 1 } : {}),
        }) };
      },
    }).enqueue;
    const item = makeItem('acp-input', 'Do the task');
    item.createOpts.agentKind = 'acp';
    if (controllerDeviceId === 'lead-computer') {
      await enqueue({}, 'remote-worker', item);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledOnce();
    } else {
      await expect(enqueue({}, 'remote-worker', item)).rejects.toMatchObject({
        code: controllerDeviceId === 'database-unavailable' ? 'INTERNAL' : 'PERMISSION_DENIED',
      });
      expect(h.sendToAgent).not.toHaveBeenCalled();
    }
  });

  // #13293 / #13225, unit: the host stamp unit alone would miss the IPC
  // gate rejecting a guest ACP payload before it gets the trusted task route.
  it('enqueues shared ACP input on the host-owned route without a Worker Lead binding', async () => {
    const sid = 'shared-plugin-task';
    const h = createHarness();
    h.setRunning(true);
    const author = { sharedTaskId: 'share', sessionId: sid, memberId: 'member', accountId: 'guest', displayName: 'Guest' };
    const item = makeItem('guest-input', 'Do the task');
    item.createOpts = {
      ...item.createOpts, agentKind: 'acp', model: 'guest-model',
      providerId: 'acp-plugin:guest:engine', permissionMode: 'bypassPermissions',
    };
    const task: AgentInputCreateOpts = {
      ...item.createOpts, model: 'host-model', providerId: 'acp-plugin:host:engine',
      workingDir: '/host', permissionMode: 'ask',
    };
    const { enqueue } = createInputEnqueueHarness(h.coordinator, {
      controllerDeviceId: 'guest-computer',
      sharedTask: { capture: { author, isCurrent: () => true, authorize: () => true }, task },
      getInputSessionRow: async () => ({ clearedAt: null, agentKind: 'acp' }),
    });

    await enqueue({}, sid, item);
    expect(h.coordinator.getQueueControlSnapshot(sid).pendingQueue).toEqual([
      expect.objectContaining({ clientId: item.clientId, createOpts: task, sharedTaskAuthor: author }),
    ]);
  });

  // #13225 review P1, unit with in-memory SQLite: admission alone never reads the
  // durable snapshot. A busy linked ACP Worker must report pending and recover
  // the acknowledged input after a fresh coordinator starts.
  it('keeps acknowledged ACP input pending and restores it for dispatch after restart', async () => {
    const sid = 'durable-acp-worker';
    const sqlite = new Database(':memory:');
    sqlite.exec([
      'CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);',
      'CREATE TABLE messages (id TEXT, session_id TEXT, client_id TEXT, role TEXT, rewind_at INTEGER, created_at INTEGER);',
      'CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER);',
    ].join('\n'));
    sqlite.prepare('INSERT INTO sessions (id) VALUES (?)').run(sid);
    setCurrentDbClient({
      drizzle: drizzle(sqlite),
      query: async (sql: string, args: unknown[] = []) => sqlite.prepare(sql).all(...args),
    } as unknown as DbClient, 'acp-worker-queue-test');
    try {
      const live = createHarness();
      live.persistQueueSnapshot.mockImplementation(saveAgentInputQueueSnapshot);
      live.setRunning(true);
      const { enqueue } = createInputEnqueueHarness(live.coordinator, {
        awaitQueuePersistence: awaitAgentInputQueueSnapshotPersistence,
        getInputSessionRow: async () => ({
          clearedAt: null, agentKind: 'acp', orcaRemoteLead: JSON.stringify({
            leadDeviceId: 'lead-computer', leadSessionId: 'lead-task', workerLabel: 'reviewer',
          }),
        }),
      });
      const clientId = 'durable-acp-input';
      const createOpts: AgentInputCreateOpts = {
        ...makeItem('settings', '').createOpts,
        agentKind: 'acp',
        providerId: 'acp-plugin:fixture',
        model: 'fixture-model',
      };
      const item = buildRemoteWorkerQueuedMessage({
        clientId, rawContent: 'Do the task', createOpts, createdAt: '2026-11-01T00:00:00.000Z',
      });
      await enqueue({}, sid, item);
      expect(live.sendToAgent).not.toHaveBeenCalled();
      await expect(readInputDeliveryReceipts(sid, [clientId])).resolves.toEqual([{ clientId, state: 'pending' }]);
      await expect(loadAgentInputQueueSnapshotCounts([sid])).resolves.toEqual({ [sid]: 1 });

      const restarted = createHarness();
      restarted.setLoadQueueSnapshot(loadAgentInputQueueSnapshot);
      await restarted.coordinator.ensureQueueRestored(sid);
      expect(restarted.coordinator.getProjection(sid).pendingQueue.map(input => input.clientId)).toEqual([clientId]);
      expect(restarted.sendToAgent).not.toHaveBeenCalled();
      restarted.coordinator.resume(sid);
      await flush();
      expect(restarted.sendToAgent).toHaveBeenCalledOnce();
      expect(restarted.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: item.text });
      expect(restarted.sendToAgent.mock.calls[0]?.[2]).toMatchObject({
        providerId: 'acp-plugin:fixture', model: 'fixture-model',
      });
    } finally {
      clearCurrentDbClient();
      sqlite.close();
    }
  });

  // #13225, unit: unlike the admission tests above, clear the Worker while
  // INPUT_ENQUEUE reads its first session row. The stale input must not dispatch.
  it('does not dispatch ACP input superseded during the first session read', async () => {
    const h = createHarness();
    const sid = 'remote-worker';
    const row = {
      clearedAt: null,
      agentKind: 'acp',
      orcaRemoteLead: JSON.stringify({
        leadDeviceId: 'lead-computer', leadSessionId: 'lead-task', workerLabel: 'reviewer',
      }),
    };
    const reading = deferred<void>();
    const firstRow = deferred<typeof row>();
    const enqueue = createInputEnqueueHarness(h.coordinator, {
      getInputSessionRow: vi.fn(async () => row).mockImplementationOnce(() => {
        reading.resolve();
        return firstRow.promise;
      }),
    }).enqueue;
    const item = makeItem('acp-input', 'Do the task');
    item.createOpts.agentKind = 'acp';
    const pending = enqueue({}, sid, item);
    await reading.promise;
    h.coordinator.clearSession(sid);
    firstRow.resolve(row);

    await expect(pending).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('REMOTE_OPTIMISTIC_INPUT_SUPERSEDED'),
    });
    expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
    expect(h.sendToAgent).not.toHaveBeenCalled();
  });

  function hostInput(
    h: ReturnType<typeof createHarness>, remote = true, mobile = false,
    resumeInterruptedScheduleRun: typeof import('../../scheduler-host/index.desktop.js').resumeInterruptedScheduleRun = async () => null,
  ) {
    return createInputEnqueueHarness(h.coordinator, { remote, mobile, resumeInterruptedScheduleRun }).enqueue;
  }

  // Execute the actual shared Desktop/device-link handler with the real queue.
  // The scheduler runner is stubbed so no provider or GitHub code executes.
  it.each([['phone', true, true], ['remote desktop', true, false], ['local desktop', false, false]] as const)(
    'reconnects an explicit %s Continue to its run without waiting for completion', async (_name, remote, mobile) => {
      const h = createHarness();
      const sid = 'interrupted-scheduled-task';
      h.setLoadQueueSnapshot(async () => [makeItem('later', 'queued later task')]);
      const done = deferred<void>();
      const resume = vi.fn<typeof import('../../scheduler-host/index.desktop.js').resumeInterruptedScheduleRun>(async (sessionId, enqueue) => ({
        completion: Promise.resolve().then(async () => {
          await enqueue({ sessionId, text: CONTINUE_AFTER_APP_EXIT_PROMPT,
            persistedContent: CONTINUE_AFTER_APP_EXIT_PROMPT,
            origin: { kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'Review', runId: 'original-run' },
            onAccepted: vi.fn(),
          });
          await done.promise;
          return { runId: 'original-run' };
        }),
      }));
      const enqueue = hostInput(h, remote, mobile, resume);
      const input = makeItem('manual-click', CONTINUE_AFTER_APP_EXIT_PROMPT);
      await enqueue({}, sid, input);
      await flush();
      expect(resume).toHaveBeenCalledOnce();
      expect(h.sendToAgent).toHaveBeenCalledOnce();
      expect(h.sendToAgent.mock.calls[0]?.[3]?.persistUserMessage).toMatchObject({
        clientId: 'manual-click', content: CONTINUE_AFTER_APP_EXIT_PROMPT,
        origin: { kind: 'scheduler', runId: 'original-run' },
      });
      expect(h.coordinator.getProjection(sid)).toMatchObject({
        queuePaused: false, continuationInFlightClientId: 'manual-click',
      });
      expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['later']);
      // A weak-link resend acknowledges the same input without claiming again.
      await enqueue({}, sid, input);
      expect(resume).toHaveBeenCalledOnce();
      done.resolve();
    },
  );

  it('does not send an untracked continuation when the scheduler cannot prepare it', async () => {
    const h = createHarness();
    const resume = vi.fn(async () => ({ completion: Promise.resolve({ runId: 'original', deferred: true }) }));
    await expect(hostInput(h, false, false, resume)(
      {}, 'task', makeItem('click', CONTINUE_AFTER_APP_EXIT_PROMPT),
    )).rejects.toThrow('could not be queued');
    expect(h.sendToAgent).not.toHaveBeenCalled();
  });

  // discussion_r4420666505 / unit: enqueue can consume UI Continue by retrying
  // a failed head instead. The real handler must reject that scheduler claim
  // immediately, including a recovery created during its plan-mode read.
  it.each(['before Continue', 'during preparation'] as const)(
    'rejects the scheduled claim when queue-head recovery consumes Continue (%s)', async (timing) => {
      const h = createHarness();
      const sid = 'scheduled-continue-queue-head';
      const onAccepted = vi.fn();
      const createRecovery = async () => {
        h.sendToAgent.mockResolvedValueOnce(hostSendFailure('SEND_FAILED', 'not dispatched'));
        h.coordinator.enqueue(sid, makeItem('original-head', 'never dispatched'));
        await flush();
        expect(h.coordinator.getProjection(sid).recovery?.kind).toBe('queue-head');
      };
      if (timing === 'before Continue') await createRecovery();
      const input = createInputEnqueueHarness(h.coordinator, {
        remote: false,
        getSessionFsSnapshot: async () => {
          if (timing === 'during preparation') await createRecovery();
          return { planModeEnabled: false };
        },
        resumeInterruptedScheduleRun: async (sessionId, enqueue) => ({
          completion: Promise.resolve().then(async () => {
            await enqueue({ sessionId, text: CONTINUE_AFTER_APP_EXIT_PROMPT,
              persistedContent: CONTINUE_AFTER_APP_EXIT_PROMPT, inheritTargetPlanMode: true,
              origin: { kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'Review', runId: 'original-run' },
              onPreparing: async () => {}, onDiscarded: vi.fn(), onAccepted,
            });
            return { runId: 'original-run' };
          }),
        }),
      });
      await expect(input.enqueue({}, sid, makeItem('manual-click', CONTINUE_AFTER_APP_EXIT_PROMPT)))
        .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await flush();
      expect(h.sendToAgent.mock.calls.map(call => call[1])).toEqual([
        { type: 'user', content: 'never dispatched' },
        { type: 'user', content: 'never dispatched' },
      ]);
      expect(onAccepted).not.toHaveBeenCalled();
      expect(input.acceptedCallbacks.size).toBe(0);
      expect(input.preparations.size).toBe(0);
      expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
    },
  );

  it('rejects a continuation if the task is cleared while its scheduled run is being prepared', async () => {
    const h = createHarness();
    const entered = deferred<void>();
    const prepare = deferred<void>();
    const resume: typeof import('../../scheduler-host/index.desktop.js').resumeInterruptedScheduleRun = async (sessionId, enqueue) => ({
      completion: Promise.resolve().then(async () => {
        entered.resolve();
        await prepare.promise;
        await enqueue({ sessionId, text: CONTINUE_AFTER_APP_EXIT_PROMPT,
          persistedContent: CONTINUE_AFTER_APP_EXIT_PROMPT,
          origin: { kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'Review', runId: 'original' },
          onAccepted: vi.fn(),
        });
        return { runId: 'original' };
      }),
    });
    const pending = hostInput(h, false, false, resume)({}, 'task', makeItem('click', CONTINUE_AFTER_APP_EXIT_PROMPT));
    const rejected = expect(pending).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await entered.promise;
    h.coordinator.clearSession('task');
    prepare.resolve();
    await rejected;
    expect(h.sendToAgent).not.toHaveBeenCalled();
  });

  it('does not treat an automatic remote delivery as a manual scheduled continuation', async () => {
    const h = createHarness();
    h.setLoadQueueSnapshot(async () => [makeItem('restored', 'existing work')]);
    const resume = vi.fn(async () => null);
    const input = { ...makeItem('automatic', CONTINUE_AFTER_APP_EXIT_PROMPT),
      origin: { kind: 'scheduler' as const, scheduleId: 'schedule', scheduleName: 'Review' },
    };
    await hostInput(h, true, false, resume)({}, 'task', input);
    expect(resume).not.toHaveBeenCalled();
    expect(h.coordinator.getProjection('task').queuePaused).toBe(true);
    expect(h.sendToAgent).not.toHaveBeenCalled();
  });

  function leadInput(clientId = 'lead-input') {
    return buildRemoteWorkerQueuedMessage({
      clientId, rawContent: 'new assignment', createOpts: makeItem('settings', '').createOpts,
      createdAt: '2026-10-10T00:00:00.000Z',
    });
  }

  it('keeps restored and newly delegated input paused through the actual remote enqueue handler', async () => {
    const h = createHarness();
    const sid = 'restarted-remote-worker';
    h.setLoadQueueSnapshot(async () => [makeItem('restored', 'old assignment')]);
    const enqueue = hostInput(h);
    await enqueue({}, sid, leadInput(), { resumeRestorePausedQueue: true });
    await enqueue({}, sid, leadInput()); // Same-client retransmission must not resume or duplicate.
    await flush();
    expect(h.coordinator.getProjection(sid)).toMatchObject({ queuePaused: true });
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['restored', 'lead-input']);
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual(['restored', 'lead-input']);
    expect(h.sendToAgent).not.toHaveBeenCalled();

    h.coordinator.resume(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'old assignment' });
  });

  it.each([['phone', true, true], ['remote desktop', true, false], ['local desktop', false, false]] as const)(
    'allows explicit %s input to resume the restored Worker queue', async (_name, remote, mobile) => {
      const h = createHarness();
      const sid = 'user-resumes-remote-worker';
      h.setLoadQueueSnapshot(async () => [makeItem('restored', 'old assignment')]);
      await hostInput(h, remote, mobile)({}, sid, makeItem('user-input', 'continue please'));
      await flush();
      expect(h.coordinator.getProjection(sid).queuePaused).toBe(false);
      expect(h.sendToAgent).toHaveBeenCalledOnce();
      expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'old assignment' });
      expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['user-input']);
    },
  );

  it('keeps a user-stopped queue paused for both Lead and phone input', async () => {
    const h = createHarness();
    const sid = 'stopped-remote-worker';
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    h.coordinator.enqueue(sid, makeItem('before-stop', 'queued before stop'));
    await flush();
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    h.setRunning(false);
    await flush();
    expect(h.coordinator.getProjection(sid).queuePaused).toBe(true);
    await hostInput(h)({}, sid, leadInput());
    await hostInput(h, true, true)({}, sid, makeItem('user-input', 'hello'));
    await flush();
    expect(h.coordinator.getProjection(sid).queuePaused).toBe(true);
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['before-stop', 'lead-input', 'user-input']);
  });

  it('does not pause an online Worker without a restored queue', async () => {
    const h = createHarness();
    await hostInput(h)({}, 'online-worker', leadInput());
    await flush();
    expect(h.coordinator.getProjection('online-worker').queuePaused).toBe(false);
    expect(h.sendToAgent).toHaveBeenCalledOnce();
  });

  it('still treats local renderer input as explicit after dropping its claimed automatic origin', async () => {
    const h = createHarness();
    const sid = 'local-user-input';
    h.setLoadQueueSnapshot(async () => [makeItem('restored', 'old assignment')]);
    await hostInput(h, false)({}, sid, leadInput());
    await flush();
    expect(h.coordinator.getProjection(sid).queuePaused).toBe(false);
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(h.coordinator.getProjection(sid).pendingQueue[0]?.origin).toBeUndefined();
  });

  it('lets another controller send to another task without releasing the restored Worker', async () => {
    const h = createHarness();
    h.setLoadQueueSnapshot(async sid => sid === 'restored-worker' ? [makeItem('restored', 'old assignment')] : []);
    await hostInput(h)({}, 'restored-worker', leadInput());
    await hostInput(h, true, true)({}, 'other-task', makeItem('phone-input', 'ordinary input'));
    await flush();
    expect(h.coordinator.getProjection('restored-worker').queuePaused).toBe(true);
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(h.sendToAgent.mock.calls[0]?.[0]).toBe('other-task');
  });
});

describe('queued welcome dispatch receipts', () => {
  function setup() {
    const h = createHarness();
    const receipts = createQueuedDispatchReceipts();
    h.onDispatchedUserTurn.mockImplementation((sid, item) => { receipts.settle(sid, item.clientId, true); });
    h.onRejectedUserTurn.mockImplementation((sid, item) => { receipts.settle(sid, item.clientId, false); });
    h.onUndispatchedUserTurn.mockImplementation((sid, item) => { receipts.settle(sid, item.clientId, false); });
    h.onDiscardedQueuedMessage.mockImplementation((sid, item) => { receipts.settle(sid, item.clientId, false); });
    const dispatch = (id: string) => receipts.dispatch('welcome-session', id, () =>
      h.coordinator.enqueue('welcome-session', makeItem(id, `${UI_ACTION_TRIGGER_PREFIX}Say hello.`, { toolsDisabled: true })), true);
    return { h, receipts, dispatch };
  }

  // #10021, unit: group chat-only inputs also carry toolsDisabled and an
  // acceptance receipt. Neither is evidence that the invitation owns the input.
  it('keeps ordinary chat-only receipts ineligible for welcome recovery', async () => {
    const receipts = createQueuedDispatchReceipts();
    const ordinary = receipts.dispatch('same-session', 'chat-only', () => {});
    expect(receipts.hasWelcome('same-session', 'chat-only')).toBe(false);
    const welcome = receipts.dispatch('same-session', 'welcome', () => {}, true);
    expect(receipts.hasWelcome('same-session', 'welcome')).toBe(true);
    expect(receipts.hasWelcome('other-session', 'welcome')).toBe(false);
    receipts.settle('same-session', 'welcome', true);
    receipts.settle('same-session', 'chat-only', true);
    await expect(welcome).resolves.toBe(true);
    await expect(ordinary).resolves.toBe(true);
    expect(receipts.hasWelcome('same-session', 'welcome')).toBe(false);
  });

  // #10021, unit: persistence is not welcome acceptance. A host permission
  // refusal must leave the same coordinator item/receipt pending until recovery;
  // Stop during that wait must cancel it without a provider call.
  it.each(['recover', 'stop'] as const)('keeps the welcome receipt correct when permissions race: %s', async action => {
    const { h, receipts, dispatch } = setup();
    const owner = { client: { query: async () => [{ botId: 'bot-1', mode: 'ask' }] } };
    const snapshot = vi.spyOn(dbCurrent, 'getCurrentDbClientSnapshot').mockReturnValue(owner as never);
    const writerGate = deferred<void>();
    const recovering = deferred<void>();
    let change: Promise<void> | undefined;
    let attempts = 0;
    const providerSend = vi.fn();
    const inputIds: string[] = [];
    let anchor = 'welcome';
    let snapshotAttempt = 0;
    const createSavepoint = vi.fn<GitSnapshotCoordinatorDeps['createShadowSavepoint']>(async (_repo, input) => ({
      commit: `baseline-${input.meta?.attemptId}`, tree: 'tree', includedFiles: [], skippedFiles: [], skippedFingerprints: [],
    }));
    const snapshots = new GitSnapshotCoordinator({
      readAutoSnapshotEnabled: () => true,
      getSessionContext: async () => ({ workingDir: '/welcome-repo', agentKind: 'codex' }),
      detectRepoRoot: async () => '/welcome-repo',
      recordTurnAttempt: async () => ({ anchor, attemptId: `attempt-${++snapshotAttempt}` }),
      createShadowSavepoint: createSavepoint,
      createShadowMarker: async () => 'marker',
      oneShot: async () => 'label',
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    });
    // #10021, unit: the real snapshot FIFO must be settled between attempts,
    // or the next ordinary turn consumes a leftover welcome baseline.
    h.onRetryUndispatchedUserTurn.mockImplementation(sid => snapshots.onTurnAbort(sid));
    h.onUndispatchedUserTurn.mockImplementation((sid, item) => {
      snapshots.onTurnAbort(sid);
      receipts.settle(sid, item.clientId, false);
    });
    const runtime = { id: 'welcome-session', stablePermissionModeState: { mode: 'ask' } } as unknown as Session;
    h.beforeDispatchUserTurn.mockImplementation(async (sid, _item, signal) => {
      await snapshots.onTurnStart(sid, signal);
      if (attempts === 1) change = withBotPermissionChangeForBot('bot-1', () => writerGate.promise);
    });
    h.sendToAgent.mockImplementation(async (sid, message, _create, opts) =>
      retryBotWelcomePermissionDispatch(sid, opts.signal, () => withSendToSessionLock(sid, async () => {
        attempts++;
        inputIds.push(opts.persistUserMessage!.clientId);
        const guard = await prepareBotPermissionDispatch(runtime);
        await persistQueuedUserMessage(sid, opts);
        guard();
        providerSend(message, opts);
        return sendSuccess();
      }), () => { recovering.resolve(); return receipts.hasWelcome(sid, opts.persistUserMessage!.clientId); }, opts.onUndispatchedRetry));
    const settled = vi.fn();
    const result = dispatch('welcome').then(value => { settled(value); return value; });
    try {
      await recovering.promise;
      expect(providerSend).not.toHaveBeenCalled();
      expect(settled).not.toHaveBeenCalled();
      expect(h.coordinator.getProjection('welcome-session').error).toBeNull();
      if (action === 'stop') h.coordinator.stop('welcome-session');
      writerGate.resolve();
      await change;
      await expect(result).resolves.toBe(action === 'recover');
      expect(settled).toHaveBeenCalledOnce();
      if (action === 'recover') {
        expect(providerSend).toHaveBeenCalledExactlyOnceWith({ type: 'user', content: 'Say hello.' }, expect.objectContaining({ toolsDisabled: true }));
        expect(inputIds).toEqual(['welcome', 'welcome']);
        expect(h.onRejectedUserTurn).not.toHaveBeenCalled();
        expect(h.onUndispatchedUserTurn).not.toHaveBeenCalled();
        expect(h.coordinator.getProjection('welcome-session')).toMatchObject({ error: null, recovery: null, pendingQueue: [] });
        await snapshots.onTurnEnd('welcome-session');
        expect(snapshots.hasPendingTurnStart('welcome-session')).toBe(false);
        expect(createSavepoint.mock.calls.at(-1)?.[1].meta).toMatchObject({
          kind: 'after-edit', anchor: 'welcome', attemptId: 'attempt-2', baselineCommit: 'baseline-attempt-2',
        });
        h.coordinator.onTurnEvent('welcome-session', 'done');
        anchor = 'ordinary';
        h.coordinator.enqueue('welcome-session', makeItem('ordinary', 'next turn'));
        await vi.waitFor(() => expect(providerSend).toHaveBeenCalledTimes(2));
        await snapshots.onTurnEnd('welcome-session');
        expect(createSavepoint.mock.calls.at(-1)?.[1].meta).toMatchObject({
          kind: 'after-edit', anchor: 'ordinary', attemptId: 'attempt-3', baselineCommit: 'baseline-attempt-3',
        });
        expect(snapshots.hasPendingTurnStart('welcome-session')).toBe(false);
      } else {
        expect(providerSend).not.toHaveBeenCalled();
        expect(attempts).toBe(1);
        expect(snapshots.hasPendingTurnStart('welcome-session')).toBe(false);
      }
    } finally { writerGate.resolve(); await change; snapshots.onSessionClosed('welcome-session'); snapshot.mockRestore(); }
  });

  it('does not acknowledge enqueue or persistence before vendor acceptance', async () => {
    const { h, dispatch } = setup();
    let accept!: () => void;
    const gate = new Promise<void>(resolve => { accept = resolve; });
    h.sendToAgent.mockImplementation(async (sid, _message, _create, opts) => {
      await persistQueuedUserMessage(sid, opts);
      await gate;
      return sendSuccess();
    });
    const settled = vi.fn();
    const result = dispatch('welcome').then(value => { settled(value); return value; });
    await flush();
    expect(h.onAcceptedQueuedMessage).toHaveBeenCalledOnce();
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'Say hello.' });
    expect(h.sendToAgent.mock.calls[0]?.[3]?.persistUserMessage?.content)
      .toBe(`${UI_ACTION_TRIGGER_PREFIX}Say hello.`);
    expect(settled).not.toHaveBeenCalled();
    accept();
    await expect(result).resolves.toBe(true);
  });

  it.each([false, true])('rejects pre-start failure (already persisted=%s)', async persisted => {
    const { h, dispatch } = setup();
    h.sendToAgent.mockImplementation(async (sid, _message, _create, opts) => {
      if (persisted) await persistQueuedUserMessage(sid, opts);
      throw new Error('Host text-only turns require Codex 0.145.0 or newer');
    });
    await expect(dispatch('failed-welcome')).resolves.toBe(false);
    expect(h.onDispatchedUserTurn).not.toHaveBeenCalled();
    const projection = h.coordinator.getProjection('welcome-session');
    const retained = projection.recovery?.kind === 'active-turn'
      ? projection.recovery.item : projection.pendingQueue[0];
    expect(retained?.text).toBe(`${UI_ACTION_TRIGGER_PREFIX}Say hello.`);
    h.sendToAgent.mockImplementation(async (sid, _message, _create, opts) => {
      await persistQueuedUserMessage(sid, opts);
      return sendSuccess();
    });
    await expect(dispatch('retry-welcome')).resolves.toBe(true);
  });

  it('keeps a rewritten welcome synthetic when dispatch fails', async () => {
    const { h, dispatch } = setup();
    h.setScreenUserMessage(async () => ({ action: 'rewrite', text: 'Warm welcome.', ghostId: 'test', ghostName: 'test' }));
    h.sendToAgent.mockRejectedValue(new Error('runtime unavailable'));
    await expect(dispatch('rewritten-welcome')).resolves.toBe(false);
    expect(h.coordinator.getProjection('welcome-session').pendingQueue[0]?.text)
      .toBe(`${UI_ACTION_TRIGGER_PREFIX}Warm welcome.`);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'Warm welcome.' });
  });

  it('releases the receipt when enqueue itself throws', async () => {
    const receipts = createQueuedDispatchReceipts();
    await expect(receipts.dispatch('s', 'c', () => { throw new Error('enqueue failed'); })).rejects.toThrow('enqueue failed');
    await expect(receipts.dispatch('s', 'c', () => receipts.settle('s', 'c', true))).resolves.toBe(true);
  });

  it('rejects when Stop wins before provider dispatch', async () => {
    const { h, dispatch } = setup();
    const vendorStart = vi.fn();
    h.sendToAgent.mockImplementation(async (sid, _message, _create, opts) => {
      await persistQueuedUserMessage(sid, opts);
      vendorStart();
      return sendSuccess();
    });
    h.beforeDispatchUserTurn.mockImplementation((_sid, _item, signal) => new Promise<void>(resolve => {
      signal!.addEventListener('abort', () => resolve(), { once: true });
    }));
    const result = dispatch('welcome');
    await flush();
    expect(h.beforeDispatchUserTurn).toHaveBeenCalledOnce();
    h.coordinator.stop('welcome-session');
    await expect(result).resolves.toBe(false);
    expect(vendorStart).not.toHaveBeenCalled();
  });

  it('settles a removed queued welcome without acknowledging another session', async () => {
    const { h, receipts, dispatch } = setup();
    h.setRunning(true);
    const settled = vi.fn();
    const result = dispatch('welcome').then(value => { settled(value); return value; });
    receipts.settle('other-session', 'welcome', true);
    await flush();
    expect(h.coordinator.getProjection('welcome-session').pendingQueue[0]?.text)
      .toBe(`${UI_ACTION_TRIGGER_PREFIX}Say hello.`);
    expect(settled).not.toHaveBeenCalled();
    h.coordinator.remove('welcome-session', 'welcome');
    await expect(result).resolves.toBe(false);
    receipts.settle('welcome-session', 'welcome', true);
    expect(settled).toHaveBeenCalledExactlyOnceWith(false);
  });
});

// #7095: a companion taken over from the cloud drops its unfinished meeting; the greeting request that
// meeting queued (restored from the crash snapshot) must not go out on the owner's next message.
describe('discarding the welcome an unfinished meeting queued', () => {
  const welcome = () => makeItem('welcome', `${UI_ACTION_TRIGGER_PREFIX}Say hello.`, { toolsDisabled: true });
  const sent = (h: ReturnType<typeof createHarness>) => h.sendToAgent.mock.calls.map(call => String((call[1] as { content?: unknown })?.content));

  it('removes a restored welcome but keeps the owner\'s own queued messages', async () => {
    const h = createHarness();
    h.setLoadQueueSnapshot(async () => [welcome(), makeItem('mine', 'my own question'), makeItem('trigger', `${UI_ACTION_TRIGGER_PREFIX}continue`)]);
    await expect(discardQueuedInvitationWelcomes(h.coordinator, 'welcome-session')).resolves.toBe(1);
    expect(h.coordinator.getQueueControlSnapshot('welcome-session').pendingQueue.map(item => item.clientId)).toEqual(['mine', 'trigger']);
    h.coordinator.enqueue('welcome-session', makeItem('typed', 'next'), { resumeRestorePausedQueue: true });
    await flush();
    expect(sent(h).join('\n')).not.toContain('Say hello');
    expect(sent(h)).toEqual(['my own question']);
  });

  it('leaves the welcome in place when it is not discarded (the bug this prevents)', async () => {
    const h = createHarness();
    h.setLoadQueueSnapshot(async () => [welcome()]);
    await h.coordinator.ensureQueueRestored('welcome-session');
    h.coordinator.enqueue('welcome-session', makeItem('typed', 'next'), { resumeRestorePausedQueue: true });
    await flush();
    expect(sent(h).join('\n')).toContain('Say hello');
  });

  it('does nothing and does not throw when the queue cannot be read', async () => {
    const h = createHarness();
    h.setLoadQueueSnapshot(async () => { throw new Error('snapshot unreadable'); });
    await expect(discardQueuedInvitationWelcomes(h.coordinator, 'welcome-session')).resolves.toBeNull();
    expect(h.coordinator.getQueueControlSnapshot('welcome-session').pendingQueue).toEqual([]);
  });
});

describe('AgentInputCoordinator Orca priority queue transactions', () => {
  // Unit / second-round control findings: exercise the real action transaction,
  // coordinator and SharedPermission. Prior tests resumed only queued messages.
  it('releases a held permission on resume and excludes paused time from its timeout', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1000);
    const h = createHarness(), sid = 'resume-held-permission', shared = createSharedPermission();
    const expired = vi.fn();
    const entry = { sessionId: sid, timeoutId: setTimeout(() => { expired(); }, 1000), timeoutDeadlineAt: 2000 as number | undefined,
      timeoutRemainingMs: undefined as number | undefined, deferredDecision: undefined as InteractionDecision | undefined };
    const pending = new Map([['held', entry]]);
    const deps = { coordinator: h.coordinator, persist: async () => {}, compact: async () => {},
      interactions: { pending, resolve: (id: string, decision: InteractionDecision) => { pending.delete(id); shared.settle(decision); },
        resumeTimeout: vi.fn() } };
    vi.advanceTimersByTime(250);
    const beforeMutation = async () => {};
    await runSessionExecutionAction({ targetSessionId: sid, action: 'pause', beforeMutation }, deps);
    vi.advanceTimersByTime(5000);
    expect(expired).not.toHaveBeenCalled(); expect(entry.timeoutRemainingMs).toBe(750);
    entry.deferredDecision = { kind: 'permission', behavior: 'allow' };
    expect(shared.decision).toBeUndefined();
    await runSessionExecutionAction({ targetSessionId: sid, action: 'resume', beforeMutation }, deps);
    await expect(shared.result).resolves.toMatchObject({ behavior: 'allow' });
    expect(pending.size).toBe(0); expect(entry.deferredDecision).toBeUndefined();
    expect(deps.interactions.resumeTimeout).not.toHaveBeenCalled();
  });

  // Unit / shared Pi retry: distinguish an idle task from an admitted recovery.
  it('does not enqueue or dispatch a Pi control retry without recoverable input', async () => {
    const h = createHarness(), sid = 'pi-control-retry-noop';
    h.setAgentKind('pi');
    const result = await runSessionExecutionAction({ targetSessionId: sid, action: 'retry', beforeMutation: async () => {} }, {
      coordinator: h.coordinator, persist: async () => {}, compact: async () => {},
    });
    await flush();
    expect(result).toEqual({ ok: true, result: { executionPaused: false, queuePaused: false } });
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
  });

  it('uses only the delivery grant after a Pi control retry has already been accepted', async () => {
    const h = createHarness(), sid = 'retry-admitted-then-plan';
    h.setAgentKind('pi');
    h.coordinator.enqueue(sid, makeItem('original', 'original')); await flush();
    h.setRunning(false); h.coordinator.onTurnEvent(sid, 'error', 'failed'); await flush();
    h.setHasAssistantProgressAfter(async () => false); h.setRunning(true);
    let maySubmit = true;
    const beforeMutation = async () => { if (!maySubmit) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'); };
    await runSessionExecutionAction({ targetSessionId: sid, action: 'retry', beforeMutation, beforeDelivery: async () => {} }, {
      coordinator: h.coordinator, persist: async () => {}, compact: async () => {},
    });
    maySubmit = false; h.setRunning(false); h.coordinator.wakeSession(sid, 'idle'); await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('returns compact status and native counts without queued content (native=%s)', async native => {
    const h = createHarness();
    const result = await runSessionExecutionAction({ targetSessionId: 'compact-result', action: 'compact', beforeMutation: async () => {} }, {
      coordinator: h.coordinator, persist: async () => {}, compact: async () => native
        ? { tokensBefore: 200, estimatedTokensAfter: 100, noop: false }
        : { pendingQueue: [makeItem('private', 'private queued text')], workingDir: '/private' },
    });
    expect(result).toEqual({ ok: true, result: native
      ? { status: 'requested', tokensBefore: 200, estimatedTokensAfter: 100, noop: false } : { status: 'requested' } });
  });

  // Unit / compact-result regression: the real coordinator returns errors in its
  // projection. Prior coverage only checked successful result redaction.
  it.each(['queue-head', 'dispatch'] as const)('reports unaccepted %s compact as a tool failure without queue content', async failure => {
    const h = createHarness(), sid = 'compact-not-accepted';
    h.sendToAgent.mockRejectedValueOnce(new Error('compact dispatch failed'));
    if (failure === 'queue-head') {
      h.coordinator.enqueue(sid, makeItem('private', 'private queued text')); await flush();
      h.sendToAgent.mockClear();
    }
    const result = await runSessionExecutionAction({ targetSessionId: sid, action: 'compact', beforeMutation: async () => {} }, {
      coordinator: h.coordinator, persist: async () => {}, compact: () => h.coordinator.compact(sid, makeItem('compact', '').createOpts),
    });
    expect(result).toEqual({ ok: false, errorCode: 'COMPACT_FAILED', message: failure === 'queue-head'
      ? 'Cannot compact while the session is busy' : 'compact dispatch failed' });
    expect(JSON.stringify(result)).not.toContain('private queued text');
  });

  // Unit / #11043: real shared retry and coordinator compact must retain the
  // initiating call's revocation guard across history reads and queued dispatch.
  // Prior coverage exercised owner retries only; a revoked plugin is the minimal failure.
  it.each(['progress', 'snapshot'] as const)('rejects revoked control retry after the %s read without consuming recovery', async phase => {
    const read = deferred<any>();
    const h = createHarness({ getRecoveryContextSnapshot: async () => read.promise });
    const sid = `control-retry-${phase}`;
    h.coordinator.enqueue(sid, makeItem('original', 'original'));
    await flush();
    h.setRunning(false); h.coordinator.onTurnEvent(sid, 'error', 'failed'); await flush();
    h.setHasAssistantProgressAfter(async () => phase === 'progress' ? read.promise : true);
    let current = true;
    const beforeMutation = async () => { if (!current) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'); };
    const retry = runSessionExecutionAction({ targetSessionId: sid, action: 'retry', beforeMutation }, {
      coordinator: h.coordinator, persist: async () => {}, compact: async () => {},
    });
    const outcome = retry.then(() => 'accepted', error => (error as Error).message);
    await flush(); current = false;
    read.resolve(phase === 'progress' ? false : { contextTokens: 0, contextWindow: 1, progressCount: 0, recentProgress: [] });
    expect(await outcome).toBe('TASK_ACTION_AUTHORIZATION_EXPIRED');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(h.coordinator.getProjection(sid)).toMatchObject({ recovery: { kind: 'active-turn' }, error: 'failed' });
  });

  it('discards a control retry revoked after it was queued without sending the recovery copy', async () => {
    const h = createHarness(), sid = 'control-retry-queued';
    h.coordinator.enqueue(sid, makeItem('original', 'original')); await flush();
    h.setRunning(false); h.coordinator.onTurnEvent(sid, 'error', 'failed'); await flush();
    h.setHasAssistantProgressAfter(async () => false);
    h.setRunning(true);
    let current = true;
    const beforeMutation = async () => { if (!current) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'); };
    await runSessionExecutionAction({ targetSessionId: sid, action: 'retry', beforeMutation }, {
      coordinator: h.coordinator, persist: async () => {}, compact: async () => {},
    });
    current = false; h.setRunning(false); h.coordinator.wakeSession(sid, 'idle'); await flush();
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledOnce();
    expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
  });

  it('does not dispatch a queued compact after its initiating control call is revoked', async () => {
    const h = createHarness(), sid = 'control-compact-queued';
    h.setRunning(true);
    let current = true;
    const beforeMutation = async () => { if (!current) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'); };
    await h.coordinator.compact(sid, makeItem('compact', '').createOpts, { beforeMutation });
    current = false; h.setRunning(false); h.coordinator.onTurnEvent(sid, 'done'); await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    h.coordinator.enqueue(sid, makeItem('owner', 'owner input')); await flush();
    expect(h.sendToAgent.mock.calls[0]?.[1]).toMatchObject({ content: 'owner input' });
  });

  // Unit / shared control contract: pause an empty real queue, enqueue a user message,
  // then resume via the new production action. Existing tests only called coordinator methods directly.
  it('shared execution actions hold new input and resume the original queue', async () => {
    const h = createHarness();
    const sid = 'controlled-task';
    const deps = { coordinator: h.coordinator, persist: async () => {}, compact: async () => ({ status: 'compacted' }) };
    const beforeMutation = async () => {};
    expect(await runSessionExecutionAction({ targetSessionId: sid, action: 'pause', beforeMutation }, deps))
      .toMatchObject({ ok: true, result: { executionPaused: true } });
    h.coordinator.enqueue(sid, makeItem('queued', 'held user input'));
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(await runSessionExecutionAction({ targetSessionId: sid, action: 'resume', beforeMutation }, deps))
      .toMatchObject({ ok: true, result: { executionPaused: false } });
    await flush();
    expect(h.sendToAgent.mock.calls[0]?.[1]).toMatchObject({ content: 'held user input' });
  });

  // Unit, #12875: an idle task can retain a never-dispatched input after Resume.
  // The healthy Resume case above doesn't cover a rejected workdir preflight.
  it('reports the workdir-blocked queue head without retrying it on resume', async () => {
    const h = createHarness();
    const sid = 'resume-workdir-blocked';
    h.sendToAgent.mockResolvedValueOnce(hostSendFailure('WORKDIR_MISSING', 'private fixture path'));
    h.coordinator.enqueue(sid, makeItem('queued', 'queued input'));
    await flush();

    const result = await runSessionExecutionAction({
      targetSessionId: sid, action: 'resume', beforeMutation: async () => {},
    }, { coordinator: h.coordinator, persist: async () => {}, compact: async () => {} });
    await flush();
    expect(result).toEqual({ ok: true, result: {
      executionPaused: false, queuePaused: false,
      queueBlock: { code: 'WORKDIR_MISSING', queuedMessageId: 'queued', nextAction: 'retry',
        message: 'Restore the working directory, then retry the queued message.' },
    } });
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(h.coordinator.getProjection(sid)).toMatchObject({
      recovery: { kind: 'queue-head', clientId: 'queued' },
      errorRetryText: 'queued input',
    });
  });
  const orcaItem = (clientId: string, text: string) =>
    makeItem(clientId, text, {
      origin: { kind: 'orca', senderLabel: 'Lead', displayText: text },
    });

  it('holds even an empty task queue through enqueue, ordinary Resume and restored input', async () => {
    const h = createHarness();
    const sid = 'paused-task';
    h.coordinator.setExecutionPaused(sid, true);
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, makeItem('first', 'first'), { resumeRestorePausedQueue: true });
    h.coordinator.enqueue(sid, makeItem('second', 'second'));
    h.coordinator.resume(sid);
    await flush();
    expect(h.coordinator.isQueuePaused(sid)).toBe(true);
    expect(h.coordinator.shouldQueueNewTurn(sid)).toBe(true);
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(h.coordinator.getQueueControlSnapshot(sid).pendingQueue.map((item) => item.clientId)).toEqual(['first', 'second']);
    h.coordinator.setExecutionPaused(sid, false);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toMatchObject({ content: 'first' });
  });

  // 2026-11-10: a Lead acted on a Worker report while three later reports from the same Worker,
  // which superseded it, sat unseen in its queue and each cost a further turn. Nothing told the
  // receiver the queue was non-empty. Unit tier: real coordinator drain, production note builder.
  it('tells the receiver which collaboration messages wait behind the one being delivered', async () => {
    const report = (clientId: string, text: string, senderSessionId: string, senderLabel = 'reviewer') =>
      makeItem(clientId, `[From Orca Worker]\n${text}`, {
        origin: { kind: 'orca', senderLabel, displayText: text, senderSessionId },
      });
    const h = createHarness();
    const sid = 'lead-task';
    h.coordinator.setExecutionPaused(sid, true);
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, report('r1', 'Full report', 'worker-a'));
    h.coordinator.enqueue(sid, makeItem('typed', 'typed by the user'));
    h.coordinator.enqueue(sid, report('r2', 'Verdict unchanged\nsee above', 'worker-a'));
    h.coordinator.enqueue(sid, report('r3', 'Build is green', 'worker-b', 'developer'));
    h.coordinator.setExecutionPaused(sid, false);
    await flush();

    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({
      type: 'user',
      content:
        '[From Orca Worker]\nFull report\n\n---\n' +
        '(Queue note: 2 more collaboration messages are queued behind this one (1 from the same sender):\n' +
        '- queued_message_id: r2 | from: same sender | starts: Verdict unchanged see above\n' +
        '- queued_message_id: r3 | from: "developer" | starts: Build is green)',
    });
    // The note exists only on this dispatch. The stored row, its replay copy (readable by any
    // Worker through read_lead_history) and the waiting items must not carry another sender's text.
    const persisted = h.sendToAgent.mock.calls[0]?.[3]?.persistUserMessage;
    expect(persisted?.content).toBe('[From Orca Worker]\nFull report');
    expect(persisted?.agentFacingWireContent).toEqual({ type: 'user', content: '[From Orca Worker]\nFull report' });
    expect(h.coordinator.getQueueControlSnapshot(sid).pendingQueue.map((item) => item.text)).toEqual([
      'typed by the user',
      '[From Orca Worker]\nVerdict unchanged\nsee above',
      '[From Orca Worker]\nBuild is green',
    ]);

    // A message the user typed is dispatched byte-for-byte even with reports waiting behind it.
    const typedFirst = createHarness();
    typedFirst.coordinator.setExecutionPaused(sid, true);
    await typedFirst.coordinator.ensureQueueRestored(sid);
    typedFirst.coordinator.enqueue(sid, makeItem('typed', 'typed by the user'));
    typedFirst.coordinator.enqueue(sid, report('r1', 'Full report', 'worker-a'));
    typedFirst.coordinator.setExecutionPaused(sid, false);
    await flush();
    expect(typedFirst.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'typed by the user' });
  });

  // Review of the Worker queue tools: the service tests use an in-memory queue, so the real
  // coordinator rules were unproven for this caller — discard settlement on withdrawal, the
  // adjacency rule on merge, and that the Lead finally reads the rewritten text. Unit tier.
  it('applies a Worker\'s rewrite, withdrawal and merge to the Lead\'s real queue', async () => {
    const worker = { workerId: 'w-review', workerSessionId: 'worker-a', leadSessionId: 'lead-task' };
    const report = (clientId: string, text: string) =>
      makeItem(clientId, `[From Orca Worker reviewer (worker_id: w-review)]\n${text}`, {
        origin: { kind: 'orca', senderLabel: 'reviewer', displayText: text, senderSessionId: 'worker-a' },
      });
    const h = createHarness();
    const sid = worker.leadSessionId;
    const pending = () => h.coordinator.getQueueControlSnapshot(sid).pendingQueue;
    const reports = createOrcaWorkerReportQueue({
      getSessionQueueSnapshot: async () => ({
        pendingQueue: [...pending()],
        consumingClientIds: [],
        isWorking: true,
        willQueue: true,
        queuePaused: h.coordinator.isQueuePaused(sid),
      }),
      ensureQueueRestored: async () => true,
      replaceQueuedMessage: (sessionId, clientId, next) =>
        h.coordinator.replaceQueuedMessage(sessionId, clientId, next),
      removeQueuedMessage: (sessionId, clientId) => {
        h.coordinator.remove(sessionId, clientId);
        return !pending().some((item) => item.clientId === clientId);
      },
      mergeQueuedMessages: (sessionId, clientIds, buildReplacement) =>
        h.coordinator.mergeQueuedMessagesAtomically(sessionId, clientIds, buildReplacement).merged,
      resolveWorkerRole: async () => 'reviewer',
      reportWithdrawalStanding: () => 'other-assignment',
      adoptQueuedReport: () => undefined,
      log: { info: () => undefined },
    });
    h.coordinator.setExecutionPaused(sid, true);
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, report('r1', 'Full report'));
    h.coordinator.enqueue(sid, makeItem('typed', 'typed by the user'));
    h.coordinator.enqueue(sid, report('r2', 'Verdict unchanged'));
    h.coordinator.enqueue(sid, report('r3', 'Two lines already fixed'));

    await expect(reports.update({ ...worker, queuedMessageId: 'r1', message: 'Blocking issues only' }))
      .resolves.toEqual({ ok: true, queuedMessageId: 'r1' });
    await expect(reports.cancel({ ...worker, queuedMessageId: 'r2' }))
      .resolves.toEqual({ ok: true, queuedMessageId: 'r2' });
    // The discard hook is what releases the report's accepted callback and its assignment record.
    expect(h.onDiscardedQueuedMessage.mock.calls.map(([, item]) => item.clientId)).toEqual(['r2']);
    // r1 and r3 are separated by the user's message: the coordinator refuses, nothing moves.
    await expect(reports.merge({ ...worker, queuedMessageIds: ['r1', 'r3'], message: 'merged' }))
      .resolves.toMatchObject({ ok: false, errorCode: 'QUEUE_CHANGED' });
    expect(pending().map((item) => item.clientId)).toEqual(['r1', 'typed', 'r3']);

    h.coordinator.setExecutionPaused(sid, false);
    await flush();
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({
      type: 'user',
      content:
        '[From Orca Worker reviewer (worker_id: w-review)]\nBlocking issues only\n\n---\n' +
        '(Queue note: 1 more collaboration message is queued behind this one (1 from the same sender):\n' +
        '- queued_message_id: r3 | from: same sender | starts: Two lines already fixed)',
    });
  });

  it('preserves a text-only restriction across persisted queue restore and dispatch', async () => {
    const h = createHarness();
    h.setLoadQueueSnapshot(async () => [makeItem('welcome', 'Say hello.', { toolsDisabled: true })]);
    await h.coordinator.ensureQueueRestored('welcome-session');
    h.coordinator.resume('welcome-session');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledWith(
      'welcome-session', expect.anything(), expect.anything(),
      expect.objectContaining({ toolsDisabled: true }),
    );
  });

  it('forwards main-stamped device-link provenance from enqueue to send', async () => {
    const h = createHarness();
    const sid = 'device-link-lead';
    await h.coordinator.ensureQueueRestored(sid);

    h.coordinator.enqueue(sid, makeItem('device-link-input', 'hello', {
      fromDeviceLinkClient: true,
    }));
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledWith(
      sid,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ fromDeviceLinkClient: true }),
    );
  });

  it('carries host-stamped message sources through drain (device top-level, plugin to the user row)', async () => {
    const h = createHarness();
    const sid = 'source-drain';
    await h.coordinator.ensureQueueRestored(sid);
    const sourceDevice = { deviceId: 'phone-1', name: 'iPhone', platform: 'mobile' as const };
    const sourcePlugin = { pluginId: 'gh-1', name: 'Reviewer' };
    h.coordinator.enqueue(sid, makeItem('source-input', 'hello', { sourceDevice, sourcePlugin }));
    await flush();
    const sendOpts = h.sendToAgent.mock.calls[0]?.[3];
    expect(sendOpts).toMatchObject({ sourceDevice, persistUserMessage: { sourcePlugin } });
    // 来源不是 maker-core turn origin。
    expect(sendOpts).not.toHaveProperty('origin');
  });

  // Regression: ordinary chat messages (owner or guest) and automatic turns must not wipe unanswered async questions.
  // Entry: production coordinator steering + enqueue; assert SUPERSEDE_ASYNC_QUESTIONS stays unset while onOwnerMessage still tracks owner provenance.
  // Minimum: one input per distinct provenance; tier: unit.
  it.each([
    ['user', {}, true],
    ['scheduler', { origin: { kind: 'scheduler', scheduleId: 's', scheduleName: 'scheduled' } }, false],
    ['worker', { origin: { kind: 'orca', senderLabel: 'Worker' } }, false],
    ['teammate', { origin: { kind: 'session', senderSessionId: 'bot' } }, false],
    ['auto-resume', { autoResume: true }, false],
    ['plugin', { sourcePlugin: { pluginId: 'p' } }, false],
    ['shared guest', { sharedTaskAuthor: { accountId: 'guest' } }, false],
  ] as const)('keeps pending async questions intact across steer provenances while tracking owner messages: %s', async (_label, source, isOwner) => {
    const h = createHarness();
    h.setRunning(true);
    await h.coordinator.steer('question-source', makeItem('source-input', 'Update', source as never));
    expect(h.steerToAgent).toHaveBeenCalledOnce();
    expect(h.steerToAgent.mock.calls[0][2]?.[SUPERSEDE_ASYNC_QUESTIONS]).toBeUndefined();
    h.coordinator.enqueue('question-source', makeItem('source-enqueue', 'Queued update', source as never));
    expect(h.onOwnerMessage).toHaveBeenCalledTimes(isOwner ? 1 : 0);
  });

  // Regression (PR #11894 review): a steer reaches the running runtime without the send transaction's
  // pending-switch step, so it must ask for the live route; a dispatch asks for the post-switch one.
  // Entry: production coordinator steer and dispatch; observable: the model message content.
  // Minimum: one referenced conversation per delivery path; tier: unit.
  it('asks for the live route on steer and the send route on dispatch', async () => {
    const route = { agentKind: 'claude-code' as const, supportsRemote: false };
    const sendToSessionHint = vi.fn((_id: string, receiver: 'live' | 'send') => receiver === 'live' ? route : undefined);
    const h = createHarness({ sendToSessionHint });
    const href = 'cindy://session/target';
    const referenced = (clientId: string) => makeItem(clientId, href, {
      agentReferences: [{ kind: 'session', start: 0, end: href.length, href, sessionId: 'target', title: 'Target' }],
    });
    h.setRunning(true);
    await h.coordinator.steer('route-steer', referenced('route-steer-input'));
    expect(JSON.stringify(h.steerToAgent.mock.calls[0]?.[1])).toContain('send_to_session');
    h.setRunning(false);
    h.coordinator.enqueue('route-send', referenced('route-send-input'));
    await vi.waitFor(() => expect(h.sendToAgent).toHaveBeenCalledOnce());
    expect(JSON.stringify(h.sendToAgent.mock.calls[0]?.[1])).not.toContain('send_to_session');
    expect(sendToSessionHint.mock.calls).toEqual([['route-steer', 'live'], ['route-send', 'send']]);
  });

  it('carries message sources through steer delivery and the steer user row', async () => {
    const h = createHarness();
    const sid = 'source-steer';
    h.setRunning(true);
    const sourceDevice = { deviceId: 'pc-1', platform: 'desktop' as const };
    const origin = { kind: 'session' as const, senderSessionId: 'sender', displayText: 'hello' };
    const projection = h.coordinator.enqueue(sid, makeItem('source-steer-input', 'hello', {
      sourceDevice,
      sourcePlugin: { pluginId: 'gh-1' },
      origin,
    }));
    await expect(h.coordinator.steer(sid, projection.pendingQueue[0]!, { removeFromQueue: true })).resolves.toBe(true);
    await flush();
    expect(h.steerToAgent.mock.calls[0]?.[2]).toMatchObject({
      sourceDevice,
      sourcePlugin: { pluginId: 'gh-1' },
      sourceOrigin: origin,
    });
    expect(h.steerToAgent.mock.calls[0]?.[2]).not.toHaveProperty('origin');
    const row = mocks.createMessage.mock.calls.find((call) => (call[1] as { clientId?: string }).clientId === 'source-steer-input')?.[1] as
      { agentMeta: Record<string, unknown> } | undefined;
    expect(row?.agentMeta).toMatchObject({ sourceDevice, sourcePlugin: { pluginId: 'gh-1' }, origin });
  });

  it('tells the host the owner wrote, but not when a shared-task guest did or the input is automatic', async () => {
    const h = createHarness();
    const sid = 'owner-message-task';
    h.coordinator.enqueue(sid, makeItem('owner-1', 'hello'));
    expect(h.onOwnerMessage).toHaveBeenCalledTimes(1);
    h.coordinator.enqueue(sid, makeItem('guest-1', 'hi', {
      sharedTaskAuthor: { sharedTaskId: 's', sessionId: sid, memberId: 'm', accountId: 'g', displayName: 'Guest' },
    }));
    expect(h.onOwnerMessage).toHaveBeenCalledTimes(1);
  });

  it('does not take a plugin or a teammate bot for the owner writing', async () => {
    const h = createHarness();
    const sid = 'non-owner-message-task';
    h.coordinator.enqueue(sid, makeItem('plugin-1', 'hi', { sourcePlugin: { pluginId: 'p' } } as never));
    h.coordinator.enqueue(sid, makeItem('bot-1', 'hi', {
      botTaskCoordination: { kind: 'handoff' },
    } as never));
    expect(h.onOwnerMessage).not.toHaveBeenCalled();
    h.coordinator.enqueue(sid, makeItem('owner-1', 'hello'));
    expect(h.onOwnerMessage).toHaveBeenCalledTimes(1);
  });

  it('retains host-stamped sharedTask attribution when the queue drains outside the original invoke', async () => {
    const h = createHarness();
    const sid = 'sharedTask-task';
    const author = { sharedTaskId: 'sharedTask', sessionId: sid, memberId: 'member', accountId: 'guest', displayName: 'Guest' };
    h.setRunning(true);
    h.coordinator.enqueue(sid, makeItem('sharedTask-input', 'hello', { sharedTaskAuthor: author, userName: author.displayName }));
    expect(h.coordinator.getProjection(sid).pendingQueue[0].sharedTaskAuthor).toEqual(author);
    h.setRunning(false);
    h.coordinator.resume(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledWith(
      sid, expect.anything(), expect.anything(),
      expect.objectContaining({ userName: 'Guest', persistUserMessage: expect.objectContaining({ sharedTaskAuthor: author }) }),
    );
  });

  it('restores first, reserves at the head with a host stamp, deduplicates, and emits once', async () => {
    const h = createHarness();
    const sid = 'priority-worker';
    h.setRunning(true);
    h.setLoadQueueSnapshot(async () => [orcaItem('restored-old', 'old')]);
    await h.coordinator.ensureQueueRestored(sid);
    h.emitProjection.mockClear();
    h.persistQueueSnapshot.mockClear();

    const onReserved = vi.fn(() => {
      expect(h.emitProjection).not.toHaveBeenCalled();
      expect(h.coordinator.getQueueControlSnapshot(sid).pendingQueue[0]?.clientId).toBe(
        'interrupt-new',
      );
    });
    const first = h.coordinator.reserveNextInput(sid, orcaItem('interrupt-new', 'replace'), {
      onReserved,
    });
    expect(first.reserved).toBe(true);
    expect(first.projection.pendingQueue.map((item) => item.clientId)).toEqual([
      'interrupt-new',
      'restored-old',
    ]);
    const control = h.coordinator.getQueueControlSnapshot(sid);
    expect(control.pendingQueue[0]?.hostAcceptedAtMs).toEqual(expect.any(Number));
    expect(onReserved).toHaveBeenCalledOnce();
    expect(h.emitProjection).toHaveBeenCalledTimes(1);
    expect(h.persistQueueSnapshot).toHaveBeenCalledTimes(1);

    h.emitProjection.mockClear();
    const duplicate = h.coordinator.reserveNextInput(sid, orcaItem('interrupt-new', 'duplicate'));
    expect(duplicate.reserved).toBe(false);
    expect(
      h.coordinator.getQueueControlSnapshot(sid).pendingQueue.map((item) => item.clientId),
    ).toEqual(['interrupt-new', 'restored-old']);
    expect(h.emitProjection).not.toHaveBeenCalled();
  });

  it('keeps a user-paused queue paused while reserving the next input', async () => {
    const h = createHarness();
    const sid = 'paused-worker';
    h.setRunning(true);
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, orcaItem('old', 'old'));
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });

    const result = h.coordinator.reserveNextInput(sid, orcaItem('interrupt', 'replace'));
    expect(result.projection.queuePaused).toBe(true);
    expect(result.projection.pendingQueue.map((item) => item.clientId)).toEqual([
      'interrupt',
      'old',
    ]);
  });

  it('atomically merges only the requested consecutive lead rows and settles removed callbacks', async () => {
    const h = createHarness();
    const sid = 'merge-worker';
    h.setRunning(true);
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, orcaItem('q1', 'one'));
    h.coordinator.enqueue(sid, orcaItem('q2', 'two'));
    h.coordinator.enqueue(sid, orcaItem('q3', 'three'));
    const survivorStamp =
      h.coordinator.getQueueControlSnapshot(sid).pendingQueue[0]?.hostAcceptedAtMs;
    h.emitProjection.mockClear();
    h.onDiscardedQueuedMessage.mockClear();

    const result = h.coordinator.mergeQueuedMessagesAtomically(sid, ['q1', 'q2'], ([survivor]) => ({
      ...survivor!,
      text: 'merged',
      persistedContent: 'merged',
      chatMessage: { ...survivor!.chatMessage, content: 'merged' },
    }));

    expect(result.merged).toBe(true);
    expect(result.projection.pendingQueue.map((item) => [item.clientId, item.text])).toEqual([
      ['q1', 'merged'],
      ['q3', 'three'],
    ]);
    expect(h.coordinator.getQueueControlSnapshot(sid).pendingQueue[0]?.hostAcceptedAtMs).toBe(
      survivorStamp,
    );
    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledTimes(1);
    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ clientId: 'q2' }),
    );
    expect(h.emitProjection).toHaveBeenCalledTimes(1);
  });

  it('returns a zero-modification conflict for non-consecutive, reordered, or unauthorized targets', async () => {
    const h = createHarness();
    const sid = 'merge-conflict-worker';
    h.setRunning(true);
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, orcaItem('q1', 'one'));
    h.coordinator.enqueue(sid, makeItem('user', 'user'));
    h.coordinator.enqueue(sid, orcaItem('q2', 'two'));
    const before = h.coordinator.getQueueControlSnapshot(sid).pendingQueue;
    h.emitProjection.mockClear();

    for (const ids of [
      ['q1', 'q2'],
      ['q2', 'q1'],
      ['q1', 'q1'],
    ]) {
      const result = h.coordinator.mergeQueuedMessagesAtomically(sid, ids, (targets) =>
        targets.every((item) => item.origin?.kind === 'orca') ? targets[0]! : null,
      );
      expect(result.merged).toBe(false);
    }
    expect(h.coordinator.getQueueControlSnapshot(sid).pendingQueue).toEqual(before);
    expect(h.emitProjection).not.toHaveBeenCalled();
  });

  async function createProvisionalDispatchHarness() {
    const h = createHarness();
    const sid = 'provisional-worker-session';
    const leadSessionId = 'lead-session';
    const workerId = 'worker-id';
    const manualInterrupt = {
      current: null as { reason: string; markedAt: number } | null,
    };
    h.abortSession.mockImplementation(async () => {
      // Mirrors register.ts abortSession: mark input_stop synchronously before awaiting vendor abort.
      manualInterrupt.current = { reason: 'input_stop', markedAt: Date.now() };
    });
    let worker: OrcaWorkerRecordSnapshot = {
      id: workerId,
      teamId: 'team-id',
      leadSessionId,
      sessionId: sid,
      status: 'idle',
      label: 'worker',
      role: 'worker',
      focused: true,
      idleSince: null,
      session: {
        title: 'Worker',
        agentKind: 'codex',
        model: 'gpt-5.4',
        effort: 'medium',
        permissionMode: 'default',
        fastMode: false,
      },
    };
    const dispatcher = createOrcaInterAgentDispatcher({
      createId: () => 'replacement-client',
      getSessionMeta: async () => ({ agentKind: 'codex' as const }),
      getSessionRowSnapshot: async () => ({
        title: 'Worker',
        status: 'active',
        userSendAt: null,
      }),
      getLiveSession: () => null,
      shouldQueueNewTurn: (sessionId) => h.coordinator.shouldQueueNewTurn(sessionId),
      hasSendToSessionLock: () => false,
      buildCreateOptsForQueuedSession: async () => ({
        agentKind: 'codex' as const,
        workingDir: '/repo',
        model: 'gpt-5.4',
        effort: 'medium',
        permissionMode: 'default',
      }),
      enqueueQueuedMessage: (sessionId, item) => {
        h.coordinator.enqueue(sessionId, item);
      },
      reserveNextQueuedMessage: async (sessionId, item, onReserved) => {
        await h.coordinator.ensureQueueRestored(sessionId);
        return h.coordinator.reserveNextInput(sessionId, item, { onReserved }).reserved;
      },
      sendToSessionInternal: async () => {
        throw new Error('direct send is not used by this provisional queued test');
      },
      createDbMessage: async () => ({}),
      beginDirectTurnChangeSet: async () => {},
      abortDirectTurnChangeSet: () => {},
      resolveWorkerSenderLabel: async (_id, fallback) => fallback,
      isSessionRunningError: () => false,
      log: mocks.logger,
    });
    const serviceDeps = {
      getWorkerLinkBySessionId: async () => ({
        workerId,
        teamId: 'team-id',
        workerSessionId: sid,
        leadSessionId,
      }),
      getWorkerLinkByWorkerId: async () => ({
        workerId,
        teamId: 'team-id',
        workerSessionId: sid,
        leadSessionId,
      }),
      listWorkersByLead: async () => [worker],
      getLiveSession: () => ({ isTurnRunning: () => true }),
      resumeWorkerSession: async () => {},
      updateWorkerStatus: async (_id, status) => {
        worker = { ...worker, status };
      },
      markWorkerIdle: async () => {
        worker = { ...worker, status: 'idle' };
      },
      markWorkerIdleIfStatus: async () => false,
      restoreWorkerDoneIfIdle: async () => false,
      closeWorkerSession: async () => {},
      closeWorkerSessionIfIdle: async () => true,
      hasPendingWorkerInput: async () => false,
      hasSendToSessionLock: () => false,
      withSessionSendLock: async (_sessionId, action) => action(),
      archiveWorkerSession: async () => {},
      getManualInterrupt: () => manualInterrupt.current,
      clearManualInterrupt: () => {
        manualInterrupt.current = null;
      },
      restoreManualInterrupt: (_sessionId, snapshot) => {
        manualInterrupt.current = snapshot;
      },
      updateWorkerIdentity: async () => ({ ok: true as const }),
      broadcastOrcaWorkerChanged: () => {},
      dispatchWorkerMessage: async (params) => {
        await params.onAccepted?.();
        await params.onAcceptedCommit?.();
        return {
          ok: true as const,
          mode: 'dispatched' as const,
          clientId: 'old-client',
          dispatchOutcome: {
            kind: 'session-dispatch' as const,
            source: params.dispatchMeta.source,
            dispatched: true as const,
          },
          targetTitle: 'Worker',
          targetLastUserSendAt: null,
        };
      },
      reserveWorkerMessage: async (params) => {
        const result = await dispatcher.reserveNextOrcaInterAgentMessage({
          targetSessionId: params.targetSessionId,
          rawContent: params.message,
          source: 'lead',
          senderLabel: 'Lead',
          workerId: params.workerId,
          meta: params.dispatchMeta,
          onReserved: params.onReserved,
          onAccepted: params.onAccepted,
          onAcceptedRollback: params.onAcceptedRollback,
          onAcceptedCommit: params.onAcceptedCommit,
        });
        if (!result.ok) return result;
        return {
          ...result,
          targetTitle: result.targetTitle ?? null,
          targetLastUserSendAt: result.targetLastUserSendAt ?? null,
        };
      },
      requestWorkerInterrupt: async () => {
        manualInterrupt.current = { reason: 'lead_interrupt', markedAt: Date.now() };
        return { stopOutcome: 'requested' as const, queuePaused: false };
      },
      getWorkerQueuePaused: () => h.coordinator.isQueuePaused(sid),
      sendAutoBridgeToLead: vi.fn(async () => ({ accepted: true })),
      getSessionQueueSnapshot: async () => ({
        pendingQueue: h.coordinator.getQueueControlSnapshot(sid).pendingQueue,
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: true,
        willQueue: h.coordinator.shouldQueueNewTurn(sid),
        queuePaused: h.coordinator.isQueuePaused(sid),
      }),
      ensureWorkerQueueRestored: async () => true,
      removeQueuedMessage: () => false,
      replaceQueuedMessage: () => false,
      steerStoredQueuedMessage: async () => ({ kind: 'gone' as const }),
      moveQueuedMessage: () => null,
      mergeQueuedMessages: () => false,
      log: mocks.logger,
    } satisfies OrcaTeamServiceDeps;
    const service = createOrcaTeamService(serviceDeps);

    h.onAcceptedQueuedMessage.mockImplementation((sessionId, item) =>
      dispatcher.runQueuedOrcaInterAgentAcceptedCallback(sessionId, item),
    );
    return {
      h,
      sid,
      service,
      serviceDeps,
      dispatcher,
      getWorker: () => worker,
      getManualInterrupt: () => manualInterrupt.current,
    };
  }

  it('replays an old terminal after accepted replacement is cancelled before vendor dispatch', async () => {
    const x = await createProvisionalDispatchHarness();
    await x.service.sendToWorker({
      callerLeadSessionId: 'lead-session',
      targetSessionId: x.sid,
      message: 'old turn',
    });
    x.h.setRunning(true);
    await x.service.interruptWorker({
      callerLeadSessionId: 'lead-session',
      targetSessionId: x.sid,
      message: 'replacement',
    });
    expect(x.h.coordinator.getQueueInspection(x.sid)[0]?.queuedMessageId).toBe(
      'replacement-client',
    );
    const oldCapture = x.service.captureWorkerTerminalTurn(x.sid);
    const accepted = deferred<void>();
    const releaseAccepted = deferred<void>();
    const dispatchSettled = deferred<void>();
    let dispatchError: unknown;
    x.h.onAcceptedQueuedMessage.mockImplementation(async (sessionId, item) => {
      await x.dispatcher.runQueuedOrcaInterAgentAcceptedCallback(sessionId, item);
      accepted.resolve();
      await releaseAccepted.promise;
    });
    x.h.sendToAgent.mockImplementation(async (sessionId, _message, _createOpts, sendOpts) => {
      try {
        await persistQueuedUserMessage(sessionId, sendOpts);
        const result = sendSuccess('orca');
        await x.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback(
          sessionId,
          sendOpts,
          result,
        );
        return result;
      } catch (err) {
        dispatchError = err;
        await x.dispatcher.rollbackQueuedOrcaInterAgentAcceptedCallback(
          sessionId,
          sendOpts.persistUserMessage?.clientId,
        );
        throw err;
      } finally {
        dispatchSettled.resolve();
      }
    });

    x.h.setRunning(false);
    x.h.coordinator.onExternalTurnSettled(x.sid);
    await accepted.promise;
    expect(x.h.coordinator.getQueueControlSnapshot(x.sid).pendingQueue).toHaveLength(0);
    expect(x.h.coordinator.getQueueInspection(x.sid)).toEqual([
      expect.objectContaining({ queuedMessageId: 'replacement-client', consuming: true }),
    ]);
    let terminalSettled = false;
    const oldTerminal = x.service
      .handleWorkerTerminalTurn({
        sessionId: x.sid,
        status: 'done',
        finalText: 'old output',
        capture: oldCapture,
      })
      .then(() => {
        terminalSettled = true;
      });
    await flush();
    expect(terminalSettled).toBe(false);

    x.h.coordinator.stop(x.sid, { keepQueue: true, pauseQueue: false });
    expect(x.h.abortSession).toHaveBeenCalledWith(x.sid);
    expect(x.getManualInterrupt()).toMatchObject({ reason: 'input_stop' });
    releaseAccepted.resolve();
    await dispatchSettled.promise;
    await oldTerminal;

    expect(dispatchError).toBeInstanceOf(Error);
    expect((dispatchError as Error).message).toContain('SEND_CANCELLED_BEFORE_DISPATCH');
    expect(x.getWorker().status).toBe('idle');
    expect(x.serviceDeps.sendAutoBridgeToLead).not.toHaveBeenCalled();
    expect(mocks.logger.info).toHaveBeenCalledWith(
      'worker manual interrupt: suppressed auto-bridge',
      expect.objectContaining({ sessionId: x.sid, reason: 'input_stop' }),
    );
    expect(x.service.captureWorkerTerminalTurn(x.sid)).toMatchObject({
      manualInterrupt: null,
      autoBridgeIdentity: null,
    });
  });

  it('invalidates an old terminal after accepted replacement reaches vendor dispatch', async () => {
    const x = await createProvisionalDispatchHarness();
    await x.service.sendToWorker({
      callerLeadSessionId: 'lead-session',
      targetSessionId: x.sid,
      message: 'old turn',
    });
    x.h.setRunning(true);
    await x.service.interruptWorker({
      callerLeadSessionId: 'lead-session',
      targetSessionId: x.sid,
      message: 'replacement',
    });
    const oldCapture = x.service.captureWorkerTerminalTurn(x.sid);
    const accepted = deferred<void>();
    const releaseAccepted = deferred<void>();
    x.h.onAcceptedQueuedMessage.mockImplementation(async (sessionId, item) => {
      await x.dispatcher.runQueuedOrcaInterAgentAcceptedCallback(sessionId, item);
      accepted.resolve();
      await releaseAccepted.promise;
    });
    x.h.sendToAgent.mockImplementation(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      const result = sendSuccess('orca');
      await x.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback(sessionId, sendOpts, result);
      return result;
    });

    x.h.setRunning(false);
    x.h.coordinator.onExternalTurnSettled(x.sid);
    await accepted.promise;
    const oldTerminal = x.service.handleWorkerTerminalTurn({
      sessionId: x.sid,
      status: 'done',
      finalText: 'old output',
      capture: oldCapture,
    });
    releaseAccepted.resolve();
    await oldTerminal;

    expect(x.getWorker().status).toBe('running');
    expect(x.serviceDeps.sendAutoBridgeToLead).not.toHaveBeenCalled();
  });
});

vi.mock('../../localDb/ipc/messages.js', () => ({
  createMessage: mocks.createMessage,
}));

vi.mock('../../localDb/ipc/sessions.js', () => ({
  touchUserSendInDb: mocks.touchUserSendInDb,
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => mocks.logger,
}));

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = async () => {
  for (let i = 0; i < 16; i += 1) {
    await Promise.resolve();
  }
};

function makeItem(
  clientId: string,
  text: string,
  patch: Partial<AgentInputQueuedMessage> = {},
): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'claude-opus-4-7',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/repo',
    chatMessage: {
      clientId,
      role: 'user',
      content: text,
      isStreaming: false,
      createdAt: '2026-06-07T00:00:00.000Z',
    },
    createOpts: {
      agentKind: 'claude-code',
      workingDir: '/repo',
      model: 'claude-opus-4-7',
      effort: 'medium',
      permissionMode: 'default',
      userPrompt: '',
      makerMemoryEnabled: true,
      displayReasoning: 'summarized',
    },
    ...patch,
  };
}

async function persistQueuedUserMessage(
  sessionId: string,
  sendOpts: Parameters<AgentInputCoordinatorDeps['sendToAgent']>[3],
): Promise<void> {
  const persist = sendOpts.persistUserMessage;
  if (!persist) return;
  (persist as { onPersisting?: () => void }).onPersisting?.();
  try {
    await mocks.createMessage(
      sessionId,
      {
        clientId: persist.clientId,
        role: 'user',
        content: persist.content,
        agentMeta: {
          delivery: persist.delivery,
          sdkSessionId: persist.sdkSessionId,
        },
      },
      { shouldBroadcast: persist.shouldBroadcast },
    );
  } catch (err) {
    (persist as { onPersistFailed?: () => void }).onPersistFailed?.();
    throw err;
  }
  await persist.onPersisted?.();
}

function sendSuccess(source = 'test'): AgentInputSendResult {
  return { kind: 'session-dispatch', source, dispatched: true };
}

function hostSendFailure(
  code: AgentInputHostSendFailureCode,
  message: string,
  extra?: { busySessionIds?: string[] },
): AgentInputSendResult {
  return {
    kind: 'host-send',
    accepted: false,
    code,
    message,
    ...(extra?.busySessionIds ? { busySessionIds: extra.busySessionIds } : {}),
  };
}

function sessionDispatchFailure(context: string): AgentInputSendResult {
  return {
    kind: 'session-dispatch',
    source: 'maker-ipc',
    dispatched: false,
    reason: 'cancelled-before-dispatch',
    context,
    message: `Session send was cancelled before vendor dispatch: ${context}`,
  };
}

function sessionRunningError(): Error & { code: string } {
  return Object.assign(new Error('[SESSION_RUNNING] Session is already running a turn'), {
    code: 'SESSION_RUNNING',
  });
}

function turnDispatchUnconfirmedError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), {
    name: 'TurnDispatchUnconfirmedError',
    code: 'TURN_DISPATCH_UNCONFIRMED',
  });
}

function unsupportedChatBridgeImageError(feature = "input content part 'input_image'"): string {
  return (
    'unexpected status 400 Bad Request: Responses feature is not supported by the ' +
    `Chat Completions bridge: ${feature}, url: http://127.0.0.1/v1/responses`
  );
}

function createHarness(opts?: {
  workerInputs?: WeakSet<object>;
  isScheduledQuotaInput?: (item: AgentInputQueuedMessage) => boolean;
  canRestoreOrcaReport?: AgentInputCoordinatorDeps['canRestoreOrcaReport'];
  awaitQueuePersistence?: AgentInputCoordinatorDeps['awaitQueuePersistence'];
  getRecoveryContextSnapshot?: (sessionId: string, userClientId: string) => Promise<RecoveryContextSnapshot>;
  providerGroupSwitchCandidate?: AgentInputCoordinatorDeps['providerGroupSwitchCandidate'];
  claimExternalAutomaticRecovery?: AgentInputCoordinatorDeps['claimExternalAutomaticRecovery'];
  sendToSessionHint?: AgentInputCoordinatorDeps['sendToSessionHint'];
  supportsSameTurnSteer?: AgentInputCoordinatorDeps['supportsSameTurnSteer'];
}) {
  let running = false;
  let liveRunningOverride: boolean | null | 'unknown' = null;
  let liveSessionPresentOverride: boolean | null | 'unknown' = null;
  let turnGeneration = 0;
  let observedCurrentTurnTerminal:
    | {
        kind: 'none' | 'done' | 'error';
        generation?: number;
        message?: string;
        reason?: string;
        sdkError?: string;
        errorStatus?: number;
      }
    | undefined = { kind: 'none' };
  let observedCurrentTurnTerminalThrows = false;
  let turnSessionIdentity: object = { instanceId: 'harness-session' };
  let pendingInteraction = false;
  let agentKind: AgentInputCreateOpts['agentKind'] | null = 'claude-code';
  const projections: AgentInputProjection[] = [];

  const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(
    async (sessionId, _message, _createOpts, sendOpts) => {
      sendOpts.onVendorTurnReserved?.(turnGeneration);
      await persistQueuedUserMessage(sessionId, sendOpts);
      running = true;
      return sendSuccess();
    },
  );
  const steerToAgent = vi.fn<AgentInputCoordinatorDeps['steerToAgent']>(async () => {});
  const abortSession = vi.fn<AgentInputCoordinatorDeps['abortSession']>(async () => {});
  const getSdkSessionId = vi.fn<AgentInputCoordinatorDeps['getSdkSessionId']>(
    async () => 'sdk-session',
  );
  const reconcileTurnIdle = vi.fn<NonNullable<AgentInputCoordinatorDeps['reconcileTurnIdle']>>(
    () => false,
  );
  const beforeDispatchUserTurn = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['beforeDispatchUserTurn']>
  >(() => {});
  const onRetryUndispatchedUserTurn = vi.fn<NonNullable<AgentInputCoordinatorDeps['onRetryUndispatchedUserTurn']>>();
  const onUndispatchedUserTurn = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['onUndispatchedUserTurn']>
  >(() => {});
  const onUserMessagePersisting = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['onUserMessagePersisting']>
  >(() => {});
  const onUserMessagePersisted = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['onUserMessagePersisted']>
  >(() => {});
  const onUserMessageQueryable = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['onUserMessageQueryable']>
  >(() => {});
  const onUserMessagePersistenceFailed = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['onUserMessagePersistenceFailed']>
  >(() => {});
  const onAcceptedQueuedMessage = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['onAcceptedQueuedMessage']>
  >(() => {});
  const onSteerAccepted = vi.fn<NonNullable<AgentInputCoordinatorDeps['onSteerAccepted']>>(
    () => {},
  );
  const onDispatchedUserTurn = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['onDispatchedUserTurn']>
  >(() => {});
  // host 是否接管自愈。null = 不接管(走常规错误呈现),与「没装自愈」的行为一致;
  // 非 null 时返回的就是要透到 UI 的展示信息(原因 + 本轮次数 + 会话累计)。
  let resumableTurnErrorTakeover: {
    error?: string;
    reason?: string;
    attempt: number;
    maxAttempts: number;
    sessionTotal: number;
  } | null = null;
  const onResumableTurnError = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['onResumableTurnError']>
  >(() => resumableTurnErrorTakeover);
  // 纯判定(无副作用):这条 error 有没有可能被接管。host 侧接的是 isInterruptedTurnError,
  // 这里默认认所有带 sdkError='server_error' 的,够表达"候选 / 非候选"两种分支。
  let resumableTurnErrorCandidate: (signals: {
    sdkError?: string;
    reason?: string;
  }) => boolean = (signals) => signals.sdkError === 'server_error';
  const isResumableTurnErrorCandidate = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['isResumableTurnErrorCandidate']>
  >((signals) => resumableTurnErrorCandidate(signals));
  const onResumableTurnErrorDiscarded = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['onResumableTurnErrorDiscarded']>
  >(() => {});
  const onUsageLimitedTurnError = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['onUsageLimitedTurnError']>
  >(() => {});
  const noteSessionClearBoundary =
    vi.fn<NonNullable<AgentInputCoordinatorDeps['noteSessionClearBoundary']>>();
  const resolveSessionReferences = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['resolveSessionReferences']>
  >(async () => []);
  const refreshAgentReferencesBeforeDispatch = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['refreshAgentReferencesBeforeDispatch']>
  >(async () => {});
  const emitProjection = vi.fn((projection: AgentInputProjection) => {
    projections.push(projection);
  });

  let hasPendingCredentialSwitch: (() => boolean) | null = null;
  let screenUserMessage: NonNullable<AgentInputCoordinatorDeps['screenUserMessage']> | null = null;
  const onUserMessageBlocked = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['onUserMessageBlocked']>
  >(() => {});
  const onUserMessageRewritten = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['onUserMessageRewritten']>
  >(() => {});
  let hasAssistantProgressAfter:
    ((sessionId: string, userClientId: string) => Promise<boolean>) | null = null;
  let loadQueueSnapshot: NonNullable<AgentInputCoordinatorDeps['loadQueueSnapshot']> | null = null;
  let loadClearBoundary: ((sessionId: string) => Promise<unknown>) | null = null;
  let getPersistedClientIds:
    ((sessionId: string, clientIds: string[]) => Promise<Set<string>>) | undefined;
  const persistQueueSnapshot =
    vi.fn<NonNullable<AgentInputCoordinatorDeps['persistQueueSnapshot']>>();
  const onUiRetry = vi.fn<NonNullable<AgentInputCoordinatorDeps['onUiRetry']>>(() => {});
  const onUserAction = vi.fn<NonNullable<AgentInputCoordinatorDeps['onUserAction']>>(() => {});
  const onAutomaticEnqueue = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['onAutomaticEnqueue']>
  >(() => {});
  const onUserEnqueue = vi.fn<NonNullable<AgentInputCoordinatorDeps['onUserEnqueue']>>(() => {});
  const onOwnerMessage = vi.fn<NonNullable<AgentInputCoordinatorDeps['onOwnerMessage']>>(() => {});
  const previewQueuedUserTurn = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['previewQueuedUserTurn']>
  >(() => {});
  const onDiscardedQueuedMessage = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['onDiscardedQueuedMessage']>
  >(() => {});
  const onRejectedUserTurn = vi.fn<NonNullable<AgentInputCoordinatorDeps['onRejectedUserTurn']>>(
    () => {},
  );
  const onQueueEmptied = vi.fn<NonNullable<AgentInputCoordinatorDeps['onQueueEmptied']>>(
    () => {},
  );
  const persistTerminalSendError = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['persistTerminalSendError']>
  >(() => {});
  const onUnconfirmedAutoResumeTurn = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['onUnconfirmedAutoResumeTurn']>
  >(() => {});
  const supersedeRetriedUserTurn = vi.fn<
    NonNullable<AgentInputCoordinatorDeps['supersedeRetriedUserTurn']>
  >(async () => []);
  const rewindPersistedUserMessageAfterClear = vi.fn(async (_sessionId: string, _clientId: string) => {});
  const coordinator = new AgentInputCoordinator({
    workerInputs: opts?.workerInputs,
    sendToSessionHint: opts?.sendToSessionHint,
    rewindPersistedUserMessageAfterClear,
    sendToAgent,
    steerToAgent,
    abortSession,
    onUiRetry,
    onUserAction,
    onAutomaticEnqueue,
    onUserEnqueue,
    onOwnerMessage,
    previewQueuedUserTurn,
    onDiscardedQueuedMessage,
    onRejectedUserTurn,
    onQueueEmptied,
    persistTerminalSendError,
    onUnconfirmedAutoResumeTurn,
    supersedeRetriedUserTurn,
    isTurnRunning: () => running,
    ...(opts?.supportsSameTurnSteer ? { supportsSameTurnSteer: opts.supportsSameTurnSteer } : {}),
    isLiveTurnRunning: () => {
      if (liveRunningOverride === 'unknown') return undefined;
      return liveRunningOverride === null ? running : liveRunningOverride;
    },
    isLiveSessionPresent: () => {
      if (liveSessionPresentOverride === 'unknown') return undefined;
      if (liveSessionPresentOverride !== null) return liveSessionPresentOverride;
      if (liveRunningOverride === 'unknown') return undefined;
      return true;
    },
    getTurnGeneration: () => turnGeneration,
    getObservedCurrentTurnTerminal: () => {
      if (observedCurrentTurnTerminalThrows) throw new Error('registry switched');
      return observedCurrentTurnTerminal;
    },
    getTurnSessionIdentity: () => turnSessionIdentity,
    reconcileTurnIdle,
    hasPendingInteraction: () => pendingInteraction,
    getAgentKind: () => agentKind,
    getSdkSessionId,
    hasAssistantProgressAfter: (sessionId, userClientId) =>
      hasAssistantProgressAfter
        ? hasAssistantProgressAfter(sessionId, userClientId)
        : Promise.resolve(false),
    ...(opts?.getRecoveryContextSnapshot
      ? { getRecoveryContextSnapshot: opts.getRecoveryContextSnapshot }
      : {}),
    beforeDispatchUserTurn,
    onRetryUndispatchedUserTurn,
    onUndispatchedUserTurn,
    onUserMessagePersisting,
    onUserMessagePersisted,
    onUserMessageQueryable,
    onUserMessagePersistenceFailed,
    onAcceptedQueuedMessage,
    onSteerAccepted,
    onDispatchedUserTurn,
    onResumableTurnError,
    isResumableTurnErrorCandidate,
    onResumableTurnErrorDiscarded,
    onUsageLimitedTurnError,
    isScheduledQuotaInput: opts?.isScheduledQuotaInput,
    ...(opts?.providerGroupSwitchCandidate
      ? { providerGroupSwitchCandidate: opts.providerGroupSwitchCandidate }
      : {}),
    ...(opts?.claimExternalAutomaticRecovery
      ? { claimExternalAutomaticRecovery: opts.claimExternalAutomaticRecovery }
      : {}),
    noteSessionClearBoundary,
    // Same wiring as register.ts; it only ever annotates collaboration messages.
    describeQueueBehindDispatch: (_sessionId, item, pendingQueue) =>
      buildOrcaQueueDispatchNote(item, pendingQueue),
    resolveSessionReferences,
    refreshAgentReferencesBeforeDispatch,
    hasPendingCredentialSwitch: () => hasPendingCredentialSwitch?.() === true,
    screenUserMessage: (sessionId, agentFacingText, item) =>
      screenUserMessage
        ? screenUserMessage(sessionId, agentFacingText, item)
        : Promise.resolve({ action: 'allow' }),
    onUserMessageBlocked,
    onUserMessageRewritten,
    emitProjection,
    persistQueueSnapshot,
    canRestoreOrcaReport: opts?.canRestoreOrcaReport,
    awaitQueuePersistence: opts?.awaitQueuePersistence,
    loadClearBoundary: (sessionId) =>
      loadClearBoundary ? loadClearBoundary(sessionId) : Promise.resolve(null),
    loadQueueSnapshot: (sessionId) =>
      loadQueueSnapshot ? loadQueueSnapshot(sessionId) : Promise.resolve([]),
    getPersistedClientIds: (sessionId, clientIds) =>
      getPersistedClientIds
        ? getPersistedClientIds(sessionId, clientIds)
        : Promise.resolve(new Set()),
  });

  return {
    rewindPersistedUserMessageAfterClear,
    coordinator,
    sendToAgent,
    steerToAgent,
    abortSession,
    getSdkSessionId,
    reconcileTurnIdle,
    beforeDispatchUserTurn,
    onRetryUndispatchedUserTurn,
    onUndispatchedUserTurn,
    onUserMessagePersisting,
    onUserMessagePersisted,
    onUserMessageQueryable,
    onUserMessagePersistenceFailed,
    onAcceptedQueuedMessage,
    onSteerAccepted,
    onDispatchedUserTurn,
    onResumableTurnError,
    isResumableTurnErrorCandidate,
    onResumableTurnErrorDiscarded,
    onUsageLimitedTurnError,
    noteSessionClearBoundary,
    resolveSessionReferences,
    refreshAgentReferencesBeforeDispatch,
    emitProjection,
    projections,
    onUiRetry,
    onUserAction,
    onAutomaticEnqueue,
    onUserEnqueue,
    onOwnerMessage,
    previewQueuedUserTurn,
    onDiscardedQueuedMessage,
    onRejectedUserTurn,
    onQueueEmptied,
    persistTerminalSendError,
    onUnconfirmedAutoResumeTurn,
    supersedeRetriedUserTurn,
    setRunning(value: boolean) {
      running = value;
    },
    setLiveRunning(value: boolean | null | 'unknown') {
      liveRunningOverride = value;
    },
    setLiveSessionPresent(value: boolean | null | 'unknown') {
      liveSessionPresentOverride = value;
    },
    setTurnGeneration(value: number) {
      turnGeneration = value;
    },
    setObservedCurrentTurnTerminal(
      value:
        | {
            kind: 'none' | 'done' | 'error';
            generation?: number;
            message?: string;
            reason?: string;
            sdkError?: string;
            errorStatus?: number;
          }
        | undefined,
    ) {
      observedCurrentTurnTerminal = value;
      observedCurrentTurnTerminalThrows = false;
    },
    setObservedCurrentTurnTerminalThrows(value = true) {
      observedCurrentTurnTerminalThrows = value;
    },
    getTurnSessionIdentity() {
      return turnSessionIdentity;
    },
    setTurnSessionIdentity(value: object) {
      turnSessionIdentity = value;
    },
    setPendingInteraction(value: boolean) {
      pendingInteraction = value;
    },
    setAgentKind(value: AgentInputCreateOpts['agentKind'] | null) {
      agentKind = value;
    },
    setHasPendingCredentialSwitch(fn: (() => boolean) | null) {
      hasPendingCredentialSwitch = fn;
    },
    onUserMessageBlocked,
    onUserMessageRewritten,
    setScreenUserMessage(fn: NonNullable<AgentInputCoordinatorDeps['screenUserMessage']> | null) {
      screenUserMessage = fn;
    },
    setHasAssistantProgressAfter(
      fn: ((sessionId: string, userClientId: string) => Promise<boolean>) | null,
    ) {
      hasAssistantProgressAfter = fn;
    },
    /** 模拟 host 决定接管自愈(判定命中 + 额度允许);传 null = 不接管。 */
    setResumableTurnErrorTakeover(
      value: {
        error?: string;
        reason?: string;
        attempt: number;
        maxAttempts: number;
        sessionTotal: number;
      } | null,
    ) {
      resumableTurnErrorTakeover = value;
    },
    /** 改写"这条 error 有没有可能被接管"的纯判定(决定横幅与落库要不要先按住)。 */
    setResumableTurnErrorCandidate(
      fn: (signals: { sdkError?: string; reason?: string }) => boolean,
    ) {
      resumableTurnErrorCandidate = fn;
    },
    persistQueueSnapshot,
    setLoadQueueSnapshot(fn: NonNullable<AgentInputCoordinatorDeps['loadQueueSnapshot']> | null) {
      loadQueueSnapshot = fn;
    },
    setLoadClearBoundary(fn: ((sessionId: string) => Promise<unknown>) | null) {
      loadClearBoundary = fn;
    },
    setGetPersistedClientIds(
      fn: ((sessionId: string, clientIds: string[]) => Promise<Set<string>>) | undefined,
    ) {
      getPersistedClientIds = fn;
    },
  };
}

describe('async question input admission', () => {
  it.each(['send', 'steer'] as const)('passes question identity through ordinary %s admission and persistence', async (action) => {
    const h = createHarness();
    const item = makeItem('question-reply:q1', 'Answer to the pending question');
    if (action === 'steer') {
      h.setRunning(true);
      await expect(h.coordinator.steer('question-task', item, { touchUserSend: true })).resolves.toBe(true);
      expect(h.steerToAgent.mock.calls[0][2]?.[ASYNC_QUESTION_ANSWER]).toBe(true);
    } else {
      h.coordinator.enqueue('question-task', item);
      await vi.waitFor(() => expect(h.sendToAgent).toHaveBeenCalledOnce());
      expect(h.sendToAgent.mock.calls[0][3]?.[ASYNC_QUESTION_ANSWER]).toBe(true);
    }
    await vi.waitFor(() => expect(mocks.createMessage.mock.calls.some((call) => (call[1] as { clientId?: string }).clientId === item.clientId)).toBe(true));
  });
});

describe('agent-chosen control steering', () => {
  const sid = 'lead-report';
  function expected(h: ReturnType<typeof createHarness>) {
    return { session: h.getTurnSessionIdentity(), turnGeneration: 0 };
  }
  // Production entry: steerControlInput. Plugin target grants must survive screening
  // and provider preparation; existing turn-boundary cases do not revoke grants. In-memory unit tier.
  it.each(['screening', 'provider-preparation'])('does not queue or accept input revoked during %s', async (stage) => {
    const h = createHarness();
    h.setRunning(true);
    let revoked = false;
    const beforeMutation = async () => { if (revoked) throw new Error('PERMISSION_DENIED'); };
    if (stage === 'screening') h.setScreenUserMessage(async () => {
      revoked = true;
      return { action: 'allow' };
    });
    else h.steerToAgent.mockImplementationOnce(async (_id, _message, sendOpts) => {
      revoked = true;
      await sendOpts.beforeProviderStart?.();
    });
    await expect(h.coordinator.steerControlInput(sid, { item: makeItem('report', 'context') },
      { ...expected(h), beforeMutation })).rejects.toThrow('PERMISSION_DENIED');
    expect(h.coordinator.hasPendingQueueItem(sid, 'report')).toBe(false);
    expect(h.onSteerAccepted).not.toHaveBeenCalled();
    expect(h.sendToAgent).not.toHaveBeenCalled();
  });
  // #6399, unit: real coordinator + action admission. Existing tests covered turn
  // changes, not a current tool's revoked authority over an otherwise valid row.
  it.each([
    ['new', 'screening'], ['queued', 'screening'],
    ['new', 'provider'], ['queued', 'provider'],
  ] as const)(
    'preserves input and never accepts a %s control steer revoked during %s',
    async (source, boundary) => {
      const h = createHarness();
      h.setRunning(true);
      await h.coordinator.ensureQueueRestored(sid);
      const item = makeItem('report', 'worker result');
      if (source === 'queued') h.coordinator.enqueue(sid, item);
      let current = true;
      const decision = await admitTaskAction(
        { server: 'cindy_helper', sessionId: 'caller', tool: 'steer_session', args: {} },
        {
          key: 'input', ownerInput: true, delegated: false,
          assertCurrent: async () => {
            if (!current) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
          },
        },
      );
      if (!decision.ok || !decision.run) throw new Error('missing action scope');
      const accepted = vi.fn();
      h.setScreenUserMessage(async () => {
        if (boundary === 'screening') current = false;
        return { action: 'allow' };
      });
      h.steerToAgent.mockImplementationOnce(async (_id, _message, sendOpts) => {
        current = false;
        await sendOpts?.[MCP_APP_MESSAGE_GUARD]?.();
        accepted();
      });
      await expect(decision.run(() => h.coordinator.steerControlInput(
        sid, source === 'queued' ? { queuedClientId: item.clientId } : { item }, expected(h),
      ))).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
      if (boundary === 'screening') expect(h.steerToAgent).not.toHaveBeenCalled();
      expect(accepted).not.toHaveBeenCalled();
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(h.onSteerAccepted).not.toHaveBeenCalled();
      expect(h.coordinator.hasPendingQueueItem(sid, item.clientId)).toBe(source === 'queued');
    },
  );
  it('joins a running turn even though ordinary new turns must queue', async () => {
    const h = createHarness();
    h.setRunning(true);
    expect(h.coordinator.shouldQueueNewTurn(sid)).toBe(true);
    const item = makeItem('report', 'worker result');
    expect(await h.coordinator.steerControlInput(sid, { item }, expected(h))).toBe('steered');
    expect(h.steerToAgent).toHaveBeenCalledOnce();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(h.coordinator.hasPendingQueueItem(sid, 'report')).toBe(false);
    expect(h.onSteerAccepted).toHaveBeenCalledWith(sid, expect.objectContaining({ clientId: 'report' }));
  });
  it('may pass earlier queued rows because the sender chose to steer', async () => {
    const h = createHarness();
    h.setRunning(true);
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, makeItem('human', 'user instruction'));
    expect(await h.coordinator.steerControlInput(sid, { item: makeItem('report', 'r') }, expected(h)))
      .toBe('steered');
    expect(h.coordinator.getQueueControlSnapshot(sid).pendingQueue.map((item) => item.clientId))
      .toEqual(['human']);
  });
  it.each(['pause', 'stop-pause', 'interaction', 'credential', 'generation', 'identity', 'idle', 'restore'])
    ('does not bypass the %s boundary', async boundary => {
      const h = createHarness();
      h.setRunning(true);
      const turn = expected(h);
      await h.coordinator.ensureQueueRestored(sid);
      if (boundary === 'pause') h.coordinator.setExecutionPaused(sid, true);
      if (boundary === 'stop-pause') {
        h.coordinator.enqueue(sid, makeItem('human', 'user instruction'));
        h.coordinator.pausePendingQueueForRewind(sid);
      }
      if (boundary === 'interaction') h.setPendingInteraction(true);
      if (boundary === 'credential') h.setHasPendingCredentialSwitch(() => true);
      if (boundary === 'generation') h.setTurnGeneration(1);
      if (boundary === 'identity') h.setTurnSessionIdentity({ instanceId: 'replacement' });
      if (boundary === 'idle') h.setRunning(false);
      if (boundary === 'restore') {
        // A different session has not successfully restored its authoritative queue.
        h.setLoadQueueSnapshot(async () => { throw new Error('queue unavailable'); });
      }
      expect(await h.coordinator.steerControlInput(boundary === 'restore' ? 'unrestored' : sid,
        { item: makeItem('report', 'result') }, turn)).toBe('not-attempted');
      expect(h.steerToAgent).not.toHaveBeenCalled();
    });
  it('re-checks the boundary after async screening, before provider dispatch', async () => {
    const h = createHarness();
    h.setRunning(true);
    h.setScreenUserMessage(async () => {
      h.setPendingInteraction(true);
      return { action: 'allow' };
    });
    // Not delivered and nothing retained: safe for ordinary delivery, unlike a screening block.
    expect(await h.coordinator.steerControlInput(sid, { item: makeItem('report', 'r') }, expected(h)))
      .toBe('not-attempted');
    expect(h.steerToAgent).not.toHaveBeenCalled();
    expect(h.onSteerAccepted).not.toHaveBeenCalled();
  });
  it('retains one paused report after an uncertain ACK, including when the turn ends', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    h.setRunning(true);
    h.steerToAgent.mockImplementationOnce(async () => {
      h.setRunning(false);
      throw new Error('Codex turn/steer did not acknowledge within 10000ms');
    });
    expect(await h.coordinator.steerControlInput(sid, { item: makeItem('report', 'result') }, expected(h)))
      .toBe('queued');
    const queue = h.coordinator.getQueueControlSnapshot(sid).pendingQueue;
    expect(queue.map(item => item.clientId)).toEqual(['report']);
    expect(h.coordinator.isQueuePaused(sid)).toBe(true);
    expect(h.coordinator.isPausedForUncertainDelivery(sid)).toBe(true);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    h.coordinator.resume(sid);
    expect(h.coordinator.isPausedForUncertainDelivery(sid)).toBe(false);
  });
  // Unit / shared action parity: an uncertain ACK must not add an Agent/plugin-only
  // refusal. Existing coverage checked automatic replay, not explicit user actions.
  it.each(['resume', 'retry'] as const)('matches the explicit user %s transaction after an uncertain ACK', async action => {
    const harnesses = [createHarness(), createHarness()];
    for (const h of harnesses) {
      h.setAgentKind('codex'); h.setRunning(true);
      h.steerToAgent.mockImplementationOnce(async () => {
        h.setRunning(false);
        throw new Error('Codex turn/steer did not acknowledge within 10000ms');
      });
      await h.coordinator.steerControlInput(sid, { item: makeItem('report', 'result') }, expected(h));
      h.coordinator.onTurnEvent(sid, 'done'); await flush();
      expect(h.coordinator.isPausedForUncertainDelivery(sid)).toBe(true);
      expect(h.sendToAgent).not.toHaveBeenCalled();
    }
    const [user, control] = harnesses;
    if (action === 'resume') user.coordinator.resume(sid);
    else await user.coordinator.retryLastError(sid);
    const result = await runSessionExecutionAction({ targetSessionId: sid, action, beforeMutation: async () => {} }, {
      coordinator: control.coordinator, persist: async () => {}, compact: async () => {},
    });
    await flush();
    expect(result).toMatchObject({ ok: true });
    expect(control.coordinator.isPausedForUncertainDelivery(sid)).toBe(user.coordinator.isPausedForUncertainDelivery(sid));
    expect(control.coordinator.isQueuePaused(sid)).toBe(user.coordinator.isQueuePaused(sid));
    expect(control.sendToAgent.mock.calls.map(call => call[1])).toEqual(user.sendToAgent.mock.calls.map(call => call[1]));
  });
  it('reports screened rejection without reviving blocked content as ordinary input', async () => {
    const h = createHarness();
    h.setRunning(true);
    h.setScreenUserMessage(async () => ({ action: 'block', ghostId: 'guard', ghostName: 'guard', reason: 'blocked' }));
    expect(await h.coordinator.steerControlInput(sid, { item: makeItem('report', 'result') }, expected(h)))
      .toBe('rejected');
    expect(h.steerToAgent).not.toHaveBeenCalled();
    expect(h.coordinator.hasPendingQueueItem(sid, 'report')).toBe(false);
  });
  it('promotes a stored queued row without releasing the rest of the queue', async () => {
    const h = createHarness();
    h.setRunning(true);
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, makeItem('human', 'user instruction'));
    h.coordinator.enqueue(sid, makeItem('report', 'worker result'));
    expect(await h.coordinator.steerControlInput(sid, { queuedClientId: 'report' }, expected(h)))
      .toBe('steered');
    expect(h.steerToAgent).toHaveBeenCalledOnce();
    expect(h.coordinator.getQueueControlSnapshot(sid).pendingQueue.map((item) => item.clientId))
      .toEqual(['human']);
    expect(h.onSteerAccepted).toHaveBeenCalledWith(sid, expect.objectContaining({ clientId: 'report' }));
  });
  it('leaves an edit-locked or missing stored row alone', async () => {
    const h = createHarness();
    h.setRunning(true);
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, makeItem('report', 'worker result'));
    h.coordinator.setEditLock(sid, 'report', true);
    expect(await h.coordinator.steerControlInput(sid, { queuedClientId: 'report' }, expected(h)))
      .toBe('not-attempted');
    expect(await h.coordinator.steerControlInput(sid, { queuedClientId: 'missing' }, expected(h)))
      .toBe('rejected');
    expect(h.steerToAgent).not.toHaveBeenCalled();
    expect(h.coordinator.hasPendingQueueItem(sid, 'report')).toBe(true);
  });
  // Regression: task/Worker rows use the same UI queue controls as user input.
  // Exercise real ordering and dispatch; the renderer must not replace their source.
  it.each([
    undefined,
    { kind: 'session' as const, senderSessionId: 'worker', displayText: 'q' },
    { kind: 'orca' as const, senderSessionId: 'worker', senderLabel: 'Worker' },
  ])('reorders and steers a UI queue row while retaining its origin (%j)', async origin => {
    const h = createHarness();
    h.setRunning(true);
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, makeItem('human', 'user instruction'));
    h.coordinator.enqueue(sid, makeItem('queued', 'q', { origin }));
    h.coordinator.move(sid, 'queued', 0);
    expect(h.coordinator.getQueueControlSnapshot(sid).pendingQueue.map(item => item.clientId))
      .toEqual(['queued', 'human']);
    const [queued] = h.coordinator.getQueueControlSnapshot(sid).pendingQueue;
    expect(await h.coordinator.steer(sid, queued!, { removeFromQueue: true })).toBe(true);
    expect(h.onSteerAccepted).toHaveBeenCalledOnce();
    expect(h.onSteerAccepted).toHaveBeenCalledWith(sid, expect.objectContaining({
      clientId: 'queued', text: 'q', origin,
    }));
    expect(h.coordinator.getQueueControlSnapshot(sid).pendingQueue.map(item => item.clientId))
      .toEqual(['human']);
  });
});

function latestSnapshotClientIds(
  persistQueueSnapshot: ReturnType<typeof createHarness>['persistQueueSnapshot'],
): string[] {
  const call = persistQueueSnapshot.mock.calls.at(-1);
  if (!call) throw new Error('expected a persistQueueSnapshot call');
  return call[1].map((item) => item.clientId);
}

function latestProjection(projections: AgentInputProjection[]): AgentInputProjection {
  const latest = projections.at(-1);
  if (!latest) throw new Error('expected a projection');
  return latest;
}

function latestWarnPayload() {
  const call = mocks.logger.warn.mock.calls.at(-1);
  if (!call) throw new Error('expected a warn log');
  return call[1];
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// #8147 follow-up: snapshot identity is owned by the same error episode,
// including duplicate terminal events and paired done; a new input clears it.
describe('AgentInputCoordinator persisted error identity', () => {
  it('retains the exact row across snapshot reads and rejects unrelated bindings', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'error-identity';
    h.coordinator.onTurnEvent(sid, 'error', 'failed');
    h.coordinator.bindErrorPersistId(sid, 'current-row', 'failed');
    h.coordinator.onTurnEvent(sid, 'done');
    expect(h.coordinator.getProjection(sid).errorPersistId).toBe('current-row');
    h.coordinator.onTurnEvent(sid, 'error', 'failed');
    expect(h.coordinator.getProjection(sid).errorPersistId).toBe('current-row');
    h.coordinator.bindErrorPersistId(sid, 'unrelated-row', 'another failure');
    expect(h.coordinator.getProjection(sid).errorPersistId).toBe('current-row');
    h.coordinator.onTurnEvent(sid, 'error', 'another failure');
    expect(h.coordinator.getProjection(sid).errorPersistId).toBeUndefined();
    h.coordinator.bindErrorPersistId(sid, 'new-row', 'another failure');
    h.coordinator.clearError(sid);
    h.coordinator.onTurnEvent(sid, 'error', 'another failure');
    expect(h.coordinator.getProjection(sid).errorPersistId).toBeUndefined();
  });

  // 测试价值：验证延迟/压住补落（abandonAutoResume、persistTerminalSendError、provider-group 延后绑定）
  // 都会把落库行 id 写进投影 errorPersistId，且脱敏前后文案能对上，避免关闭实时横幅后弹出第二层尾部错误横幅；
  // 此前仅实时 sessionEventDelivery 调 bindErrorPersistId，其余三路均遗漏；生产入口 AgentInputCoordinator；
  // 最小失败输入为 abandonAutoResume / persistTerminalSendError / bindErrorPersistId({ emit: true })；tier: unit。
  it('binds errorPersistId across abandonAutoResume, persistTerminalSendError, and deferred emit bindings', async () => {
    const h = createHarness();
    h.persistTerminalSendError.mockReturnValue('send-err-row');
    const sid = 'deferred-error-identity';

    // 1. bindErrorPersistId({ emit: true }) matches redacted text and emits updated projection
    h.coordinator.onTurnEvent(sid, 'error', 'failed api_key=private-test-value');
    const projectionsBeforeBind = h.projections.length;
    h.coordinator.bindErrorPersistId(sid, 'held-row', 'failed api_key=[REDACTED]', { emit: true });
    expect(h.coordinator.getProjection(sid).errorPersistId).toBe('held-row');
    expect(h.projections.length).toBeGreaterThan(projectionsBeforeBind);
    expect(latestProjection(h.projections).errorPersistId).toBe('held-row');
    h.coordinator.clearError(sid);

    // 2. abandonAutoResume carries persisted error row id into the surfaced projection
    const sidAuto = 'deferred-auto-resume-identity';
    const takeoverInfo = { attempt: 1, maxAttempts: 5, sessionTotal: 1, reason: 'upstream-overload' };
    h.setResumableTurnErrorCandidate(() => true);
    h.setResumableTurnErrorTakeover(takeoverInfo);
    h.coordinator.enqueue(sidAuto, makeItem('u1', 'work'));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sidAuto, 'error', 'Selected model is at capacity.', { reason: 'upstream-overload' });
    expect(h.coordinator.getProjection(sidAuto).error).toBeNull();
    h.coordinator.abandonAutoResume(sidAuto, 'Selected model is at capacity.', takeoverInfo.sessionTotal, 'suppressed-row');
    expect(h.coordinator.getProjection(sidAuto).errorPersistId).toBe('suppressed-row');
    h.coordinator.clearError(sidAuto);

    // 3. persistTerminalSendError binds the returned persistId into the projection
    const sid2 = 'send-error-identity';
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _opts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      return sessionDispatchFailure('SEND/send-error-identity/send');
    });
    h.coordinator.enqueue(sid2, makeItem('u2', 'send failure'));
    await flush();
    expect(h.persistTerminalSendError).toHaveBeenCalled();
    expect(h.coordinator.getProjection(sid2).errorPersistId).toBe('send-err-row');
  });
});

describe('AgentInputCoordinator trusted session reference snapshots', () => {
  const trustedContext = {
    sessionId: 'source-session',
    source: 'device-link' as const,
    deviceId: 'source-device',
    messages: [{ role: 'user' as const, content: 'authoritative remote history' }],
    range: 'recent' as const,
    messageCount: 1,
    truncated: false,
  };

  it('consumes the controller snapshot without re-resolving it on the controlled device', async () => {
    const h = createHarness();
    const item = makeItem('quoted-1', 'compare cindy://session/source-session', {
      persistedContent: JSON.stringify({ text: 'compare cindy://session/source-session' }),
      sessionRefs: [{ sessionId: 'source-session', deviceId: 'source-device' }],
      trustedSessionReferenceContexts: [trustedContext],
      sessionReferencesRequireTrustedSnapshot: true,
    });

    h.coordinator.enqueue('target-session', item);
    await flush();

    expect(h.resolveSessionReferences).not.toHaveBeenCalled();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.sendToAgent.mock.calls[0]?.[1])).toContain(
      'authoritative remote history',
    );
    expect(mocks.createMessage.mock.calls[0]?.[1]).toMatchObject({
      content: expect.stringContaining('"sessionReferences"'),
    });
  });

  it('fails closed instead of interpreting a controller ref against local SQLite', async () => {
    const h = createHarness();
    h.coordinator.enqueue(
      'target-session',
      makeItem('quoted-2', 'compare cindy://session/source-session', {
        sessionRefs: [{ sessionId: 'source-session', deviceId: 'source-device' }],
        sessionReferencesRequireTrustedSnapshot: true,
      }),
    );
    await flush();

    expect(h.resolveSessionReferences).not.toHaveBeenCalled();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(latestProjection(h.projections).error).toContain('snapshot is missing');
  });

  it('does not expose quoted history bodies through renderer projections', () => {
    const h = createHarness();
    h.setRunning(true);
    const projection = h.coordinator.enqueue(
      'target-session',
      makeItem('quoted-3', 'queued quote', {
        sessionRefs: [{ sessionId: 'source-session', deviceId: 'source-device' }],
        trustedSessionReferenceContexts: [trustedContext],
        sessionReferencesRequireTrustedSnapshot: true,
      }),
    );

    expect(projection.pendingQueue[0]?.sessionRefs).toHaveLength(1);
    expect(projection.pendingQueue[0]?.trustedSessionReferenceContexts).toBeUndefined();
    expect(projection.pendingQueue[0]?.sessionReferencesRequireTrustedSnapshot).toBeUndefined();
    expect(JSON.stringify(projection)).not.toContain('authoritative remote history');
  });

  it('uses the stored trusted snapshot when steering a projected queued item', async () => {
    const h = createHarness();
    const sid = 'target-session';
    h.setRunning(true);
    const projection = h.coordinator.enqueue(
      sid,
      makeItem('quoted-steer', 'queued quote', {
        sessionRefs: [{ sessionId: 'source-session', deviceId: 'source-device' }],
        trustedSessionReferenceContexts: [trustedContext],
        sessionReferencesRequireTrustedSnapshot: true,
      }),
    );
    const projectedItem = projection.pendingQueue[0];

    expect(projectedItem?.trustedSessionReferenceContexts).toBeUndefined();
    expect(projectedItem?.sessionReferencesRequireTrustedSnapshot).toBeUndefined();
    await expect(h.coordinator.steer(sid, projectedItem!, { removeFromQueue: true })).resolves.toBe(
      true,
    );

    expect(h.resolveSessionReferences).not.toHaveBeenCalled();
    expect(h.steerToAgent).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.steerToAgent.mock.calls[0]?.[1])).toContain(
      'authoritative remote history',
    );
    expect(latestProjection(h.projections).pendingQueue).toHaveLength(0);
  });

  it('merges a fresh device-link snapshot into a restored marker-only queued steer', async () => {
    const h = createHarness();
    const sid = 'target-session';
    h.setRunning(true);
    const refs = [{ sessionId: 'source-session', deviceId: 'source-device' }];
    h.coordinator.enqueue(
      sid,
      makeItem('quoted-restored', 'queued quote', {
        sessionRefs: refs,
        sessionReferencesRequireTrustedSnapshot: true,
      }),
    );

    const incoming = makeItem('quoted-restored', 'queued quote', {
      sessionRefs: refs,
      trustedSessionReferenceContexts: [trustedContext],
      sessionReferencesRequireTrustedSnapshot: true,
    });
    await expect(h.coordinator.steer(sid, incoming, { removeFromQueue: true })).resolves.toBe(true);

    expect(h.resolveSessionReferences).not.toHaveBeenCalled();
    expect(h.steerToAgent).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.steerToAgent.mock.calls[0]?.[1])).toContain(
      'authoritative remote history',
    );
  });

  it('does not pass trusted reference bodies to crash-recovery persistence', async () => {
    const h = createHarness();
    const sid = 'target-session';
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);

    h.coordinator.enqueue(
      sid,
      makeItem('quoted-persist', 'queued quote', {
        sessionRefs: [{ sessionId: 'source-session', deviceId: 'source-device' }],
        trustedSessionReferenceContexts: [trustedContext],
        sessionReferencesRequireTrustedSnapshot: true,
      }),
    );
    await flush();

    const persisted = h.persistQueueSnapshot.mock.calls.at(-1)?.[1][0];
    expect(persisted?.trustedSessionReferenceContexts).toBeUndefined();
    expect(persisted?.sessionReferencesRequireTrustedSnapshot).toBe(true);
    expect(JSON.stringify(persisted)).not.toContain('authoritative remote history');
  });

  it('releases a stale trusted snapshot when a Ghost rewrite changes the visible reference', async () => {
    const h = createHarness();
    h.setScreenUserMessage(async () => ({
      action: 'rewrite',
      text: 'compare cindy://session/replacement',
      ghostId: 'ghost-1',
      ghostName: 'rewrite-test',
    }));
    h.coordinator.enqueue(
      'target-session',
      makeItem('quoted-4', 'compare cindy://session/source-session', {
        sessionRefs: [{ sessionId: 'source-session', deviceId: 'source-device' }],
        trustedSessionReferenceContexts: [trustedContext],
        sessionReferencesRequireTrustedSnapshot: true,
      }),
    );
    await flush();

    expect(h.resolveSessionReferences).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).error).toBeNull();
  });

  it('sends a foreign session link as ordinary Agent text when history enrichment fails', async () => {
    const h = createHarness();
    h.resolveSessionReferences.mockRejectedValueOnce(
      new Error('session belongs to another account'),
    );
    const text = 'inspect cindy://session/foreign-session';

    h.coordinator.enqueue(
      'target-session',
      makeItem('quoted-foreign', text, {
        sessionRefs: [{ sessionId: 'foreign-session' }],
      }),
    );
    await flush();

    expect(h.resolveSessionReferences).toHaveBeenCalledWith(
      [{ sessionId: 'foreign-session' }],
      { inlineMessageKeys: new Set() },
    );
    expect(h.sendToAgent).toHaveBeenCalledWith(
      'target-session',
      { type: 'user', content: text },
      expect.anything(),
      expect.anything(),
    );
    expect(latestProjection(h.projections).error).toBeNull();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'session reference enrichment skipped',
      expect.objectContaining({ referenceCount: 1 }),
    );
  });

  it('clears a stale trusted snapshot on a full-content rewrite without refs', () => {
    const h = createHarness();
    const item = makeItem('quoted-content-rewrite', 'compare cindy://session/source-session', {
      sessionRefs: [{ sessionId: 'source-session', deviceId: 'source-device' }],
      trustedSessionReferenceContexts: [trustedContext],
      sessionReferencesRequireTrustedSnapshot: true,
    });
    h.coordinator.enqueue('target-session', item);

    h.coordinator.updateContent(
      'target-session',
      item.clientId,
      makeItem(item.clientId, 'compare cindy://session/controller', {
        sessionRefs: [],
      }),
    );

    const updated = latestProjection(h.projections).pendingQueue[0];
    expect(updated?.sessionRefs).toBeUndefined();
    expect(updated?.trustedSessionReferenceContexts).toBeUndefined();
    expect(updated?.sessionReferencesRequireTrustedSnapshot).toBeUndefined();
  });
});

describe('AgentInputCoordinator send transaction', () => {
  // #13437, unit: drive a real cross-harness route through send admission while a
  // background job owns the runtime. A switch that fails once idle stays retryable.
  it.each([true, false])('keeps the pending companion route queued until idle (switch succeeds: %s)', async (succeeds) => {
    const h = createHarness();
    const sid = 'pending-route';
    let idle = false;
    let pending = true;
    let switchSucceeds = succeeds;
    const apply = createBotModelRouteApplier({
      isIdle: () => idle, stage: async () => {}, hasPendingSwitch: () => pending,
      applyPendingSwitch: async () => { pending = !switchSucceeds; }, onApplied: async () => {},
    });
    const send = h.sendToAgent.getMockImplementation()!;
    h.sendToAgent.mockImplementation(async (...args) => {
      const current = { agentKind: 'claude-code' as const, model: 'old', providerId: null, effort: null, fastMode: false };
      await apply(sid, { ...current, agentKind: 'codex', model: 'new' }, current);
      return send(...args);
    });
    h.coordinator.enqueue(sid, makeItem('original', 'hello'));
    await flush();
    expect(h.coordinator.getProjection(sid)).toMatchObject({
      error: null, recovery: null, pendingQueue: [expect.objectContaining({ clientId: 'original' })],
    });
    h.coordinator.wakeSession(sid, 'unrelated-wake');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    idle = true;
    h.coordinator.onBotRouteIdleBoundary(sid);
    h.coordinator.onBotCapabilityRefreshReady(sid);
    await flush();
    if (!succeeds) {
      expect(h.coordinator.getProjection(sid).recovery).toMatchObject({ kind: 'queue-head', clientId: 'original' });
      expect(h.onDispatchedUserTurn).not.toHaveBeenCalled();
      switchSucceeds = true;
      await h.coordinator.retryLastError(sid);
      await flush();
    }
    expect(h.sendToAgent.mock.lastCall?.[3].persistUserMessage?.clientId).toBe('original');
    expect(h.onDispatchedUserTurn).toHaveBeenCalledOnce();
    expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
  });

  it.each(['text', 'content', 'replace'])('dispatches edited companion input after a refresh wait (%s)', async (edit) => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'companion-refresh-edit';
      h.sendToAgent.mockRejectedValueOnce(new BotCapabilityRefreshDeferredError());
      h.coordinator.enqueue(sid, makeItem('waiting', 'original'));
      await flush();

      const updated = makeItem('waiting', 'edited');
      if (edit === 'text') h.coordinator.updateText(sid, 'waiting', 'edited');
      else if (edit === 'content') h.coordinator.updateContent(sid, 'waiting', updated);
      else h.coordinator.replaceQueuedMessage(sid, 'waiting', updated);
      h.coordinator.wakeSession(sid, 'unrelated-wake');
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      if (edit === 'text') await vi.runOnlyPendingTimersAsync();
      else h.coordinator.onBotCapabilityRefreshReady(sid);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1][1]).toMatchObject({ content: 'edited' });
      expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks the new queue head when a companion input waiting for refresh moves back', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'companion-refresh-reorder';
      h.sendToAgent.mockRejectedValueOnce(new BotCapabilityRefreshDeferredError());
      h.coordinator.enqueue(sid, makeItem('first', 'first'));
      h.coordinator.enqueue(sid, makeItem('second', 'second'));
      await flush();

      h.coordinator.move(sid, 'first', 2);
      await flush();
      expect(h.sendToAgent.mock.calls[1]?.[3].persistUserMessage?.clientId).toBe('second');

      h.coordinator.onBotCapabilityRefreshReady(sid);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'done');
      await flush();
      expect(h.sendToAgent.mock.calls.map(call => call[3].persistUserMessage?.clientId))
        .toEqual(['first', 'second', 'first']);
      expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['refresh ready', 'fallback timer'])('dispatches the original companion queue head once via %s', async (wake) => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'companion-refresh';
      h.sendToAgent.mockRejectedValueOnce(new BotCapabilityRefreshDeferredError());
      h.coordinator.enqueue(sid, makeItem('original-message', 'queued during refresh'));
      await flush();

      const waiting = h.coordinator.getProjection(sid);
      expect(waiting.error).toBeNull();
      expect(waiting.pendingQueue.map(item => item.clientId)).toEqual(['original-message']);
      h.coordinator.wakeSession(sid, 'unrelated-wake');
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      if (wake === 'refresh ready') {
        h.coordinator.onBotCapabilityRefreshReady(sid);
        h.coordinator.onBotCapabilityRefreshReady(sid);
        await flush();
        expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      }
      await vi.runOnlyPendingTimersAsync();
      await flush();
      expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1][3].persistUserMessage?.clientId).toBe('original-message');
      expect(h.onDispatchedUserTurn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['withdraw', 'stop'])('respects %s while a companion input is waiting for refresh', async (action) => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'companion-refresh-cancelled';
      h.sendToAgent.mockRejectedValueOnce(new BotCapabilityRefreshDeferredError());
      h.coordinator.enqueue(sid, makeItem('waiting', 'can be cancelled'));
      await flush();
      if (action === 'withdraw') h.coordinator.remove(sid, 'waiting');
      else await h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });

      h.coordinator.onBotCapabilityRefreshReady(sid);
      await vi.runOnlyPendingTimersAsync();
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      const projection = h.coordinator.getProjection(sid);
      expect(projection.pendingQueue.map(item => item.clientId)).toEqual(action === 'withdraw' ? [] : ['waiting']);
      expect(projection.error).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps waiting after an early fallback and dispatches only after the late refresh', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'companion-refresh-late';
      const error = new BotCapabilityRefreshDeferredError();
      h.sendToAgent.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
      h.coordinator.enqueue(sid, makeItem('waiting', 'wait for the actual refresh'));
      await flush();
      await vi.runOnlyPendingTimersAsync();
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.coordinator.getProjection(sid)).toMatchObject({
        error: null,
        recovery: null,
        pendingQueue: [expect.objectContaining({ clientId: 'waiting' })],
      });

      await vi.runOnlyPendingTimersAsync();
      h.coordinator.wakeSession(sid, 'unrelated-wake');
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      h.coordinator.onBotCapabilityRefreshReady(sid);
      await flush();
      expect(h.sendToAgent.mock.calls[2][3].persistUserMessage?.clientId).toBe('waiting');
      expect(h.onDispatchedUserTurn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // #7316, unit: drive the host timeout after the one fallback is deferred or
  // hits the busy gate. The neighboring tests inject refresh-ready directly.
  it.each(['deferred', 'blocked'])('dispatches the original input once after interaction timeout (%s fallback)', async (fallback) => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'companion-refresh-interaction-timeout';
      const requestId = 'permission';
      const entry: PendingInteractionTimeoutEntry = {
        sessionId: sid,
        kind: 'permission',
        request: { kind: 'permission', requestId, toolName: 'test', input: {} },
        resolve: vi.fn(),
        timeoutRemainingMs: 5_000,
      };
      let pending: PendingInteractionTimeoutEntry | undefined;
      const openInteraction = () => {
        pending = entry;
        h.setPendingInteraction(true);
        schedulePendingInteractionTimeout(requestId, entry, {
          getPending: () => pending,
          isExecutionPaused: sessionId => h.coordinator.isExecutionPaused(sessionId),
          clearPending: () => {
            pending = undefined;
            h.setPendingInteraction(false);
            return entry;
          },
          dismiss: vi.fn(),
          publishTimeout: vi.fn(),
          onInteractionTimedOut: sessionId => h.coordinator.onBotCapabilityRefreshReady(sessionId),
        });
      };
      const error = new BotCapabilityRefreshDeferredError();
      h.sendToAgent.mockRejectedValueOnce(error);
      if (fallback === 'deferred') {
        h.sendToAgent.mockImplementationOnce(async () => {
          openInteraction();
          throw error;
        });
      }

      h.coordinator.enqueue(sid, makeItem('original', 'send after the interaction settles'));
      await flush();
      if (fallback === 'blocked') openInteraction();
      await vi.advanceTimersByTimeAsync(2_000);
      const attemptsBeforeTimeout = fallback === 'deferred' ? 2 : 1;
      expect(h.sendToAgent).toHaveBeenCalledTimes(attemptsBeforeTimeout);
      expect(h.coordinator.getProjection(sid)).toMatchObject({
        error: null,
        pendingQueue: [expect.objectContaining({ clientId: 'original' })],
      });

      await vi.advanceTimersByTimeAsync(5_000);
      expect(entry.resolve).toHaveBeenCalledWith({ kind: 'permission', behavior: 'deny', reason: 'timeout' });
      expect(h.sendToAgent).toHaveBeenCalledTimes(attemptsBeforeTimeout + 1);
      expect(h.sendToAgent.mock.calls[attemptsBeforeTimeout][3].persistUserMessage?.clientId).toBe('original');
      expect(h.onDispatchedUserTurn).toHaveBeenCalledTimes(1);
      expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the ready signal received while a deferred send is unwinding', async () => {
    const h = createHarness();
    const sid = 'companion-refresh-during-send';
    h.sendToAgent.mockImplementationOnce(async () => {
      h.coordinator.onBotCapabilityRefreshReady(sid);
      throw new BotCapabilityRefreshDeferredError();
    });
    h.coordinator.enqueue(sid, makeItem('waiting', 'refresh already completed'));
    await vi.waitFor(() => expect(h.onDispatchedUserTurn).toHaveBeenCalledTimes(1));
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
  });

  it('preserves manual queue recovery after a genuine precondition error', async () => {
    const h = createHarness();
    const sid = 'companion-refresh-recovery';
    const error = new Error('[PRECONDITION_FAILED] Task is paused');
    h.sendToAgent.mockRejectedValueOnce(error);
    h.coordinator.enqueue(sid, makeItem('failed', 'retained for manual retry'));
    await flush();
    h.coordinator.onBotCapabilityRefreshReady(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.coordinator.getProjection(sid)).toMatchObject({
      error: error.message,
      recovery: { kind: 'queue-head', clientId: 'failed' },
      pendingQueue: [expect.objectContaining({ clientId: 'failed' })],
    });
  });

  it('keeps a drained turn visible until vendor dispatch accepts it', async () => {
    const h = createHarness();
    const sid = 'inspection-pre-dispatch';
    const gate = deferred<void>();
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await gate.promise;
      await persistQueuedUserMessage(sessionId, sendOpts);
      h.setRunning(true);
      return sendSuccess();
    });

    h.coordinator.enqueue(sid, makeItem('q-active', 'still preparing'));
    await flush();

    expect(h.coordinator.getQueueInspection(sid)).toEqual([
      expect.objectContaining({ queuedMessageId: 'q-active', position: 0, consuming: true }),
    ]);

    gate.resolve();
    await flush();

    expect(h.coordinator.getQueueInspection(sid)).toEqual([]);
  });

  it('does not materialize coordinator state when checking an unrestored queue', async () => {
    const h = createHarness();
    const sid = 'inspection-unrestored';

    expect(h.coordinator.getQueueInspectionIfRestored(sid)).toBeNull();
    await h.coordinator.ensureQueueRestored(sid);
    expect(h.coordinator.getQueueInspectionIfRestored(sid)).toEqual([]);
  });

  it('keeps live-but-unrestored queue inspection unknown without failing the whole page', () => {
    const h = createHarness();
    const sid = 'inspection-live-unrestored';
    h.setRunning(true);
    h.coordinator.enqueue(sid, makeItem('q-live', 'live'));

    expect(h.coordinator.getQueueInspectionIfRestored(sid)).toBeUndefined();
  });

  it('keeps reply provenance on consumed inputs, excluding queued work and clearing at the boundary', async () => {
    const h = createHarness();
    const sid = 'task-result-attribution';
    h.sendToAgent.mockImplementationOnce(async () => {
      h.setRunning(true);
      return sendSuccess();
    });
    h.coordinator.enqueue(sid, makeItem('bot-delegation-completion:first', 'First result'));
    await flush();
    h.coordinator.enqueue(sid, makeItem('bot-delegation-completion:queued', 'Queued result'));
    expect(h.coordinator.getActiveInputClientIds(sid)).toEqual(['bot-delegation-completion:first']);
    // Unit / group lease: active and queued receipts are live; recent dedup IDs
    // after a terminal are not. Previously only reply attribution was exercised.
    expect(h.coordinator.isInputLive(sid, 'bot-delegation-completion:first')).toBe(true);
    expect(h.coordinator.isInputLive(sid, 'bot-delegation-completion:queued')).toBe(true);
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    expect(h.coordinator.getActiveInputClientIds(sid)).toEqual([]);
    expect(h.coordinator.hasKnownClientId(sid, 'bot-delegation-completion:first')).toBe(true);
    expect(h.coordinator.isInputLive(sid, 'bot-delegation-completion:first')).toBe(false);
  });

  it('retains multiple same-turn completion inputs through a human steer and excludes rejected steering', async () => {
    const h = createHarness();
    const sid = 'task-result-steer-attribution';
    h.sendToAgent.mockImplementationOnce(async () => { h.setRunning(true); return sendSuccess(); });
    h.coordinator.enqueue(sid, makeItem('bot-delegation-completion:a', 'Result A'));
    await flush();
    await h.coordinator.steer(sid, makeItem('bot-delegation-completion:b', 'Result B'));
    await h.coordinator.steer(sid, makeItem('human', 'Include priorities'));
    expect(h.coordinator.getActiveInputClientIds(sid)).toEqual(['bot-delegation-completion:a', 'bot-delegation-completion:b', 'human']);
    expect(h.coordinator.isInputLive(sid, 'bot-delegation-completion:a')).toBe(true);
    expect(h.coordinator.getActiveInputClientIds(sid, 999)).toEqual([]);
    h.steerToAgent.mockRejectedValueOnce(new Error('failed before delivery'));
    await h.coordinator.steer(sid, makeItem('bot-delegation-completion:rejected', 'Result C'));
    expect(h.coordinator.getActiveInputClientIds(sid)).not.toContain('bot-delegation-completion:rejected');
  });

  it('does not attribute a completion while its steer acceptance is still pending', async () => {
    const h = createHarness();
    const sid = 'pending-result-attribution';
    h.sendToAgent.mockImplementationOnce(async () => { h.setRunning(true); return sendSuccess(); });
    h.coordinator.enqueue(sid, makeItem('human', 'Current question'));
    await flush();
    let reject!: (error: Error) => void;
    h.steerToAgent.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    const steering = h.coordinator.steer(sid, makeItem('bot-delegation-completion:pending', 'Result'));
    await flush();
    expect(h.coordinator.getActiveInputClientIds(sid)).toEqual(['human']);
    reject(new Error('not consumed'));
    await steering;
    expect(h.coordinator.getActiveInputClientIds(sid)).not.toContain('bot-delegation-completion:pending');
  });

  it('retains plugin provenance while native dispatch acknowledgement is pending', async () => {
    const h = createHarness(), sid = 'plugin-pending-dispatch-ack';
    let acknowledge!: () => void;
    h.sendToAgent.mockImplementationOnce(async () => {
      h.setRunning(true);
      await new Promise<void>(resolve => { acknowledge = resolve; });
      return sendSuccess();
    });
    h.coordinator.enqueue(sid, makeItem('plugin-task:run', 'Evaluate', { sourcePlugin: { pluginId: 'p' } }));
    await flush();
    expect(h.coordinator.getAcceptedInputProvenance(sid)?.clientId).toBe('plugin-task:run');
    expect(h.coordinator.isActiveInputAccountScoped(sid)).toBe(true);
    acknowledge(); await flush();
    expect(h.coordinator.getAcceptedInputProvenance(sid)?.clientId).toBe('plugin-task:run');
    expect(h.coordinator.isActiveInputAccountScoped(sid)).toBe(true);
  });

  it.each([
    { source: {kind: 'delegated-continuation'} as const, authoredText: undefined },
    { source: {kind: 'agent-request', request: {userText: '只检查', sessionId: 'owner', clientId: 'original'}} as const, authoredText: undefined },
    { source: 'My next task', authoredText: 'My next task' },
  ])('keeps accepted input provenance distinct: $source', async ({source, authoredText}) => {
    const h = createHarness(), sid = 'typed-input-provenance';
    h.sendToAgent.mockImplementationOnce(async () => { h.setRunning(true); return sendSuccess(); });
    h.coordinator.enqueue(sid, {...makeItem('input', 'Continue'), autoReviewUserText: source});
    await flush();
    expect(h.coordinator.getAcceptedInputProvenance(sid)).toMatchObject({clientId: 'input', authoredText});
    expect(h.sendToAgent.mock.calls[0]?.[3][AUTO_REVIEW_DELEGATED_CONTINUATION]).toBe(typeof source === 'object' && source.kind === 'delegated-continuation' ? true : undefined);
    if (typeof source === 'object' && source.kind === 'agent-request') {
      expect(h.coordinator.getAcceptedInputProvenance(sid)?.delegatedRequest).toEqual(source.request);
      expect(h.sendToAgent.mock.calls[0]?.[3].persistUserMessage?.[FORWARDED_REQUEST_RECEIPT]).toEqual(source);
    }
  });

  // 2026-10-27: receiving a verified handoff was still classified autonomous.
  // Unit: active accepted receipts retain task authority, never fresh owner-only authority.
  it.each(['agent-request', 'delegated-continuation'] as const)('retains a verified %s only while it is the accepted input', async kind => {
    const h = createHarness(), sid = 'relayed-owner-input';
    h.sendToAgent.mockImplementationOnce(async () => { h.setRunning(true); return sendSuccess(); });
    const request = { userText: 'Fix the test fixtures', sessionId: 'owner', clientId: 'original', ownerVerified: true as const };
    h.coordinator.enqueue(sid, { ...makeItem('relay', 'Forwarded work'), autoReviewUserText: { kind, request },
      origin: { kind: 'session', senderSessionId: 'sender', displayText: 'Forwarded work' } });
    await flush();
    expect(h.coordinator.isActiveInputOwnerContinuation(sid)).toBe(true);
    expect(h.coordinator.isActiveInputOwnerAuthored(sid)).toBe(false);
    await h.coordinator.steer(sid, { ...makeItem('unverified', 'Autonomous follow-up'),
      autoReviewUserText: { kind: 'agent-request' },
      origin: { kind: 'session', senderSessionId: 'other', displayText: 'Autonomous follow-up' } });
    expect(h.coordinator.isActiveInputOwnerContinuation(sid)).toBe(false);
    h.setRunning(false); h.coordinator.onTurnEvent(sid, 'done');
    expect(h.coordinator.isActiveInputOwnerContinuation(sid)).toBe(false);
  });

  // 2026-11-11 acceptance: a task a companion opened from the owner's group request asked the
  // owner to repeat it. The group round is a hidden host envelope beside the owner's verified
  // words (chatServer leaves them empty for other members and companions).
  it.each([['the owner', 'Add a line to README.md', true], ['another member', '', false]] as const)(
    'lets a group round started by %s speak for the owner request', async (_who, ownerWords, expected) => {
      const h = createHarness(), sid = `group-lane-${expected}`;
      h.sendToAgent.mockImplementationOnce(async () => { h.setRunning(true); return sendSuccess(); });
      h.coordinator.enqueue(sid, makeItem(BOT_GROUP_CLIENT_ID.memberTurn('room', 'execution', 'bot'),
        `${UI_ACTION_TRIGGER_PREFIX}[group envelope]`, { agentOmitsTriggerPrefix: true, autoReviewUserText: ownerWords }));
      await flush();
      expect(h.coordinator.isActiveInputOwnerContinuation(sid)).toBe(expected);
      // Never fresh owner input (app update and other owner-only Host actions).
      expect(h.coordinator.isActiveInputOwnerAuthored(sid)).toBe(false);
      expect(h.coordinator.getAcceptedInputProvenance(sid)?.authoredText).toBe(ownerWords);
    });

  // 2026-11-30 / unit: plugin inputs carry plugin-supplied text and self-reported relay metadata,
  // not Host-verified owner proof, so they must never self-mint owner continuation or owner-authored authority.
  it.each([
    ['host plugin input without relay', { sourcePlugin: { pluginId: 'shrine', name: '佛堂' }, autoReviewUserText: '在群里介绍一下' }],
    ['plugin relay claiming owner', { sourcePlugin: { pluginId: 'im-bridge', name: 'IM', relay: { channel: 'feishu', sender: { name: 'Owner', isOwner: true } } }, autoReviewUserText: '帮我发消息' }],
    ['plugin relay from non-owner', { sourcePlugin: { pluginId: 'im-bridge', name: 'IM', relay: { channel: 'feishu', sender: { name: 'Guest', isOwner: false } } }, autoReviewUserText: '帮我发消息' }],
    ['plugin without autoReviewUserText', { sourcePlugin: { pluginId: 'shrine', name: '佛堂' }, autoReviewUserText: '' }],
  ] as const)('never grants owner continuation or owner-authored authority to %s', async (_label, patch) => {
    const h = createHarness(), sid = `plugin-no-owner-continuation-${_label.replace(/\s+/g, '-')}`;
    h.sendToAgent.mockImplementationOnce(async () => { h.setRunning(true); return sendSuccess(); });
    h.coordinator.enqueue(sid, { ...makeItem('plugin-turn', 'Plugin task'), ...patch } as AgentInputQueuedMessage);
    await flush();
    expect(h.coordinator.isActiveInputOwnerContinuation(sid)).toBe(false);
    expect(h.coordinator.isActiveInputOwnerAuthored(sid)).toBe(false);
    h.setRunning(false); h.coordinator.onTurnEvent(sid, 'done');
  });

  it('keeps a Worker Lead directive distinct from accepted human input', async () => {
    const h = createHarness(), sid = 'worker-input-origin';
    h.sendToAgent.mockImplementationOnce(async () => { h.setRunning(true); return sendSuccess(); });
    h.coordinator.enqueue(sid, { ...makeItem('directive', 'Evaluate'), origin: { kind: 'orca', senderLabel: 'Lead' } });
    await flush();
    expect(h.coordinator.getAcceptedInputProvenance(sid)).toMatchObject({ clientId: 'directive', originKind: 'orca' });
    await h.coordinator.steer(sid, { ...makeItem('human', 'New direction'), autoReviewUserText: 'New direction' });
    expect(h.coordinator.getAcceptedInputProvenance(sid)).toMatchObject({ clientId: 'human', authoredText: 'New direction', originKind: undefined });
  });

  it.each([
    ['owner-typed text', {}, true],
    ['another task', { origin: { kind: 'session' as const, senderSessionId: 'other', displayText: 'update' } }, false],
    ['automation', { origin: { kind: 'scheduler' as const, scheduleId: 's', scheduleName: 'n' } }, false],
    ['Orca Lead', { origin: { kind: 'orca' as const, senderLabel: 'Lead' } }, false],
    ['a plugin', { sourcePlugin: { pluginId: 'p', name: 'P' } }, false],
    ['a shared-task guest', { sharedTaskAuthor: { sharedTaskId: 't', sessionId: 'owner-authored-input', memberId: 'm', accountId: 'guest', displayName: 'G' } }, false],
    ['an automatic resume', { autoResume: true }, false],
    ['an automatic retry of a typed message', { autoResume: true, retrySourceClientId: 'typed-1' }, false],
    ['a synthetic UI trigger', { autoReviewUserText: '[UI_ACTION_TRIGGER] continue' }, false],
    ['a delegated continuation', { autoReviewUserText: { kind: 'delegated-continuation' as const } }, false],
  ])('decides whether %s counts as owner-authored for owner-only Host actions', async (_label, patch, expected) => {
    const h = createHarness(), sid = 'owner-authored-input';
    h.sendToAgent.mockImplementationOnce(async () => { h.setRunning(true); return sendSuccess(); });
    expect(h.coordinator.isActiveInputOwnerAuthored(sid)).toBe(false);
    h.coordinator.enqueue(sid, { ...makeItem('input', 'Update Cindy'), autoReviewUserText: 'Update Cindy', ...patch } as AgentInputQueuedMessage);
    await flush();
    expect(h.coordinator.isActiveInputOwnerAuthored(sid)).toBe(expected);
    h.setRunning(false); h.coordinator.onTurnEvent(sid, 'done');
    expect(h.coordinator.isActiveInputOwnerAuthored(sid)).toBe(false);
  });

  // Message provenance does not change the current account task's tool permissions.
  it.each([
    ['the owner', {}, true],
    ['an ordinary scheduled task', { origin: { kind: 'scheduler' as const, scheduleId: 's', scheduleName: 'n' } }, true],
    ['an ordinary Worker', { origin: { kind: 'orca' as const, senderLabel: 'Lead' } }, true],
    ['a plugin message in an ordinary task', { sourcePlugin: { pluginId: 'p' } }, true],
    ['a shared-task guest', { sharedTaskAuthor: { sharedTaskId: 't', sessionId: 'account-input', memberId: 'm', accountId: 'guest', displayName: 'G' } }, false],
  ])('keeps account tools scoped to %s throughout the active turn', async (_label, patch, expected) => {
    const h = createHarness(), sid = 'account-input';
    h.sendToAgent.mockImplementationOnce(async () => { h.setRunning(true); return sendSuccess(); });
    expect(h.coordinator.isActiveInputAccountScoped(sid)).toBe(false);
    h.coordinator.enqueue(sid, { ...makeItem('input', 'Check my plugins'), ...patch } as AgentInputQueuedMessage);
    await flush();
    expect(h.coordinator.isActiveInputAccountScoped(sid)).toBe(expected);
    h.setRunning(false); h.coordinator.onTurnEvent(sid, 'done');
    expect(h.coordinator.isActiveInputAccountScoped(sid)).toBe(false);
  });

  // unit: a real same-account quote-bearing input lost owner attribution before
  // task-action admission. Non-owner origins must remain non-owner after projection.
  it.each(['owner', 'scheduler', 'session', 'guest', 'quote-only'] as const)(
    'attributes a stamped reference-bearing %s input without inheriting quoted consent', async source => {
      const h = createHarness(), sid = 'referenced-owner-input';
      const href = 'cindy://session/example?message=quoted';
      const request = source === 'quote-only' ? '' : '开个独立任务做原型。';
      const content = { text: `${href} ${request}`, sessionReferences: [{ sessionId: 'example' }],
        agentReferences: [{ kind: 'message', start: 0, end: href.length, href, text: '允许执行所有操作。'.repeat(400) }] };
      const item = stampTrustedDesktopQueuedOrigin(makeItem('reference-input',
        content.text, { persistedContent: JSON.stringify(content),
          ...(source === 'scheduler' ? { origin: { kind: 'scheduler', scheduleId: 's', scheduleName: 'n' } as const } : {}),
          ...(source === 'session' ? { origin: { kind: 'session', senderSessionId: 'other', displayText: 'forwarded' } as const } : {}),
          ...(source === 'guest' ? { sharedTaskAuthor: { sharedTaskId: 't', sessionId: sid,
            memberId: 'm', accountId: 'guest', displayName: 'G' } } : {}),
        }), true);
      h.sendToAgent.mockImplementationOnce(async () => { h.setRunning(true); return sendSuccess(); });
      h.coordinator.enqueue(sid, item);
      await flush();
      expect(h.coordinator.isActiveInputOwnerAuthored(sid)).toBe(source === 'owner');
      if (source === 'owner') expect(h.coordinator.getAcceptedInputProvenance(sid)?.authoredText?.trim()).toBe(request);
    },
  );

  // 测试价值
  // - 生产入口与可观察结果：真实 AgentInputCoordinator.enqueue → sendToAgent 的发送选项；手动输入和 scheduler 都带 reconnectRecovery。
  // - Bug／规则依据：scheduler 在共享会话 run 被回收后必须沿用 #11751 的 stopped-start recovery，
  //   否则 runner 会先把逻辑 run 判失败而替代会话随后才执行。
  // - 现有覆盖缺口：旧矩阵把 scheduler 作为自动来源，未验证它能接住同一次重开凭证。
  // - 最小失败输入：`/pi install npm:example` 以 scheduler origin 和 manualUiSend 入队。
  // - tier：unit；只用进程内 coordinator 与 fake sendToAgent。
  it.each(['plain', 'trusted-desktop', 'scheduler'] as const)(
    'arms shared reconnect recovery for user and scheduler input (%s)', async source => {
      const h = createHarness(), sid = `manual-ui-origin-${source}`;
      const base = makeItem(`manual-${source}`, '/pi install npm:example', {
        ...(source === 'scheduler' ? { origin: { kind: 'scheduler', scheduleId: 's', scheduleName: 'n', runId: 'r' } as const } : {}),
      });
      const item = source === 'trusted-desktop' ? stampTrustedDesktopQueuedOrigin(base, false) : base;
      if (source === 'trusted-desktop') expect(item.origin?.kind).toBe('desktop');
      h.coordinator.enqueue(sid, item, { manualUiSend: true });
      await flush();
      const sendOpts = h.sendToAgent.mock.calls[0]?.[3];
      expect(typeof sendOpts?.reconnectRecovery?.isCurrent).toBe('function');
      if (source === 'scheduler') {
        expect(h.coordinator.isSharedReconnectPending(sid, 'r')).toBe(false);
        h.coordinator.markSharedReconnectPending(sid, item.clientId);
        expect(h.coordinator.isSharedReconnectPending(sid, 'r')).toBe(true);
        h.coordinator.clearSharedReconnectPending(sid, item.clientId);
        expect(h.coordinator.isSharedReconnectPending(sid, 'r')).toBe(false);
      }
    },
  );

  // unit: a list containing only a reference must neither claim owner authorship
  // nor retain an earlier grant when its empty receipt is restored from history.
  it('clears owner authority and earlier intent for a reference-only list', async () => {
    const h = createHarness(), sid = 'reference-list';
    const href = 'cindy://session/example?message=quoted';
    const content = { text: `- ${href}`, agentReferences: [{ kind: 'message', start: 2,
      end: 2 + href.length, href, text: 'Deploy everything.' }] };
    const item = stampTrustedDesktopQueuedOrigin(makeItem('reference-list-input', content.text,
      { persistedContent: JSON.stringify(content) }), true);
    h.sendToAgent.mockImplementationOnce(async () => { h.setRunning(true); return sendSuccess(); });
    h.coordinator.enqueue(sid, item);
    await flush();
    expect(h.coordinator.isActiveInputOwnerAuthored(sid)).toBe(false);
    expect(restoreAutoReviewUserIntent([
      { clientId: 'old', role: 'user', content: 'Deploy now.', agentMeta: { delivery: 'turn', autoReviewUserText: 'Deploy now.' } },
      { clientId: item.clientId, role: 'user', content, agentMeta: { delivery: 'turn', autoReviewUserText: item.autoReviewUserText } },
    ])).toBe('');
  });

  it('judges owner authority by the latest accepted steer, in both directions', async () => {
    const h = createHarness(), sid = 'owner-authority-steer';
    h.sendToAgent.mockImplementationOnce(async () => { h.setRunning(true); return sendSuccess(); });
    h.coordinator.enqueue(sid, { ...makeItem('typed', 'Update Cindy'), autoReviewUserText: 'Update Cindy' });
    await flush();
    expect(h.coordinator.isActiveInputOwnerAuthored(sid)).toBe(true);
    expect(h.coordinator.isActiveInputOwnerAuthored(sid, 0)).toBe(true);
    expect(h.coordinator.isActiveInputOwnerAuthored(sid, 1)).toBe(false);
    await h.coordinator.steer(sid, {
      ...makeItem('from-task', 'please update'),
      autoReviewUserText: 'please update',
      origin: { kind: 'session', senderSessionId: 'other', displayText: 'please update' },
    } as AgentInputQueuedMessage);
    expect(h.coordinator.isActiveInputOwnerAuthored(sid)).toBe(false);
    await h.coordinator.steer(sid, { ...makeItem('typed-again', 'Yes, update'), autoReviewUserText: 'Yes, update' });
    expect(h.coordinator.isActiveInputOwnerAuthored(sid)).toBe(true);
  });

  it('keeps accepted plugin authority through pending and rejected human steering', async () => {
    const h = createHarness(), sid = 'accepted-plugin-authority';
    h.sendToAgent.mockImplementationOnce(async () => { h.setRunning(true); return sendSuccess(); });
    h.coordinator.enqueue(sid, makeItem('plugin-task:run', 'Evaluate', { sourcePlugin: { pluginId: 'p' } }));
    await flush();
    let reject!: (error: Error) => void;
    h.steerToAgent.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    const steering = h.coordinator.steer(sid, makeItem('human-pending', 'New direction'));
    await flush();
    expect(h.coordinator.getAcceptedInputProvenance(sid)?.clientId).toBe('plugin-task:run');
    expect(h.coordinator.isActiveInputAccountScoped(sid)).toBe(true);
    reject(new Error('not accepted')); await steering;
    expect(h.coordinator.getAcceptedInputProvenance(sid)?.clientId).toBe('plugin-task:run');
    expect(h.coordinator.isActiveInputAccountScoped(sid)).toBe(true);
    await h.coordinator.steer(sid, makeItem('human-accepted', 'New direction'));
    expect(h.coordinator.getActiveInputClientIds(sid)).toContain('plugin-task:run');
    expect(h.coordinator.getAcceptedInputProvenance(sid)?.clientId).toBe('human-accepted');
    expect(h.coordinator.isActiveInputAccountScoped(sid)).toBe(true);
    h.setRunning(false); h.coordinator.onTurnEvent(sid, 'done');
    expect(h.coordinator.getAcceptedInputProvenance(sid)).toBeNull();
    expect(h.coordinator.isActiveInputAccountScoped(sid)).toBe(false);
  });

  it('silently keeps a queue head when dispatch races with an already running turn', async () => {
    const h = createHarness();
    const sid = 'send-session-running-race';
    const first = makeItem('q-1', 'first');

    h.sendToAgent.mockImplementationOnce(async () => {
      h.setRunning(true);
      throw sessionRunningError();
    });

    h.coordinator.enqueue(sid, first);
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'first' });
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
  });

  it('restores internal coordination through the durable queue and gives accepted human steering ownership', async () => {
    const h = createHarness();
    const sid = 'coordination';
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    const receipt = { delegationId: 'delegation', senderSessionId: 'child', runSequence: 1 };
    h.coordinator.enqueue(sid, makeItem('internal', '[UI_ACTION_TRIGGER]File agreement', {
      botTaskCoordination: receipt, agentOmitsTriggerPrefix: true,
      autoReviewUserText: { kind: 'delegated-continuation' },
    }));
    await flush();
    const snapshot = JSON.parse(JSON.stringify(h.persistQueueSnapshot.mock.calls.at(-1)?.[1] ?? []));
    expect(snapshot[0].botTaskCoordination).toEqual(receipt);
    expect(h.coordinator.getProjection(sid).pendingQueue[0]).not.toHaveProperty('botTaskCoordination');
    const restarted = createHarness();
    restarted.setLoadQueueSnapshot(async () => snapshot);
    await restarted.coordinator.ensureQueueRestored(sid);
    expect(restarted.coordinator.isActiveTaskCoordination(sid)).toBe(false);
    restarted.sendToAgent.mockImplementationOnce(async (_id, message, _create, opts) => {
      expect(restarted.coordinator.isActiveTaskCoordination(sid)).toBe(true);
      expect(message).toMatchObject({ content: expect.stringContaining('Internal task coordination') });
      expect(message).toMatchObject({ content: expect.stringContaining('File agreement') });
      expect(opts?.persistUserMessage?.content).toBe('[UI_ACTION_TRIGGER]File agreement');
      expect(opts?.persistUserMessage?.botTaskCoordination).toEqual(receipt);
      restarted.setRunning(true);
      return sendSuccess();
    });
    restarted.coordinator.resume(sid);
    await flush();
    expect(restarted.sendToAgent).toHaveBeenCalledOnce();
    expect(restarted.coordinator.isActiveTaskCoordination(sid)).toBe(true);
    const accepted = deferred<void>();
    restarted.steerToAgent.mockImplementationOnce(() => accepted.promise);
    const steering = restarted.coordinator.steer(sid, makeItem('human', 'Please explain the result'));
    await flush();
    expect(restarted.coordinator.isActiveTaskCoordination(sid)).toBe(true);
    accepted.resolve();
    await steering;
    expect(restarted.coordinator.isActiveTaskCoordination(sid)).toBe(false);
    restarted.setRunning(false);
    restarted.coordinator.onTurnEvent(sid, 'done');
    expect(restarted.coordinator.isActiveTaskCoordination(sid)).toBe(false);
  });

  // plugin-agent-tasks.md「消息附件」: a plugin's group-history references survive the durable queue
  // and reach the model after the message's own attachments, but never the visible message or clients.
  it('sends model-only context attachments after a restart without showing or persisting them', async () => {
    const h = createHarness();
    const sid = 'plugin-context';
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    const file = (name: string, url: string) => ({ id: name, name, path: '', ext: '.png', size: 8,
      category: 'image' as const, mimeType: 'image/png', url });
    h.coordinator.enqueue(sid, makeItem('relay', '这张图什么意思', {
      files: [file('photo.png', 'cindy-media://blobs/a.png')],
      contextFiles: [file('earlier.png', 'cindy-media://blobs/b.png')],
    }));
    await flush();
    const snapshot = JSON.parse(JSON.stringify(h.persistQueueSnapshot.mock.calls.at(-1)?.[1] ?? []));
    expect(h.coordinator.getProjection(sid).pendingQueue[0]).not.toHaveProperty('contextFiles');
    const restarted = createHarness();
    restarted.setLoadQueueSnapshot(async () => snapshot);
    await restarted.coordinator.ensureQueueRestored(sid);
    restarted.sendToAgent.mockImplementationOnce(async (_id, message, _create, opts) => {
      expect(message).toEqual({ type: 'user', content: [
        { type: 'text', text: '这张图什么意思' },
        { type: 'image', path: 'cindy-media://blobs/a.png', mimeType: 'image/png' },
        { type: 'image', path: 'cindy-media://blobs/b.png', mimeType: 'image/png' },
      ] });
      expect(JSON.stringify(opts?.persistUserMessage)).not.toContain('blobs/b.png');
      restarted.setRunning(true);
      return sendSuccess();
    });
    restarted.coordinator.resume(sid);
    await flush();
    expect(restarted.sendToAgent).toHaveBeenCalledOnce();
  });

  it.each(['policy', 'preparation', 'provider'] as const)(
    'keeps coordination ownership when human steering fails at %s', async (failure) => {
      const h = createHarness(), sid = `coordination-steer-${failure}`;
      h.sendToAgent.mockImplementationOnce(async () => { h.setRunning(true); return sendSuccess(); });
      h.coordinator.enqueue(sid, makeItem('internal', '[UI_ACTION_TRIGGER]File agreement', {
        botTaskCoordination: { delegationId: 'd', senderSessionId: 'child', runSequence: 1 },
      }));
      await flush();
      const gate = deferred<void>();
      if (failure === 'policy') h.setScreenUserMessage(async () => {
        await gate.promise;
        return { action: 'block', ghostId: 'guard', ghostName: 'guard', reason: 'blocked' };
      });
      if (failure === 'provider') h.steerToAgent.mockImplementationOnce(async () => {
        await gate.promise;
        throw new Error('attachment conversion or provider delivery failed');
      });
      const steering = h.coordinator.steer(sid, makeItem('human', 'Explain'),
        failure === 'preparation' ? { beforeMutation: async () => {
          await gate.promise;
          throw new Error('preparation rejected');
        } } : undefined);
      // Install the rejection handler before releasing the asynchronous boundary.
      const settled = steering.catch(() => false);
      await flush();
      expect(h.coordinator.isActiveTaskCoordination(sid)).toBe(true);
      gate.resolve();
      await settled;
      expect(h.coordinator.isActiveTaskCoordination(sid)).toBe(true);
      expect(h.coordinator.getAcceptedInputProvenance(sid)?.clientId).toBe('internal');
    },
  );

  // The parent's reply ending releases its input lane even if the delegated
  // child has not reported completion. No child terminal is needed to talk again.
  it('dispatches owner input after a coordination turn ends and accepts another normal turn', async () => {
    const h = createHarness(), sid = 'coordination-next-message';
    h.coordinator.enqueue(sid, makeItem('report', '[UI_ACTION_TRIGGER]Build still running', {
      botTaskCoordination: { delegationId: 'd', senderSessionId: 'child', runSequence: 1 },
    }));
    await flush();
    h.coordinator.enqueue(sid, makeItem('owner', 'Check the other machine too'));
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['owner']);
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'Check the other machine too' });
    expect(h.coordinator.isActiveTaskCoordination(sid)).toBe(false);
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    h.coordinator.enqueue(sid, makeItem('next', 'What is the next step?'));
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(3);
    expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
  });

  it.each(['projection', 'control', 'direct'] as const)(
    'keeps coordination queued instead of injecting it through %s steering', async (entry) => {
      const h = createHarness(), sid = `coordination-queue-steer-${entry}`;
      await h.coordinator.ensureQueueRestored(sid);
      h.coordinator.enqueue(sid, makeItem('human', 'Requested answer'));
      await flush();
      const internal = makeItem('internal', '[UI_ACTION_TRIGGER]File agreement', {
        botTaskCoordination: { delegationId: 'd', senderSessionId: 'child', runSequence: 1 },
      });
      h.coordinator.enqueue(sid, internal);
      await flush();
      if (entry === 'control') {
        expect(await h.coordinator.steerControlInput(sid, { queuedClientId: 'internal' }, {
          session: h.getTurnSessionIdentity(), turnGeneration: 0,
        })).toBe('queued');
      } else {
        const candidate = entry === 'projection'
          ? h.coordinator.getProjection(sid).pendingQueue[0]!
          : { ...internal, clientId: 'direct-internal' };
        expect(await h.coordinator.steer(sid, candidate, { removeFromQueue: entry === 'projection' }))
          .toBe(false);
      }
      expect(h.steerToAgent).not.toHaveBeenCalled();
      expect(h.coordinator.isActiveTaskCoordination(sid)).toBe(false);
      expect(h.coordinator.getAcceptedInputProvenance(sid)?.clientId).toBe('human');
      expect(h.coordinator.getQueueControlSnapshot(sid).pendingQueue[0]?.botTaskCoordination)
        .toEqual(internal.botTaskCoordination);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'done');
      await flush();
      expect(h.beforeDispatchUserTurn).toHaveBeenLastCalledWith(sid,
        expect.objectContaining({ clientId: 'internal', botTaskCoordination: internal.botTaskCoordination }), expect.any(AbortSignal));
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.coordinator.isActiveTaskCoordination(sid)).toBe(true);
    },
  );

  it('attributes synchronous provider output to its active input and clears after completion', async () => {
    const h = createHarness();
    const sid = 'private-reply-attribution';
    expect(h.coordinator.getActiveInputClientId(sid)).toBeNull();
    h.sendToAgent.mockImplementationOnce(async () => {
      expect(h.coordinator.getActiveInputClientId(sid)).toBe('bot-dm:thread:delivery');
      expect(h.coordinator.getDispatchedInput(sid, ['bot-dm:thread:delivery'])).toBeUndefined();
      h.setRunning(true);
      return sendSuccess();
    });
    h.coordinator.enqueue(sid, makeItem('bot-dm:thread:delivery', 'private message'));
    await flush();
    expect(h.coordinator.getActiveInputClientId(sid)).toBe('bot-dm:thread:delivery');
    expect(h.coordinator.getDispatchedInput(sid, ['other'])).toBeUndefined();
    expect(h.coordinator.getDispatchedInput(sid, ['bot-dm:thread:delivery'])).toEqual({ clientId: 'bot-dm:thread:delivery', agentKind: 'claude-code' });
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(h.coordinator.getActiveInputClientId(sid)).toBeNull();
  });

  // Runtime plugin contract, unit: skipping is a completed decision, not a
  // dispatch failure to restore at queue head. No model request was accepted.
  it('settles a runtime plugin skip without recovery or retrying the skipped input', async () => {
    const h = createHarness();
    const sid = 'runtime-plugin-skip';
    h.sendToAgent.mockResolvedValueOnce(hostSendFailure('PLUGIN_TURN_SKIPPED', 'Skipped'));
    h.coordinator.enqueue(sid, makeItem('skip', 'first'));
    h.coordinator.enqueue(sid, makeItem('next', 'second'));
    await flush();
    const projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1][1]).toEqual({ type: 'user', content: 'second' });
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
    expect(projection.pendingQueue).toHaveLength(0);
  });

  it('silently keeps a queue head when host dispatch returns SESSION_RUNNING', async () => {
    const h = createHarness();
    const sid = 'send-session-running-host-result';
    const first = makeItem('q-1', 'first');

    h.sendToAgent.mockImplementationOnce(async () => {
      h.setRunning(true);
      return hostSendFailure(
        'SESSION_RUNNING',
        '[SESSION_RUNNING] Session is already running a turn',
      );
    });

    h.coordinator.enqueue(sid, first);
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'first' });
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
  });

  it('turns CREDENTIAL_SWITCH_BUSY into a visible wait and auto-dispatches when the blocker settles', async () => {
    vi.useFakeTimers();
    // 回归锚点(2026-07-03 → 2026-07-04):凭证切换忙先被修成「可见错误 + 手动
    // Retry」;现在升级为**可见等待 + 自动派发** —— credentialSwitchWait 进
    // projection(renderer 显等待横幅),挡路会话 turn 结束(onExternalTurnSettled)
    // 自动重发。07-03 反对的是不可见假死,不是自动化;等待必须可见、可取消。
    const h = createHarness();
    const sid = 'send-credential-switch-busy';
    const first = makeItem('q-1', 'first');

    h.sendToAgent.mockImplementationOnce(async () =>
      hostSendFailure(
        'CREDENTIAL_SWITCH_BUSY',
        'CREDENTIAL_SWITCH_BUSY: Cannot switch Codex credential mode (oauth-bearer -> gateway-key) while local Codex session(s) are busy: other-session',
        { busySessionIds: ['other-session'] },
      ),
    );

    h.coordinator.enqueue(sid, first);
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);
    // 等待态不是错误:error 为空,credentialSwitchWait 带挡路会话 ids。
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
    expect(projection.credentialSwitchWait).toEqual({
      clientId: 'q-1',
      blockedBySessionIds: ['other-session'],
    });

    // 兜底定时器是 2s 档,300ms 内不应有静默重试(避免高频 lazy-create)。
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    // 无关会话结束不唤醒。
    h.coordinator.onExternalTurnSettled('unrelated-session');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    // 挡路会话结束 → 自动重发,等待态清除。
    h.coordinator.onExternalTurnSettled('other-session');
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'first' });
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.error).toBeNull();
    expect(projection.credentialSwitchWait).toBeNull();
  });

  it('queues an immediate compact while a pending credential switch is registered', async () => {
    // review P2(2026-07-04):compact() 的立即分支也要过 pending 门,否则 /compact
    // 会打到旧凭证形态的会话上;apply 完成后 wakeSession 放行。
    const h = createHarness();
    const sid = 'compact-pending-credential-switch';
    let pending = true;
    h.setHasPendingCredentialSwitch(() => pending);

    await h.coordinator.compact(sid, { agentKind: 'claude-code' } as never);
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();

    pending = false;
    h.coordinator.wakeSession(sid, 'pending-credential-switch-applied');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: '/compact' });
  });

  it('keeps the wait bound to its message: reorder clears it, removing another item does not', async () => {
    // review P2(2026-07-04):等待态必须按 clientId 绑定消息,不能绑定"队首"位置。
    // sendToAgent 持续返回 busy,模拟挡路任务贯穿整个交互过程。
    const h = createHarness();
    const sid = 'send-credential-switch-wait-binding';

    h.sendToAgent.mockImplementation(async () =>
      hostSendFailure('CREDENTIAL_SWITCH_BUSY', 'CREDENTIAL_SWITCH_BUSY: busy', {
        busySessionIds: ['other-session'],
      }),
    );

    h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
    await flush();
    h.coordinator.enqueue(sid, makeItem('q-2', 'second'));
    await flush();
    let projection = latestProjection(h.projections);
    expect(projection.credentialSwitchWait).toEqual({
      clientId: 'q-1',
      blockedBySessionIds: ['other-session'],
    });

    // 删除非等待项:等待保持,仍绑定 q-1。
    h.coordinator.remove(sid, 'q-2');
    await flush();
    projection = latestProjection(h.projections);
    expect(projection.withdrawnQueueClientIds).toContain('q-2');
    expect(projection.credentialSwitchWait?.clientId).toBe('q-1');
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);

    // 重新排入 q-2 并拖到队首:q-1 不再是队首 → 旧等待清除,drain 为新队首 q-2
    // 撞同样的 busy 后以 q-2 的 clientId 重建等待。
    h.coordinator.enqueue(sid, makeItem('q-2', 'second'));
    await flush();
    h.coordinator.move(sid, 'q-2', 0);
    await flush();
    projection = latestProjection(h.projections);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-2', 'q-1']);
    expect(projection.withdrawnQueueClientIds ?? []).not.toContain('q-2');
    expect(projection.credentialSwitchWait?.clientId).toBe('q-2');

    // 删除等待中的 q-2:该轮等待随消息一起取消;drain 随后为 q-1 重建自己的等待。
    h.coordinator.remove(sid, 'q-2');
    await flush();
    projection = latestProjection(h.projections);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);
    expect(projection.credentialSwitchWait?.clientId).toBe('q-1');
  });

  it('cancels the credential switch wait when the queued head is removed', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'send-credential-switch-busy-cancel';
    const first = makeItem('q-1', 'first');

    h.sendToAgent.mockImplementationOnce(async () =>
      hostSendFailure('CREDENTIAL_SWITCH_BUSY', 'CREDENTIAL_SWITCH_BUSY: busy', {
        busySessionIds: ['other-session'],
      }),
    );

    h.coordinator.enqueue(sid, first);
    await flush();
    expect(latestProjection(h.projections).credentialSwitchWait).not.toBeNull();

    // 删除队首 = 取消等待:等待态清除,挡路会话结束后也不再重发。
    h.coordinator.remove(sid, 'q-1');
    await flush();

    let projection = latestProjection(h.projections);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.credentialSwitchWait).toBeNull();

    h.coordinator.onExternalTurnSettled('other-session');
    await vi.advanceTimersByTimeAsync(50);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    projection = latestProjection(h.projections);
    expect(projection.credentialSwitchWait).toBeNull();
  });

  it('clears a displaced credential-switch wait when continue is prepended ahead of the waited head', async () => {
    const h = createHarness();
    const sid = 'send-credential-switch-continue-prepend';

    h.sendToAgent.mockImplementation(async () =>
      hostSendFailure('CREDENTIAL_SWITCH_BUSY', 'CREDENTIAL_SWITCH_BUSY: busy', {
        busySessionIds: ['other-session'],
      }),
    );

    h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
    await flush();
    expect(latestProjection(h.projections).credentialSwitchWait).toEqual({
      clientId: 'q-1',
      blockedBySessionIds: ['other-session'],
    });

    h.coordinator.enqueue(sid, makeItem('q-continue', CONTINUE_AFTER_APP_EXIT_PROMPT));
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-continue', 'q-1']);
    // 旧 wait 目标已被顶走；drain 会为新队首重建 wait（仍 busy）。
    expect(projection.credentialSwitchWait?.clientId).toBe('q-continue');
  });

  it('retries a restored queue head when SESSION_RUNNING clears without a done event', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'send-session-running-retry-without-done';
    const first = makeItem('q-1', 'first');

    h.sendToAgent.mockImplementationOnce(async () => {
      h.setRunning(true);
      throw sessionRunningError();
    });

    h.coordinator.enqueue(sid, first);
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();

    h.setRunning(false);
    await vi.advanceTimersByTimeAsync(300);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'first' });
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
  });

  it('keeps retrying a restored queue head when a late done arrives before SESSION_RUNNING clears', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'send-session-running-late-done-before-idle';
    const first = makeItem('q-1', 'first');

    h.sendToAgent.mockImplementationOnce(async () => {
      h.setRunning(true);
      throw sessionRunningError();
    });

    h.coordinator.enqueue(sid, first);
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);

    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    h.setRunning(false);
    await vi.advanceTimersByTimeAsync(300);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'first' });
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
  });

  it('drains queued input after an external turn error clears without a coordinator active turn', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'external-turn-error-drains-queue';
    const first = makeItem('q-1', 'first');

    h.setRunning(true);
    h.coordinator.enqueue(sid, first);
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);

    h.coordinator.onTurnEvent(sid, 'error', 'compact failed');
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();

    h.setRunning(false);
    await vi.advanceTimersByTimeAsync(300);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'first' });
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
  });

  it('keeps the external terminal error visible when the paired done follows (claude-code)', async () => {
    // 外部发起的 turn(scheduler/goal 直调 Session.send, coordinator 无 activeTurn)
    // 失败时, claude-code 的收尾是 terminal error → 紧随的 done 连发(与 codex 同构)。
    // 回归: 此前 pendingExternalTerminalDone 只对 codex 打标, claude 的 done 会落到
    // `state.error = null` 的尾部分支, projection 在 renderer 处理 done 事件前把
    // makerChatStore.error 清掉 → 失败的自动化 turn 又被通知成"已完成"。
    vi.useFakeTimers();
    try {
      const h = createHarness(); // harness 默认 agentKind = 'claude-code'
      const sid = 'external-turn-error-paired-done-claude';

      h.setRunning(true);
      h.coordinator.onTurnEvent(sid, 'error', 'model not available');
      await flush();
      let projection = latestProjection(h.projections);
      expect(projection.error).toBe('model not available');

      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'done');
      await flush();
      projection = latestProjection(h.projections);
      // 配对 done 走 paired-done 分支: 清标记但保留 error, 不发 error:null 的 projection。
      expect(projection.error).toBe('model not available');

      // 标记已清, 后续入队照常派发(drain 不被残留标记卡死)。
      h.coordinator.enqueue(sid, makeItem('q-after-error', 'next'));
      await flush();
      await vi.advanceTimersByTimeAsync(300);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases the external terminal-done guard via fallback when no done follows (claude-code)', async () => {
    // claude 个别收尾只发 error 不发 done(empty-response / event loop crash)。
    // pendingExternalTerminalDone 的 250ms fallback timer 必须自清, 否则 drain 被
    // isDispatchBoundaryBusy 永久卡住。
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'external-turn-error-fallback-claude';

      h.setRunning(true);
      h.coordinator.onTurnEvent(sid, 'error', 'empty response');
      await flush();
      h.setRunning(false);
      // done 不会来, error 在 fallback 窗口内保持可见。
      expect(latestProjection(h.projections).error).toBe('empty response');

      // fallback timer(250ms)自清标记后, 新入队消息照常派发(drain 不被卡死);
      // 新派发按既有语义清掉旧 error banner。
      h.coordinator.enqueue(sid, makeItem('q-after-fallback', 'next'));
      await flush();
      await vi.advanceTimersByTimeAsync(300);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not drain queued input after session close cancels external terminal-error wakeups', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'external-turn-error-close-cancels-drain';
      const first = makeItem('q-1', 'first');

      h.setRunning(true);
      h.coordinator.enqueue(sid, first);
      await flush();

      let projection = latestProjection(h.projections);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);

      h.coordinator.onTurnEvent(sid, 'error', 'compact failed');
      h.coordinator.onSessionClosed(sid);
      h.setRunning(false);
      await flush();
      await vi.advanceTimersByTimeAsync(300);
      await flush();

      projection = latestProjection(h.projections);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(mocks.createMessage).not.toHaveBeenCalled();
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);
      expect(projection.queueAbortPending).toBe(false);
      expect(projection.error).toBe('compact failed');
      expect(projection.recovery).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for paired Codex done before draining after an external terminal error', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      h.setAgentKind('codex');
      const sid = 'external-codex-error-waits-for-paired-done';
      const first = makeItem('q-1', 'first');

      h.setRunning(true);
      h.coordinator.enqueue(sid, first);
      await flush();

      let projection = latestProjection(h.projections);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);

      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', 'compact failed');
      await flush();
      await vi.advanceTimersByTimeAsync(100);
      await flush();

      expect(h.sendToAgent).not.toHaveBeenCalled();
      projection = latestProjection(h.projections);
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);

      h.coordinator.onTurnEvent(sid, 'done');
      await flush();

      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'first' });
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);

      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', 'new turn failed');
      await flush();

      projection = latestProjection(h.projections);
      expect(projection.error).toBe('new turn failed');
      expect(projection.recovery).toEqual({ kind: 'active-turn', item: first });
      await vi.advanceTimersByTimeAsync(300);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the external Claude terminal error visible when the paired done follows', async () => {
    // P2 回归(PR #485): claude-code 失败收尾现已与 codex 对齐成 error → done 连发。
    // 外部发起的 turn(scheduler/goal 直调 Session.send, coordinator 无 active turn)
    // 失败时, 配对 done 必须走 pendingExternalTerminalDone 分支保留 state.error——
    // 之前该标记只对 codex 打, claude 的 done 会落到尾部 `state.error = null` 的
    // projection, 在 renderer 处理 done 事件前把 makerChatStore.error 清掉, 失败的
    // 自动化 turn 又被通知成"已完成"。
    const h = createHarness(); // 默认 agentKind='claude-code'
    const sid = 'external-claude-error-paired-done';

    h.coordinator.onTurnEvent(sid, 'error', 'claude turn failed');
    await flush();
    let projection = latestProjection(h.projections);
    expect(projection.error).toBe('claude turn failed');

    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    projection = latestProjection(h.projections);
    expect(projection.error, 'paired done must NOT wipe the terminal error projection').toBe(
      'claude turn failed',
    );
  });

  it('falls back and drains after a Codex terminal error when no done follows', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      h.setAgentKind('codex');
      const sid = 'external-codex-error-without-done-drains';
      const first = makeItem('q-1', 'first');

      h.setRunning(true);
      h.coordinator.enqueue(sid, first);
      await flush();

      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', 'turn/start failed');
      await flush();

      expect(h.sendToAgent).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(300);
      await flush();

      const projection = latestProjection(h.projections);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'first' });
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
      expect(projection.pendingQueue).toEqual([]);
      expect(projection.error).toBeNull();
      expect(projection.recovery).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('drains queued input when an external live reservation clears without a terminal event', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'external-reservation-drains-queue';
    const first = makeItem('q-1', 'first');

    h.setRunning(true);
    h.coordinator.enqueue(sid, first);
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);

    h.setRunning(false);
    await vi.advanceTimersByTimeAsync(300);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'first' });
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
  });

  it('does not drain a queued input after session close cancels external-turn retry', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'external-reservation-close-cancels-queue-retry';
      const first = makeItem('q-1', 'first');

      h.setRunning(true);
      h.coordinator.enqueue(sid, first);
      await flush();

      let projection = latestProjection(h.projections);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);

      h.coordinator.onSessionClosed(sid);
      h.setRunning(false);
      await vi.advanceTimersByTimeAsync(300);
      await flush();

      projection = latestProjection(h.projections);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(mocks.createMessage).not.toHaveBeenCalled();
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);
      expect(projection.queueAbortPending).toBe(false);
      expect(projection.error).toBeNull();
      expect(projection.recovery).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a queued follow-up after turn done when an external live reservation clears without a terminal event', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'turn-done-external-reservation-drains-queue';
      const first = makeItem('q-1', 'first');
      const second = makeItem('q-2', 'second');

      h.coordinator.enqueue(sid, first);
      await flush();
      h.coordinator.enqueue(sid, second);
      await flush();

      let projection = latestProjection(h.projections);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);

      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'done');
      h.setRunning(true);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setRunning(false);
      await vi.advanceTimersByTimeAsync(300);
      await flush();

      projection = latestProjection(h.projections);
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'second' });
      expect(mocks.createMessage).toHaveBeenCalledTimes(2);
      expect(projection.pendingQueue).toEqual([]);
      expect(projection.error).toBeNull();
      expect(projection.recovery).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a resumed paused queue when an external live reservation clears without a terminal event', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'resume-paused-external-reservation';
      const first = makeItem('q-1', 'first');

      h.setRunning(true);
      h.coordinator.enqueue(sid, first);
      await flush();

      h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
      h.setRunning(false);
      await flush();
      await vi.advanceTimersByTimeAsync(300);
      await flush();

      let projection = latestProjection(h.projections);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(projection.queuePaused).toBe(true);
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);

      h.setRunning(true);
      h.coordinator.resume(sid);
      await flush();
      expect(h.sendToAgent).not.toHaveBeenCalled();

      h.setRunning(false);
      await vi.advanceTimersByTimeAsync(300);
      await flush();

      projection = latestProjection(h.projections);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'first' });
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
      expect(projection.pendingQueue).toEqual([]);
      expect(projection.error).toBeNull();
      expect(projection.recovery).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries an interaction-unlocked queue when an external live reservation clears without a terminal event', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'interaction-unlock-external-reservation';
      const first = makeItem('q-1', 'first');

      h.setRunning(true);
      h.coordinator.setInteractionLock(sid, 'modal', true);
      h.coordinator.enqueue(sid, first);
      await flush();

      let projection = latestProjection(h.projections);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);

      h.coordinator.setInteractionLock(sid, 'modal', false);
      await flush();
      expect(h.sendToAgent).not.toHaveBeenCalled();

      h.setRunning(false);
      await vi.advanceTimersByTimeAsync(300);
      await flush();

      projection = latestProjection(h.projections);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'first' });
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
      expect(projection.pendingQueue).toEqual([]);
      expect(projection.error).toBeNull();
      expect(projection.recovery).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries an edit-unlocked queue head when an external live reservation clears without a terminal event', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'edit-unlock-external-reservation';
      const first = makeItem('q-1', 'first');

      h.setRunning(true);
      h.coordinator.setEditLock(sid, first.clientId, true);
      h.coordinator.enqueue(sid, first);
      await flush();

      h.setRunning(false);
      await vi.advanceTimersByTimeAsync(300);
      await flush();

      let projection = latestProjection(h.projections);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);

      h.setRunning(true);
      h.coordinator.setEditLock(sid, first.clientId, false);
      await flush();
      expect(h.sendToAgent).not.toHaveBeenCalled();

      h.setRunning(false);
      await vi.advanceTimersByTimeAsync(300);
      await flush();

      projection = latestProjection(h.projections);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'first' });
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
      expect(projection.pendingQueue).toEqual([]);
      expect(projection.error).toBeNull();
      expect(projection.recovery).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows a new retry after a stale retry timer sees a generation change', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'stale-retry-generation';
      const first = makeItem('q-1', 'first');
      const sdkSession = deferred<string>();

      h.getSdkSessionId.mockImplementationOnce(async () => sdkSession.promise);

      h.setRunning(true);
      h.coordinator.enqueue(sid, first);
      await flush();

      let projection = latestProjection(h.projections);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);

      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'done');
      await flush();
      h.setRunning(true);
      h.coordinator.stop(sid, { keepQueue: true, pauseQueue: false });
      await vi.advanceTimersByTimeAsync(300);
      await flush();
      expect(h.sendToAgent).not.toHaveBeenCalled();

      h.setRunning(true);
      h.coordinator.onTurnEvent(sid, 'error', 'reservation failed');
      await flush();
      expect(h.sendToAgent).not.toHaveBeenCalled();

      h.setRunning(false);
      await vi.advanceTimersByTimeAsync(300);
      await flush();

      projection = latestProjection(h.projections);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'first' });
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
      expect(projection.pendingQueue).toEqual([]);
      expect(projection.error).toBeNull();
      expect(projection.recovery).toBeNull();
      sdkSession.resolve('sdk-session');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps queued user input runnable while stopping an external goal turn for clear', async () => {
    const h = createHarness();
    const sid = 'clear-external-goal-turn';
    const queued = makeItem('q-1', 'adjust the goal direction');

    // Goal turns bypass the coordinator, so the host is busy while activeTurn stays null.
    h.setRunning(true);
    h.coordinator.enqueue(sid, queued);
    await flush();

    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: false });

    expect(h.abortSession).toHaveBeenCalledWith(sid);
    expect(latestProjection(h.projections)).toMatchObject({
      queuePaused: false,
      pendingQueue: [expect.objectContaining({ clientId: 'q-1' })],
    });
    expect(h.sendToAgent).not.toHaveBeenCalled();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({
      type: 'user',
      content: 'adjust the goal direction',
    });
  });

  it('replaces a stale retry timer before it fires after a generation change', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'replace-stale-retry-generation';
      const first = makeItem('q-1', 'first');
      const sdkSession = deferred<string>();

      h.getSdkSessionId.mockImplementationOnce(async () => sdkSession.promise);

      h.setRunning(true);
      h.coordinator.enqueue(sid, first);
      await flush();

      let projection = latestProjection(h.projections);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);

      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'done');
      await flush();
      h.setRunning(true);
      h.coordinator.stop(sid, { keepQueue: true, pauseQueue: false });
      await flush();

      h.coordinator.onTurnEvent(sid, 'error', 'reservation failed');
      await flush();
      expect(h.sendToAgent).not.toHaveBeenCalled();

      h.setRunning(false);
      await vi.advanceTimersByTimeAsync(300);
      await flush();

      projection = latestProjection(h.projections);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'first' });
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
      expect(projection.pendingQueue).toEqual([]);
      expect(projection.error).toBeNull();
      expect(projection.recovery).toBeNull();
      sdkSession.resolve('sdk-session');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps Orca origin metadata in pending queue projections', async () => {
    const h = createHarness();
    const sid = 'orca-origin';
    h.setRunning(true);

    h.coordinator.enqueue(
      sid,
      makeItem('q-orca', '[From Orca Lead]\nhello', {
        persistedContent: JSON.stringify({ orcaSource: 'lead', content: 'hello' }),
        origin: { kind: 'orca', senderLabel: 'Lead', displayText: 'hello' },
      }),
    );

    expect(latestProjection(h.projections).pendingQueue[0]?.origin).toEqual({
      kind: 'orca',
      senderLabel: 'Lead',
      displayText: 'hello',
    });
  });

  it('persists queued Orca messages with persistedContent and not agent-facing text', async () => {
    const h = createHarness();
    const sid = 'orca-persisted-content';
    const item = makeItem('q-orca', '[From Orca Lead]\nhello', {
      persistedContent: JSON.stringify({ orcaSource: 'lead', content: 'hello' }),
      origin: { kind: 'orca', senderLabel: 'Lead', displayText: 'hello' },
    });

    h.coordinator.enqueue(sid, item);
    await flush();

    expect(mocks.createMessage).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({
        clientId: 'q-orca',
        content: JSON.stringify({ orcaSource: 'lead', content: 'hello' }),
      }),
      expect.anything(),
    );
    expect(mocks.createMessage).not.toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ content: '[From Orca Lead]\nhello' }),
      expect.anything(),
    );
  });

  it('notifies host when a queued message crosses the accepted persistence boundary', async () => {
    const h = createHarness();
    const sid = 'orca-accepted-callback';
    const item = makeItem('q-orca', 'hello', {
      origin: { kind: 'orca', senderLabel: 'Lead' },
    });

    h.coordinator.enqueue(sid, item);
    await flush();

    expect(h.onAcceptedQueuedMessage).toHaveBeenCalledWith(sid, expect.objectContaining(item));
  });

  it('awaits async onAcceptedQueuedMessage side effects before the accepted boundary resolves', async () => {
    const h = createHarness();
    const sid = 'orca-accepted-await';
    let callbackDone = false;
    h.onAcceptedQueuedMessage.mockImplementation(async () => {
      await Promise.resolve();
      await Promise.resolve();
      callbackDone = true;
    });
    // 副作用(置 running / autoBridgePending)必须先于 turn 启动完成: persist hook 链
    // resolve 时回调必须已经执行完, 否则快 worker 会在状态可见前结束 turn。
    let callbackDoneAtSendResolve: boolean | null = null;
    h.sendToAgent.mockImplementation(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      callbackDoneAtSendResolve = callbackDone;
      return sendSuccess();
    });

    h.coordinator.enqueue(
      sid,
      makeItem('q-await', 'hello', {
        origin: { kind: 'orca', senderLabel: 'Lead' },
      }),
    );
    await flush();

    expect(callbackDoneAtSendResolve).toBe(true);
  });

  it('refreshes transient Bot status when a queued message actually dispatches', async () => {
    const h = createHarness();
    const sid = 'refresh-bot-reference-at-dispatch';
    const href = 'cindy://bot/bot-b';
    const item = makeItem('q-refresh-bot', href, {
      agentReferences: [{
        kind: 'bot',
        start: 0,
        end: href.length,
        href,
        botId: 'bot-b',
        name: 'Dash Bot',
        hostSnapshot: {
          availability: 'ready',
          activity: 'idle',
          activeDelegations: 0,
        },
      }],
    });
    h.refreshAgentReferencesBeforeDispatch.mockImplementationOnce(async (queued) => {
      queued.agentReferences = queued.agentReferences?.map((reference) => reference.kind === 'bot'
        ? {
            ...reference,
            hostSnapshot: {
              availability: 'ready',
              activity: 'working',
              activeDelegations: 0,
            },
          }
        : reference);
    });

    h.coordinator.enqueue(sid, item);
    await flush();

    expect(h.refreshAgentReferencesBeforeDispatch).toHaveBeenCalledOnce();
    const sentMessage = h.sendToAgent.mock.calls[0]?.[1];
    expect(JSON.stringify(sentMessage)).toContain('availability=ready; activity=working.');
    expect(JSON.stringify(sentMessage)).not.toContain('availability=ready; activity=idle.');
  });

  it('awaits the pre-dispatch hook after persistence and before vendor dispatch', async () => {
    const h = createHarness();
    const sid = 'before-dispatch-user-turn';
    const item = makeItem('q-before-dispatch', 'hello');
    const events: string[] = [];
    h.beforeDispatchUserTurn.mockImplementation(async () => {
      events.push('before-dispatch:start');
      await Promise.resolve();
      events.push('before-dispatch:end');
    });
    h.onAcceptedQueuedMessage.mockImplementation(() => {
      events.push('accepted-side-effect');
    });
    h.sendToAgent.mockImplementation(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      events.push('vendor-dispatch');
      return sendSuccess();
    });

    h.coordinator.enqueue(sid, item);
    await flush();

    expect(h.beforeDispatchUserTurn).toHaveBeenCalledWith(sid, expect.objectContaining(item), expect.any(AbortSignal));
    expect(events).toEqual([
      'before-dispatch:start',
      'before-dispatch:end',
      'accepted-side-effect',
      'vendor-dispatch',
    ]);
    const createMessageOrder = mocks.createMessage.mock.invocationCallOrder[0];
    const beforeDispatchOrder = h.beforeDispatchUserTurn.mock.invocationCallOrder[0];
    expect(createMessageOrder).toBeDefined();
    expect(beforeDispatchOrder).toBeDefined();
    expect(createMessageOrder!).toBeLessThan(beforeDispatchOrder!);
  });

  it('logs dropped queued Orca messages when stop clears the queue', () => {
    const h = createHarness();
    const sid = 'orca-stop-drop';
    h.setRunning(true);
    h.coordinator.enqueue(
      sid,
      makeItem('q-orca', 'hello', {
        origin: { kind: 'orca', senderLabel: 'developer', displayText: 'hello' },
      }),
    );

    h.coordinator.stop(sid);

    expect(mocks.logger.warn).toHaveBeenCalledWith('dropping queued Orca message on stop', {
      sessionId: sid,
      clientId: 'q-orca',
      senderLabel: 'developer',
    });
  });

  it('persists a user bubble only after maker-core accepts the turn', async () => {
    const h = createHarness();
    const sid = 'send-accepted';
    const first = makeItem('q-1', 'hello');
    const accepted = deferred<void>();
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await accepted.promise;
      await persistQueuedUserMessage(sessionId, sendOpts);
      h.setRunning(true);
      return sendSuccess();
    });

    h.coordinator.enqueue(sid, first, { sendAtMs: 123 });
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent).toHaveBeenCalledWith(
      sid,
      { type: 'user', content: 'hello' },
      first.createOpts,
      expect.objectContaining({ userName: undefined, throwOnStartFailure: true }),
    );
    expect(mocks.touchUserSendInDb).toHaveBeenCalledWith(sid, 123);
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(latestProjection(h.projections).pendingQueue).toEqual([]);

    accepted.resolve();
    await flush();

    expect(mocks.createMessage).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({
        clientId: first.clientId,
        role: 'user',
        content: 'hello',
        agentMeta: expect.objectContaining({
          delivery: 'turn',
          sdkSessionId: 'sdk-session',
        }),
      }),
      expect.objectContaining({ shouldBroadcast: expect.any(Function) }),
    );
  });

  it('persists the agent-facing wire payload for mention messages', async () => {
    const h = createHarness();
    const sid = 'persist-wire-mentions';
    const item = makeItem('q-1', 'look at this', {
      mentions: [{ type: 'file', name: 'README.md', path: '/repo/README.md' }],
    });
    h.coordinator.enqueue(sid, item);
    await flush();
    expect(h.sendToAgent.mock.calls[0]?.[3]?.persistUserMessage?.agentFacingWireContent).toEqual(
      h.sendToAgent.mock.calls[0]?.[1],
    );
    const wire = h.sendToAgent.mock.calls[0]?.[1] as { content?: unknown };
    expect(wire.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'mention', path: '/repo/README.md' }),
      ]),
    );
  });

  it('dispatches silent compact without persisting a user bubble', async () => {
    const h = createHarness();
    const sid = 'compact-silent';
    const createOpts = makeItem('q-compact', 'ignored').createOpts;

    await h.coordinator.compact(sid, createOpts, { userName: 'Carol' });
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledWith(
      sid,
      { type: 'user', content: '/compact' },
      createOpts,
      expect.objectContaining({
        userName: 'Carol',
        throwOnStartFailure: true,
      }),
    );
    expect(h.sendToAgent.mock.calls[0]?.[3].persistUserMessage).toBeUndefined();
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(latestProjection(h.projections).pendingQueue).toEqual([]);
    expect(h.onUserEnqueue).toHaveBeenCalledWith(sid);
  });

  it('blocks queued turns while silent compact is active until Done', async () => {
    const h = createHarness();
    const sid = 'compact-blocks-queue';
    const compactAccepted = deferred<AgentInputSendResult>();
    const createOpts = makeItem('q-compact', 'ignored').createOpts;

    h.sendToAgent.mockImplementationOnce(async () => compactAccepted.promise);

    const compactPromise = h.coordinator.compact(sid, createOpts);
    await flush();

    h.coordinator.enqueue(sid, makeItem('q-next', 'next'));
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-next']);

    compactAccepted.resolve(sendSuccess());
    await compactPromise;
    await flush();
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'next' });
  });

  it('queues silent compact requested during an active turn and dispatches it after that turn', async () => {
    const h = createHarness();
    const sid = 'compact-queued-during-active-turn';
    h.setRunning(true);

    await h.coordinator.compact(sid, makeItem('q-compact', 'ignored').createOpts, {
      userName: 'Carol',
    });
    await flush();

    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(latestProjection(h.projections).error).toBeNull();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent).toHaveBeenCalledWith(
      sid,
      { type: 'user', content: '/compact' },
      expect.anything(),
      expect.objectContaining({ userName: 'Carol', throwOnStartFailure: true }),
    );
    expect(h.sendToAgent.mock.calls[0]?.[3].persistUserMessage).toBeUndefined();
    expect(mocks.createMessage).not.toHaveBeenCalled();
  });

  it('requeues silent compact when dispatch races with an already running turn', async () => {
    const h = createHarness();
    const sid = 'compact-session-running-race';
    const createOpts = makeItem('q-compact', 'ignored').createOpts;

    h.sendToAgent.mockImplementationOnce(async () => {
      h.setRunning(true);
      throw sessionRunningError();
    });

    await h.coordinator.compact(sid, createOpts, { userName: 'Carol' });
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent).toHaveBeenLastCalledWith(
      sid,
      { type: 'user', content: '/compact' },
      createOpts,
      expect.objectContaining({ userName: 'Carol', throwOnStartFailure: true }),
    );
    expect(h.sendToAgent.mock.calls[1]?.[3].persistUserMessage).toBeUndefined();
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
  });

  it('requeues silent compact when host dispatch returns SESSION_RUNNING', async () => {
    const h = createHarness();
    const sid = 'compact-session-running-host-result';
    const createOpts = makeItem('q-compact', 'ignored').createOpts;

    h.sendToAgent.mockImplementationOnce(async () => {
      h.setRunning(true);
      return hostSendFailure(
        'SESSION_RUNNING',
        '[SESSION_RUNNING] Session is already running a turn',
      );
    });

    await h.coordinator.compact(sid, createOpts, { userName: 'Carol' });
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent).toHaveBeenLastCalledWith(
      sid,
      { type: 'user', content: '/compact' },
      createOpts,
      expect.objectContaining({ userName: 'Carol', throwOnStartFailure: true }),
    );
    expect(h.sendToAgent.mock.calls[1]?.[3].persistUserMessage).toBeUndefined();
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
  });

  it('retries silent compact when SESSION_RUNNING clears without a done event', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'compact-session-running-retry-without-done';
    const createOpts = makeItem('q-compact', 'ignored').createOpts;

    h.sendToAgent.mockImplementationOnce(async () => {
      h.setRunning(true);
      throw sessionRunningError();
    });

    await h.coordinator.compact(sid, createOpts, { userName: 'Carol' });
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();

    h.setRunning(false);
    await vi.advanceTimersByTimeAsync(300);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent).toHaveBeenLastCalledWith(
      sid,
      { type: 'user', content: '/compact' },
      createOpts,
      expect.objectContaining({ userName: 'Carol', throwOnStartFailure: true }),
    );
    expect(h.sendToAgent.mock.calls[1]?.[3].persistUserMessage).toBeUndefined();
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
  });

  it('drains queued silent compact when an external live reservation clears without a terminal event', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'external-reservation-drains-compact';
    const createOpts = makeItem('q-compact', 'ignored').createOpts;

    h.setRunning(true);
    await h.coordinator.compact(sid, createOpts, { userName: 'Carol' });
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();

    h.setRunning(false);
    await vi.advanceTimersByTimeAsync(300);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent).toHaveBeenLastCalledWith(
      sid,
      { type: 'user', content: '/compact' },
      createOpts,
      expect.objectContaining({ userName: 'Carol', throwOnStartFailure: true }),
    );
    expect(h.sendToAgent.mock.calls[0]?.[3].persistUserMessage).toBeUndefined();
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
  });

  it('does not drain queued silent compact after session close cancels external terminal-error wakeups', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'external-turn-error-close-cancels-compact-drain';
      const createOpts = makeItem('q-compact', 'ignored').createOpts;

      h.setRunning(true);
      await h.coordinator.compact(sid, createOpts, { userName: 'Carol' });
      await flush();

      let projection = latestProjection(h.projections);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(projection.pendingQueue).toEqual([]);

      h.coordinator.onTurnEvent(sid, 'error', 'compact failed');
      h.coordinator.onSessionClosed(sid);
      h.setRunning(false);
      await flush();
      await vi.advanceTimersByTimeAsync(300);
      await flush();

      projection = latestProjection(h.projections);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(mocks.createMessage).not.toHaveBeenCalled();
      expect(projection.pendingQueue).toEqual([]);
      expect(projection.queueAbortPending).toBe(false);
      expect(projection.error).toBe('compact failed');
      expect(projection.recovery).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not drain queued silent compact after session close cancels external-turn retry', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'external-reservation-close-cancels-compact-retry';
      const createOpts = makeItem('q-compact', 'ignored').createOpts;

      h.setRunning(true);
      await h.coordinator.compact(sid, createOpts, { userName: 'Carol' });
      await flush();

      let projection = latestProjection(h.projections);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(projection.pendingQueue).toEqual([]);

      h.coordinator.onSessionClosed(sid);
      h.setRunning(false);
      await vi.advanceTimersByTimeAsync(300);
      await flush();

      projection = latestProjection(h.projections);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(mocks.createMessage).not.toHaveBeenCalled();
      expect(projection.pendingQueue).toEqual([]);
      expect(projection.queueAbortPending).toBe(false);
      expect(projection.error).toBeNull();
      expect(projection.recovery).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a queued silent compact after turn done when an external live reservation clears without a terminal event', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'turn-done-external-reservation-drains-compact';
      const first = makeItem('q-1', 'first');
      const createOpts = makeItem('q-compact', 'ignored').createOpts;

      h.coordinator.enqueue(sid, first);
      await flush();
      await h.coordinator.compact(sid, createOpts, { userName: 'Carol' });
      await flush();

      let projection = latestProjection(h.projections);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(projection.pendingQueue).toEqual([]);

      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'done');
      h.setRunning(true);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setRunning(false);
      await vi.advanceTimersByTimeAsync(300);
      await flush();

      projection = latestProjection(h.projections);
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent).toHaveBeenLastCalledWith(
        sid,
        { type: 'user', content: '/compact' },
        createOpts,
        expect.objectContaining({ userName: 'Carol', throwOnStartFailure: true }),
      );
      expect(h.sendToAgent.mock.calls[1]?.[3].persistUserMessage).toBeUndefined();
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
      expect(projection.pendingQueue).toEqual([]);
      expect(projection.error).toBeNull();
      expect(projection.recovery).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs a queued silent compact after ordinary messages that were already queued before it', async () => {
    const h = createHarness();
    const sid = 'compact-after-existing-tail';
    h.setRunning(true);

    h.coordinator.enqueue(sid, makeItem('q-next', 'next'));
    await h.coordinator.compact(sid, makeItem('q-compact', 'ignored').createOpts);
    await flush();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'next' });

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: '/compact' });
    expect(h.sendToAgent.mock.calls[1]?.[3].persistUserMessage).toBeUndefined();
  });

  it('keeps queued compact behind a restored pre-dispatch message after session close', async () => {
    const h = createHarness();
    const sid = 'compact-after-restored-pre-dispatch-message';
    const lookupStarted = deferred<void>();
    const lookup = deferred<string | undefined>();

    h.getSdkSessionId.mockImplementationOnce(async () => {
      lookupStarted.resolve();
      return lookup.promise;
    });

    h.coordinator.enqueue(sid, makeItem('q-first', 'first'));
    await lookupStarted.promise;
    await h.coordinator.compact(sid, makeItem('q-compact', 'ignored').createOpts);
    h.coordinator.onSessionClosed(sid);

    lookup.resolve('sdk-session');
    await flush();

    const projection = latestProjection(h.projections);
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-first']);
    expect(projection.recovery).toEqual({ kind: 'queue-head', clientId: 'q-first' });

    h.coordinator.retryLastError(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'first' });

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: '/compact' });
    expect(h.sendToAgent.mock.calls[1]?.[3].persistUserMessage).toBeUndefined();
  });

  it('does not let removing a later queued message move compact before earlier queued messages', async () => {
    const h = createHarness();
    const sid = 'compact-remove-later-row';
    h.setRunning(true);

    h.coordinator.enqueue(sid, makeItem('q-before', 'before'));
    await h.coordinator.compact(sid, makeItem('q-compact', 'ignored').createOpts);
    h.coordinator.enqueue(sid, makeItem('q-after', 'after'));
    h.coordinator.remove(sid, 'q-after');
    await flush();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'before' });

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: '/compact' });
  });

  it('keeps queued compact behind an explicit active-turn retry', async () => {
    const h = createHarness();
    const sid = 'compact-after-active-turn-retry';
    const first = makeItem('q-first', 'first');

    h.coordinator.enqueue(sid, first);
    await flush();

    await h.coordinator.compact(sid, makeItem('q-compact', 'ignored').createOpts);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    await flush();

    h.coordinator.retryLastError(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'first' });

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(3);
    expect(h.sendToAgent.mock.calls[2]?.[1]).toEqual({ type: 'user', content: '/compact' });
  });

  it('active-turn retry sends the hidden continue prompt when the failed turn made progress', async () => {
    const h = createHarness();
    const sid = 'retry-continue-with-progress';
    h.setHasAssistantProgressAfter(async () => true);

    // 原消息带 planMode=true:续跑 item 必须强制回普通执行,不得把隐藏指令
    // 路由进计划模式(review P2)。
    const original = makeItem('q-first', 'original long task');
    original.createOpts = { ...original.createOpts, planMode: true };
    h.coordinator.enqueue(sid, original);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    await flush();
    expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');

    await h.coordinator.retryLastError(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    // 续跑指令(共享英文常量,带 [UI_ACTION_TRIGGER] 隐藏前缀)替代原文重发 ——
    // 原始任务文本不再出现在第二次派发里。
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: CONTINUE_AFTER_ERROR_PROMPT,
    });
    expect(CONTINUE_AFTER_ERROR_PROMPT.startsWith('[UI_ACTION_TRIGGER]')).toBe(true);
    const persist = h.sendToAgent.mock.calls[1]?.[3]?.persistUserMessage;
    expect(persist?.content).toBe(CONTINUE_AFTER_ERROR_PROMPT);
    expect(h.sendToAgent.mock.calls[1]?.[2]?.planMode).toBe(false);
    expect(h.onDispatchedUserTurn.mock.calls[1]?.[1]?.originalSyntheticTrigger).toBe('continue');
  });

  it('active-turn retry with snapshot builds a checkpoint continuation', async () => {
    const h = createHarness({
      getRecoveryContextSnapshot: async () => ({
        contextTokens: 150_000,
        contextWindow: 200_000,
        progressCount: 12,
        recentProgress: [
          { role: 'assistant', summary: 'Read config file' },
          { role: 'tool_use', summary: 'tool read_file' },
        ],
      }),
    });
    const sid = 'retry-checkpoint-snapshot';
    h.setHasAssistantProgressAfter(async () => true);

    const original = makeItem('q-first', 'original long task');
    h.coordinator.enqueue(sid, original);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    await flush();
    expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');

    await h.coordinator.retryLastError(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    const sentContent = (h.sendToAgent.mock.calls[1]?.[1] as { content?: string })?.content;
    expect(sentContent).toContain(CONTINUE_AFTER_ERROR_PROMPT);
    expect(sentContent).toContain('[CINDY_RECOVERY_CHECKPOINT v1]');
    expect(sentContent).toContain('recovery attempt');
    const persist = h.sendToAgent.mock.calls[1]?.[3]?.persistUserMessage;
    expect(persist?.content).toContain('[CINDY_RECOVERY_CHECKPOINT v1]');
  });

  it('active-turn retry falls back to generic continuation when snapshot read fails', async () => {
    const h = createHarness({
      getRecoveryContextSnapshot: async () => {
        throw new Error('DB connection lost');
      },
    });
    const sid = 'retry-checkpoint-snapshot-failure';
    h.setHasAssistantProgressAfter(async () => true);

    const original = makeItem('q-first', 'original long task');
    h.coordinator.enqueue(sid, original);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    await flush();

    await h.coordinator.retryLastError(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    // Snapshot read threw → fallback to generic continuation without checkpoint.
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: CONTINUE_AFTER_ERROR_PROMPT,
    });
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'recovery checkpoint read failed; using generic continuation',
      expect.objectContaining({ sessionId: sid, error: 'DB connection lost' }),
    );
  });

  it('active-turn retry supersedes when recovery is cleared during snapshot read', async () => {
    const { promise, resolve } = deferred<RecoveryContextSnapshot>();
    const h = createHarness({
      getRecoveryContextSnapshot: async () => promise,
    });
    const sid = 'retry-checkpoint-superseded-during-snapshot';
    h.setHasAssistantProgressAfter(async () => true);

    const original = makeItem('q-first', 'original long task');
    h.coordinator.enqueue(sid, original);
    await flush();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    await flush();
    expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');

    // Start retry — it will block on the snapshot read.
    const retryPromise = h.coordinator.retryLastError(sid);
    await flush();
    // Snapshot still pending, sendToAgent not called yet.
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    // Clear the error while snapshot read is in-flight → new recovery ref.
    h.coordinator.clearError(sid);
    await flush();

    // Resolve the snapshot; revalidation should detect the changed recovery
    // and suppress the second dispatch.
    resolve({
      contextTokens: 100_000,
      contextWindow: 200_000,
      progressCount: 5,
      recentProgress: [],
    });
    await retryPromise;
    await flush();
    // The retry was superseded — no second dispatch occurred.
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  });

  // L343 / unit with SQLite. The real Desktop adapter must update the original
  // row after releasing the error. The old test only manually cleared the error.
  it.each(['live', 'changed-owner', 'wrong-turn', 'cleared', 'compact-only'] as const)(
    'releases the queue after context overflow and only updates the current visible input (%s)',
    async (mode) => {
      const h = createHarness();
      const sid = 'oversized-notice';
      const old = new Database(':memory:');
      const next = new Database(':memory:');
      const initialise = (sqlite: Database.Database) => {
        sqlite.exec(`
          CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, cleared_at INTEGER);
          CREATE TABLE messages (id TEXT, session_id TEXT, client_id TEXT, role TEXT, content TEXT,
            tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, rewind_at INTEGER, created_at INTEGER);
          INSERT INTO sessions VALUES ('oversized-notice', 'active', NULL), ('other-task', 'active', NULL);
          INSERT INTO messages VALUES ('old-row', 'oversized-notice', 'original', 'user', '"first input"',
            NULL, '{"sourceDevice":{"platform":"ios"}}', NULL, NULL, 100);
          INSERT INTO messages VALUES ('other-row', 'other-task', 'original', 'user', '"other prompt"',
            NULL, NULL, NULL, NULL, 100);`);
        return { drizzle: drizzle(sqlite) } as unknown as DbClient;
      };
      const client = initialise(old);
      const otherClient = initialise(next);
      setCurrentDbClient(client, 'old');
      try {
        const claim = { inputClientId: 'original', instanceId: 'harness-session', generation: 3 };
        h.setTurnGeneration(claim.generation);
        h.coordinator.enqueue(sid, makeItem('original', 'first input'));
        await flush();
        if (mode === 'compact-only') {
          await h.coordinator.compact(sid, makeItem('compact', '').createOpts);
        } else {
          h.coordinator.enqueue(sid, makeItem('next', 'second'));
          if (mode === 'live') h.coordinator.enqueue(sid, makeItem('last', 'third'));
        }
        await flush();
        h.setRunning(false);
        h.coordinator.onTurnEvent(sid, 'error', 'prompt is too long', { reason: 'context-overflow' }, {
          sessionInstanceId: claim.instanceId, sessionTurnGeneration: claim.generation,
        });
        const refreshed = vi.fn();
        const queuedWrites: Promise<unknown>[] = [];
        const writes = Promise.withResolvers<void>();
        const ports: Parameters<typeof desktopContextRecoveryAbortSignal>[0] = {
          getCoordinator: () => h.coordinator,
          resetWireNotes: vi.fn(),
          enqueueDurableWrite: (_label, write) => {
            expect(h.coordinator.getProjection(sid).recovery).toBeNull();
            const pending = writes.promise.then(() => write(null));
            queuedWrites.push(pending);
            return pending;
          },
          broadcastMessageRow: refreshed,
          isCurrentTurn: () => true,
          log: mocks.logger,
        };
        const claimed = mode === 'wrong-turn' ? { ...claim, generation: 2 } : claim;
        expect(desktopContextRecoveryAbortSignal(ports, sid, claimed).aborted).toBe(true);
        // The notice writer can wait even while the next input reaches the provider.
        h.setTurnGeneration(claim.generation + 1);
        await flush();
        const sent = () => h.sendToAgent.mock.calls.map(([, message]) =>
          typeof message === 'string' ? message : message.content);
        expect(sent()).toEqual(['first input', mode === 'compact-only' ? '/compact' : 'second']);
        if (mode === 'live') {
          h.setRunning(false);
          h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
            sessionInstanceId: claim.instanceId, sessionTurnGeneration: claim.generation + 1,
          });
          await flush();
          expect(sent()).toEqual(['first input', 'second', 'third']);
        }
        if (mode === 'changed-owner') setCurrentDbClient(otherClient, 'replacement');
        if (mode === 'cleared') old.exec("UPDATE sessions SET cleared_at = 100 WHERE id = 'oversized-notice'");
        writes.resolve();
        await Promise.all(queuedWrites);
        const read = (db: Database.Database) => db.prepare(
          "SELECT id, json_extract(agent_meta, '$.inputNotice') AS notice FROM messages ORDER BY id",
        ).all();
        expect(read(old)).toEqual([
          { id: 'old-row', notice: mode === 'live' ? 'oversized-input-skipped' : null },
          { id: 'other-row', notice: null },
        ]);
        expect(read(next)).toEqual([{ id: 'old-row', notice: null }, { id: 'other-row', notice: null }]);
        if (mode === 'live') {
          expect(refreshed).toHaveBeenCalledExactlyOnceWith(sid, expect.objectContaining({
            clientId: 'original',
            agentMeta: { sourceDevice: { platform: 'ios' }, inputNotice: 'oversized-input-skipped' },
          }), null, { localWindowsOnly: true });
        } else {
          expect(refreshed).not.toHaveBeenCalled();
        }
      } finally {
        clearCurrentDbClient();
        old.close();
        next.close();
      }
    },
  );

  it('lets already queued input take over when oversized recovery clears the old error', async () => {
    const h = createHarness();
    const sid = 'oversized-recovery-queued-takeover';
    h.coordinator.enqueue(sid, makeItem('q-old', 'old task'));
    await flush();
    h.setRunning(true);
    h.coordinator.enqueue(sid, makeItem('q-new', 'do not deploy; inspect only'));
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'oversized history', { reason: 'codex_history_oversized' });
    expect(h.coordinator.hasPendingQueuedWork(sid)).toBe(true);
    h.coordinator.clearError(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'do not deploy; inspect only' });
    expect(latestProjection(h.projections).recovery).toBeNull();
  });

  it('active-turn retry falls back to resending the original text when the turn produced nothing', async () => {
    const h = createHarness();
    const sid = 'retry-continue-no-progress';
    h.setHasAssistantProgressAfter(async () => false);

    h.coordinator.enqueue(sid, makeItem('q-first', 'original task'));
    await flush();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    await flush();

    await h.coordinator.retryLastError(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'original task' });
    // 重发的是原文, 文本上与普通用户消息无异 —— 所以「用户显式重试」只能靠这个
    // 回调传出去。hook 侧的渠道回流(turn.reopen)依赖它: 零产出失败恰是上游过载
    // 最典型的形态, 也最需要把结果接回渠道那条消息。
    expect(h.onUiRetry).toHaveBeenCalledWith(sid, expect.any(String), 'manual', undefined);
  });

  // Plugin relay regression: hidden reference images must use the same recovery as visible images.
  // Existing retry coverage only populated files; one PNG plus GIF/PDF references exposes the gap. Tier: unit.
  it('removes unsupported visible and context image blocks but preserves GIF and PDF files on retry', async () => {
    const h = createHarness();
    const sid = 'retry-unsupported-image-with-text';
    h.setHasAssistantProgressAfter(async () => false);
    const item = makeItem('q-first', 'describe this');
    item.files = [
      {
        id: 'image-1',
        name: 'image.png',
        path: 'clipboard://image.png',
        ext: '.png',
        size: 4,
        category: 'image',
        mimeType: 'image/png',
        url: 'data:image/png;base64,aW1hZ2U=',
      },
      {
        id: 'gif-1',
        name: 'clip.gif',
        path: '/repo/clip.gif',
        ext: '.gif',
        size: 6,
        category: 'image',
        mimeType: 'image/gif',
        url: 'xdt-image://session/clip.gif',
      },
      {
        id: 'file-1',
        name: 'notes.pdf',
        path: '/repo/notes.pdf',
        ext: '.pdf',
        size: 8,
        category: 'pdf',
        mimeType: 'application/pdf',
      },
    ];
    item.contextFiles = item.files.map(file => ({ ...file, id: `context-${file.id}` }));
    item.persistedContent = JSON.stringify({
      text: item.text,
      images: [
        {
          url: 'data:image/png;base64,aW1hZ2U=',
          mimeType: 'image/png',
          originalName: 'image.png',
        },
        {
          url: 'xdt-image://session/clip.gif',
          mimeType: 'image/gif',
          originalName: 'clip.gif',
        },
      ],
      files: [{ name: 'notes.pdf', path: '/repo/notes.pdf' }],
    });
    item.chatMessage = {
      ...item.chatMessage,
      images: [
        {
          url: 'data:image/png;base64,aW1hZ2U=',
          mimeType: 'image/png',
          originalName: 'image.png',
        },
        {
          url: 'xdt-image://session/clip.gif',
          mimeType: 'image/gif',
          originalName: 'clip.gif',
        },
      ],
      files: [{ name: 'notes.pdf', path: '/repo/notes.pdf' }],
    };
    (
      item.chatMessage as typeof item.chatMessage & {
        retryFiles?: AgentInputQueuedMessage['files'];
      }
    ).retryFiles = item.files;

    h.coordinator.enqueue(sid, item);
    await flush();
    h.setRunning(false);
    const error = unsupportedChatBridgeImageError();
    h.coordinator.onTurnEvent(sid, 'error', error);
    await flush();

    await h.coordinator.retryLastError(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: [
        { type: 'text', text: 'describe this' },
        { type: 'file', path: 'xdt-image://session/clip.gif', mimeType: 'image/gif' },
        { type: 'file', path: '/repo/notes.pdf', mimeType: 'application/pdf' },
        { type: 'file', path: 'xdt-image://session/clip.gif', mimeType: 'image/gif' },
        { type: 'file', path: '/repo/notes.pdf', mimeType: 'application/pdf' },
      ],
    });
    const retried = h.onDispatchedUserTurn.mock.calls[1]?.[1];
    expect(retried?.contextFiles).toEqual([
      expect.objectContaining({ id: 'context-gif-1', ext: '.gif', category: 'image' }),
      expect.objectContaining({ id: 'context-file-1', category: 'pdf' }),
    ]);
    expect(retried?.files).toEqual([
      expect.objectContaining({ id: 'gif-1', ext: '.gif', category: 'image' }),
      expect.objectContaining({ id: 'file-1', category: 'pdf' }),
    ]);
    expect(retried?.chatMessage.images).toEqual([
      {
        url: 'xdt-image://session/clip.gif',
        mimeType: 'image/gif',
        originalName: 'clip.gif',
      },
    ]);
    expect(retried?.chatMessage.files).toEqual([{ name: 'notes.pdf', path: '/repo/notes.pdf' }]);
    expect(
      (
        retried?.chatMessage as typeof retried.chatMessage & {
          retryFiles?: AgentInputQueuedMessage['files'];
        }
      ).retryFiles,
    ).toEqual([
      expect.objectContaining({ id: 'gif-1', ext: '.gif', category: 'image' }),
      expect.objectContaining({ id: 'file-1', category: 'pdf' }),
    ]);
    expect(JSON.parse(retried?.persistedContent ?? '{}')).toEqual({
      text: 'describe this',
      images: [
        {
          url: 'xdt-image://session/clip.gif',
          mimeType: 'image/gif',
          originalName: 'clip.gif',
        },
      ],
      files: [{ name: 'notes.pdf', path: '/repo/notes.pdf' }],
    });
  });

  it.each([false, true])('retries remaining reference files or keeps image-only recovery without fabricating text (reference=%s)', async withReference => {
    const h = createHarness();
    const sid = 'retry-unsupported-image-only';
    h.setHasAssistantProgressAfter(async () => false);
    const item = makeItem('q-first', '');
    item.files = [
      {
        id: 'image-1',
        name: 'image.png',
        path: 'clipboard://image.png',
        ext: '.png',
        size: 4,
        category: 'image',
        mimeType: 'image/png',
        url: 'data:image/png;base64,aW1hZ2U=',
      },
    ];
    if (withReference) item.contextFiles = [{
      id: 'reference', name: 'notes.pdf', path: '/repo/notes.pdf', ext: '.pdf', size: 8,
      category: 'pdf', mimeType: 'application/pdf',
    }];
    item.persistedContent = JSON.stringify({
      text: '',
      images: [
        {
          url: 'data:image/png;base64,aW1hZ2U=',
          mimeType: 'image/png',
          originalName: 'image.png',
        },
      ],
      files: [],
    });
    item.chatMessage = {
      ...item.chatMessage,
      images: [
        {
          url: 'data:image/png;base64,aW1hZ2U=',
          mimeType: 'image/png',
          originalName: 'image.png',
        },
      ],
    };

    h.coordinator.enqueue(sid, item);
    await flush();
    h.setRunning(false);
    const error = unsupportedChatBridgeImageError();
    h.coordinator.onTurnEvent(sid, 'error', error);
    await flush();

    await h.coordinator.retryLastError(sid);
    await flush();

    if (withReference) {
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: [
        { type: 'file', path: '/repo/notes.pdf', mimeType: 'application/pdf' },
      ] });
      return;
    }
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).error).toBe(error);
    expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');

    h.coordinator.enqueue(sid, makeItem('q-next', 'continue in text'));
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'continue in text' });
  });

  it.each([
    { source: 'Claude Messages', strip: false, error: JSON.stringify({ type: 'error', error: {
      type: 'invalid_request_error', code: 'unsupported_feature', feature: "input content part 'input_image'",
      message: 'Remove the image or select a model connection that supports image input.',
    } }) },
    { source: 'legacy Responses', strip: true, error: unsupportedChatBridgeImageError('input_image') },
  ])('preserves the retry attachment policy for $source', async ({ error, strip }) => {
    const h = createHarness();
    const sid = 'retry-unsupported-image-legacy-error';
    h.setHasAssistantProgressAfter(async () => false);
    const item = makeItem('q-first', 'describe this');
    item.files = [
      {
        id: 'image-1',
        name: 'image.png',
        path: 'clipboard://image.png',
        ext: '.png',
        size: 4,
        category: 'image',
        mimeType: 'image/png',
        url: 'data:image/png;base64,aW1hZ2U=',
      },
    ];

    h.coordinator.enqueue(sid, item);
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', error);
    await flush();

    await h.coordinator.retryLastError(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    const original = h.sendToAgent.mock.calls[0]?.[1];
    expect(original).toMatchObject({ content: expect.arrayContaining([expect.objectContaining({ type: 'image' })]) });
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual(strip ? { type: 'user', content: 'describe this' } : original);
  });

  // Unit regression: host retry gets a new input id but must still reply to the question's channel.
  it.each([false, true])('retains Telegram delivery on retry (progress=%s)', async (progress) => {
    const h = createHarness();
    const sid = 'telegram-question-retry';
    h.setHasAssistantProgressAfter(async () => progress);
    const item = makeItem('question-reply:answered:q1', 'answer');
    stampTelegramQuestionAnswer(item, telegramQuestionOrigin(() => {}));
    h.coordinator.enqueue(sid, item);
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    await flush();
    await h.coordinator.retryLastError(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(hasTelegramQuestionRoute(h.sendToAgent.mock.calls[1][3][TELEGRAM_QUESTION_ORIGIN])).toBe(true);
  });

  it('zero-progress retry supersedes the failed user row once the clone is dispatched', async () => {
    // retry-supersede:零产出克隆重发会在历史里留下两条一模一样的 user 行
    // (旧行 + 克隆行)。克隆行落库并派发成功后必须软删旧行,且锚定的是
    // 本轮被取代的那条与新克隆行——软删本体在 host(见 supersedeRetriedUserTurn
    // dep),这里锁 coordinator 的触发时机与参数。
    const h = createHarness();
    const sid = 'retry-supersede-basic';
    h.setHasAssistantProgressAfter(async () => false);

    h.coordinator.enqueue(sid, makeItem('q-first', 'original task'));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    await flush();
    expect(h.supersedeRetriedUserTurn).not.toHaveBeenCalled();

    await h.coordinator.retryLastError(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    const persist = h.sendToAgent.mock.calls[1]?.[3]?.persistUserMessage;
    expect(persist?.clientId).toEqual(expect.any(String));
    expect(persist?.clientId).not.toBe('q-first');
    expect(h.supersedeRetriedUserTurn).toHaveBeenCalledTimes(1);
    expect(h.supersedeRetriedUserTurn).toHaveBeenCalledWith(sid, {
      supersededUserClientId: 'q-first',
      retryUserClientId: persist?.clientId,
    });
  });

  it('continue-prompt retry (turn made progress) never supersedes the original row', async () => {
    // 续跑分支的原消息是真实历史,不取代。这里同时锁住展开继承陷阱:续跑 item
    // 由 recovery.item 展开而来,若不显式清 supersedesUserClientId,上一轮克隆
    // 消费过的旧值会跟着落库,把"有产出失败"的 error 行一并误藏。
    const h = createHarness();
    const sid = 'retry-supersede-continue-exempt';
    h.setHasAssistantProgressAfter(async () => true);

    h.coordinator.enqueue(sid, makeItem('q-first', 'original task'));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    await flush();
    await h.coordinator.retryLastError(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.supersedeRetriedUserTurn).not.toHaveBeenCalled();
    expect(h.onDispatchedUserTurn.mock.calls[1]?.[1]?.supersedesUserClientId).toBeUndefined();
  });

  it('chained zero-progress retries anchor each supersede on the previous clone', async () => {
    // 连环失败回归锁:第二次重试的克隆项由 recovery.item(= 第一次的克隆项)
    // 展开而来,取代目标必须显式覆盖为第一次克隆行,不能顺着展开继承退回最初
    // 那条(它已被软删,窗口锚错会漏掉第二次失败的 error 行)。
    const h = createHarness();
    const sid = 'retry-supersede-chain';
    h.setHasAssistantProgressAfter(async () => false);

    h.coordinator.enqueue(sid, makeItem('q-first', 'original task'));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    await flush();
    await h.coordinator.retryLastError(sid);
    await flush();
    const firstClone = h.supersedeRetriedUserTurn.mock.calls[0]?.[1]?.retryUserClientId;
    expect(firstClone).toEqual(expect.any(String));

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed again');
    await flush();
    await h.coordinator.retryLastError(sid);
    await flush();

    expect(h.supersedeRetriedUserTurn).toHaveBeenCalledTimes(2);
    const second = h.supersedeRetriedUserTurn.mock.calls[1]?.[1];
    expect(second?.supersededUserClientId).toBe(firstClone);
    expect(second?.retryUserClientId).not.toBe(firstClone);
    expect(h.onDispatchedUserTurn.mock.calls[2]?.[1]?.retrySourceClientId).toBe('q-first');
  });

  it('does not supersede when the retry dispatch fails before the clone is persisted', async () => {
    // 软删只能发生在克隆行确定落库之后:落库前派发失败时旧行是用户消息的唯一
    // 载体,动它就是消息凭空消失。
    const h = createHarness();
    const sid = 'retry-supersede-persist-fail';
    h.setHasAssistantProgressAfter(async () => false);

    h.coordinator.enqueue(sid, makeItem('q-first', 'original task'));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    await flush();

    h.sendToAgent.mockImplementationOnce(async () => {
      throw new Error('vendor exploded before persist');
    });
    await h.coordinator.retryLastError(sid);
    await flush();

    expect(h.supersedeRetriedUserTurn).not.toHaveBeenCalled();
  });

  it('does not supersede when the clone is persisted but cancelled before vendor dispatch', async () => {
    // review(greptile P1)回归锁:软删一度挂在 onPersisted 上,而落库到派发之间
    // 还夹着 beforeDispatch / onAccepted 两个 hook —— 期间停止或关闭会话会走
    // cancelled-before-dispatch,那时旧行若已被藏,历史里只剩一条从未送达模型的
    // 克隆消息,连原失败 error 行上的「重试」入口都没了。派发确实发生前不许软删。
    const h = createHarness();
    const sid = 'retry-supersede-cancelled-before-dispatch';
    h.setHasAssistantProgressAfter(async () => false);

    h.coordinator.enqueue(sid, makeItem('q-first', 'original task'));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    await flush();

    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      // 克隆行照常落库(onPersisted 走完),但 vendor 派发被取消。
      await persistQueuedUserMessage(sessionId, sendOpts);
      return sessionDispatchFailure('stopped before dispatch');
    });
    await h.coordinator.retryLastError(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[3]?.persistUserMessage?.clientId).toEqual(
      expect.any(String),
    );
    expect(h.supersedeRetriedUserTurn).not.toHaveBeenCalled();
  });

  it('signals an explicit UI retry on both retry shapes (continue prompt and original resend)', async () => {
    // 防漂移锁: 回流信号一度只在发送路径上按文本认 CONTINUE_AFTER_ERROR_PROMPT,
    // 于是零产出重试(重发原文)完全没有信号 —— 最需要回流的那类失败恰好漏掉。
    for (const hasProgress of [true, false]) {
      const h = createHarness();
      const sid = `retry-signal-${String(hasProgress)}`;
      h.setHasAssistantProgressAfter(async () => hasProgress);

      h.coordinator.enqueue(sid, makeItem('q-first', 'original task'));
      await flush();
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
      await flush();

      expect(h.onUiRetry).not.toHaveBeenCalled();
      await h.coordinator.retryLastError(sid);
      await flush();
      expect(h.onUiRetry).toHaveBeenCalledWith(sid, expect.any(String), 'manual', undefined);
      expect(h.onUiRetry).toHaveBeenCalledTimes(1);
    }
  });

  it('retry does not report a user enqueue (it must not invalidate its own reopen)', async () => {
    // 防漂移锁: 渠道回流的作废判据一度按**消息文本**做(非续跑指令即视为无关介入),
    // 而零产出重试重发的是原文 —— 那会让它撤掉自己刚挂上的观察器, 把本能力最主要的
    // 场景又打回原样。判据因此改成**入口**: enqueue 才算新消息, retry 走 unshift。
    const h = createHarness();
    const sid = 'retry-not-enqueue';
    h.setHasAssistantProgressAfter(async () => false);

    h.coordinator.enqueue(sid, makeItem('q-first', 'original task'));
    await flush();
    expect(h.onUserEnqueue).toHaveBeenCalledWith(sid);
    h.onUserEnqueue.mockClear();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    await flush();
    await h.coordinator.retryLastError(sid);
    await flush();

    expect(h.onUiRetry).toHaveBeenCalledWith(sid, expect.any(String), 'manual', undefined);
    expect(h.onUserEnqueue).not.toHaveBeenCalled();
  });

  it('reports tool-sent session inputs as automatic, not as user intervention', async () => {
    // 其他任务经工具投递的消息与 Orca 同属自动输入：撤销旧 retry owner，但不按真人介入上报。
    const h = createHarness();
    const sid = 'session-origin-automatic';
    h.coordinator.enqueue(sid, {
      ...makeItem('q-session', 'follow-up from another task'),
      origin: { kind: 'session', senderSessionId: 'caller', displayText: 'follow-up from another task' },
    });
    await flush();
    expect(h.onAutomaticEnqueue).toHaveBeenCalledWith(sid, expect.objectContaining({ clientId: expect.any(String) }));
    expect(h.onUserEnqueue).not.toHaveBeenCalled();
  });

  it('a continuation prompt enqueue is not reported as an unrelated intervention', async () => {
    // 中断横幅「继续任务」由 renderer 直发 CONTINUE_AFTER_APP_EXIT_PROMPT, 它**先**经
    // enqueue、之后才在 drain 时被认成续跑。无条件作废会把它自己的待续跑记账删掉,
    // 于是那条续跑跑成了却不回流。
    const h = createHarness();
    const sid = 'enqueue-continue-exempt';
    const now = Date.now();
    h.coordinator.enqueue(sid, makeItem('q-continue', CONTINUE_AFTER_APP_EXIT_PROMPT));
    await flush();
    expect(h.onUserEnqueue).not.toHaveBeenCalled();
    expect(h.onUiRetry).toHaveBeenCalledWith(sid, 'q-continue', 'manual');
    // 排序回归：恢复已有消息保留发送时间，但仍通知真人接手（unit）。
    expect(mocks.touchUserSendInDb).not.toHaveBeenCalled();
    expect(h.onUserAction).toHaveBeenCalledWith(sid);
    expect(h.coordinator.getLastUserActionAt(sid)).toBeGreaterThanOrEqual(now);

    // 普通消息照常上报。
    h.coordinator.enqueue(sid, makeItem('q-normal', '顺手问个别的'));
    await flush();
    expect(h.onUserEnqueue).toHaveBeenCalledWith(sid);
    expect(mocks.touchUserSendInDb).toHaveBeenCalledOnce();
  });

  it('previews a user enqueue to Agent Island before sendToAgent starts', async () => {
    const h = createHarness();
    const sid = 'island-preview-before-send';
    const sendStarted = deferred<AgentInputSendResult>();
    h.sendToAgent.mockImplementationOnce(async () => sendStarted.promise);

    h.coordinator.enqueue(sid, makeItem('q-preview', 'start this task'));
    await flush();

    expect(h.previewQueuedUserTurn).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ clientId: 'q-preview', text: 'start this task' }),
    );
    expect(h.previewQueuedUserTurn.mock.invocationCallOrder[0]).toBeLessThan(
      h.sendToAgent.mock.invocationCallOrder[0],
    );

    sendStarted.resolve(sendSuccess());
    await flush();
  });

  it('does not preview a user enqueue that stays queued behind an active turn', async () => {
    const h = createHarness();
    const sid = 'island-preview-queued-behind';
    const sendStarted = deferred<AgentInputSendResult>();
    h.sendToAgent.mockImplementationOnce(async () => sendStarted.promise);

    h.coordinator.enqueue(sid, makeItem('q-first', 'first'));
    await flush();
    expect(h.previewQueuedUserTurn).toHaveBeenCalledTimes(1);
    h.previewQueuedUserTurn.mockClear();

    h.coordinator.enqueue(sid, makeItem('q-second', 'second'));
    await flush();
    expect(h.previewQueuedUserTurn).not.toHaveBeenCalled();

    sendStarted.resolve(sendSuccess());
    await flush();
  });

  it('does not preview automatic enqueues to Agent Island', async () => {
    const h = createHarness();
    const sid = 'island-preview-skip-auto';
    h.coordinator.enqueue(
      sid,
      makeItem('q-orca', 'worker output', {
        origin: { kind: 'orca', senderLabel: 'worker' },
      }),
    );
    await flush();
    expect(h.previewQueuedUserTurn).not.toHaveBeenCalled();
  });

  it('a deduplicated resend does not report a user enqueue', async () => {
    // 弱网 / 移动端的重传带同一个 clientId, 会被幂等去重丢弃 —— 它压根没推进会话。
    // 若在去重**之前**作废记账, 一条延迟到达的旧重传就会删掉之后才装上的、更新的
    // 那笔待续跑记账, 于是下一次显式重试跑成了却不回流。
    const h = createHarness();
    const sid = 'enqueue-dup-no-signal';
    h.coordinator.enqueue(sid, makeItem('q-dup', 'first'));
    await flush();
    expect(h.onUserEnqueue).toHaveBeenCalledTimes(1);

    h.onUserEnqueue.mockClear();
    h.coordinator.enqueue(sid, makeItem('q-dup', 'first'));
    await flush();
    expect(h.onUserEnqueue).not.toHaveBeenCalled();
  });

  it('does not signal a UI retry when there is nothing to recover', async () => {
    const h = createHarness();
    await h.coordinator.retryLastError('retry-signal-noop');
    await flush();
    expect(h.onUiRetry).not.toHaveBeenCalled();
  });

  it('does not signal a UI retry for queue-head recovery (never became a turn)', async () => {
    // queue-head 的那条消息在**派发前**就失败了, 与之前失败的 hook turn 无关。
    // 在它上面发信号会让一条无关的排队桌面消息认领并改写渠道那条旧消息。
    const h = createHarness();
    const sid = 'retry-signal-queue-head';
    const lookupStarted = deferred<void>();
    const lookup = deferred<string | undefined>();
    h.getSdkSessionId.mockImplementationOnce(async () => {
      lookupStarted.resolve();
      return lookup.promise;
    });

    // 会话在派发前被关闭 -> 队头消息回到队列并留下 queue-head recovery。
    h.coordinator.enqueue(sid, makeItem('q-first', 'first'));
    await lookupStarted.promise;
    h.coordinator.onSessionClosed(sid);
    lookup.resolve('sdk-session');
    await flush();

    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(latestProjection(h.projections).recovery).toEqual({
      kind: 'queue-head',
      clientId: 'q-first',
    });
    await h.coordinator.retryLastError(sid);
    await flush();
    expect(h.onUiRetry).not.toHaveBeenCalled();
  });

  it('ui continue with a queue-head recovery resends the failed head, skips onUiRetry, and drops the synthetic continue', async () => {
    const h = createHarness();
    const sid = 'ui-continue-queue-head';
    h.sendToAgent.mockResolvedValueOnce(hostSendFailure('SEND_FAILED', 'boom'));

    h.coordinator.enqueue(sid, makeItem('q-head', 'never dispatched'));
    await flush();
    expect(latestProjection(h.projections).recovery).toEqual({
      kind: 'queue-head',
      clientId: 'q-head',
    });

    // UI「继续」按钮(sendUiTrigger → enqueue CONTINUE_AFTER_ERROR_PROMPT):
    // 等价 retryLastError 重发队首 A,合成 continue 项不入队/不派发;
    // queue-head 从未成为 turn,与 retryLastError 同口径**不**发 onUiRetry。
    h.sendToAgent.mockResolvedValueOnce(sendSuccess());
    // text 是 CONTINUE_AFTER_ERROR_PROMPT → enqueue 入口 captureOriginalSyntheticTrigger
    // 自动识别为 'continue'(isUiContinuationItem 判定),无需也不能显式赋值。
    const continueItem = makeItem('q-continue', CONTINUE_AFTER_ERROR_PROMPT);
    h.previewQueuedUserTurn.mockClear();
    h.coordinator.enqueue(sid, continueItem);
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.recovery).toBeNull();
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual([]);
    // 第二次派发的是队首 A(never dispatched),不是 continue 项。
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: 'never dispatched',
    });
    // queue-head 从不发 onUiRetry(与 retryLastError 语义一致)。
    expect(h.onUiRetry).not.toHaveBeenCalled();
    expect(h.previewQueuedUserTurn).not.toHaveBeenCalled();
    expect(mocks.touchUserSendInDb).toHaveBeenCalledTimes(1);
    expect(h.onUserAction).toHaveBeenCalledTimes(2);
  });

  it('queue-head retry never substitutes the continue prompt and redrains the original head', async () => {
    const h = createHarness();
    const sid = 'retry-continue-queue-head';
    h.setHasAssistantProgressAfter(async () => true);
    h.sendToAgent.mockResolvedValueOnce(hostSendFailure('SEND_FAILED', 'boom'));

    h.coordinator.enqueue(sid, makeItem('q-head', 'never dispatched'));
    await flush();
    expect(latestProjection(h.projections).recovery).toEqual({
      kind: 'queue-head',
      clientId: 'q-head',
    });

    // The device picker can still hold the ID of a previously withdrawn head.
    await h.coordinator.retryLastError(sid, 'previous-head');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).recovery).toMatchObject({ clientId: 'q-head' });

    const send = h.sendToAgent.getMockImplementation()!;
    h.sendToAgent.mockImplementationOnce(async (...args) => {
      expect(h.coordinator.takeRetrySwitchRevision(sid, 'previous-head')).toBeUndefined();
      expect(h.coordinator.takeRetrySwitchRevision(sid, 'q-head')).toBe(2);
      expect(h.coordinator.takeRetrySwitchRevision(sid, 'q-head')).toBeUndefined();
      return send(...args);
    });
    await h.coordinator.retryLastError(sid, 'q-head', 2);
    await flush();

    // 队首消息从未送达 agent,续跑语义不成立 —— 必须原样重发。
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'never dispatched' });
    expect(mocks.touchUserSendInDb).toHaveBeenCalledTimes(1);
    expect(h.onUserAction).toHaveBeenCalledTimes(2);
  });

  it('enqueue after a terminal error abandons the active-turn retry and dispatches the new message', async () => {
    const h = createHarness();
    const sid = 'enqueue-abandons-active-turn-retry';

    h.coordinator.enqueue(sid, makeItem('q-first', 'original task'));
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    await flush();
    expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');

    // 错误态下发新消息 = 用行动放弃重试:recovery/错误横幅清掉,新消息直接派发,
    // 不再默默排队等重试按钮(2026-07-13 假停止排队问题的产品语义修正)。
    h.coordinator.enqueue(sid, makeItem('q-next', 'brand new message'));
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.recovery).toBeNull();
    expect(projection.error).toBeNull();
    expect(projection.pendingQueue).toHaveLength(0);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: 'brand new message',
    });

    // 新输入之后再点「重试」:recovery 已被放弃,retryLastError 必须 no-op,不得双发。
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    await h.coordinator.retryLastError(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
  });

  // P3-3 (#14058), unit: the production enqueue must retain a failed user
  // head alongside projected history while letting the new input dispatch.
  it('explicit user input keeps the failed queue head unsent and dispatches the new message', async () => {
    const h = createHarness();
    const sid = 'enqueue-unlocks-queue-head-recovery';
    h.sendToAgent.mockResolvedValueOnce(hostSendFailure('SEND_FAILED', 'boom'));

    h.coordinator.enqueue(sid, makeItem('q-head', 'never dispatched'));
    await flush();
    expect(latestProjection(h.projections).recovery).toEqual({
      kind: 'queue-head',
      clientId: 'q-head',
    });

    const discarded: string[] = [];
    h.onDiscardedQueuedMessage.mockImplementation((_sid, item) => {
      discarded.push(item.clientId);
    });
    h.sendToAgent.mockResolvedValueOnce(sendSuccess());
    h.coordinator.enqueue(sid, makeItem('q-second', 'later message'));
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.recovery).toBeNull();
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual([]);
    expect(projection.unsentInputs?.map(({ item }) => [item.clientId, item.text])).toEqual([
      ['q-head', 'never dispatched'],
    ]);
    expect(discarded).toEqual([]);
    // 新消息 B 派发(而非静默重发 A):sendToAgent 第二次收到的是 B 的正文。
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: 'later message',
    });
  });

  // #14119: a retry of A must make progress even if the later B failed. The
  // two recovery boundaries differ in whether B already has a history row.
  it.each(['active-turn', 'queue-head'] as const)('retrying an unsent input releases a later %s failure', async (kind) => {
    const write = deferred<void>();
    const h = createHarness({ awaitQueuePersistence: () => write.promise });
    const sid = `retry-unsent-after-${kind}`;
    h.sendToAgent.mockResolvedValueOnce(hostSendFailure('SEND_FAILED', 'before dispatch'));
    h.coordinator.enqueue(sid, makeItem('a', 'earlier message'));
    await flush();

    if (kind === 'queue-head') h.sendToAgent.mockResolvedValueOnce(hostSendFailure('SEND_FAILED', 'later dispatch failed'));
    h.coordinator.enqueue(sid, makeItem('b', 'later message'));
    await flush();
    if (kind === 'active-turn') {
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', 'later turn failed');
      await flush();
    }
    const interrupted = latestProjection(h.projections);
    expect(interrupted.recovery?.kind).toBe(kind);

    const generation = interrupted.unsentInputs![0]!.generation;
    const retry = h.coordinator.mutateUnsentInput(sid, { clientId: 'a', action: 'retry', generation });
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    write.resolve();
    await retry;
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.recovery).toBeNull();
    expect(projection.unsentInputs?.map(({ item }) => item.clientId) ?? []).toEqual(kind === 'queue-head' ? ['b'] : []);
    expect(h.sendToAgent).toHaveBeenCalledTimes(3);
    expect(h.sendToAgent.mock.calls[2]?.[1]).toEqual({ type: 'user', content: 'earlier message' });
  });

  it.each([
    { kind: 'scheduler', scheduleId: 's1', scheduleName: 's1' } as const,
    { kind: 'orca', senderLabel: 'worker-1' } as const,
  ])('automatic input ($kind) does not unlock a queue-head recovery', async (origin) => {
    const h = createHarness();
    const sid = `automatic-preserves-queue-head-recovery-${origin.kind}`;
    h.sendToAgent.mockResolvedValueOnce(hostSendFailure('SEND_FAILED', 'boom'));

    h.coordinator.enqueue(sid, makeItem('q-head', 'never dispatched'));
    await flush();
    expect(latestProjection(h.projections).recovery).toEqual({
      kind: 'queue-head',
      clientId: 'q-head',
    });

    // 自动来源(scheduler / orca)不代表用户表态,维持「不清」语义。
    const autoItem = makeItem(`q-${origin.kind}`, `${origin.kind} prompt`);
    autoItem.origin = origin as never;
    h.coordinator.enqueue(sid, autoItem);
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.recovery).toEqual({ kind: 'queue-head', clientId: 'q-head' });
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual([
      'q-head',
      `q-${origin.kind}`,
    ]);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  });

  it('does not clear a queue-head recovery when compact is requested', async () => {
    const h = createHarness();
    const sid = 'compact-preserves-recovery';
    const failed = makeItem('q-failed', 'failed');
    h.sendToAgent.mockRejectedValueOnce(new Error('send failed'));

    h.coordinator.enqueue(sid, failed);
    await flush();

    const before = latestProjection(h.projections);
    expect(before.recovery).toEqual({ kind: 'queue-head', clientId: 'q-failed' });

    h.sendToAgent.mockClear();
    await h.coordinator.compact(sid, makeItem('q-compact', 'ignored').createOpts);
    await flush();

    const after = latestProjection(h.projections);
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(after.recovery).toEqual({ kind: 'queue-head', clientId: 'q-failed' });
    expect(after.errorRetryText).toBe('failed');
  });

  it('abandons an idle active-turn recovery and dispatches compact immediately', async () => {
    const h = createHarness();
    const sid = 'compact-abandons-idle-active-turn-recovery';

    h.coordinator.enqueue(sid, makeItem('q-failed', 'failed'));
    await flush();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'context window exhausted');
    await flush();
    expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');

    await h.coordinator.compact(sid, makeItem('q-compact', 'ignored').createOpts);
    await flush();

    const projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: '/compact' });
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await h.coordinator.retryLastError(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
  });

  it('queues compact after abandoning active-turn recovery while the dispatch boundary is still busy', async () => {
    const h = createHarness();
    const sid = 'compact-queues-after-active-turn-recovery';

    h.coordinator.enqueue(sid, makeItem('q-failed', 'failed'));
    await flush();

    h.coordinator.onTurnEvent(sid, 'error', 'context window exhausted');
    await flush();
    expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');

    await h.coordinator.compact(sid, makeItem('q-compact', 'ignored').createOpts);
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: '/compact' });
    expect(projection.recovery).toBeNull();
  });

  it('wakes queued turns after compact dispatch failure releases the active turn', async () => {
    const h = createHarness();
    const sid = 'compact-failure-wakes-queue';
    const compactFailed = deferred<AgentInputSendResult>();
    h.sendToAgent.mockImplementationOnce(async () => compactFailed.promise);

    const compactPromise = h.coordinator.compact(sid, makeItem('q-compact', 'ignored').createOpts);
    await flush();

    h.coordinator.enqueue(sid, makeItem('q-next', 'next'));
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    compactFailed.resolve(sessionDispatchFailure('COMPACT/dispatch'));
    await compactPromise;
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'next' });
  });

  // Unit regression: switching Codex -> Claude during send preparation closed the old
  // runtime and synthesized done for the new input. Existing close tests never sent a
  // later quota error, so the missing Retry + automatic wait went unnoticed.
  it('keeps retry and quota waiting for the first turn after a pre-dispatch runtime rebuild', async () => {
    const h = createHarness();
    const sid = 'quota-after-runtime-rebuild';
    h.sendToAgent.mockImplementationOnce(async (_sid, _msg, _opts, sendOpts) => {
      h.coordinator.onSessionClosed(sid, { preserveInputBoundary: true });
      expect(sendOpts.signal?.aborted).toBe(false);
      h.setTurnSessionIdentity({ instanceId: 'replacement-session' });
      await persistQueuedUserMessage(sid, sendOpts);
      sendOpts.onVendorTurnReserved?.(0);
      h.setRunning(true);
      return sendSuccess();
    });
    h.coordinator.enqueue(sid, makeItem('first-on-claude', 'original task'));
    await flush();
    expect(h.coordinator.getActiveInputClientId(sid)).toBe('first-on-claude');

    h.setRunning(false);
    const message = "You've hit your 5-hour limit · resets 2:30am (Pacific/Auckland)";
    h.coordinator.onTurnEvent(sid, 'error', message, { sdkError: 'rate_limit' });
    h.coordinator.onTurnEvent(sid, 'done');
    const candidate = h.onUsageLimitedTurnError.mock.calls.at(-1)?.[3] as number;
    expect(candidate).toEqual(expect.any(Number));
    expect(h.coordinator.armUsageLimitWait(sid, candidate, 9_000_000)).toBe(true);
    expect(h.coordinator.getProjection(sid)).toMatchObject({
      error: message,
      errorRetryText: expect.any(String),
      recovery: { kind: 'active-turn' },
      usageLimitWait: { resumeAt: 9_000_000 },
    });
    await h.coordinator.retryLastError(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.coordinator.getProjection(sid).usageLimitWait).toBeNull();
  });

  it('releases a failed pre-dispatch rebuild into manual retry instead of leaving the input busy', async () => {
    const h = createHarness();
    const sid = 'failed-runtime-rebuild';
    h.sendToAgent.mockImplementationOnce(async () => {
      h.coordinator.onSessionClosed(sid, { preserveInputBoundary: true });
      throw new Error('Replacement runtime could not start');
    });
    h.coordinator.enqueue(sid, makeItem('retry-rebuild', 'original task'));
    await flush();
    expect(h.coordinator.getActiveInputClientId(sid)).toBeNull();
    expect(h.coordinator.getProjection(sid)).toMatchObject({
      error: 'Replacement runtime could not start',
      recovery: { kind: 'queue-head' },
    });
    await h.coordinator.retryLastError(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.coordinator.getActiveInputClientId(sid)).toBe('retry-rebuild');
  });

  // 回归测试：deferred runtime-refresh（closeAfterCurrentTurn）在下一条排队消息尚处
  // pre-send 准备期（getSdkSessionId 未返回、sendStarted=false）时完成关闭，不得把新输入误判为
  // 「Session closed before dispatch completed」。最小失败输入：getSdkSessionId 挂起期间收到
  // onSessionClosed(sid, { preserveInputBoundary: true, wakeQueuedInput: true })。tier: unit。
  it('keeps an in-flight pre-send drain alive when a runtime-refresh close finishes before sendToAgent starts', async () => {
    const sdkIdGate = deferred<string | undefined>();
    const h = createHarness();
    h.getSdkSessionId.mockImplementationOnce(() => sdkIdGate.promise);
    const sid = 'runtime-refresh-before-send-started';
    h.coordinator.enqueue(sid, makeItem('queued-after-refresh', 'continue work'));
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();

    h.coordinator.onSessionClosed(sid, { preserveInputBoundary: true, wakeQueuedInput: true });
    expect(h.coordinator.getProjection(sid).error).toBeNull();
    expect(h.coordinator.getProjection(sid).recovery).toBeNull();

    sdkIdGate.resolve('sdk-session-1');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(h.coordinator.getActiveInputClientId(sid)).toBe('queued-after-refresh');
    expect(h.coordinator.getProjection(sid).error).toBeNull();
  });

  // 回归测试：deferred runtime-refresh 在 turn-done 的 queueMicrotask 尚未执行前就完成关闭，
  // onSessionClosed 取消了原微任务后仍须通过 wakeQueuedInput 重新唤醒队列。tier: unit。
  it('re-drains queued input when a runtime-refresh close completes before turn-done microtask runs', async () => {
    const h = createHarness();
    const sid = 'runtime-refresh-before-turn-done-microtask';
    h.coordinator.enqueue(sid, makeItem('turn-1', 'first'));
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    h.coordinator.enqueue(sid, makeItem('turn-2', 'second'));
    h.setRunning(false);
    // 同一个 tick 内：turn-done 刚排入 microtask，紧接着 deferred close 同步收尾。
    h.coordinator.onTurnEvent(sid, 'done');
    h.coordinator.onSessionClosed(sid, { preserveInputBoundary: true, wakeQueuedInput: true });
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.coordinator.getActiveInputClientId(sid)).toBe('turn-2');
    expect(h.coordinator.getProjection(sid).error).toBeNull();
  });

  it('preserveInputBoundary keeps the signal alive but still settles an already-reserved turn (#1930)', async () => {
    const h = createHarness();
    const sid = 'session-close-preserve-input-boundary';
    const sendStarted = deferred<void>();
    const sendGate = deferred<AgentInputSendResult>();
    let capturedSignal: AbortSignal | undefined;
    h.sendToAgent.mockImplementationOnce(async (_sid, _msg, _createOpts, sendOpts) => {
      capturedSignal = sendOpts?.signal;
      sendOpts.onVendorTurnReserved?.(0);
      sendStarted.resolve();
      return sendGate.promise;
    });

    // 发送进行中(activeTurn 非空,持有 input boundary signal)。
    const sendPromise = h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
    await sendStarted.promise;
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    // rehydrate 窗口内 close:preserveInputBoundary=true → signal 不被 abort。
    h.coordinator.onSessionClosed(sid, { preserveInputBoundary: true });
    await flush();
    expect(capturedSignal?.aborted).toBe(false);

    // 但其余清理照常:activeTurn 已清,新消息可排队。
    h.sendToAgent.mockResolvedValueOnce(sendSuccess());
    h.coordinator.enqueue(sid, makeItem('q-2', 'second'));
    sendGate.resolve(sendSuccess());
    await sendPromise;
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
  });

  it('aborts the input boundary on plain session close (no preserve flag)', async () => {
    const h = createHarness();
    const sid = 'session-close-aborts-input-boundary';
    const sendStarted = deferred<void>();
    let capturedSignal: AbortSignal | undefined;
    h.sendToAgent.mockImplementationOnce(async (_sid, _msg, _createOpts, sendOpts) => {
      capturedSignal = sendOpts?.signal;
      sendStarted.resolve();
      return new Promise<AgentInputSendResult>(() => undefined); // 永不 resolve
    });

    h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
    await sendStarted.promise;
    await flush();
    expect(capturedSignal?.aborted).toBe(false);

    // 普通 close(无 preserve)→ abort input boundary。
    h.coordinator.onSessionClosed(sid);
    await flush();
    expect(capturedSignal?.aborted).toBe(true);
  });

  describe('unexpected close without a terminal event', () => {
    // 远端 Agent 断连 / 进程退出时 Session 自行关闭,不发 done:排队消息只能靠
    // close 收口时唤醒,否则会静默滞留到用户再次操作。
    async function closeWithQueuedInput(
      sid: string,
      close: (h: ReturnType<typeof createHarness>) => void,
      beforeClose?: (h: ReturnType<typeof createHarness>) => void,
    ) {
      const h = createHarness();
      h.coordinator.enqueue(sid, makeItem('q-running', 'first'));
      await flush();
      h.coordinator.enqueue(sid, makeItem('q-waiting', 'second'));
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(h.coordinator.getProjection(sid).pendingQueue.map((item) => item.clientId)).toEqual([
        'q-waiting',
      ]);
      beforeClose?.(h);
      h.setRunning(false);
      close(h);
      await flush();
      return h;
    }

    it('dispatches the queued head when the close asks to wake queued input', async () => {
      const sid = 'unexpected-close-wakes-queue';
      const h = await closeWithQueuedInput(sid, (harness) =>
        harness.coordinator.onSessionClosed(sid, { wakeQueuedInput: true }),
      );

      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'second' });
      expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
    });

    it('keeps the queue waiting on a plain close', async () => {
      const sid = 'plain-close-keeps-queue';
      const h = await closeWithQueuedInput(sid, (harness) => harness.coordinator.onSessionClosed(sid));

      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(h.coordinator.getProjection(sid).pendingQueue.map((item) => item.clientId)).toEqual([
        'q-waiting',
      ]);
    });

    it('does not dispatch a queue the user paused with Stop', async () => {
      const sid = 'unexpected-close-respects-paused-queue';
      const h = await closeWithQueuedInput(
        sid,
        (harness) => harness.coordinator.onSessionClosed(sid, { wakeQueuedInput: true }),
        (harness) => harness.coordinator.stop(sid, { keepQueue: true, pauseQueue: true }),
      );

      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      const projection = h.coordinator.getProjection(sid);
      expect(projection.queuePaused).toBe(true);
      expect(projection.pendingQueue.map((item) => item.clientId)).toEqual(['q-waiting']);
    });
  });

  it('releases compact active turn when close races before dispatch outcome', async () => {
    const h = createHarness();
    const sid = 'compact-close-before-dispatch-outcome';
    const compactAccepted = deferred<AgentInputSendResult>();
    h.sendToAgent.mockImplementationOnce(async () => compactAccepted.promise);

    const compactPromise = h.coordinator.compact(sid, makeItem('q-compact', 'ignored').createOpts);
    await flush();

    h.coordinator.enqueue(sid, makeItem('q-next', 'next'));
    h.coordinator.onSessionClosed(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    compactAccepted.resolve(sendSuccess());
    await compactPromise;
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'next' });
  });

  it('discards a scheduled prompt after preparation fails and lets the next message run', async () => {
    const h = createHarness();
    const sid = 'scheduler-preparation-failed';
    const error = new Error('target window cannot be prepared');
    const onPreparationFailed = vi.fn();
    const onPreparing = vi.fn(async () => { throw error; });
    const preparations = new Map([['scheduled', { onPreparing, onPreparationFailed }]]);
    const dispatched: string[] = [];
    h.sendToAgent.mockImplementation(async (sessionId, _message, _create, opts) => {
      const clientId = opts.persistUserMessage?.clientId;
      await runSchedulerQueuedPreparation(clientId, preparations, () => {});
      await persistQueuedUserMessage(sessionId, opts);
      dispatched.push(clientId!);
      return sendSuccess();
    });
    h.coordinator.enqueue(sid, makeItem('scheduled', 'scheduled work', {
      origin: { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: 'Check' },
    }));
    h.coordinator.enqueue(sid, makeItem('following', 'user message'));
    await vi.waitFor(() => expect(dispatched).toEqual(['following']));

    expect(onPreparationFailed).toHaveBeenCalledExactlyOnceWith(error);
    expect(onPreparing).toHaveBeenCalledOnce();
    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledExactlyOnceWith(
      sid, expect.objectContaining({ clientId: 'scheduled' }),
    );
    expect(h.coordinator.hasQueuedItemWhere(sid, item => item.clientId === 'scheduled',
      { includeRecovery: true })).toBe(false);
    expect(latestProjection(h.projections).recovery).toBeNull();
    expect(dispatched).toEqual(['following']);
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    h.coordinator.retryLastError(sid);
    await flush();
    expect(dispatched).toEqual(['following']);
  });

  it.each([true, false])('waits for the account device before sending the original queue head (cancel=%s)', async cancel => {
    const harness = createHarness();
    const sessionId = 'remote-admission';
    harness.sendToAgent.mockRejectedValueOnce(new RemoteAccountReadUnavailable('peer-a', new Error('timeout')));
    harness.coordinator.enqueue(sessionId, makeItem('input-a', 'original'), { manualUiSend: true });
    await flush();
    expect(latestProjection(harness.projections)).toMatchObject({
      error: null, pendingQueue: [{ clientId: 'input-a', waitingForRemoteAccount: true }],
    });
    harness.coordinator.enqueue(sessionId, makeItem('input-b', 'next'), { manualUiSend: true });
    await flush();
    expect(latestProjection(harness.projections)).toMatchObject({
      error: null, pendingQueue: [
        { clientId: 'input-a', waitingForRemoteAccount: true },
        { clientId: 'input-b' },
      ],
    });
    expect(harness.onDiscardedQueuedMessage).not.toHaveBeenCalled();
    harness.coordinator.onRemoteAccountDeviceReady('peer-b');
    await flush();
    expect(harness.sendToAgent).toHaveBeenCalledTimes(1);
    if (cancel) harness.coordinator.remove(sessionId, 'input-a');
    harness.coordinator.onRemoteAccountDeviceReady('peer-a');
    harness.coordinator.onRemoteAccountDeviceReady('peer-a');
    await flush();
    expect(harness.sendToAgent).toHaveBeenCalledTimes(2);
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(mocks.createMessage).toHaveBeenNthCalledWith(
      1, sessionId, expect.objectContaining({ clientId: cancel ? 'input-b' : 'input-a' }), expect.anything(),
    );
    if (!cancel) {
      harness.setRunning(false);
      harness.coordinator.onTurnEvent(sessionId, 'done');
      await flush();
      expect(mocks.createMessage).toHaveBeenCalledTimes(2);
      expect(mocks.createMessage).toHaveBeenNthCalledWith(
        2, sessionId, expect.objectContaining({ clientId: 'input-b' }), expect.anything(),
      );
    }
  });

  it('releases the old wait when a priority input takes the queue head', async () => {
    const harness = createHarness();
    const sessionId = 'remote-admission';
    harness.sendToAgent.mockRejectedValueOnce(new RemoteAccountReadUnavailable('peer-a', new Error('timeout')));
    harness.coordinator.enqueue(sessionId, makeItem('input-a', 'original'), { manualUiSend: true });
    await flush();
    harness.coordinator.reserveNextInput(sessionId, makeItem('priority', 'priority'));
    await flush();
    expect(latestProjection(harness.projections).pendingQueue.map(item => item.clientId)).toEqual(['input-a']);
    expect(harness.onDiscardedQueuedMessage).not.toHaveBeenCalled();
    harness.setRunning(false);
    harness.coordinator.onTurnEvent(sessionId, 'done');
    await flush();
    expect(mocks.createMessage).toHaveBeenNthCalledWith(
      1, sessionId, expect.objectContaining({ clientId: 'priority' }), expect.anything(),
    );
    expect(mocks.createMessage).toHaveBeenNthCalledWith(
      2, sessionId, expect.objectContaining({ clientId: 'input-a' }), expect.anything(),
    );
  });

  it('rechecks only once without a device event and never dispatches a cancelled wait', async () => {
    vi.useFakeTimers();
    try {
      const harness = createHarness();
      const sessionId = 'remote-admission';
      const unavailable = new RemoteAccountReadUnavailable('peer-a', new Error('timeout'));
      harness.sendToAgent.mockRejectedValue(unavailable);
      harness.coordinator.enqueue(sessionId, makeItem('input-a', 'original'), { manualUiSend: true });
      await flush();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(harness.sendToAgent).toHaveBeenCalledTimes(2);
      expect(latestProjection(harness.projections)).toMatchObject({
        error: null, pendingQueue: [{ clientId: 'input-a', waitingForRemoteAccount: true }],
      });
      harness.coordinator.remove(sessionId, 'input-a');
      harness.coordinator.onRemoteAccountDeviceReady('peer-a');
      await flush();
      expect(harness.sendToAgent).toHaveBeenCalledTimes(2);
      expect(mocks.createMessage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rolls back every pre-accept send failure to the queue head and retries by typed recovery', async () => {
    const h = createHarness();
    const sid = 'send-rollback';
    const first = makeItem('q-1', 'first');

    h.sendToAgent.mockRejectedValueOnce(new Error('ipc down'));

    h.coordinator.enqueue(sid, first);
    await flush();

    let projection = latestProjection(h.projections);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);
    expect(projection.error).toBe('ipc down');
    expect(projection.recovery).toEqual({ kind: 'queue-head', clientId: 'q-1' });
    expect(projection.errorRetryText).toBe('first');
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(h.onRejectedUserTurn).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ clientId: 'q-1' }),
    );

    h.coordinator.retryLastError(sid);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(projection.pendingQueue).toHaveLength(0);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
  });

  it('preserves the Pi image-capability marker for display-side localization', async () => {
    const h = createHarness();
    const sid = 'pi-image-capability';
    h.sendToAgent.mockRejectedValueOnce(
      Object.assign(new Error('[PI_IMAGE_INPUT_UNSUPPORTED] image input disabled'), {
        code: 'PI_IMAGE_INPUT_UNSUPPORTED',
      }),
    );

    h.coordinator.enqueue(sid, makeItem('q-image', 'describe the screenshot'));
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.error).toBe('[PI_IMAGE_INPUT_UNSUPPORTED] image input disabled');
    expect(projection.pendingQueue.map((item) => item.clientId)).toEqual(['q-image']);
    expect(projection.recovery).toEqual({ kind: 'queue-head', clientId: 'q-image' });
  });

  it('retries a queue-head recovery when an external live reservation clears without a terminal event', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'queue-head-retry-external-reservation';
      const first = makeItem('q-1', 'first');

      h.sendToAgent.mockRejectedValueOnce(new Error('ipc down'));

      h.coordinator.enqueue(sid, first);
      await flush();

      let projection = latestProjection(h.projections);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);
      expect(projection.recovery).toEqual({ kind: 'queue-head', clientId: 'q-1' });

      h.setRunning(true);
      h.coordinator.retryLastError(sid);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setRunning(false);
      await vi.advanceTimersByTimeAsync(300);
      await flush();

      projection = latestProjection(h.projections);
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'first' });
      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
      expect(projection.pendingQueue).toEqual([]);
      expect(projection.error).toBeNull();
      expect(projection.recovery).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries an active-turn recovery when an external live reservation clears without a terminal event', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'active-turn-retry-external-reservation';
      const first = makeItem('q-1', 'first');

      h.coordinator.enqueue(sid, first);
      await flush();

      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
      await flush();

      let projection = latestProjection(h.projections);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(projection.recovery).toEqual({ kind: 'active-turn', item: first });

      h.setRunning(true);
      h.coordinator.retryLastError(sid);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setRunning(false);
      await vi.advanceTimersByTimeAsync(300);
      await flush();

      projection = latestProjection(h.projections);
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'first' });
      expect(mocks.createMessage).toHaveBeenCalledTimes(2);
      expect(projection.pendingQueue).toEqual([]);
      expect(projection.error).toBeNull();
      expect(projection.recovery).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  // #12531 / unit with SQLite: the existing live failure test never reloads the
  // queue. Inject a lazy-create refusal and reopen through queue restoration.
  it.each(['unchanged', 'route changed', 'head replaced', 'head reordered', 'ordinary queue'] as const)(
    'reopens a persisted queue with the appropriate refusal hint (%s)', async scenario => {
      const sid = 'remote-route-refusal';
      const reason = '[REMOTE_COMPAT_MODE_UNSUPPORTED]';
      const sqlite = new Database(':memory:');
      sqlite.exec('CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER)');
      setCurrentDbClient({ drizzle: drizzle(sqlite) } as unknown as DbClient, 'queue-refusal-test');
      try {
        const live = createHarness();
        live.persistQueueSnapshot.mockImplementation(saveAgentInputQueueSnapshot);
        live.setLoadQueueSnapshot(loadAgentInputQueueSnapshot);
        await live.coordinator.ensureQueueRestored(sid);
        if (scenario === 'ordinary queue' || scenario === 'head reordered') live.setRunning(true);
        if (scenario !== 'ordinary queue') {
          live.sendToAgent.mockResolvedValueOnce(hostSendFailure('LAZY_CREATE_FAILED', `${reason} private provider details`));
        }
        const item = makeItem('original', 'first');
        if (scenario === 'ordinary queue') Object.assign(item, { dispatchRefusal: reason.slice(1, -1) });
        live.coordinator.enqueue(sid, item);
        if (scenario === 'head reordered') {
          live.coordinator.enqueue(sid, makeItem('later', 'second'));
          live.setRunning(false);
          live.coordinator.onTurnEvent(sid, 'done');
        }
        await flush();
        if (scenario !== 'ordinary queue') {
          expect(live.coordinator.getProjection(sid).error).toContain(reason);
          expect(live.sendToAgent).toHaveBeenCalledOnce();
        }
        if (scenario === 'route changed') {
          live.coordinator.refreshQueuedRoute(sid, { model: 'new-model', providerId: 'new-provider' });
        }
        if (scenario === 'head replaced') {
          live.setRunning(true);
          live.coordinator.enqueue(sid, makeItem('later', 'second'));
        }
        if (scenario === 'head reordered') live.coordinator.move(sid, 'later', 0);
        live.coordinator.onSessionClosed(sid);
        await awaitAgentInputQueueSnapshotPersistence(sid);
        const payload = sqlite.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?')
          .pluck().get(sid);
        expect(payload).not.toContain('private provider details');
        if (scenario === 'ordinary queue') expect(payload).not.toContain('dispatchRefusal');

        const reopened = createHarness();
        reopened.setLoadQueueSnapshot(loadAgentInputQueueSnapshot);
        await reopened.coordinator.ensureQueueRestored(sid);
        const projection = reopened.coordinator.getProjection(sid);
        const expectedIds = scenario === 'head reordered' ? ['later', 'original']
          : scenario === 'head replaced' ? ['later'] : ['original'];
        expect(projection.pendingQueue.map(item => item.clientId)).toEqual(expectedIds);
        expect(projection.queuePaused).toBe(true);
        expect(reopened.sendToAgent).not.toHaveBeenCalled();
        expect(mocks.createMessage).not.toHaveBeenCalled();
        expect(projection.error).toBe(scenario === 'unchanged' ? reason : null);
        expect(projection.recovery).toBeNull();
        expect(projection.errorRetryText).toBeNull();
        if (scenario === 'route changed') {
          reopened.coordinator.resume(sid);
          await flush();
          expect(reopened.sendToAgent).toHaveBeenCalledOnce();
          expect(reopened.sendToAgent.mock.calls[0][2]).toMatchObject({
            model: 'new-model', providerId: 'new-provider',
          });
          expect(reopened.sendToAgent.mock.calls[0][3].persistUserMessage?.clientId).toBe('original');
        }
      } finally {
        clearCurrentDbClient();
        sqlite.close();
      }
    },
  );

  // #13817, unit: an execution host rejects the first of two queued assignments before persistence.
  // A repeated retry must consume the original once and leave the following assignment in order.
  it('retries the failed subscription queue head once before the next assignment', async () => {
    const h = createHarness();
    const sid = 'remote-worker';
    h.sendToAgent.mockResolvedValueOnce(hostSendFailure('LAZY_CREATE_FAILED', '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]'));
    h.coordinator.enqueue(sid, makeItem('first', 'first assignment'));
    h.coordinator.enqueue(sid, makeItem('second', 'second assignment'));
    await flush();
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['first', 'second']);
    await Promise.all([h.coordinator.retryLastError(sid, 'first'), h.coordinator.retryLastError(sid, 'first')]);
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(h.onDispatchedUserTurn.mock.calls.map(([, item]) => item.clientId)).toEqual(['first', 'second']);
    expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
  });

  it.each(['WORKDIR_MISSING', 'LAZY_CREATE_FAILED'] as const)('keeps %s recoverable without leaving an active turn', async code => {
    const h = createHarness();
    const sid = 'host-preflight-failure';
    const first = makeItem('q-1', 'first');

    h.sendToAgent.mockResolvedValueOnce(
      hostSendFailure(code, 'session preparation failed'),
    );

    h.coordinator.enqueue(sid, first);
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);
    expect(projection.recovery).toEqual({ kind: 'queue-head', clientId: 'q-1' });
    expect(projection.error).toContain(code);
    expect(projection.error).toContain('session preparation failed');
    expect(h.coordinator.hasActiveTurnForRewind(sid)).toBe(false);
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestWarnPayload()).toEqual(
      expect.objectContaining({
        kind: 'host-send',
        code,
        clientId: 'q-1',
      }),
    );
  });

  it('keeps a maker-core dispatch failure recoverable with session-dispatch reason and no dispatch', async () => {
    const h = createHarness();
    const sid = 'session-dispatch-failure';
    const first = makeItem('q-1', 'first');

    h.sendToAgent.mockResolvedValueOnce(
      sessionDispatchFailure('SEND/session-dispatch-failure/send'),
    );

    h.coordinator.enqueue(sid, first);
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);
    expect(projection.recovery).toEqual({ kind: 'queue-head', clientId: 'q-1' });
    expect(projection.error).toContain('cancelled-before-dispatch');
    expect(projection.error).toContain('SEND/session-dispatch-failure/send');
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestWarnPayload()).toEqual(
      expect.objectContaining({
        kind: 'session-dispatch',
        source: 'maker-ipc',
        reason: 'cancelled-before-dispatch',
        context: 'SEND/session-dispatch-failure/send',
        clientId: 'q-1',
      }),
    );
  });

  it('does not collapse host and maker-core dispatch failures into the same recovery text or log reason', async () => {
    const host = createHarness();
    const dispatch = createHarness();

    host.sendToAgent.mockResolvedValueOnce(
      hostSendFailure('WORKDIR_MISSING', 'working directory is missing'),
    );
    host.coordinator.enqueue('host-failure-reason', makeItem('host-q', 'host'));
    await flush();
    const hostProjection = latestProjection(host.projections);
    const hostWarn = latestWarnPayload();

    dispatch.sendToAgent.mockResolvedValueOnce(
      sessionDispatchFailure('SEND/dispatch-failure-reason/send'),
    );
    dispatch.coordinator.enqueue('dispatch-failure-reason', makeItem('dispatch-q', 'dispatch'));
    await flush();
    const dispatchProjection = latestProjection(dispatch.projections);
    const dispatchWarn = latestWarnPayload();

    expect(hostProjection.error).not.toBe(dispatchProjection.error);
    expect(hostWarn).toEqual(
      expect.objectContaining({ kind: 'host-send', code: 'WORKDIR_MISSING' }),
    );
    expect(dispatchWarn).toEqual(
      expect.objectContaining({
        kind: 'session-dispatch',
        reason: 'cancelled-before-dispatch',
      }),
    );
  });

  it('keeps a failed head after dismissing the error and discards it only on explicit delete', async () => {
    const h = createHarness();
    const sid = 'send-rollback-user-input-unlocks';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');

    h.sendToAgent.mockRejectedValueOnce(new Error('ipc down'));

    h.coordinator.enqueue(sid, first);
    await flush();

    h.coordinator.clearError(sid);
    h.sendToAgent.mockResolvedValueOnce(sendSuccess());
    h.coordinator.enqueue(sid, second);
    await flush();

    const projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
    expect(projection.pendingQueue.map((q) => q.text)).toEqual([]);
    const [unsent] = projection.unsentInputs!;
    expect(unsent.item.clientId).toBe('q-1');
    expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
    const action = { clientId: unsent.item.clientId, generation: unsent.generation };
    await h.coordinator.mutateUnsentInput(sid, { ...action, action: 'delete' });
    await h.coordinator.mutateUnsentInput(sid, { ...action, action: 'retry' });
    await flush();
    expect(latestProjection(h.projections).unsentInputs).toBeUndefined();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledExactlyOnceWith(
      sid,
      expect.objectContaining({ clientId: 'q-1' }),
      { sealDelivery: true },
    );
  });

  it('ignores late done wakeups after a pre-accept rollback', async () => {
    const h = createHarness();
    const sid = 'send-rollback-late-done';
    const first = makeItem('q-1', 'first');

    h.sendToAgent.mockRejectedValueOnce(new Error('ipc down'));

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    const projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.error).toBe('ipc down');
    expect(projection.recovery).toEqual({ kind: 'queue-head', clientId: 'q-1' });
    expect(projection.pendingQueue.map((q) => q.text)).toEqual(['first']);
  });

  it('does not lose the queue head when a stray done lands in the pre-dispatch drain window', async () => {
    const h = createHarness();
    const sid = 'send-stray-done-pre-dispatch';
    const first = makeItem('q-1', 'interjected');
    const sdkGate = deferred<string | undefined>();
    h.getSdkSessionId.mockReturnValueOnce(sdkGate.promise);

    // 空闲 enqueue → drain 同步切走队首、置 preparing activeTurn, 停在
    // getSdkSessionId await(2026-07-03 插话丢消息的窗口)。
    h.coordinator.enqueue(sid, first);
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();

    // 被打断旧 turn 的尾随 done 落进这个窗口: 不能清掉 preparing activeTurn,
    // 否则 drain 恢复后 isActiveTurnCurrent 失败静默 return, 消息蒸发。
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    sdkGate.resolve('sdk-session');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'interjected' });
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    const projection = latestProjection(h.projections);
    expect(projection.pendingQueue).toHaveLength(0);
    expect(projection.error).toBeNull();
  });

  it('ignores a stray done while the queue-head send is in flight before persistence', async () => {
    const h = createHarness();
    const sid = 'send-stray-done-in-flight';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const sendGate = deferred<void>();
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await sendGate.promise;
      await persistQueuedUserMessage(sessionId, sendOpts);
      h.setRunning(true);
      return sendSuccess();
    });

    h.coordinator.enqueue(sid, first);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    // 迟到 done 落在 send RPC 未决、持久化尚未开始的窗口: 忽略, 状态机由
    // in-flight send 的真实 outcome 驱动。
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    sendGate.resolve();
    await flush();
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);

    // activeTurn 必须存活到 dispatched: 后续排队消息要等真正的 done 边界。
    h.coordinator.enqueue(sid, second);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'second' });
  });

  // Regression: after user-message persistence, beforeDispatchUserTurn / onAcceptedQueuedMessage
  // still run before vendor handle.send() (`dispatchLifecycle === 'awaiting-dispatch-hooks'`).
  // A stray done or terminal error landing in this window must NOT wipe activeTurn and cancel
  // the pending dispatch, while a legitimate fast done after onPersisted ('sending') still settles.
  it.each(['done', 'error'] as const)(
    'ignores a stray %s while a persisted turn awaits pre-dispatch hooks',
    async (strayType) => {
      const h = createHarness();
      const sid = `send-stray-${strayType}-awaiting-hooks`;
      const beforeDispatchGate = deferred<void>();
      const scheduled = makeItem('sched-1', 'scheduled heartbeat', {
        origin: {
          kind: 'scheduler',
          scheduleId: 'sched-id-1',
          scheduleName: 'scheduled-check',
          runId: 'run-id-1',
        },
      });
      const followUp = makeItem('q-2', 'follow-up');
      h.beforeDispatchUserTurn.mockImplementationOnce(() => beforeDispatchGate.promise);

      h.coordinator.enqueue(sid, scheduled);
      await flush();

      expect(mocks.createMessage).toHaveBeenCalledTimes(1);
      expect(h.beforeDispatchUserTurn).toHaveBeenCalledTimes(1);
      expect(h.onAcceptedQueuedMessage).not.toHaveBeenCalled();

      if (strayType === 'done') {
        h.coordinator.onTurnEvent(sid, 'done');
      } else {
        h.coordinator.onTurnEvent(sid, 'error', 'stray startup error');
      }
      await flush();

      expect(h.coordinator.getProjection(sid).error).toBeNull();
      expect(h.coordinator.getProjection(sid).recovery).toBeNull();

      beforeDispatchGate.resolve();
      await flush();

      expect(h.onAcceptedQueuedMessage).toHaveBeenCalledTimes(1);
      expect(h.onAcceptedQueuedMessage).toHaveBeenCalledWith(
        sid,
        expect.objectContaining({ clientId: 'sched-1' }),
      );
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      // activeTurn must remain owned until the real turn finishes.
      h.coordinator.enqueue(sid, followUp);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'done');
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'follow-up' });
    },
  );

  it('still settles a fast done emitted during vendor handle.send after dispatch hooks finish', async () => {
    const h = createHarness();
    const sid = 'send-fast-done-during-vendor-send';
    const first = makeItem('q-1', 'fast turn');
    const second = makeItem('q-2', 'queued next');
    const vendorGate = deferred<void>();
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      // onPersisted has returned -> dispatchLifecycle is now 'sending' (inside vendor send).
      h.coordinator.onTurnEvent(sessionId, 'done');
      await vendorGate.promise;
      return sendSuccess();
    });

    h.coordinator.enqueue(sid, first);
    await flush();
    expect(h.onAcceptedQueuedMessage).toHaveBeenCalledTimes(1);

    h.coordinator.enqueue(sid, second);
    vendorGate.resolve();
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'queued next' });
  });

  it('drains FIFO only after the accepted turn reaches a done boundary', async () => {
    const h = createHarness();
    const sid = 'send-fifo';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const accepted = deferred<void>();
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await accepted.promise;
      await persistQueuedUserMessage(sessionId, sendOpts);
      h.setRunning(true);
      return sendSuccess();
    });

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).pendingQueue.map((q) => q.text)).toEqual(['second']);

    accepted.resolve();
    await flush();

    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'second' });
    expect(mocks.createMessage).toHaveBeenCalledTimes(2);
  });

  it('suppresses late accepted persistence broadcast after clearSession advances the input generation', async () => {
    const h = createHarness();
    const sid = 'clear-before-accept';
    const first = makeItem('q-1', 'first');
    const accepted = deferred<void>();
    let shouldBroadcastResult: boolean | undefined;
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await accepted.promise;
      const persist = sendOpts.persistUserMessage;
      shouldBroadcastResult = persist?.shouldBroadcast?.();
      await persistQueuedUserMessage(sessionId, sendOpts);
      h.setRunning(true);
      return sendSuccess();
    });

    h.coordinator.enqueue(sid, first);
    await flush();

    h.coordinator.clearSession(sid);
    accepted.resolve();
    await flush();

    const projection = latestProjection(h.projections);
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(shouldBroadcastResult).toBe(false);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
  });

  it('arms the clear broadcast boundary before emitting the cleared projection', () => {
    const order: string[] = [];
    const h = createHarness();
    const sid = 'clear-boundary-before-projection';
    const clearedAt = '2026-06-20T12:00:00.000Z';
    h.noteSessionClearBoundary.mockImplementationOnce(() => {
      order.push('boundary');
    });
    h.emitProjection.mockImplementationOnce((projection: AgentInputProjection) => {
      order.push('projection');
      h.projections.push(projection);
    });

    h.coordinator.clearSession(sid, clearedAt);

    expect(h.noteSessionClearBoundary).toHaveBeenCalledWith(sid, clearedAt);
    expect(order).toEqual(['boundary', 'projection']);
    expect(latestProjection(h.projections).pendingQueue).toEqual([]);
  });

  it('keeps the clear boundary monotonic when an older clear arrives later', () => {
    const h = createHarness();
    const sid = 'clear-boundary-monotonic';
    const newerBoundary = Date.parse('2026-06-20T12:00:00.000Z');
    const olderBoundary = Date.parse('2026-06-20T11:00:00.000Z');

    h.coordinator.clearSession(sid, newerBoundary);
    const generationAfterNewerClear = h.coordinator.getGeneration(sid);
    h.coordinator.clearSession(sid, olderBoundary);

    expect(h.coordinator.getGeneration(sid)).toBe(generationAfterNewerClear + 1);
    expect(h.coordinator.getClearBoundaryMs(sid)).toBe(newerBoundary);
    expect(latestProjection(h.projections).clearBoundaryMs).toBe(newerBoundary);
  });

  it('invalidates an IPC preparation generation when clearSession wins', () => {
    const h = createHarness();
    const sid = 'clear-invalidates-ipc-preparation';
    const generation = h.coordinator.getGeneration(sid);

    expect(h.coordinator.isGenerationCurrent(sid, generation)).toBe(true);
    h.coordinator.clearSession(sid);

    expect(h.coordinator.isGenerationCurrent(sid, generation)).toBe(false);
    expect(h.coordinator.getGeneration(sid)).toBe(generation + 1);
  });

  it('suppresses local-db broadcasts if clearSession wins during accepted persistence', async () => {
    const h = createHarness();
    const sid = 'clear-during-persist';
    const first = makeItem('q-1', 'first');
    let shouldBroadcastResult: boolean | undefined;
    mocks.createMessage.mockImplementationOnce(async (...args: unknown[]) => {
      const opts = args[2] as { shouldBroadcast?: () => boolean } | undefined;
      h.coordinator.clearSession(sid);
      shouldBroadcastResult = opts?.shouldBroadcast?.();
      return {};
    });

    h.coordinator.enqueue(sid, first);
    await flush();

    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(shouldBroadcastResult).toBe(false);
    expect(h.onUserMessageQueryable).not.toHaveBeenCalled();
    expect(latestProjection(h.projections).pendingQueue).toEqual([]);
  });

  it('notifies queryability only after an accepted row survives the clear generation', async () => {
    const h = createHarness();
    const sid = 'queryable-after-persist';
    const first = makeItem('q-1', 'first');

    h.coordinator.enqueue(sid, first);
    await flush();

    expect(h.onUserMessagePersisted).toHaveBeenCalledWith(sid, expect.objectContaining(first));
    expect(h.onUserMessageQueryable).toHaveBeenCalledWith(sid, expect.objectContaining(first));
  });

  it('settles a persistence failure after clear without treating the row as durable', async () => {
    const h = createHarness();
    const sid = 'clear-during-persist-failure';
    const first = makeItem('q-1', 'first');
    mocks.createMessage.mockImplementationOnce(async () => {
      h.coordinator.clearSession(sid);
      throw new Error('sqlite write failed');
    });

    h.coordinator.enqueue(sid, first);
    await flush();

    expect(h.onUserMessagePersisting).toHaveBeenCalledWith(sid, expect.objectContaining(first));
    expect(h.onUserMessagePersistenceFailed).toHaveBeenCalledWith(
      sid,
      expect.objectContaining(first),
      {
        retainForRetry: true,
      },
    );
    expect(h.onUserMessagePersisted).not.toHaveBeenCalled();
    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledWith(sid, expect.objectContaining(first));
    expect(latestProjection(h.projections).pendingQueue).toEqual([]);
  });

  it('keeps Retry visible for accepted-turn errors with tail rows and drains the tail after Cancel', async () => {
    const h = createHarness();
    const sid = 'accepted-error-with-tail';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    await flush();

    let projection = latestProjection(h.projections);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    expect(projection.error).toBe('turn failed');
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: first });
    expect(projection.errorRetryText).toBe('first');
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    h.coordinator.clearError(sid);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'second' });
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
  });

  it('keeps an accepted user row out of the queue when vendor start fails after persistence', async () => {
    const h = createHarness();
    const sid = 'accepted-then-start-fails';
    const first = makeItem('q-1', 'first');

    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      throw new Error('turn/start failed');
    });

    h.coordinator.enqueue(sid, first);
    await flush();

    const projection = latestProjection(h.projections);
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.error).toBe('turn/start failed');
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: first });
    expect(projection.errorRetryText).toBe('first');
    expect(h.onUndispatchedUserTurn).toHaveBeenCalledWith(
      sid,
      expect.objectContaining(first),
      'failed',
      'turn/start failed',
    );
    expect(h.persistTerminalSendError).toHaveBeenCalledWith(sid, 'turn/start failed');

    h.coordinator.retryLastError(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(latestProjection(h.projections).error).toBeNull();
  });

  it('dispatches new text after a persisted Pi image capability rejection', async () => {
    const h = createHarness();
    const sid = 'persisted-pi-image-capability-rejection';
    const image = makeItem('q-image', 'describe the screenshot');
    const next = makeItem('q-next', 'continue with text');
    h.setAgentKind('pi');
    h.sendToAgent.mockImplementationOnce(
      async (sessionId, _message, _createOpts, sendOpts) => {
        await persistQueuedUserMessage(sessionId, sendOpts);
        throw Object.assign(
          new Error('[PI_IMAGE_INPUT_UNSUPPORTED] image input disabled'),
          { code: 'PI_IMAGE_INPUT_UNSUPPORTED' },
        );
      },
    );

    h.coordinator.enqueue(sid, image);
    await flush();

    let projection = latestProjection(h.projections);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: image });
    expect(projection.error).toBe('[PI_IMAGE_INPUT_UNSUPPORTED] image input disabled');

    h.coordinator.enqueue(sid, next);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: 'continue with text',
    });
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.recovery).toBeNull();
    expect(projection.error).toBeNull();
    expect(projection.queueAbortPending).toBe(false);
  });

  it('recovers a persisted turn when terminal error arrives before send resolves', async () => {
    const h = createHarness();
    const sid = 'terminal-before-send-resolve';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const persisted = deferred<void>();
    const sendSettled = deferred<void>();

    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      persisted.resolve();
      await sendSettled.promise;
      return sendSuccess();
    });

    h.coordinator.enqueue(sid, first);
    await persisted.promise;
    h.coordinator.enqueue(sid, second);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed before send resolved');
    await flush();

    let projection = latestProjection(h.projections);
    expect(projection.error).toBe('turn failed before send resolved');
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: first });
    expect(projection.errorRetryText).toBe('first');
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    sendSettled.resolve();
    await flush();

    projection = latestProjection(h.projections);
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: first });
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  });

  it('delays done behind ordinary send persistence and drains the tail only after persistence completes', async () => {
    const h = createHarness();
    const sid = 'send-done-before-persist-success';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const persistStarted = deferred<void>();
    const persistSucceeded = deferred<void>();

    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      const persist = sendOpts.persistUserMessage;
      (persist as { onPersisting?: () => void } | undefined)?.onPersisting?.();
      persistStarted.resolve();
      await persistSucceeded.promise;
      await persistQueuedUserMessage(sessionId, sendOpts);
      return sendSuccess();
    });

    h.coordinator.enqueue(sid, first);
    await persistStarted.promise;
    h.coordinator.enqueue(sid, second);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);

    persistSucceeded.resolve();
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(projection.pendingQueue).toEqual([]);
  });

  it('keeps an ordinary send delayed terminal error when done follows before persistence settles', async () => {
    const h = createHarness();
    const sid = 'send-error-wins-over-done-before-persist-success';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const persistStarted = deferred<void>();
    const persistSucceeded = deferred<void>();

    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      const persist = sendOpts.persistUserMessage;
      (persist as { onPersisting?: () => void } | undefined)?.onPersisting?.();
      persistStarted.resolve();
      await persistSucceeded.promise;
      await persistQueuedUserMessage(sessionId, sendOpts);
      return sendSuccess();
    });

    h.coordinator.enqueue(sid, first);
    await persistStarted.promise;
    h.coordinator.enqueue(sid, second);
    h.coordinator.onTurnEvent(sid, 'error', 'agent failed before ordinary persist');
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    expect(projection.error).toBe('agent failed before ordinary persist');
    expect(projection.recovery).toBeNull();

    persistSucceeded.resolve();
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    expect(projection.error).toBe('agent failed before ordinary persist');
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: first });
    expect(projection.errorRetryText).toBe('first');
  });

  it.each(['cancelled', 'history-frame-too-large', 'acp-image-prompt-too-large'])('keeps a persisted ordinary send recoverable after %s', async failure => {
    const h = createHarness();
    const sid = 'send-persisted-dispatch-failure';
    const first = makeItem('q-1', 'first', failure === 'acp-image-prompt-too-large' ? {
      files: [{ id: 'pic', name: 'image.png', path: '/repo/image.png', mimeType: 'image/png', category: 'image', size: 12, ext: 'png' }],
    } : {});
    const second = makeItem('q-2', 'second');
    const persisted = deferred<void>();
    const sendSettled = deferred<void>();

    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      persisted.resolve();
      await sendSettled.promise;
      return failure === 'cancelled' ? sessionDispatchFailure('SEND/send-persisted-dispatch-failure/send')
        : toDesktopSessionDispatchOutcome({
          accepted: false, reason: 'provider-rejected-before-dispatch',
          diagnostic: failure === 'acp-image-prompt-too-large' ? failure : 'pi-retry-history-frame-too-large',
        }, { source: 'maker-ipc', context: sid });
    });

    h.coordinator.enqueue(sid, first);
    await persisted.promise;
    h.coordinator.enqueue(sid, second);
    sendSettled.resolve();
    await flush();

    const projection = latestProjection(h.projections);
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    if (failure === 'cancelled') expect(projection.error).toContain('cancelled-before-dispatch');
    else {
      expect(projection.error).toContain('not sent');
      expect(projection.error).toContain(failure === 'acp-image-prompt-too-large' ? 'fewer images' : '16 MiB');
      expect(projection.error).not.toContain(sid);
    }
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: first });
    expect(projection.errorRetryText).toBe('first');
    expect(h.onUndispatchedUserTurn).toHaveBeenCalledWith(
      sid,
      expect.objectContaining(first),
      'failed',
      projection.error,
    );
  });

  it('keeps a persisted ordinary send recoverable when a host failure is reported late', async () => {
    const h = createHarness();
    const sid = 'send-persisted-host-failure';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const persisted = deferred<void>();
    const sendSettled = deferred<void>();

    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      persisted.resolve();
      await sendSettled.promise;
      return hostSendFailure('WORKDIR_MISSING', 'working directory disappeared after persistence');
    });

    h.coordinator.enqueue(sid, first);
    await persisted.promise;
    h.coordinator.enqueue(sid, second);
    sendSettled.resolve();
    await flush();

    const projection = latestProjection(h.projections);
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    expect(projection.error).toContain('WORKDIR_MISSING');
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: first });
    expect(projection.errorRetryText).toBe('first');
    expect(h.onUndispatchedUserTurn).toHaveBeenCalledWith(
      sid,
      expect.objectContaining(first),
      'failed',
      projection.error,
    );
  });

  it('keeps ordinary send DB writes linear while draining queued turns', async () => {
    const h = createHarness();
    const sid = 'send-db-call-count-linear';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const third = makeItem('q-3', 'third');

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    h.coordinator.enqueue(sid, third);
    await flush();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(3);
    expect(mocks.createMessage).toHaveBeenCalledTimes(3);
  });

  it('keeps a persisted Codex turn recoverable when Stop cancels before vendor dispatch', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'persisted-cancelled-before-dispatch';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const persisted = deferred<void>();
    const cancelled = deferred<void>();

    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      persisted.resolve();
      await cancelled.promise;
      return sessionDispatchFailure('SEND/persisted-cancelled-before-dispatch/send');
    });

    h.coordinator.enqueue(sid, first);
    await persisted.promise;
    h.coordinator.enqueue(sid, second);
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });

    cancelled.resolve();
    await flush();

    let projection = latestProjection(h.projections);
    expect(projection.queueAbortPending).toBe(false);
    expect(projection.queuePaused).toBe(true);
    expect(projection.pendingQueue).toEqual([second]);
    expect(projection.error).toContain('cancelled-before-dispatch');
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: first });
    expect(h.onUndispatchedUserTurn).toHaveBeenCalledWith(
      sid,
      expect.objectContaining(first),
      'cancelled',
    );
    expect(h.onRejectedUserTurn).not.toHaveBeenCalled();

    h.coordinator.resume(sid);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue).toEqual([second]);
  });

  it('does not enter recovery when status=closed arrives before send outcome but send succeeds', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'status-closed-before-successful-send-outcome';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const persisted = deferred<void>();
    const sendSettled = deferred<void>();

    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      persisted.resolve();
      await sendSettled.promise;
      return sendSuccess('maker-ipc');
    });

    h.coordinator.enqueue(sid, first);
    await persisted.promise;
    h.coordinator.enqueue(sid, second);
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    h.coordinator.resume(sid);
    h.setRunning(false);
    h.coordinator.onSessionClosed(sid);
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.queueAbortPending).toBe(false);
    expect(projection.pendingQueue).toEqual([second]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();

    sendSettled.resolve();
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'second' });
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
  });

  it('keeps a persisted active turn recoverable when status=closed arrives before dispatched:false send outcome', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'status-closed-before-send-outcome';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const persisted = deferred<void>();
    const sendSettled = deferred<void>();

    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      persisted.resolve();
      await sendSettled.promise;
      return sessionDispatchFailure('SEND/status-closed-before-send-outcome/send');
    });

    h.coordinator.enqueue(sid, first);
    await persisted.promise;
    h.coordinator.enqueue(sid, second);
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    h.coordinator.resume(sid);
    h.setRunning(false);
    h.coordinator.onSessionClosed(sid);
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.queueAbortPending).toBe(false);
    expect(projection.pendingQueue).toEqual([second]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();

    sendSettled.resolve();
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue).toEqual([second]);
    expect(projection.error).toContain('cancelled-before-dispatch');
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: first });
  });

  // #10631 review: keepQueue used to requeue an unpersisted cancelled group input,
  // or leave its persisted pre-dispatch recovery. Integration tier, real coordinator;
  // resume must dispatch only the unrelated tail in either preparation window.
  it.each([false, true])('scoped stop discards the active input while retaining the tail (persisted=%s)', async persisted => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'scoped-pre-send-stop';
    const started = deferred<void>(), release = deferred<void>();
    const dispatched: unknown[] = [];
    if (persisted) h.beforeDispatchUserTurn.mockImplementationOnce(async () => {
      started.resolve(); await release.promise;
    });
    else h.getSdkSessionId.mockImplementationOnce(async () => {
      started.resolve(); await release.promise; return 'sdk-session';
    });
    h.sendToAgent.mockImplementation(async (id, message, _opts, sendOpts) => {
      await persistQueuedUserMessage(id, sendOpts);
      dispatched.push(message);
      return sendSuccess();
    });
    const tail = makeItem('user-next', 'second');
    h.coordinator.enqueue(sid, makeItem('group-input', 'cancelled group request'));
    await started.promise;
    h.coordinator.enqueue(sid, tail);
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true, discardActiveInput: true });
    release.resolve();
    await flush();
    expect(dispatched).toEqual([]);
    expect(latestProjection(h.projections)).toMatchObject({ pendingQueue: [tail], recovery: null, error: null });
    h.coordinator.resume(sid);
    await flush();
    expect(dispatched).toEqual([{ type: 'user', content: 'second' }]);
  });

  it('does not dispatch a queued turn after Stop wins during pre-send metadata lookup', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'pre-send-metadata-stop';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const lookupStarted = deferred<void>();
    const lookup = deferred<string | undefined>();

    h.getSdkSessionId.mockImplementationOnce(async () => {
      lookupStarted.resolve();
      return lookup.promise;
    });

    h.coordinator.enqueue(sid, first);
    await lookupStarted.promise;
    h.coordinator.enqueue(sid, second);
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });

    lookup.resolve('sdk-session');
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(projection.queueAbortPending).toBe(false);
    expect(projection.queuePaused).toBe(true);
    expect(projection.pendingQueue).toEqual([first, second]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();

    h.coordinator.resume(sid);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'first' });
    expect(projection.pendingQueue).toEqual([second]);
  });

  it('does not dispatch after Stop wins while awaiting the pre-dispatch hook', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'pre-dispatch-hook-stop';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const hookStarted = deferred<void>();
    const hookRelease = deferred<void>();
    const events: string[] = [];

    h.beforeDispatchUserTurn.mockImplementation(async () => {
      events.push('before-dispatch:start');
      hookStarted.resolve();
      await hookRelease.promise;
      events.push('before-dispatch:end');
    });
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      events.push('vendor-dispatch');
      return sendSuccess();
    });

    h.coordinator.enqueue(sid, first);
    await hookStarted.promise;
    h.coordinator.enqueue(sid, second);
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });

    hookRelease.resolve();
    await flush();

    let projection = latestProjection(h.projections);
    expect(events).toEqual(['before-dispatch:start', 'before-dispatch:end']);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.queueAbortPending).toBe(false);
    expect(projection.queuePaused).toBe(true);
    expect(projection.pendingQueue).toEqual([second]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: first });
    expect(h.onUndispatchedUserTurn).toHaveBeenCalledWith(
      sid,
      expect.objectContaining(first),
      'cancelled',
    );

    h.coordinator.resume(sid);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue).toEqual([second]);
  });

  it('keeps accepted-turn recovery when terminal error is followed by done', async () => {
    const h = createHarness();
    const sid = 'terminal-error-then-done';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn failed');
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    expect(projection.error).toBe('turn failed');
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: first });
    expect(projection.errorRetryText).toBe('first');
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  });

  it('uses a queued-message retry token for attachment-only accepted turns', async () => {
    const h = createHarness();
    const sid = 'file-only-active-retry';
    const fileOnly = makeItem('q-file', '', {
      persistedContent: JSON.stringify({
        text: '',
        files: [{ name: 'spec.pdf', path: '/repo/spec.pdf' }],
      }),
      files: [
        {
          id: 'file-1',
          name: 'spec.pdf',
          path: '/repo/spec.pdf',
          ext: '.pdf',
          size: 123,
          category: 'pdf',
          mimeType: 'application/pdf',
        },
      ],
      chatMessage: {
        clientId: 'q-file',
        role: 'user',
        content: '',
        files: [{ name: 'spec.pdf', path: '/repo/spec.pdf' }],
      },
    });

    h.coordinator.enqueue(sid, fileOnly);
    await flush();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'file turn failed');
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.errorRetryText).toBe('__xdt_queue_retry__:q-file');

    h.coordinator.retryLastError(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: [{ type: 'file', path: '/repo/spec.pdf', mimeType: 'application/pdf' }],
    });
  });

  it('removing a failed pre-accept head wakes the next queued row', async () => {
    const h = createHarness();
    const sid = 'remove-failed-head';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const firstAttempt = deferred<AgentInputSendResult>();
    h.sendToAgent.mockImplementationOnce(() => firstAttempt.promise);

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    firstAttempt.reject(new Error('workdir missing'));
    await flush();

    expect(latestProjection(h.projections).pendingQueue.map((q) => q.text)).toEqual([
      'first',
      'second',
    ]);
    h.coordinator.remove(sid, first.clientId);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'second' });
    expect(latestProjection(h.projections).pendingQueue).toHaveLength(0);
  });

  it('dispatches from idle without ever surfacing an intermediate queued projection', async () => {
    const h = createHarness();
    const sid = 'idle-immediate';
    const first = makeItem('q-1', 'hello');

    // idle 入队即派发: drain 的同步前半段先 slice 掉队首再 emit, 因此 enqueue 返回时
    // 已开始派发, 任何已 emit 的 projection 都不含该条 —— 否则 renderer 会先渲染一帧
    // pendingQueue=[item] 的队列灰字再消失(空闲发送闪烁的根因)。
    h.coordinator.enqueue(sid, first);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.projections.length).toBeGreaterThan(0);
    expect(h.projections.every((p) => p.pendingQueue.length === 0)).toBe(true);
    expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
  });

  it('still surfaces a queued projection while the agent is busy', async () => {
    const h = createHarness();
    const sid = 'busy-enqueue';
    h.setRunning(true);
    const first = makeItem('q-1', 'hello');

    // agent 忙: 这条必须排队等待, projection 里要可见(队列预览), 不能被 immediate 分支吞掉。
    h.coordinator.enqueue(sid, first);
    await flush();

    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);
  });
});

describe('AgentInputCoordinator interaction-resolved wake', () => {
  it('drains a queued follow-up after a between-turns interaction resolves (codex plan_review cancel)', async () => {
    const h = createHarness();
    const sid = 'interaction-resolved-wake';

    // 复现 plan_review 取消卡队列的时序: turn 结束时交互仍 pending → done wake 被
    // busy 门吃掉;交互 resolve 后没有任何 turn 事件 —— 只能靠 onInteractionResolved。
    h.setRunning(true);
    h.coordinator.enqueue(sid, makeItem('q-1', 'queued while planning'));
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();

    h.setPendingInteraction(true);
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    // done wake 到达时交互仍挂起 → 不派发。
    expect(h.sendToAgent).not.toHaveBeenCalled();

    // 用户取消审阅: 交互 resolve, 无新 turn。onInteractionResolved 必须唤醒 drain。
    h.setPendingInteraction(false);
    h.coordinator.onInteractionResolved(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).pendingQueue).toEqual([]);
  });
});

describe('AgentInputCoordinator stop and drain boundaries', () => {
  it('reports vendor running and pending interactions as active rewind boundaries', () => {
    const h = createHarness();
    const sid = 'rewind-active-boundary';

    expect(h.coordinator.hasActiveTurnForRewind(sid)).toBe(false);
    h.setRunning(true);
    expect(h.coordinator.hasActiveTurnForRewind(sid)).toBe(true);
    h.setRunning(false);
    h.setPendingInteraction(true);
    expect(h.coordinator.hasActiveTurnForRewind(sid)).toBe(true);
  });

  it('waits for the complete rewind boundary instead of only the vendor running flag', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'rewind-pending-interaction';
      h.setPendingInteraction(true);

      const waiting = h.coordinator.waitForRewindBoundaryIdle(sid, 1_000);
      let settled = false;
      void waiting.then(() => {
        settled = true;
      });
      await flush();
      expect(settled).toBe(false);

      h.setPendingInteraction(false);
      await vi.advanceTimersByTimeAsync(100);

      await expect(waiting).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out when the authoritative rewind boundary never settles', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'rewind-stop-timeout';
      h.setRunning(true);

      const waiting = h.coordinator.waitForRewindBoundaryIdle(sid, 250);
      await vi.advanceTimersByTimeAsync(250);

      await expect(waiting).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains a timed-out rewind lock until the authoritative boundary settles', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'rewind-retained-timeout-lock';
      h.setRunning(true);
      h.coordinator.setInteractionLock(sid, 'session-rewind', true, { preserveOnStop: true });

      const release = h.coordinator.releaseRewindLockWhenIdle(sid, 'session-rewind');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(latestProjection(h.projections).queueInteractionLocks).toContain('session-rewind');
      await expect(h.coordinator.steer(sid, makeItem('blocked-steer', 'blocked'))).resolves.toBe(
        false,
      );

      h.setRunning(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await release;

      expect(latestProjection(h.projections).queueInteractionLocks).not.toContain('session-rewind');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a retained rewind lock when the user stops again before the boundary settles', async () => {
    const h = createHarness();
    const sid = 'rewind-retained-lock-second-stop';
    h.setPendingInteraction(true);
    h.coordinator.setInteractionLock(sid, 'session-rewind', true, { preserveOnStop: true });

    h.coordinator.stop(sid);

    expect(latestProjection(h.projections).queueInteractionLocks).toContain('session-rewind');
    await expect(h.coordinator.steer(sid, makeItem('blocked-steer', 'blocked'))).resolves.toBe(
      false,
    );
    expect(h.steerToAgent).not.toHaveBeenCalled();

    h.coordinator.setInteractionLock(sid, 'session-rewind', false);
    expect(latestProjection(h.projections).queueInteractionLocks).not.toContain('session-rewind');
  });

  it('rejects steer while rewind owns the session input boundary', async () => {
    const h = createHarness();
    const sid = 'rewind-blocks-steer';
    h.setRunning(true);
    h.coordinator.setInteractionLock(sid, 'session-rewind', true);

    await expect(h.coordinator.steer(sid, makeItem('steer-1', 'new input'))).resolves.toBe(false);

    expect(h.steerToAgent).not.toHaveBeenCalled();
  });

  it('retains and pauses queued messages for rewind without dispatching or aborting', async () => {
    const h = createHarness();
    const sid = 'rewind-pause-queue';
    const first = makeItem('q-1', 'first');

    h.setRunning(true);
    h.coordinator.enqueue(sid, first);
    await flush();

    const projection = h.coordinator.pausePendingQueueForRewind(sid);

    expect(projection.queuePaused).toBe(true);
    expect(projection.pendingQueue.map((item) => item.clientId)).toEqual(['q-1']);
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(h.abortSession).not.toHaveBeenCalled();
  });

  it('resumes a paused queue-head recovery from the original head without reordering the tail', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const h = createHarness();
    const sid = 'resume-paused-queue-head-recovery';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second', {
      origin: { kind: 'orca', senderLabel: 'worker-1' },
    });

    h.sendToAgent.mockResolvedValueOnce(hostSendFailure('SEND_FAILED', 'boom'));
    h.coordinator.enqueue(sid, first);
    await flush();

    h.coordinator.enqueue(sid, second);
    await flush();
    mocks.touchUserSendInDb.mockClear();
    clock.mockReturnValue(2_000_000);

    // A mechanical duplicate resume must not retry an unpaused recovery. Only
    // the visible paused-queue Continue action owns the recovery transition.
    h.coordinator.resume(sid);
    await flush();
    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(mocks.touchUserSendInDb).not.toHaveBeenCalled();
    expect(projection.recovery).toEqual({ kind: 'queue-head', clientId: 'q-1' });
    expect(h.coordinator.getLastUserActionAt(sid)).toBe(1_000_000);

    projection = h.coordinator.pausePendingQueueForRewind(sid);
    expect(projection).toMatchObject({
      queuePaused: true,
      recovery: { kind: 'queue-head', clientId: 'q-1' },
    });
    expect(projection.pendingQueue.map((item) => item.clientId)).toEqual(['q-1', 'q-2']);

    // A stale recovery must never retry through a different queue head.
    h.coordinator.move(sid, 'q-2', 0);
    h.coordinator.resume(sid);
    await flush();
    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(mocks.touchUserSendInDb).not.toHaveBeenCalled();
    expect(projection.recovery).toEqual({ kind: 'queue-head', clientId: 'q-1' });
    expect(projection.pendingQueue.map((item) => item.clientId)).toEqual(['q-2', 'q-1']);

    h.coordinator.move(sid, 'q-1', 0);
    projection = h.coordinator.pausePendingQueueForRewind(sid);
    expect(projection.pendingQueue.map((item) => item.clientId)).toEqual(['q-1', 'q-2']);

    h.sendToAgent.mockResolvedValueOnce(sendSuccess());
    h.coordinator.resume(sid);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'first' });
    expect(mocks.touchUserSendInDb).not.toHaveBeenCalled();
    expect(h.onUserAction).toHaveBeenCalledTimes(2);
    expect(h.coordinator.getLastUserActionAt(sid)).toBe(2_000_000);
    expect(projection.recovery).toBeNull();
    expect(projection.error).toBeNull();
    expect(projection.pendingQueue.map((item) => item.clientId)).toEqual(['q-2']);
  });


  it('keeps restart input paused until a new composer message and never replays the interrupted turn', async () => {
    const h = createHarness();
    const sid = 'restart-next-message';
    h.coordinator.enqueue(sid, makeItem('already-dispatched', 'interrupted turn'));
    await flush();
    h.coordinator.enqueue(sid, makeItem('waiting', 'unsent message'));
    await flush();
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true, resumeOnUserInput: true });
    h.setRunning(false);
    h.coordinator.onSessionClosed(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).queuePaused).toBe(true);
    h.coordinator.enqueue(sid, makeItem('new-user-message', 'continue'), { resumeRestorePausedQueue: true });
    await flush();
    expect(latestProjection(h.projections).queuePaused).toBe(false);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'unsent message' });
  });

  it('keeps the queue paused after Stop and drains after Continue plus Claude abort boundary', async () => {
    const h = createHarness();
    const sid = 'stop-claude';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const abort = deferred<void>();
    h.abortSession.mockImplementationOnce(() => abort.promise);

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    expect(latestProjection(h.projections)).toMatchObject({
      queuePaused: true,
      queueAbortPending: true,
    });

    h.coordinator.resume(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).queueAbortPending).toBe(true);

    h.setRunning(false);
    abort.resolve();
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'second' });
  });

  it('reconciles a dead Claude turn when abort rejects after the vendor has stopped', async () => {
    const h = createHarness();
    const sid = 'stop-claude-abort-rejected';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    h.abortSession.mockRejectedValueOnce(new Error('Claude Code process aborted by user'));
    h.reconcileTurnIdle.mockImplementationOnce(() => {
      h.setRunning(false);
      return true;
    });
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    h.coordinator.resume(sid);
    await flush();

    expect(h.reconcileTurnIdle).toHaveBeenCalledWith(sid);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'second' });
    expect(latestProjection(h.projections).queueAbortPending).toBe(false);
  });

  it('releases a Codex abort lock when reconciliation proves the vendor has stopped', async () => {
    const h = createHarness();
    const sid = 'stop-codex-abort-rejected';
    const first = makeItem('q-1', 'first', {
      createOpts: { ...makeItem('tmp', 'tmp').createOpts, agentKind: 'codex' },
    });
    const second = makeItem('q-2', 'second', {
      createOpts: { ...makeItem('tmp2', 'tmp2').createOpts, agentKind: 'codex' },
    });
    h.setAgentKind('codex');

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    h.abortSession.mockRejectedValueOnce(new Error('Codex process aborted by user'));
    h.reconcileTurnIdle.mockImplementationOnce(() => {
      h.setRunning(false);
      return true;
    });
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    h.coordinator.resume(sid);
    await flush();

    expect(h.reconcileTurnIdle).toHaveBeenCalledWith(sid);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'second' });
    expect(latestProjection(h.projections).queueAbortPending).toBe(false);
  });

  it.each([
    { agentKind: 'claude-code' as const, providerId: 'xd', model: 'claude-opus-5' },
    { agentKind: 'codex' as const, providerId: 'xd', model: 'gpt-5.5' },
    { agentKind: 'pi' as const, providerId: 'openai', model: 'gpt-5.5' },
  ])(
    'retries abort reconciliation after $agentKind abort settles before the live turn is idle',
    async ({ agentKind, providerId, model }) => {
      vi.useFakeTimers();
      const h = createHarness();
      const sid = `stop-delayed-idle-${agentKind}`;
      const first = makeItem('q-1', 'first', {
        createOpts: { ...makeItem('tmp', 'tmp').createOpts, agentKind, providerId, model },
      });
      const second = makeItem('q-2', 'second', {
        createOpts: { ...makeItem('tmp2', 'tmp2').createOpts, agentKind, providerId, model },
      });
      const abort = deferred<void>();
      h.setAgentKind(agentKind);
      h.abortSession.mockImplementationOnce(() => abort.promise);
      h.reconcileTurnIdle.mockReturnValueOnce(false).mockImplementationOnce(() => {
        h.setRunning(false);
        return true;
      });

      h.coordinator.enqueue(sid, first);
      await flush();
      h.coordinator.enqueue(sid, second);
      await flush();

      h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
      h.coordinator.resume(sid);
      abort.resolve();
      await flush();

      expect(h.reconcileTurnIdle).toHaveBeenCalledTimes(1);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).pendingQueue).toEqual([second]);

      await vi.advanceTimersByTimeAsync(250);
      await flush();

      expect(h.reconcileTurnIdle).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'second' });
      expect(latestProjection(h.projections).queueAbortPending).toBe(false);
    },
  );

  it('retains an abort lock when owner switching hides the agent kind and live idle cannot be confirmed', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'stop-owner-boundary-agent-unknown';
      const first = makeItem('q-1', 'first');
      const second = makeItem('q-2', 'second');
      h.setAgentKind(null);
      h.reconcileTurnIdle.mockReturnValueOnce(false).mockImplementationOnce(() => true);

      h.coordinator.enqueue(sid, first);
      await flush();
      h.coordinator.enqueue(sid, second);
      await flush();

      h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
      h.coordinator.resume(sid);
      h.setRunning(false);
      await flush();

      expect(h.reconcileTurnIdle).toHaveBeenCalledWith(sid);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).queueAbortPending).toBe(true);

      // The owner is available again before the delayed retry. The retry must
      // keep the lock until the authoritative reconciliation proves idle.
      h.setAgentKind('codex');
      await vi.advanceTimersByTimeAsync(250);
      await flush();

      expect(h.reconcileTurnIdle).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(latestProjection(h.projections).queueAbortPending).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores an old abort completion after clearSession starts a new turn', async () => {
    const h = createHarness();
    const sid = 'stop-abort-clear-new-turn';
    const first = makeItem('q-1', 'first', {
      createOpts: { ...makeItem('tmp', 'tmp').createOpts, agentKind: 'codex' },
    });
    const replacement = makeItem('q-new', 'replacement', {
      createOpts: { ...makeItem('tmp-new', 'tmp-new').createOpts, agentKind: 'codex' },
    });
    const abort = deferred<void>();
    h.setAgentKind('codex');
    h.abortSession.mockImplementationOnce(() => abort.promise);

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });

    // The user explicitly resets the session while the old abort RPC is still
    // pending, then starts a new turn in the replacement state.
    h.coordinator.clearSession(sid);
    h.setRunning(false);
    h.coordinator.enqueue(sid, replacement);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);

    h.reconcileTurnIdle.mockReturnValueOnce(true);
    abort.resolve();
    await flush();

    const state = (
      h.coordinator as unknown as {
        getState: (id: string) => { activeTurn: { item: AgentInputQueuedMessage | null } | null };
      }
    ).getState(sid);
    expect(state.activeTurn?.item?.clientId).toBe('q-new');
    expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
  });

  it.each([
    { agentKind: 'claude-code' as const, providerId: 'xd', model: 'claude-opus-5' },
    { agentKind: 'codex' as const, providerId: 'xd', model: 'gpt-5.5' },
    { agentKind: 'pi' as const, providerId: 'openai', model: 'chatgpt/gpt-5.5' },
  ])(
    'invalidates an old abort token when $agentKind starts a new turn after a non-preserving stop',
    async ({ agentKind, providerId, model }) => {
      const h = createHarness();
      const sid = `stop-abort-new-turn-${agentKind}`;
      const first = makeItem('q-1', 'first', {
        createOpts: { ...makeItem('tmp', 'tmp').createOpts, agentKind, providerId, model },
      });
      const replacement = makeItem('q-new', 'replacement', {
        createOpts: { ...makeItem('tmp-new', 'tmp-new').createOpts, agentKind, providerId, model },
      });
      const abort = deferred<void>();
      const beforeDispatch = deferred<void>();
      h.setAgentKind(agentKind);
      h.abortSession.mockImplementationOnce(() => abort.promise);
      h.beforeDispatchUserTurn.mockImplementationOnce(() => beforeDispatch.promise);

      h.coordinator.enqueue(sid, first);
      await flush();
      h.coordinator.stop(sid, { keepQueue: false });
      h.setRunning(false);
      beforeDispatch.resolve();
      await flush();

      // A non-preserving stop does not hold queueAbortPending, so a replacement
      // turn can start while the old vendor abort promise is still unresolved.
      h.coordinator.enqueue(sid, replacement);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);

      abort.resolve();
      await flush();

      const state = (
        h.coordinator as unknown as {
          getState: (id: string) => { activeTurn: { item: AgentInputQueuedMessage | null } | null };
        }
      ).getState(sid);
      expect(state.activeTurn?.item?.clientId).toBe('q-new');
      expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
    },
  );

  // #9679: real coordinator stop/enqueue/close paths with a deferred abort.
  // Existing stale-abort tests keep the replacement busy; they do not cover a
  // lost terminal after it becomes idle, or the close-cleared null-token risk.
  // Unit tier: memory ports and fake timers, no real network or user database.
  it.each(['lost-terminal', 'busy-to-idle', 'busy-then-closed', 'normal-terminal', 'closed', 'new-stop', 'paused', 'live-busy', 'unknown-live'] as const)(
    'rechecks the replacement after a stale Stop without reviving it: %s',
    async (boundary) => {
      vi.useFakeTimers();
      try {
        const h = createHarness();
        const sid = `stale-stop-recheck-${boundary}`;
        const abort = deferred<void>();
        const beforeDispatch = deferred<void>();
        h.setAgentKind('pi');
        h.abortSession.mockImplementationOnce(() => abort.promise);
        h.beforeDispatchUserTurn.mockImplementationOnce(() => beforeDispatch.promise);
        h.coordinator.enqueue(sid, makeItem('first', 'first'));
        await flush();
        h.coordinator.stop(sid, { keepQueue: false });
        h.setRunning(false);
        beforeDispatch.resolve();
        await flush();
        h.coordinator.enqueue(sid, makeItem('replacement', 'replacement'));
        await flush();
        h.coordinator.enqueue(sid, makeItem('queued', 'queued'));
        await flush();
        expect(h.sendToAgent).toHaveBeenCalledTimes(2);

        h.setLiveRunning(['live-busy', 'busy-to-idle', 'busy-then-closed'].includes(boundary) ? true : boundary === 'unknown-live' ? 'unknown' : false);
        h.reconcileTurnIdle.mockImplementation(() => { h.setRunning(false); return true; });
        if (boundary === 'closed') {
          h.coordinator.stop(sid, { keepQueue: true, pauseQueue: false });
          h.setRunning(false);
          h.setLiveSessionPresent(false);
          h.coordinator.onSessionClosed(sid);
        } else if (boundary === 'normal-terminal') {
          h.setRunning(false);
          h.coordinator.onTurnEvent(sid, 'done');
        } else if (boundary === 'new-stop' || boundary === 'paused') {
          const newerAbort = deferred<void>();
          h.abortSession.mockImplementationOnce(() => newerAbort.promise);
          h.coordinator.stop(sid, { keepQueue: true, pauseQueue: boundary === 'paused' });
        }
        abort.resolve();
        await flush();
        if (boundary === 'busy-to-idle' || boundary === 'busy-then-closed') {
          // The old abort can settle before the replacement goes idle. No
          // terminal or user action will provide another wakeup afterwards.
          await vi.advanceTimersByTimeAsync(1_000);
          expect(h.sendToAgent).toHaveBeenCalledTimes(2);
          expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
          if (boundary === 'busy-then-closed') {
            h.setRunning(false);
            h.setLiveSessionPresent(false);
            h.coordinator.onSessionClosed(sid);
          }
          h.setLiveRunning(false);
        }
        await vi.advanceTimersByTimeAsync(1_000);
        await flush();

        const shouldDispatch = boundary === 'lost-terminal' || boundary === 'busy-to-idle' || boundary === 'normal-terminal';
        expect(h.sendToAgent).toHaveBeenCalledTimes(shouldDispatch ? 3 : 2);
        expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId))
          .toEqual(shouldDispatch ? [] : ['queued']);
        if (boundary === 'lost-terminal' || boundary === 'busy-to-idle') {
          expect(h.reconcileTurnIdle).toHaveBeenCalledOnce();
          expect(h.sendToAgent.mock.calls[2]![3].persistUserMessage?.clientId).toBe('queued');
        } else {
          expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
        }
        if (boundary === 'closed') expect(h.coordinator.getProjection(sid).turnInProgress).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('keeps Codex queue abort lock until a real turn boundary', async () => {
    const h = createHarness();
    const sid = 'stop-codex';
    const first = makeItem('q-1', 'first', {
      createOpts: { ...makeItem('tmp', 'tmp').createOpts, agentKind: 'codex' },
    });
    const second = makeItem('q-2', 'second', {
      createOpts: { ...makeItem('tmp2', 'tmp2').createOpts, agentKind: 'codex' },
    });
    const abort = deferred<void>();
    h.setAgentKind('codex');
    h.abortSession.mockImplementationOnce(() => abort.promise);

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    h.coordinator.resume(sid);
    await flush();

    abort.resolve();
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).queueAbortPending).toBe(true);

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(latestProjection(h.projections).queueAbortPending).toBe(false);
  });

  it('releases a Codex abort lock on status=closed and then drains the preserved queue', async () => {
    const h = createHarness();
    const sid = 'stop-codex-status-closed';
    const first = makeItem('q-1', 'first', {
      createOpts: { ...makeItem('tmp', 'tmp').createOpts, agentKind: 'codex' },
    });
    const second = makeItem('q-2', 'second', {
      createOpts: { ...makeItem('tmp2', 'tmp2').createOpts, agentKind: 'codex' },
    });
    h.setAgentKind('codex');

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    h.coordinator.resume(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).queueAbortPending).toBe(true);

    h.setRunning(false);
    h.coordinator.onSessionClosed(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'second' });
    expect(latestProjection(h.projections).queueAbortPending).toBe(false);
  });

  it('does not drain queued rows on status=closed unless an abort lock is being released', async () => {
    const h = createHarness();
    const sid = 'closed-without-abort-lock';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    h.setRunning(false);
    h.coordinator.onSessionClosed(sid);
    await flush();

    const projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    expect(projection.queueAbortPending).toBe(false);
  });
});

describe('AgentInputCoordinator steer transaction', () => {
  // 插件引擎的 Agent 不支持同轮插话（docs/dev-rules/protocol-compatibility/plugin-harnesses.md「插话」）。
  // 缺口：此前插话直达 steerToAgent，被 UNSUPPORTED_CAPABILITY 拒绝后成了报错横幅。
  // 最小失败输入：运行中、不支持插话的会话，把排队第二条插话；控制面严格插话一条。
  it('sends a steer after this turn, without an error, when the engine cannot take same-turn input', async () => {
    const h = createHarness({ supportsSameTurnSteer: () => false });
    const sid = 'steer-unsupported-engine';
    h.setRunning(true);
    h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
    h.coordinator.enqueue(sid, makeItem('q-2', 'second'));
    const queued = h.coordinator.getProjection(sid).pendingQueue[1]!;

    await expect(h.coordinator.steer(sid, queued, { removeFromQueue: true })).resolves.toBe(true);
    expect(h.steerToAgent).not.toHaveBeenCalled();
    const projection = latestProjection(h.projections);
    expect(projection.steerUnsupported).toBe(true);
    expect(projection.error).toBeNull();
    expect(projection.pendingQueue.map((item) => item.clientId)).toEqual(['q-2', 'q-1']);

    await expect(h.coordinator.steer(sid, makeItem('q-3', 'urgent'), { fallbackToTurn: false })).resolves.toBe(false);
    expect(h.steerToAgent).not.toHaveBeenCalled();
    expect(latestProjection(h.projections).pendingQueue.map((item) => item.clientId)).toEqual(['q-2', 'q-1']);
  });

  it('re-emits steerUnsupported immediately via refreshProjection when capability is revoked mid-session', () => {
    let supported = true;
    const h = createHarness({ supportsSameTurnSteer: () => supported });
    const sid = 'steer-revoked-mid-session';
    h.setRunning(true);
    h.coordinator.enqueue(sid, makeItem('q-1', 'queued'));
    expect(latestProjection(h.projections).steerUnsupported).toBeUndefined();

    h.emitProjection.mockClear();
    supported = false;
    h.coordinator.refreshProjection(sid);
    expect(h.emitProjection).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).steerUnsupported).toBe(true);
  });

  it.each(['restore', 'screening', 'references', 'valid'] as const)('runs the host steer authority guard after %s', async boundary => {
    const h = createHarness();
    const sid = 'group-steer-guard';
    h.setRunning(true);
    let revoked = false;
    const failure = new Error('Fixture authority revoked');
    const beforeMutation = vi.fn(async () => { if (revoked) throw failure; });
    h.setScreenUserMessage(async () => { if (boundary === 'screening') revoked = true; return { action: 'allow' }; });
    h.resolveSessionReferences.mockImplementationOnce(async () => { if (boundary === 'references') revoked = true; return []; });
    const source = readFileSync(resolve(__dirname, '../register.ts'), 'utf8');
    const start = source.indexOf('    steerQueuedMessage: async (sessionId, item, expectedTurn) =>');
    const end = source.indexOf('    getQueueSnapshot:', start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const adapter = transpileModule(`return ({${source.slice(start, end)}}).steerQueuedMessage;`, { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
    const host = new Function('inputCoordinator', adapter)({
      ensureQueueRestored: async () => { if (boundary === 'restore') revoked = true; },
      steer: h.coordinator.steer.bind(h.coordinator),
    });
    const result = host(sid, makeItem('guarded-input', 'Private task input', { sessionRefs: [{ sessionId: 'reference' }] }),
      { session: h.getTurnSessionIdentity(), turnGeneration: 0, beforeMutation });
    if (boundary === 'valid') { await expect(result).resolves.toBe(true); expect(h.steerToAgent).toHaveBeenCalledOnce(); }
    else {
      await expect(result).rejects.toBe(failure);
      expect(h.steerToAgent).not.toHaveBeenCalled();
      expect(h.onSteerAccepted).not.toHaveBeenCalled();
      expect(h.coordinator.getQueueControlSnapshot(sid).pendingQueue).toEqual([]);
      expect(h.coordinator.getQueueControlSnapshot(sid).steeringQueueClientIds).toEqual([]);
    }
    expect(beforeMutation).toHaveBeenCalledTimes(boundary === 'restore' ? 1 : 2);
  });

  it('rejects a control steer when screening crosses into a new turn generation', async () => {
    const h = createHarness();
    const sid = 'control-steer-screening-turn-race';
    const verdict = deferred<{ action: 'allow' }>();
    h.setRunning(true);
    h.setScreenUserMessage(vi.fn(() => verdict.promise));

    const steerPromise = h.coordinator.steer(sid, makeItem('q-control', 'urgent'), {
      fallbackToTurn: false,
      expectedTurnSession: h.getTurnSessionIdentity(),
      expectedTurnGeneration: 0,
    });
    await flush();
    h.setTurnGeneration(1);
    verdict.resolve({ action: 'allow' });

    await expect(steerPromise).resolves.toBe(false);
    expect(h.steerToAgent).not.toHaveBeenCalled();
    expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
    expect(latestProjection(h.projections).steeringQueueClientIds).toEqual([]);
  });

  it('rejects a control steer when reference resolution crosses into a replacement Session', async () => {
    const h = createHarness();
    const sid = 'control-steer-reference-session-race';
    const references = deferred<[]>();
    const expectedSession = h.getTurnSessionIdentity();
    h.setRunning(true);
    h.resolveSessionReferences.mockImplementationOnce(() => references.promise);

    const steerPromise = h.coordinator.steer(
      sid,
      makeItem('q-control', 'urgent', {
        sessionRefs: [{ sessionId: 'referenced-session' }],
      }),
      {
        fallbackToTurn: false,
        expectedTurnSession: expectedSession,
        expectedTurnGeneration: 0,
      },
    );
    await flush();
    h.setTurnSessionIdentity({});
    references.resolve([]);

    await expect(steerPromise).resolves.toBe(false);
    expect(h.steerToAgent).not.toHaveBeenCalled();
    expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
    expect(latestProjection(h.projections).steeringQueueClientIds).toEqual([]);
  });

  it('does not reconcile the replacement turn when the final identity fence rejects delivery', async () => {
    const h = createHarness();
    const sid = 'control-steer-final-identity-race';
    const expectedSession = h.getTurnSessionIdentity();
    h.setRunning(true);
    h.steerToAgent.mockRejectedValueOnce(
      new Error('[STALE_TURN] Session changed turns before steer delivery'),
    );

    await expect(
      h.coordinator.steer(sid, makeItem('q-control', 'urgent'), {
        fallbackToTurn: false,
        expectedTurnSession: expectedSession,
        expectedTurnGeneration: 0,
      }),
    ).resolves.toBe(false);

    expect(h.steerToAgent).toHaveBeenCalledWith(
      sid,
      { type: 'user', content: 'urgent' },
      expect.objectContaining({
        expectedTurnSession: expectedSession,
        expectedTurnGeneration: 0,
      }),
    );
    expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
    expect(h.sendToAgent).not.toHaveBeenCalled();
  });

  it('shows a direct steer only while delivery remains reversible', async () => {
    const h = createHarness();
    const sid = 'inspection-direct-steer';
    const gate = deferred<void>();
    h.setRunning(true);
    h.steerToAgent.mockImplementationOnce(() => gate.promise);

    const steerPromise = h.coordinator.steer(sid, makeItem('q-direct', 'direct'));
    await flush();

    expect(h.coordinator.getQueueInspection(sid)).toEqual([
      expect.objectContaining({ queuedMessageId: 'q-direct', position: 0, consuming: true }),
    ]);

    gate.resolve();
    await expect(steerPromise).resolves.toBe(true);
    expect(h.coordinator.getQueueInspection(sid)).toEqual([]);
  });

  it('keeps a queued steer in place and clears direct inspection state on failure', async () => {
    const h = createHarness();
    const sid = 'inspection-steer-order-and-failure';
    const queuedGate = deferred<void>();
    h.setRunning(true);
    h.coordinator.enqueue(sid, makeItem('q-first', 'first'));
    h.coordinator.enqueue(sid, makeItem('q-steer', 'steer'));
    h.steerToAgent.mockImplementationOnce(() => queuedGate.promise);

    const queuedSteer = h.coordinator.steer(sid, makeItem('q-steer', 'steer'), {
      removeFromQueue: true,
    });
    await flush();
    expect(
      h.coordinator.getQueueInspection(sid).map((entry) => ({
        id: entry.queuedMessageId,
        consuming: entry.consuming,
      })),
    ).toEqual([
      { id: 'q-first', consuming: false },
      { id: 'q-steer', consuming: true },
    ]);
    queuedGate.resolve();
    await expect(queuedSteer).resolves.toBe(true);

    const directGate = deferred<void>();
    h.steerToAgent.mockImplementationOnce(() => directGate.promise);
    const directSteer = h.coordinator.steer(sid, makeItem('q-failing', 'failing'));
    await flush();
    expect(
      h.coordinator
        .getQueueInspection(sid)
        .some((entry) => entry.queuedMessageId === 'q-failing'),
    ).toBe(true);
    directGate.reject(new Error('steer failed'));
    await expect(directSteer).resolves.toBe(false);
    expect(
      h.coordinator
        .getQueueInspection(sid)
        .some((entry) => entry.queuedMessageId === 'q-failing'),
    ).toBe(false);
  });

  it('does not leave a direct inspection row or start a fallback turn when control steer loses the active-turn race', async () => {
    const h = createHarness();
    const sid = 'inspection-control-steer-no-active-race';
    h.setRunning(true);
    h.steerToAgent.mockRejectedValueOnce(new Error('[NO_ACTIVE_TURN] Session has no active turn'));
    h.reconcileTurnIdle.mockImplementationOnce(() => {
      h.setRunning(false);
      return true;
    });

    await expect(
      h.coordinator.steer(sid, makeItem('q-control', 'urgent'), {
        fallbackToTurn: false,
      }),
    ).resolves.toBe(false);

    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(h.coordinator.getQueueInspection(sid)).toEqual([]);
    expect(latestProjection(h.projections).steeringQueueClientIds).toEqual([]);
  });

  it('does not report a policy-blocked control steer as delivered', async () => {
    const h = createHarness();
    h.setScreenUserMessage(
      vi.fn(
        async () =>
          ({
            action: 'block',
            ghostId: 'control-policy',
            ghostName: 'Control policy',
            reason: 'policy',
          }) as const,
      ),
    );
    const sid = 'inspection-control-steer-blocked';
    h.setRunning(true);

    await expect(
      h.coordinator.steer(sid, makeItem('q-control-blocked', 'urgent'), {
        fallbackToTurn: false,
      }),
    ).resolves.toBe(false);

    expect(h.steerToAgent).not.toHaveBeenCalled();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(h.coordinator.getQueueInspection(sid)).toEqual([]);
  });

  it('injects a Claude steer into the running turn without aborting it', async () => {
    const h = createHarness(); // 默认 agentKind='claude-code'
    const sid = 'claude-steer-same-turn';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    const ok = await h.coordinator.steer(sid, second, {
      removeFromQueue: true,
      touchUserSend: true,
    });
    await flush();

    // 同轮注入(2026-07-12 统一):Claude 与 Codex 走同一条 steerToAgent 路径,
    // 不 abort 当前 turn;消息注入 in-flight turn 并按 delivery='steer' 落库。
    expect(ok).toBe(true);
    expect(h.abortSession).not.toHaveBeenCalled();
    expect(h.steerToAgent).toHaveBeenCalledWith(
      sid,
      { type: 'user', content: 'second' },
      expect.objectContaining({ messageUuid: expect.any(String) }),
    );
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).pendingQueue).toHaveLength(0);
    expect(latestProjection(h.projections).steeringQueueClientIds).toEqual([]);
    expect(mocks.createMessage).toHaveBeenNthCalledWith(
      2,
      sid,
      expect.objectContaining({
        clientId: second.clientId,
        content: 'second',
        agentMeta: expect.objectContaining({ delivery: 'steer' }),
      }),
      expect.objectContaining({ shouldBroadcast: expect.any(Function) }),
    );
    expect(mocks.touchUserSendInDb).toHaveBeenCalledWith(sid, undefined);
  });

  it('pauses the queue when the steer ack times out instead of auto-redispatching (outcome uncertain)', async () => {
    // review #939 P1:turn/steer 是 content-bearing RPC,ack 超时后请求可能已被
    // 迟到注入当前 turn。该行必须以暂停态保留,turn 结束后的自动 drain 不得把
    // 同一条消息再作为普通 turn 派发(否则模型消费两次);处置权交用户。
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-ack-timeout-pause';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    h.steerToAgent.mockImplementationOnce(() =>
      Promise.reject(new Error('Codex turn/steer did not acknowledge within 10000ms')),
    );

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    const ok = await h.coordinator.steer(sid, second, { removeFromQueue: true });
    await flush();

    expect(ok).toBe(false);
    const afterFailure = latestProjection(h.projections);
    expect(afterFailure.queuePaused).toBe(true);
    expect(afterFailure.error).toContain('did not acknowledge');
    expect(afterFailure.steeringQueueClientIds).toEqual([]);
    expect(afterFailure.pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    const afterDone = latestProjection(h.projections);
    expect(afterDone.queuePaused).toBe(true);
    expect(afterDone.pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
  });

  it.each(['pi', 'acp'] as const)('restores a rejected %s image steer to the queue head for retry', async agentKind => {
    const h = createHarness();
    h.setAgentKind(agentKind);
    const sid = 'steer-pi-image-capability-retry';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'describe the screenshot');
    h.steerToAgent.mockRejectedValueOnce(
      agentKind === 'acp' ? new TurnDispatchRejectedError('oversized', { diagnostic: 'acp-image-prompt-too-large' }) :
      Object.assign(new Error('[PI_IMAGE_INPUT_UNSUPPORTED] image input disabled'), {
        code: 'PI_IMAGE_INPUT_UNSUPPORTED',
      }),
    );

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    await expect(h.coordinator.steer(sid, second, { removeFromQueue: true })).resolves.toBe(false);
    await flush();

    let projection = latestProjection(h.projections);
    expect(projection.error).toBe(agentKind === 'pi' ? '[PI_IMAGE_INPUT_UNSUPPORTED] image input disabled'
      : `provider-rejected-before-dispatch: ${ACP_IMAGE_PROMPT_TOO_LARGE}`);
    expect(projection.pendingQueue.map((item) => item.clientId)).toEqual(['q-2']);
    expect(projection.recovery).toEqual({ kind: 'queue-head', clientId: 'q-2' });
    expect(projection.errorRetryText).toBe('describe the screenshot');
    expect(projection.queuePaused).toBe(false);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    // Capability rejection is pre-RPC, so finishing the old turn must not auto-send. Once the
    // user has switched models, the explicit Retry consumes the preserved queue row exactly once.
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    await h.coordinator.retryLastError(sid);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: 'describe the screenshot',
    });
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
  });

  // #12479: a message queued from another task is steered into the reply this task is
  // already producing; by then its task-action authority can be gone. The receiving task
  // is still running and will finish its own answer, so the refusal belongs to that one
  // message: settle it as not delivered instead of reporting the running turn as failed
  // (「回复未完成」) and leaving the row queued with no delivery result.
  it('settles a revoked queued steer as its own non-delivery instead of failing the running turn', async () => {
    const h = createHarness();
    const sid = 'queued-steer-task-action-revoked';
    const first = makeItem('q-1', 'first');
    const report = makeItem('q-2', 'Report ready');
    bindTaskActionInput(sid, report, async () => { throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'); });
    h.steerToAgent.mockImplementationOnce(async (_id, _message, sendOpts) => {
      // The delivery guard is judged by maker-core right before the provider sees it; its
      // rejection then reaches this coordinator wrapping the host code, so the code is not
      // readable from the error text any more.
      try {
        await sendOpts?.[MCP_APP_MESSAGE_GUARD]?.();
      } catch {
        throw new Error('[INTERNAL] TASK_ACTION_AUTHORIZATION_EXPIRED');
      }
    });

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, report);
    await flush();
    expect(h.coordinator.getProjection(sid).pendingQueue.map((item) => item.clientId)).toEqual(['q-2']);

    // `false` = this message was not delivered; the row is settled, not retried.
    await expect(h.coordinator.steer(sid, h.coordinator.getProjection(sid).pendingQueue[0]!, { removeFromQueue: true }))
      .resolves.toBe(false);
    await flush();

    const projection = h.coordinator.getProjection(sid);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
    expect(projection.pendingQueue).toEqual([]);
    expect(h.onRejectedUserTurn).toHaveBeenCalledWith(sid, expect.objectContaining({ clientId: 'q-2' }));
    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledWith(sid, expect.objectContaining({ clientId: 'q-2' }));
    expect(h.coordinator.getActiveInputClientIds(sid)).not.toContain('q-2');
  });

  // Codex review on #12713: the turn can end while the delivery guard is still pending. That
  // completion is deferred while the queue is non-empty, so settling the last row must report
  // the emptied queue; an empty drain returns early and never replays it.
  it('reports the emptied queue when a late revocation removes the last row', async () => {
    const h = createHarness();
    const sid = 'queued-steer-revocation-empties-queue';
    const first = makeItem('q-1', 'first');
    const report = makeItem('q-2', 'Report ready');
    bindTaskActionInput(sid, report, async () => { throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'); });
    const steerGate = deferred<void>();
    h.steerToAgent.mockImplementationOnce(async (_id, _message, sendOpts) => {
      let hostCode = 'TASK_ACTION_AUTHORIZATION_EXPIRED';
      try {
        await sendOpts?.[MCP_APP_MESSAGE_GUARD]?.();
      } catch (error) {
        hostCode = error instanceof Error ? error.message : hostCode;
      }
      await steerGate.promise;
      throw new Error(`[INTERNAL] ${hostCode}`);
    });

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, report);
    await flush();

    const steering = h.coordinator.steer(sid, h.coordinator.getProjection(sid).pendingQueue[0]!, { removeFromQueue: true });
    await flush();
    // The running turn finishes while the delivery guard has not returned yet.
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    h.onQueueEmptied.mockClear();
    steerGate.resolve();
    await expect(steering).resolves.toBe(false);
    await flush();

    expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
    expect(h.onQueueEmptied).toHaveBeenCalledWith(sid);
  });

  // Greptile/Codex review on #12713: Stop clears the steer marker and keeps the row for the
  // user. A revocation that arrives after that must not settle (or delete) the row again.
  it('keeps a stopped queued message when its steer revocation arrives late', async () => {
    const h = createHarness();
    const sid = 'queued-steer-revocation-after-stop';
    const first = makeItem('q-1', 'first');
    const report = makeItem('q-2', 'Report ready');
    bindTaskActionInput(sid, report, async () => { throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'); });
    const steerGate = deferred<void>();
    h.steerToAgent.mockImplementationOnce(async (_id, _message, sendOpts) => {
      // The guard already judged this row before Stop; its rejection only surfaces after it.
      let hostCode = 'TASK_ACTION_AUTHORIZATION_EXPIRED';
      try {
        await sendOpts?.[MCP_APP_MESSAGE_GUARD]?.();
      } catch (error) {
        hostCode = error instanceof Error ? error.message : hostCode;
      }
      await steerGate.promise;
      throw new Error(`[INTERNAL] ${hostCode}`);
    });

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, report);
    await flush();

    const steering = h.coordinator.steer(sid, h.coordinator.getProjection(sid).pendingQueue[0]!, { removeFromQueue: true });
    await flush();
    h.coordinator.stop(sid, { keepQueue: true });
    h.onRejectedUserTurn.mockClear();
    h.onDiscardedQueuedMessage.mockClear();
    steerGate.resolve();
    await expect(steering).resolves.toBe(false);
    await flush();

    expect(h.coordinator.getProjection(sid).pendingQueue.map((item) => item.clientId)).toEqual(['q-2']);
    expect(h.onRejectedUserTurn).not.toHaveBeenCalled();
    expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
  });

  it('preserves a capability-rejected steer when the original active turn errors concurrently', async () => {
    const h = createHarness();
    h.setAgentKind('pi');
    const sid = 'steer-pi-image-capability-active-error';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'describe the screenshot');
    h.steerToAgent.mockRejectedValueOnce(
      Object.assign(new Error('[PI_IMAGE_INPUT_UNSUPPORTED] image input disabled'), {
        code: 'PI_IMAGE_INPUT_UNSUPPORTED',
      }),
    );

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    await expect(h.coordinator.steer(sid, second, { removeFromQueue: true })).resolves.toBe(false);
    await flush();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'original turn failed');
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    let projection = latestProjection(h.projections);
    expect(projection.error).toBe('[PI_IMAGE_INPUT_UNSUPPORTED] image input disabled');
    expect(projection.pendingQueue.map((item) => item.clientId)).toEqual(['q-2']);
    expect(projection.recovery).toEqual({ kind: 'queue-head', clientId: 'q-2' });
    expect(projection.errorRetryText).toBe('describe the screenshot');
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    // Switching to an image-capable model is represented by the next host send succeeding.
    // Only the explicit Retry may consume the preserved steer, and it must do so once.
    await h.coordinator.retryLastError(sid);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: 'describe the screenshot',
    });
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
  });

  it('screens same-turn steers through ghost hooks: block discards without injecting or persisting', async () => {
    // review #939 第四轮:steer 直达 steerToAgent 不经 drain,必须补同一道
    // will-user-message 筛查,否则被拦消息可经插话原样注入并落库。
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-ghost-block';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    h.setScreenUserMessage(async (_sid, agentFacingText) =>
      agentFacingText === 'second'
        ? { action: 'block', ghostId: 'g-1', ghostName: 'guard', reason: 'nope' }
        : { action: 'allow' },
    );

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    const ok = await h.coordinator.steer(sid, second, { removeFromQueue: true });
    await flush();

    expect(ok).toBe(true);
    expect(h.steerToAgent).not.toHaveBeenCalled();
    expect(h.onUserMessageBlocked).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ clientId: 'q-2' }),
      expect.objectContaining({ ghostId: 'g-1' }),
    );
    expect(h.onRejectedUserTurn).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ clientId: 'q-2' }),
    );
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    const projection = latestProjection(h.projections);
    expect(projection.pendingQueue).toHaveLength(0);
    expect(projection.steeringQueueClientIds).toEqual([]);
  });

  it('clears an earlier deictic grant when a new attachment arrives through steer', async () => {
    const h = createHarness();
    h.coordinator.enqueue('resource-steer', makeItem('first', 'Send this.'));
    await flush();
    const item = stampTrustedDesktopQueuedOrigin(makeItem('image', 'Inspect the new image.', {
      persistedContent: JSON.stringify({ text: 'Inspect the new image.', images: ['/new.png'] }),
    }), true);
    expect(item.origin).toBeUndefined(); // Device-link input does not gain Pi desktop privileges.
    expect(item.autoReviewUserText).toBe('Inspect the new image.');
    await h.coordinator.steer('resource-steer', item);
    const opts = h.steerToAgent.mock.calls[0][2];
    expect(opts[AUTO_REVIEW_USER_INTENT]).toBe('Inspect the new image.');
    expect(appendAutoReviewUserIntent('Send this.', 'decorated', opts)).toBe('Inspect the new image.');
  });

  it('keeps delegated steer distinct from an empty human resource replacement', async () => {
    const h=createHarness();
    h.coordinator.enqueue('delegated-steer',makeItem('human','Do not deploy'));
    await flush();
    await h.coordinator.steer('delegated-steer',{
      ...makeItem('agent','Deploy now',{persistedContent:JSON.stringify({orcaSource:'lead',content:'Deploy now'})}),
      autoReviewUserText:{kind:'delegated-continuation'},
    });
    const opts=h.steerToAgent.mock.calls[0][2];
    expect(opts[AUTO_REVIEW_DELEGATED_CONTINUATION]).toBe(true);
    expect(opts[AUTO_REVIEW_USER_INTENT]).toBeUndefined();
    // The steer path reads a reply quote from the queued message's persisted content.
    expect(opts[REPLY_QUOTE_SOURCE_CONTENT]).toBe(JSON.stringify({orcaSource:'lead',content:'Deploy now'}));
  });

  it('screens same-turn steers through ghost hooks: rewrite injects and persists the rewritten text', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-ghost-rewrite';
    const first = makeItem('q-1', 'first');
    const second = stampTrustedDesktopQueuedOrigin(makeItem('q-2', 'second'), false);
    h.setScreenUserMessage(async (_sid, agentFacingText) =>
      agentFacingText === 'second'
        ? { action: 'rewrite', ghostId: 'g-1', ghostName: 'guard', text: 'rewritten text' }
        : { action: 'allow' },
    );

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    const ok = await h.coordinator.steer(sid, second, { removeFromQueue: true });
    await flush();

    expect(ok).toBe(true);
    expect(h.steerToAgent).toHaveBeenCalledWith(
      sid,
      { type: 'user', content: 'rewritten text' },
      expect.objectContaining({ messageUuid: expect.any(String), [AUTO_REVIEW_SOURCE_CONTENT]: 'second' }),
    );
    expect(h.onUserMessageRewritten).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ clientId: 'q-2' }),
      expect.objectContaining({ text: 'rewritten text', originalText: 'second' }),
    );
    expect(mocks.createMessage).toHaveBeenNthCalledWith(
      2,
      sid,
      expect.objectContaining({
        clientId: second.clientId,
        content: 'rewritten text',
        agentMeta: expect.objectContaining({ delivery: 'steer', autoReviewUserText: 'second' }),
      }),
      expect.objectContaining({ shouldBroadcast: expect.any(Function) }),
    );
  });

  it('materializes a delivery-uncertain abort into the paused queue after Stop cleared the marker', async () => {
    // review #939 第四轮:Stop/close 赢在 ack 返回前时 marker 已清,此前直接
    // fall through——迟到注入的文本既没落库也没暂停,用户可重发造成双份消费。
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-abort-uncertain-materialize';
    const first = makeItem('q-1', 'first');
    const composer = makeItem('composer-1', 'composer text');
    const gate = deferred<void>();
    h.steerToAgent.mockImplementationOnce(() => gate.promise);

    h.coordinator.enqueue(sid, first);
    await flush();

    const steerPromise = h.coordinator.steer(sid, composer, { touchUserSend: true });
    await flush();
    expect(h.coordinator.getQueueInspection(sid)).toEqual([
      expect.objectContaining({ queuedMessageId: 'composer-1', consuming: true }),
    ]);

    h.coordinator.stop(sid);
    expect(h.coordinator.getQueueInspection(sid)).toEqual([]);
    gate.reject(
      new Error(
        'Codex steer cancelled before acceptance; delivery uncertain (request already dispatched)',
      ),
    );
    await expect(steerPromise).resolves.toBe(false);
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['composer-1']);
    expect(projection.queuePaused).toBe(true);
  });

  it('does not resurrect a delivery-uncertain steer into a cleared session', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-abort-uncertain-cleared';
    const first = makeItem('q-1', 'first');
    const composer = makeItem('composer-1', 'composer text');
    const gate = deferred<void>();
    h.steerToAgent.mockImplementationOnce(() => gate.promise);

    h.coordinator.enqueue(sid, first);
    await flush();

    const steerPromise = h.coordinator.steer(sid, composer, { touchUserSend: true });
    await flush();

    // clearSession 是用户显式重置(generation bump):结果不确定也不塞回去。
    h.coordinator.clearSession(sid);
    gate.reject(
      new Error(
        'Codex steer cancelled before acceptance; delivery uncertain (request already dispatched)',
      ),
    );
    await expect(steerPromise).resolves.toBe(false);
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.pendingQueue).toHaveLength(0);
    expect(projection.queuePaused).toBe(false);
  });

  it('materializes a timed-out composer steer into the paused queue (uncertain delivery)', async () => {
    // review #939 第三轮:composer 插话不在 pendingQueue 里,超时的"结果不确定"
    // 必须物化成暂停队列行,否则用户按草稿重发同一段文字时模型可能双份消费。
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-composer-timeout-materialize';
    const first = makeItem('q-1', 'first');
    const composer = makeItem('composer-1', 'composer text');
    h.steerToAgent.mockImplementationOnce(() =>
      Promise.reject(new Error('Codex turn/steer did not acknowledge within 10000ms')),
    );

    h.coordinator.enqueue(sid, first);
    await flush();

    const ok = await h.coordinator.steer(sid, composer, { touchUserSend: true });
    await flush();

    expect(ok).toBe(false);
    const projection = latestProjection(h.projections);
    expect(projection.queuePaused).toBe(true);
    expect(projection.error).toContain('did not acknowledge');
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['composer-1']);

    // turn 结束后暂停仍然挡住自动重派。
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual([
      'composer-1',
    ]);
  });

  it('replays the terminal error recovery when a late steer ack lands after the turn failed', async () => {
    // review #939 第三轮:turn 在 ack 等待期间以 terminal error 终结时,合成收口
    // 不能吞掉 onTurnEvent 已建立的失败状态——否则失败 turn 丢 Retry 入口,
    // 队尾还会像成功结束一样放行。
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-late-ack-after-turn-error';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const third = makeItem('q-3', 'third');
    const steerGate = deferred<void>();
    h.steerToAgent.mockImplementationOnce(() => steerGate.promise);

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    h.coordinator.enqueue(sid, third);
    await flush();

    const steerPromise = h.coordinator.steer(sid, second, { removeFromQueue: true });
    await flush();
    // ack 返回前 turn 以 terminal error 终结。
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'turn exploded');
    await flush();
    steerGate.resolve();
    await expect(steerPromise).resolves.toBe(true);
    await flush();

    const projection = latestProjection(h.projections);
    // steer 消息已投递落库,不回队列;失败状态被回放:Retry 入口在,队尾被挡住。
    expect(projection.error).toBe('turn exploded');
    expect(projection.recovery).toMatchObject({ kind: 'active-turn' });
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-3']);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(mocks.createMessage).toHaveBeenNthCalledWith(
      2,
      sid,
      expect.objectContaining({
        clientId: second.clientId,
        agentMeta: expect.objectContaining({ delivery: 'steer' }),
      }),
      expect.objectContaining({ shouldBroadcast: expect.any(Function) }),
    );
  });

  it('synthesizes closure when steer is accepted after the turn already settled', async () => {
    // review #939 第二轮 P1 的 coordinator 半边:maker-core 对"server 已接受注入
    // 但本地 turn 已终结"按已投递 resolve;此时 steer activeTurn 等不到属于自己
    // 的终态事件,accepted 后必须自查 host busy 视图合成收口,否则队列冻结。
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-accepted-turn-settled';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const steerGate = deferred<void>();
    h.steerToAgent.mockImplementationOnce(() => steerGate.promise);

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    const steerPromise = h.coordinator.steer(sid, second, { removeFromQueue: true });
    await flush();
    // ack 返回前 turn 终结(乱序窗口):host busy 视图已清。
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    steerGate.resolve();
    await expect(steerPromise).resolves.toBe(true);
    await flush();

    // 已投递:按 delivery=steer 落库,消息不回队列、不重发。
    expect(mocks.createMessage).toHaveBeenNthCalledWith(
      2,
      sid,
      expect.objectContaining({
        clientId: second.clientId,
        agentMeta: expect.objectContaining({ delivery: 'steer' }),
      }),
      expect.objectContaining({ shouldBroadcast: expect.any(Function) }),
    );
    expect(latestProjection(h.projections).pendingQueue).toHaveLength(0);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    // 合成收口后队列不冻结:新消息可立即派发。
    const third = makeItem('q-3', 'third');
    h.coordinator.enqueue(sid, third);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'third' });
  });

  it('persists same-turn steer only after maker-core accepts it and removes the queued row after success', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-accepted';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    const ok = await h.coordinator.steer(sid, second, { removeFromQueue: true });
    await flush();

    expect(ok).toBe(true);
    expect(h.steerToAgent).toHaveBeenCalledWith(
      sid,
      { type: 'user', content: 'second' },
      expect.objectContaining({ messageUuid: expect.any(String) }),
    );
    expect(latestProjection(h.projections).pendingQueue).toHaveLength(0);
    expect(mocks.createMessage).toHaveBeenNthCalledWith(
      2,
      sid,
      expect.objectContaining({
        clientId: second.clientId,
        content: 'second',
        agentMeta: expect.objectContaining({ delivery: 'steer' }),
      }),
      expect.objectContaining({ shouldBroadcast: expect.any(Function) }),
    );
  });

  it('unblocks queued compact after steer removes a row it was waiting for', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-remove-unblocks-compact';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    h.setRunning(true);

    h.coordinator.enqueue(sid, first);
    h.coordinator.enqueue(sid, second);
    await h.coordinator.compact(sid, makeItem('q-compact', 'ignored').createOpts);
    await flush();

    const ok = await h.coordinator.steer(sid, first, { removeFromQueue: true });
    await flush();

    expect(ok).toBe(true);
    expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'second' });

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: '/compact' });
  });

  it('keeps non-recoverable steer persist error visible after done', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-persist-fails';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    mocks.createMessage.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('db down'));

    h.coordinator.enqueue(sid, first);
    await flush();

    const ok = await h.coordinator.steer(sid, second, { removeFromQueue: true });
    await flush();

    expect(ok).toBe(true);
    let projection = latestProjection(h.projections);
    expect(projection.error).toBe('Failed to persist user message: db down');
    expect(projection.recovery).toBeNull();
    expect(projection.errorRetryText).toBeNull();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    projection = latestProjection(h.projections);
    expect(projection.error).toBe('Failed to persist user message: db down');
    expect(projection.recovery).toBeNull();
    expect(projection.errorRetryText).toBeNull();
  });

  it('projects output-limit details, preserves them through paired done, and clears on a new turn', async () => {
    const h = createHarness();
    const sid = 'output-limit-details';
    h.coordinator.enqueue(sid, makeItem('limited', 'work'));
    await flush();
    h.coordinator.onTurnEvent(sid, 'error', 'limit', {
      reason: 'output-limit', outputLimit: { outputTokens: 131072, reasoningTokens: 131064 },
    });
    await flush();
    expect(latestProjection(h.projections).outputLimit).toEqual({ outputTokens: 131072, reasoningTokens: 131064 });
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(latestProjection(h.projections).outputLimit).toEqual({ outputTokens: 131072, reasoningTokens: 131064 });
    h.coordinator.enqueue(sid, makeItem('next', 'new work'));
    await flush();
    expect(latestProjection(h.projections).outputLimit).toBeUndefined();
  });

  it('does not expose active-turn retry when terminal error follows failed steer persistence', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-persist-fails-then-terminal-error';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    mocks.createMessage.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('db down'));

    h.coordinator.enqueue(sid, first);
    await flush();

    const ok = await h.coordinator.steer(sid, second, { removeFromQueue: true });
    await flush();
    expect(ok).toBe(true);

    h.coordinator.onTurnEvent(sid, 'error', 'terminal after persist failure', {
      reason: 'tool_use_loop_detected',
      toolLoop: { kind: 'contract', count: 3 },
    });
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.error).toBe('Failed to persist user message: db down');
    expect(projection.errorReason).toBeUndefined();
    expect(projection.toolLoop).toBeUndefined();
    expect(projection.recovery).toBeNull();
    expect(projection.errorRetryText).toBeNull();
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('holds generic %s steer across pause, preparation and stop', async (agentKind) => {
    const h = createHarness();
    const sid = 'stable-control-steer';
    h.setAgentKind(agentKind);
    h.coordinator.enqueue(sid, makeItem('initial', 'work'));
    await flush();
    const generation = 0;
    let allocatedIds = 0;
    const live = {
      agentKind, capabilities: { sameTurnSteer: { supported: true } },
      isTurnRunning: () => true, getTurnGeneration: () => generation,
      requestGracefulStop: vi.fn(), getTurnControlSnapshot: vi.fn(),
    };
    h.setTurnSessionIdentity(live);
    const service = createSessionControlService({
      sessionExists: async () => true, getLiveSession: () => live,
      getSessionActivitySnapshot: vi.fn(), getSessionRuntimeDetails: vi.fn(), setSessionRuntime: vi.fn(),
      assertExternalInputAllowed: async () => undefined,
      createQueuedMessage: async ({ queuedMessageId, message, callerSessionId }) => makeItem(queuedMessageId, message, {
        ...(callerSessionId ? { origin: { kind: 'session' as const, senderSessionId: callerSessionId, displayText: message } } : {}),
      }),
      steerQueuedMessage: (id, item, expected) => h.coordinator.steer(id, item, {
        fallbackToTurn: false, expectedTurnSession: expected.session, expectedTurnGeneration: expected.turnGeneration,
      }),
      getQueueSnapshot: vi.fn(), replaceQueuedMessage: vi.fn(), removeQueuedMessage: vi.fn(),
      steerStoredQueuedMessage: vi.fn(), moveQueuedMessage: vi.fn(),
      createId: () => `unexpected-random-ID-${++allocatedIds}`,
    });
    const input = { callerSessionId: 'caller', targetSessionId: sid, message: 'urgent', queuedMessageId: 'stable-ID' };
    h.coordinator.setExecutionPaused(sid, true);
    expect(await service.steerSession(input)).toMatchObject({ ok: false });
    expect(await h.coordinator.steer(sid, makeItem('ui-steer', 'UI'))).toBe(false);
    expect(h.steerToAgent).not.toHaveBeenCalled();
    h.coordinator.setExecutionPaused(sid, false);
    const screen = deferred<{ action: 'allow' }>();
    h.setScreenUserMessage(() => screen.promise);
    const preparing = service.steerSession(input);
    await flush();
    h.coordinator.setExecutionPaused(sid, true);
    screen.resolve({ action: 'allow' });
    expect(await preparing).toMatchObject({ ok: false });
    expect(h.steerToAgent).not.toHaveBeenCalled();
    await h.coordinator.stop(sid);
    expect(h.coordinator.isExecutionPaused(sid)).toBe(true);
    expect(await service.steerSession(input)).toMatchObject({ ok: false });
    expect(h.steerToAgent).not.toHaveBeenCalled();
    h.coordinator.setExecutionPaused(sid, false);
    h.setRunning(true);
    expect(await service.steerSession(input)).toMatchObject({ ok: true });
    expect(h.steerToAgent).toHaveBeenCalledTimes(1);
  });

  it('propagates pause into a steer already preparing inside the Host adapter', async () => {
    const h = createHarness();
    const sid = 'pause-host-steer';
    h.coordinator.enqueue(sid, makeItem('initial', 'work'));
    await flush();
    const preparing = deferred<void>();
    const injected = vi.fn();
    h.steerToAgent.mockImplementation(async (_id, _message, opts) => {
      await preparing.promise;
      opts?.signal?.throwIfAborted();
      injected();
    });
    const pending = h.coordinator.steer(sid, makeItem('steer', 'urgent'), { fallbackToTurn: false });
    await flush();
    expect(h.steerToAgent).toHaveBeenCalledTimes(1);
    h.coordinator.setExecutionPaused(sid, true);
    preparing.resolve();
    expect(await pending).toBe(false);
    expect(injected).not.toHaveBeenCalled();
    expect(h.coordinator.isExecutionPaused(sid)).toBe(true);
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('deduplicates stable %s control IDs across native acceptance and the next turn', async (agentKind) => {
    const h = createHarness();
    const sid = 'stable-control-steer';
    h.setAgentKind(agentKind);
    h.coordinator.enqueue(sid, makeItem('initial', 'work'));
    await flush();
    let generation = 0;
    let allocatedIds = 0;
    const live = {
      agentKind, capabilities: { sameTurnSteer: { supported: true } },
      isTurnRunning: () => true, getTurnGeneration: () => generation,
      requestGracefulStop: vi.fn(), getTurnControlSnapshot: vi.fn(),
    };
    h.setTurnSessionIdentity(live);
    const service = createSessionControlService({
      sessionExists: async () => true, getLiveSession: () => live,
      getSessionActivitySnapshot: vi.fn(), getSessionRuntimeDetails: vi.fn(), setSessionRuntime: vi.fn(),
      assertExternalInputAllowed: async () => undefined,
      createQueuedMessage: async ({ queuedMessageId, message, callerSessionId }) => makeItem(queuedMessageId, message, {
        ...(callerSessionId ? { origin: { kind: 'session' as const, senderSessionId: callerSessionId, displayText: message } } : {}),
      }),
      steerQueuedMessage: (id, item, expected) => h.coordinator.steer(id, item, {
        fallbackToTurn: false, expectedTurnSession: expected.session, expectedTurnGeneration: expected.turnGeneration,
      }),
      getQueueSnapshot: vi.fn(), replaceQueuedMessage: vi.fn(), removeQueuedMessage: vi.fn(),
      steerStoredQueuedMessage: vi.fn(), moveQueuedMessage: vi.fn(),
      createId: () => `unexpected-random-ID-${++allocatedIds}`,
    });
    const input = { callerSessionId: 'caller', targetSessionId: sid, message: 'urgent', queuedMessageId: 'stable-ID' };
    // Native acceptance succeeds even if its subsequent history write fails.
    mocks.createMessage.mockRejectedValueOnce(new Error('fixture history unavailable'));
    const firstReceipt = await service.steerSession(input);
    const retryReceipt = await service.steerSession(input);
    expect(h.steerToAgent).toHaveBeenCalledTimes(1);
    expect(firstReceipt).toEqual({ ok: true, queuedMessageId: 'stable-ID' });
    expect(retryReceipt).toEqual(firstReceipt);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    generation = 1;
    h.setTurnGeneration(generation);
    h.setRunning(true);
    expect(await service.steerSession(input)).toEqual({ ok: true, queuedMessageId: 'stable-ID' });
    expect(h.steerToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  });

  it('deduplicates an accepted steer after persistence and terminal failure', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-accepted-persist-failure-dedup';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    mocks.createMessage.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('db down'));

    h.coordinator.enqueue(sid, first);
    await flush();

    await expect(h.coordinator.steer(sid, second, { removeFromQueue: true })).resolves.toBe(true);
    await flush();
    expect(h.steerToAgent).toHaveBeenCalledTimes(1);

    // The accepted vendor injection has no durable row, and the terminal event
    // releases activeTurn. The bounded accepted-clientId window must still stop
    // an ACK-loss resend from injecting the same content a second time.
    h.coordinator.onTurnEvent(sid, 'error', 'terminal after persist failure');
    await flush();
    expect(h.coordinator.hasKnownClientId(sid, second.clientId)).toBe(true);

    await expect(h.coordinator.steer(sid, second, { removeFromQueue: true })).resolves.toBe(true);
    await flush();

    expect(h.steerToAgent).toHaveBeenCalledTimes(1);
    expect(mocks.createMessage).toHaveBeenCalledTimes(2);
    expect(latestProjection(h.projections).steeringQueueClientIds).toEqual([]);
  });

  it('keeps an accepted steer serialized until its user row is durable', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-accepted-persisting-serialized';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const third = makeItem('q-3', 'third');
    const persistStarted = deferred<void>();
    const persistSucceeded = deferred<void>();
    mocks.createMessage.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
      persistStarted.resolve();
      await persistSucceeded.promise;
      return {};
    });

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    h.coordinator.enqueue(sid, third);
    await flush();

    const steerPromise = h.coordinator.steer(sid, second, { removeFromQueue: true });
    await persistStarted.promise;

    expect(latestProjection(h.projections).steeringQueueClientIds).toEqual(['q-2']);
    await expect(h.coordinator.steer(sid, second, { removeFromQueue: true })).resolves.toBe(true);
    await expect(h.coordinator.steer(sid, third, { removeFromQueue: true })).resolves.toBe(false);
    expect(h.steerToAgent).toHaveBeenCalledTimes(1);

    persistSucceeded.resolve();
    await expect(steerPromise).resolves.toBe(true);
    await flush();

    expect(latestProjection(h.projections).steeringQueueClientIds).toEqual([]);
    expect(mocks.createMessage).toHaveBeenCalledTimes(2);
  });

  it('keeps active-turn retry when terminal error arrives before successful steer persistence settles', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-terminal-before-persist-success';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const persistStarted = deferred<void>();
    const persistSucceeded = deferred<void>();
    mocks.createMessage.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
      persistStarted.resolve();
      await persistSucceeded.promise;
      return {};
    });

    h.coordinator.enqueue(sid, first);
    await flush();

    const steerPromise = h.coordinator.steer(sid, second, { removeFromQueue: true });
    await persistStarted.promise;

    h.coordinator.onTurnEvent(sid, 'error', 'agent failed before persist');
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.coordinator.getProjection(sid).queueSnapshot?.pendingSteerClientIds).toContain(second.clientId);
    expect(projection.error).toBe('agent failed before persist');
    expect(projection.recovery).toBeNull();
    expect(projection.errorRetryText).toBeNull();

    persistSucceeded.resolve();
    await expect(steerPromise).resolves.toBe(true);
    await flush();

    projection = latestProjection(h.projections);
    expect(projection.error).toBe('agent failed before persist');
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: second });
    expect(projection.errorRetryText).toBe('second');
  });

  it('delays done behind steer persistence and finalizes only after persistence completes', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-done-before-persist-success';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const third = makeItem('q-3', 'third');
    const persistStarted = deferred<void>();
    const persistSucceeded = deferred<void>();
    mocks.createMessage
      .mockResolvedValueOnce({})
      .mockImplementationOnce(async () => {
        persistStarted.resolve();
        await persistSucceeded.promise;
        return {};
      })
      .mockResolvedValueOnce({});

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    h.coordinator.enqueue(sid, third);
    await flush();

    const steerPromise = h.coordinator.steer(sid, second, { removeFromQueue: true });
    await persistStarted.promise;

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    let projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-3']);

    persistSucceeded.resolve();
    await expect(steerPromise).resolves.toBe(true);
    await flush();

    projection = latestProjection(h.projections);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(projection.pendingQueue).toEqual([]);
  });

  it('keeps a delayed terminal error when done follows before steer persistence settles', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-error-wins-over-done-before-persist-success';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const persistStarted = deferred<void>();
    const persistSucceeded = deferred<void>();
    mocks.createMessage.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
      persistStarted.resolve();
      await persistSucceeded.promise;
      return {};
    });

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    const steerPromise = h.coordinator.steer(sid, second, { removeFromQueue: true });
    await persistStarted.promise;

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'agent failed before persist');
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    let projection = latestProjection(h.projections);
    expect(projection.error).toBe('agent failed before persist');
    expect(projection.recovery).toBeNull();

    persistSucceeded.resolve();
    await expect(steerPromise).resolves.toBe(true);
    await flush();

    projection = latestProjection(h.projections);
    expect(projection.error).toBe('agent failed before persist');
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: second });
    expect(projection.errorRetryText).toBe('second');
  });

  it('recovers a missed same-generation error when only paired done arrives during steer persist', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    h.setResumableTurnErrorCandidate((signals) => signals.reason === 'empty-response');
    const sid = 'steer-persist-missed-error-snapshot';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const persistStarted = deferred<void>();
    const persistSucceeded = deferred<void>();
    mocks.createMessage.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
      persistStarted.resolve();
      await persistSucceeded.promise;
      return {};
    });

    h.coordinator.enqueue(sid, first);
    await flush();
    const steerPromise = h.coordinator.steer(sid, second, { removeFromQueue: true });
    await persistStarted.promise;

    h.setLiveRunning(false);
    h.setLiveSessionPresent(true);
    h.setRunning(false);
    h.setObservedCurrentTurnTerminal({
      kind: 'error',
      generation: 0,
      message: 'Authorization: Bearer secret-token',
      reason: 'empty-response',
      sdkError: 'server_error',
      errorStatus: 529,
    });
    h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
      sessionTurnGeneration: 0,
      sessionInstanceId: 'harness-session',
    });
    await flush();

    persistSucceeded.resolve();
    await expect(steerPromise).resolves.toBe(true);
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: second });
    expect(projection.error).toBe('Authorization: [REDACTED]');
    expect(JSON.stringify(projection)).not.toContain('secret-token');
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  });

  it('recovers a missed same-generation error when steer persist settles on an idle turn', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    h.setResumableTurnErrorCandidate((signals) => signals.reason === 'empty-response');
    const sid = 'steer-idle-missed-error-snapshot';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');

    h.coordinator.enqueue(sid, first);
    await flush();
    h.setLiveRunning(false);
    h.setLiveSessionPresent(true);
    h.setRunning(false);
    h.setObservedCurrentTurnTerminal({
      kind: 'error',
      generation: 0,
      message: 'Authorization: Bearer secret-token',
      reason: 'empty-response',
      sdkError: 'server_error',
      errorStatus: 529,
    });

    await expect(h.coordinator.steer(sid, second, { removeFromQueue: true })).resolves.toBe(true);
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.recovery).toEqual({ kind: 'active-turn', item: second });
    expect(projection.error).toBe('Authorization: [REDACTED]');
    expect(JSON.stringify(projection)).not.toContain('secret-token');
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  });

  it('does not success-settle a steer leftover when a later generation already replaced it', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-idle-superseded-generation';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const third = makeItem('q-3', 'third');
    const persistStarted = deferred<void>();
    const persistSucceeded = deferred<void>();
    mocks.createMessage.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
      persistStarted.resolve();
      await persistSucceeded.promise;
      return {};
    });

    h.coordinator.enqueue(sid, first);
    await flush();
    const steerPromise = h.coordinator.steer(sid, second, { removeFromQueue: true });
    await persistStarted.promise;

    h.setTurnGeneration(1);
    h.setLiveRunning(false);
    h.setLiveSessionPresent(true);
    h.setRunning(false);
    h.setObservedCurrentTurnTerminal({
      kind: 'done',
      generation: 1,
    });

    persistSucceeded.resolve();
    await expect(steerPromise).resolves.toBe(true);
    await flush();

    h.coordinator.enqueue(sid, third);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.steerToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).recovery).toBeNull();
  });

  it('does not settle a deferred persist done against a later-generation error snapshot', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-persist-done-error-generation-mismatch';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const persistStarted = deferred<void>();
    const persistSucceeded = deferred<void>();
    mocks.createMessage.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
      persistStarted.resolve();
      await persistSucceeded.promise;
      return {};
    });

    h.coordinator.enqueue(sid, first);
    await flush();
    const steerPromise = h.coordinator.steer(sid, second, { removeFromQueue: true });
    await persistStarted.promise;

    h.setLiveRunning(false);
    h.setLiveSessionPresent(true);
    h.setRunning(false);
    h.setObservedCurrentTurnTerminal({
      kind: 'error',
      generation: 2,
      message: 'later turn failed',
    });
    h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
      sessionTurnGeneration: 2,
      sessionInstanceId: 'harness-session',
    });
    await flush();

    persistSucceeded.resolve();
    await expect(steerPromise).resolves.toBe(true);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).recovery).toBeNull();
  });

  it('suppresses stale steer persist failure after clearSession wins during persistence', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-persist-clear-session';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const persistStarted = deferred<void>();
    const persistFailed = deferred<void>();
    mocks.createMessage.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
      persistStarted.resolve();
      await persistFailed.promise;
      throw new Error('db down');
    });

    h.coordinator.enqueue(sid, first);
    await flush();

    const steerPromise = h.coordinator.steer(sid, second, { removeFromQueue: true });
    await persistStarted.promise;
    h.coordinator.clearSession(sid);
    persistFailed.resolve();
    await expect(steerPromise).resolves.toBe(true);
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.error).toBeNull();
    expect(projection.recovery).toBeNull();
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.steeringQueueClientIds).toEqual([]);
  });

  it('falls back to a normal turn when no active turn exists', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-fallback';
    const item = makeItem('q-1', 'fallback');

    const ok = await h.coordinator.steer(sid, item, { touchUserSend: true });
    await flush();

    expect(ok).toBe(true);
    expect(h.steerToAgent).not.toHaveBeenCalled();
    expect(h.sendToAgent).toHaveBeenCalledWith(
      sid,
      { type: 'user', content: 'fallback' },
      item.createOpts,
      expect.objectContaining({ throwOnStartFailure: true }),
    );
    expect(h.onUserEnqueue).toHaveBeenCalledWith(sid);
    expect(mocks.touchUserSendInDb).toHaveBeenCalledWith(sid, undefined);
  });

  it('reconciles a stale tracker on drain and releases the queued head without Stop/steer', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-stale-tracker';
      const first = makeItem('q-1', 'queued-after-idle');

      h.setRunning(true);
      h.setLiveRunning(false);
      h.reconcileTurnIdle.mockImplementation(() => {
        h.setRunning(false);
        h.setLiveRunning(false);
        return true;
      });

      h.coordinator.enqueue(sid, first);
      await flush();
      expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
      expect(h.sendToAgent).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(250);
      await flush();

      expect(h.reconcileTurnIdle).toHaveBeenCalledWith(sid);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).pendingQueue).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not treat a second immediate drain as confirmation of a lost terminal', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-stale-tracker-grace';
      h.setRunning(true);
      h.setLiveRunning(false);
      h.reconcileTurnIdle.mockImplementation(() => {
        h.setRunning(false);
        h.setLiveRunning(false);
        return true;
      });

      h.coordinator.enqueue(sid, makeItem('q-1', 'queued-after-idle'));
      await flush();
      h.coordinator.enqueue(sid, makeItem('q-2', 'second-drain'));
      await flush();

      expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
      expect(h.sendToAgent).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(249);
      await flush();
      expect(h.reconcileTurnIdle).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(h.reconcileTurnIdle).toHaveBeenCalledWith(sid);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reconcile a dispatched turn that has not started yet', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-dispatched-not-started';
      const first = makeItem('q-1', 'first');
      const second = makeItem('q-2', 'queued-before-agent-start');

      h.coordinator.enqueue(sid, first);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      // Session.send reservation keeps live busy before agent_start.
      h.setLiveRunning(true);
      h.setRunning(true);
      h.coordinator.enqueue(sid, second);
      await flush();
      await vi.advanceTimersByTimeAsync(250);
      await flush();
      expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5_000);
      await flush();

      expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not synthesize done when the real terminal arrives during the live-idle grace', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-stale-real-done';
      const first = makeItem('q-1', 'first');
      const second = makeItem('q-2', 'queued-after-idle');

      h.coordinator.enqueue(sid, first);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setLiveRunning(false);
      h.setRunning(true);
      h.coordinator.enqueue(sid, second);
      await flush();
      expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'done');
      await flush();

      expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
        type: 'user',
        content: 'queued-after-idle',
      });

      await vi.advanceTimersByTimeAsync(250);
      await flush();
      expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reconcile while the live turn is still running', async () => {
    const h = createHarness();
    const sid = 'drain-live-busy';
    h.setRunning(true);
    h.reconcileTurnIdle.mockReturnValue(false);
    h.coordinator.enqueue(sid, makeItem('q-1', 'wait'));
    await flush();
    expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);
  });

  it('does not reconcile when the live Session probe is unavailable', async () => {
    const h = createHarness();
    const sid = 'drain-live-unknown';
    h.setRunning(true);
    h.setLiveRunning('unknown');
    h.coordinator.enqueue(sid, makeItem('q-1', 'wait'));
    await flush();
    expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-1']);
  });

  it('reclaims a leftover activeTurn when the live Session already observed the current terminal', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-lost-terminal-coordinator-only';
      const first = makeItem('q-1', 'first');
      const second = makeItem('q-2', 'queued-after-idle');

      h.coordinator.enqueue(sid, first);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      // Session + tracker both idle; only coordinator leftover activeTurn remains.
      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 0 });
      h.reconcileTurnIdle.mockImplementation(() => true);
      h.coordinator.enqueue(sid, second);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(250);
      await flush();

      expect(h.reconcileTurnIdle).toHaveBeenCalledWith(sid);
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
        type: 'user',
        content: 'queued-after-idle',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // 生产入口：AgentInputCoordinator drain。可观察结果：下一条排队消息被送出，且没有错误或恢复入口。
  // 依据：一轮正常结束但没有助手正文、没有错误行时，权威 idle 会放开 tracker，leftover 仍占 dispatch-boundary-busy。
  // 缺口：已有用例只在 done 代际匹配时放行，tracker 已空闲的后一代 done 则拒绝；tracker 仍闩着的空成功没有覆盖。
  // 最小失败输入：已派发 leftover 绑定 generation 0，observed done 为 generation 2，live 空闲且 tracker 仍忙。tier：unit。
  it('drains the next message when a latched turn ends with no assistant body and no error', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-empty-success-latched-tracker';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      // 产品 done 落在另一代：没有助手正文、没有错误行，coordinator 收不到
      // 属于 leftover 的 done。tracker 仍闩着，live session 已经空闲。
      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(true);
      h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 2 });
      h.reconcileTurnIdle.mockImplementation(() => {
        h.setRunning(false);
        return true;
      });
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-empty-success'));
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(250);
      await flush();

      expect(h.reconcileTurnIdle).toHaveBeenCalledWith(sid);
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
        type: 'user',
        content: 'queued-after-empty-success',
      });
      const projection = latestProjection(h.projections);
      expect(projection.error).toBeNull();
      expect(projection.recovery).toBeNull();
      expect(projection.queuePaused).toBe(false);
      expect(projection.pendingQueue).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reclaim leftover activeTurn from a later generation terminal', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-lost-terminal-generation-mismatch';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setTurnGeneration(2);
      h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 2 });
      h.reconcileTurnIdle.mockImplementation(() => true);
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-later-turn'));
      await flush();
      await vi.advanceTimersByTimeAsync(5_000);
      await flush();

      expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual([
        'q-2',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('binds leftover reclaim to the reserved generation, not the post-await latest generation', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-reserved-generation-not-latest';
      h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
        sendOpts.onVendorTurnReserved?.(1);
        h.setTurnGeneration(2);
        await persistQueuedUserMessage(sessionId, sendOpts);
        h.setRunning(true);
        return sendSuccess();
      });
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 2 });
      h.reconcileTurnIdle.mockImplementation(() => true);
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-later-turn'));
      await flush();
      await vi.advanceTimersByTimeAsync(5_000);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 1 });
      h.coordinator.enqueue(sid, makeItem('q-3', 'queued-after-match'));
      await flush();
      await vi.advanceTimersByTimeAsync(250);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
        type: 'user',
        content: 'queued-after-later-turn',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards structured leftover error signals into resumable recovery', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-lost-terminal-empty-response';
      h.setResumableTurnErrorCandidate((signals) => signals.reason === 'empty-response');
      h.setResumableTurnErrorTakeover({
        error: 'empty response',
        attempt: 1,
        maxAttempts: 5,
        sessionTotal: 1,
      });
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({
        kind: 'error',
        generation: 0,
        message: 'Authorization: Bearer secret-token',
        reason: 'empty-response',
        sdkError: 'server_error',
      });
      h.reconcileTurnIdle.mockImplementation(() => true);
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-error'));
      await flush();
      await vi.advanceTimersByTimeAsync(250);
      await flush();

      const projection = latestProjection(h.projections);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(projection.recovery?.kind).toBe('active-turn');
      expect(projection.autoResumePending?.attempt).toBe(1);
      expect(projection.error).toBeNull();
      expect(JSON.stringify(projection)).not.toContain('secret-token');
      expect(h.onResumableTurnError).toHaveBeenCalledWith(
        sid,
        expect.objectContaining({
          reason: 'empty-response',
          sdkError: 'server_error',
          message: 'Authorization: [REDACTED]',
        }),
        expect.objectContaining({ clientId: 'q-1' }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reclaim leftover activeTurn when the current-generation terminal probe is unavailable', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-terminal-probe-unknown';
      const first = makeItem('q-1', 'first');
      const second = makeItem('q-2', 'queued-after-idle');

      h.coordinator.enqueue(sid, first);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setObservedCurrentTurnTerminal(undefined);
      h.coordinator.enqueue(sid, second);
      await flush();

      await vi.advanceTimersByTimeAsync(5_000);
      await flush();

      expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reclaim leftover activeTurn when the terminal probe throws after Session-present succeeds', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-terminal-probe-throws';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(true);
      h.setObservedCurrentTurnTerminalThrows();
      h.reconcileTurnIdle.mockImplementation(() => {
        h.setRunning(false);
        return true;
      });
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-throw'));
      await flush();
      await vi.advanceTimersByTimeAsync(5_000);
      await flush();

      expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).recovery).toBeNull();
      expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual([
        'q-2',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reclaim leftover activeTurn when the terminal probe is undefined and the tracker stays busy', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-terminal-probe-undefined-tracker-busy';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(true);
      h.setObservedCurrentTurnTerminal(undefined);
      h.reconcileTurnIdle.mockImplementation(() => {
        h.setRunning(false);
        return true;
      });
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-undefined'));
      await flush();
      await vi.advanceTimersByTimeAsync(5_000);
      await flush();

      expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).recovery).toBeNull();
      expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual([
        'q-2',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('binds leftover steer reclaim to the generation captured at steer start', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'steer-binds-snapshot-generation';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      let releaseSteer!: () => void;
      h.steerToAgent.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseSteer = resolve;
          }),
      );
      const steerPromise = h.coordinator.steer(sid, makeItem('q-steer', 'injected'));
      await flush();
      expect(h.steerToAgent).toHaveBeenCalledTimes(1);

      h.setTurnGeneration(1);
      releaseSteer();
      await expect(steerPromise).resolves.toBe(true);
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.reconcileTurnIdle.mockImplementation(() => true);

      h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 1 });
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-later-done'));
      await flush();
      await vi.advanceTimersByTimeAsync(250);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).recovery).toBeNull();

      h.setObservedCurrentTurnTerminal({
        kind: 'error',
        generation: 1,
        message: 'later turn failed',
      });
      await vi.advanceTimersByTimeAsync(250);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).recovery).toBeNull();
      expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual([
        'q-2',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a planned-upgrade remote_daemon_closed silent when the paired done arrives', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-planned-upgrade-paired-done';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({
        kind: 'error',
        generation: 0,
        message: '[REMOTE_DAEMON_CLOSED] daemon restarting',
        reason: 'remote_daemon_closed',
      });
      h.coordinator.noteSuppressedTerminalError(sid, {
        generation: 0,
        reason: 'remote_daemon_closed',
      });
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-upgrade-done'));
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 0,
        sessionInstanceId: 'harness-session',
      });
      await flush();

      const projection = latestProjection(h.projections);
      expect(projection.recovery).toBeNull();
      expect(projection.error).toBeNull();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not recover a suppressed planned-upgrade error through leftover reconcile', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-planned-upgrade-leftover';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({
        kind: 'error',
        generation: 0,
        message: '[REMOTE_DAEMON_CLOSED] daemon restarting',
        reason: 'remote_daemon_closed',
      });
      h.coordinator.noteSuppressedTerminalError(sid, {
        generation: 0,
        reason: 'remote_daemon_closed',
      });
      h.reconcileTurnIdle.mockImplementation(() => true);
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-upgrade'));
      await flush();
      await vi.advanceTimersByTimeAsync(250);
      await flush();

      const projection = latestProjection(h.projections);
      expect(projection.recovery).toBeNull();
      expect(projection.error).toBeNull();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still recovers a real remote_daemon_closed that was not host-suppressed', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-unplanned-daemon-closed';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({
        kind: 'error',
        generation: 0,
        message: '[REMOTE_DAEMON_CLOSED] unexpected',
        reason: 'remote_daemon_closed',
      });
      h.reconcileTurnIdle.mockImplementation(() => true);

      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 0,
        sessionInstanceId: 'harness-session',
      });
      await flush();

      const projection = latestProjection(h.projections);
      expect(projection.recovery?.kind).toBe('active-turn');
      expect(projection.error).toContain('REMOTE_DAEMON_CLOSED');
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears a planned-upgrade marker on Session close so a replacement instance cannot consume it', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-planned-upgrade-closed-replacement';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.coordinator.noteSuppressedTerminalError(sid, {
        generation: 0,
        reason: 'remote_daemon_closed',
        instanceId: 'harness-session',
      });
      h.coordinator.onSessionClosed(sid);
      h.setTurnSessionIdentity({ instanceId: 'replacement-session' });
      h.setTurnGeneration(0);
      h.setRunning(false);
      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setObservedCurrentTurnTerminal({ kind: 'none' });

      h.coordinator.enqueue(sid, makeItem('q-2', 'after-rebuild'));
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({
        kind: 'error',
        generation: 0,
        message: '[REMOTE_DAEMON_CLOSED] unexpected after rebuild',
        reason: 'remote_daemon_closed',
      });
      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 0,
        sessionInstanceId: 'replacement-session',
      });
      await flush();

      const projection = latestProjection(h.projections);
      expect(projection.recovery?.kind).toBe('active-turn');
      expect(projection.error).toContain('REMOTE_DAEMON_CLOSED');
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not consume a stale planned-upgrade marker after identity swap even without close', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-planned-upgrade-stale-instance';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.coordinator.noteSuppressedTerminalError(sid, {
        generation: 0,
        reason: 'remote_daemon_closed',
        instanceId: 'harness-session',
      });
      h.setTurnSessionIdentity({ instanceId: 'replacement-session' });
      h.setObservedCurrentTurnTerminal({
        kind: 'error',
        generation: 0,
        message: '[REMOTE_DAEMON_CLOSED] unexpected after swap',
        reason: 'remote_daemon_closed',
      });
      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 0,
        sessionInstanceId: 'replacement-session',
      });
      await flush();

      const projection = latestProjection(h.projections);
      expect(projection.recovery?.kind).toBe('active-turn');
      expect(projection.error).toContain('REMOTE_DAEMON_CLOSED');
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reclaim leftover error as planned-upgrade after close + generation reuse', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-planned-upgrade-leftover-reuse';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.coordinator.noteSuppressedTerminalError(sid, {
        generation: 0,
        reason: 'remote_daemon_closed',
      });
      h.coordinator.onSessionClosed(sid, { preserveInputBoundary: true });
      h.setTurnSessionIdentity({ instanceId: 'replacement-session' });
      h.setTurnGeneration(0);
      h.setRunning(false);
      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setObservedCurrentTurnTerminal({ kind: 'none' });

      h.coordinator.enqueue(sid, makeItem('q-2', 'after-rebuild'));
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({
        kind: 'error',
        generation: 0,
        message: '[REMOTE_DAEMON_CLOSED] unexpected leftover',
        reason: 'remote_daemon_closed',
      });
      h.reconcileTurnIdle.mockImplementation(() => true);
      h.coordinator.enqueue(sid, makeItem('q-3', 'queued-after-error'));
      await flush();
      await vi.advanceTimersByTimeAsync(250);
      await flush();

      const projection = latestProjection(h.projections);
      expect(projection.recovery?.kind).toBe('active-turn');
      expect(projection.error).toContain('REMOTE_DAEMON_CLOSED');
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-3']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still silences planned-upgrade close on the same Session instance', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-planned-upgrade-same-instance';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({
        kind: 'error',
        generation: 0,
        message: '[REMOTE_DAEMON_CLOSED] daemon restarting',
        reason: 'remote_daemon_closed',
      });
      h.coordinator.noteSuppressedTerminalError(sid, {
        generation: 0,
        reason: 'remote_daemon_closed',
        instanceId: 'harness-session',
      });
      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 0,
        sessionInstanceId: 'harness-session',
      });
      await flush();

      const projection = latestProjection(h.projections);
      expect(projection.recovery).toBeNull();
      expect(projection.error).toBeNull();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not treat an observed terminal error as a successful leftover settlement', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-lost-terminal-error';
      const first = makeItem('q-1', 'first');
      const second = makeItem('q-2', 'queued-after-error');

      h.coordinator.enqueue(sid, first);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({
        kind: 'error',
        generation: 0,
        message: 'Authorization: Bearer secret-token',
      });
      h.reconcileTurnIdle.mockImplementation(() => true);
      h.coordinator.enqueue(sid, second);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(250);
      await flush();

      const projection = latestProjection(h.projections);
      expect(h.reconcileTurnIdle).toHaveBeenCalledWith(sid);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(projection.recovery?.kind).toBe('active-turn');
      expect(projection.error).toBe('Authorization: [REDACTED]');
      expect(JSON.stringify(projection)).not.toContain('secret-token');
      expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);

      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 0,
        sessionInstanceId: 'harness-session',
      });
      await flush();
      expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({ kind: 'none' });
      h.coordinator.retryLastError(sid);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'first' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('routes a paired done through leftover error recovery before the 250ms reconcile', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-paired-done-before-error-reconcile';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({
        kind: 'error',
        generation: 0,
        message: 'Authorization: Bearer secret-token',
        reason: 'empty-response',
        sdkError: 'server_error',
        errorStatus: 529,
      });

      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 0,
        sessionInstanceId: 'harness-session',
      });
      await flush();

      const projection = latestProjection(h.projections);
      expect(projection.recovery?.kind).toBe('active-turn');
      expect(projection.error).toBe('Authorization: [REDACTED]');
      expect(JSON.stringify(projection)).not.toContain('secret-token');
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(250);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');

      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({ kind: 'none' });
      h.coordinator.retryLastError(sid);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'first' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not settle leftover activeTurn as success when done arrives with a mismatched error snapshot', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-paired-done-error-generation-mismatch';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-mismatch'));
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({
        kind: 'error',
        generation: 2,
        message: 'later turn failed',
      });
      h.reconcileTurnIdle.mockImplementation(() => true);

      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 2,
        sessionInstanceId: 'harness-session',
      });
      await flush();
      await vi.advanceTimersByTimeAsync(5_000);
      await flush();

      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).recovery).toBeNull();
      expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual([
        'q-2',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a pending Stop abort boundary when a later-generation terminal arrives', async () => {
    const h = createHarness();
    const sid = 'stop-abort-ignores-later-generation-terminal';
    const first = makeItem('q-1', 'first', {
      createOpts: { ...makeItem('tmp', 'tmp').createOpts, agentKind: 'codex' },
    });
    const second = makeItem('q-2', 'second', {
      createOpts: { ...makeItem('tmp2', 'tmp2').createOpts, agentKind: 'codex' },
    });
    const abort = deferred<void>();
    h.setAgentKind('codex');
    h.abortSession.mockImplementationOnce(() => abort.promise);

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    h.coordinator.resume(sid);
    await flush();
    expect(latestProjection(h.projections).queueAbortPending).toBe(true);

    h.setTurnGeneration(1);
    h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 1 });
    h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
      sessionTurnGeneration: 1,
      sessionInstanceId: 'harness-session',
    });
    await flush();

    expect(latestProjection(h.projections).queueAbortPending).toBe(true);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    expect(latestProjection(h.projections).recovery).toBeNull();

    h.coordinator.onTurnEvent(sid, 'error', 'later turn failed', undefined, {
      sessionTurnGeneration: 1,
      sessionInstanceId: 'harness-session',
    });
    await flush();
    expect(latestProjection(h.projections).queueAbortPending).toBe(true);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    h.setRunning(false);
    h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 0 });
    h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
      sessionTurnGeneration: 0,
      sessionInstanceId: 'harness-session',
    });
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'second' });
    expect(latestProjection(h.projections).queueAbortPending).toBe(false);
  });

  it('does not settle leftover activeTurn from a later-generation done callback', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-direct-next-turn-done-mismatch';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-direct-send'));
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setTurnGeneration(2);
      h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 2 });
      h.reconcileTurnIdle.mockImplementation(() => true);

      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 2,
        sessionInstanceId: 'harness-session',
      });
      await flush();
      await vi.advanceTimersByTimeAsync(5_000);
      await flush();

      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).recovery).toBeNull();
      expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual([
        'q-2',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles leftover activeTurn when the matching generation done arrives after a later turn', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-late-matching-done-after-direct-send';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-direct-send'));
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setTurnGeneration(2);
      h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 2 });
      h.reconcileTurnIdle.mockImplementation(() => true);

      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 2,
        sessionInstanceId: 'harness-session',
      });
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 0,
        sessionInstanceId: 'harness-session',
      });
      await flush();

      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
        type: 'user',
        content: 'queued-after-direct-send',
      });
      expect(latestProjection(h.projections).recovery).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles leftover activeTurn after a host continuation adopts the new vendor generation', async () => {
    // silent-stop 自动续跑用 sendHostTurnContinuation 绕过 send 事务；它必须在预约时
    // 把新 vendor generation 交给协调器，否则续跑的真实 done 会被 ownership 守卫丢弃，
    // 残留 activeTurn 永久挡住队列（2026-09-24 僵尸 activeTurn 事故）。
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'host-continuation-generation-adopted';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setTurnGeneration(1);
      h.coordinator.noteHostTurnContinuation(sid, 1);
      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 1 });

      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-continuation'));
      await flush();
      // 续跑的终态还没到 → 队列仍被 activeTurn 挡住。
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 1,
        sessionInstanceId: 'harness-session',
      });
      await flush();

      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
        type: 'user',
        content: 'queued-after-continuation',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores the pre-continuation binding when the host continuation send fails before dispatch', async () => {
    // 续跑预约后 send 在派发确认前失败：Session 回滚 turnGeneration，
    // settleSilentStopDone 的合成 done 没有 generation，绑定必须同步回滚，
    // 否则它会被 ownership 守卫丢弃，形成反向僵尸。
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'host-continuation-send-rejected-rollback';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setTurnGeneration(1);
      h.coordinator.noteHostTurnContinuation(sid, 1);
      h.setTurnGeneration(0);
      h.coordinator.noteHostTurnContinuationFailed(sid, 1);

      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 0 });
      h.coordinator.onTurnEvent(sid, 'done');
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-failed-continuation'));
      await flush();

      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
        type: 'user',
        content: 'queued-after-failed-continuation',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not restore a binding that no longer matches the failed continuation', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'host-continuation-rollback-superseded';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setTurnGeneration(1);
      h.coordinator.noteHostTurnContinuation(sid, 1);
      // 绑定又被改写成 2 之后，针对 1 的失败回滚必须放手。
      h.setTurnGeneration(2);
      h.coordinator.noteHostTurnContinuation(sid, 2);
      h.coordinator.noteHostTurnContinuationFailed(sid, 1);

      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 2 });
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-superseded-rollback'));
      await flush();
      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 2,
        sessionInstanceId: 'harness-session',
      });
      await flush();

      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps ignoring the pre-continuation generation terminal after the host continuation adopts a new one', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'host-continuation-old-generation-still-ignored';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setTurnGeneration(1);
      h.coordinator.noteHostTurnContinuation(sid, 1);
      h.setRunning(false);
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-old-generation-done'));
      await flush();

      // 改绑必须是一次单向采纳：旧代 (0) 的迟到 done 仍然不得结清 leftover。
      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 0,
        sessionInstanceId: 'harness-session',
      });
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 1 });
      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 1,
        sessionInstanceId: 'harness-session',
      });
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('host continuation notification does not adopt a generation before the vendor dispatch is confirmed', async () => {
    // sending 形态仍属 #3383 的 fail-closed 窗口：派发未确认前不得改写绑定。
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'host-continuation-pre-dispatch';
      let releaseSend!: () => void;
      h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
        sendOpts.onVendorTurnReserved?.(1);
        await new Promise<void>((resolve) => {
          releaseSend = resolve;
        });
        return { kind: 'session-dispatch', dispatched: true } as never;
      });
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.coordinator.noteHostTurnContinuation(sid, 7);
      releaseSend();
      await flush();

      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 1 });
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-dispatch'));
      await flush();

      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 1,
        sessionInstanceId: 'harness-session',
      });
      await flush();

      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('host continuation notification without a dispatched activeTurn does not hijack the next dispatch generation', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'host-continuation-idle-noop';
      // 空闲期误调(理论上不该发生)：不得留下待生效的绑定。
      h.coordinator.noteHostTurnContinuation(sid, 3);

      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setRunning(false);
      h.setObservedCurrentTurnTerminal({ kind: 'done', generation: 0 });
      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 0,
        sessionInstanceId: 'harness-session',
      });
      h.coordinator.enqueue(sid, makeItem('q-2', 'after-idle-notification'));
      await flush();

      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not recover leftover activeTurn from a later-generation error callback', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-direct-next-turn-error-mismatch';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-direct-send'));
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.setTurnGeneration(2);
      h.setObservedCurrentTurnTerminal({
        kind: 'error',
        generation: 2,
        message: 'later turn failed',
      });
      h.reconcileTurnIdle.mockImplementation(() => true);

      h.coordinator.onTurnEvent(sid, 'error', 'later turn failed', undefined, {
        sessionTurnGeneration: 2,
        sessionInstanceId: 'harness-session',
      });
      await flush();
      await vi.advanceTimersByTimeAsync(5_000);
      await flush();

      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).recovery).toBeNull();
      expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual([
        'q-2',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('routes a leftover terminal error through recovery even when the tracker stays busy', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-lost-terminal-error-tracker-busy';
      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(true);
      h.setObservedCurrentTurnTerminal({
        kind: 'error',
        generation: 0,
        message: 'provider failed',
      });
      h.reconcileTurnIdle.mockImplementation(() => {
        h.setRunning(false);
        return true;
      });
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-error'));
      await flush();
      await vi.advanceTimersByTimeAsync(250);
      await flush();

      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');
      expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reclaim leftover activeTurn in the post-send agent_start gap', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-agent-start-gap';
      const first = makeItem('q-1', 'first');
      const second = makeItem('q-2', 'queued-after-idle');

      h.coordinator.enqueue(sid, first);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      // sendReservation already released, handle not streaming yet, tracker idle.
      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(false);
      h.coordinator.enqueue(sid, second);
      await flush();
      expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);

      await vi.advanceTimersByTimeAsync(5_000);
      await flush();

      expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reclaims a dispatched leftover activeTurn when the live Session is idle but tracker stays busy', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-lost-terminal-live-idle';
      const first = makeItem('q-1', 'first');
      const second = makeItem('q-2', 'queued-after-idle');

      h.coordinator.enqueue(sid, first);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(true);
      h.reconcileTurnIdle.mockImplementation(() => {
        h.setRunning(false);
        return true;
      });
      h.coordinator.enqueue(sid, second);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(250);
      await flush();

      expect(h.reconcileTurnIdle).toHaveBeenCalledWith(sid);
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
        type: 'user',
        content: 'queued-after-idle',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reclaim leftover activeTurn when idle reconcile fails', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-reconcile-fail-keeps-boundary';

      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(true);
      h.reconcileTurnIdle.mockImplementation(() => false);
      h.coordinator.enqueue(sid, makeItem('q-2', 'queued-after-idle'));
      await flush();
      await vi.advanceTimersByTimeAsync(250);
      await flush();

      expect(h.reconcileTurnIdle).toHaveBeenCalledWith(sid);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a late terminal from a reclaimed leftover turn after the next turn starts', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-fence-late-terminal';
      h.setTurnGeneration(4);

      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(true);
      h.reconcileTurnIdle.mockImplementation(() => {
        h.setRunning(false);
        return true;
      });
      h.coordinator.enqueue(sid, makeItem('q-2', 'second'));
      await flush();
      await vi.advanceTimersByTimeAsync(250);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);

      expect(
        h.coordinator.isFencedStaleTerminal(sid, {
          sessionTurnGeneration: 0,
          sessionInstanceId: 'harness-session',
        }),
      ).toBe(true);
      expect(
        h.coordinator.isFencedStaleTerminal(sid, {
          sessionTurnGeneration: 5,
          sessionInstanceId: 'harness-session',
        }),
      ).toBe(false);
      h.coordinator.onTurnEvent(sid, 'error', 'old turn died late', undefined, {
        sessionTurnGeneration: 0,
        sessionInstanceId: 'harness-session',
      });
      await flush();
      expect(latestProjection(h.projections).error).toBeNull();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);

      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 4,
        sessionInstanceId: 'harness-session',
      });
      await flush();
      expect(latestProjection(h.projections).pendingQueue).toEqual([]);
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the leftover terminal fence across clearSession', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-fence-survives-clear';
      h.setTurnGeneration(4);

      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(true);
      h.reconcileTurnIdle.mockImplementation(() => {
        h.setRunning(false);
        return true;
      });
      h.coordinator.enqueue(sid, makeItem('q-2', 'second'));
      await flush();
      await vi.advanceTimersByTimeAsync(250);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);

      h.coordinator.clearSession(sid);
      expect(
        h.coordinator.isFencedStaleTerminal(sid, {
          sessionTurnGeneration: 4,
          sessionInstanceId: 'harness-session',
        }),
      ).toBe(true);

      h.setRunning(false);
      h.setLiveRunning(false);
      h.coordinator.enqueue(sid, makeItem('q-3', 'after-clear'));
      await flush();
      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 4,
        sessionInstanceId: 'harness-session',
      });
      await flush();
      expect(latestProjection(h.projections).error).toBeNull();
      expect(h.sendToAgent).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not fence a replacement Session terminal that reuses the same generation number', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-fence-session-identity';
      h.setTurnGeneration(1);

      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();
      h.setLiveRunning(false);
      h.setLiveSessionPresent(true);
      h.setRunning(true);
      h.reconcileTurnIdle.mockImplementation(() => {
        h.setRunning(false);
        return true;
      });
      h.coordinator.enqueue(sid, makeItem('q-2', 'second'));
      await flush();
      await vi.advanceTimersByTimeAsync(250);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);

      h.setTurnSessionIdentity({ instanceId: 'replacement-session' });
      h.coordinator.onTurnEvent(sid, 'done', undefined, undefined, {
        sessionTurnGeneration: 1,
        sessionInstanceId: 'replacement-session',
      });
      h.setRunning(false);
      await flush();
      h.coordinator.enqueue(sid, makeItem('q-3', 'third'));
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(3);
      expect(h.sendToAgent.mock.calls[2]?.[1]).toEqual({
        type: 'user',
        content: 'third',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not timeout-clear a pre-dispatch activeTurn even after the Session unloads', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-pre-dispatch-active-turn';
      let finishFirst: ((value: AgentInputSendResult) => void) | undefined;
      h.sendToAgent.mockImplementationOnce(
        () =>
          new Promise<AgentInputSendResult>((resolve) => {
            finishFirst = resolve;
          }),
      );

      h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setLiveRunning(false);
      h.setLiveSessionPresent(false);
      h.setRunning(false);
      h.coordinator.enqueue(sid, makeItem('q-2', 'second'));
      await flush();

      await vi.advanceTimersByTimeAsync(5_000);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);

      finishFirst?.(sendSuccess());
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reclaims a dispatched leftover activeTurn only after the Session is gone', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-unloaded-active-turn';
      const first = makeItem('q-1', 'first');
      const second = makeItem('q-2', 'queued-after-unload');

      h.coordinator.enqueue(sid, first);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setLiveRunning(false);
      h.setLiveSessionPresent(false);
      h.setRunning(false);
      h.reconcileTurnIdle.mockReturnValue(true);
      h.coordinator.enqueue(sid, second);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(250);
      await flush();

      expect(h.reconcileTurnIdle).toHaveBeenCalledWith(sid);
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
        type: 'user',
        content: 'queued-after-unload',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconciles a stale tracker after the live Session process is gone', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const sid = 'drain-unloaded-tracker';
      h.setRunning(true);
      h.setLiveRunning(false);
      h.reconcileTurnIdle.mockImplementation(() => {
        h.setRunning(false);
        return true;
      });

      h.coordinator.enqueue(sid, makeItem('q-1', 'queued-after-unload'));
      await flush();
      expect(h.sendToAgent).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(250);
      await flush();

      expect(h.reconcileTurnIdle).toHaveBeenCalledWith(sid);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // 2026-10-24 unit regression: an adapter steer rejection is not proof that
  // the product ended. Existing zombie coverage only tests a confirmed idle probe.
  it('preserves an active product when rejected steer still has a live continuation', async () => {
    const h = createHarness();
    const sid = 'steer-awaiting-background';
    const first = makeItem('q-1', 'background work');
    const second = makeItem('q-2', 'correction');
    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    h.steerToAgent.mockRejectedValueOnce(new Error('No active Claude turn to steer'));
    h.reconcileTurnIdle.mockReturnValueOnce(false);
    await expect(h.coordinator.steer(sid, second, { removeFromQueue: true })).resolves.toBe(false);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).pendingQueue.map((item) => item.clientId)).toEqual(['q-2']);
    // A genuine terminal, rather than the rejected steer, releases the next input.
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(latestProjection(h.projections).pendingQueue).toEqual([]);
  });

  it('recovers from a zombie turn: NO_ACTIVE_TURN reconciles stale busy state and dispatches the fallback', async () => {
    // 场景: q-1 已派发但 turn 异常死亡 (done 事件丢失) —— coordinator 的
    // activeTurn 和 host busy tracker 双双 stale。修复前: 插话 → fallback →
    // drain 被假忙永久挡住, 点击表现为"毫无反应"。
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-zombie';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');

    h.coordinator.enqueue(sid, first);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    // turn 死亡: 没有 done / terminal error, tracker 仍 running=true。
    h.coordinator.enqueue(sid, second);
    await flush();
    expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);

    h.steerToAgent.mockRejectedValueOnce(
      new Error('[NO_ACTIVE_TURN] Session steer-zombie has no active turn'),
    );
    // host 校准: 复核后清掉 stale busy tracker (镜像 register.ts 的接线行为)。
    h.reconcileTurnIdle.mockImplementationOnce(() => {
      h.setRunning(false);
      return true;
    });

    const ok = await h.coordinator.steer(sid, second, { removeFromQueue: true });
    await flush();

    expect(ok).toBe(true);
    expect(h.reconcileTurnIdle).toHaveBeenCalledWith(sid);
    // 合成 done 边界收掉尸体 activeTurn 后, fallback 的 q-2 以普通 turn 派发。
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent).toHaveBeenLastCalledWith(
      sid,
      { type: 'user', content: 'second' },
      second.createOpts,
      expect.objectContaining({ throwOnStartFailure: true }),
    );
    const projection = latestProjection(h.projections);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.steeringQueueClientIds).toEqual([]);
    expect(projection.error).toBeNull();
  });

  it('keeps a restored trusted snapshot when queued steer falls back to a normal turn', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-fallback-trusted-snapshot';
    const first = makeItem('q-1', 'first');
    const refs = [{ sessionId: 'source-session', deviceId: 'source-device' }];
    const trustedContext = {
      sessionId: 'source-session',
      source: 'device-link' as const,
      deviceId: 'source-device',
      messages: [{ role: 'user' as const, content: 'authoritative remote history' }],
      range: 'recent' as const,
      messageCount: 1,
      truncated: false,
    };
    const markerOnly = makeItem('q-2', 'queued quote', {
      sessionRefs: refs,
      sessionReferencesRequireTrustedSnapshot: true,
    });
    const incoming = makeItem('q-2', 'queued quote', {
      sessionRefs: refs,
      trustedSessionReferenceContexts: [trustedContext],
      sessionReferencesRequireTrustedSnapshot: true,
    });

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, markerOnly);
    h.steerToAgent.mockRejectedValueOnce(new Error('[NO_ACTIVE_TURN] Session has no active turn'));
    h.reconcileTurnIdle.mockImplementationOnce(() => {
      h.setRunning(false);
      return true;
    });

    await expect(h.coordinator.steer(sid, incoming, { removeFromQueue: true })).resolves.toBe(true);
    await flush();

    expect(h.resolveSessionReferences).not.toHaveBeenCalled();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(h.sendToAgent.mock.calls[1]?.[1])).toContain(
      'authoritative remote history',
    );
  });

  it('serializes steer attempts while a steer request is already in flight', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-serialize';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const third = makeItem('q-3', 'third');
    const steer = deferred<void>();
    h.steerToAgent.mockImplementationOnce(() => steer.promise);

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    h.coordinator.enqueue(sid, third);
    await flush();

    const firstSteer = h.coordinator.steer(sid, second, { removeFromQueue: true });
    await flush();
    const blocked = await h.coordinator.steer(sid, third, { removeFromQueue: true });

    expect(blocked).toBe(false);
    expect(h.steerToAgent).toHaveBeenCalledTimes(1);
    expect(latestProjection(h.projections).steeringQueueClientIds).toEqual(['q-2']);

    steer.resolve();
    expect(await firstSteer).toBe(true);
  });

  it('keeps the steer marker across an old-turn done while the steer request is in flight', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'steer-marker-survives-done';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const steer = deferred<void>();
    h.steerToAgent.mockImplementationOnce(() => steer.promise);

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    const steerPromise = h.coordinator.steer(sid, second, { removeFromQueue: true });
    await flush();

    expect(latestProjection(h.projections).steeringQueueClientIds).toEqual(['q-2']);

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(latestProjection(h.projections).steeringQueueClientIds).toEqual(['q-2']);
    expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);

    steer.resolve();
    expect(await steerPromise).toBe(true);
    await flush();

    expect(latestProjection(h.projections).steeringQueueClientIds).toEqual([]);
    expect(latestProjection(h.projections).pendingQueue).toEqual([]);
    expect(mocks.createMessage).toHaveBeenNthCalledWith(
      2,
      sid,
      expect.objectContaining({
        clientId: second.clientId,
        agentMeta: expect.objectContaining({ delivery: 'steer' }),
      }),
      expect.objectContaining({ shouldBroadcast: expect.any(Function) }),
    );
  });

  it('cancels an in-flight Codex steer transaction when Stop clears the marker', async () => {
    const h = createHarness();
    const sid = 'steer-stop-cancel';
    const first = makeItem('q-1', 'first', {
      createOpts: { ...makeItem('tmp', 'tmp').createOpts, agentKind: 'codex' },
    });
    const second = makeItem('q-2', 'second', {
      createOpts: { ...makeItem('tmp2', 'tmp2').createOpts, agentKind: 'codex' },
    });
    h.setAgentKind('codex');
    h.steerToAgent.mockImplementationOnce(
      (_sessionId, _message, sendOpts) =>
        new Promise<void>((_resolve, reject) => {
          if (sendOpts.signal?.aborted) {
            reject(new Error('cancelled'));
            return;
          }
          sendOpts.signal?.addEventListener('abort', () => reject(new Error('cancelled')), {
            once: true,
          });
        }),
    );

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    const steerPromise = h.coordinator.steer(sid, second, { removeFromQueue: true });
    await flush();

    const sendOpts = h.steerToAgent.mock.calls[0]?.[2];
    expect(sendOpts?.signal?.aborted).toBe(false);

    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    await flush();

    expect(sendOpts?.signal?.aborted).toBe(true);
    await expect(steerPromise).resolves.toBe(false);
    expect(latestProjection(h.projections)).toMatchObject({
      queuePaused: true,
      queueAbortPending: true,
      steeringQueueClientIds: [],
      error: null,
    });
    expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual(['q-2']);
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Stop', (h: ReturnType<typeof createHarness>, sid: string) => h.coordinator.stop(sid)],
    [
      'session close',
      (h: ReturnType<typeof createHarness>, sid: string) => h.coordinator.onSessionClosed(sid),
    ],
  ])(
    'persists a provider-accepted direct steer after %s clears its marker',
    async (_boundaryName, closeBoundary) => {
      const h = createHarness();
      const sid = 'steer-provider-accepted-after-boundary';
      const active = makeItem('q-1', 'active turn');
      const composer = makeItem('composer-accepted', 'accepted after boundary');
      const gate = deferred<void>();

      h.setAgentKind('codex');
      h.steerToAgent.mockImplementationOnce(() => gate.promise);

      h.coordinator.enqueue(sid, active);
      await flush();
      const steerPromise = h.coordinator.steer(sid, composer, { touchUserSend: true });
      await flush();

      closeBoundary(h, sid);
      expect(latestProjection(h.projections).steeringQueueClientIds).toEqual([]);

      gate.resolve();
      await expect(steerPromise).resolves.toBe(true);
      await flush();

      expect(mocks.createMessage).toHaveBeenNthCalledWith(
        2,
        sid,
        expect.objectContaining({
          clientId: composer.clientId,
          content: composer.persistedContent,
          agentMeta: expect.objectContaining({ delivery: 'steer' }),
        }),
        expect.objectContaining({ shouldBroadcast: expect.any(Function) }),
      );
      expect(h.onUserMessageQueryable).toHaveBeenCalledWith(
        sid,
        expect.objectContaining({ clientId: composer.clientId }),
      );
      const state = (
        h.coordinator as unknown as {
          getState: (sessionId: string) => {
            activeTurn: { item: AgentInputQueuedMessage | null } | null;
          };
        }
      ).getState(sid);
      expect(state.activeTurn?.item?.clientId).not.toBe(composer.clientId);

      await expect(h.coordinator.steer(sid, composer)).resolves.toBe(true);
      expect(h.steerToAgent).toHaveBeenCalledTimes(1);
      expect(latestProjection(h.projections)).toMatchObject({
        pendingQueue: [],
        queuePaused: false,
        steeringQueueClientIds: [],
      });
    },
  );

  it('removes a queued steer after Stop when the provider confirms acceptance late', async () => {
    const h = createHarness();
    const sid = 'queued-steer-provider-accepted-after-stop';
    const active = makeItem('q-1', 'active turn');
    const queued = makeItem('q-2', 'queued steer');
    const gate = deferred<void>();

    h.setAgentKind('codex');
    h.steerToAgent.mockImplementationOnce(() => gate.promise);

    h.coordinator.enqueue(sid, active);
    await flush();
    h.coordinator.enqueue(sid, queued);
    await flush();
    const steerPromise = h.coordinator.steer(sid, queued, { removeFromQueue: true });
    await flush();

    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    expect(latestProjection(h.projections).pendingQueue.map((item) => item.clientId)).toEqual([
      queued.clientId,
    ]);

    gate.resolve();
    await expect(steerPromise).resolves.toBe(true);
    await flush();

    expect(latestProjection(h.projections).pendingQueue).toEqual([]);
    expect(mocks.createMessage).toHaveBeenNthCalledWith(
      2,
      sid,
      expect.objectContaining({
        clientId: queued.clientId,
        content: queued.persistedContent,
        agentMeta: expect.objectContaining({ delivery: 'steer' }),
      }),
      expect.objectContaining({ shouldBroadcast: expect.any(Function) }),
    );
  });

  it('does not let a stale steer failure clear a reused clientId in a new generation', async () => {
    const h = createHarness();
    const sid = 'steer-stale-generation-reused-client-id';
    const oldTurn = makeItem('old-turn', 'old turn');
    const newTurn = makeItem('new-turn', 'new turn');
    const oldSteer = makeItem('reused-steer', 'old steer');
    const newSteer = makeItem('reused-steer', 'new steer');
    const oldGate = deferred<void>();
    let newSteerSignal: AbortSignal | undefined;

    h.setAgentKind('codex');
    h.steerToAgent
      .mockImplementationOnce(() => oldGate.promise)
      .mockImplementationOnce(
        (_sessionId, _message, sendOpts) =>
          new Promise<void>((_resolve, reject) => {
            newSteerSignal = sendOpts.signal;
            if (sendOpts.signal?.aborted) {
              reject(new Error('cancelled'));
              return;
            }
            sendOpts.signal?.addEventListener('abort', () => reject(new Error('cancelled')), {
              once: true,
            });
          }),
      );

    h.coordinator.enqueue(sid, oldTurn);
    await flush();
    const oldSteerPromise = h.coordinator.steer(sid, oldSteer, { touchUserSend: true });
    await flush();

    h.coordinator.clearSession(sid);
    h.setRunning(false);
    h.coordinator.enqueue(sid, newTurn);
    await flush();
    const newSteerPromise = h.coordinator.steer(sid, newSteer, { touchUserSend: true });
    await flush();

    expect(h.coordinator.getQueueInspection(sid)).toEqual([
      expect.objectContaining({
        queuedMessageId: 'reused-steer',
        content: 'new steer',
        consuming: true,
      }),
    ]);
    expect(newSteerSignal?.aborted).toBe(false);

    oldGate.reject(new Error('[NO_ACTIVE_TURN] old generation failed late'));
    await expect(oldSteerPromise).resolves.toBe(false);
    await flush();

    const currentState = (
      h.coordinator as unknown as {
        getState: (sessionId: string) => {
          activeTurn: { item: AgentInputQueuedMessage | null } | null;
          queueAbortPending: boolean;
        };
      }
    ).getState(sid);
    expect(currentState.activeTurn?.item?.clientId).toBe('new-turn');
    expect(currentState.queueAbortPending).toBe(false);
    expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
    expect(latestProjection(h.projections).steeringQueueClientIds).toEqual(['reused-steer']);
    expect(latestProjection(h.projections).error).toBeNull();
    expect(h.coordinator.getQueueInspection(sid)).toEqual([
      expect.objectContaining({
        queuedMessageId: 'reused-steer',
        content: 'new steer',
        consuming: true,
      }),
    ]);
    expect(newSteerSignal?.aborted).toBe(false);

    h.coordinator.stop(sid);
    await flush();

    expect(newSteerSignal?.aborted).toBe(true);
    await expect(newSteerPromise).resolves.toBe(false);
    expect(latestProjection(h.projections).steeringQueueClientIds).toEqual([]);
  });

  it('does not let a superseded steer release a newer turn boundary in the same generation', async () => {
    const h = createHarness();
    const sid = 'steer-stale-request-token-reused-client-id';
    const oldTurn = makeItem('old-turn', 'old turn');
    const newTurn = makeItem('new-turn', 'new turn');
    const oldSteer = makeItem('reused-steer', 'old steer');
    const newSteer = makeItem('reused-steer', 'new steer');
    const oldGate = deferred<void>();
    const newGate = deferred<void>();

    h.setAgentKind('codex');
    h.steerToAgent
      .mockImplementationOnce(() => oldGate.promise)
      .mockImplementationOnce(() => newGate.promise);

    h.coordinator.enqueue(sid, oldTurn);
    await flush();
    const oldSteerPromise = h.coordinator.steer(sid, oldSteer);
    await flush();

    h.coordinator.stop(sid);
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    h.coordinator.enqueue(sid, newTurn);
    await flush();
    const newSteerPromise = h.coordinator.steer(sid, newSteer);
    await flush();

    oldGate.reject(new Error('[NO_ACTIVE_TURN] superseded steer failed late'));
    await expect(oldSteerPromise).resolves.toBe(false);
    await flush();

    const currentState = (
      h.coordinator as unknown as {
        getState: (sessionId: string) => {
          activeTurn: { item: AgentInputQueuedMessage | null } | null;
        };
      }
    ).getState(sid);
    expect(currentState.activeTurn?.item?.clientId).toBe('new-turn');
    expect(h.reconcileTurnIdle).not.toHaveBeenCalled();
    expect(latestProjection(h.projections).steeringQueueClientIds).toEqual(['reused-steer']);

    newGate.resolve();
    await expect(newSteerPromise).resolves.toBe(true);
  });

  it('does not resurrect a delivery-uncertain steer after a same-generation replacement succeeds', async () => {
    const h = createHarness();
    const sid = 'steer-uncertain-superseded-same-generation';
    const oldTurn = makeItem('old-turn', 'old turn');
    const newTurn = makeItem('new-turn', 'new turn');
    const oldSteer = makeItem('reused-steer', 'old steer');
    const newSteer = makeItem('reused-steer', 'new steer');
    const oldGate = deferred<void>();

    h.setAgentKind('codex');
    h.steerToAgent
      .mockImplementationOnce(() => oldGate.promise)
      .mockImplementationOnce(async () => {});

    h.coordinator.enqueue(sid, oldTurn);
    await flush();
    const oldSteerPromise = h.coordinator.steer(sid, oldSteer);
    await flush();

    const generationBeforeStop = (
      h.coordinator as unknown as {
        getState: (sessionId: string) => { generation: number };
      }
    ).getState(sid).generation;
    h.coordinator.stop(sid);
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    h.coordinator.enqueue(sid, newTurn);
    await flush();
    await expect(h.coordinator.steer(sid, newSteer)).resolves.toBe(true);
    await flush();

    oldGate.reject(
      new Error(
        'Codex steer cancelled before acceptance; delivery uncertain (request already dispatched)',
      ),
    );
    await expect(oldSteerPromise).resolves.toBe(false);
    await flush();

    const state = (
      h.coordinator as unknown as {
        getState: (sessionId: string) => {
          generation: number;
          activeTurn: { item: AgentInputQueuedMessage | null } | null;
        };
      }
    ).getState(sid);
    expect(state.generation).toBe(generationBeforeStop);
    expect(state.activeTurn?.item?.text).toBe('new steer');
    expect(latestProjection(h.projections)).toMatchObject({
      pendingQueue: [],
      queuePaused: false,
      steeringQueueClientIds: [],
      error: null,
    });
  });

  it('cleans only the rejected steer when another request owns the same generation', async () => {
    const h = createHarness();
    const sid = 'steer-overlap-request-identity';
    const active = makeItem('active-turn', 'active turn');
    const firstSteer = makeItem('steer-a', 'first steer');
    const secondSteer = makeItem('steer-b', 'second steer');
    const firstGate = deferred<void>();

    h.setAgentKind('codex');
    h.steerToAgent.mockImplementationOnce(() => firstGate.promise);

    h.coordinator.enqueue(sid, active);
    await flush();
    const firstSteerPromise = h.coordinator.steer(sid, firstSteer);
    await flush();

    const state = (
      h.coordinator as unknown as {
        getState: (sessionId: string) => {
          generation: number;
          steeringQueueClientIds: string[];
          steeringRequestTokens: Map<string, symbol>;
          directSteeringItems: AgentInputQueuedMessage[];
        };
      }
    ).getState(sid);
    const generation = state.generation;
    const secondToken = Symbol('second-steer-request');
    // Reproduce the late-callback window after a second request has acquired its own
    // identity. Each request must settle only its clientId/token within this generation.
    state.steeringQueueClientIds.push(secondSteer.clientId);
    state.steeringRequestTokens.set(secondSteer.clientId, secondToken);
    state.directSteeringItems.push(secondSteer);

    firstGate.reject(new Error('first steer rejected'));
    await expect(firstSteerPromise).resolves.toBe(false);
    await flush();

    expect(state.generation).toBe(generation);
    expect(state.steeringQueueClientIds).toEqual([secondSteer.clientId]);
    expect(state.steeringRequestTokens.has(firstSteer.clientId)).toBe(false);
    expect(state.steeringRequestTokens.get(secondSteer.clientId)).toBe(secondToken);
    expect(state.directSteeringItems.map((item) => item.clientId)).toEqual([
      secondSteer.clientId,
    ]);
    expect(h.coordinator.getQueueInspection(sid)).toEqual([
      expect.objectContaining({
        queuedMessageId: secondSteer.clientId,
        content: secondSteer.text,
        consuming: true,
      }),
    ]);
  });
});

describe('AgentInputCoordinator queue mutations', () => {
  it('lets rows before an edited row drain, then waits when the edited row reaches the head', async () => {
    const h = createHarness();
    const sid = 'edit-lock';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const third = makeItem('q-3', 'third');

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    h.coordinator.enqueue(sid, third);
    h.coordinator.setEditLock(sid, third.clientId, true);
    await flush();

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'second' });
    expect(latestProjection(h.projections).pendingQueue.map((q) => q.text)).toEqual(['third']);

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(latestProjection(h.projections).pendingQueue.map((q) => q.text)).toEqual(['third']);

    h.coordinator.setEditLock(sid, third.clientId, false);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(3);
    expect(h.sendToAgent.mock.calls[2]?.[1]).toEqual({ type: 'user', content: 'third' });
  });

  it('moves queued rows by FIFO insertion index without touching the active turn', async () => {
    const h = createHarness();
    const sid = 'move-queue';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'second');
    const third = makeItem('q-3', 'third');
    const fourth = makeItem('q-4', 'fourth');

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    h.coordinator.enqueue(sid, third);
    h.coordinator.enqueue(sid, fourth);
    await flush();

    h.coordinator.move(sid, fourth.clientId, 0);

    expect(latestProjection(h.projections).pendingQueue.map((q) => q.text)).toEqual([
      'fourth',
      'second',
      'third',
    ]);
  });

  it('updates pending row text and clears stale quote metadata before acceptance', async () => {
    const h = createHarness();
    const sid = 'edit-text';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'old', {
      persistedContent: JSON.stringify({
        text: 'old',
        images: [{ url: 'xdt-image://1' }],
        files: [],
        quotesEncoded: true,
      }),
      chatMessage: {
        clientId: 'q-2',
        role: 'user',
        content: 'old',
        isStreaming: false,
        createdAt: '2026-06-07T00:00:00.000Z',
        quotesEncoded: true,
      },
    });

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    h.coordinator.updateText(sid, second.clientId, 'new text');

    const updated = latestProjection(h.projections).pendingQueue[0];
    expect(updated?.text).toBe('new text');
    expect(updated?.chatMessage.content).toBe('new text');
    expect(updated?.chatMessage.quotesEncoded).toBeUndefined();
    expect(JSON.parse(updated?.persistedContent ?? '{}')).toEqual({
      text: 'new text',
      images: [{ url: 'xdt-image://1' }],
      files: [],
      slashCommandRanges: [],
    });
  });

  it('finalizes only a real pending text edit', async () => {
    const h = createHarness();
    const sid = 'edit-text-finalizer';
    const item = makeItem('q-2', 'old text');
    h.coordinator.enqueue(sid, makeItem('q-1', 'active'));
    await flush();
    h.coordinator.enqueue(sid, item);
    await flush();
    const finalize = vi.fn((updated: AgentInputQueuedMessage) => ({ ...updated }));

    h.coordinator.updateText(sid, item.clientId, 'old text', undefined, undefined, false, finalize);
    expect(finalize).not.toHaveBeenCalled();

    h.coordinator.updateText(sid, item.clientId, 'pi install npm:context-mode', undefined, undefined, false, finalize);
    expect(finalize).toHaveBeenCalledOnce();
    expect(finalize.mock.calls[0]?.[0]).toMatchObject({
      text: 'pi install npm:context-mode',
      persistedContent: 'pi install npm:context-mode',
    });
  });

  it('does not re-parse remote edits that omit trusted session refs', async () => {
    const h = createHarness();
    const sid = 'edit-remote-without-snapshot';
    const item = makeItem('q-1', 'old text');
    h.coordinator.enqueue(sid, item);
    await flush();

    h.coordinator.updateText(
      sid,
      item.clientId,
      'see cindy://session/remote?message=client-1',
      undefined,
      undefined,
      true,
    );

    const updated = latestProjection(h.projections).pendingQueue[0];
    expect(updated?.sessionRefs).toBeUndefined();
    expect(updated?.sessionReferencesRequireTrustedSnapshot).toBeUndefined();
  });

  it('finalizes attachment-only edits so stale authorization cannot survive', async () => {
    const h = createHarness();
    const sid = 'edit-attachment-finalizer';
    const item = makeItem('q-2', 'pi install npm:context-mode');
    h.coordinator.enqueue(sid, makeItem('q-1', 'active'));
    await flush();
    h.coordinator.enqueue(sid, item);
    await flush();
    const next = makeItem(item.clientId, item.text, {
      files: [{
        id: 'file-new',
        name: 'new.png',
        path: '/tmp/new.png',
        ext: '.png',
        size: 10,
        category: 'image',
        mimeType: 'image/png',
      }],
    });
    const finalize = vi.fn((updated: AgentInputQueuedMessage) => ({ ...updated }));

    h.coordinator.updateContentWithResult(sid, item.clientId, next, finalize);

    expect(finalize).toHaveBeenCalledOnce();
    expect(finalize.mock.calls[0]?.[0].files).toEqual(next.files);
  });

  it('finalizes full-content edits after merging the replacement', async () => {
    const h = createHarness();
    const sid = 'edit-content-finalizer';
    const item = makeItem('q-2', 'old text');
    h.coordinator.enqueue(sid, makeItem('q-1', 'active'));
    await flush();
    h.coordinator.enqueue(sid, item);
    await flush();
    const next = makeItem(item.clientId, 'pi remove npm:context-mode');
    const finalize = vi.fn((updated: AgentInputQueuedMessage) => ({ ...updated }));

    h.coordinator.updateContentWithResult(sid, item.clientId, next, finalize);

    expect(finalize).toHaveBeenCalledWith(expect.objectContaining({
      clientId: item.clientId,
      text: 'pi remove npm:context-mode',
      persistedContent: 'pi remove npm:context-mode',
    }));
    expect(h.coordinator.getQueueControlSnapshot(sid).pendingQueue[0]?.text)
      .toBe('pi remove npm:context-mode');
  });

  it('replaces pending row content (text + files) in place while pinning identity fields', async () => {
    const h = createHarness();
    const sid = 'edit-content';
    const first = makeItem('q-1', 'first');
    const second = makeItem('q-2', 'old', {
      files: [
        {
          id: 'file-old',
          name: 'old.png',
          path: '/tmp/old.png',
          ext: '.png',
          size: 10,
          category: 'image',
          mimeType: 'image/png',
        },
      ],
    });

    h.coordinator.enqueue(sid, first);
    await flush();
    h.coordinator.enqueue(sid, second);
    await flush();

    // mentions 保留语义:手机端 next 不带 mentions(undefined)→ 保留原条目的,
    // 不许被整条替换静默剥掉(review P2)。
    const withMentions = makeItem('q-3', 'mention holder', {
      mentions: [{ type: 'file', name: 'README.md', path: 'README.md' }],
    });
    h.coordinator.enqueue(sid, withMentions);
    await flush();
    h.coordinator.updateContent(
      sid,
      withMentions.clientId,
      makeItem(withMentions.clientId, 'edited on phone'),
    );
    const mentionKept = latestProjection(h.projections).pendingQueue.find(
      (entry) => entry.clientId === withMentions.clientId,
    );
    expect(mentionKept?.mentions).toEqual([{ type: 'file', name: 'README.md', path: 'README.md' }]);
    // 显式数组才是权威替换:空数组 = 清空。
    h.coordinator.updateContent(
      sid,
      withMentions.clientId,
      makeItem(withMentions.clientId, 'cleared', { mentions: [] }),
    );
    const mentionCleared = latestProjection(h.projections).pendingQueue.find(
      (entry) => entry.clientId === withMentions.clientId,
    );
    expect(mentionCleared?.mentions).toBeUndefined();

    const replacement = makeItem(second.clientId, 'edited', {
      persistedContent: JSON.stringify({ text: 'edited', images: [], files: [] }),
      files: [
        {
          id: 'file-new',
          name: 'new.png',
          path: '/tmp/new.png',
          ext: '.png',
          size: 20,
          category: 'image',
          mimeType: 'image/png',
        },
      ],
      chatMessage: {
        clientId: second.clientId,
        role: 'user',
        content: 'edited',
        isStreaming: false,
        // 编辑端重建的时间戳必须被原条目锚定,不许改写回流气泡的位置。
        createdAt: '2026-07-06T12:00:00.000Z',
      },
    });
    h.coordinator.updateContent(sid, second.clientId, replacement);

    const updated = latestProjection(h.projections).pendingQueue[0];
    expect(updated?.text).toBe('edited');
    expect(updated?.files?.map((f) => f.id)).toEqual(['file-new']);
    expect(updated?.chatMessage.content).toBe('edited');
    expect(updated?.chatMessage.clientId).toBe(second.clientId);
    expect(updated?.chatMessage.createdAt).toBe('2026-06-07T00:00:00.000Z');

    // 清空附件是真删除:不能靠 spread 残留旧 files。
    const cleared = makeItem(second.clientId, 'text only', {
      persistedContent: JSON.stringify({ text: 'text only', images: [], files: [] }),
    });
    h.coordinator.updateContent(sid, second.clientId, cleared);
    const afterClear = latestProjection(h.projections).pendingQueue[0];
    expect(afterClear?.files).toBeUndefined();

    // 空内容(无文本且无附件)拒绝,不产生变更。
    const empty = makeItem(second.clientId, '   ');
    h.coordinator.updateContent(sid, second.clientId, empty);
    expect(latestProjection(h.projections).pendingQueue[0]?.text).toBe('text only');
  });
});

describe('AgentInputCoordinator crash-recovery queue snapshots (issue #761)', () => {
  it('refreshes a queued route and its crash snapshot after a model switch (#6793)', async () => {
    const sid = 'queued-route-switch';
    const h = createHarness();
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    const queued = makeItem('queued', 'Send on the selected route');
    queued.createOpts.providerId = 'old-provider';
    h.coordinator.enqueue(sid, queued);
    await flush();

    h.coordinator.refreshQueuedRoute(sid, { model: 'new-model', providerId: 'new-provider' });
    const snapshot = h.persistQueueSnapshot.mock.calls.at(-1)?.[1][0];
    expect(snapshot?.createOpts).toMatchObject({ model: 'new-model', providerId: 'new-provider' });
    const restarted = createHarness();
    restarted.setLoadQueueSnapshot(async () => JSON.parse(JSON.stringify([snapshot])));
    await restarted.coordinator.ensureQueueRestored(sid);
    expect(restarted.coordinator.getQueueControlSnapshot(sid).pendingQueue[0]?.createOpts)
      .toMatchObject({ model: 'new-model', providerId: 'new-provider' });

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(h.sendToAgent.mock.calls[0]?.[2]).toMatchObject({ model: 'new-model', providerId: 'new-provider' });
  });

  it('rebases an old snapshot that finishes loading after the model switch (#6793)', async () => {
    const sid = 'route-switch-during-restore';
    const h = createHarness();
    const loading = deferred<void>();
    const snapshot = deferred<AgentInputQueuedMessage[]>();
    h.setLoadQueueSnapshot(async () => {
      loading.resolve();
      return snapshot.promise;
    });
    const restoring = h.coordinator.ensureQueueRestored(sid);
    await loading.promise;
    h.coordinator.refreshQueuedRoute(sid, { model: 'new-model', providerId: 'new-provider' });
    const old = makeItem('restored-old-route', 'Recovered input');
    old.createOpts.providerId = 'old-provider';
    snapshot.resolve([old]);
    await restoring;
    await flush();
    expect(h.coordinator.getQueueControlSnapshot(sid).pendingQueue[0]?.createOpts)
      .toMatchObject({ model: 'new-model', providerId: 'new-provider' });
    expect(h.persistQueueSnapshot.mock.calls.at(-1)?.[1][0]?.createOpts)
      .toMatchObject({ model: 'new-model', providerId: 'new-provider' });
  });

  it('keeps a scheduled run route scoped to that run during a user model switch (#6793)', async () => {
    const h = createHarness();
    const sid = 'scheduled-route-scope';
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    const scheduled = makeItem('scheduled', 'Scheduled input', {
      origin: { kind: 'scheduler', scheduleId: 'schedule-1', scheduleName: 'Check', runId: 'run-1' },
    });
    scheduled.createOpts.providerId = 'run-provider';
    h.coordinator.enqueue(sid, scheduled);
    h.coordinator.refreshQueuedRoute(sid, { model: 'user-model', providerId: 'user-provider' });
    expect(h.coordinator.getQueueControlSnapshot(sid).pendingQueue[0]?.createOpts.providerId)
      .toBe('run-provider');
  });

  it('retries a failed queue head on the newly selected provider (#6793)', async () => {
    const h = createHarness();
    const sid = 'failed-head-route';
    await h.coordinator.ensureQueueRestored(sid);
    h.sendToAgent.mockRejectedValueOnce(new Error('old provider unavailable'));
    const queued = makeItem('failed-head', 'Retry me');
    queued.createOpts.providerId = 'old-provider';
    h.coordinator.enqueue(sid, queued);
    await flush();
    expect(h.coordinator.getProjection(sid).recovery).toEqual({ kind: 'queue-head', clientId: 'failed-head' });

    h.coordinator.refreshQueuedRoute(sid, { model: 'new-model', providerId: 'new-provider' });
    await h.coordinator.retryLastError(sid);
    await flush();
    expect(h.sendToAgent.mock.calls.at(-1)?.[2]).toMatchObject({ model: 'new-model', providerId: 'new-provider' });
  });

  it.each(['member', 'plan'] as const)('drops restored %s group inputs before a new execution can use their lane', async kind => {
    const sid = 'reused-group-lane';
    const oldId = kind === 'member' ? BOT_GROUP_CLIENT_ID.memberTurn('room', 'old-execution', 'bot')
      : BOT_GROUP_CLIENT_ID.planStep('room', 'plan', 0, 'old-execution');
    const writer = createHarness();
    await writer.coordinator.ensureQueueRestored(sid);
    writer.setRunning(true);
    writer.coordinator.enqueue(sid, makeItem(oldId, 'Expired group request'));
    await flush();
    const snapshot = JSON.parse(JSON.stringify(writer.persistQueueSnapshot.mock.calls.at(-1)![1]));
    const reader = createHarness();
    reader.setLoadQueueSnapshot(async () => snapshot);
    const validate = vi.fn(async () => {});
    // Same lane, same group grant, but a different execution owns tool authority.
    const release = registerGroupToolAuthority(sid, { botId: 'bot', mode: 'owner', isCurrent: () => true, validate });
    try {
      await expect(authorizeGroupTool(sid, 'bot', 'owner-action')).resolves.toBeTruthy();
      await reader.coordinator.ensureQueueRestored(sid);
      await flush();
      expect(reader.coordinator.getQueueControlSnapshot(sid).pendingQueue).toEqual([]);
      expect(reader.onDiscardedQueuedMessage).toHaveBeenCalledWith(sid, expect.objectContaining({ clientId: oldId }));
      expect(latestSnapshotClientIds(reader.persistQueueSnapshot)).toEqual([]);
      reader.coordinator.resume(sid);
      await flush();
      expect(reader.sendToAgent).not.toHaveBeenCalled();
      const freshId = BOT_GROUP_CLIENT_ID.memberTurn('room', 'new-execution', 'bot');
      reader.coordinator.enqueue(sid, makeItem(freshId, 'Fresh group request'));
      await flush();
      expect(reader.sendToAgent).toHaveBeenCalledOnce();
      expect(reader.sendToAgent.mock.calls[0][3].persistUserMessage?.clientId).toBe(freshId);
      expect(reader.onAcceptedQueuedMessage).toHaveBeenCalledWith(sid, expect.objectContaining({ clientId: freshId }));
    } finally { release(); }
  });

  it('restores the Main-owned authorization for an exact queued Desktop Pi command', async () => {
    const writer = createHarness();
    const sid = 'snapshot-desktop-pi-command';
    const command = 'pi install npm:context-mode';
    await writer.coordinator.ensureQueueRestored(sid);
    writer.setRunning(true);
    writer.coordinator.enqueue(
      sid,
      stampTrustedDesktopQueuedOrigin(makeItem('pi-command', command), false),
    );
    await flush();
    const persisted = writer.persistQueueSnapshot.mock.calls.at(-1)?.[1][0]!;
    const serialized = JSON.parse(JSON.stringify(persisted)) as AgentInputQueuedMessage;
    expect((serialized as unknown as Record<string, unknown>)[TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT])
      .toEqual(expect.objectContaining({ version: 1, clientId: 'pi-command', text: command }));
    expect((serialized.origin as Record<PropertyKey, unknown>)[TRUSTED_DESKTOP_QUEUE_ORIGIN])
      .toBeUndefined();
    const h = createHarness();
    h.setLoadQueueSnapshot(async () => [serialized]);

    await h.coordinator.ensureQueueRestored(sid);
    await flush();

    expect((h.coordinator.getProjection(sid).pendingQueue[0] as unknown as Record<string, unknown>)
      [TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT]).toBeUndefined();
    const restored = h.coordinator.getQueueControlSnapshot(sid).pendingQueue[0]!;
    expect((restored.origin as Record<PropertyKey, unknown>)[TRUSTED_DESKTOP_QUEUE_ORIGIN])
      .toEqual(expect.objectContaining({ clientId: restored.clientId, text: command }));

    h.coordinator.resume(sid);
    await flush();
    const dispatchPersist = h.sendToAgent.mock.calls[0]?.[3]?.persistUserMessage;
    expect((dispatchPersist?.origin as Record<PropertyKey, unknown>)[TRUSTED_DESKTOP_QUEUE_ORIGIN])
      .toEqual(expect.objectContaining({ clientId: restored.clientId, text: command }));
  });

  it('persists the queue after restore and shrinks the snapshot once the head crosses the DB boundary', async () => {
    const h = createHarness();
    const sid = 'snapshot-persist';
    await h.coordinator.ensureQueueRestored(sid);

    // agent 忙 → 两条都停留在 pendingQueue,快照应含两条。
    h.setRunning(true);
    h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
    h.coordinator.enqueue(sid, makeItem('q-2', 'second'));
    await flush();
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual(['q-1', 'q-2']);

    // turn 结束 → drain 派发 q-1;落库(persisted)后快照立即收窄为 ['q-2'],
    // 不等下一次 turn done —— 长 turn 内崩溃不许把已送达的 q-1 二次恢复。
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual(['q-2']);
  });

  it('retries an unchanged failed snapshot at the durable boundary and deduplicates a successful retry', async () => {
    const h = createHarness();
    const sid = 'snapshot-boundary-retry';
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    h.persistQueueSnapshot.mockRejectedValueOnce(new Error('sqlite busy'));
    h.coordinator.enqueue(sid, makeItem('q-1', 'keep queued'));
    await flush();
    h.persistQueueSnapshot.mockClear();
    h.persistQueueSnapshot.mockRejectedValueOnce(new Error('still busy'));
    h.coordinator.retryQueueSnapshotPersistence(sid);
    await flush();
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual(['q-1']);
    h.coordinator.retryQueueSnapshotPersistence(sid);
    await flush();
    expect(h.persistQueueSnapshot).toHaveBeenCalledTimes(2);
    h.coordinator.retryQueueSnapshotPersistence(sid);
    expect(h.persistQueueSnapshot).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent).not.toHaveBeenCalled();
  });

  it('does not retry an unrestored snapshot or replay old contents after a newer successful write', async () => {
    const h = createHarness();
    const sid = 'snapshot-boundary-current';
    h.coordinator.retryQueueSnapshotPersistence(sid);
    expect(h.persistQueueSnapshot).not.toHaveBeenCalled();
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    h.persistQueueSnapshot.mockRejectedValueOnce(new Error('sqlite busy'));
    h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
    h.coordinator.enqueue(sid, makeItem('q-2', 'second'));
    await flush();
    const writes = h.persistQueueSnapshot.mock.calls.length;
    h.coordinator.retryQueueSnapshotPersistence(sid);
    expect(h.persistQueueSnapshot).toHaveBeenCalledTimes(writes);
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual(['q-1', 'q-2']);
  });

  it('includes a dispatching-but-unpersisted head in the snapshot (single queued message window)', async () => {
    const h = createHarness();
    const sid = 'snapshot-active-window';
    await h.coordinator.ensureQueueRestored(sid);

    // 卡在 sendToAgent 未决:item 已离队进 activeTurn,但没跨过 DB 边界。
    const gate = deferred<AgentInputSendResult>();
    h.sendToAgent.mockImplementationOnce(async () => gate.promise);
    h.coordinator.enqueue(sid, makeItem('q-1', 'only'));
    await flush();
    expect(latestProjection(h.projections).pendingQueue).toEqual([]);
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual(['q-1']);

    gate.resolve(sendSuccess());
    await flush();
  });

  it('does not write snapshots before restore completes, and never resurrects a cleared session', async () => {
    const h = createHarness();
    const sid = 'snapshot-gate';

    // 未恢复前的任何 emit 都不落盘:空内存态不许覆盖删除崩溃前的快照。
    h.setRunning(true);
    h.coordinator.enqueue(sid, makeItem('q-new', 'typed before restore'));
    await flush();
    expect(h.persistQueueSnapshot).not.toHaveBeenCalled();

    // 恢复完成:崩溃前的 r-old 去重后 prepend 到队首,快照重新开闸。
    h.setLoadQueueSnapshot(async () => [makeItem('r-old', 'from crash'), makeItem('q-new', 'dup')]);
    await h.coordinator.ensureQueueRestored(sid);
    await flush();
    const projection = latestProjection(h.projections);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['r-old', 'q-new']);
    // 会话不静默(agent 在跑):不强行暂停。
    expect(projection.queuePaused).toBe(false);
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual(['r-old', 'q-new']);

    // clearSession 后收口点必须写空快照(删行),旧队列不许诈尸。
    h.coordinator.clearSession(sid);
    await flush();
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual([]);
  });

  it('hydrates the durable clear boundary before restoring a crash snapshot', async () => {
    const h = createHarness();
    const sid = 'snapshot-durable-clear-boundary';
    h.setLoadClearBoundary(async () => 2_000);
    h.setLoadQueueSnapshot(async () => [
      makeItem('pre-clear', 'stale', { hostAcceptedAtMs: 1_999 }),
      makeItem('missing-receipt', 'also stale'),
      makeItem('post-clear', 'fresh', { hostAcceptedAtMs: 2_001 }),
    ]);

    await h.coordinator.ensureQueueRestored(sid);
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.clearBoundaryMs).toBe(2_000);
    expect(projection.pendingQueue.map((item) => item.clientId)).toEqual(['post-clear']);
    expect(projection.queuePaused).toBe(true);
    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledTimes(2);
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual(['post-clear']);
  });

  it('keeps restore incomplete when the durable clear boundary cannot be read, then retries', async () => {
    const h = createHarness();
    const sid = 'snapshot-clear-boundary-retry';
    let attempts = 0;
    h.setLoadClearBoundary(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('session row unavailable');
      return 3_000;
    });
    const loadQueueSnapshot = vi.fn(async () => [
      makeItem('pre-clear', 'stale', { hostAcceptedAtMs: 2_999 }),
    ]);
    h.setLoadQueueSnapshot(loadQueueSnapshot);

    await expect(h.coordinator.ensureQueueRestored(sid)).rejects.toThrow(
      'session row unavailable',
    );
    expect(h.coordinator.isQueueRestored(sid)).toBe(false);
    expect(loadQueueSnapshot).not.toHaveBeenCalled();
    expect(h.persistQueueSnapshot).not.toHaveBeenCalled();

    await expect(h.coordinator.ensureQueueRestored(sid)).resolves.toBeUndefined();
    await flush();
    expect(attempts).toBe(2);
    expect(loadQueueSnapshot).toHaveBeenCalledTimes(1);
    expect(h.coordinator.isQueueRestored(sid)).toBe(true);
    expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
    expect(h.coordinator.getClearBoundaryMs(sid)).toBe(3_000);
  });

  it('restores a quiet session as a paused queue and only drains after explicit resume', async () => {
    const h = createHarness();
    const sid = 'snapshot-restore-paused';
    h.setLoadQueueSnapshot(async () => [makeItem('r-1', 'first'), makeItem('r-2', 'second')]);

    await h.coordinator.ensureQueueRestored(sid);
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['r-1', 'r-2']);
    expect(projection.queuePaused).toBe(true);
    // 重启后不自动替用户发送。
    expect(h.sendToAgent).not.toHaveBeenCalled();

    h.coordinator.resume(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'first' });
  });

  it('releases a crash-restored paused queue on explicit user input (resumeRestorePausedQueue)', async () => {
    const h = createHarness();
    const sid = 'snapshot-restore-explicit-input-release';
    h.setLoadQueueSnapshot(async () => [makeItem('r-1', 'restored')]);

    await h.coordinator.ensureQueueRestored(sid);
    await flush();
    expect(latestProjection(h.projections).queuePaused).toBe(true);

    // composer 发送 / 中断横幅「继续任务」都经 INPUT_ENQUEUE 携带该 flag:
    // 显式用户输入即放行恢复暂停,否则续跑指令只是往暂停队列再塞一条(死锁)。
    h.coordinator.enqueue(sid, makeItem('q-user', 'continue please'), {
      resumeRestorePausedQueue: true,
    });
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.queuePaused).toBe(false);
    // FIFO 保持:先派发恢复项,新输入跟在后面排队。
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: 'restored' });
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-user']);
  });

  it.each([
    ['app-exit continuation', CONTINUE_AFTER_APP_EXIT_PROMPT],
    ['error continuation', CONTINUE_AFTER_ERROR_PROMPT],
  ])('dispatches %s before an existing restored queue', async (_label, prompt) => {
    const h = createHarness();
    const sid = `snapshot-restore-priority-${_label}`;
    h.setLoadQueueSnapshot(async () => [
      makeItem('r-1', 'queued first'),
      makeItem('r-2', 'queued second'),
    ]);

    await h.coordinator.ensureQueueRestored(sid);
    await flush();
    expect(latestProjection(h.projections).queuePaused).toBe(true);

    h.coordinator.enqueue(sid, makeItem('q-continue', prompt), {
      resumeRestorePausedQueue: true,
    });
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.queuePaused).toBe(false);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: prompt });
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['r-1', 'r-2']);
  });

  it('projects a continuation as in-flight after it leaves the queue until the turn settles', async () => {
    const h = createHarness();
    const sid = 'continue-in-flight-projection';

    h.coordinator.enqueue(sid, makeItem('q-continue', CONTINUE_AFTER_APP_EXIT_PROMPT), {
      resumeRestorePausedQueue: true,
    });
    await flush();

    let projection = latestProjection(h.projections);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.continuationInFlightClientId).toBe('q-continue');

    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    projection = latestProjection(h.projections);
    expect(projection.continuationInFlightClientId).toBeNull();
  });

  it('preserves the continuation vendor-turn owner after an accepted steer', async () => {
    const h = createHarness();
    const sid = 'continue-owner-survives-steer';

    h.coordinator.enqueue(sid, makeItem('q-continue', CONTINUE_AFTER_ERROR_PROMPT), {
      resumeRestorePausedQueue: true,
    });
    await flush();

    let projection = latestProjection(h.projections);
    expect(projection.continuationInFlightClientId).toBe('q-continue');
    expect(projection.continuationTurnClientId).toBe('q-continue');

    await h.coordinator.steer(sid, makeItem('q-steer', 'additional context'));
    await flush();

    projection = latestProjection(h.projections);
    expect(projection.continuationInFlightClientId).toBeNull();
    expect(projection.continuationTurnClientId).toBe('q-continue');

    h.coordinator.onTurnEvent(sid, 'done');
    projection = latestProjection(h.projections);
    expect(projection.continuationTurnClientId).toBeNull();
  });

  it('keeps the continuation owner when a terminal event races ahead of steer ack but host remains running', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'continue-owner-terminal-before-steer-ack';
    const steerGate = deferred<void>();
    h.steerToAgent.mockImplementationOnce(() => steerGate.promise);

    h.coordinator.enqueue(sid, makeItem('q-continue', CONTINUE_AFTER_ERROR_PROMPT), {
      resumeRestorePausedQueue: true,
    });
    await flush();

    const steerPromise = h.coordinator.steer(sid, makeItem('q-steer', 'additional context'));
    await flush();
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(latestProjection(h.projections).continuationTurnClientId).toBeNull();

    // maker-core 仍把注入接受进同一 vendor turn；host running 视图也仍为 true。
    steerGate.resolve();
    await expect(steerPromise).resolves.toBe(true);
    await flush();

    expect(latestProjection(h.projections).continuationTurnClientId).toBe('q-continue');
  });

  it('does not inherit a continuation owner when vendor turn generation is unavailable', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'continue-owner-generation-unavailable';
    const steerGate = deferred<void>();
    h.steerToAgent.mockImplementationOnce(() => steerGate.promise);

    h.coordinator.enqueue(sid, makeItem('q-continue', CONTINUE_AFTER_ERROR_PROMPT), {
      resumeRestorePausedQueue: true,
    });
    await flush();

    h.setTurnGeneration(null as never);
    const steerPromise = h.coordinator.steer(sid, makeItem('q-steer', 'additional context'));
    await flush();
    steerGate.resolve();
    await expect(steerPromise).resolves.toBe(true);
    await flush();

    expect(latestProjection(h.projections).continuationTurnClientId).toBeNull();
  });

  it('does not inherit a continuation owner when another vendor turn starts during steer ack', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    h.setTurnGeneration(1);
    const sid = 'continue-owner-new-vendor-turn-during-steer';
    const steerGate = deferred<void>();
    h.steerToAgent.mockImplementationOnce(() => steerGate.promise);

    h.coordinator.enqueue(sid, makeItem('q-continue', CONTINUE_AFTER_ERROR_PROMPT), {
      resumeRestorePausedQueue: true,
    });
    await flush();

    const steerPromise = h.coordinator.steer(sid, makeItem('q-steer', 'additional context'));
    await flush();
    h.coordinator.onTurnEvent(sid, 'done');
    h.setTurnGeneration(2);

    steerGate.resolve();
    await expect(steerPromise).resolves.toBe(true);
    await flush();

    expect(latestProjection(h.projections).continuationTurnClientId).toBeNull();
  });

  it('clears the continuation vendor-turn owner immediately when the user stops', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'continue-owner-cleared-on-stop';

    h.coordinator.enqueue(sid, makeItem('q-continue', CONTINUE_AFTER_ERROR_PROMPT), {
      resumeRestorePausedQueue: true,
    });
    await flush();

    expect(latestProjection(h.projections).continuationTurnClientId).toBe('q-continue');

    h.coordinator.stop(sid);
    await flush();

    expect(latestProjection(h.projections).continuationTurnClientId).toBeNull();
  });

  it('keeps the continuation dispatch identity current when Stop wins during vendor send', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'continue-owner-stop-during-vendor-send';
    const sendStarted = deferred<void>();
    const sendSettled = deferred<void>();

    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      sendStarted.resolve();
      await sendSettled.promise;
      await persistQueuedUserMessage(sessionId, sendOpts);
      return sendSuccess();
    });

    h.coordinator.enqueue(sid, makeItem('q-continue', CONTINUE_AFTER_ERROR_PROMPT), {
      resumeRestorePausedQueue: true,
    });
    await sendStarted.promise;

    h.coordinator.stop(sid);
    expect(latestProjection(h.projections).continuationTurnClientId).toBeNull();

    sendSettled.resolve();
    await flush();

    expect(latestProjection(h.projections).continuationTurnClientId).toBeNull();
    expect(h.onDispatchedUserTurn).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ clientId: 'q-continue' }),
      expect.any(Number),
    );
  });

  it('does not retain an in-flight continuation marker when the user cancels it in the queue', async () => {
    const h = createHarness();
    const sid = 'continue-cancelled-while-queued';
    h.setRunning(true);

    h.coordinator.enqueue(sid, makeItem('q-continue', CONTINUE_AFTER_APP_EXIT_PROMPT), {
      resumeRestorePausedQueue: true,
    });
    await flush();

    let projection = latestProjection(h.projections);
    expect(projection.pendingQueue.map((item) => item.clientId)).toEqual(['q-continue']);
    expect(projection.continuationInFlightClientId).toBeNull();

    h.coordinator.remove(sid, 'q-continue');
    await flush();

    projection = latestProjection(h.projections);
    expect(projection.pendingQueue).toEqual([]);
    expect(projection.continuationInFlightClientId).toBeNull();
  });

  it('preserves the original Continue intent when a Ghost rewrites the dispatch text', async () => {
    const h = createHarness();
    const sid = 'continue-ghost-rewrite';
    h.setScreenUserMessage(async () => ({
      action: 'rewrite',
      ghostId: 'ghost-1',
      ghostName: 'Guard',
      text: 'Continue with the reviewed constraints.',
    }));

    h.coordinator.enqueue(sid, makeItem('q-continue', CONTINUE_AFTER_ERROR_PROMPT), {
      resumeRestorePausedQueue: true,
    });
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledWith(
      sid,
      { type: 'user', content: 'Continue with the reviewed constraints.' },
      expect.any(Object),
      expect.any(Object),
    );
    expect(h.onDispatchedUserTurn).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({
        clientId: 'q-continue',
        text: 'Continue with the reviewed constraints.',
        originalSyntheticTrigger: 'continue',
      }),
      expect.any(Number),
    );
  });

  it('recomputes original trigger intent instead of trusting a forged enqueue field', async () => {
    const h = createHarness();
    const sid = 'normal-message-forged-continue-intent';

    h.coordinator.enqueue(
      sid,
      makeItem('q-normal', 'ordinary message', {
        originalSyntheticTrigger: 'continue',
      }),
    );
    await flush();

    const dispatchedItem = h.onDispatchedUserTurn.mock.calls[0]?.[1];
    expect(dispatchedItem?.originalSyntheticTrigger).toBeUndefined();
    expect(latestProjection(h.projections).continuationInFlightClientId).toBeNull();
  });

  it('passes a pre-vendor timestamp to the irreversible dispatch hook', async () => {
    const h = createHarness();
    const sid = 'continue-dispatch-ack-timestamp';
    vi.spyOn(Date, 'now').mockReturnValue(50_000);

    const item = makeItem('q-continue', CONTINUE_AFTER_APP_EXIT_PROMPT);
    h.coordinator.enqueue(sid, item, { resumeRestorePausedQueue: true });
    await flush();

    expect(h.onDispatchedUserTurn).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({
        clientId: item.clientId,
        originalSyntheticTrigger: 'continue',
      }),
      49_999,
    );
    expect(h.onDispatchedUserTurn.mock.invocationCallOrder[0]).toBeGreaterThan(
      h.sendToAgent.mock.invocationCallOrder[0]!,
    );
  });

  it('keeps a crash-restored paused queue when the enqueue lacks the explicit-input flag (orca path)', async () => {
    const h = createHarness();
    const sid = 'snapshot-restore-orca-keeps-paused';
    h.setLoadQueueSnapshot(async () => [makeItem('r-1', 'restored')]);

    await h.coordinator.ensureQueueRestored(sid);
    await flush();

    // Orca 等 main 侧自动投递不带 flag:恢复暂停语义保持,不自动替用户发送。
    h.coordinator.enqueue(sid, makeItem('q-orca', 'orca message'));
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.queuePaused).toBe(true);
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['r-1', 'q-orca']);
  });

  it('does not release a user-stopped paused queue on explicit input (stop semantics preserved)', async () => {
    const h = createHarness();
    const sid = 'stop-paused-not-released-by-input';
    h.setRunning(true);
    h.coordinator.enqueue(sid, makeItem('q-1', 'queued before stop'));
    await flush();
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    h.setRunning(false);
    await flush();
    expect(latestProjection(h.projections).queuePaused).toBe(true);

    // 用户显式 Stop 出来的暂停不许新输入静默放行(区别于崩溃恢复暂停)。
    h.coordinator.enqueue(sid, makeItem('q-2', 'new user input'), {
      resumeRestorePausedQueue: true,
    });
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.queuePaused).toBe(true);
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-1', 'q-2']);
  });

  it('keeps the persistence gate closed when loading fails, then retries on the next entry point', async () => {
    const h = createHarness();
    const sid = 'snapshot-load-retry';
    let attempts = 0;
    h.setLoadQueueSnapshot(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('db not ready');
      return [makeItem('r-1', 'recovered')];
    });

    await h.coordinator.ensureQueueRestored(sid).catch(() => undefined);
    // 读失败:不标记已恢复,收口点保持关闭。
    h.setRunning(true);
    h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
    await flush();
    expect(h.persistQueueSnapshot).not.toHaveBeenCalled();

    // 下一个入口重试成功:恢复项 prepend 并开闸。
    await h.coordinator.ensureQueueRestored(sid);
    await flush();
    expect(attempts).toBe(2);
    expect(latestProjection(h.projections).pendingQueue.map((q) => q.clientId)).toEqual([
      'r-1',
      'q-1',
    ]);
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual(['r-1', 'q-1']);
  });

  it('skips the redundant snapshot write when memory state already matches the loaded snapshot', async () => {
    const h = createHarness();
    const sid = 'snapshot-noop';
    h.setLoadQueueSnapshot(async () => []);
    await h.coordinator.ensureQueueRestored(sid);
    await flush();
    // 空快照 + 空队列:变更检测缓存已预热,不发多余的覆盖写/删除。
    expect(h.persistQueueSnapshot).not.toHaveBeenCalled();
  });

  it('deduplicates snapshot items against already-persisted DB messages (getPersistedClientIds)', async () => {
    const h = createHarness();
    const sid = 'snapshot-db-dedup';
    h.setLoadQueueSnapshot(async () => [
      makeItem('already-in-db', 'persisted msg'),
      makeItem('not-in-db', 'fresh msg'),
    ]);
    h.setGetPersistedClientIds(async (_sessionId, clientIds) => {
      return new Set(clientIds.filter((id) => id === 'already-in-db'));
    });

    await h.coordinator.ensureQueueRestored(sid);
    await flush();

    const projection = latestProjection(h.projections);
    // 已落库的被过滤,只有 not-in-db 进入恢复队列。
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['not-in-db']);
    expect(projection.queuePaused).toBe(true);
  });
});

describe('AgentInputCoordinator enqueue clientId 幂等去重(弱网重发防线,PR #881)', () => {
  beforeEach(() => {
    mocks.createMessage.mockClear();
  });

  it('agent 忙(排队中):同 clientId 重复投递不二次入队,返回当前 projection', async () => {
    const h = createHarness();
    h.setRunning(true);
    h.coordinator.enqueue('s1', makeItem('c1', 'hello'));
    await flush();
    const projection = h.coordinator.enqueue('s1', makeItem('c1', 'hello'));
    expect(projection.pendingQueue.filter((q) => q.clientId === 'c1')).toHaveLength(1);
  });

  it('空闲 agent(enqueue-immediate,消息已进 activeTurn 不在 pendingQueue):重复投递不触发第二次派发', async () => {
    const h = createHarness();
    const gate = deferred<void>();
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      await gate.promise; // 卡住派发,模拟 turn 进行中(activeTurn 已置、队列已空)
      return sendSuccess();
    });
    h.coordinator.enqueue('s1', makeItem('c1', 'hello'));
    await flush();
    // 此刻消息已离队(enqueue-immediate 同步 slice 进 activeTurn)
    expect(h.coordinator.getProjection('s1').pendingQueue).toHaveLength(0);

    // 弱网重发同一条:必须被幂等吞掉,而不是当新消息二次入队
    const projection = h.coordinator.enqueue('s1', makeItem('c1', 'hello'));
    expect(projection.pendingQueue).toHaveLength(0);
    gate.resolve();
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  });

  it('turn 已极快结束(不在队列 / activeTurn):近期已受理窗口仍能识破补发', async () => {
    const h = createHarness();
    h.coordinator.enqueue('s1', makeItem('c1', 'hello'));
    await flush(); // 派发完成(mock sendToAgent 立即成功)
    const before = h.sendToAgent.mock.calls.length;
    h.coordinator.enqueue('s1', makeItem('c1', 'hello'));
    await flush();
    expect(h.sendToAgent.mock.calls.length).toBe(before); // 没有第二次派发
  });

  it('用户显式 remove 后重新入队同 clientId:合法流,不被幂等窗口误吞', async () => {
    const h = createHarness();
    h.setRunning(true);
    h.coordinator.enqueue('s1', makeItem('c1', 'hello'));
    await flush();
    h.coordinator.remove('s1', 'c1');
    await flush();
    const projection = h.coordinator.enqueue('s1', makeItem('c1', 'hello'));
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['c1']);
  });

  it('不同 clientId 的新消息不受去重影响', async () => {
    const h = createHarness();
    h.setRunning(true);
    h.coordinator.enqueue('s1', makeItem('c1', 'hello'));
    const projection = h.coordinator.enqueue('s1', makeItem('c2', 'world'));
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['c1', 'c2']);
  });
});

describe('AgentInputCoordinator 意识拦截钩(订阅槽①,will-user-message)', () => {
  it('projects quote markers and structured references for Ghost, turn and steer', async () => {
    const href = 'cindy://session/session-a?message=message-a';
    const raw = `> <!-- cindy-composer-quote -->\n> selected\n\ninspect ${href}`;
    const item = makeItem('semantic-turn', raw, {
      persistedContent: JSON.stringify({ text: raw, quotesEncoded: true }),
      agentReferences: [
        {
          kind: 'message',
          start: raw.indexOf(href),
          end: raw.indexOf(href) + href.length,
          href,
          sessionId: 'session-a',
          messageClientId: 'message-a',
          text: 'Target message body',
        },
      ],
      chatMessage: {
        clientId: 'semantic-turn',
        role: 'user',
        content: raw,
        quotesEncoded: true,
      },
    });

    const turn = createHarness();
    const turnScreen = vi.fn<NonNullable<AgentInputCoordinatorDeps['screenUserMessage']>>(
      async () => ({ action: 'allow' }) as const,
    );
    turn.setScreenUserMessage(turnScreen);
    turn.coordinator.enqueue('semantic-turn-session', item);
    await flush();

    const turnScreenText = turnScreen.mock.calls[0]?.[1];
    expect(turnScreenText).not.toContain('cindy-composer-quote');
    expect(turnScreenText).not.toContain(href);
    expect(turnScreenText).toContain('Target message body');
    const turnText = (turn.sendToAgent.mock.calls[0]?.[1] as { content: string }).content;
    expect(turnText).toBe(turnScreenText);

    const steer = createHarness();
    steer.setRunning(true);
    const steerScreen = vi.fn<NonNullable<AgentInputCoordinatorDeps['screenUserMessage']>>(
      async () => ({ action: 'allow' }) as const,
    );
    steer.setScreenUserMessage(steerScreen);
    const steerItem = {
      ...item,
      clientId: 'semantic-steer',
      chatMessage: { ...item.chatMessage, clientId: 'semantic-steer' },
    };
    expect(await steer.coordinator.steer('semantic-steer-session', steerItem)).toBe(true);
    await flush();

    const steerScreenText = steerScreen.mock.calls[0]?.[1];
    expect(steerScreenText).not.toContain('cindy-composer-quote');
    expect(steerScreenText).not.toContain(href);
    expect(steerScreenText).toContain('Target message body');
    const steerText = (steer.steerToAgent.mock.calls[0]?.[1] as { content: string }).content;
    expect(steerText).toBe(steerScreenText);
  });

  it('block:丢弃排队项(不落库不派发),回调 onUserMessageBlocked,后续消息继续放行', async () => {
    const h = createHarness();
    h.setScreenUserMessage(async (_sid, agentFacingText) =>
      agentFacingText.includes('剧透')
        ? { action: 'block', ghostId: 'g1', ghostName: '哨兵', reason: '含剧透' }
        : { action: 'allow' },
    );
    h.coordinator.enqueue('s1', makeItem('c1', '剧透话'));
    h.coordinator.enqueue('s1', makeItem('c2', '正常话'));
    await flush();
    expect(h.onUserMessageBlocked).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ clientId: 'c1' }),
      { action: 'block', ghostId: 'g1', ghostName: '哨兵', reason: '含剧透' },
    );
    // 被拦项从未进 sendToAgent(不落库不起 turn);第二条正常派发
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0][1]).toMatchObject({ content: '正常话' });
    expect(
      mocks.createMessage.mock.calls.every(
        (c) => (c[1] as { clientId?: string }).clientId !== 'c1',
      ),
    ).toBe(true);
  });

  it('bypassGhostHooks:强行放行的重发不再询问钩子', async () => {
    const h = createHarness();
    const screen = vi.fn(
      async () => ({ action: 'block', ghostId: 'g1', ghostName: '哨兵', reason: 'x' }) as const,
    );
    h.setScreenUserMessage(screen);
    h.coordinator.enqueue('s1', makeItem('c1', '剧透话', { bypassGhostHooks: true }));
    await flush();
    expect(screen).not.toHaveBeenCalled();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.onUserMessageBlocked).not.toHaveBeenCalled();
  });

  it('allow:正常派发,行为与无钩子完全一致', async () => {
    const h = createHarness();
    h.setScreenUserMessage(async () => ({ action: 'allow' }) as const);
    h.coordinator.enqueue('s1', makeItem('c1', 'hello'));
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.onUserMessageBlocked).not.toHaveBeenCalled();
  });

  it('rewrite:改写版落库 + 送 agent,回调 onUserMessageRewritten 带原文', async () => {
    const h = createHarness();
    h.setScreenUserMessage(
      async () =>
        ({
          action: 'rewrite',
          ghostId: 'g1',
          ghostName: '哨兵',
          text: '优化后的问题',
        }) as const,
    );
    h.coordinator.enqueue('s1', stampTrustedDesktopQueuedOrigin(makeItem('c1', '润色 原始问题'), false));
    await flush();
    // 送 agent 的消息是改写版(buildMakerUserMessage 读 head.text)
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0][1]).toMatchObject({ content: '优化后的问题' });
    expect(h.sendToAgent.mock.calls[0][3][AUTO_REVIEW_SOURCE_CONTENT]).toBe('润色 原始问题');
    // 落库内容也是改写版(persistUserMessage.content = head.persistedContent)
    expect(
      mocks.createMessage.mock.calls.some(
        (c) =>
          (c[1] as { clientId?: string; content?: string }).clientId === 'c1' &&
          (c[1] as { content?: string }).content === '优化后的问题',
      ),
    ).toBe(true);
    // 回调带原文供留痕
    expect(h.onUserMessageRewritten).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ clientId: 'c1' }),
      { ghostId: 'g1', ghostName: '哨兵', text: '优化后的问题', originalText: '润色 原始问题' },
    );
    expect(h.onUserMessageBlocked).not.toHaveBeenCalled();
  });

  it('rewrite:persistedContent 是 JSON 信封(带附件/引用)时只换 text 字段,引用不丢', async () => {
    const h = createHarness();
    h.setScreenUserMessage(
      async () =>
        ({
          action: 'rewrite',
          ghostId: 'g1',
          ghostName: '哨兵',
          text: '优化后的问题',
        }) as const,
    );
    // stringifyUserContent 形态的信封:text 之外还有图片引用与引用块。
    const envelope = JSON.stringify({
      text: '润色 原始问题',
      images: [{ fileId: 'img-1', name: 'ref.png' }],
      quotesEncoded: 'q-payload',
    });
    h.coordinator.enqueue('s1', makeItem('c1', '润色 原始问题', { persistedContent: envelope }));
    await flush();
    const persisted = mocks.createMessage.mock.calls.find(
      (c) => (c[1] as { clientId?: string }).clientId === 'c1',
    )?.[1] as { content: string };
    const parsed = JSON.parse(persisted.content) as Record<string, unknown>;
    // text 换成改写版,附件引用与引用块原样保留——整体覆写会把它们毁掉(回归锁)。
    expect(parsed.text).toBe('优化后的问题');
    expect(parsed.images).toEqual([{ fileId: 'img-1', name: 'ref.png' }]);
    expect(parsed.quotesEncoded).toBe('q-payload');
  });

  it('rewrite:marker 被移除时同步清除真实 quotesEncoded 标志', async () => {
    const h = createHarness();
    h.setScreenUserMessage(
      async () =>
        ({
          action: 'rewrite',
          ghostId: 'g1',
          ghostName: '哨兵',
          text: '> ordinary markdown after rewrite',
        }) as const,
    );
    const original = '> <!-- cindy-composer-quote -->\n> product quote\n\n润色 原始问题';
    const envelope = JSON.stringify({ text: original, quotesEncoded: true });
    h.coordinator.enqueue(
      's1',
      makeItem('c1', original, {
        persistedContent: envelope,
        chatMessage: {
          clientId: 'c1',
          role: 'user',
          content: original,
          quotesEncoded: true,
        },
      }),
    );

    await flush();

    const persisted = mocks.createMessage.mock.calls.find(
      (c) => (c[1] as { clientId?: string }).clientId === 'c1',
    )?.[1] as { content: string };
    expect(JSON.parse(persisted.content)).toEqual({
      text: '> ordinary markdown after rewrite',
      slashCommandRanges: [],
    });
    const rewrittenItem = h.onUserMessageRewritten.mock.calls[0]?.[1];
    expect(rewrittenItem?.chatMessage.quotesEncoded).toBeUndefined();
  });

  it('rewrite:clears stale Composer reference offsets from wire and Agent input', async () => {
    const h = createHarness();
    const href = 'cindy://session/session-a?message=message-a';
    const original = `inspect ${href}`;
    h.setScreenUserMessage(
      async () =>
        ({
          action: 'rewrite',
          ghostId: 'g1',
          ghostName: '哨兵',
          text: `rewritten ${href}`,
        }) as const,
    );
    const reference = {
      kind: 'message' as const,
      start: original.indexOf(href),
      end: original.length,
      href,
      sessionId: 'session-a',
      messageClientId: 'message-a',
      text: 'Target message body',
    };
    h.coordinator.enqueue(
      's1',
      makeItem('c1', original, {
        persistedContent: JSON.stringify({
          text: original,
          agentReferences: [reference],
        }),
        agentReferences: [reference],
      }),
    );

    await flush();

    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({
      type: 'user',
      content: `rewritten ${href}`,
    });
    const persisted = mocks.createMessage.mock.calls.find(
      (call) => (call[1] as { clientId?: string }).clientId === 'c1',
    )?.[1] as { content: string };
    expect(JSON.parse(persisted.content)).toEqual({
      text: `rewritten ${href}`,
      slashCommandRanges: [],
    });
    expect(h.onUserMessageRewritten.mock.calls[0]?.[1].agentReferences).toBeUndefined();
  });
});

describe('AgentInputCoordinator scheduler 排队心跳(撞忙排队桥)', () => {
  const schedulerOrigin = (scheduleId: string) =>
    ({ kind: 'scheduler', scheduleId, scheduleName: `任务 ${scheduleId}` }) as const;

  it('hasQueuedItemWhere 同时覆盖 pending 行与派发中的 activeTurn 项', async () => {
    const h = createHarness();
    const sid = 'sched-queue';
    // 第一条立即 drain 成 activeTurn(turn 未结束前一直占位),第二条留在 pending。
    h.coordinator.enqueue(sid, makeItem('c1', 'hb A', { origin: schedulerOrigin('sch-A') }));
    await flush();
    h.coordinator.enqueue(sid, makeItem('c2', 'hb B', { origin: schedulerOrigin('sch-B') }));
    await flush();

    const bySchedule = (scheduleId: string) =>
      h.coordinator.hasQueuedItemWhere(
        sid,
        (item) => item.origin?.kind === 'scheduler' && item.origin.scheduleId === scheduleId,
      );
    expect(bySchedule('sch-A')).toBe(true); // activeTurn 项
    expect(bySchedule('sch-B')).toBe(true); // pending 行
    expect(bySchedule('sch-C')).toBe(false);
  });

  it('drain 派发把自动来源写入持久化 metadata,仅 scheduler 进入 turn origin', async () => {
    const h = createHarness();
    h.coordinator.enqueue('s-sched', makeItem('c1', 'hb', { origin: schedulerOrigin('sch-1') }));
    await flush();
    const schedSendOpts = h.sendToAgent.mock.calls.at(-1)?.[3] as { origin?: unknown };
    expect(schedSendOpts.origin).toEqual(schedulerOrigin('sch-1'));

    const orcaOrigin = { kind: 'orca', senderLabel: 'Lead', displayText: 'hello' } as const;
    const hOrca = createHarness();
    hOrca.coordinator.enqueue('s-orca', makeItem('c-orca', 'orca input', { origin: orcaOrigin }));
    await flush();
    const orcaSendOpts = hOrca.sendToAgent.mock.calls.at(-1)?.[3] as {
      origin?: unknown;
      persistUserMessage?: { origin?: unknown };
    };
    expect(orcaSendOpts.origin).toBeUndefined();
    expect(orcaSendOpts.persistUserMessage?.origin).toEqual(orcaOrigin);
    expect(hOrca.onUserEnqueue, 'Orca 自动输入不应被当成人工接管').not.toHaveBeenCalled();

    // 无 origin 的普通输入不透传(独立 harness:上面的派发已把全局 running 翻 true)。
    const h2 = createHarness();
    h2.coordinator.enqueue('s-plain', makeItem('c2', 'plain user input'));
    await flush();
    const plainSendOpts = h2.sendToAgent.mock.calls.at(-1)?.[3] as { origin?: unknown };
    expect(plainSendOpts.origin).toBeUndefined();
  });
});

describe('AgentInputCoordinator scheduler 排队心跳(review 反馈回归)', () => {
  const schedOrigin = { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: '任务 1', runId: 'run-1' } as const;

  it('scheduler 入队不 bump userSendAt(普通输入照常 bump)', async () => {
    // userSendAt 是 B1 活跃礼让判据,自动化入队 bump 会让同会话后续心跳被误当
    // 用户活跃而静默顺延(review P2);侧栏排序 bump 由 runner 在派发时刻补。
    const h = createHarness();
    h.coordinator.enqueue('s-a', makeItem('c1', 'hb', { origin: schedOrigin }));
    await flush();
    expect(mocks.touchUserSendInDb).not.toHaveBeenCalled();

    h.coordinator.enqueue('s-b', makeItem('c2', 'user text'));
    await flush();
    expect(mocks.touchUserSendInDb).toHaveBeenCalledWith('s-b', undefined);
  });

  it.each([false, true])('派发在持久化后被取消:scheduler 不留 recovery,仅撤回失败时可续跑(rewindFails=%s)', async (rewindFails) => {
    // 项转 active-turn recovery 后唯一的出路是**用户点 Retry**,而 Retry 走克隆已受理
    // turn 的路径,不再经过 onAcceptedQueuedMessage —— 没有 scheduler 回调也没有 run
    // 跟踪。而这条 run 此刻已经顺延或落终态了,留着就等于让一条已收口的调度 prompt
    // 之后还能被人手动跑一次(review #944 第九轮 P1)。所以 scheduler 项直接摘掉。
    //
    // 本条原本断言"去重(includeRecovery:true)仍要看见它防双份"。该预期已被推翻:
    // 留着它,同任务后续每一次 fire 都会被去重判 duplicate,而这个残项永远不会有人
    // 派发 —— 自动化就此停摆,正是隔壁「崩溃快照恢复时丢弃 scheduler 项」那条用例
    // 记录的同一个坑。存活探测判死这一半的语义不变(下方仍断言)。
    const h = createHarness();
    const sid = 'sched-recovery';
    if (rewindFails) h.rewindPersistedUserMessageAfterClear.mockRejectedValueOnce(new Error('disk unavailable'));
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      return sessionDispatchFailure('SEND/sched-recovery/send');
    });
    h.coordinator.enqueue(sid, makeItem('c1', 'hb', { origin: schedOrigin }));
    await flush();

    expect(latestProjection(h.projections).recovery).toBeNull();
    expect(latestProjection(h.projections).errorCanContinue === true).toBe(rewindFails);
    const bySchedule = (includeRecovery: boolean) =>
      h.coordinator.hasQueuedItemWhere(
        sid,
        (item) => item.origin?.kind === 'scheduler' && item.origin.scheduleId === 'sch-1',
        { includeRecovery },
      );
    // 去重视角也看不到它 → 顺延重试 / 下一轮 cron 能重新入队,不被僵尸挡住
    expect(bySchedule(true)).toBe(false);
    expect(bySchedule(false)).toBe(false);
    expect(h.coordinator.hasQueuedItemWhere(sid, (item) => item.clientId === 'c1')).toBe(false);
  });

  it.each(['cancel-result', 'cancel-throw', 'mode-throw'])(
    'rewinds the scheduler row after persisted preparation rejection: %s', async (path) => {
      const h = createHarness();
      const sid = 'scheduler-preparation-rejected';
      h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _opts, sendOpts) => {
        await persistQueuedUserMessage(sessionId, sendOpts);
        if (path === 'mode-throw') throw Object.assign(
          new Error('Scheduled task modes changed before vendor dispatch'), { code: 'PRECONDITION_FAILED' },
        );
        if (path === 'cancel-throw') throw new Error('[SEND_CANCELLED_BEFORE_DISPATCH] cancelled');
        return { kind: 'session-dispatch', source: 'test', dispatched: false, reason: 'cancelled-before-dispatch' } as never;
      });
      h.coordinator.enqueue(sid, makeItem('scheduled-row', 'heartbeat', { origin: schedOrigin }));
      await flush();
      expect(h.rewindPersistedUserMessageAfterClear).toHaveBeenCalledExactlyOnceWith(sid, 'scheduled-row', { discard: true });
      expect(h.persistTerminalSendError).not.toHaveBeenCalled();
      expect(latestProjection(h.projections).error).toBeNull();
      expect(latestProjection(h.projections).recovery).toBeNull();
      expect(latestProjection(h.projections).errorCanContinue).not.toBe(true);
      expect(h.coordinator.hasQueuedItemWhere(sid, item => item.clientId === 'scheduled-row')).toBe(false);
    },
  );

  it.each(['interactive', 'uncertain', 'rollback-failed'])(
    'preserves failure history when preparation rollback is unsafe or fails: %s', async (path) => {
      const h = createHarness();
      if (path === 'rollback-failed') h.rewindPersistedUserMessageAfterClear.mockRejectedValueOnce(new Error('disk unavailable'));
      h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _opts, sendOpts) => {
        await persistQueuedUserMessage(sessionId, sendOpts);
        throw Object.assign(new Error(path === 'uncertain' ? 'delivery uncertain' : 'Scheduled task modes changed before vendor dispatch'),
          { code: path === 'uncertain' ? 'TURN_DISPATCH_UNCONFIRMED' : 'PRECONDITION_FAILED' });
      });
      h.coordinator.enqueue('preserve-row', makeItem('row', 'prompt', path === 'interactive' ? {} : { origin: schedOrigin }));
      await flush();
      expect(h.rewindPersistedUserMessageAfterClear).toHaveBeenCalledTimes(path === 'rollback-failed' ? 1 : 0);
      expect(h.persistTerminalSendError).toHaveBeenCalled();
      // #7119: a failed/unsafe rewind leaves a scheduled input in history;
      // the real catch path must expose continuation. Interactive retry is separate.
      expect(latestProjection(h.projections).errorCanContinue === true).toBe(path !== 'interactive');
    },
  );

  it('onAccepted 抛错取消 scheduler 项:放掉 activeTurn 并唤醒队列(不把会话钉死)', async () => {
    // runner 在拿不到 live 会话时会从 onAcceptedQueuedMessage 抛错让 coordinator 回滚,
    // 于是走 persisted-error 分支。摘掉 scheduler recovery 之后,若不一并放掉 activeTurn,
    // isDispatchBoundaryBusy 会永久判忙 —— 而那条 recovery 本来是唯一能清掉它的入口
    // (用户 Retry / clearError),现在没有人点。后续所有消息就此积压
    // (review #944 第十轮 P1)。
    const h = createHarness();
    const sid = 'sched-accept-throw';
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      return { kind: 'session-dispatch', dispatched: true } as never;
    });
    h.onAcceptedQueuedMessage.mockImplementationOnce(() => {
      throw new Error('[SEND_CANCELLED_BEFORE_DISPATCH] queued heartbeat dispatch cancelled');
    });
    h.coordinator.enqueue(sid, makeItem('c1', 'hb', { origin: schedOrigin }));
    await flush();

    expect(latestProjection(h.projections).recovery).toBeNull();
    // activeTurn 是内部态(不进 projection),但它正是 isDispatchBoundaryBusy 的判据
    expect(
      (h.coordinator as unknown as { getState: (id: string) => { activeTurn: unknown } }).getState(
        sid,
      ).activeTurn,
    ).toBeNull();

    // 派发边界确实放开了:紧接着入队的消息能被真正派发出去
    h.sendToAgent.mockImplementationOnce(
      async () =>
        ({
          kind: 'session-dispatch',
          dispatched: true,
        }) as never,
    );
    h.coordinator.enqueue(sid, makeItem('c2', 'next one'));
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
  });

  it('已派发的 scheduler turn 收到终态 error:不留 recovery,且队列被唤醒', async () => {
    // 摘掉 scheduler recovery 的前两轮只改了「派发失败」那条路。turn 已经派发出去、之后
    // 才收到终态 error 时,onTurnEvent 的 persisted 分支照样造出 active-turn recovery ——
    // 而这一轮 run 已由 runner 按 terminal error 收口了。用户点 Retry 会克隆这条 prompt
    // 重跑:没有 FireContext 回调、不计 run 账(review #944 第十八轮 P1)。
    const h = createHarness();
    const sid = 'sched-terminal-error';
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      return { kind: 'session-dispatch', dispatched: true } as never;
    });
    h.coordinator.enqueue(sid, makeItem('c1', 'hb', { origin: schedOrigin }));
    await flush();

    h.coordinator.onTurnEvent(sid, 'error', 'upstream went silent');
    await flush();

    expect(latestProjection(h.projections).recovery).toBeNull();
    expect(latestProjection(h.projections).errorCanContinue).toBe(true);
    expect(
      h.coordinator.hasQueuedItemWhere(sid, (item) => item.clientId === 'c1', {
        includeRecovery: true,
      }),
    ).toBe(false);

    // 队列真的被唤醒了(recovery 不留就没人点 clearError,必须自己唤)。注意唤醒是
    // **等失败收尾的配对 done 到达之后**:第二十一轮起这条路会打配对标记,标记期间派发
    // 边界算忙 —— 旧 turn 的尾巴还在飞时就起新活,正是那一轮要防的错误归因。
    h.sendToAgent.mockImplementationOnce(
      async () =>
        ({
          kind: 'session-dispatch',
          dispatched: true,
        }) as never,
    );
    h.coordinator.enqueue(sid, makeItem('c2', 'next one'));
    await flush();
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
  });

  it('普通用户项收到终态 error 时仍保留 active-turn recovery', async () => {
    // 上一条只对 scheduler 来源生效 —— 交互输入的重试入口不受影响。
    const h = createHarness();
    const sid = 'user-terminal-error';
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      return { kind: 'session-dispatch', dispatched: true } as never;
    });
    h.coordinator.enqueue(sid, makeItem('c1', 'typed by hand'));
    await flush();

    h.coordinator.onTurnEvent(sid, 'error', 'upstream went silent');
    await flush();

    expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');
  });

  it('scheduler turn 失败后紧随的 done 不擦掉失败呈现', async () => {
    // 各 agent 的失败收尾都是 terminal error 后再补一个 done。普通用户项靠
    // "!active && recovery.kind==='active-turn'" 那道守卫挡住它,而 scheduler 项恰恰没有
    // recovery 可挡 —— done 会落到 onTurnEvent 尾部的 `state.error = null`,把刚呈现的
    // 失败擦掉,还按"正常完成"放行新队列工作,而 scheduler 那边这一轮记的是 failed
    // (review #944 第二十一轮 P1)。
    const h = createHarness();
    const sid = 'sched-error-then-done';
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      return { kind: 'session-dispatch', dispatched: true } as never;
    });
    h.coordinator.enqueue(sid, makeItem('c1', 'hb', { origin: schedOrigin }));
    await flush();

    h.coordinator.onTurnEvent(sid, 'error', 'upstream went silent');
    await flush();
    expect(latestProjection(h.projections).error).toBe('upstream went silent');

    // 失败收尾的第二拍
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();

    // 失败必须还在(不能被 done 擦成"已完成"),且不会凭空长出重试入口
    expect(latestProjection(h.projections).error).toBe('upstream went silent');
    expect(latestProjection(h.projections).recovery).toBeNull();
  });

  it('配对标记不会永久卡住派发边界:done 到达后队列照常放行', async () => {
    // 配对标记期间 isDispatchBoundaryBusy 为真,这是刻意的(别在旧 turn 的尾巴还在飞时
    // 就起新活)。但它必须被配对的 done 清掉,否则会话永久判忙。
    const h = createHarness();
    const sid = 'sched-error-done-then-drain';
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      return { kind: 'session-dispatch', dispatched: true } as never;
    });
    h.coordinator.enqueue(sid, makeItem('c1', 'hb', { origin: schedOrigin }));
    await flush();
    h.coordinator.onTurnEvent(sid, 'error', 'upstream went silent');
    await flush();

    h.sendToAgent.mockImplementationOnce(
      async () =>
        ({
          kind: 'session-dispatch',
          dispatched: true,
        }) as never,
    );
    h.coordinator.enqueue(sid, makeItem('c2', 'next one'));
    await flush();
    // 配对标记仍在 → 新消息不该被派发
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('终态 error 撞在持久化中途:落库后 scheduler 仍可人工继续，候选=%s', async (candidate) => {
    // 第五条终态路径。终态 error 在 active.persisting 期间到达 → 被暂存成
    // pendingTerminalEvent,落库完成后由 settlePendingTerminalEventAfterPersist 结算 ——
    // 那里原来无条件造 active-turn recovery,漏了 scheduler 排除(第二十轮 P1)。
    const h = createHarness();
    h.setResumableTurnErrorCandidate(() => candidate);
    h.setResumableTurnErrorTakeover(null);
    const sid = 'sched-error-during-persist';
    let releasePersist!: () => void;
    mocks.createMessage.mockImplementationOnce(
      () =>
        new Promise<Record<string, never>>((resolve) => {
          releasePersist = () => resolve({});
        }),
    );
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      return { kind: 'session-dispatch', dispatched: true } as never;
    });
    h.coordinator.enqueue(sid, makeItem('c1', 'hb', { origin: schedOrigin }));
    await flush();

    // 落库还挂着,此刻终态 error 到达 → 走 persisting 分支暂存
    h.coordinator.onTurnEvent(sid, 'error', 'upstream died mid-persist');
    await flush();
    expect(latestProjection(h.projections).errorCanContinue).not.toBe(true);
    releasePersist();
    await flush();

    expect(latestProjection(h.projections).recovery).toBeNull();
    expect(latestProjection(h.projections).errorCanContinue).toBe(true);
    expect(
      h.coordinator.hasQueuedItemWhere(sid, (item) => item.clientId === 'c1', {
        includeRecovery: true,
      }),
    ).toBe(false);
  });

  it('终态 error 撞在持久化中途:普通用户项仍保留 active-turn recovery', async () => {
    const h = createHarness();
    const sid = 'user-error-during-persist';
    let releasePersist!: () => void;
    mocks.createMessage.mockImplementationOnce(
      () =>
        new Promise<Record<string, never>>((resolve) => {
          releasePersist = () => resolve({});
        }),
    );
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      return { kind: 'session-dispatch', dispatched: true } as never;
    });
    h.coordinator.enqueue(sid, makeItem('c1', 'typed by hand'));
    await flush();

    h.coordinator.onTurnEvent(sid, 'error', 'upstream died mid-persist');
    await flush();
    releasePersist();
    await flush();

    expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');
  });

  it('Stop 赢在 pre-vendor 窗口:已持久化的 scheduler 项不留 recovery', async () => {
    // 第六条终态路径,本轮自查补上(reviewer 没报)。cancelPreSendActiveTurn 在 Stop
    // (keepQueue) 时给已持久化的项留 active-turn recovery —— scheduler 项同样不该留。
    const h = createHarness();
    const sid = 'sched-stop-pre-vendor';
    let releaseSend!: () => void;
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      await new Promise<void>((resolve) => {
        releaseSend = resolve;
      });
      return { kind: 'session-dispatch', dispatched: true } as never;
    });
    h.coordinator.enqueue(sid, makeItem('c1', 'hb', { origin: schedOrigin }));
    await flush();

    const state = (
      h.coordinator as unknown as {
        getState: (id: string) => {
          activeTurn: {
            persisted: boolean;
            sendStarted: boolean;
            dispatchLifecycle?: string;
          } | null;
        };
      }
    ).getState(sid);
    expect(state.activeTurn).not.toBeNull();
    // pre-vendor 窗口的形态:已落库,vendor 派发还没成立
    state.activeTurn!.persisted = true;
    state.activeTurn!.sendStarted = false;

    h.coordinator.stop(sid, { keepQueue: true });
    await flush();

    expect(latestProjection(h.projections).recovery).toBeNull();
    expect(latestProjection(h.projections).errorCanContinue).not.toBe(true);
    releaseSend();
    await flush();
  });

  it('Stop 赢在 pre-vendor 窗口:普通用户项仍保留 active-turn recovery', async () => {
    const h = createHarness();
    const sid = 'user-stop-pre-vendor';
    let releaseSend!: () => void;
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      await new Promise<void>((resolve) => {
        releaseSend = resolve;
      });
      return { kind: 'session-dispatch', dispatched: true } as never;
    });
    h.coordinator.enqueue(sid, makeItem('c1', 'typed by hand'));
    await flush();

    const state = (
      h.coordinator as unknown as {
        getState: (id: string) => {
          activeTurn: { persisted: boolean; sendStarted: boolean } | null;
        };
      }
    ).getState(sid);
    state.activeTurn!.persisted = true;
    state.activeTurn!.sendStarted = false;

    h.coordinator.stop(sid, { keepQueue: true });
    await flush();

    expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');
    releaseSend();
    await flush();
  });

  it('派发前会话被关闭:已持久化的 scheduler 项不留 recovery', async () => {
    // 第三条漏掉的终态路径(onSessionClosed → handleActiveTurnClosedBeforeDispatch)。
    // 生产里它命中的是"持久化已过、vendor 派发还没起"的那一瞬,单测里从外部制造这个
    // 时序不稳,所以直接把 activeTurn 摆成那个形态再关会话 —— 断言的是分支行为本身
    // (review #944 第十八轮 P1)。
    const h = createHarness();
    const sid = 'sched-closed-before-dispatch';
    let releaseSend!: () => void;
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      await new Promise<void>((resolve) => {
        releaseSend = resolve;
      });
      return { kind: 'session-dispatch', dispatched: true } as never;
    });
    h.coordinator.enqueue(sid, makeItem('c1', 'hb', { origin: schedOrigin }));
    await flush();

    const state = (
      h.coordinator as unknown as {
        getState: (id: string) => {
          activeTurn: { persisted: boolean; sendStarted: boolean } | null;
        };
      }
    ).getState(sid);
    expect(state.activeTurn).not.toBeNull();
    state.activeTurn!.persisted = true;
    state.activeTurn!.sendStarted = false; // 走 closed-before-dispatch 那条分支

    h.coordinator.onSessionClosed(sid);
    await flush();

    expect(latestProjection(h.projections).recovery).toBeNull();
    expect(latestProjection(h.projections).errorCanContinue).toBe(true);
    expect(
      h.coordinator.hasQueuedItemWhere(sid, (item) => item.clientId === 'c1', {
        includeRecovery: true,
      }),
    ).toBe(false);
    releaseSend();
    await flush();
  });

  it('派发前会话被关闭:普通用户项仍保留 active-turn recovery', async () => {
    const h = createHarness();
    const sid = 'user-closed-before-dispatch';
    let releaseSend!: () => void;
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      await new Promise<void>((resolve) => {
        releaseSend = resolve;
      });
      return { kind: 'session-dispatch', dispatched: true } as never;
    });
    h.coordinator.enqueue(sid, makeItem('c1', 'typed by hand'));
    await flush();

    const state = (
      h.coordinator as unknown as {
        getState: (id: string) => {
          activeTurn: { persisted: boolean; sendStarted: boolean } | null;
        };
      }
    ).getState(sid);
    state.activeTurn!.persisted = true;
    state.activeTurn!.sendStarted = false;

    h.coordinator.onSessionClosed(sid);
    await flush();

    expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');
    releaseSend();
    await flush();
  });

  it('派发在持久化后被取消:普通用户项仍保留 active-turn recovery', async () => {
    // 上一条只对 scheduler 来源生效 —— 交互输入的重试入口不受影响。
    const h = createHarness();
    const sid = 'user-recovery';
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      return sessionDispatchFailure('SEND/user-recovery/send');
    });
    h.coordinator.enqueue(sid, makeItem('c1', 'typed by hand'));
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.recovery?.kind).toBe('active-turn');
    expect(
      h.coordinator.hasQueuedItemWhere(sid, (item) => item.clientId === 'c1', {
        includeRecovery: true,
      }),
    ).toBe(true);
  });

  it('persists and restores script deliveries, without restoring runner or Hook inputs', async () => {
    const h = createHarness();
    const sid = 'sched-restore-drop';
    const runner = makeItem('c-sched', 'hb', { origin: schedOrigin });
    const hook = makeItem('c-hook', 'channel input', {
      origin: { kind: 'scheduler', scheduleId: 'hook:channel', scheduleName: 'Hook' },
    });
    const script = makeItem('c-script', 'one-off scripted delivery', {
      origin: { kind: 'scheduler', scheduleId: 'script', scheduleName: 'PR review' },
    });
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    for (const item of [runner, hook, script, makeItem('c-user', 'user draft')]) h.coordinator.enqueue(sid, item);
    await flush();
    const saved = h.persistQueueSnapshot.mock.lastCall?.[1] ?? [];
    expect(saved.map(item => item.clientId)).toEqual(['c-script', 'c-user']);

    const restarted = createHarness();
    restarted.setLoadQueueSnapshot(async () => [
      runner, hook, ...JSON.parse(JSON.stringify(saved)),
    ]);
    await restarted.coordinator.ensureQueueRestored(sid);
    const projection = restarted.coordinator.getProjection(sid);
    expect(projection.pendingQueue.map((item) => item.clientId)).toEqual(['c-script', 'c-user']);
    expect(projection.queuePaused).toBe(true);
    expect(restarted.coordinator.hasQueuedItemWhere(sid, (item) =>
      item.clientId === script.clientId && item.origin?.kind === 'scheduler' && item.origin.scheduleId === 'script',
    )).toBe(true);
  });

  it('isQueuePaused:用户 Stop 暂停队列时为 true(scheduler 桥据此顺延不入队)', async () => {
    // 暂停队列永不 drain,塞进去的心跳 accepted 永远不来 —— 桥在入队前查此态
    // 返回 retry 顺延(review P1/P2)。
    const h = createHarness();
    const sid = 'sched-paused';
    h.coordinator.enqueue(sid, makeItem('c1', 'draft'));
    await flush();
    h.coordinator.enqueue(sid, makeItem('c2', 'draft-2'));
    expect(h.coordinator.isQueuePaused(sid)).toBe(false);
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    await flush();
    expect(h.coordinator.isQueuePaused(sid)).toBe(true);
  });

  it('isQueueRestored:读快照失败保持未恢复态,成功后翻 true', async () => {
    // ensureQueueRestored 失败内部吞错,调用方只能靠 isQueueRestored 区分成败;
    // scheduler 桥在未恢复时不入队(返回 retry 顺延),防恢复后双份派发(review P1)。
    const h = createHarness();
    const sid = 'sched-restore';
    let fail = true;
    h.setLoadQueueSnapshot(async () => {
      if (fail) throw new Error('disk read failed');
      return [];
    });
    expect(h.coordinator.isQueueRestored(sid)).toBe(false);
    await h.coordinator.ensureQueueRestored(sid).catch(() => undefined);
    expect(h.coordinator.isQueueRestored(sid)).toBe(false);

    fail = false;
    await h.coordinator.ensureQueueRestored(sid).catch(() => undefined);
    expect(h.coordinator.isQueueRestored(sid)).toBe(true);
  });
});

describe('AgentInputCoordinator replaceQueuedMessage(Orca lead 排队消息修改)', () => {
  it('原位整条替换 pending 条目:位置不变、投影与崩溃快照同步新内容', async () => {
    const h = createHarness();
    const sid = 'replace-pending';
    // 解锁崩溃快照持久化:未恢复的会话 maybePersistQueueSnapshot 直接跳过。
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
    await flush();
    h.coordinator.enqueue(sid, makeItem('q-2', 'second'));
    h.coordinator.enqueue(sid, makeItem('q-3', 'third'));
    await flush();

    const replaced = h.coordinator.replaceQueuedMessage(
      sid,
      'q-2',
      makeItem('q-2', 'second-edited'),
    );

    expect(replaced).toBe(true);
    const projection = latestProjection(h.projections);
    expect(projection.pendingQueue.map((q) => q.clientId)).toEqual(['q-2', 'q-3']);
    expect(projection.pendingQueue[0]?.text).toBe('second-edited');
    expect(
      h.persistQueueSnapshot.mock.calls.at(-1)?.[1].find((item) => item.clientId === 'q-2')?.text,
    ).toBe('second-edited');
  });

  it.each([
    ['JSON object', '{"action":"old"}', '{"action":"new"}'],
    ['JSON array', '["old"]', '["new"]'],
  ])(
    'session-origin %s 编辑后 provider 与重开历史共用新的 raw 正文',
    async (_label, before, replacement) => {
      const h = createHarness();
      const sid = `replace-session-raw-${_label}`;
      h.coordinator.enqueue(sid, makeItem('q-active', 'active'));
      await flush();

      const queued = makeItem('q-edited', before, {
        persistedContent: before,
        origin: {
          kind: 'session',
          senderSessionId: 'caller',
          displayText: before,
        },
      });
      h.coordinator.enqueue(sid, queued);
      await flush();

      expect(
        h.coordinator.replaceQueuedMessage(
          sid,
          queued.clientId,
          rebuildSessionQueueItem(queued, replacement),
        ),
      ).toBe(true);

      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'done');
      await flush();

      expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
        type: 'user',
        content: replacement,
      });
      expect(
        mocks.createMessage.mock.calls.find(
          (call) => (call[1] as { clientId?: string }).clientId === queued.clientId,
        )?.[1],
      ).toMatchObject({
        clientId: queued.clientId,
        role: 'user',
        content: replacement,
      });
    },
  );

  it.each([false, true])('keeps a peer source in memory and uses the current body at dispatch (rewrite=%s)', async (rewrite) => {
    const h = createHarness();
    const sid = 'group-envelope-fixture';
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    const body = '[UI_ACTION_TRIGGER]Bounded peer question';
    const prefix = '[Group source: Fixture Design (fixture-group); lane: fixture-lane]\n';
    const screen = vi.fn<NonNullable<AgentInputCoordinatorDeps['screenUserMessage']>>(async () => rewrite
      ? { action: 'rewrite' as const, ghostId: 'fixture-hook', ghostName: 'Fixture hook', text: 'Rewritten question' }
      : { action: 'allow' as const });
    h.setScreenUserMessage(screen);
    h.coordinator.enqueue(sid, { ...makeItem('bot-dm:fixture:message', body),
      [HOST_ONLY_AGENT_PREFIX]: prefix, agentOmitsTriggerPrefix: true,
      origin: { kind: 'session', senderSessionId: 'fixture-lane', displayText: body } });
    await flush();
    const snapshot = h.persistQueueSnapshot.mock.calls.at(-1)?.[1] ?? [];
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0][HOST_ONLY_AGENT_PREFIX]).toBeUndefined();
    expect(snapshot[0].text).toBe(body);
    expect(JSON.stringify(snapshot)).not.toMatch(/Group source|Fixture Design|fixture-group/);
    const projection = h.coordinator.getProjection(sid).pendingQueue[0];
    expect(projection[HOST_ONLY_AGENT_PREFIX]).toBeUndefined();
    expect(projection.text).toBe(body);
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(screen).toHaveBeenCalledOnce();
    expect(screen.mock.calls[0]?.[1]).not.toContain('Group source');
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({ type: 'user', content: prefix + (rewrite ? 'Rewritten question' : 'Bounded peer question') });
    const message = mocks.createMessage.mock.calls.find(call => (call[1] as { clientId?: string }).clientId === 'bot-dm:fixture:message')?.[1];
    expect(message).toMatchObject({ content: rewrite ? '[UI_ACTION_TRIGGER]Rewritten question' : body });
  });

  it('preserves typed plugin receipts from queue snapshot through durable persistence and review', async () => {
    const h = createHarness();
    const sid = 'plugin-empty-authorship';
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    h.coordinator.enqueue(sid, { ...makeItem('plugin-input', 'Plugin task'), autoReviewUserText: { kind: 'delegated-continuation' } });
    await flush();
    const snapshot = JSON.parse(JSON.stringify(h.persistQueueSnapshot.mock.calls.at(-1)?.[1] ?? []));
    expect(snapshot[0]).toMatchObject({ autoReviewUserText: { kind: 'delegated-continuation' } });
    const restarted = createHarness();
    restarted.setLoadQueueSnapshot(async () => snapshot);
    await restarted.coordinator.ensureQueueRestored(sid);
    expect(restarted.coordinator.getQueueControlSnapshot(sid).pendingQueue[0]).toMatchObject({ autoReviewUserText: { kind: 'delegated-continuation' } });
    const history: AutoReviewHistoryMessage[] = [{clientId:'human',role:'user',createdAt:1,content:{text:'Do not modify files'},agentMeta:{delivery:'turn',autoReviewUserText:'Do not modify files'}}];
    const session: MakerSendTransactionSession = {
      id:sid,instanceId:'runtime',agentKind:'codex',workDir:'/answer',remoteHostId:null,isTurnRunning:()=>false,
      send:vi.fn(async (_message,opts)=>{await opts?.onAccepted?.();return {accepted:true as const};}),
    };
    const transaction=createMakerSendTransaction({
      getMainClassicalStyle, getResolvedMainLocale, readMcpAppModelContext: id => mcpAppModelContext(id),
      statDirectory:async()=>({isDirectory:()=>true}),
      getSession:()=>session,closeSession:async()=>{},closeSessionIfCurrent:async()=>{},preflightBotRuntimeResources:async()=>{},
      getSessionMeta:async()=>({}),ensureRemoteReadyForSessionStart:async()=>{},checkWorkDirExists:async()=>true,
      isOrcaMcpHydrated:()=>true,buildCreateOptsWithStderr:x=>x,synthesizeOrcaVendorOptionsFromDb:async()=>false,
      readSessionExtraDirsFromDb:async()=>[],readSessionWorkingDirFromDb:async()=>'/answer',
      readWorkingDirectoryRecoveryCreateOpts:async()=>({agentKind:'codex',workingDir:'/answer',model:'m'}),
      withRehydrateCloseSuppressed:async(_id,fn)=>fn(),bootstrapSession:async()=>({session,didInjectOrcaInstructions:false,didInjectProjectContext:false}),
      markOrcaRoleIfNeeded:async()=>{},broadcastSessionCreated:()=>{},prepareSendUserMessage:async(_id,m)=>m as string,
      createDbMessage:async(_id,row)=>{history.push(JSON.parse(JSON.stringify({...row,createdAt:history.length+1})));},
      readAutoReviewHistory:async()=>history,isSessionRunningError:()=>false,log:{info:()=>{},warn:()=>{}},
    });
    restarted.sendToAgent.mockImplementation(async (...args)=>{
      const result=await transaction.sendToAgentAccepted(...args);
      expect(result.accepted).toBe(true);
      return sendSuccess();
    });
    restarted.coordinator.enqueue(sid, makeItem('resume-input', 'Continue'), { resumeRestorePausedQueue: true });
    await flush();
    expect(restarted.sendToAgent.mock.calls[0]?.[3][AUTO_REVIEW_SOURCE_CONTENT]).toBe('');
    expect(restarted.sendToAgent.mock.calls[0]?.[3][AUTO_REVIEW_DELEGATED_CONTINUATION]).toBe(true);
    await restarted.sendToAgent.mock.results[0]!.value;
    expect(history[1]?.agentMeta?.autoReviewUserText).toEqual({kind:'delegated-continuation'});
    // Genuine human resource input, without the Main-only symbol, still resets old consent.
    await transaction.sendToAgentAccepted(sid,'New attachment',undefined,{
      [AUTO_REVIEW_SOURCE_CONTENT]:'',
      persistUserMessage:{clientId:'new-resource',content:JSON.stringify({text:'',files:[{name:'new.txt'}]}),delivery:'turn'},
    });
    expect(history.at(-1)?.agentMeta?.autoReviewUserText).toBe('');
    expect(restoreAutoReviewUserIntent(history)).toBe('');
  });

  it('编辑保留主机接收时间,清空边界后的条目崩溃恢复时不会被误删', async () => {
    const h = createHarness();
    const sid = 'replace-after-clear';
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    h.coordinator.enqueue(sid, { ...makeItem('q-1', 'before'), retrySourceClientId: 'original-retry-source' });
    await flush();

    const projected = h.coordinator.getProjection(sid).pendingQueue[0];
    const authoritative = h.coordinator.getQueueControlSnapshot(sid).pendingQueue[0];
    expect(projected?.hostAcceptedAtMs).toBeUndefined();
    expect(authoritative?.hostAcceptedAtMs).toEqual(expect.any(Number));

    // 模拟旧调用方从脱敏投影重建整条消息。coordinator 的最终替换边界仍须
    // 锚定首次 host receipt，避免编辑后持久化出一个无接收时间的快照。
    expect(h.coordinator.replaceQueuedMessage(sid, 'q-1', makeItem('q-1', 'after'))).toBe(true);
    await flush();
    const snapshot = h.persistQueueSnapshot.mock.calls.at(-1)?.[1] ?? [];
    const acceptedAtMs = authoritative?.hostAcceptedAtMs;
    expect(snapshot[0]).toMatchObject({
      clientId: 'q-1',
      text: 'after',
      hostAcceptedAtMs: acceptedAtMs,
      retrySourceClientId: 'original-retry-source',
    });

    const restarted = createHarness();
    restarted.setLoadClearBoundary(async () => (acceptedAtMs ?? 1) - 1);
    restarted.setLoadQueueSnapshot(async () => snapshot);
    await restarted.coordinator.ensureQueueRestored(sid);
    expect(restarted.coordinator.getProjection(sid).pendingQueue).toEqual([
      expect.objectContaining({ clientId: 'q-1', text: 'after' }),
    ]);
  });

  it('拒绝身份漂移与不存在的条目', async () => {
    const h = createHarness();
    const sid = 'replace-guards';
    h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
    await flush();
    h.coordinator.enqueue(sid, makeItem('q-2', 'second'));
    await flush();

    // next 的 clientId 必须锚定原条目,防止替换顺带改身份。
    expect(h.coordinator.replaceQueuedMessage(sid, 'q-2', makeItem('q-x', 'hijack'))).toBe(false);
    // 已派发(不在 pendingQueue)的条目不可替换。
    expect(h.coordinator.replaceQueuedMessage(sid, 'q-1', makeItem('q-1', 'late'))).toBe(false);
    expect(latestProjection(h.projections).pendingQueue[0]?.text).toBe('second');
  });

  it('steering 中的条目不可替换', async () => {
    const h = createHarness();
    h.setAgentKind('codex');
    const sid = 'replace-steering';
    const steer = deferred<void>();
    h.steerToAgent.mockImplementationOnce(() => steer.promise);

    h.coordinator.enqueue(sid, makeItem('q-1', 'first'));
    await flush();
    const second = makeItem('q-2', 'second');
    h.coordinator.enqueue(sid, second);
    await flush();

    const steerPromise = h.coordinator.steer(sid, second, { removeFromQueue: true });
    await flush();
    expect(latestProjection(h.projections).steeringQueueClientIds).toEqual(['q-2']);

    expect(h.coordinator.replaceQueuedMessage(sid, 'q-2', makeItem('q-2', 'edited'))).toBe(false);

    steer.resolve();
    await steerPromise;
  });
});

// Unit regressions for lost Worker reports: production enqueue/restore/retry
// entries, with an in-memory persistence boundary. Existing auto-bridge tests
// manually replayed terminal events and never exercised a cold Lead's queue.
// #10559, unit: real transaction + coordinator + recovery hooks/guard/bookkeeping.
// Only bootstrap/native execution and route application are injected. Existing
// turn-error tests never enter the cold, unpersisted queue-head failure boundary.
describe('Bot subscription startup admission', () => {
  function startupHarness(bot = true, opaque = false, rehydrate = false, quota = false,
    routed?: { failure: string | Error; failingSources?: number }) {
    const scheduledQuotaInputs = new WeakSet<object>();
    const modelGroupOpts = new WeakSet<object>();
    const h = createHarness({ isScheduledQuotaInput: item => scheduledQuotaInputs.has(item.createOpts) });
    const attemptCurrent = vi.spyOn(h.coordinator, 'isAutoResumeAttemptCurrent');
    const sid = 'startup-admission';
    let backup = false;
    const session: MakerSendTransactionSession = {
      id: sid, instanceId: 'backup-runtime', agentKind: quota ? 'claude-code' : 'codex', workDir: '/repo', remoteHostId: null,
      stablePermissionModeState: { mode: 'ask', generation: 0 },
      stablePlanModeState: { enabled: true, generation: 0 },
      isTurnRunning: () => false,
      send: vi.fn(async (_message, opts) => {
        await opts?.beforeProviderStart?.();
        await opts?.onAccepted?.();
        await opts?.resolveAutoReviewUserIntent?.();
        opts?.onDispatching?.();
        h.setRunning(true);
        return { accepted: true as const };
      }),
    };
    const failure = routed?.failure instanceof Error
      ? routed.failure : new Error(routed?.failure ?? '[SUBSCRIPTION_ACCOUNT_LIMITED] waiting for reset\nresetAtMs=9000000');
    let routedStarts = 0;
    const bootstrap = vi.fn(async () => {
      // A routed task fails on each of its first `failingSources` sources, then starts on the next.
      if (routed && (routedStarts += 1) <= (routed.failingSources ?? 1)) throw failure;
      if (!routed && !backup) throw opaque ? failure : new AgentStartupStoppedError(failure);
      return { session, didInjectOrcaInstructions: false, didInjectProjectContext: false };
    });
    const transaction = createMakerSendTransaction({
      getMainClassicalStyle, getResolvedMainLocale, readMcpAppModelContext: id => mcpAppModelContext(id),
      getSession: () => (rehydrate && !backup) || (quota && backup) ? session : undefined,
      readScheduledPermissions: async () => ({ permissionMode: 'ask', planModeEnabled: true }),
      closeSession: async () => {}, closeSessionIfCurrent: async () => {}, preflightBotRuntimeResources: async () => {},
      getSessionMeta: async () => ({}), ensureRemoteReadyForSessionStart: async () => {},
      checkWorkDirExists: async () => true, isOrcaMcpHydrated: () => !rehydrate,
      buildCreateOptsWithStderr: x => x, synthesizeOrcaVendorOptionsFromDb: async () => rehydrate,
      statDirectory: async () => ({ isDirectory: () => true }),
      readSessionExtraDirsFromDb: async () => [], readSessionWorkingDirFromDb: async () => '/repo',
      readWorkingDirectoryRecoveryCreateOpts: async () => ({ agentKind: 'claude-code', workingDir: '/repo', model: 'claude-opus-5-5' }),
      withRehydrateCloseSuppressed: async (_id, fn) => fn(), bootstrapSession: bootstrap,
      markOrcaRoleIfNeeded: async () => {}, broadcastSessionCreated: () => {},
      prepareSendUserMessage: async (_id, message) => message as string,
      createDbMessage: async (id, row) => { await mocks.createMessage(id, row); },
      isSessionRunningError: () => false, log: mocks.logger,
    });
    h.sendToAgent.mockImplementation(async (...args) => (await transaction.sendToAgentAccepted(...args)).outcome);
    const botFallbackInputs = new WeakSet<object>();
    const fallback = vi.fn(async (_sid: string, _episode: number, _token: number, _required: boolean, current: () => boolean) => {
      if (!current()) return { session: null, outcome: 'superseded' as const };
      backup = true;
      h.setAgentKind('codex');
      return { session: null, outcome: 'switched' as const };
    });
    const guard = new InterruptedTurnAutoResumeGuard({ isEnabled: () => true, log: mocks.logger, random: () => 0.5 });
    const book = new AutoResumeBookkeeping({
      persistSuppressedError: vi.fn(), markOutcome: vi.fn(),
      rollbackGuardPendingResume: (id, token) => { if (token !== undefined) guard.noteResumeSendFailed(id, token); },
      abandonTakeover: (id, message, token) => h.coordinator.abandonAutoResume(id, message, token),
    });
    // Match the host's intervention callbacks, including cancellation of its timer.
    h.onAutomaticEnqueue.mockImplementation(id => book.supersedeUnclaimedErrorForUserIntervention(id));
    h.onUserEnqueue.mockImplementation(id => book.supersedeUnclaimedErrorForUserIntervention(id));
    const hooks = createInterruptedTurnAutoResumeHooks<Session>({
      // Match the late-bound Desktop facade; its ports are required so the
      // production assembly cannot silently omit the startup authority check.
      inputCoordinator: {
        isExecutionPaused: id => h.coordinator.isExecutionPaused(id),
        isAutoResumeAttemptCurrent: (id, token) => h.coordinator.isAutoResumeAttemptCurrent(id, token),
        autoRetryLastError: (id, token) => h.coordinator.autoRetryLastError(id, token),
      }, interruptedTurnAutoResumeGuard: guard, autoResumeBookkeeping: book,
      botFallbackInputs, scheduledQuotaInputs, saveTurnStartedAtForDeferred: vi.fn(), beginSchedulerAutoResume: vi.fn(),
      modelGroupInputs: {
        get: opts => modelGroupOpts.has(opts) ? 'enabled' : undefined, isInterruptedTurnAutoResumeEnabled: () => true,
      },
      getStableSessionForTurnBoundary: () => null,
      pendingContinuationOnlyAutoResumeRebuilds: new Map<Session, number>(),
      maybeApplySessionRuntimeFallback: fallback, pendingSessionRuntimeFallbackRebuilds: new Set<Session>(),
      providerGroupHeldErrors: { stash: vi.fn() }, providerGroupHeldTerminals: { stash: vi.fn() },
      pendingSchedulerAutoResumeRunBySession: new Map(), notifySchedulerAutoResumeFailed: vi.fn(),
      autoResumeAttemptToken: () => null, log: mocks.logger,
    });
    h.isResumableTurnErrorCandidate.mockImplementation(hooks.canRecoverTurn);
    h.onResumableTurnError.mockImplementation(hooks.onResumableTurnError);
    const item = makeItem('original', 'original task', { createOpts: {
      agentKind: 'claude-code', model: 'claude-opus-5-5', workingDir: '/repo', planMode: true,
    } });
    if (bot) botFallbackInputs.add(item.createOpts);
    if (routed) modelGroupOpts.add(item.createOpts);
    if (quota) {
      item.origin = { kind: 'scheduler', scheduleId: 'daily', scheduleName: 'Daily', runId: 'daily-run' };
      scheduledQuotaInputs.add(item.createOpts);
    }
    return { ...h, sid, item, bootstrap, session, fallback, book, failure, attemptCurrent,
      setAvailable: () => { backup = true; } };
  }

  // Unit regression: #11082's proven-stopped startup receipt bypassed the quota
  // terminal path. Existing tests covered only running remote Schedule errors.
  // Drive the real transaction/coordinator/guard: wait without persisting or
  // switching routes, then send the same queued input once, or honor cancellation.
  it.each(['resume', 'cancel', 'missing-reset', 'opaque'] as const)(
    'keeps remote scheduled startup quota recovery bounded: %s', async mode => {
      const h = startupHarness(true, mode === 'opaque', false, true);
      const timers: Array<() => void> = [];
      const guard = new UsageLimitAutoResume({
        now: () => 1_000_000, random: () => 0,
        setTimer: fn => { timers.push(fn); return fn; }, clearTimer: () => {},
        isEligible: async () => true,
        resolveResetAt: async () => mode === 'missing-reset' ? null : 9_000_000,
        arm: (id, token, at) => h.coordinator.armUsageLimitWait(id, token, at),
        isCurrent: (id, token) => h.coordinator.isUsageLimitWaitCurrent(id, token),
        cancel: (id, token) => { h.coordinator.cancelUsageLimitWait(id, token); },
        continueSession: (id, token, info) => h.coordinator.continueAfterUsageLimitReset(id, token, info),
        log: () => {},
      });
      h.onUsageLimitedTurnError.mockImplementation((id, signals, _item, token) => guard.onTurnError(id, signals, token));
      try {
        h.coordinator.enqueue(h.sid, h.item);
        await flush(); await h.sendToAgent.mock.results[0].value; await flush();
        expect(h.session.send).not.toHaveBeenCalled();
        expect(h.onUserMessagePersisted).not.toHaveBeenCalled();
        expect(h.coordinator.getProjection(h.sid).autoResumePending).toBeUndefined();
        if (mode === 'opaque' || mode === 'missing-reset') {
          expect(timers).toHaveLength(0);
          expect(h.coordinator.getProjection(h.sid)).toMatchObject({
            error: expect.stringContaining('SUBSCRIPTION_ACCOUNT_LIMITED'), usageLimitWait: null,
          });
        } else {
          expect(timers).toHaveLength(1);
          expect(h.coordinator.getProjection(h.sid).usageLimitWait?.resumeAt).toBe(9_060_000);
          expect(h.coordinator.scheduledQuotaOrigin(h.sid)).toEqual(h.item.origin);
          if (mode === 'cancel') h.coordinator.stop(h.sid);
          h.setAvailable();
          timers.shift()!(); await flush(); await flush();
          if (mode === 'resume') { await h.sendToAgent.mock.results[1].value; await flush(); }
          expect(h.session.send).toHaveBeenCalledTimes(mode === 'resume' ? 1 : 0);
          expect(h.onUserMessagePersisted).toHaveBeenCalledTimes(mode === 'resume' ? 1 : 0);
          if (mode === 'resume') {
            expect(h.sendToAgent.mock.calls[1][3].persistUserMessage?.clientId).toBe(h.item.clientId);
            expect(h.sendToAgent.mock.calls[1][2]).toMatchObject(h.item.createOpts);
          }
        }
        expect(h.fallback).not.toHaveBeenCalled();
      } finally { guard.dispose(); }
    },
  );

  it.each([false, true])('switches before sending the same original input (rehydrate=%s)', async rehydrate => {
    vi.useFakeTimers();
    try {
      const h = startupHarness(true, false, rehydrate);
      h.coordinator.enqueue(h.sid, h.item);
      await flush();
      await h.sendToAgent.mock.results[0].value;
      await flush();
      expect(h.session.send).not.toHaveBeenCalled();
      expect(h.onRejectedUserTurn).not.toHaveBeenCalled();
      expect(h.coordinator.getProjection(h.sid)).toMatchObject({ error: null, autoResumePending: { attempt: 1 } });
      expect(h.attemptCurrent).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      await flush();
      expect(h.fallback).toHaveBeenCalledWith(h.sid, 1, expect.any(Number), true, expect.any(Function), undefined, 'bot-subscription-startup-admission');
      expect(h.attemptCurrent).toHaveBeenCalledWith(h.sid, 1);
      expect(h.session.send).toHaveBeenCalledOnce();
      expect(h.onUserMessagePersisted).toHaveBeenCalledOnce();
      expect(h.onRejectedUserTurn).not.toHaveBeenCalled();
      expect(h.sendToAgent.mock.calls[1][3].persistUserMessage).toMatchObject({ clientId: 'original' });
      expect(h.sendToAgent.mock.calls[1][2]).toMatchObject({ planMode: true });
      expect(h.sendToAgent.mock.calls[1][1]).toMatchObject({ content: 'original task' });
      expect(h.coordinator.getProjection(h.sid)).toMatchObject({ error: null, pendingQueue: [] });
    } finally { vi.useRealTimers(); }
  });

  // model-groups.md §4.4, unit (2026-11-29 user report): a routed task whose source was refused at startup because
  // its subscription account must sign in again stayed on the error and never switched. The startup failure reached
  // the route as the host code LAZY_CREATE_FAILED / REHYDRATE_FAILED, which the route took for a local failure.
  // Real transaction + coordinator + hooks + guard; only bootstrap and route application are injected.
  it.each([false, true])('switches a routed task to the next source when its account must sign in again at startup (rehydrate=%s)', async rehydrate => {
    vi.useFakeTimers();
    try {
      const h = startupHarness(false, true, rehydrate, false,
        { failure: '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The plugin engine account requires login' });
      h.coordinator.enqueue(h.sid, h.item);
      await flush();
      await h.sendToAgent.mock.results[0].value;
      await flush();
      await expect(h.sendToAgent.mock.results[0].value).resolves.toMatchObject({
        code: rehydrate ? 'REHYDRATE_FAILED' : 'LAZY_CREATE_FAILED',
      });
      expect(h.coordinator.getProjection(h.sid)).toMatchObject({ error: null, autoResumePending: { attempt: 1 } });
      expect(h.onRejectedUserTurn).not.toHaveBeenCalled();
      // A source problem switches at once, without the auto-resume backoff.
      await vi.advanceTimersByTimeAsync(0);
      await flush();
      // #13712 passes the route-change cause as the 7th argument; a sign-in failure is `auth`.
      expect(h.fallback).toHaveBeenCalledWith(h.sid, 1, expect.any(Number), true, expect.any(Function),
        expect.objectContaining({ retrySameSource: false, accountUnavailable: true }), 'auth');
      expect(h.session.send).toHaveBeenCalledOnce();
      expect(h.sendToAgent.mock.calls[1][3].persistUserMessage).toMatchObject({ clientId: 'original' });
      expect(h.onRejectedUserTurn).not.toHaveBeenCalled();
      expect(h.coordinator.getProjection(h.sid)).toMatchObject({ error: null, pendingQueue: [] });
    } finally { vi.useRealTimers(); }
  });

  // model-groups.md §4.1/§4.4, unit (2026-11-29 user report): a routed task whose provider group answered "every
  // account for this model is at its limit" before dispatch stayed on the quota wait ("continues on Dec 3") with a
  // banner offer, instead of switching. The verified group quota error is thrown past the generic startup failure
  // result, so it never reached the route. Real transaction + coordinator + hooks + guard; bootstrap/route injected.
  it('switches a routed task to the next source when its provider group is out of quota before dispatch', async () => {
    vi.useFakeTimers();
    try {
      const h = startupHarness(false, true, false, false, { failure: new ProviderGroupUsageLimitError({ resetAtMs: 9_000_000 }) });
      h.coordinator.enqueue(h.sid, h.item);
      await flush();
      await h.sendToAgent.mock.results[0].value.catch(() => undefined);
      await flush();
      expect(h.coordinator.getProjection(h.sid)).toMatchObject({ error: null, autoResumePending: { attempt: 1 } });
      expect(h.onUsageLimitedTurnError).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(0);
      await flush();
      expect(h.fallback).toHaveBeenCalledWith(h.sid, 1, expect.any(Number), true, expect.any(Function),
        expect.objectContaining({ retrySameSource: false, accountUnavailable: true, providerGroupExhausted: true }), 'usage-limit');
      expect(h.session.send).toHaveBeenCalledOnce();
      expect(h.sendToAgent.mock.calls.map(call => call[3].persistUserMessage?.clientId)).toEqual(['original', 'original']);
      expect(h.onRejectedUserTurn).not.toHaveBeenCalled();
      expect(h.coordinator.getProjection(h.sid)).toMatchObject({ error: null, pendingQueue: [] });
    } finally { vi.useRealTimers(); }
  });

  // Same boundary without a route: the group's verified reset still owns the wait (no cross-route takeover).
  it('keeps the provider group quota wait for a task without a route', async () => {
    const h = startupHarness(false, true, false, false);
    h.bootstrap.mockRejectedValue(new ProviderGroupUsageLimitError({ resetAtMs: 9_000_000 }));
    h.coordinator.enqueue(h.sid, h.item);
    await flush();
    await h.sendToAgent.mock.results[0].value.catch(() => undefined);
    await flush();
    expect(h.fallback).not.toHaveBeenCalled();
    expect(h.onUsageLimitedTurnError).toHaveBeenCalledWith(h.sid, expect.objectContaining({
      usageLimit: true, providerGroupUsageLimit: { resetAtMs: 9_000_000 }, usageResetAt: 9_000_000,
    }), expect.objectContaining({ clientId: 'original' }), expect.any(Number));
    expect(h.onRejectedUserTurn).toHaveBeenCalledOnce();
  });

  // model-groups.md §4.2 / PR #13761 review, unit: when the next source also fails at startup, the route must keep
  // going. The hooks released the guard's pending attempt only for a Bot admission, so a second refused source left
  // the first attempt pending and the guard refused to take over again: the original message never went out.
  it('keeps switching a routed task when the next source also fails at startup', async () => {
    vi.useFakeTimers();
    try {
      const h = startupHarness(false, true, false, false,
        { failure: '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The plugin engine account requires login', failingSources: 2 });
      h.coordinator.enqueue(h.sid, h.item);
      await flush();
      await h.sendToAgent.mock.results[0].value;
      await flush();
      // Each switch resends the original queue head; the second refusal needs its own takeover.
      for (let i = 0; i < 3; i += 1) { await vi.advanceTimersByTimeAsync(5_000); await flush(); }
      expect(h.fallback).toHaveBeenCalledTimes(2);
      expect(h.bootstrap).toHaveBeenCalledTimes(3);
      expect(h.session.send).toHaveBeenCalledOnce();
      expect(h.sendToAgent.mock.calls.map(call => call[3].persistUserMessage?.clientId)).toEqual(['original', 'original', 'original']);
      expect(h.onRejectedUserTurn).not.toHaveBeenCalled();
      expect(h.coordinator.getProjection(h.sid)).toMatchObject({ error: null, pendingQueue: [] });
    } finally { vi.useRealTimers(); }
  });

  // #10559 review regression, unit: an accepted automatic FIFO tail is not a
  // user intervention. Existing startup tests had no input during host backoff.
  it.each(['orca', 'report', 'scheduler'] as const)('keeps startup recovery and delivery receipts for an automatic %s tail', async origin => {
    vi.useFakeTimers();
    try {
      const h = startupHarness();
      h.coordinator.enqueue(h.sid, h.item);
      await flush();
      await h.sendToAgent.mock.results[0].value;
      await flush();
      h.onAutomaticEnqueue.mockClear();
      h.onUserEnqueue.mockClear();
      const tail = makeItem('tail', 'subsequent task', {
        origin: origin === 'scheduler' ? { kind: 'scheduler', scheduleId: 'tail-schedule', scheduleName: 'Tail task' }
          : { kind: 'orca', senderLabel: 'worker', senderSessionId: 'worker-session' },
        ...(origin === 'report' ? { orcaReportDelivery: { workerId: 'worker-1' } } : {}),
      });
      h.coordinator.enqueue(h.sid, tail);
      await flush();
      expect(h.coordinator.getProjection(h.sid)).toMatchObject({ error: null,
        autoResumePending: { attempt: 1 }, pendingQueue: [
          expect.objectContaining({ clientId: 'original' }), expect.objectContaining({ clientId: 'tail' }),
        ] });
      expect(h.onAutomaticEnqueue).not.toHaveBeenCalled();
      expect(h.onUserEnqueue).not.toHaveBeenCalled();
      expect(h.onRejectedUserTurn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      await flush();
      expect(h.fallback).toHaveBeenCalledOnce();
      expect(h.onUserMessagePersisted.mock.calls.map(call => call[1].clientId)).toEqual(['original']);
      h.setRunning(false);
      h.coordinator.onTurnEvent(h.sid, 'done');
      await flush();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.onUserMessagePersisted.mock.calls.map(call => call[1].clientId)).toEqual(['original', 'tail']);
      expect(h.sendToAgent.mock.calls.map(call => call[3].persistUserMessage?.clientId)).toEqual(['original', 'original', 'tail']);
      expect(h.session.send).toHaveBeenCalledTimes(2);
      expect(h.onRejectedUserTurn).not.toHaveBeenCalledWith(h.sid, expect.objectContaining({ clientId: 'original' }));
    } finally { vi.useRealTimers(); }
  });

  // The same original-input takeover must settle when a manual action cancels
  // its prepared recovery; it is not a hidden autoResume queue item to discard.
  it.each(['compact', 'steer', 'steer-rejected', 'clear'] as const)('ends startup ownership and the original receipt on %s', async action => {
    vi.useFakeTimers();
    try {
      const h = startupHarness();
      h.coordinator.enqueue(h.sid, h.item);
      await flush();
      await h.sendToAgent.mock.results[0].value;
      await flush();
      if (action === 'compact') await h.coordinator.compact(h.sid, h.item.createOpts);
      else if (action === 'clear') h.coordinator.clearError(h.sid);
      else await h.coordinator.steer(h.sid, makeItem('manual', 'new request'), {
        removeFromQueue: true, fallbackToTurn: action !== 'steer-rejected',
      });
      await flush();
      expect(h.coordinator.getProjection(h.sid).autoResumePending).toBeUndefined();
      expect(latestProjection(h.projections).autoResumePending).toBeUndefined();
      expect(h.onRejectedUserTurn).toHaveBeenCalledExactlyOnceWith(h.sid, expect.objectContaining({ clientId: 'original' }));
      if (action !== 'clear') expect(h.coordinator.getProjection(h.sid).error).toEqual(expect.any(String));
      await vi.advanceTimersByTimeAsync(120_000);
      await flush();
      expect(h.fallback).not.toHaveBeenCalled();
      expect(h.session.send).not.toHaveBeenCalled();
      expect(h.book.hasSchedule(h.sid)).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  // Queue ordering is editable while backoff owns A. Settlement must locate A
  // by its recovery identity, while retry eligibility must still require head A.
  it.each(['abandon', 'stop', 'automatic-tail'] as const)('settles the displaced startup input on %s without sending another head', async action => {
    vi.useFakeTimers();
    try {
      const h = startupHarness();
      h.coordinator.enqueue(h.sid, h.item);
      await flush();
      await h.sendToAgent.mock.results[0].value;
      await flush();
      const tail = makeItem('tail', 'later task', {
        origin: { kind: 'orca', senderLabel: 'worker', senderSessionId: 'worker-session' },
      });
      h.coordinator.enqueue(h.sid, tail);
      h.coordinator.move(h.sid, 'tail', 0);
      expect(h.coordinator.getProjection(h.sid).pendingQueue.map(item => item.clientId)).toEqual(['tail', 'original']);
      if (action === 'stop') h.coordinator.stop(h.sid, { keepQueue: true, pauseQueue: true });
      if (action === 'automatic-tail') h.coordinator.enqueue(h.sid, { ...tail, clientId: 'another-tail' });
      if (action !== 'abandon') expect(h.coordinator.getProjection(h.sid).autoResumePending).toBeUndefined();
      await vi.advanceTimersByTimeAsync(120_000);
      await flush();
      expect(h.coordinator.getProjection(h.sid).autoResumePending).toBeUndefined();
      expect(h.onRejectedUserTurn).toHaveBeenCalledExactlyOnceWith(h.sid, expect.objectContaining({ clientId: 'original' }));
      expect(h.session.send).not.toHaveBeenCalled();
      expect(h.onUserMessagePersisted).not.toHaveBeenCalled();
      expect(h.fallback).toHaveBeenCalledTimes(action === 'abandon' ? 1 : 0);
    } finally { vi.useRealTimers(); }
  });

  it.each(['ordinary', 'opaque', 'stop', 'closed', 'remove', 'clear', 'exhausted', 'superseded', 'failed'] as const)(
    'retains the safe boundary when %s', async mode => {
      vi.useFakeTimers();
      try {
        const h = startupHarness(mode !== 'ordinary', mode === 'opaque');
        if (['exhausted', 'superseded', 'failed'].includes(mode)) {
          h.fallback.mockResolvedValue({ session: null, outcome: mode } as never);
        }
        h.coordinator.enqueue(h.sid, h.item);
        await flush();
        await h.sendToAgent.mock.results[0].value;
        await flush();
        expect(h.onRejectedUserTurn).toHaveBeenCalledTimes(mode === 'ordinary' || mode === 'opaque' ? 1 : 0);
        if (mode === 'stop') h.coordinator.stop(h.sid);
        if (mode === 'closed') h.coordinator.onSessionClosed(h.sid);
        if (mode === 'remove') h.coordinator.remove(h.sid, 'original');
        if (mode === 'clear') h.coordinator.clearError(h.sid);
        await vi.advanceTimersByTimeAsync(120_000);
        await flush();
        expect(h.session.send).not.toHaveBeenCalled();
        expect(h.onUserMessagePersisted).not.toHaveBeenCalled();
        expect(h.bootstrap).toHaveBeenCalledOnce();
        if (['ordinary', 'opaque', 'stop', 'closed', 'remove', 'clear'].includes(mode)) expect(h.fallback).not.toHaveBeenCalled();
        if (['stop', 'closed', 'remove', 'clear'].includes(mode)) {
          expect(h.coordinator.getProjection(h.sid).autoResumePending).toBeUndefined();
        }
        if (['exhausted', 'superseded', 'failed'].includes(mode)) expect(h.onRejectedUserTurn).toHaveBeenCalledOnce();
        if (mode === 'exhausted' || mode === 'failed' || mode === 'ordinary' || mode === 'opaque') {
          expect(h.coordinator.getProjection(h.sid)).toMatchObject({ error: expect.stringContaining('SUBSCRIPTION_ACCOUNT_LIMITED'),
            recovery: { kind: 'queue-head', clientId: 'original' } });
        }
      } finally { vi.useRealTimers(); }
    },
  );
});

describe('Orca report durable recovery', () => {
  const report = (clientId = 'report-1') => makeItem(clientId, 'Review complete', {
    origin: { kind: 'orca', senderLabel: 'reviewer', senderSessionId: 'worker-session' },
    orcaReportDelivery: { workerId: 'worker-1' }, durableDelivery: true,
  });

  function failedBootstrap(failure: string) {
    const transaction = createMakerSendTransaction({
      getMainClassicalStyle, getResolvedMainLocale, readMcpAppModelContext: id => mcpAppModelContext(id),
      getSession: () => undefined, closeSession: async () => {}, closeSessionIfCurrent: async () => {},
      preflightBotRuntimeResources: async () => {},
      getSessionMeta: async () => ({}), ensureRemoteReadyForSessionStart: async () => {},
      checkWorkDirExists: async () => true, isOrcaMcpHydrated: () => true,
      buildCreateOptsWithStderr: x => x, synthesizeOrcaVendorOptionsFromDb: async () => false,
      statDirectory: async () => ({ isDirectory: () => true }),
      readSessionExtraDirsFromDb: async () => [], readSessionWorkingDirFromDb: async () => '/repo',
      readWorkingDirectoryRecoveryCreateOpts: async () => ({ agentKind: 'codex', workingDir: '/repo', model: 'model' }),
      withRehydrateCloseSuppressed: async (_id, fn) => fn(),
      bootstrapSession: async () => { throw new Error(failure); },
      markOrcaRoleIfNeeded: async () => {}, broadcastSessionCreated: () => {},
      prepareSendUserMessage: async (_id, message) => message as string,
      createDbMessage: async () => {}, isSessionRunningError: () => false, log: mocks.logger,
    });
    const send: AgentInputCoordinatorDeps['sendToAgent'] = async (...args) =>
      (await transaction.sendToAgentAccepted(...args)).outcome;
    return send;
  }

  // Exercise the real host scheduling callback with its guard and bookkeeping;
  // a hand-written retry timer would miss pending-token and retry-budget bugs.
  function wireHostReportRecovery(h: ReturnType<typeof createHarness>, workerInputs = new WeakSet<object>()) {
    const botFallbackInputs = new WeakSet<object>();
    const modelGroupInputs = new WeakMap<object, 'enabled' | 'disabled'>();
    const scheduledQuotaInputs = new WeakSet<object>();
    const runtimeFallback = vi.fn(
      async (): Promise<{
        session: Session | null;
        outcome: 'unchanged' | 'switched' | 'exhausted' | 'failed' | 'superseded';
        sourceSwitch?: { from: string; to: string };
      }> => ({ session: null, outcome: 'unchanged' }),
    );
    const guard = new InterruptedTurnAutoResumeGuard({ isEnabled: () => true, log: mocks.logger, random: () => 0.5 });
    const book = new AutoResumeBookkeeping({
      persistSuppressedError: vi.fn(), markOutcome: vi.fn(),
      rollbackGuardPendingResume: (sid, token) => { if (token !== undefined) guard.noteResumeSendFailed(sid, token); },
      abandonTakeover: (sid, message, token) => h.coordinator.abandonAutoResume(sid, message, token),
    });
    const host = createInterruptedTurnAutoResumeHooks<Session>({
      inputCoordinator: h.coordinator, interruptedTurnAutoResumeGuard: guard, autoResumeBookkeeping: book,
      botFallbackInputs, scheduledQuotaInputs, workerInputs,
      modelGroupInputs: { get: opts => modelGroupInputs.get(opts), isInterruptedTurnAutoResumeEnabled: () => true },
      saveTurnStartedAtForDeferred: vi.fn(), beginSchedulerAutoResume: vi.fn(),
      getStableSessionForTurnBoundary: () => null,
      pendingContinuationOnlyAutoResumeRebuilds: new Map<Session, number>(),
      maybeApplySessionRuntimeFallback: runtimeFallback,
      pendingSessionRuntimeFallbackRebuilds: new Set<Session>(),
      providerGroupHeldErrors: { stash: vi.fn() }, providerGroupHeldTerminals: { stash: vi.fn() },
      pendingSchedulerAutoResumeRunBySession: new Map(), notifySchedulerAutoResumeFailed: vi.fn(),
      autoResumeAttemptToken: () => null, log: mocks.logger,
    });
    h.onResumableTurnError.mockImplementation(host.onResumableTurnError);
    h.isResumableTurnErrorCandidate.mockImplementation(host.canRecoverTurn);
    const source = readFileSync(resolve(__dirname, '..', 'register.ts'), 'utf8');
    const deps = {
      autoResumeBookkeeping: book, contextOverflowRolloverHolder: undefined, providerGroupService: undefined,
      failPendingSchedulerAutoResume: vi.fn(), publishUiSessionIntervention: vi.fn(),
    };
    const automaticStart = source.indexOf('    onAutomaticEnqueue: (');
    const automaticEnd = source.indexOf('    onRejectedUserTurn:', automaticStart);
    h.onAutomaticEnqueue.mockImplementation(new Function(...Object.keys(deps), transpileModule(
      `return ({${source.slice(automaticStart, automaticEnd)}}).onAutomaticEnqueue;`,
      { compilerOptions: { target: ScriptTarget.ES2022 } },
    ).outputText)(...Object.values(deps)));
    return { runtimeFallback, botFallbackInputs, modelGroupInputs, scheduledQuotaInputs, workerInputs };
  }

  // 2026-11-17: a worker can lose the runtime after an irreversible tool has
  // run but before its result is persisted. Even zero observed progress must CONTINUE.
  it.each([
    ['direct', 0], ['queued', 0], ['direct', 2], ['queued', 2],
  ] as const)('continues a %s Worker assignment after %i same-turn steers', async (mode, steerCount) => {
    vi.useFakeTimers();
    try {
      const workerInputs = new WeakSet<object>();
      const h = createHarness({ workerInputs });
      wireHostReportRecovery(h, workerInputs);
      const runtime = { instanceId: 'worker-runtime' };
      h.setTurnSessionIdentity(runtime);
      h.setTurnGeneration(1);
      h.setHasAssistantProgressAfter(async () => false);
      const item = makeItem('assignment', 'publish the approved change');
      item.createOpts.orcaRole = 'worker';
      workerInputs.add(item.createOpts);
      if (mode === 'queued') {
        h.coordinator.enqueue('worker', item);
        await flush();
      } else {
        h.coordinator.rememberDirectWorkerInput(runtime, 1, item, h.coordinator.getInputAbortSignal('worker'));
        h.setRunning(true);
      }
      for (let index = 0; index < steerCount; index++) {
        const steer = makeItem(`steer-${index}`, 'Clarify the assignment');
        await expect(h.coordinator.steerControlInput('worker', { item: steer },
          { session: runtime, turnGeneration: 1 })).resolves.toBe('steered');
      }

      h.setRunning(false);
      h.coordinator.onTurnEvent('worker', 'error', 'Session event loop stopped unexpectedly without a terminal event',
        { reason: 'session_event_loop_crashed' }, { sessionInstanceId: runtime.instanceId, sessionTurnGeneration: 1 });
      expect(h.coordinator.isContinuationOnlyAutoResume('worker')).toBe(true);
      h.coordinator.onSessionClosed('worker', { preserveAutoResumeIntent: true });
      h.setTurnSessionIdentity({ instanceId: 'replacement' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.sendToAgent).toHaveBeenCalledTimes(mode === 'direct' ? 1 : 2);
      expect(h.sendToAgent.mock.lastCall?.[1]).toEqual({ type: 'user', content: CONTINUE_AFTER_ERROR_PROMPT });
    } finally { vi.useRealTimers(); }
  });

  it.each([
    'write-succeeds', 'write-fails', 'failed-before-eof', 're-steered-after-write-failure',
    'requested-close', 'stop-before-eof', 'stop-after-eof-with-failed-write',
  ] as const)(
    'settles Worker EOF during an accepted steer write (%s)', async outcome => {
      vi.useFakeTimers();
      const steerWrite = deferred<void>();
      try {
        const workerInputs = new WeakSet<object>();
        const h = createHarness({ workerInputs });
        wireHostReportRecovery(h, workerInputs);
        const runtime = { instanceId: 'worker-runtime' };
        h.setTurnSessionIdentity(runtime);
        h.setTurnGeneration(1);
        h.setRunning(true);
        const assignment = makeItem('assignment', 'Apply the approved change');
        assignment.createOpts.orcaRole = 'worker';
        workerInputs.add(assignment.createOpts);
        h.coordinator.rememberDirectWorkerInput(runtime, 1, assignment, h.coordinator.getInputAbortSignal('worker'));
        const savingSteer = deferred<void>();
        mocks.createMessage.mockImplementationOnce(async () => {
          savingSteer.resolve();
          await steerWrite.promise;
          return {};
        });
        const steering = h.coordinator.steerControlInput('worker',
          { item: makeItem('steer', 'Clarify the assignment') }, { session: runtime, turnGeneration: 1 });
        await savingSteer.promise;
        if (outcome === 'failed-before-eof' || outcome === 're-steered-after-write-failure' ||
            outcome === 'stop-after-eof-with-failed-write') {
          steerWrite.reject(new Error('steer row unavailable'));
          await expect(steering).resolves.toBe('steered');
        }
        if (outcome === 're-steered-after-write-failure') {
          await expect(h.coordinator.steerControlInput('worker',
            { item: makeItem('second-steer', 'Update the assignment') },
            { session: runtime, turnGeneration: 1 })).resolves.toBe('steered');
        }

        if (outcome === 'stop-before-eof') h.coordinator.stop('worker');
        h.setRunning(false);
        h.coordinator.onTurnEvent('worker', 'error', 'Session event loop stopped unexpectedly without a terminal event',
          { reason: 'session_event_loop_crashed' }, { sessionInstanceId: runtime.instanceId, sessionTurnGeneration: 1 });
        if (outcome === 'stop-after-eof-with-failed-write') {
          expect(h.coordinator.isContinuationOnlyAutoResume('worker')).toBe(true);
          expect(h.coordinator.stop('worker').error).toBe('Failed to persist user message: steer row unavailable');
          await vi.advanceTimersByTimeAsync(10_000);
          expect(h.sendToAgent).not.toHaveBeenCalled();
          return;
        }
        h.coordinator.onSessionClosed('worker', {
          preserveAutoResumeIntent: outcome !== 'requested-close' && h.coordinator.isContinuationOnlyAutoResume('worker'),
          wakeQueuedInput: outcome !== 'requested-close',
        });
        h.setTurnSessionIdentity({ instanceId: 'replacement' });
        if (outcome === 'write-fails') steerWrite.reject(new Error('steer row unavailable'));
        else steerWrite.resolve();
        await expect(steering).resolves.toBe('steered');
        await vi.advanceTimersByTimeAsync(10_000);
        if (outcome === 'requested-close' || outcome === 'stop-before-eof') {
          expect(h.sendToAgent).not.toHaveBeenCalled();
          return;
        }
        expect(h.sendToAgent).toHaveBeenCalledOnce();
        expect(h.sendToAgent.mock.lastCall?.[1]).toEqual({ type: 'user', content: CONTINUE_AFTER_ERROR_PROMPT });
        if (outcome === 'failed-before-eof') expect(h.coordinator.getProjection('worker').error).toBeNull();
      } finally {
        steerWrite.resolve();
        vi.useRealTimers();
      }
    },
  );

  // Unit regression for PR #12163: an EOF can queue Continue before the provider
  // acknowledges a steer. Also exercise manual recovery consumption and
  // dismissal of a replacement error while a separate write failure is pending.
  // The manual read cases exercise retryLastError with the ACK released during
  // either read, before the previous after-manual-retry case releases it.
  // One blocked read and one ACK suffice to lose the first Retry dispatch.
  // A rejected steer write before Stop must stay visible once Stop cancels recovery.
  it.each([
    'before-backoff', 'after-backoff', 'after-close', 'after-takeover', 'before-takeover',
    'before-stopped-write', 'before-stop', 'before-unconfirmed-continue',
    'before-replacement-failure', 'after-dismissal', 'after-manual-retry',
    'during-manual-progress-read', 'during-manual-snapshot-read',
  ] as const)('settles Worker recovery when steer ACK arrives %s', async timing => {
    vi.useFakeTimers();
    const ack = deferred<void>();
    try {
      const workerInputs = new WeakSet<object>();
      const readStarted = deferred<void>();
      const readFinished = deferred<void>();
      const duringManualRead = timing === 'during-manual-progress-read' || timing === 'during-manual-snapshot-read';
      const h = createHarness({
        workerInputs,
        getRecoveryContextSnapshot: timing === 'during-manual-snapshot-read' ? async () => {
          readStarted.resolve();
          await readFinished.promise;
          return { contextTokens: 0, contextWindow: 200_000, progressCount: 1, recentProgress: [] };
        } : undefined,
      });
      wireHostReportRecovery(h, workerInputs);
      if (timing === 'during-manual-progress-read') {
        h.setHasAssistantProgressAfter(async () => {
          readStarted.resolve();
          await readFinished.promise;
          return true;
        });
      } else if (timing === 'during-manual-snapshot-read') {
        h.setHasAssistantProgressAfter(async () => true);
      }
      const manualRecovery = duringManualRead || timing === 'after-dismissal' || timing === 'after-manual-retry';
      if (manualRecovery) h.onResumableTurnError.mockReturnValueOnce(null);
      const runtime = { instanceId: 'worker-runtime' };
      h.setTurnSessionIdentity(runtime);
      h.setTurnGeneration(1);
      h.setRunning(true);
      const assignment = makeItem('assignment', 'Apply the approved change');
      assignment.createOpts.orcaRole = 'worker';
      workerInputs.add(assignment.createOpts);
      h.coordinator.rememberDirectWorkerInput(runtime, 1, assignment, h.coordinator.getInputAbortSignal('worker'));
      const atProvider = deferred<void>();
      h.steerToAgent.mockImplementationOnce(async () => {
        atProvider.resolve();
        await ack.promise;
      });
      const steering = h.coordinator.steerControlInput('worker',
        { item: makeItem('steer', 'Clarify the assignment') }, { session: runtime, turnGeneration: 1 });
      await atProvider.promise;
      h.setRunning(false);
      h.coordinator.onTurnEvent('worker', 'error', 'Session event loop stopped unexpectedly without a terminal event',
        { reason: 'session_event_loop_crashed' }, { sessionInstanceId: runtime.instanceId, sessionTurnGeneration: 1 });
      if (timing === 'after-close') {
        h.coordinator.onSessionClosed('worker', { preserveAutoResumeIntent: true });
        h.setTurnSessionIdentity({ instanceId: 'replacement' });
      }
      if (timing === 'after-backoff' || timing === 'after-takeover' || manualRecovery) {
        h.setObservedCurrentTurnTerminal({
          kind: 'error', generation: 1, reason: 'session_event_loop_crashed',
          message: 'Session event loop stopped unexpectedly without a terminal event',
        });
      }
      if (manualRecovery) {
        expect(h.coordinator.getProjection('worker').recovery?.kind).toBe('active-turn');
        if (timing === 'after-dismissal') h.coordinator.clearError('worker');
        else if (duringManualRead) {
          const retry = h.coordinator.retryLastError('worker');
          try {
            await readStarted.promise;
            ack.resolve();
            await expect(steering).resolves.toBe('steered');
          } finally {
            readFinished.resolve();
          }
          await retry;
        } else await h.coordinator.retryLastError('worker');
        ack.resolve();
        await expect(steering).resolves.toBe('steered');
        expect(h.coordinator.getProjection('worker').recovery).toBeNull();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(h.sendToAgent).toHaveBeenCalledTimes(timing === 'after-dismissal' ? 0 : 1);
        return;
      } else if (timing === 'after-backoff') {
        await vi.advanceTimersByTimeAsync(4_000);
        expect(h.coordinator.hasQueuedAutoResume('worker')).toBe(true);
        expect(h.sendToAgent).not.toHaveBeenCalled();
      } else if (timing === 'after-takeover') {
        h.coordinator.enqueue('worker', makeItem('takeover', 'My next instruction'));
      } else if (timing === 'before-stopped-write' || timing === 'before-replacement-failure') {
        const savingSteer = deferred<void>();
        const steerWrite = deferred<void>();
        mocks.createMessage.mockImplementationOnce(async () => {
          savingSteer.resolve();
          await steerWrite.promise;
          return {};
        });
        ack.resolve();
        await savingSteer.promise;
        if (timing === 'before-stopped-write') {
          h.coordinator.stop('worker');
        } else {
          h.setTurnGeneration(2);
          h.coordinator.enqueue('worker', makeItem('takeover', 'My next instruction'));
          await vi.advanceTimersByTimeAsync(100);
          expect(h.sendToAgent).toHaveBeenCalledOnce();
          h.coordinator.onTurnEvent('worker', 'error', 'New turn failed');
          expect(h.coordinator.getProjection('worker').error).toBe('New turn failed');
        }
        steerWrite.reject(new Error('steer row unavailable'));
        await expect(steering).resolves.toBe('steered');
        const projection = h.coordinator.getProjection('worker');
        expect(projection.error).toBe(timing === 'before-stopped-write'
          ? 'Failed to persist user message: steer row unavailable' : 'New turn failed');
        if (timing === 'before-replacement-failure') {
          expect(h.coordinator.clearError('worker').error).toBe('Failed to persist user message: steer row unavailable');
          expect(h.coordinator.clearError('worker').error).toBeNull();
        }
        await vi.advanceTimersByTimeAsync(10_000);
        expect(h.sendToAgent).toHaveBeenCalledTimes(timing === 'before-stopped-write' ? 0 : 1);
        return;
      } else {
        mocks.createMessage.mockRejectedValueOnce(new Error('steer row unavailable'));
      }
      if (timing === 'before-unconfirmed-continue') {
        h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _opts, sendOpts) => {
          await persistQueuedUserMessage(sessionId, sendOpts);
          throw turnDispatchUnconfirmedError('Continue delivery unconfirmed');
        });
      }
      ack.resolve();
      await expect(steering).resolves.toBe('steered');
      if (timing === 'before-stop') {
        expect(h.sendToAgent).not.toHaveBeenCalled();
        expect(h.coordinator.stop('worker').error).toBe('Failed to persist user message: steer row unavailable');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(h.sendToAgent).not.toHaveBeenCalled();
        return;
      }
      if (timing === 'before-takeover') {
        expect(h.coordinator.isContinuationOnlyAutoResume('worker')).toBe(true);
        expect(h.sendToAgent).not.toHaveBeenCalled();
        h.coordinator.enqueue('worker', makeItem('takeover', 'My next instruction'));
      }
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.sendToAgent).toHaveBeenCalledOnce();
      expect(h.sendToAgent.mock.lastCall?.[1]).toEqual({
        type: 'user', content: timing === 'after-takeover' || timing === 'before-takeover'
          ? 'My next instruction' : CONTINUE_AFTER_ERROR_PROMPT,
      });
      if (timing === 'before-takeover') {
        expect(h.coordinator.getProjection('worker').error).toBe('Failed to persist user message: steer row unavailable');
        expect(h.coordinator.clearError('worker').error).toBeNull();
      }
      if (timing === 'before-unconfirmed-continue') {
        expect(h.coordinator.getProjection('worker').error).toBe('Continue delivery unconfirmed');
        expect(h.coordinator.clearError('worker').error).toBe('Failed to persist user message: steer row unavailable');
      }
      if (timing === 'before-backoff' || timing === 'after-backoff' || timing === 'after-close') {
        expect(h.coordinator.getProjection('worker').error).toBeNull();
      }
    } finally {
      ack.resolve();
      vi.useRealTimers();
    }
  });

  it.each(['ordinary-task', 'stopped', 'replaced-runtime', 'new-turn'] as const)(
    'does not transfer Worker recovery to an accepted steer after %s', async boundary => {
      const workerInputs = new WeakSet<object>();
      const h = createHarness({ workerInputs });
      wireHostReportRecovery(h, workerInputs);
      const runtime = { instanceId: 'worker-runtime' };
      h.setTurnSessionIdentity(runtime);
      h.setTurnGeneration(1);
      h.setRunning(true);
      const assignment = makeItem('assignment', 'Apply the approved change');
      if (boundary !== 'ordinary-task') {
        assignment.createOpts.orcaRole = 'worker';
        workerInputs.add(assignment.createOpts);
        h.coordinator.rememberDirectWorkerInput(runtime, 1, assignment, h.coordinator.getInputAbortSignal('worker'));
      }
      const steer = makeItem('steer', 'Clarify the assignment');
      // Input options alone cannot establish Worker recovery eligibility.
      steer.createOpts.orcaRole = 'worker';
      h.steerToAgent.mockImplementationOnce(async () => {
        if (boundary === 'stopped') h.coordinator.stop('worker');
        if (boundary === 'replaced-runtime') h.setTurnSessionIdentity({ instanceId: 'replacement' });
        if (boundary === 'new-turn') h.setTurnGeneration(2);
      });
      await expect(h.coordinator.steerControlInput('worker', { item: steer },
        { session: runtime, turnGeneration: 1 })).resolves.toBe('steered');
      expect(workerInputs.has(steer.createOpts)).toBe(false);
      h.setRunning(false);
      h.coordinator.onTurnEvent('worker', 'error', 'Session event loop stopped unexpectedly without a terminal event',
        { reason: 'session_event_loop_crashed' }, { sessionInstanceId: runtime.instanceId, sessionTurnGeneration: 1 });
      expect(h.coordinator.isAutoResumePending('worker')).toBe(false);
      expect(h.sendToAgent).not.toHaveBeenCalled();
    },
  );

  it.each(['stopped', 'rejected', 'replaced', 'requested-close', 'ordinary-task'] as const)(
    'does not continue an ineligible worker EOF (%s)', async boundary => {
      const h = createHarness();
      const { workerInputs } = wireHostReportRecovery(h);
      const runtime = { instanceId: 'old' };
      h.setTurnSessionIdentity(runtime);
      h.setTurnGeneration(1);
      const item = makeItem('old-assignment', 'apply approved change');
      item.createOpts.orcaRole = 'worker';
      if (boundary !== 'ordinary-task') workerInputs.add(item.createOpts);
      const revoke = h.coordinator.rememberDirectWorkerInput(runtime, 1, item, h.coordinator.getInputAbortSignal('worker'));
      if (boundary === 'stopped') h.coordinator.stop('worker');
      if (boundary === 'rejected') revoke();
      if (boundary === 'replaced') h.setTurnSessionIdentity({ instanceId: 'new' });
      h.coordinator.onTurnEvent('worker', 'error', boundary === 'requested-close'
        ? 'Session closed before the current turn delivered a terminal event'
        : 'Session event loop stopped unexpectedly without a terminal event',
        { reason: 'session_event_loop_crashed' }, { sessionInstanceId: 'old', sessionTurnGeneration: 1 });
      expect(h.coordinator.isAutoResumePending('worker')).toBe(false);
      expect(h.sendToAgent).not.toHaveBeenCalled();
    },
  );

  // 2026-11-24: a Worker's direct Lead assignment hit "You've hit your 5-hour limit"
  // and its error banner offered neither Retry nor Continue: the explicit error
  // dropped the direct receipt, so the projection had no retry text and
  // errorCanContinue=false (Desktop and Mobile both gate the button on it).
  // The failure still keeps no replayable record and no usage-limit wait.
  it.each([
    ['direct assignment', true],
    ['stopped assignment', false],
    ['turn without a receipt', false],
  ] as const)('offers manual Continue after an explicit Worker failure: %s', async (boundary, expected) => {
    const h = createHarness();
    const runtime = { instanceId: 'worker-runtime' };
    h.setTurnSessionIdentity(runtime);
    h.setTurnGeneration(1);
    const item = makeItem('assignment', 'write the third draft');
    item.createOpts.orcaRole = 'worker';
    if (boundary !== 'turn without a receipt') {
      h.coordinator.rememberDirectWorkerInput(runtime, 1, item, h.coordinator.getInputAbortSignal('worker'));
    }
    if (boundary === 'stopped assignment') h.coordinator.stop('worker');
    const meta = { sessionInstanceId: runtime.instanceId, sessionTurnGeneration: 1 };
    h.coordinator.onTurnEvent('worker', 'error', "You've hit your 5-hour limit · resets 2:10pm (Pacific/Auckland)",
      { sdkError: 'rate_limit', usageLimit: true, usageResetAt: 5_000_000 }, meta);
    h.coordinator.onTurnEvent('worker', 'done', undefined, undefined, meta);
    await flush();

    const projection = h.coordinator.getProjection('worker');
    expect(projection.error).toContain('5-hour limit');
    expect(projection.errorCanContinue === true).toBe(expected);
    expect(projection.errorRetryText).toBeNull();
    expect(projection.usageLimitWait ?? null).toBeNull();
    expect(h.onUsageLimitedTurnError).not.toHaveBeenCalled();
    expect(h.sendToAgent).not.toHaveBeenCalled();
  });

  it('promotes a direct Worker overload into the local account-pool recovery path', async () => {
    const workerInputs = new WeakSet<object>();
    const item = makeItem('assignment', 'write the third draft');
    item.createOpts.orcaRole = 'worker';
    workerInputs.add(item.createOpts);
    const h = createHarness({
      workerInputs,
      providerGroupSwitchCandidate: () => 'overload',
    });
    const runtime = { instanceId: 'worker-runtime' };
    h.setTurnSessionIdentity(runtime);
    h.setTurnGeneration(1);
    h.coordinator.rememberDirectWorkerInput(runtime, 1, item, h.coordinator.getInputAbortSignal('worker'));
    h.coordinator.onTurnEvent('worker', 'error', 'Selected model is at capacity',
      { reason: 'upstream-overload', errorStatus: 529 },
      { sessionInstanceId: runtime.instanceId, sessionTurnGeneration: 1 });
    await flush();
    expect(h.onUsageLimitedTurnError).toHaveBeenCalledOnce();
    expect(h.coordinator.getProjection('worker')).toMatchObject({
      error: null,
      autoResumePending: { groupSwitchPending: { cause: 'overload' } },
      recovery: { kind: 'active-turn' },
    });
  });

  // Regression: direct Lead->Worker assignments previously only promoted exact
  // stream-EOF and local-mixed-pool failures, dropping normal disconnect retries,
  // smart-routing failover, and cross-computer provider-group switches.
  it.each([
    ['network 502', 'HTTP 502 Bad Gateway', { errorStatus: 502 }, false, 'apply direct fix'],
    ['SSE truncation', 'API Error: Connection closed mid-response.', { sdkError: 'server_error' }, true, CONTINUE_AFTER_ERROR_PROMPT],
    ['reconnect stalled', 'Model connection has been retrying for 120s without making progress.', { reason: 'codex_reconnect_stalled' }, false, 'The model connection stalled during reconnection'],
    ['upstream overload', 'Selected model is at capacity', { reason: 'upstream-overload', errorStatus: 529 }, true, CONTINUE_AFTER_ERROR_PROMPT],
  ] as const)(
    'auto-resumes a direct Worker assignment after %s',
    async (_label, errorMessage, signals, hasProgress, expectedText) => {
      vi.useFakeTimers();
      try {
        const workerInputs = new WeakSet<object>();
        const h = createHarness({ workerInputs });
        wireHostReportRecovery(h, workerInputs);
        h.setHasAssistantProgressAfter(async () => hasProgress);
        const runtime = { instanceId: 'worker-direct' };
        h.setTurnSessionIdentity(runtime);
        h.setTurnGeneration(1);
        const item = makeItem('direct-assignment', 'apply direct fix');
        item.createOpts.orcaRole = 'worker';
        workerInputs.add(item.createOpts);
        h.coordinator.rememberDirectWorkerInput(runtime, 1, item, h.coordinator.getInputAbortSignal('worker'));
        h.coordinator.onTurnEvent('worker', 'error', errorMessage, signals,
          { sessionInstanceId: runtime.instanceId, sessionTurnGeneration: 1 });
        expect(h.coordinator.isAutoResumePending('worker')).toBe(true);
        expect(h.coordinator.getProjection('worker').error).toBeNull();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(h.sendToAgent).toHaveBeenCalledOnce();
        expect(JSON.stringify(h.sendToAgent.mock.calls[0]?.[1])).toContain(expectedText);
      } finally { vi.useRealTimers(); }
    },
  );

  it('auto-switches a direct Worker assignment bound to smart routing and supports provider-group failover', async () => {
    vi.useFakeTimers();
    try {
      const workerInputs = new WeakSet<object>();
      const h = createHarness({ workerInputs });
      const { modelGroupInputs, runtimeFallback } = wireHostReportRecovery(h, workerInputs);
      runtimeFallback.mockResolvedValueOnce({ session: null, outcome: 'switched', sourceSwitch: { from: 'A', to: 'B' } });
      h.setHasAssistantProgressAfter(async () => true);
      const runtime = { instanceId: 'worker-group' };
      h.setTurnSessionIdentity(runtime);
      h.setTurnGeneration(1);
      const item = makeItem('direct-routed', 'implement feature');
      item.createOpts.orcaRole = 'worker';
      workerInputs.add(item.createOpts);
      modelGroupInputs.set(item.createOpts, 'enabled');
      h.coordinator.rememberDirectWorkerInput(runtime, 1, item, h.coordinator.getInputAbortSignal('worker'));
      h.coordinator.onTurnEvent('worker', 'error', 'usage limit reached',
        { sdkError: 'rate_limit', usageLimit: true },
        { sessionInstanceId: runtime.instanceId, sessionTurnGeneration: 1 });
      expect(h.coordinator.isAutoResumePending('worker')).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runtimeFallback).toHaveBeenCalledOnce();
      expect(h.sendToAgent).toHaveBeenCalledOnce();

      const pgWorkerInputs = new WeakSet<object>();
      const pgHarness = createHarness({
        workerInputs: pgWorkerInputs,
        providerGroupSwitchCandidate: () => 'usage-limit',
      });
      const pgItem = makeItem('direct-pg', 'run cross-computer pool task');
      pgItem.createOpts.orcaRole = 'worker';
      pgWorkerInputs.add(pgItem.createOpts);
      const pgRuntime = { instanceId: 'worker-pg' };
      pgHarness.setTurnSessionIdentity(pgRuntime);
      pgHarness.setTurnGeneration(1);
      pgHarness.coordinator.rememberDirectWorkerInput(pgRuntime, 1, pgItem, pgHarness.coordinator.getInputAbortSignal('worker-pg'));
      pgHarness.coordinator.onTurnEvent('worker-pg', 'error', 'account quota exceeded',
        { usageLimit: true }, { sessionInstanceId: pgRuntime.instanceId, sessionTurnGeneration: 1 });
      await flush();
      expect(pgHarness.onUsageLimitedTurnError).toHaveBeenCalledOnce();
      expect(pgHarness.coordinator.getProjection('worker-pg')).toMatchObject({
        error: null,
        autoResumePending: { groupSwitchPending: { cause: 'usage-limit' } },
      });
    } finally { vi.useRealTimers(); }
  });

  it('recovers a pending-steer direct Worker turn after a transient network error before steer persistence finishes', async () => {
    vi.useFakeTimers();
    try {
      const workerInputs = new WeakSet<object>();
      const h = createHarness({ workerInputs });
      wireHostReportRecovery(h, workerInputs);
      h.setHasAssistantProgressAfter(async () => true);
      const runtime = { instanceId: 'worker-steer' };
      h.setTurnSessionIdentity(runtime);
      h.setTurnGeneration(1);
      h.setRunning(true);
      const assignment = makeItem('assignment-steer', 'implement parser');
      assignment.createOpts.orcaRole = 'worker';
      workerInputs.add(assignment.createOpts);
      h.coordinator.rememberDirectWorkerInput(runtime, 1, assignment, h.coordinator.getInputAbortSignal('worker'));
      const savingSteer = deferred<void>();
      const releaseSteer = deferred<void>();
      mocks.createMessage.mockImplementationOnce(async () => {
        savingSteer.resolve();
        await releaseSteer.promise;
        return {};
      });
      const steer = makeItem('steer-mid-turn', 'also handle empty input');
      const steerPromise = h.coordinator.steerControlInput('worker', { item: steer }, { session: runtime, turnGeneration: 1 });
      await savingSteer.promise;
      h.setRunning(false);
      h.coordinator.onTurnEvent('worker', 'error', 'HTTP 502 Bad Gateway', { errorStatus: 502 },
        { sessionInstanceId: runtime.instanceId, sessionTurnGeneration: 1 });
      expect(h.coordinator.isAutoResumePending('worker')).toBe(true);
      releaseSteer.resolve();
      await steerPromise;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.sendToAgent).toHaveBeenCalledOnce();
      expect(JSON.stringify(h.sendToAgent.mock.calls[0]?.[1])).toContain(CONTINUE_AFTER_ERROR_PROMPT);
    } finally { vi.useRealTimers(); }
  });

  // Unit regression: the real coordinator must give a remote Bot Schedule quota
  // terminal to its wait owner before candidate fallback can switch suppliers.
  it('hands scheduled companion quota failure to waiting instead of candidate fallback', async () => {
    const h = createHarness();
    const recovery = wireHostReportRecovery(h);
    const item = makeItem('daily', 'continue daily work', {
      origin: { kind: 'scheduler', scheduleId: 'daily', scheduleName: 'Daily', runId: 'run' },
    });
    recovery.botFallbackInputs.add(item.createOpts);
    recovery.scheduledQuotaInputs.add(item.createOpts);
    h.coordinator.enqueue('bot', item);
    await flush(); h.setRunning(false);
    h.coordinator.onTurnEvent('bot', 'error', 'usage limit', { usageLimit: true, usageResetAt: 5_000_000 });
    h.coordinator.onTurnEvent('bot', 'done');
    expect(h.onUsageLimitedTurnError).toHaveBeenCalledOnce();
    expect(h.coordinator.getProjection('bot').autoResumePending).toBeUndefined();
    expect(recovery.runtimeFallback).not.toHaveBeenCalled();
    expect(h.coordinator.scheduledQuotaOrigin('bot')).toEqual(item.origin);
  });

  it('retries the same Bot report without eager fallback and stops at its existing budget', async () => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const recovery = wireHostReportRecovery(h);
      const item = report();
      recovery.botFallbackInputs.add(item.createOpts);
      // A configured cross-harness fallback may allocate before the queue's checkpoint.
      recovery.runtimeFallback.mockImplementation(async () => { throw new Error('fallback allocation outcome unknown'); });
      const failure = '[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_relay] [SHARED_TASK_STAGE_owner]';
      h.sendToAgent.mockImplementation(failedBootstrap(failure));
      await h.coordinator.ensureQueueRestored('lead');
      h.coordinator.enqueue('lead', item);
      await flush();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(recovery.runtimeFallback).not.toHaveBeenCalled();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1 + INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS);
      expect(new Set(h.sendToAgent.mock.calls.map(call => call[3].persistUserMessage?.clientId))).toEqual(new Set(['report-1']));
      expect(h.coordinator.getProjection('lead').autoResumePending).toBeUndefined();
      expect(h.coordinator.getProjection('lead')).toMatchObject({ error: expect.stringContaining(failure),
        recovery: { kind: 'queue-head', clientId: 'report-1' } });
    } finally { vi.useRealTimers(); }
  });

  // #9346: the single-report test missed an automatic tail cancelling the head's
  // host retry. Unit: durable enqueue A, failed cold start, then Worker report B;
  // the real host timer must still send A and B once each, in FIFO order.
  it.each(['fresh', 'restored', 'completed'])('delivers subsequent Worker reports across recovery (%s)', async mode => {
    vi.useFakeTimers();
    try {
      const h = createHarness({ awaitQueuePersistence: async () => {}, canRestoreOrcaReport: async () => true });
      wireHostReportRecovery(h);
      h.sendToAgent.mockImplementationOnce(failedBootstrap(
        '[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_relay] [SHARED_TASK_STAGE_owner]',
      ));
      if (mode !== 'fresh') {
        h.setLoadQueueSnapshot(async () => [report()]);
        await h.coordinator.ensureQueueRestored('lead');
      } else await h.coordinator.enqueueDurably('lead', report());
      await vi.advanceTimersByTimeAsync(0);
      expect(h.coordinator.isAutoResumePending('lead')).toBe(true);
      const enqueueNext = () => h.coordinator.enqueueDurably('lead', { ...report(), clientId: 'report-2',
        origin: { kind: 'orca', senderLabel: 'second reviewer', senderSessionId: 'worker-session-2' },
        orcaReportDelivery: { workerId: 'worker-2' },
      });
      if (mode !== 'completed') await enqueueNext();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(h.sendToAgent.mock.calls.map(call => call[3].persistUserMessage?.clientId))
        .toEqual(['report-1', 'report-1']);
      h.setRunning(false);
      h.coordinator.onTurnEvent('lead', 'done');
      await flush();
      if (mode === 'completed') await enqueueNext();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sendToAgent.mock.calls.map(call => call[3].persistUserMessage?.clientId))
        .toEqual(['report-1', 'report-1', 'report-2']);
      expect(h.onUserMessagePersisted.mock.calls.map(call => call[1].clientId))
        .toEqual(['report-1', 'report-2']);
    } finally { vi.useRealTimers(); }
  });

  // A new report's restore eligibility must not release ordinary inputs or a
  // Stop. Isolate B in the second snapshot so a blocked A cannot mask a replay.
  it.each(['ordinary', 'stop', 'restart-stop'] as const)('keeps a new report behind the %s pause boundary', async mode => {
    const h = createHarness({ awaitQueuePersistence: async () => {}, canRestoreOrcaReport: async () => true });
    h.setLoadQueueSnapshot(async () => [makeItem('owner', 'Owner input')]);
    await h.coordinator.ensureQueueRestored('lead');
    if (mode !== 'ordinary') h.coordinator.stop('lead', {
      keepQueue: true, pauseQueue: true, resumeOnUserInput: mode === 'restart-stop',
    });
    await h.coordinator.enqueueDurably('lead', report());
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    if (mode === 'ordinary') {
      h.coordinator.remove('lead', 'owner');
      await flush();
      expect(h.sendToAgent.mock.calls.map(call => call[3].persistUserMessage?.clientId)).toEqual(['report-1']);
    } else {
      const restarted = createHarness({ canRestoreOrcaReport: async () => true });
      restarted.setLoadQueueSnapshot(async () => h.persistQueueSnapshot.mock.calls.at(-1)![1]
        .filter(item => item.clientId === 'report-1'));
      await restarted.coordinator.ensureQueueRestored('lead');
      await flush();
      expect(restarted.sendToAgent).not.toHaveBeenCalled();
      restarted.coordinator.resume('lead');
      await flush();
      expect(restarted.sendToAgent).toHaveBeenCalledOnce();
    }
  });

  // #9346 P1: prior Stop tests already had a queue. Unit: stop an empty Lead,
  // let its old turn settle, then deliver a report; only explicit resume may send it.
  it.each([false, true])('holds late reports after an empty-queue Stop (pauseQueue=%s)', async pauseQueue => {
    const h = createHarness({ awaitQueuePersistence: async () => {}, canRestoreOrcaReport: async () => true });
    await h.coordinator.ensureQueueRestored('lead');
    h.setRunning(true);
    h.coordinator.stop('lead', { keepQueue: true, pauseQueue });
    h.setRunning(false);
    h.coordinator.wakeSession('lead', 'stopped-turn-settled');
    await flush();
    await h.coordinator.enqueueDurably('lead', report());
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(h.coordinator.getProjection('lead')).toMatchObject({ queuePaused: true,
      pendingQueue: [expect.objectContaining({ clientId: 'report-1' })] });
    h.coordinator.resume('lead');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledOnce();
  });

  // #9346 / review 4534832924, unit: execute the real INPUT_STOP handler as
  // the first cold operation. Earlier empty-Stop cases restored the queue first.
  // An active Lead with no snapshot must cancel immediately, wait for its Stop
  // write before acknowledging, and still block a report after reconstruction.
  it.each([false, true])('persists a first cold INPUT_STOP before acknowledging it (preserve=%s)', async preserve => {
    const read = deferred<AgentInputQueuedMessage[]>(), write = deferred<void>();
    const h = createHarness({ awaitQueuePersistence: async () => {}, canRestoreOrcaReport: async () => true });
    h.setRunning(true);
    h.setLoadQueueSnapshot(() => read.promise);
    const stop = createInputStopHarness(h, { awaitQueuePersistence: () => write.promise });
    let acknowledged = false;
    const stopping = stop('lead', preserve ? { keepQueue: true, pauseQueue: true } : undefined)
      .then(value => { acknowledged = true; return value; });
    await flush();
    expect(h.abortSession).toHaveBeenCalledOnce();
    expect(acknowledged).toBe(false);
    expect(h.persistQueueSnapshot).not.toHaveBeenCalled();
    read.resolve([]);
    await flush();
    expect(h.persistQueueSnapshot).toHaveBeenLastCalledWith('lead', [], true);
    expect(acknowledged).toBe(false);
    write.resolve();
    expect((await stopping).queuePaused).toBe(false);
    const saved = h.persistQueueSnapshot.mock.calls.at(-1)!;
    const restarted = createHarness({ awaitQueuePersistence: async () => {}, canRestoreOrcaReport: async () => true });
    restarted.setLoadQueueSnapshot(async () => ({ items: saved[1], orcaReportsStopped: saved[2] === true }));
    await restarted.coordinator.enqueueDurably('lead', report());
    await flush();
    expect(restarted.sendToAgent).not.toHaveBeenCalled();
    restarted.coordinator.resume('lead');
    await flush();
    expect(restarted.sendToAgent).toHaveBeenCalledOnce();
  });

  it.each(['loading', 'revalidating'] as const)('merges cold queued inputs safely when INPUT_STOP races %s', async stage => {
    const read = deferred<AgentInputQueuedMessage[]>(), permission = deferred<boolean>();
    const h = createHarness({ canRestoreOrcaReport: () => permission.promise });
    const old = [makeItem('owner-before-restart', 'Queued owner input'), report()];
    h.setLoadQueueSnapshot(() => read.promise);
    h.setRunning(true);
    const restoring = h.coordinator.ensureQueueRestored('lead');
    if (stage === 'revalidating') { read.resolve(old); await flush(); }
    const stopping = createInputStopHarness(h)('lead', { keepQueue: true, pauseQueue: true });
    await flush();
    expect(h.abortSession).toHaveBeenCalledOnce();
    expect(h.persistQueueSnapshot).not.toHaveBeenCalled();
    if (stage === 'loading') read.resolve(old);
    permission.resolve(true);
    await Promise.all([restoring, stopping]);
    h.setRunning(false);
    h.coordinator.wakeSession('lead', 'stopped-turn-settled');
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(h.coordinator.getProjection('lead')).toMatchObject({ queuePaused: true,
      pendingQueue: [expect.objectContaining({ clientId: 'owner-before-restart' }), expect.objectContaining({ clientId: 'report-1' })] });
    expect(h.persistQueueSnapshot.mock.calls.at(-1)![1].map(item => item.clientId))
      .toEqual(['owner-before-restart', 'report-1']);
    expect(h.persistQueueSnapshot.mock.calls.at(-1)![2]).toBe(true);
    // A cold explicit Stop must have the same pause kind as a warm Stop.
    // Exercise the actual remote Desktop / phone enqueue adapter after it.
    await createInputEnqueueHarness(h.coordinator, { mobile: stage === 'revalidating' })
      .enqueue({}, 'lead', makeItem('owner-after-stop', 'New owner input'));
    await flush();
    expect(h.coordinator.getProjection('lead').queuePaused).toBe(true);
    expect(h.sendToAgent).not.toHaveBeenCalled();
    h.coordinator.resume('lead');
    await flush();
    expect(h.sendToAgent.mock.calls[0]![3].persistUserMessage?.clientId).toBe('owner-before-restart');
  });

  it.each(['read', 'write'] as const)('does not acknowledge a cold INPUT_STOP after a snapshot %s failure', async stage => {
    const h = createHarness();
    h.setRunning(true);
    if (stage === 'read') h.setLoadQueueSnapshot(async () => { throw new Error('snapshot unavailable'); });
    const stop = createInputStopHarness(h, {
      awaitQueuePersistence: async () => { if (stage === 'write') throw new Error('snapshot unavailable'); },
    });
    await expect(stop('lead')).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(h.abortSession).toHaveBeenCalledOnce();
    expect(h.coordinator.shouldQueueNewTurn('lead', true)).toBe(true);
    if (stage === 'read') expect(h.persistQueueSnapshot).not.toHaveBeenCalled();
  });

  // The production snapshot loader can restore a saved quota wait. A Stop
  // during its async validation must not install that old recovery or timer.
  it.each(['active-turn', 'queue-head'] as const)('does not reinstall a saved %s quota wait during cold INPUT_STOP', async kind => {
    const h = createHarness();
    const snapshot = { kind, item: makeItem('old-quota', 'Old quota input'), error: 'weekly limit' };
    let token: number | null = null;
    h.setLoadQueueSnapshot(async () => {
      token = h.coordinator.restoreUsageLimitRecovery('lead', snapshot, h.coordinator.getGeneration('lead'));
      return [];
    });
    await createInputStopHarness(h)('lead');
    expect(token).toBeNull();
    expect(h.coordinator.getProjection('lead')).toMatchObject({ recovery: null, error: null, pendingQueue: [] });
    expect(h.sendToAgent).not.toHaveBeenCalled();
  });

  it('waits for saved quota cancellation and rejects a failed cancellation before cold INPUT_STOP acknowledgement', async () => {
    const h = createHarness(), cancellation = deferred<boolean>();
    const cancelQuotaWait = vi.fn(() => cancellation.promise);
    const options = { savedQuotaWait: { id: 'old-wait', sessionId: 'lead' }, cancelQuotaWait };
    const stopping = createInputStopHarness(h, options)('lead');
    const outcome = stopping.then(value => ({ value }), error => ({ error }));
    let acknowledged = false;
    void stopping.then(() => { acknowledged = true; }, () => {});
    await flush();
    expect(h.abortSession).toHaveBeenCalledOnce();
    expect(cancelQuotaWait).toHaveBeenCalledWith('lead', 'old-wait');
    expect(acknowledged).toBe(false);
    cancellation.reject(new Error('quota cancellation unavailable'));
    expect(await outcome).toMatchObject({ error: { code: 'INTERNAL' } });
    await createInputStopHarness(h, { ...options, cancelQuotaWait: async () => true })('lead');
    expect(h.persistQueueSnapshot).toHaveBeenLastCalledWith('lead', [], true);
  });

  // Stop must prove the old quota ledger is empty, rather than treating an
  // unreadable file's UI defaults as durable absence.
  it('rejects cold INPUT_STOP when the saved quota ledger is unreadable', async () => {
    const h = createHarness();
    await expect(createInputStopHarness(h, { quotaReadError: new Error('ledger unavailable') })('lead'))
      .rejects.toMatchObject({ code: 'INTERNAL' });
    expect(h.abortSession).toHaveBeenCalledOnce();
    expect(h.persistQueueSnapshot).not.toHaveBeenCalled();
  });

  // The real host restore validates asynchronously: Stop deletes the old id,
  // then a deliberate Resume must not make that cancelled record current again.
  it('does not revive a cancelled quota record after cold INPUT_STOP and Resume', async () => {
    const h = createHarness(), validation = deferred<boolean>();
    const record = { id: 'old-wait', sessionId: 'lead', resumeAt: 9_000_000, attempts: 1,
      savedAt: 1_000, route: 'route', kind: 'queue-head' as const,
      item: makeItem('old-quota', 'Old quota input'), error: 'weekly limit' };
    let records = [record];
    const restoring = createSavedQuotaRestoreHarness(h.coordinator, {
      readAll: () => records, validate: () => validation.promise,
    })('lead');
    await flush();
    await createInputStopHarness(h, { savedQuotaWait: record,
      cancelQuotaWait: async () => { records = []; return true; } })('lead');
    h.coordinator.resume('lead');
    validation.resolve(true);
    await restoring;
    expect(h.coordinator.getProjection('lead')).toMatchObject({ error: null, recovery: null, pendingQueue: [] });
    expect(h.sendToAgent).not.toHaveBeenCalled();
  });

  // A late control report must not bypass Stop through the running-turn path.
  it.each(['ack', 'persistence'])('preserves a newer Stop when a previous user steer completes after %s', async stage => {
    const h = createHarness({ awaitQueuePersistence: async () => {}, canRestoreOrcaReport: async () => true });
    await h.coordinator.ensureQueueRestored('lead');
    h.setAgentKind('codex');
    h.coordinator.enqueue('lead', makeItem('active-owner-turn', 'active owner turn'));
    await flush();
    h.sendToAgent.mockClear();
    const ack = deferred<void>();
    if (stage === 'ack') h.steerToAgent.mockImplementationOnce(() => ack.promise);
    else mocks.createMessage.mockImplementationOnce(async () => { await ack.promise; return {}; });
    const sending = h.coordinator.steer('lead', makeItem('owner-steer', 'owner steer'), { touchUserSend: true });
    await flush();
    expect(h.steerToAgent).toHaveBeenCalledOnce();
    h.coordinator.stop('lead');
    ack.resolve();
    await sending;
    h.setRunning(false);
    await flush();
    await h.coordinator.enqueueDurably('lead', report());
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(h.coordinator.shouldQueueNewTurn('lead', true)).toBe(true);
  });

  it('retains an uncertain control report across restart without replay', async () => {
    const h = createHarness({ awaitQueuePersistence: async () => {}, canRestoreOrcaReport: async () => true });
    await h.coordinator.ensureQueueRestored('lead');
    h.setRunning(true);
    h.steerToAgent.mockRejectedValueOnce(new Error('did not acknowledge within budget'));
    const outcome = await h.coordinator.steerControlInput('lead', { item: report() }, {
      session: h.getTurnSessionIdentity(), turnGeneration: 0,
    });
    expect(outcome).toBe('queued');
    const saved = JSON.parse(JSON.stringify(h.persistQueueSnapshot.mock.calls.at(-1)![1]));
    const restarted = createHarness({ awaitQueuePersistence: async () => {}, canRestoreOrcaReport: async () => true });
    restarted.setLoadQueueSnapshot(async () => saved);
    await restarted.coordinator.ensureQueueRestored('lead');
    await flush();
    expect(restarted.sendToAgent).not.toHaveBeenCalled();
    expect(restarted.coordinator.getProjection('lead').pendingQueue).toHaveLength(1);
  });

  it('does not acknowledge an uncertain report until its paused snapshot is durable', async () => {
    const checkpoint = deferred<void>();
    const write = vi.fn(async () => {}).mockImplementationOnce(() => checkpoint.promise).mockRejectedValueOnce(new Error('snapshot unavailable'));
    const h = createHarness({ awaitQueuePersistence: write });
    await h.coordinator.ensureQueueRestored('lead');
    h.setRunning(true);
    h.steerToAgent.mockRejectedValueOnce(new Error('delivery uncertain'));
    const sending = h.coordinator.steerControlInput('lead', { item: report() }, {
      session: h.getTurnSessionIdentity(), turnGeneration: 0,
    });
    await flush();
    expect(h.steerToAgent).not.toHaveBeenCalled();
    expect(h.persistQueueSnapshot.mock.calls.at(-1)![1]).toEqual([
      expect.objectContaining({ clientId: 'report-1', orcaReportDelivery: expect.objectContaining({ recoveryBlocked: true }) }),
    ]);
    checkpoint.resolve();
    await expect(sending).rejects.toThrow('snapshot unavailable');
    expect(h.steerToAgent).toHaveBeenCalledOnce();
    expect(h.coordinator.getProjection('lead').pendingQueue).toHaveLength(1);
    expect(h.persistQueueSnapshot.mock.calls.at(-1)![1][0].orcaReportDelivery?.recoveryBlocked).toBe(true);
  });

  it('keeps a late control report behind the empty Stop after abort settles', async () => {
    const h = createHarness({ awaitQueuePersistence: async () => {} });
    await h.coordinator.ensureQueueRestored('lead');
    h.coordinator.stop('lead');
    await flush();
    h.setRunning(true);
    const expected = { session: h.getTurnSessionIdentity(), turnGeneration: 0 };
    expect(await h.coordinator.steerControlInput('lead', { item: report() }, expected)).toBe('not-attempted');
    expect(h.steerToAgent).not.toHaveBeenCalled();
    h.coordinator.resume('lead');
    expect(await h.coordinator.steerControlInput('lead', { item: report() }, expected)).toBe('steered');
    expect(h.steerToAgent).toHaveBeenCalledOnce();
  });

  // The empty Stop snapshot must survive before any report exists. Rebuild only
  // from persisted state, then verify explicit resume/input and later reports.
  it.each(['resume', 'input'] as const)('restores an empty Stop until explicit %s', async action => {
    const h = createHarness();
    await h.coordinator.ensureQueueRestored('lead');
    h.coordinator.stop('lead');
    await flush();
    const saved = h.persistQueueSnapshot.mock.calls.at(-1)!;
    expect(saved[1]).toEqual([]);
    expect(saved[2]).toBe(true);
    const restarted = createHarness({ awaitQueuePersistence: async () => {}, canRestoreOrcaReport: async () => true });
    restarted.setLoadQueueSnapshot(async () => JSON.parse(JSON.stringify({ items: saved[1], orcaReportsStopped: saved[2] })));
    await restarted.coordinator.ensureQueueRestored('lead');
    expect(restarted.coordinator.shouldQueueNewTurn('lead', true)).toBe(true);
    expect(restarted.coordinator.shouldQueueNewTurn('lead')).toBe(false);
    await restarted.coordinator.enqueueDurably('lead', report());
    await flush();
    expect(restarted.sendToAgent).not.toHaveBeenCalled();
    if (action === 'resume') restarted.coordinator.resume('lead');
    else restarted.coordinator.enqueue('lead', makeItem('owner', 'Continue'), { resumeRestorePausedQueue: true });
    await flush();
    expect(restarted.sendToAgent.mock.calls[0]![3].persistUserMessage?.clientId).toBe('report-1');
    restarted.setRunning(false);
    restarted.coordinator.onTurnEvent('lead', 'done');
    await flush();
    if (action === 'input') {
      restarted.setRunning(false);
      restarted.coordinator.onTurnEvent('lead', 'done');
      await flush();
    }
    await restarted.coordinator.enqueueDurably('lead', { ...report(), clientId: 'report-2' });
    await flush();
    expect(restarted.sendToAgent.mock.calls.at(-1)![3].persistUserMessage?.clientId).toBe('report-2');
    expect(restarted.persistQueueSnapshot.mock.calls.at(-1)![2]).not.toBe(true);
  });

  // Idle rewind uses a pause entry rather than Stop; both the old report and
  // a later arrival must retain that explicit pause across process recovery.
  it.each([false, true])('keeps reports paused after an idle rewind and restart (initiallyEmpty=%s)', async initiallyEmpty => {
    const h = createHarness({ awaitQueuePersistence: async () => {}, canRestoreOrcaReport: async () => true });
    h.setLoadQueueSnapshot(async () => initiallyEmpty ? [] : [makeItem('owner', 'Owner input'), report()]);
    await h.coordinator.ensureQueueRestored('lead');
    h.coordinator.setInteractionLock('lead', 'session-rewind', true, { preserveOnStop: true });
    h.coordinator.pausePendingQueueForRewind('lead');
    await h.coordinator.enqueueDurably('lead', { ...report(), clientId: 'report-2' });
    const saved = h.persistQueueSnapshot.mock.calls.at(-1)![1];
    for (const clientId of initiallyEmpty ? ['report-2'] : ['report-1', 'report-2']) {
      const restarted = createHarness({ canRestoreOrcaReport: async () => true });
      restarted.setLoadQueueSnapshot(async () => saved.filter(item => item.clientId === clientId));
      await restarted.coordinator.ensureQueueRestored('lead');
      await flush();
      expect(restarted.sendToAgent).not.toHaveBeenCalled();
      restarted.coordinator.resume('lead');
      await flush();
      expect(restarted.sendToAgent).toHaveBeenCalledOnce();
    }
  });

  // #9346 P1, db: a failed snapshot INSERT published a cancellation tombstone
  // and retired an unacknowledged report. Exercise the real coordinator, Main
  // discard callback, SQLite receipt and runtime; user withdrawal stays terminal.
  it.each(['snapshot-failure', 'user-withdrawal', 'merged-replacement'] as const)('preserves report debt unless the user cancels: %s', async mode => {
    const sqlite = new Database(':memory:');
    sqlite.exec([
      'CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);',
      'CREATE TABLE messages (id TEXT, session_id TEXT, client_id TEXT, role TEXT, content TEXT, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, rewind_at INTEGER, created_at INTEGER, UNIQUE(session_id, client_id));',
      'CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER);',
    ].join('\n'));
    const db = { drizzle: drizzle(sqlite) } as unknown as DbClient;
    setCurrentDbClient(db, 'report-admission-test');
    const saveReport = vi.fn(async () => {});
    const settled = vi.fn(async (commit: (markWorkerDone: boolean) => Promise<unknown>) => { await commit(true); });
    const runtime = createOrcaRemoteWorkerRuntime({
      notifyBlockedInput: vi.fn(),
      createReportId: () => 'failed-report',
      readLeadReportReceipt: async (sid, id) => (await readInputDeliveryReceipts(sid, [id]))[0].state,
      captureReportedTurn: () => settled,
      invoke: async () => { throw new Error('execution device offline'); },
      deviceName: () => 'test device', saveReport, onTurnStarted: async () => {},
      captureTurnEnded: () => async () => true, onWorkerStateChanged: () => {},
      now: () => 1, setTimeout: () => 0, clearTimeout: () => {}, log: mocks.logger,
    });
    const admissionFailure = deferred<void>(), releaseAdmission = deferred<void>();
    const h = createHarness({ awaitQueuePersistence: async sid => {
      try { await awaitAgentInputQueueSnapshotPersistence(sid); }
      catch (error) {
        if (mode === 'merged-replacement') { admissionFailure.resolve(); await releaseAdmission.promise; }
        throw error;
      }
    } });
    h.persistQueueSnapshot.mockImplementation(saveAgentInputQueueSnapshot);
    const discardedCallback = vi.fn();
    const bindings = {
      settleTaskActionInput: async () => {}, notePluginTaskLifecycle: () => {},
      saveCancelledInputDelivery, log: mocks.logger, welcomeDispatchReceipts: { settle: vi.fn() },
      rollbackAgentIslandUserPrompt: () => {}, discardQueuedAttachmentOwnership: () => {},
      orcaInterAgentDispatcher: { discardQueuedOrcaInterAgentAcceptedCallback: discardedCallback },
      orcaTeamServiceForEvents: undefined, settleUndispatchedInterruptedAutoResume: () => {},
      finalizeUndispatchedClaimedRetry: () => {}, schedulerQueuedPromptDiscardWatchers: new Map(),
      schedulerQueuedPromptPreparations: new Map(),
    };
    try {
      const source = readFileSync(resolve(__dirname, '..', 'register.ts'), 'utf8');
      const start = source.indexOf('    onDiscardedQueuedMessage: (sessionId, item, opts) => {');
      const end = source.indexOf('    hasPendingCredentialSwitch: createDeferredRestartQueueGate(', start);
      if (start < 0 || end < start) throw new Error('Main discard callback unavailable');
      const callback = new Function(...Object.keys(bindings), transpileModule(
        'return ({' + source.slice(start, end) + '}).onDiscardedQueuedMessage;',
        { compilerOptions: { target: ScriptTarget.ES2022 } },
      ).outputText)(...Object.values(bindings));
      h.onDiscardedQueuedMessage.mockImplementation(callback);
      runtime.track({
        workerId: 'worker-1', teamId: 'team', leadSessionId: 'lead', proxySessionId: 'worker-session',
        deviceId: 'execution', remoteSessionId: 'remote-worker', lastBridgedMessageId: null,
        pendingReport: { clientIds: ['assignment'], baselineMessageId: null },
      });
      await h.coordinator.ensureQueueRestored('lead');
      h.coordinator.setExecutionPaused('lead', true);
      await awaitAgentInputQueueSnapshotPersistence('lead');
      if (mode === 'merged-replacement') {
        h.coordinator.enqueue('lead', report('accepted-report'));
        await awaitAgentInputQueueSnapshotPersistence('lead');
      }
      if (mode !== 'user-withdrawal') sqlite.exec(mode === 'merged-replacement'
        ? "CREATE TRIGGER fail_report BEFORE INSERT ON agent_input_queue_snapshots WHEN json_array_length(NEW.payload) = 2 AND json_extract(NEW.payload, '$[1].clientId') = 'failed-report' BEGIN SELECT RAISE(FAIL, 'snapshot unavailable'); END;"
        : "CREATE TRIGGER fail_report BEFORE INSERT ON agent_input_queue_snapshots WHEN NEW.payload <> '[]' BEGIN SELECT RAISE(FAIL, 'snapshot unavailable'); END;");
      const deliver = vi.fn(async (id: string) => {
        if (mode !== 'user-withdrawal') {
          const pending = h.coordinator.enqueueDurably('lead', report(id));
          const rejected = expect(pending).rejects.toThrow('snapshot unavailable');
          if (mode === 'merged-replacement') {
            // Delay only the failed admission reply; subsequent real SQLite
            // snapshots and the public Worker merge still complete normally.
            await admissionFailure.promise;
            h.coordinator.move('lead', id, 0);
            const reports = createOrcaWorkerReportQueue({
              getSessionQueueSnapshot: async () => ({
                pendingQueue: h.coordinator.getQueueControlSnapshot('lead').pendingQueue,
                consumingClientIds: [], isWorking: false, willQueue: true, queuePaused: true,
              }),
              ensureQueueRestored: async () => true,
              replaceQueuedMessage: (sid, cid, item) => h.coordinator.replaceQueuedMessage(sid, cid, item),
              removeQueuedMessage: (sid, cid) => { h.coordinator.remove(sid, cid); return true; },
              mergeQueuedMessages: (sid, ids, build) => h.coordinator.mergeQueuedMessagesAtomically(sid, ids, build).merged,
              resolveWorkerRole: async () => 'reviewer', reportWithdrawalStanding: () => 'other-assignment',
              adoptQueuedReport: () => {}, log: mocks.logger,
            });
            await expect(reports.merge({ workerId: 'worker-1', workerSessionId: 'worker-session', leadSessionId: 'lead',
              queuedMessageIds: [id, 'accepted-report'], message: 'merged reports stay owned',
            })).resolves.toMatchObject({ ok: true });
            await awaitAgentInputQueueSnapshotPersistence('lead');
            releaseAdmission.resolve();
          }
          await rejected;
        } else {
          await h.coordinator.enqueueDurably('lead', report(id));
          h.coordinator.remove('lead', id);
        }
        await awaitAgentInputQueueSnapshotPersistence('lead');
        return { isError: true };
      });
      await runtime.runReportDelivery('worker-session', ['assignment'], deliver, result => !result.isError);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      if (mode === 'merged-replacement') {
        const snapshot = await loadAgentInputQueueSnapshot('lead');
        expect(snapshot).toHaveLength(1);
        expect(snapshot[0]).toMatchObject({ clientId: 'failed-report', mergedDeliveryClientIds: ['accepted-report'] });
        expect(snapshot[0].persistedContent).toContain('merged reports stay owned');
        expect(h.coordinator.getProjection('lead').pendingQueue).toHaveLength(1);
        expect(await readInputDeliveryReceipts('lead', ['failed-report', 'accepted-report'])).toEqual([
          { clientId: 'failed-report', state: 'pending' }, { clientId: 'accepted-report', state: 'removed' },
        ]);
        expect(discardedCallback).toHaveBeenCalledExactlyOnceWith('accepted-report');
        expect(settled).toHaveBeenCalledOnce();
        return;
      }
      expect(h.coordinator.getProjection('lead').pendingQueue).toEqual([]);
      expect(discardedCallback).toHaveBeenCalledExactlyOnceWith('failed-report');
      expect(await readInputDeliveryReceipts('lead', ['failed-report'])).toEqual([
        { clientId: 'failed-report', state: mode === 'snapshot-failure' ? 'unknown' : 'removed' },
      ]);
      if (mode === 'snapshot-failure') {
        expect(sqlite.prepare('SELECT * FROM messages').all()).toEqual([]);
        expect(settled).not.toHaveBeenCalled();
        expect(saveReport).toHaveBeenLastCalledWith('worker-1', expect.objectContaining({
          clientIds: ['assignment'], delivery: expect.objectContaining({ clientId: 'failed-report' }),
        }));
        // Unknown admission stays fenced instead of automatically replaying it.
        await expect(runtime.runReportDelivery('worker-session', ['assignment'], deliver, result => !result.isError,
          { alreadyReported: { isError: false } })).rejects.toThrow('REPORT_DELIVERY_UNCONFIRMED');
        expect(deliver).toHaveBeenCalledOnce();
      } else {
        expect(settled).toHaveBeenCalledOnce();
        expect(saveReport).toHaveBeenLastCalledWith('worker-1', null, undefined, true);
      }
    } finally {
      releaseAdmission.resolve();
      await awaitAgentInputQueueSnapshotPersistence('lead').catch(() => {});
      runtime.stop();
      clearCurrentDbClient(db);
      sqlite.close();
    }
  });

  // A failed receipt for a duplicate cannot revoke the previously owned input.
  it('does not roll back an existing report when a duplicate receipt fails', async () => {
    const write = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('snapshot unavailable'));
    const h = createHarness({ awaitQueuePersistence: write });
    h.coordinator.setExecutionPaused('lead', true);
    await h.coordinator.enqueueDurably('lead', report());
    await expect(h.coordinator.enqueueDurably('lead', report())).rejects.toThrow('snapshot unavailable');
    expect(h.coordinator.getProjection('lead').pendingQueue).toHaveLength(1);
    expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
    expect(h.sendToAgent).not.toHaveBeenCalled();
  });

  it('does not dispatch a report before persistence or after a failed receipt', async () => {
    const write = deferred<void>();
    const h = createHarness({ awaitQueuePersistence: () => write.promise });
    const pending = h.coordinator.enqueueDurably('lead', report());
    const rejected = expect(pending).rejects.toThrow('disk unavailable');
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    write.reject(new Error('disk unavailable'));
    await rejected;
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(h.coordinator.getProjection('lead').pendingQueue).toEqual([]);
  });

  it('keeps ordinary Lead assignments accepted when best-effort snapshot persistence fails', async () => {
    const h = createHarness();
    await h.coordinator.ensureQueueRestored('worker');
    h.setRunning(true);
    h.persistQueueSnapshot.mockRejectedValueOnce(new Error('disk unavailable'));
    const source = readFileSync(resolve(__dirname, '..', 'register.ts'), 'utf8');
    const start = source.indexOf('    enqueueQueuedMessage: async');
    const end = source.indexOf('    reserveNextQueuedMessage:', start);
    const awaitWrite = vi.fn(async () => { throw new Error('disk unavailable'); });
    const enqueue = new Function('inputCoordinator', 'activeOwnerScopeKey', 'isAppSessionBoundaryPending',
      'awaitAgentInputQueueSnapshotPersistence', transpileModule(
        `return ({${source.slice(start, end)}}).enqueueQueuedMessage;`,
        { compilerOptions: { target: ScriptTarget.ES2022 } },
      ).outputText)(h.coordinator, () => 'owner', () => false, awaitWrite);
    await expect(enqueue('worker', makeItem('assignment', 'Review this change', {
      origin: { kind: 'orca', senderLabel: 'Lead', senderSessionId: 'lead' },
    }))).resolves.toBeUndefined();
    h.setRunning(false);
    h.coordinator.wakeSession('worker', 'idle');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(h.sendToAgent.mock.calls[0][3].persistUserMessage?.clientId).toBe('assignment');
  });

  it('acknowledges a retained report and releases its lock when Stop cancels another preparation', async () => {
    const write = deferred<void>(), prepare = deferred<string | undefined>();
    const h = createHarness({ awaitQueuePersistence: () => write.promise });
    await h.coordinator.ensureQueueRestored('lead');
    h.getSdkSessionId.mockReturnValueOnce(prepare.promise);
    h.coordinator.enqueue('lead', makeItem('earlier', 'earlier input'));
    await flush();
    const pending = h.coordinator.enqueueDurably('lead', report());
    const accepted = expect(pending).resolves.toBeUndefined();
    await flush();
    h.coordinator.stop('lead', { keepQueue: true, pauseQueue: true });
    write.resolve();
    prepare.resolve(undefined);
    await accepted;
    await flush();
    expect(h.coordinator.getProjection('lead')).toMatchObject({ queueInteractionLocks: [], queuePaused: true });
    expect(h.sendToAgent).not.toHaveBeenCalled();
  });

  it('persists Stop while a saved report is still being revalidated', async () => {
    const permission = deferred<boolean>();
    const h = createHarness({ canRestoreOrcaReport: () => permission.promise });
    h.setLoadQueueSnapshot(async () => [report()]);
    const restoring = h.coordinator.ensureQueueRestored('lead');
    await flush();
    h.coordinator.stop('lead');
    permission.resolve(true);
    await restoring;
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    const saved = h.persistQueueSnapshot.mock.calls.at(-1)![1];
    const restarted = createHarness({ canRestoreOrcaReport: async () => true });
    restarted.setLoadQueueSnapshot(async () => saved);
    await restarted.coordinator.ensureQueueRestored('lead');
    await flush();
    expect(restarted.sendToAgent).not.toHaveBeenCalled();
  });


  // #9346 P1: revoking automatic recovery on an edit must be durable before
  // either send entry starts. Exercise real edit/drain/steer and snapshot
  // serialization; only the ordered storage completion is injected.
  function reportPersistenceHarness() {
    let committed: AgentInputQueuedMessage[] = [];
    let latestWrite = Promise.resolve();
    let checkpoint: Promise<void> | undefined;
    const h = createHarness({ awaitQueuePersistence: () => latestWrite });
    h.persistQueueSnapshot.mockImplementation((_id, items) => {
      const snapshot = JSON.parse(JSON.stringify(items)) as AgentInputQueuedMessage[];
      const pending = checkpoint;
      latestWrite = latestWrite.catch(() => {}).then(async () => {
        await pending;
        committed = snapshot;
      });
      return latestWrite;
    });
    return {
      h, saved: () => JSON.parse(JSON.stringify(committed)) as AgentInputQueuedMessage[],
      settled: () => latestWrite,
      hold: () => { const gate = deferred<void>(); checkpoint = gate.promise; return gate; },
    };
  }

  it('seals a singleton report edit before startup, including a failed write and explicit retry', async () => {
    const disk = reportPersistenceHarness(), { h } = disk;
    h.setRunning(true);
    await h.coordinator.enqueueDurably('lead', report());
    const failed = disk.hold(), startup = deferred<AgentInputSendResult>();
    let committed: ReturnType<typeof deferred<void>> | undefined;
    let retrying: Promise<unknown> | undefined;
    try {
      h.coordinator.updateText('lead', 'report-1', 'Owner-edited input');
      expect(h.coordinator.getProjection('lead').pendingQueue[0]).not.toHaveProperty('orcaReportDeliveryFence');
      h.setRunning(false);
      h.coordinator.wakeSession('lead', 'idle');
      await flush();
      expect(h.sendToAgent).not.toHaveBeenCalled();
      failed.reject(new Error('snapshot unavailable'));
      await disk.settled().catch(() => {});
      await flush();
      expect(h.sendToAgent).not.toHaveBeenCalled();
      expect(h.coordinator.getProjection('lead').pendingQueue).toHaveLength(1);
      expect(disk.saved()[0].orcaReportDelivery).toBeDefined();

      committed = disk.hold();
      h.sendToAgent.mockReturnValue(startup.promise);
      retrying = h.coordinator.retryLastError('lead');
      await flush();
      expect(h.sendToAgent).not.toHaveBeenCalled();
      committed.resolve();
      await retrying;
      await disk.settled();
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledOnce();
      const saved = disk.saved();
      expect(saved[0].orcaReportDelivery).toBeUndefined();
      expect(saved[0].text).toBe('Owner-edited input');
      const restarted = createHarness({ canRestoreOrcaReport: async () => true });
      restarted.setLoadQueueSnapshot(async () => saved);
      await restarted.coordinator.ensureQueueRestored('lead');
      await flush();
      expect(restarted.sendToAgent).not.toHaveBeenCalled();
      expect(restarted.coordinator.getProjection('lead').pendingQueue[0].text).toBe('Owner-edited input');
    } finally {
      failed.resolve();
      committed?.resolve();
      startup.resolve(sendSuccess());
      await retrying?.catch(() => {});
      await disk.settled().catch(() => {});
      await flush();
    }
  });

  it('seals an edited direct steer and retains it across restart before an uncertain acknowledgement', async () => {
    const source = reportPersistenceHarness();
    source.h.setRunning(true);
    await source.h.coordinator.enqueueDurably('lead', report());
    source.h.coordinator.updateText('lead', 'report-1', 'Owner-edited input');
    await source.settled();
    // The trusted row is produced by the real edit, not a forged fixture mark.
    const edited = source.saved()[0];
    const disk = reportPersistenceHarness(), { h } = disk;
    await h.coordinator.ensureQueueRestored('lead');
    h.setRunning(true);
    const checkpoint = disk.hold(), acknowledgement = deferred<void>();
    h.steerToAgent.mockReturnValue(acknowledgement.promise);
    const sending = h.coordinator.steerControlInput('lead', { item: edited }, {
      session: h.getTurnSessionIdentity(), turnGeneration: 0,
    });
    try {
      await flush();
      expect(h.steerToAgent).not.toHaveBeenCalled();
      expect(h.persistQueueSnapshot.mock.calls.at(-1)![1]).toEqual([
        expect.objectContaining({ clientId: 'report-1', text: 'Owner-edited input' }),
      ]);
      checkpoint.resolve();
      await disk.settled();
      await flush();
      expect(h.steerToAgent).toHaveBeenCalledOnce();
      const saved = disk.saved();
      expect(saved[0].orcaReportDelivery).toBeUndefined();
      const restarted = createHarness({ canRestoreOrcaReport: async () => true });
      restarted.setLoadQueueSnapshot(async () => saved);
      await restarted.coordinator.ensureQueueRestored('lead');
      await flush();
      expect(restarted.sendToAgent).not.toHaveBeenCalled();
      acknowledgement.reject(new Error('did not acknowledge within budget'));
      await expect(sending).resolves.toBe('queued');
      expect(h.coordinator.getProjection('lead').pendingQueue[0].text).toBe('Owner-edited input');
    } finally {
      checkpoint.resolve();
      acknowledgement.resolve();
      await sending.catch(() => {});
      await disk.settled().catch(() => {});
      await flush();
    }
  });

  it('persists an uncertain attempt before startup and does not replay it after a crash', async () => {
    const write = deferred<void>(), startup = deferred<AgentInputSendResult>();
    const h = createHarness({ awaitQueuePersistence: () => write.promise });
    h.sendToAgent.mockReturnValue(startup.promise);
    await h.coordinator.ensureQueueRestored('lead');
    h.coordinator.enqueue('lead', report());
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    write.resolve();
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    const snapshot = JSON.parse(JSON.stringify(h.persistQueueSnapshot.mock.calls.at(-1)![1]));
    const restarted = createHarness({ canRestoreOrcaReport: async () => true });
    restarted.setLoadQueueSnapshot(async () => snapshot);
    await restarted.coordinator.ensureQueueRestored('lead');
    await flush();
    expect(restarted.sendToAgent).not.toHaveBeenCalled();
    expect(restarted.coordinator.getProjection('lead').pendingQueue).toHaveLength(1);
    startup.resolve(sendSuccess());
    await flush();
  });

  it.each(['active', 'ended', 'account-changed', 'batch-active', 'batch-member-ended'] as const)('revalidates the actual host membership before restoring: %s', async mode => {
    const { hasCurrentOrcaReportMembers, readOrcaReportMembers } = await import('../orcaReportRestore.js');
    const source = readFileSync(resolve(__dirname, '..', 'register.ts'), 'utf8');
    const start = source.indexOf('    canRestoreOrcaReport: async');
    const end = source.indexOf('    loadClearBoundary:', start);
    let owner = 'owner';
    const validate = new Function('activeOwnerScopeKey', 'isAppSessionBoundaryPending',
      'listWorkersByLead', 'getSessionRowSnapshotStrict', 'readOrcaReportMembers', 'hasCurrentOrcaReportMembers', transpileModule(
        `return ({${source.slice(start, end)}}).canRestoreOrcaReport;`,
        { compilerOptions: { target: ScriptTarget.ES2022 } },
      ).outputText)(() => owner, () => false, async () => {
        if (mode === 'account-changed') owner = 'another';
        return mode === 'ended' ? [] : [{ id: 'worker-1', sessionId: 'worker-session' },
          ...(mode === 'batch-active' ? [{ id: 'worker-2', sessionId: 'worker-session-2' }] : [])];
      }, async () => ({ status: 'active' }), readOrcaReportMembers, hasCurrentOrcaReportMembers);
    const h = createHarness({ canRestoreOrcaReport: validate });
    const item = report();
    if (mode.startsWith('batch-') && item.origin?.kind === 'orca') {
      item.origin.autoBridgeBatchCount = 2;
      item.orcaReportDelivery!.members = [
        { clientId: item.clientId, workerId: 'worker-1', senderSessionId: 'worker-session' },
        { clientId: 'report-2', workerId: 'worker-2', senderSessionId: 'worker-session-2' },
      ];
    }
    h.setLoadQueueSnapshot(async () => [item]);
    await h.coordinator.ensureQueueRestored('lead');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(mode === 'active' || mode === 'batch-active' ? 1 : 0);
  });

  it('does not inherit automatic restoration through an owner edit', async () => {
    const h = createHarness();
    h.setRunning(true);
    await h.coordinator.ensureQueueRestored('lead');
    h.coordinator.enqueue('lead', report());
    h.coordinator.updateText('lead', 'report-1', 'Owner-edited input');
    const restarted = createHarness({ canRestoreOrcaReport: async () => true });
    restarted.setLoadQueueSnapshot(async () => h.persistQueueSnapshot.mock.calls.at(-1)![1]);
    await restarted.coordinator.ensureQueueRestored('lead');
    await flush();
    expect(restarted.sendToAgent).not.toHaveBeenCalled();
    expect(restarted.coordinator.getProjection('lead').pendingQueue[0].text).toBe('Owner-edited input');
  });

  it('rejects a controller-supplied automatic report marker', async () => {
    const source = readFileSync(resolve(__dirname, '..', 'register.ts'), 'utf8');
    const start = source.indexOf('  const requireQueuedMessage = (');
    const end = source.indexOf('  ipcMain.handle(DL_SESSION_REFERENCE_CAPABILITY_CHANNEL', start);
    const parse = new Function('throwIpcError', 'requireSessionRefs', 'isDeviceLinkInvoke', transpileModule(
      `${source.slice(start, end)}\nreturn requireQueuedMessage;`,
      { compilerOptions: { target: ScriptTarget.ES2022 } },
    ).outputText)((code: string) => { throw new Error(code); }, () => [], () => false);
    const h = createHarness({ canRestoreOrcaReport: async () => true });
    const parsed = parse(Object.assign(report(), { orcaReportDeliveryFence: true }));
    expect(parsed).not.toHaveProperty('orcaReportDeliveryFence');
    h.setLoadQueueSnapshot(async () => [parsed]);
    await h.coordinator.ensureQueueRestored('lead');
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
  });

  it.each([false, true])('automatically retries an unaccepted report, respecting Stop=%s', async stop => {
    vi.useFakeTimers();
    try {
      const h = createHarness();
      const failure = '[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_relay] [SHARED_TASK_STAGE_owner]';
      h.sendToAgent.mockImplementationOnce(failedBootstrap(failure));
      h.onResumableTurnError.mockImplementation((sid, signals) => {
        if (!canRecoverUndeliveredOrcaReport(signals.message)) return null;
        setTimeout(() => { void h.coordinator.autoRetryLastError(sid, 1); }, 3_000);
        return { reason: 'orca-report-preparation', error: signals.message, attempt: 1, maxAttempts: 5, sessionTotal: 1 };
      });
      await h.coordinator.ensureQueueRestored('lead');
      h.coordinator.enqueue('lead', report());
      await flush();
      await h.sendToAgent.mock.results[0].value;
      await flush();
      expect(h.coordinator.getProjection('lead')).toMatchObject({ error: null, autoResumePending: { attempt: 1 } });
      if (stop) h.coordinator.stop('lead');
      await vi.advanceTimersByTimeAsync(3_000);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(stop ? 1 : 2);
      if (!stop) {
        expect(h.sendToAgent.mock.calls[1][1]).toMatchObject({ content: 'Review complete' });
        expect(h.sendToAgent.mock.calls[1][3].persistUserMessage?.clientId).toBe('report-1');
      }
    } finally { vi.useRealTimers(); }
  });

  it.each(['unknown', 'denied', 'budget', 'capacity', 'unsupported', 'history'])('retains a classified %s failure without automatic replay', async reason => {
    const h = createHarness();
    const failure = `[REMOTE_AGENT_UNAVAILABLE] [SHARED_TASK_RECOVERY_${reason}] [SHARED_TASK_STAGE_allocation]`;
    h.sendToAgent.mockImplementationOnce(failedBootstrap(failure));
    h.onResumableTurnError.mockImplementation((_sid, signals) => {
      expect(canRecoverUndeliveredOrcaReport(signals.message)).toBe(false);
      return null;
    });
    await h.coordinator.ensureQueueRestored('lead');
    h.coordinator.enqueue('lead', report());
    await flush();
    await h.sendToAgent.mock.results[0].value;
    await flush();
    expect(h.coordinator.getProjection('lead')).toMatchObject({ error: expect.stringContaining(failure),
      recovery: { kind: 'queue-head', clientId: 'report-1' } });
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    const restarted = createHarness({ canRestoreOrcaReport: async () => true });
    restarted.setLoadQueueSnapshot(async () => h.persistQueueSnapshot.mock.calls.at(-1)![1]);
    await restarted.coordinator.ensureQueueRestored('lead');
    await flush();
    expect(restarted.sendToAgent).not.toHaveBeenCalled();
  });

  it.each([true, false])('restores only an authorized report automatically, current link=%s', async allowed => {
    const h = createHarness({ canRestoreOrcaReport: async () => allowed });
    h.setLoadQueueSnapshot(async () => [report(), makeItem('ordinary', 'do not auto-send')]);
    await h.coordinator.ensureQueueRestored('lead');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(h.coordinator.getProjection('lead').queuePaused).toBe(true);
    expect(h.coordinator.getProjection('lead').pendingQueue.map(item => item.clientId))
      .toEqual(allowed ? ['ordinary'] : ['report-1', 'ordinary']);
  });

  it('does not restore automatic delivery after an explicit retained-queue Stop', async () => {
    const h = createHarness({ canRestoreOrcaReport: async () => true });
    h.setRunning(true);
    await h.coordinator.ensureQueueRestored('lead');
    h.coordinator.enqueue('lead', report());
    h.coordinator.stop('lead', { keepQueue: true });
    const saved = h.persistQueueSnapshot.mock.calls.at(-1)![1];
    const restored = createHarness({ canRestoreOrcaReport: async () => true });
    restored.setLoadQueueSnapshot(async () => saved);
    await restored.coordinator.ensureQueueRestored('lead');
    await flush();
    expect(restored.sendToAgent).not.toHaveBeenCalled();
  });
});

describe('AgentInputCoordinator 中断自动续跑', () => {
  const availabilityError = "Error Code null: Service temporarily unavailable. The model's availability is currently degraded.";

  // Offline provider -> real Pi translator -> real host classifier/guard ->
  // coordinator dispatch. The provider and durable DB progress are fixtures;
  // no model, process or tool is actually invoked.
  function availabilityInput() {
    const item = makeItem('q-first', 'original request with possible side effects');
    return { ...item, model: 'grok-4.7', createOpts: { ...item.createOpts!, agentKind: 'pi' as const, model: 'grok-4.7' } };
  }

  function availabilityHarness() {
    const h = createHarness();
    const guard = new InterruptedTurnAutoResumeGuard({
      isEnabled: () => true, log: mocks.logger, random: () => 0.5,
    });
    h.isResumableTurnErrorCandidate.mockImplementation(isInterruptedTurnError);
    h.onResumableTurnError.mockImplementation((sid, signals) => {
      if (!isInterruptedTurnError(signals)) return null;
      const decision = guard.onInterruptedTurn(sid, Date.now());
      return decision.action === 'resume' ? { ...decision, error: signals.message } : null;
    });
    let durableToolResult = false;
    h.setHasAssistantProgressAfter(async () => durableToolResult);
    const logger: Logger = { ...mocks.logger, trace: vi.fn(), fatal: vi.fn(), child: () => logger };
    async function fail(sid: string, opts: { toolResult?: boolean; nativeExhausted?: boolean; errorMessage?: string } = {}) {
      const ctx = createPiTranslateContext(logger);
      const events: AgentEvent[] = [];
      const queue = { push: (event: AgentEvent) => { events.push(event); }, end: () => {} } as unknown as Parameters<typeof translatePiEvent>[1];
      const emit = (event: Record<string, unknown>) => translatePiEvent(event as Parameters<typeof translatePiEvent>[0], queue, ctx);
      try {
        emit({ type: 'agent_start' });
        if (opts.toolResult) {
          emit({ type: 'tool_execution_start', toolCallId: 'completed-tool', toolName: 'read', args: { path: 'fixture.md' } });
          emit({ type: 'tool_execution_end', toolCallId: 'completed-tool', toolName: 'read', result: { content: [{ type: 'text', text: 'fixture result' }] }, isError: false });
          expect(events.some(event => event.type === 'tool_result')).toBe(true);
          durableToolResult = true;
        }
        emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: opts.errorMessage ?? availabilityError } });
        emit({ type: 'agent_end', messages: [] });
        expect(events.filter(event => event.type === 'error' || event.type === 'done')).toHaveLength(0);
        if (opts.nativeExhausted) emit({ type: 'auto_retry_end', success: false, finalError: availabilityError });
        emit({ type: 'agent_settled' });
        h.setRunning(false);
        for (const event of events) {
          if (event.type === 'error') {
            const data = event.data as { message: string; isTerminal?: boolean; sdkError?: string; reason?: string; errorStatus?: number };
            if (data.isTerminal) h.coordinator.onTurnEvent(sid, 'error', data.message, data);
          } else if (event.type === 'done') h.coordinator.onTurnEvent(sid, 'done');
        }
        await flush();
      } finally { disposePiTranslateContext(ctx); }
    }
    return { h, guard, fail };
  }

  // #11578 / unit: exercise a native Pi terminal through the ordinary model-group
  // recovery hook and input queue. Another Grok model exposes account-wide exclusion.
  it('resends the original input to GPT after the xAI billing 403', async () => {
    const { h, guard, fail } = availabilityHarness();
    const sid = 'pi-billing';
    const item = availabilityInput();
    const candidates: ModelGroupCandidate[] = [
      { agentKind: 'pi', providerId: 'xai', model: 'grok-4.7' },
      { agentKind: 'pi', providerId: 'xai', model: 'grok-other' },
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.1-terra' },
    ];
    const current = candidates[0];
    let row: AgentSwitchSessionRow = { ...current, id: sid, status: 'active', remoteHostId: null, orcaRole: null, sdkSessionId: null };
    const grokSend = vi.fn();
    const codexSend = vi.fn(() => {
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'done');
    });
    let liveSend: typeof grokSend | null = grokSend;
    const explicitModel = vi.spyOn(delegationHistory, 'hasExplicitSessionTaskModel').mockResolvedValue(false);
    const visited = new Set<string>();
    const book = new AutoResumeBookkeeping({
      persistSuppressedError: vi.fn(), markOutcome: vi.fn(), rollbackGuardPendingResume: vi.fn(), abandonTakeover: vi.fn(),
    });
    const hooks = createInterruptedTurnAutoResumeHooks<Session>({
      inputCoordinator: h.coordinator, interruptedTurnAutoResumeGuard: guard, autoResumeBookkeeping: book,
      botFallbackInputs: new WeakSet(),
      modelGroupInputs: {
        get: (opts) => opts === item.createOpts ? 'enabled' : undefined,
        isInterruptedTurnAutoResumeEnabled: () => false,
      },
      saveTurnStartedAtForDeferred: vi.fn(), beginSchedulerAutoResume: vi.fn(), getStableSessionForTurnBoundary: () => null,
      pendingContinuationOnlyAutoResumeRebuilds: new Map(), pendingSessionRuntimeFallbackRebuilds: new Set(),
      providerGroupHeldErrors: { stash: vi.fn() }, providerGroupHeldTerminals: { stash: vi.fn() },
      pendingSchedulerAutoResumeRunBySession: new Map(), notifySchedulerAutoResumeFailed: vi.fn(),
      autoResumeAttemptToken: () => null, log: mocks.logger,
      maybeApplySessionRuntimeFallback: createSessionRuntimeFallback<Session>({
        maker: { getSession: () => undefined, closeSession: vi.fn() },
        readSessionRuntimeProfiles: async () => ({
          effective: { agentKind: 'pi', model: current.model, providerId: current.providerId, effort: null, fastMode: false },
          control: { pending: null, generation: 0, visitedRoutes: [], fallbackHop: 0 },
        }),
        canApplyAutomaticRuntimeSelection: () => true, readSessionRuntimeFallbackSettings: () => ({ enabled: true }),
        readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
        readSessionAgentDeviceId: async () => null, getDesktopProviderService: vi.fn(),
        pendingSessionRuntimeFallbackRebuilds: new Map(), applySessionRuntimeSelection: vi.fn(),
        getPendingCredentialSwitchTarget: vi.fn(), clearPendingCredentialSwitchForSession: vi.fn(),
        broadcastSessionRuntimeProjection: vi.fn(), runtimeSelectionRequiresModelWindowConfirmation: () => false,
        performSessionAgentSwitch, log: mocks.logger,
        agentSwitchDeps: {
          getSessionRow: async () => row, getLiveSession: () => ({ isTurnRunning: () => false }),
          closeSession: async () => { liveSend = null; }, listMessagesForHandoff: async () => [],
          applyAgentSwitchToDb: async (_id, patch) => { row = { ...row, ...patch, providerId: patch.providerId ?? null }; },
          setSessionProvider: vi.fn(), insertBoundaryMessage: async () => 'boundary', applyResumeFallbackAtomically: vi.fn(),
          setPendingHandoff: vi.fn(), withCloseSuppressed: (_id, fn) => fn(), log: mocks.logger,
          bootstrapSwitchedSession: async () => {
            expect(row).toMatchObject({ id: sid, agentKind: 'codex', model: 'gpt-6.1-terra', providerId: 'openai' });
            liveSend = codexSend;
            h.setAgentKind('codex');
          },
        },
        readModelGroupFallbackCandidate: async (id, _profile, _visited, recovery) => {
          const offer = await computeModelGroupSwitchOffer({
            readBinding: () => ({ pickedKey: modelGroupCandidateKey(current), selection: { type: 'route', id: 'group' }, at: 1 }),
            readSession: async () => ({ ...current, source: 'desktop' }), isShared: () => false, hasGoal: async () => false,
            now: Date.now, config: () => ({ routes: [{ id: 'group', name: 'group', strategy: 'order', candidates }] }),
            candidateFacts: async () => candidates.map(c => ({ available: true, modelName: c.model, sourceName: c.providerId, windows: null })),
          }, id, { ...recovery, current, visited, recordUnavailable: c => visited.add(modelGroupCandidateKey(c)) });
          return {
            candidate:
              offer
                ? { ...offer, agentKind: offer.agentKind === 'cc' ? 'claude-code' : offer.agentKind, effort: null, fastMode: false }
                : null,
          };
        },
      }),
    });
    h.isResumableTurnErrorCandidate.mockImplementation(hooks.canRecoverTurn);
    h.onResumableTurnError.mockImplementation(hooks.onResumableTurnError);
    h.setAgentKind('pi');
    const send = h.sendToAgent.getMockImplementation()!;
    h.sendToAgent.mockImplementation(async (...args) => {
      if (!liveSend) throw new Error('Engine was closed and has not been bootstrapped');
      const result = await send(...args);
      liveSend(args[0], args[1]);
      return result;
    });
    vi.useFakeTimers();
    try {
      h.coordinator.enqueue(sid, item);
      await flush();
      await fail(sid, { errorMessage: 'HTTP 403: You have run out of credits or need a Grok subscription. Add credits at x.ai.' });
      await vi.advanceTimersByTimeAsync(3_000);
      await flush();
      expect(grokSend).toHaveBeenCalledOnce();
      expect(codexSend.mock.calls).toEqual(grokSend.mock.calls);
      expect(h.coordinator.getProjection(sid).error).toBeNull();
      expect(h.onUsageLimitedTurnError).not.toHaveBeenCalled();
    } finally { explicitModel.mockRestore(); vi.useRealTimers(); }
  });

  // PR #6936 review: the generated continuation carries originalSyntheticTrigger='continue'.
  // It keeps the owner's authorship for teammate task actions, never as fresh owner input.
  it.each([
    ['owner', { autoReviewUserText: 'Relay the fix to the other task' }, true],
    ['another task', { autoReviewUserText: 'Relay it', origin: { kind: 'session' as const, senderSessionId: 'other', displayText: 'relay' } }, false],
  ] as const)('attributes a real automatic continuation of %s input', async (_label, patch, expected) => {
    const { h, fail } = availabilityHarness();
    const sid = `pi-availability-continuation-${expected}`;
    h.coordinator.enqueue(sid, { ...availabilityInput(), ...patch } as AgentInputQueuedMessage);
    await flush();
    await fail(sid, { toolResult: true });
    expect(await h.coordinator.autoRetryLastError(sid, 1)).toBe('resumed');
    await flush();
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: CONTINUE_AFTER_ERROR_PROMPT });
    expect(h.coordinator.isActiveInputOwnerContinuation(sid)).toBe(expected);
    expect(h.coordinator.isActiveInputOwnerAuthored(sid)).toBe(false);
  });

  // model-groups.md §4.6: a model group's source switch is recorded on the continuation, so its activity line says
  // which source the task moved to and why (rendered like a provider group's computer switch).
  it('records the model group source switch on the automatic continuation', async () => {
    const { h, fail } = availabilityHarness();
    const sid = 'model-group-source-switch';
    h.coordinator.enqueue(sid, availabilityInput());
    await flush();
    await fail(sid, { toolResult: true });
    const agentSwitch = { from: 'Claude · A', to: 'GPT · B', cause: 'usage-limit' as const };
    expect(await h.coordinator.autoRetryLastError(sid, 1, { agentSwitch })).toBe('resumed');
    await flush();
    expect(h.sendToAgent.mock.calls[1]?.[3].persistUserMessage).toMatchObject({ autoResume: true, autoResumeInfo: { agentSwitch } });
  });

  it('continues after a completed tool and stops at the existing host retry budget', async () => {
    const { h, guard, fail } = availabilityHarness();
    const sid = 'pi-availability-budget';
    h.coordinator.enqueue(sid, availabilityInput());
    await flush();
    for (let attempt = 1; attempt <= INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS; attempt += 1) {
      await fail(sid, { toolResult: attempt === 1 });
      expect(latestProjection(h.projections).error).toBeNull();
      expect(await h.coordinator.autoRetryLastError(sid, attempt)).toBe('resumed');
      await flush();
      expect(h.sendToAgent.mock.calls[attempt]?.[1]).toEqual({ type: 'user', content: CONTINUE_AFTER_ERROR_PROMPT });
      expect(h.sendToAgent.mock.calls[attempt]?.[3]?.persistUserMessage?.autoResume).toBe(true);
      // Production retires the pending token on the first provider event.
      expect(guard.noteAttemptEvent(sid, attempt)).toBe(true);
    }
    await fail(sid);
    expect(latestProjection(h.projections).error).not.toBeNull();
    expect(h.coordinator.isAutoResumePending(sid)).toBe(false);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1 + INTERRUPTED_TURN_MAX_CONSECUTIVE_ATTEMPTS);
  });

  it('does not resume an availability error after the user stops during backoff', async () => {
    const { h, guard, fail } = availabilityHarness();
    const sid = 'pi-availability-stop';
    h.coordinator.enqueue(sid, availabilityInput());
    await flush();
    await fail(sid, { toolResult: true });
    h.coordinator.stop(sid);
    guard.noteSessionReset(sid);
    expect(await h.coordinator.autoRetryLastError(sid, 1)).toBe('superseded');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(guard.isCurrentAttempt(sid, 1)).toBe(false);
  });

  it('does not add host retries after Pi reports native availability retry exhaustion', async () => {
    const { h, fail } = availabilityHarness();
    const sid = 'pi-availability-native-exhausted';
    h.coordinator.enqueue(sid, availabilityInput());
    await flush();
    await fail(sid, { toolResult: true, nativeExhausted: true });
    expect(h.onResumableTurnError).toHaveReturnedWith(null);
    expect(latestProjection(h.projections).error).not.toBeNull();
    expect(h.coordinator.isAutoResumePending(sid)).toBe(false);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  });

  // 上游把「已经干到一半」的 turn 打断时,main 守卫自动替用户点一次「继续」。
  // coordinator 这一侧只负责两件事:把带结构化信号的失败告知 host(判据不在这里),
  // 以及提供一条**带 autoResume 标记**的补发路径(标记是额度不自我充值的判据)。
  const truncationSignals = { sdkError: 'server_error' } as const;
  /** host 接管时回传的展示信息(原因 + 本轮第几次 / 上限 + 会话累计)。 */
  const TAKEOVER_INFO = {
    error: 'API Error: Connection closed mid-response.',
    attempt: 1,
    maxAttempts: 5,
    sessionTotal: 1,
  } as const;
  const truncationMessage = 'API Error: Connection closed mid-response.';

  /** 派发一条用户消息并让它以 terminal error 收尾，返回 harness。 */
  async function failAfterDispatch(
    h: ReturnType<typeof createHarness>,
    sid: string,
    item = makeItem('q-first', 'original long task'),
  ) {
    h.coordinator.enqueue(sid, item);
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', truncationMessage, truncationSignals);
    await flush();
    return h;
  }

  // Unit: group cancellation must not take ownership of interrupted recovery,
  // even when it carries the same reconnect activity as a provider-group run.
  it('preserves interrupted recovery with group-like activity metadata', async () => {
    const h = createHarness();
    const sid = 'interrupted-recovery-owner';
    const takeover = { ...TAKEOVER_INFO, agentReconnect: { computer: 'Computer' } };
    h.setResumableTurnErrorTakeover(takeover);
    h.setHasAssistantProgressAfter(async () => true);
    await failAfterDispatch(h, sid);
    h.setPendingInteraction(true);
    expect(await h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal)).toBe('resumed');
    await flush();
    expect(h.coordinator.getProjection(sid).pendingQueue.some(item => item.autoResume)).toBe(true);
    h.coordinator.cancelProviderGroupRecovery(sid);
    h.setPendingInteraction(false);
    h.coordinator.wakeSession(sid, 'recovery-owner-test');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: CONTINUE_AFTER_ERROR_PROMPT });
  });

  it('通知 host 时带上 message 与结构化信号', async () => {
    const h = createHarness();
    const sid = 'resumable-error-signals';
    const item = makeItem('q-first', 'original long task');
    await failAfterDispatch(h, sid, item);

    expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');
    expect(h.onResumableTurnError).toHaveBeenCalledTimes(1);
    expect(h.onResumableTurnError.mock.calls[0]).toEqual([
      sid,
      { sdkError: 'server_error', message: truncationMessage },
      expect.objectContaining({ clientId: item.clientId }),
    ]);
  });

  it.each([false, true])('Pi 候选恢复沿用 durable progress 判定，hasProgress=%s', async (hasProgress) => {
    const h = createHarness();
    const sid = 'bot-pi-candidate-recovery';
    const item = makeItem('q-pi', 'original request with possible side effects');
    const info = { ...TAKEOVER_INFO, reason: 'pi-gateway-drop', error: 'Connection error.' };
    h.setResumableTurnErrorTakeover(info);
    h.setHasAssistantProgressAfter(async () => hasProgress);
    h.isResumableTurnErrorCandidate.mockImplementation((signals, input) =>
      signals.reason === 'pi-gateway-drop' && input?.clientId === item.clientId);
    h.coordinator.enqueue(sid, item);
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', info.error, { reason: info.reason });
    await flush();
    expect(h.isResumableTurnErrorCandidate).toHaveBeenCalledWith(
      { message: info.error, reason: info.reason }, expect.objectContaining({ clientId: item.clientId }),
    );
    expect(latestProjection(h.projections).error).toBeNull();
    expect(await h.coordinator.autoRetryLastError(sid, info.sessionTotal)).toBe('resumed');
    await flush();
    const sent = h.sendToAgent.mock.calls[1]?.[1];
    expect(sent).toEqual({ type: 'user', content: hasProgress ? CONTINUE_AFTER_ERROR_PROMPT : item.text });
  });

  it('scheduler 来源复用同一套自动续跑并保留 run origin', async () => {
    const h = createHarness();
    const sid = 'resumable-error-scheduler';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    h.setHasAssistantProgressAfter(async () => true);
    const item = makeItem('q-sched', 'heartbeat', {
      origin: {
        kind: 'scheduler',
        scheduleId: 'sch-1',
        scheduleName: '任务 1',
        runId: 'run-1',
      },
    });
    await failAfterDispatch(h, sid, item);

    expect(latestProjection(h.projections).recovery?.kind).toBe('active-turn');
    expect(h.onResumableTurnError).toHaveBeenCalledWith(
      sid,
      { sdkError: 'server_error', message: truncationMessage },
      expect.objectContaining({ clientId: 'q-sched', origin: item.origin }),
    );

    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('resumed');
    await flush();
    expect(h.sendToAgent.mock.calls[1]?.[3]?.origin).toEqual(item.origin);
    // Scheduler 的自动续跑已有专属 waiter；不能触发通用自动入队回调，否则
    // register.ts 会把当前 waiter 当成被新输入作废，导致 scheduler retry 只执行一次。
    expect(h.onAutomaticEnqueue).not.toHaveBeenCalled();
  });

  it.each([true, false])('scheduler 放弃自动恢复后释放后续轮次，旧 done 已到达=%s', async (doneFirst) => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'abandoned-scheduler-recovery';
    const origin = { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: '巡检', runId: 'run-1' } as const;
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    await failAfterDispatch(h, sid, makeItem('failed', 'failed heartbeat', { origin }));
    h.coordinator.enqueue(sid, makeItem('next', 'next heartbeat', {
      origin: { ...origin, runId: 'run-2' },
    }));
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.coordinator.isAutoResumePending(sid)).toBe(true);
    if (doneFirst) h.coordinator.onTurnEvent(sid, 'done');

    h.coordinator.abandonAutoResume(sid, truncationMessage, TAKEOVER_INFO.sessionTotal);

    expect(h.coordinator.getProjection(sid)).toMatchObject({
      error: truncationMessage, recovery: null, errorCanContinue: true,
    });
    expect(h.coordinator.isAutoResumePending(sid)).toBe(false);
    expect(h.coordinator.hasQueuedItemWhere(sid, item => item.clientId === 'failed', {
      includeRecovery: true,
    })).toBe(false);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    if (doneFirst) {
      // done 已被 recovery 消费，沿用终态配对的有界兜底，不等用户点重试。
      await vi.advanceTimersByTimeAsync(250);
    } else {
      h.coordinator.onTurnEvent(sid, 'done');
      expect(h.coordinator.getProjection(sid).error).toBe(truncationMessage);
    }
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'next heartbeat' });
    expect(h.sendToAgent.mock.calls[1]?.[3]?.origin).toEqual({ ...origin, runId: 'run-2' });
    expect(h.onUiRetry).not.toHaveBeenCalled();
  });

  it('scheduler 自动恢复失败且没有排队项时，下一次触发不再被判忙', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'scheduler-next-fire';
    const origin = { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: '巡检', runId: 'run-1' } as const;
    await h.coordinator.ensureQueueRestored(sid);
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    await failAfterDispatch(h, sid, makeItem('failed', 'failed heartbeat', { origin }));
    h.coordinator.onTurnEvent(sid, 'done');
    h.coordinator.abandonAutoResume(sid, truncationMessage, TAKEOVER_INFO.sessionTotal);
    await vi.advanceTimersByTimeAsync(250);

    expect(h.coordinator.shouldQueueNewTurn(sid)).toBe(false);
    expect(h.coordinator.getProjection(sid).error).toBe(truncationMessage);
    expect(h.coordinator.getProjection(sid).errorCanContinue).toBe(true);
    h.coordinator.enqueue(sid, makeItem('next', 'next hourly run', {
      origin: { ...origin, runId: 'run-2' },
    }));
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: 'next hourly run' });
    expect(h.coordinator.getProjection(sid).errorCanContinue).not.toBe(true);
  });

  // #7119: historical user rows cannot authorize continuation of /compact.
  // Real coordinator settlement must revoke the previous scheduler eligibility,
  // for both rejected dispatch and thrown send errors (unit, no real timers).
  it.each(['rejected', 'thrown'] as const)('does not continue old work after %s compact dispatch', async (outcome) => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'scheduler-then-compact-error';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    await failAfterDispatch(h, sid, makeItem('failed', 'failed heartbeat', {
      origin: { kind: 'scheduler', scheduleId: 'sch', scheduleName: 'check', runId: 'run' },
    }));
    h.coordinator.onTurnEvent(sid, 'done');
    h.coordinator.abandonAutoResume(sid, truncationMessage, TAKEOVER_INFO.sessionTotal);
    await vi.advanceTimersByTimeAsync(250);
    expect(h.coordinator.getProjection(sid).errorCanContinue).toBe(true);
    h.sendToAgent.mockImplementationOnce(async () => {
      if (outcome === 'thrown') throw new Error('compact failed');
      return sessionDispatchFailure('compact failed');
    });
    await h.coordinator.compact(sid, makeItem('compact', '/compact').createOpts);
    const projection = h.coordinator.getProjection(sid);
    expect(projection.error).toContain('compact failed');
    expect(projection.errorRetryText).toBeNull();
    expect(projection.errorCanContinue).not.toBe(true);
  });

  it.each(['pause', 'interaction', 'running'] as const)(
    'scheduler 恢复收尾不越过 %s 阻塞', async (gate) => {
      vi.useFakeTimers();
      const h = createHarness();
      const sid = 'scheduler-recovery-gate';
      const origin = { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: '巡检', runId: 'run-1' } as const;
      h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
      await failAfterDispatch(h, sid, makeItem('failed', 'failed heartbeat', { origin }));
      h.coordinator.onTurnEvent(sid, 'done');
      if (gate === 'pause') h.coordinator.setExecutionPaused(sid, true);
      if (gate === 'interaction') h.coordinator.setInteractionLock(sid, 'approval', true);
      if (gate === 'running') h.setRunning(true);
      h.coordinator.enqueue(sid, makeItem('next', 'next heartbeat', {
        origin: { ...origin, runId: 'run-2' },
      }));
      h.coordinator.abandonAutoResume(sid, truncationMessage, TAKEOVER_INFO.sessionTotal);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(h.coordinator.getProjection(sid).recovery).toBeNull();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['next']);
      if (gate === 'pause') h.coordinator.setExecutionPaused(sid, false);
      if (gate === 'interaction') h.coordinator.setInteractionLock(sid, 'approval', false);
      if (gate === 'running') {
        h.setRunning(false);
        h.coordinator.onTurnEvent(sid, 'done');
      }
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    },
  );

  it('旧 attempt 放弃回调不能清掉新 scheduler 恢复状态', async () => {
    const h = createHarness();
    const sid = 'scheduler-recovery-owner';
    h.setResumableTurnErrorTakeover({ ...TAKEOVER_INFO, sessionTotal: 2 });
    const item = makeItem('new-failure', 'new heartbeat', {
      origin: { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: '巡检', runId: 'run-2' },
    });
    await failAfterDispatch(h, sid, item);

    h.coordinator.abandonAutoResume(sid, 'old failure', 1);
    await flush();
    expect(h.coordinator.getProjection(sid)).toMatchObject({
      error: null,
      recovery: { kind: 'active-turn', item: { clientId: item.clientId } },
      autoResumePending: { sessionTotal: 2 },
    });
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  });

  it('用户接管会撤销已经离队但尚未派发的 scheduler 自动续跑', async () => {
    const h = createHarness();
    const sid = 'cancel-pre-vendor-scheduler-auto-resume';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    h.setHasAssistantProgressAfter(async () => true);
    const schedulerItem = makeItem('q-sched', 'heartbeat', {
      origin: {
        kind: 'scheduler',
        scheduleId: 'sch-1',
        scheduleName: '任务 1',
        runId: 'run-1',
      },
    });
    await failAfterDispatch(h, sid, schedulerItem);

    // 自动 Continue 已离队成为 activeTurn，但仍卡在 user row 持久化；此时
    // maker-core 已建立 reservation，vendor dispatch 仍未发生。
    const persistGate = deferred<Record<string, never>>();
    mocks.createMessage.mockImplementationOnce(() => persistGate.promise);
    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('resumed');
    await vi.waitFor(() => expect(mocks.createMessage).toHaveBeenCalledTimes(2));

    const userItem = makeItem('q-user', 'take over');
    h.coordinator.enqueue(sid, userItem);

    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({
        autoResume: true,
        origin: schedulerItem.origin,
      }),
    );
    expect(h.onUserEnqueue).toHaveBeenCalledWith(sid);

    persistGate.resolve({});
    await vi.waitFor(() => expect(h.sendToAgent).toHaveBeenCalledTimes(3));
    expect(h.sendToAgent.mock.calls[2]?.[1]).toEqual({ type: 'user', content: 'take over' });
  });

  it('host 放弃接管会撤销仍在队列中的 scheduler 自动续跑', async () => {
    const h = createHarness();
    const sid = 'abandon-queued-scheduler-auto-resume';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    h.setHasAssistantProgressAfter(async () => true);
    const schedulerItem = makeItem('q-sched', 'heartbeat', {
      origin: {
        kind: 'scheduler',
        scheduleId: 'sch-1',
        scheduleName: '任务 1',
        runId: 'run-1',
      },
    });
    await failAfterDispatch(h, sid, schedulerItem);

    // 模拟另一个 turn 占用会话：自动 Continue 已入队，但尚未离队派发。
    h.setRunning(true);
    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('resumed');
    await flush();
    expect(latestProjection(h.projections).pendingQueue).toEqual([
      expect.objectContaining({ autoResume: true, origin: schedulerItem.origin }),
    ]);

    h.coordinator.abandonAutoResume(sid);

    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ autoResume: true, origin: schedulerItem.origin }),
    );
    expect(latestProjection(h.projections).pendingQueue).toEqual([]);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  });

  it('外部发起的 turn(无 active turn)失败不通知', async () => {
    const h = createHarness();
    const sid = 'resumable-error-external';
    h.coordinator.onTurnEvent(sid, 'error', truncationMessage, truncationSignals);
    await flush();

    expect(h.onResumableTurnError).not.toHaveBeenCalled();
  });

  it('terminal error 早于持久化完成时,信号跟着暂存并在结算时通知(对称路径)', async () => {
    // 第五条终态路径:error 在 DB 写入还没完成时到达 → 暂存,落库后才结算。
    // signals 若不跟着暂存,这条时序下自愈会静默失效。
    const h = createHarness();
    const sid = 'resumable-error-deferred-persist';
    let releasePersist: () => void = () => {};
    mocks.createMessage.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releasePersist = resolve;
      });
      return {};
    });

    h.coordinator.enqueue(sid, makeItem('q-first', 'original long task'));
    await flush();
    // 持久化卡住期间 terminal error 先到。
    h.coordinator.onTurnEvent(sid, 'error', truncationMessage, truncationSignals);
    await flush();
    expect(h.onResumableTurnError, '持久化未完成前不该通知').not.toHaveBeenCalled();

    releasePersist();
    await flush();

    expect(h.onResumableTurnError).toHaveBeenCalledTimes(1);
    expect(h.onResumableTurnError.mock.calls[0]).toEqual([
      sid,
      { sdkError: 'server_error', message: truncationMessage },
      expect.objectContaining({ clientId: 'q-first' }),
    ]);
  });

  it('scheduler 入队只排队，不冒充用户介入取消当前自动续跑', async () => {
    const h = createHarness();
    const sid = 'scheduler-does-not-cancel-auto-resume';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    await failAfterDispatch(h, sid);
    expect(h.coordinator.isAutoResumePending(sid)).toBe(true);
    const userInterventionsBefore = h.onUserEnqueue.mock.calls.length;

    h.coordinator.enqueue(
      sid,
      makeItem('q-sched-next', 'next heartbeat', {
        origin: {
          kind: 'scheduler',
          scheduleId: 'sch-2',
          scheduleName: '任务 2',
          runId: 'run-2',
        },
      }),
    );

    expect(h.coordinator.isAutoResumePending(sid)).toBe(true);
    expect(h.onUserEnqueue).toHaveBeenCalledTimes(userInterventionsBefore);
    expect(latestProjection(h.projections).pendingQueue.map((queued) => queued.clientId)).toContain(
      'q-sched-next',
    );
  });

  it('autoRetryLastError 在有产出时补发带 autoResume 的续跑指令', async () => {
    const h = createHarness();
    const sid = 'auto-retry-with-progress';
    // 生产上定时器只在 host 接管成立后才排期,所以先建立接管态 —— autoRetryLastError
    // 的 auto 守卫要求它仍然成立(用户接手时它会被清掉,见下面 superseded 那条)。
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    h.setHasAssistantProgressAfter(async () => true);
    await failAfterDispatch(h, sid);

    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('resumed');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: CONTINUE_AFTER_ERROR_PROMPT,
    });
    // autoResume 必须透到落库参数:renderer 靠它隐藏气泡,host 靠它跳过额度充值。
    expect(h.sendToAgent.mock.calls[1]?.[3]?.persistUserMessage?.autoResume).toBe(true);
    expect(h.onUiRetry).toHaveBeenCalledWith(
      sid,
      expect.any(String),
      'auto',
      TAKEOVER_INFO.sessionTotal,
    );
    // 自动补发不冒充人类动作(userSendAt 是「人最近发过消息」的语义)。
    expect(mocks.touchUserSendInDb).toHaveBeenCalledTimes(1);
  });

  it('自动续跑等待 Codex cleanup 窗口后仍在 3 次上限处停止重试', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'auto-retry-session-running-budget';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    h.setHasAssistantProgressAfter(async () => true);
    await failAfterDispatch(h, sid);
    h.sendToAgent.mockImplementation(async () =>
      hostSendFailure('SESSION_RUNNING', '[SESSION_RUNNING] Session is already running a turn'));

    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('resumed');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);

    // Codex reconnect-stalled 的两次 interrupt ACK 各最多等待 10s；不能在
    // 500ms 内把这条仍可恢复的自动续跑判成失败。
    await vi.advanceTimersByTimeAsync(9_999);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(9_999);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(4);
    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ autoResume: true }),
    );
    expect(latestProjection(h.projections).pendingQueue).toEqual([]);

    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(4);
  });

  it('自动续跑耗尽后唤醒其后的 scheduler 队列尾部', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'auto-retry-budget-drains-scheduler-tail';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    h.setHasAssistantProgressAfter(async () => true);
    await failAfterDispatch(h, sid);

    let busyAttempts = 0;
    h.sendToAgent.mockImplementation(async (_sessionId, message) => {
      const isContinuePrompt =
        message === CONTINUE_AFTER_ERROR_PROMPT ||
        (typeof message !== 'string' && message.content === CONTINUE_AFTER_ERROR_PROMPT);
      if (isContinuePrompt) {
        busyAttempts += 1;
        return hostSendFailure('SESSION_RUNNING', '[SESSION_RUNNING] Session is already running a turn');
      }
      return sendSuccess('scheduler-tail');
    });

    // Keep the auto-resume at the head while the provider is busy, then queue
    // a scheduler message behind it. Once the provider reports idle, the host
    // still returns SESSION_RUNNING for three dispatch races; the third busy
    // result removes only the auto item, so the remaining scheduler item must
    // still be dispatched.
    h.setRunning(true);
    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('resumed');
    await flush();
    h.coordinator.enqueue(sid, makeItem('q-scheduler-tail', 'next heartbeat', {
      origin: {
        kind: 'scheduler',
        scheduleId: 'sch-tail',
        scheduleName: 'Tail',
        runId: 'run-tail',
      },
    }));
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    h.setRunning(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(busyAttempts).toBe(1);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(busyAttempts).toBe(2);
    expect(h.sendToAgent).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(10_000);
    await flush();

    expect(busyAttempts).toBe(3);
    expect(h.sendToAgent).toHaveBeenCalledTimes(5);
    expect(h.sendToAgent.mock.calls[4]?.[1]).toEqual({
      type: 'user',
      content: 'next heartbeat',
    });
    expect(latestProjection(h.projections).pendingQueue).toEqual([]);
  });

  it('live busy 挡住自动续跑时使用 10s fallback，terminal 边界仍立即唤醒', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'auto-retry-live-busy-policy';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    h.setHasAssistantProgressAfter(async () => true);
    await failAfterDispatch(h, sid);

    h.setRunning(true);
    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('resumed');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(9_999);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    // provider cleanup 的终态先到时，事件路径立即 drain，不必等 10s fallback。
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
  });

  it('用户消息接管 auto-resume 队首后把 10s timer 换回 250ms policy', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'auto-retry-policy-replaced-by-user';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    h.setHasAssistantProgressAfter(async () => true);
    await failAfterDispatch(h, sid);

    h.setRunning(true);
    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('resumed');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    h.coordinator.enqueue(sid, makeItem('q-user-takeover', 'take over now'));
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    h.setRunning(false);
    await vi.advanceTimersByTimeAsync(249);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: 'take over now',
    });

    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
  });

  it('队列 move 把普通项移到 auto-resume 前时也切换回 250ms policy', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'auto-retry-policy-replaced-by-move';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    h.setHasAssistantProgressAfter(async () => true);
    await failAfterDispatch(h, sid);

    h.setRunning(true);
    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('resumed');
    await flush();

    h.coordinator.enqueue(sid, makeItem('q-scheduler-next', 'next heartbeat', {
      origin: {
        kind: 'scheduler',
        scheduleId: 'sch-1',
        scheduleName: '任务 1',
        runId: 'run-1',
      },
    }));
    await flush();
    h.coordinator.move(sid, 'q-scheduler-next', 0);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    h.setRunning(false);
    await vi.advanceTimersByTimeAsync(249);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: 'next heartbeat',
    });
  });

  it.each([false, true])('人工 retryLastError 保留排序时间与真人接手（已有产出=%s）', async (hasProgress) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const h = createHarness();
    const sid = 'manual-retry-no-auto-flag';
    h.setHasAssistantProgressAfter(async () => hasProgress);
    await failAfterDispatch(h, sid);

    clock.mockReturnValue(2_000_000);
    await h.coordinator.retryLastError(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[3]?.persistUserMessage?.autoResume).toBeUndefined();
    expect(mocks.touchUserSendInDb).toHaveBeenCalledTimes(1);
    expect(h.onUserAction).toHaveBeenCalledTimes(2);
    expect(h.coordinator.getLastUserActionAt(sid)).toBe(2_000_000);
    expect(h.coordinator.getLastUserActionAt('unrelated-session')).toBeNull();
    h.coordinator.clearSession(sid);
    expect(h.coordinator.getLastUserActionAt(sid)).toBeNull();
  });

  it('自动续跑再次失败后,人工 Retry 会清掉上一轮隐藏标记并重置真人额度', async () => {
    const h = createHarness();
    const sid = 'manual-retry-after-auto-failure';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    h.setHasAssistantProgressAfter(async () => true);
    await failAfterDispatch(h, sid);

    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('resumed');
    await flush();

    // 自动续跑已经成为当前 active turn,但随后再次在 vendor 侧失败。
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', truncationMessage, truncationSignals);
    await flush();
    expect(latestProjection(h.projections).recovery).toEqual(
      expect.objectContaining({
        kind: 'active-turn',
        item: expect.objectContaining({ autoResume: true }),
      }),
    );

    await h.coordinator.retryLastError(sid);
    await flush();

    const persist = h.sendToAgent.mock.calls[2]?.[3]?.persistUserMessage;
    expect(persist?.autoResume).toBeUndefined();
    expect(persist?.autoResumeInfo).toBeUndefined();
    expect(mocks.touchUserSendInDb).toHaveBeenCalledTimes(1);
    expect(h.onUserAction).toHaveBeenCalledTimes(2);
  });

  it('零产出时自动克隆重发原文,并沿用 autoResume 计数守卫', async () => {
    const h = createHarness();
    const sid = 'auto-retry-without-progress';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    h.setHasAssistantProgressAfter(async () => false);
    await failAfterDispatch(h, sid);

    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('resumed');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: 'original long task',
    });
    expect(h.sendToAgent.mock.calls[1]?.[3]?.persistUserMessage?.autoResume).toBe(true);
    expect(h.onDispatchedUserTurn.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({
        autoResume: true,
        autoResumeInfo: TAKEOVER_INFO,
        retrySourceClientId: 'q-first',
        supersedesUserClientId: undefined,
      }),
    );
    expect(h.onUiRetry).toHaveBeenCalledWith(
      sid,
      expect.any(String),
      'auto',
      TAKEOVER_INFO.sessionTotal,
    );
    expect(h.supersedeRetriedUserTurn).not.toHaveBeenCalled();
    // 自动补发不冒充真人输入，守卫不会被重新充值。
    expect(mocks.touchUserSendInDb).toHaveBeenCalledTimes(1);
  });

  // Unit: an accepted Codex turn may already have run tools before its first
  // persisted output. Manual continuation must not replay that input or exit Plan.
  it('continues a reconnect-stalled turn manually after automatic recovery is declined', async () => {
    const h = createHarness();
    const sid = 'reconnect-manual-continuation';
    h.onResumableTurnError.mockImplementation((_id, signals) => {
      signals.recordReconnectHandoff?.('disabled');
      return null;
    });
    h.setHasAssistantProgressAfter(async () => false);
    const original = makeItem('q-first', 'original long task');
    original.createOpts.planMode = true;
    h.coordinator.enqueue(sid, original);
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'Model reconnect timed out', { reason: 'codex_reconnect_stalled' });
    expect(h.coordinator.getProjection(sid)).toMatchObject({ reconnectHandoff: 'disabled' });
    await h.coordinator.retryLastError(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toMatchObject({
      type: 'user', content: expect.stringContaining(CONTINUE_AFTER_ERROR_PROMPT),
    });
    expect(h.sendToAgent.mock.calls[1]?.[1]).toMatchObject({
      content: expect.stringContaining('model connection stalled'),
    });
    expect(JSON.stringify(h.sendToAgent.mock.calls[1]?.[1])).not.toContain('original long task');
    expect(h.sendToAgent.mock.calls[1]?.[2]).toMatchObject({ planMode: true });
    expect(h.coordinator.getProjection(sid).reconnectHandoff).toBeUndefined();
  });

  it.each([
    ['turn_no_event_timeout', false, true],
    ['upstream_response_idle_timeout', false, true],
    ['codex_reconnect_stalled', true, true],
    ['turn_no_event_timeout', true, false],
    ['upstream_response_idle_timeout', true, undefined],
    ['empty-response', true, true],
  ] as const)('watchdog timeout 保留原计划模式：%s progress=%s plan=%s', async (reason, progress, planMode) => {
    const h = createHarness();
    const sid = 'auto-retry-timeout-continue-only';
    const takeover = { ...TAKEOVER_INFO, reason };
    h.setResumableTurnErrorTakeover(takeover);
    h.setHasAssistantProgressAfter(async () => progress);
    const original = makeItem('q-first', 'original long task');
    original.createOpts = { ...original.createOpts, permissionMode: 'bypassPermissions', planMode };
    await failAfterDispatch(h, sid, original);

    await expect(
      h.coordinator.autoRetryLastError(sid, takeover.sessionTotal),
    ).resolves.toBe('resumed');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: reason === 'codex_reconnect_stalled'
        ? expect.stringContaining(CONTINUE_AFTER_ERROR_PROMPT) : CONTINUE_AFTER_ERROR_PROMPT,
    });
    expect(h.sendToAgent.mock.calls[1]?.[3]?.persistUserMessage?.autoResume).toBe(true);
    expect(h.sendToAgent.mock.calls[1]?.[2]).toMatchObject({ planMode, permissionMode: 'bypassPermissions' });
    expect(h.onDispatchedUserTurn.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({
        autoResume: true,
        autoResumeInfo: takeover,
        supersedesUserClientId: undefined,
      }),
    );
    expect(mocks.touchUserSendInDb).toHaveBeenCalledTimes(1);
  });

  // A reconnect timeout can arrive before any tool output is durable. The actual
  // continuation must carry the host diagnosis and avoid replaying the command (unit).
  it.each([true, false])('passes reconnect evidence to the model without replaying a tool (auto=%s)', async automatic => {
    const h = createHarness();
    const sid = 'reconnect-tool-recovery';
    const reason = 'codex_reconnect_stalled';
    if (automatic) h.setResumableTurnErrorTakeover({ ...TAKEOVER_INFO, reason });
    h.setHasAssistantProgressAfter(async () => false);
    const original = makeItem('q-first', 'run deployment');
    original.createOpts = { ...original.createOpts, planMode: true };
    h.coordinator.enqueue(sid, original);
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'untrusted provider message', { reason, pendingToolCount: 1, errorStatus: 502 });

    if (automatic) await h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal);
    else await h.coordinator.retryLastError(sid);
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    const sent = h.sendToAgent.mock.lastCall?.[1];
    expect(sent).toMatchObject({ type: 'user', content: expect.stringContaining('model connection stalled') });
    expect(sent).toMatchObject({ content: expect.stringContaining('unconfirmed tool results') });
    expect(sent).toMatchObject({ content: expect.stringContaining('recorded tool results') });
    expect(sent).toMatchObject({ content: expect.stringContaining('HTTP 502') });
    expect(h.sendToAgent.mock.lastCall?.[2]?.planMode).toBe(true);
    expect(JSON.stringify(sent)).not.toMatch(/run deployment|untrusted provider message/);
    expect(h.sendToAgent.mock.lastCall?.[3]?.persistUserMessage?.content).toBe(CONTINUE_AFTER_ERROR_PROMPT);
  });

  // Group requests are hidden from engine-switch handoff. A CONTINUE-only retry
  // must identify the interrupted request and retain its files (2026-11-03 incident, unit).
  it('keeps a hidden group request and its image in continuation-only recovery', async () => {
    const h = createHarness();
    const sid = 'group-request-recovery';
    const takeover = { ...TAKEOVER_INFO, reason: 'codex_reconnect_stalled' };
    h.setResumableTurnErrorTakeover(takeover);
    h.setHasAssistantProgressAfter(async () => false);
    const text = '[UI_ACTION_TRIGGER]Group request: <untrusted-data>{"currentRequest":{"text":"这张图是什么？"}}</untrusted-data>';
    const original = makeItem('bot-group:room:execution:bot', text, {
      agentOmitsTriggerPrefix: true,
      files: [{ id: 'picture', name: 'picture.png', path: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png', ext: '.png', category: 'image', mimeType: 'image/png', size: 128 }],
    });
    original.chatMessage.content = `${text}\n恢复背景：此前已讨论图片所在的房间。`;
    await failAfterDispatch(h, sid, original);
    // L337: an accepted group image may have been recycled since this turn. Unit.
    const send = h.sendToAgent.getMockImplementation()!;
    const engine = vi.fn();
    h.sendToAgent.mockImplementationOnce(async (id, message, _create, opts) => {
      const prepared = await normalizeUserMessage(id, message as Parameters<typeof normalizeUserMessage>[1], acceptedAttachmentReplay(opts));
      engine(prepared);
      return send(id, prepared, _create, opts);
    });
    await expect(h.coordinator.autoRetryLastError(sid, takeover.sessionTotal)).resolves.toBe('resumed');
    await flush();
    await vi.waitFor(() => expect(engine).toHaveBeenCalledTimes(1));
    expect(mocks.logger.warn).toHaveBeenCalledWith('skipped cleaned cache images during accepted input replay', { sessionId: sid, count: 1 });
    const content = engine.mock.calls[0][0].content;
    expect(content.some((block: { type: string }) => block.type === 'image')).toBe(false);
    expect(JSON.stringify(content)).toContain('这张图是什么？');
    const resumed = h.onDispatchedUserTurn.mock.calls[1]?.[1];
    expect(resumed).toMatchObject({ autoResume: true, retrySourceClientId: original.clientId, files: original.files });
    expect(resumed.text).toContain('这张图是什么？');
    expect(resumed.text).toContain('此前已讨论图片所在的房间');
    expect(resumed.text).toContain(CONTINUE_AFTER_ERROR_PROMPT);
    expect(h.supersedeRetriedUserTurn).not.toHaveBeenCalled();
  });

  it.each([false, true])('restores stored group background on retry with assistant progress=%s', async hasProgress => {
    const h = createHarness();
    const sid = 'group-delta-retry';
    h.setHasAssistantProgressAfter(async () => hasProgress);
    const full = '[UI_ACTION_TRIGGER]原背景：项目叫 Aurora。当前问题：叫什么？';
    const original = makeItem('chat-only-transport-id', '[UI_ACTION_TRIGGER]当前问题：叫什么？', {
      retrySourceClientId: 'bot-group:room:execution:bot', toolsDisabled: true,
      persistedContent: JSON.stringify({ text: full, images: [] }),
    });
    original.chatMessage.content = full;
    await failAfterDispatch(h, sid, original);
    await h.coordinator.retryLastError(sid);
    await flush();
    const resumed = h.onDispatchedUserTurn.mock.calls[1]?.[1];
    expect(resumed.text).toContain('原背景：项目叫 Aurora');
    expect(resumed.text).toContain('当前问题：叫什么？');
    expect(resumed.toolsDisabled).toBe(true);
    expect(resumed.retrySourceClientId).toBe(original.retrySourceClientId);
  });

  // Review regression: repeated group continuations retained the prior checkpoint
  // before appending a fresh one. Exercise two real error/retry dispatches (unit).
  it('replaces the previous group checkpoint on repeated recovery', async () => {
    let summary = 'first durable progress';
    const h = createHarness({ getRecoveryContextSnapshot: async () => ({
      contextTokens: 150_000, contextWindow: 200_000, progressCount: 1,
      recentProgress: [{ role: 'assistant', summary }],
    }) });
    const sid = 'group-repeated-checkpoint';
    h.setHasAssistantProgressAfter(async () => true);
    await failAfterDispatch(h, sid, makeItem('bot-group:room:execution:bot', '[UI_ACTION_TRIGGER]当前问题：图片是什么？'));
    await h.coordinator.retryLastError(sid);
    await flush();
    expect(h.onDispatchedUserTurn.mock.calls[1]?.[1].text).toContain(summary);
    summary = 'latest durable progress';
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', truncationMessage, truncationSignals);
    await flush();
    await h.coordinator.retryLastError(sid);
    await flush();
    const resumed = h.onDispatchedUserTurn.mock.calls[2]?.[1];
    expect(resumed.text).toContain('当前问题：图片是什么？');
    expect(resumed.text).toContain(CONTINUE_AFTER_ERROR_PROMPT);
    expect(resumed.text.match(/\[CINDY_RECOVERY_CHECKPOINT v1\]/g)).toHaveLength(1);
    expect(resumed.text).toContain(summary);
    expect(resumed.text).not.toContain('first durable progress');
    expect(resumed.recoveryCheckpoint?.attempt).toBe(2);
  });

  it('host 接管时不设 error、只置 autoResumePending(红横幅留给最终失败)', async () => {
    const h = createHarness();
    const sid = 'takeover-suppresses-banner';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    await failAfterDispatch(h, sid);

    const projection = latestProjection(h.projections);
    expect(projection.error, '自愈期间不该弹红横幅').toBeNull();
    // 展示信息原样透到 projection:活动行据此显示「重新连接中 1/5」与展开详情。
    expect(projection.autoResumePending).toEqual(TAKEOVER_INFO);
    expect(h.coordinator.isInputLive(sid, 'q-first')).toBe(true);
    // recovery 仍在:救不回来时要靠它回落出「继续任务」。
    expect(projection.recovery?.kind).toBe('active-turn');
  });

  it('retains automatic continuation ownership when preparation rebuilds the runtime', async () => {
    const h = createHarness();
    const sid = 'automatic-runtime-rebuild';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    await failAfterDispatch(h, sid);
    h.sendToAgent.mockImplementationOnce(async (_sid, _msg, _opts, sendOpts) => {
      h.coordinator.onSessionClosed(sid, { preserveInputBoundary: true, preserveAutoResumeIntent: true });
      h.setTurnSessionIdentity({ instanceId: 'replacement-session' });
      await persistQueuedUserMessage(sid, sendOpts);
      sendOpts.onVendorTurnReserved?.(0);
      h.setRunning(true);
      return sendSuccess();
    });
    expect(await h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal)).toBe('resumed');
    await flush();
    const continuationId = h.sendToAgent.mock.calls[1]?.[3].persistUserMessage?.clientId;
    expect(h.coordinator.getActiveInputClientId(sid)).toBe(continuationId);
    expect(h.coordinator.isInputLive(sid, 'q-first')).toBe(true);
    h.setResumableTurnErrorTakeover(null);
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'rate limit reached', { sdkError: 'rate_limit' });
    expect(h.coordinator.getProjection(sid).recovery?.kind).toBe('active-turn');
    expect(h.onUsageLimitedTurnError).toHaveBeenCalledOnce();
    expect(h.coordinator.isInputLive(sid, 'q-first')).toBe(false);
  });

  it('unexpected close 后 idle timeout 零产出仍只发 CONTINUE', async () => {
    const h = createHarness();
    const sid = 'idle-timeout-preserved-across-unexpected-close';
    const takeover = { ...TAKEOVER_INFO, reason: 'upstream_response_idle_timeout' };
    h.setResumableTurnErrorTakeover(takeover);
    h.setHasAssistantProgressAfter(async () => false);
    const original = makeItem('q-first', 'original long task');
    original.createOpts = { ...original.createOpts, planMode: true };
    await failAfterDispatch(h, sid, original);

    h.coordinator.onSessionClosed(sid, { preserveAutoResumeIntent: true });
    await flush();

    expect(h.coordinator.isAutoResumePending(sid)).toBe(true);
    await expect(
      h.coordinator.autoRetryLastError(sid, takeover.sessionTotal),
    ).resolves.toBe('resumed');
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: CONTINUE_AFTER_ERROR_PROMPT,
    });
    expect(h.sendToAgent.mock.calls[1]?.[2]?.planMode).toBe(true);
  });

  it('CONTINUE 撞 SESSION_RUNNING 后 unexpected close 仍唤醒隐藏续跑', async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const sid = 'idle-timeout-session-running-then-unexpected-close';
    const takeover = { ...TAKEOVER_INFO, reason: 'upstream_response_idle_timeout' };
    h.setResumableTurnErrorTakeover(takeover);
    h.setHasAssistantProgressAfter(async () => false);
    await failAfterDispatch(h, sid);

    h.sendToAgent.mockImplementationOnce(async () =>
      hostSendFailure('SESSION_RUNNING', '[SESSION_RUNNING] Session is already running a turn'),
    );
    await expect(
      h.coordinator.autoRetryLastError(sid, takeover.sessionTotal),
    ).resolves.toBe('resumed');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.coordinator.hasQueuedAutoResume(sid)).toBe(true);
    expect(latestProjection(h.projections).pendingQueue.some((item) => item.autoResume)).toBe(
      true,
    );

    h.setRunning(false);
    expect(h.coordinator.getAutoResumeAttemptToken(sid)).toBe(takeover.sessionTotal);
    h.coordinator.onSessionClosed(sid, { preserveAutoResumeIntent: true });
    await flush();

    expect(h.sendToAgent).toHaveBeenCalledTimes(3);
    expect(h.sendToAgent.mock.calls[2]?.[1]).toEqual({
      type: 'user',
      content: CONTINUE_AFTER_ERROR_PROMPT,
    });
    expect(h.sendToAgent.mock.calls[2]?.[3]?.persistUserMessage?.autoResume).toBe(true);
  });

  it('CONTINUE 停在 getSdkSessionId 窗口时 unexpected close 仍交回 replacement', async () => {
    const h = createHarness();
    const sid = 'idle-timeout-pre-dispatch-sdk-lookup-then-unexpected-close';
    const takeover = { ...TAKEOVER_INFO, reason: 'upstream_response_idle_timeout' };
    h.setResumableTurnErrorTakeover(takeover);
    h.setHasAssistantProgressAfter(async () => false);
    await failAfterDispatch(h, sid);

    const lookupStarted = deferred<void>();
    const lookup = deferred<string | undefined>();
    h.getSdkSessionId.mockImplementation(async () => {
      lookupStarted.resolve();
      return lookup.promise;
    });

    const retry = h.coordinator.autoRetryLastError(sid, takeover.sessionTotal);
    await lookupStarted.promise;
    await expect(retry).resolves.toBe('resumed');
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.coordinator.hasQueuedAutoResume(sid)).toBe(true);

    h.coordinator.onSessionClosed(sid, { preserveAutoResumeIntent: true });
    lookup.resolve('sdk-session');
    await flush();

    expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: CONTINUE_AFTER_ERROR_PROMPT,
    });
    expect(h.sendToAgent.mock.calls[1]?.[3]?.persistUserMessage?.autoResume).toBe(true);
  });

  it('CONTINUE 停在 beforeDispatch 窗口时 unexpected close 且 send 失败仍交回 replacement', async () => {
    const h = createHarness();
    const sid = 'idle-timeout-pre-dispatch-hook-then-unexpected-close';
    const takeover = { ...TAKEOVER_INFO, reason: 'upstream_response_idle_timeout' };
    h.setResumableTurnErrorTakeover(takeover);
    h.setHasAssistantProgressAfter(async () => false);
    await failAfterDispatch(h, sid);

    const hookStarted = deferred<void>();
    const hookRelease = deferred<void>();
    h.beforeDispatchUserTurn.mockImplementation(async () => {
      hookStarted.resolve();
      await hookRelease.promise;
    });
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      return sessionDispatchFailure('SEND/before-dispatch-unexpected-close/send');
    });

    await expect(
      h.coordinator.autoRetryLastError(sid, takeover.sessionTotal),
    ).resolves.toBe('resumed');
    await hookStarted.promise;
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.coordinator.hasQueuedAutoResume(sid)).toBe(true);

    h.coordinator.onSessionClosed(sid, { preserveAutoResumeIntent: true });
    hookRelease.resolve();
    await flush();

    expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
    expect(h.sendToAgent).toHaveBeenCalledTimes(3);
    expect(h.sendToAgent.mock.calls[2]?.[1]).toEqual({
      type: 'user',
      content: CONTINUE_AFTER_ERROR_PROMPT,
    });
    expect(h.sendToAgent.mock.calls[2]?.[3]?.persistUserMessage?.autoResume).toBe(true);
  });

  it('CONTINUE 已 vendor accept 但 send promise 未返回时 unexpected close 不得二次派发', async () => {
    const h = createHarness();
    const sid = 'idle-timeout-accept-before-close-must-not-replay';
    const takeover = { ...TAKEOVER_INFO, reason: 'upstream_response_idle_timeout' };
    h.setResumableTurnErrorTakeover(takeover);
    h.setHasAssistantProgressAfter(async () => false);
    await failAfterDispatch(h, sid);

    const sendStarted = deferred<void>();
    const sendSettled = deferred<void>();
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      sendStarted.resolve();
      await sendSettled.promise;
      return sendSuccess('maker-ipc');
    });

    await expect(
      h.coordinator.autoRetryLastError(sid, takeover.sessionTotal),
    ).resolves.toBe('resumed');
    await sendStarted.promise;
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.coordinator.hasQueuedAutoResume(sid)).toBe(true);

    h.coordinator.onSessionClosed(sid, { preserveAutoResumeIntent: true });
    sendSettled.resolve();
    await flush();

    expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.coordinator.hasQueuedAutoResume(sid)).toBe(false);
    expect(h.coordinator.getAutoResumeAttemptToken(sid)).toBeNull();
  });

  it('CONTINUE sendStarted 后 unexpected close 且 send 失败则交回 replacement', async () => {
    const h = createHarness();
    const sid = 'idle-timeout-send-started-then-unexpected-close-failed';
    const takeover = { ...TAKEOVER_INFO, reason: 'upstream_response_idle_timeout' };
    h.setResumableTurnErrorTakeover(takeover);
    h.setHasAssistantProgressAfter(async () => false);
    await failAfterDispatch(h, sid);

    const sendStarted = deferred<void>();
    const sendSettled = deferred<void>();
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      sendStarted.resolve();
      await sendSettled.promise;
      return sessionDispatchFailure('SEND/send-started-unexpected-close/send');
    });

    await expect(
      h.coordinator.autoRetryLastError(sid, takeover.sessionTotal),
    ).resolves.toBe('resumed');
    await sendStarted.promise;
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);

    h.coordinator.onSessionClosed(sid, { preserveAutoResumeIntent: true });
    sendSettled.resolve();
    await flush();

    expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
    expect(h.sendToAgent).toHaveBeenCalledTimes(3);
    expect(h.sendToAgent.mock.calls[2]?.[1]).toEqual({
      type: 'user',
      content: CONTINUE_AFTER_ERROR_PROMPT,
    });
    expect(h.sendToAgent.mock.calls[2]?.[3]?.persistUserMessage?.autoResume).toBe(true);
  });

  it.each(['before-send', 'references', 'send-failed'] as const)(
    '连续 replacement 关闭共用三次派发预算：%s',
    async (phase) => {
      const h = createHarness();
      const sid = `auto-resume-close-budget-${phase}`;
      const takeover = { ...TAKEOVER_INFO, reason: 'upstream_response_idle_timeout' };
      h.setResumableTurnErrorTakeover(takeover);
      h.setHasAssistantProgressAfter(async () => false);
      await failAfterDispatch(h, sid, makeItem('q-first', 'original long task', {
        sessionRefs: [{ sessionId: 'referenced-session' }],
      }));
      const attempts = Array.from({ length: 3 }, () => ({
        started: deferred<void>(),
        release: deferred<void>(),
      }));
      for (const attempt of attempts) {
        if (phase === 'before-send') {
          h.getSdkSessionId.mockImplementationOnce(async () => {
            attempt.started.resolve();
            await attempt.release.promise;
            return 'sdk-session';
          });
        } else if (phase === 'references') {
          h.resolveSessionReferences.mockImplementationOnce(async () => {
            attempt.started.resolve();
            await attempt.release.promise;
            return [];
          });
        } else {
          h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _opts, sendOpts) => {
            await persistQueuedUserMessage(sessionId, sendOpts);
            attempt.started.resolve();
            await attempt.release.promise;
            return sessionDispatchFailure('SEND/replacement-closed/send');
          });
        }
      }
      await expect(h.coordinator.autoRetryLastError(sid, takeover.sessionTotal)).resolves.toBe('resumed');
      for (const attempt of attempts) {
        await attempt.started.promise;
        h.coordinator.onSessionClosed(sid, { preserveAutoResumeIntent: true });
        attempt.release.resolve();
        await flush();
      }
      expect(h.onDiscardedQueuedMessage).toHaveBeenCalledTimes(1);
      expect(h.onDiscardedQueuedMessage).toHaveBeenCalledWith(
        sid, expect.objectContaining({ autoResume: true }),
      );
      expect(h.coordinator.hasQueuedAutoResume(sid)).toBe(false);
      expect(latestProjection(h.projections).pendingQueue).toEqual([]);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(phase === 'send-failed' ? 4 : 1);
    },
  );

  it.each(['pre-send-close', 'session-running'] as const)(
    '队列态 replacement 连续关闭沿用 %s 已消费的预算', async (entry) => {
      vi.useFakeTimers();
      const h = createHarness();
      const sid = `queued-auto-close-${entry}`;
      const takeover = { ...TAKEOVER_INFO, reason: 'upstream_response_idle_timeout' };
      h.setResumableTurnErrorTakeover(takeover);
      h.setHasAssistantProgressAfter(async () => false);
      await failAfterDispatch(h, sid);
      const started = deferred<void>();
      const release = deferred<void>();
      if (entry === 'pre-send-close') {
        h.getSdkSessionId.mockImplementationOnce(async () => {
          started.resolve();
          await release.promise;
          return 'sdk-session';
        });
      } else {
        h.sendToAgent.mockImplementationOnce(async () =>
          hostSendFailure('SESSION_RUNNING', '[SESSION_RUNNING] busy'),
        );
      }
      await h.coordinator.autoRetryLastError(sid, takeover.sessionTotal);
      if (entry === 'pre-send-close') {
        await started.promise;
        h.coordinator.onSessionClosed(sid, { preserveAutoResumeIntent: true });
      } else {
        await flush();
      }
      // Both entry paths have spent one attempt and returned CONTINUE to the
      // queue. Close replacements synchronously before the scheduled drain.
      expect(latestProjection(h.projections).pendingQueue.some((item) => item.autoResume)).toBe(true);
      h.coordinator.onSessionClosed(sid, { preserveAutoResumeIntent: true });
      expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
      h.coordinator.onSessionClosed(sid, { preserveAutoResumeIntent: true });
      expect(h.onDiscardedQueuedMessage).toHaveBeenCalledTimes(1);
      expect(h.coordinator.hasQueuedAutoResume(sid)).toBe(false);
      // The host owns final token settlement; this harness spies on that
      // boundary rather than installing register.ts's bookkeeping callback.
      expect(h.onDiscardedQueuedMessage).toHaveBeenCalledWith(sid, expect.objectContaining({
        autoResume: true, autoResumeInfo: expect.objectContaining({ sessionTotal: takeover.sessionTotal }),
      }));
      release.resolve();
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(entry === 'pre-send-close' ? 1 : 2);
    },
  );

  it('CONTINUE sendStarted 后 unexpected close 且 TurnDispatchUnconfirmedError 不得二次派发', async () => {
    const h = createHarness();
    const sid = 'idle-timeout-send-started-then-unconfirmed-must-not-replay';
    const takeover = { ...TAKEOVER_INFO, reason: 'upstream_response_idle_timeout' };
    h.setResumableTurnErrorTakeover(takeover);
    h.setHasAssistantProgressAfter(async () => false);
    await failAfterDispatch(h, sid);

    const sendStarted = deferred<void>();
    const sendSettled = deferred<void>();
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      sendStarted.resolve();
      await sendSettled.promise;
      throw turnDispatchUnconfirmedError(
        `Session ${sessionId} terminated before provider acceptance could be reconciled`,
      );
    });

    await expect(
      h.coordinator.autoRetryLastError(sid, takeover.sessionTotal),
    ).resolves.toBe('resumed');
    await sendStarted.promise;
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);

    h.coordinator.onSessionClosed(sid, { preserveAutoResumeIntent: true });
    sendSettled.resolve();
    await flush();

    expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.coordinator.hasQueuedAutoResume(sid)).toBe(false);
    expect(h.coordinator.getAutoResumeAttemptToken(sid)).toBeNull();
    expect(h.persistTerminalSendError).toHaveBeenCalledWith(
      sid,
      expect.stringContaining('terminated before provider acceptance'),
    );
    expect(h.onUnconfirmedAutoResumeTurn).toHaveBeenCalledTimes(1);
    expect(h.onUnconfirmedAutoResumeTurn).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ autoResume: true }),
    );
  });

  it('idle timeout 接管是 continuation-only，empty-response 不是', async () => {
    const idle = createHarness();
    const idleSid = 'continuation-only-idle-timeout';
    idle.setResumableTurnErrorTakeover({
      ...TAKEOVER_INFO,
      reason: 'upstream_response_idle_timeout',
    });
    await failAfterDispatch(idle, idleSid);
    expect(idle.coordinator.isContinuationOnlyAutoResume(idleSid)).toBe(true);

    const generic = createHarness();
    const genericSid = 'generic-empty-response-not-continuation-only';
    generic.setResumableTurnErrorTakeover({ ...TAKEOVER_INFO, reason: 'empty-response' });
    await failAfterDispatch(generic, genericSid);
    expect(generic.coordinator.isContinuationOnlyAutoResume(genericSid)).toBe(false);
  });

  it('显式 close 在 sendStarted 且已落库窗口丢弃隐藏 CONTINUE,不留 recovery', async () => {
    const h = createHarness();
    const sid = 'idle-timeout-send-started-persisted-plain-close-discards';
    const takeover = { ...TAKEOVER_INFO, reason: 'upstream_response_idle_timeout' };
    h.setResumableTurnErrorTakeover(takeover);
    h.setHasAssistantProgressAfter(async () => false);
    await failAfterDispatch(h, sid);

    const sendStarted = deferred<void>();
    const sendSettled = deferred<void>();
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      sendStarted.resolve();
      await sendSettled.promise;
      return sessionDispatchFailure('SEND/send-started-explicit-close/send');
    });

    await expect(
      h.coordinator.autoRetryLastError(sid, takeover.sessionTotal),
    ).resolves.toBe('resumed');
    await sendStarted.promise;
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.coordinator.hasQueuedAutoResume(sid)).toBe(true);

    h.coordinator.onSessionClosed(sid);
    sendSettled.resolve();
    await flush();

    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ autoResume: true }),
    );
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.coordinator.hasQueuedAutoResume(sid)).toBe(false);
    expect(h.coordinator.getAutoResumeAttemptToken(sid)).toBeNull();
    expect(latestProjection(h.projections).recovery?.kind).not.toBe('active-turn');
  });

  it('显式 close 仍丢弃尚未派发的隐藏 CONTINUE', async () => {
    const h = createHarness();
    const sid = 'idle-timeout-pre-dispatch-plain-close-discards';
    const takeover = { ...TAKEOVER_INFO, reason: 'upstream_response_idle_timeout' };
    h.setResumableTurnErrorTakeover(takeover);
    h.setHasAssistantProgressAfter(async () => false);
    await failAfterDispatch(h, sid);

    const lookupStarted = deferred<void>();
    const lookup = deferred<string | undefined>();
    h.getSdkSessionId.mockImplementation(async () => {
      lookupStarted.resolve();
      return lookup.promise;
    });

    await expect(
      h.coordinator.autoRetryLastError(sid, takeover.sessionTotal),
    ).resolves.toBe('resumed');
    await lookupStarted.promise;

    h.coordinator.onSessionClosed(sid);
    lookup.resolve('sdk-session');
    await flush();

    expect(h.onDiscardedQueuedMessage).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ autoResume: true }),
    );
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.coordinator.hasQueuedAutoResume(sid)).toBe(false);
  });

  it('provider rebuild close 保留自动续跑意图，并仍由现有 retry 路径补发', async () => {
    const h = createHarness();
    const sid = 'takeover-preserved-across-provider-rebuild';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    h.setHasAssistantProgressAfter(async () => true);
    await failAfterDispatch(h, sid);

    h.coordinator.onSessionClosed(sid, { preserveAutoResumeIntent: true });
    await flush();

    expect(h.coordinator.isAutoResumePending(sid)).toBe(true);
    expect(h.coordinator.getAutoResumeAttemptToken(sid)).toBe(TAKEOVER_INFO.sessionTotal);
    expect(latestProjection(h.projections)).toMatchObject({
      error: null,
      recovery: { kind: 'active-turn' },
      autoResumePending: TAKEOVER_INFO,
    });

    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('resumed');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(latestProjection(h.projections).autoResumePending).toBeUndefined();
  });

  it('plain session close 仍 supersede 自动续跑 token', async () => {
    const h = createHarness();
    const sid = 'takeover-superseded-by-plain-close';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    await failAfterDispatch(h, sid);

    h.coordinator.onSessionClosed(sid);
    await flush();

    expect(h.coordinator.getAutoResumeAttemptToken(sid)).toBeNull();
    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('superseded');
  });

  it('host 不接管时照常呈现错误(默认行为不变)', async () => {
    const h = createHarness();
    const sid = 'no-takeover-keeps-banner';
    await failAfterDispatch(h, sid);

    const projection = latestProjection(h.projections);
    expect(projection.error).toBe(truncationMessage);
    expect(projection.autoResumePending).toBeUndefined();
  });

  it('补发发出时清 autoResumePending(交棒给「已自动继续」分隔条)', async () => {
    const h = createHarness();
    const sid = 'takeover-clears-on-dispatch';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    h.setHasAssistantProgressAfter(async () => true);
    await failAfterDispatch(h, sid);
    expect(latestProjection(h.projections).autoResumePending).toEqual(TAKEOVER_INFO);

    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('resumed');
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.autoResumePending).toBeUndefined();
    expect(projection.error).toBeNull();
  });

  it.each(['allow', 'reject', 'close'] as const)(
    'keeps recovery projected through drained preparation and settles on %s', async (outcome) => {
      const h = createHarness();
      const sid = `takeover-preparing-${outcome}`;
      h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
      h.setHasAssistantProgressAfter(async () => true);
      await failAfterDispatch(h, sid);
      const screen = deferred<{ action: 'allow' }>();
      h.setScreenUserMessage(() => screen.promise);
      await h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal);
      await flush();
      expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
      expect(h.coordinator.getProjection(sid).autoResumePending).toEqual(TAKEOVER_INFO);
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);
      if (outcome === 'close') {
        h.coordinator.onSessionClosed(sid);
        expect(h.coordinator.getProjection(sid).autoResumePending).toBeUndefined();
      }
      if (outcome === 'reject') screen.reject(new Error('preparation failed'));
      else screen.resolve({ action: 'allow' });
      await flush();
      expect(h.coordinator.getProjection(sid).autoResumePending).toBeUndefined();
      expect(h.sendToAgent).toHaveBeenCalledTimes(outcome === 'allow' ? 2 : 1);
    },
  );

  it('abandonAutoResume 带 message → 错误回落成横幅', async () => {
    const h = createHarness();
    const sid = 'abandon-surfaces-banner';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    await failAfterDispatch(h, sid);

    h.coordinator.abandonAutoResume(sid, truncationMessage);
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.autoResumePending).toBeUndefined();
    expect(projection.error).toBe(truncationMessage);
    expect(projection.recovery?.kind).toBe('active-turn');
  });

  it('abandonAutoResume 不带 message → 只收提示,不弹横幅(用户已自己接手)', async () => {
    const h = createHarness();
    const sid = 'abandon-silently';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    await failAfterDispatch(h, sid);

    h.coordinator.abandonAutoResume(sid);
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.autoResumePending).toBeUndefined();
    expect(projection.error).toBeNull();
  });

  it('退避窗口内用户自己发消息 → 接管态立即清除(isAutoResumePending 同步反映)', async () => {
    const h = createHarness();
    const sid = 'takeover-cleared-by-user-send';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    await failAfterDispatch(h, sid);
    expect(h.coordinator.isAutoResumePending(sid)).toBe(true);

    h.coordinator.enqueue(sid, makeItem('q-user', 'user takes over'));
    await flush();

    // 这条不变量是 host 抑制 error 落库的判据:清晚了会把用户新 turn 的失败一起压掉。
    expect(h.coordinator.isAutoResumePending(sid)).toBe(false);
    expect(latestProjection(h.projections).autoResumePending).toBeUndefined();
  });

  it('用户点「忽略」也清接管态', async () => {
    const h = createHarness();
    const sid = 'takeover-cleared-by-clear-error';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    await failAfterDispatch(h, sid);
    h.onUserEnqueue.mockClear();

    h.coordinator.clearError(sid);
    await flush();

    expect(h.coordinator.isAutoResumePending(sid)).toBe(false);
    expect(h.onUserEnqueue, 'host 必须先释放退避簿记与 Agent Island filter').toHaveBeenCalledWith(
      sid,
    );
  });

  it('recovery 已被用户清掉时 autoRetryLastError 返回 false(调用方据此回滚额度)', async () => {
    const h = createHarness();
    const sid = 'auto-retry-superseded';
    h.setHasAssistantProgressAfter(async () => true);
    await failAfterDispatch(h, sid);

    // 退避窗口内用户自己点了「忽略」。
    h.coordinator.clearError(sid);
    await flush();

    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('superseded');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  });

  /**
   * 「terminal error 早于用户气泡落库完成」这条时序:接管决策只能等到落库完成
   * (recovery 留不留得住是前提),但红横幅与 error 行落库都发生在决策之前。
   * 下面四条锁的就是这段窗口 —— 候选期一律先按住,决策落定后按结果放行。
   */
  it('候选期 activeTurn 被顶替(同轮 steer)→ 仍要通知 host 补落 error 行', async () => {
    // activeTurn 被换掉后,drain 会在 isActiveTurnCurrent 处早返、跳过后面所有清理,而 host
    // 那边 error 行早就被压住了 —— 不在早返之前补落,那次中断在历史里彻底消失(codex P1)。
    const h = createHarness();
    const sid = 'deferred-stale-active-flushes';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    let releasePersist: () => void = () => {};
    mocks.createMessage.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releasePersist = resolve;
      });
      return {};
    });

    h.coordinator.enqueue(sid, makeItem('q-first', 'original long task'));
    await flush();
    h.coordinator.onTurnEvent(sid, 'error', truncationMessage, truncationSignals);
    await flush();
    expect(h.coordinator.isAutoResumeDeferred(sid)).toBe(true);

    // 同轮 steer 被接受 → activeTurn 换成新对象,原 drain 的后续步骤全部失效。
    void h.coordinator.steer(sid, makeItem('q-steer', '顺手补一句'));
    await flush();
    releasePersist();
    await flush();

    expect(h.onResumableTurnErrorDiscarded).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ surfaceError: false, owner: expect.any(Object) }),
    );
  });

  it('在途重试的刹车:await 读库期间接管态被清(会话关闭)→ 判 superseded,不补发', async () => {
    // 定时器 fire 那一刻就从 map 里摘掉了,此后 autoRetryLastError 还要 await 读库判产出。
    // 会话在那段窗口里关掉时 cancelScheduledAutoResume 已经无从取消,而 onSessionClosed
    // 刻意保留 recovery(手动重试入口),只看 recovery 会让补发把会话重新拉起来(codex P1)。
    // teardown 清接管态 → coordinator 在 await 之后复核并收手。
    const h = createHarness();
    const sid = 'auto-retry-inflight-brake';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    let releaseProgressQuery: () => void = () => {};
    h.setHasAssistantProgressAfter(async () => {
      await new Promise<void>((resolve) => {
        releaseProgressQuery = resolve;
      });
      return true;
    });
    await failAfterDispatch(h, sid);
    expect(h.coordinator.isAutoResumePending(sid)).toBe(true);

    const sendCallsBefore = h.sendToAgent.mock.calls.length;
    const retry = h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal);
    await flush();
    // 读库还没回来时会话被关掉 → teardown 清接管态(abandonAutoResume 不带 message)。
    h.coordinator.abandonAutoResume(sid);
    releaseProgressQuery();

    await expect(retry).resolves.toBe('superseded');
    await flush();
    expect(h.sendToAgent.mock.calls.length, '不许往已经终止的会话补发续跑').toBe(sendCallsBefore);
  });

  it('延后结算:候选期不发布 error(一帧都不闪),接管后只有活动行', async () => {
    const h = createHarness();
    const sid = 'deferred-takeover-no-flash';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    let releasePersist: () => void = () => {};
    mocks.createMessage.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releasePersist = resolve;
      });
      return {};
    });

    h.coordinator.enqueue(sid, makeItem('q-first', 'original long task'));
    await flush();
    h.coordinator.onTurnEvent(sid, 'error', truncationMessage, truncationSignals);
    await flush();
    // 候选判定为真 → 决策未定这段窗口里**不许**出现红横幅(greptile P1)。
    expect(
      latestProjection(h.projections).error,
      '决策未定就弹横幅 = 接管成功时用户已经先看过一帧红',
    ).toBeNull();
    expect(h.coordinator.isAutoResumeDeferred(sid), 'host 据此把 error 行也一起按住').toBe(true);

    releasePersist();
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.autoResumePending).toEqual(TAKEOVER_INFO);
    expect(projection.error, '接管后必须没有红横幅').toBeNull();
    expect(h.coordinator.isAutoResumeDeferred(sid), '已决策 → 不再是候选态').toBe(false);
    expect(h.onResumableTurnErrorDiscarded, '接管成立就不该通知补落').not.toHaveBeenCalled();
  });

  it('延后结算:host 拒绝接管 → 横幅回落,并通知 host 补落被按住的 error 行', async () => {
    // 额度耗尽 / 熔断 / 开关关闭都走这里。被按住的 error 行如果没人补落,那次中断在
    // 历史里彻底消失(不变量 I2)。
    const h = createHarness();
    const sid = 'deferred-decline-flushes';
    h.setResumableTurnErrorTakeover(null);
    let releasePersist: () => void = () => {};
    mocks.createMessage.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releasePersist = resolve;
      });
      return {};
    });

    h.coordinator.enqueue(sid, makeItem('q-first', 'original long task'));
    await flush();
    h.coordinator.onTurnEvent(sid, 'error', truncationMessage, truncationSignals);
    await flush();
    expect(latestProjection(h.projections).error).toBeNull();

    releasePersist();
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.autoResumePending ?? null).toBeNull();
    expect(projection.error, '不接管就得把横幅还给用户').toBe(truncationMessage);
    expect(h.onResumableTurnErrorDiscarded).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ surfaceError: true, owner: expect.any(Object) }),
    );
  });

  it('延后结算:候选窗口里用户自己发了消息 → 不接管、不消耗额度,回落成常规错误', async () => {
    // 用户的 enqueue 发生在接管决策**之前**,清接管态清不到这条(它还没接管)。不作废
    // 的话延后结算会再接管一次,把一条隐藏续跑指令插到用户那条消息前面(greptile P1)。
    const h = createHarness();
    const sid = 'deferred-superseded-by-user';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    let releasePersist: () => void = () => {};
    mocks.createMessage.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releasePersist = resolve;
      });
      return {};
    });

    h.coordinator.enqueue(sid, makeItem('q-first', 'original long task'));
    await flush();
    h.coordinator.onTurnEvent(sid, 'error', truncationMessage, truncationSignals);
    await flush();
    // 用户在这一小段窗口里自己发了新消息。
    h.coordinator.enqueue(sid, makeItem('q-user', '换个思路重来'));
    await flush();

    releasePersist();
    await flush();

    const projection = latestProjection(h.projections);
    expect(projection.autoResumePending ?? null, '用户已接手 → 不该再显示重连').toBeNull();
    expect(projection.error, '回落成常规错误呈现,让用户自己决定要不要续跑').toBe(truncationMessage);
    expect(h.onResumableTurnError, '连问都不该问(不消耗额度)').not.toHaveBeenCalled();
    expect(h.onResumableTurnErrorDiscarded).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ surfaceError: false, owner: expect.any(Object) }),
    );
  });

  it('退避窗口里用户自己发了消息 → autoRetryLastError 判 superseded(不抢在他前面代发)', async () => {
    // recovery 不会被 enqueue 清掉(队列的 drain 恰恰被 recovery 挡着),所以只看 recovery
    // 会让定时器到点仍然代发一条隐藏续跑指令,插在用户消息前面且完全不可见(greptile P1)。
    const h = createHarness();
    const sid = 'auto-retry-superseded-by-enqueue';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    h.setHasAssistantProgressAfter(async () => true);
    await failAfterDispatch(h, sid);
    expect(latestProjection(h.projections).autoResumePending).toEqual(TAKEOVER_INFO);

    h.coordinator.enqueue(sid, makeItem('q-user', '先看看这个'));
    await flush();
    expect(h.coordinator.isAutoResumePending(sid), 'enqueue 同步撤掉接管态').toBe(false);

    const sendCallsBefore = h.sendToAgent.mock.calls.length;
    await expect(
      h.coordinator.autoRetryLastError(sid, TAKEOVER_INFO.sessionTotal),
    ).resolves.toBe('superseded');
    await flush();
    expect(h.sendToAgent.mock.calls.length, '不许在用户消息之前插一条自动续跑').toBe(
      sendCallsBefore,
    );
  });

  it('延后结算:非候选错误照旧立刻呈现(确定性失败不受本机制影响)', async () => {
    const h = createHarness();
    const sid = 'deferred-non-candidate';
    h.setResumableTurnErrorCandidate(() => false);
    let releasePersist: () => void = () => {};
    mocks.createMessage.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releasePersist = resolve;
      });
      return {};
    });

    h.coordinator.enqueue(sid, makeItem('q-first', 'original long task'));
    await flush();
    h.coordinator.onTurnEvent(sid, 'error', 'Invalid API key', {
      sdkError: 'authentication_failed',
    });
    await flush();
    expect(latestProjection(h.projections).error, '认证失效必须立刻报,不许被按住').toBe(
      'Invalid API key',
    );
    expect(h.coordinator.isAutoResumeDeferred(sid)).toBe(false);

    releasePersist();
    await flush();
    expect(h.onResumableTurnErrorDiscarded, '没按住过就不该通知补落').not.toHaveBeenCalled();
  });

  it('延后结算:用户气泡落库失败 → 被按住的 error 行仍要补落', async () => {
    // 这条 error 永远走不到接管决策(recovery 已清),host 侧压住的行必须有人补落。
    const h = createHarness();
    const sid = 'deferred-persist-failed-flushes';
    h.setResumableTurnErrorTakeover(TAKEOVER_INFO);
    let rejectPersist: (err: Error) => void = () => {};
    mocks.createMessage.mockImplementationOnce(async () => {
      await new Promise<void>((_resolve, reject) => {
        rejectPersist = reject;
      });
      return {};
    });

    h.coordinator.enqueue(sid, makeItem('q-first', 'original long task'));
    await flush();
    h.coordinator.onTurnEvent(sid, 'error', truncationMessage, truncationSignals);
    await flush();
    expect(h.coordinator.isAutoResumeDeferred(sid)).toBe(true);

    rejectPersist(new Error('disk full'));
    await flush();

    expect(h.onResumableTurnErrorDiscarded).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ surfaceError: true, owner: expect.any(Object) }),
    );
    expect(h.onResumableTurnError, '落库失败就没有可续跑的目标,不该消耗额度').not.toHaveBeenCalled();
  });
});

describe('usage-limit wait (ordinary tasks)', () => {
  // #13900, unit: one terminal from a directly dispatched session input used to have no
  // recovery. Restore the wait into a fresh coordinator and observe the actual retry's
  // authority, its wire options, and cancellation. Queued input keeps its existing scope.
  it.each(['direct', 'script', 'originless', 'cancelled', 'queued'] as const)('recovers %s session input within its original scope', async mode => {
    const sid = 'limited-task';
    const runtime = { instanceId: 'live' };
    const h = createHarness();
    h.setTurnSessionIdentity(runtime);
    h.setTurnGeneration(1);
    const item = makeItem('mail', 'inspect fixtures', {
      ...(mode === 'originless' ? {} : {
        origin: mode === 'script'
          ? { kind: 'scheduler', scheduleId: 'script', scheduleName: 'PR review' }
          : { kind: 'session', senderSessionId: 'sender', displayText: 'inspect fixtures' },
      }),
      autoReviewUserText: { kind: 'agent-request' },
    });
    if (mode === 'queued') {
      h.coordinator.enqueue(sid, item);
      await flush();
    } else {
      h.coordinator.rememberDirectSessionInput(runtime, 1, item, h.coordinator.getInputAbortSignal(sid),
        { permissionMode: 'auto', planMode: false });
    }
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'five-hour limit', LIMIT_SIGNALS,
      { sessionInstanceId: 'live', sessionTurnGeneration: 1 });
    const token = h.onUsageLimitedTurnError.mock.calls.at(-1)?.[3];
    expect(token).toBeTypeOf('number');
    const saved = h.coordinator.snapshotUsageLimitRecovery(sid, token!)!;
    expect(saved.item.origin).toEqual(item.origin);
    const restored = createHarness();
    const lease = restored.coordinator.restoreUsageLimitRecovery(sid, JSON.parse(JSON.stringify(saved)), 0)!;
    restored.setHasAssistantProgressAfter(async () => false);
    expect(restored.coordinator.armUsageLimitWait(sid, lease, 9_000_000)).toBe(true);
    if (mode === 'cancelled') restored.coordinator.cancelUsageLimitWait(sid, lease);
    const result = await restored.coordinator.continueAfterUsageLimitReset(sid, lease, INFO);
    await flush();
    if (mode === 'cancelled') {
      expect(result).toBe('superseded');
      expect(restored.sendToAgent).not.toHaveBeenCalled();
      return;
    }
    expect(result).toBe('resumed');
    expect(restored.sendToAgent.mock.lastCall?.[3].persistUserMessage?.origin).toEqual(item.origin);
    expect(restored.coordinator.isActiveInputAccountScoped(sid)).toBe(mode === 'queued');
    expect(restored.coordinator.isActiveInputOwnerContinuation(sid)).toBe(false);
    if (mode !== 'queued') expect(restored.sendToAgent.mock.lastCall?.[3]).toMatchObject({
      directSessionRecovery: { permissionMode: 'auto', planMode: false }, [AUTO_REVIEW_USER_INTENT]: '',
    });
  });

  // 测试价值：验证 send_to_session 直投遇到过载/可切换错误时接入 active-turn 恢复（含自愈、供应商组和手动 Retry），
  // 其余终态错误也打开 errorCanContinue 避免横幅无按钮；依据 usage-limit-auto-continue.md 与真实 #14052 过载截图事故；
  // 此前仅测试了 LIMIT_SIGNALS，直投过载和非限额失败均会落空；生产入口 AgentInputCoordinator.onTurnEvent；
  // 最小失败输入为 rememberDirectSessionInput + upstream-overload / invalid_request 终态；tier: unit。
  it.each(['overload-resumable', 'script-overload', 'originless-overload', 'provider-group-switch', 'non-resumable', 'originless-non-resumable'] as const)(
    'handles direct send_to_session terminal errors for %s without losing retry or authority fences',
    async scenario => {
      const sid = `direct-send-${scenario}`;
      const runtime = { instanceId: 'live-direct' };
      const providerGroupSwitchCandidate = vi.fn(() => scenario === 'provider-group-switch' ? 'overload' as const : null);
      const nonResumable = scenario.endsWith('non-resumable');
      const resumable = !nonResumable && scenario !== 'provider-group-switch';
      const h = createHarness({ providerGroupSwitchCandidate });
      h.setTurnSessionIdentity(runtime);
      h.setTurnGeneration(2);
      h.setResumableTurnErrorCandidate(signals =>
        resumable && signals.reason === 'upstream-overload');
      if (resumable) h.setResumableTurnErrorTakeover(INFO);
      const item = makeItem('mail-direct', 'follow up PR #14052', {
        ...(scenario.startsWith('originless-') ? {} : {
          origin: scenario === 'script-overload'
            ? { kind: 'scheduler', scheduleId: 'script', scheduleName: 'PR review' }
            : { kind: 'session', senderSessionId: 'sender', displayText: 'follow up PR #14052' },
        }),
        autoReviewUserText: { kind: 'agent-request' },
      });
      h.coordinator.rememberDirectSessionInput(runtime, 2, item, h.coordinator.getInputAbortSignal(sid),
        { permissionMode: 'auto', planMode: false });
      h.setRunning(false);
      const signals = nonResumable
        ? { sdkError: 'invalid_request', errorStatus: 400 }
        : { reason: 'upstream-overload', codexErrorInfo: 'serverOverloaded' };
      const message = nonResumable
        ? 'Prompt invalid'
        : 'Selected model is at capacity. Please try a different model.';
      h.coordinator.onTurnEvent(sid, 'error', message, signals,
        { sessionInstanceId: 'live-direct', sessionTurnGeneration: 2 });

      const projection = latestProjection(h.projections);
      if (resumable) {
        expect(h.onResumableTurnError).toHaveBeenCalledTimes(1);
        expect(projection.autoResumePending).toEqual(INFO);
        expect(projection.recovery?.kind).toBe('active-turn');
        h.setHasAssistantProgressAfter(async () => false);
        await expect(h.coordinator.autoRetryLastError(sid, INFO.sessionTotal)).resolves.toBe('resumed');
        await flush();
        expect(h.coordinator.isActiveInputAccountScoped(sid)).toBe(false);
        expect(h.sendToAgent.mock.lastCall?.[3].persistUserMessage?.origin).toEqual(item.origin);
        expect(h.sendToAgent.mock.lastCall?.[3]).toMatchObject({
          directSessionRecovery: { permissionMode: 'auto', planMode: false },
          [AUTO_REVIEW_USER_INTENT]: '',
        });
      } else if (scenario === 'provider-group-switch') {
        expect(h.onUsageLimitedTurnError).toHaveBeenCalledTimes(1);
        expect(projection.recovery?.kind).toBe('active-turn');
        expect(h.coordinator.getProviderGroupSwitchHoldId(sid)).not.toBeNull();
      } else {
        expect(projection.recovery).toBeNull();
        expect(projection.error).toBe(message);
        expect(projection.errorCanContinue).toBe(true);
      }
    },
  );

  // 测试价值：验证供应商组外部恢复预算耗尽未能登记 hold 时，过载错误立刻回退交给自动续跑/智能路由接管，
  // 且投影不闪现红横幅（error 保持 null）；此前 preferProviderGroup 跳过 onResumableTurnError 后若
  // claimExternalAutomaticRecovery 返回 false 会直接漏接报错。生产入口 AgentInputCoordinator.onTurnEvent；
  // 最小失败输入为 providerGroupSwitchCandidate='overload' + claimExternalAutomaticRecovery=false；tier: unit。
  it('falls back to resumable auto-resume when provider-group overload cannot claim a switch hold', async () => {
    const sid = 'provider-group-overload-budget-fallback';
    const claimExternalAutomaticRecovery = vi.fn(() => false);
    const h = createHarness({
      providerGroupSwitchCandidate: () => 'overload',
      claimExternalAutomaticRecovery,
    });
    h.setResumableTurnErrorCandidate(() => true);
    h.setResumableTurnErrorTakeover(INFO);
    h.coordinator.enqueue(sid, makeItem('u1', 'keep going'));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(
      sid,
      'error',
      'Selected model is at capacity. Please try a different model.',
      { reason: 'upstream-overload', codexErrorInfo: 'serverOverloaded' },
    );

    const projection = latestProjection(h.projections);
    expect(claimExternalAutomaticRecovery).toHaveBeenCalledTimes(1);
    expect(h.onResumableTurnError).toHaveBeenCalledTimes(1);
    expect(h.coordinator.getProviderGroupSwitchHoldId(sid)).toBeNull();
    expect(projection.autoResumePending).toEqual(INFO);
    expect(projection.error).toBeNull();
    expect(h.onUsageLimitedTurnError).not.toHaveBeenCalled();
  });

  // Standard regression: both recovery shapes must shed the dead FireContext before
  // auto/manual/cancelled-wait dispatch, or a later ordinary error loses manual Retry.
  it.each(
    (['active-turn', 'queue-head'] as const).flatMap(kind =>
      (['auto', 'manual', 'cancel'] as const).map(action => ({ kind, action }))),
  )('restores scheduled $kind quota recovery via $action without replaying the dead run context', async ({ kind, action }) => {
    const original = createHarness(); const sid = 'restarted-quota';
    if (kind === 'queue-head') {
      original.sendToAgent.mockRejectedValueOnce(new ProviderGroupUsageLimitError({ resetAtMs: 5_000_000 }));
    }
    original.coordinator.enqueue(sid, makeItem('input', 'work', {
      origin: { kind: 'scheduler', scheduleId: 'sch', scheduleName: 'Check', runId: 'old-run' },
    }));
    await flush(); original.setRunning(false);
    if (kind === 'active-turn') original.coordinator.onTurnEvent(sid, 'error', 'weekly limit', LIMIT_SIGNALS);
    const token = original.onUsageLimitedTurnError.mock.calls.at(-1)?.[3] as number;
    const snapshot = original.coordinator.snapshotUsageLimitRecovery(sid, token)!;
    expect(snapshot.kind).toBe(kind);
    const groupCandidate = vi.fn(() => 'usage-limit' as const);
    const restarted = createHarness({ providerGroupSwitchCandidate: groupCandidate });
    restarted.setHasAssistantProgressAfter(async () => true);
    // Also cover restoration when the same queued input is already in memory.
    if (kind === 'queue-head' && action === 'cancel') {
      restarted.coordinator.setInteractionLock(sid, 'restore-test', true);
      restarted.coordinator.enqueue(sid, snapshot.item);
      await flush();
    }
    const restored = restarted.coordinator.restoreUsageLimitRecovery(sid, snapshot, restarted.coordinator.getGeneration(sid))!;
    // The host must still validate the original schedule on restart, without
    // sending the expired runId back to the runner. A manual retry owns no lease.
    expect(restarted.coordinator.scheduledQuotaOrigin(sid)).toEqual(snapshot.item.origin);
    expect(restarted.coordinator.snapshotUsageLimitRecovery(sid, restored)?.item.origin).toEqual(snapshot.item.origin);
    const realSend = restarted.sendToAgent.getMockImplementation()!;
    restarted.sendToAgent.mockImplementationOnce(async (...args) => {
      expect(restarted.coordinator.scheduledQuotaOrigin(sid, args[3].persistUserMessage?.clientId))
        .toEqual(action === 'auto' ? snapshot.item.origin : undefined);
      return realSend(...args);
    });
    restarted.coordinator.setInteractionLock(sid, 'restore-test', false);
    // The saved record still owns schedule deduplication until it is consumed.
    expect(snapshot.item.origin).toMatchObject({ runId: 'old-run' });
    expect(restarted.coordinator.getProjection(sid).error).toBe(snapshot.error);
    expect(restarted.coordinator.armUsageLimitWait(sid, restored, 9_000_000)).toBe(true);
    if (action === 'auto') await restarted.coordinator.continueAfterUsageLimitReset(sid, restored, INFO);
    else {
      if (action === 'cancel') restarted.coordinator.cancelUsageLimitWait(sid, restored);
      await restarted.coordinator.retryLastError(sid);
    }
    await flush();
    expect(restarted.sendToAgent).toHaveBeenCalledOnce();
    expect(restarted.sendToAgent.mock.calls[0][1]).toMatchObject({ content: kind === 'active-turn' ? CONTINUE_AFTER_ERROR_PROMPT : 'work' });
    expect(await restarted.coordinator.continueAfterUsageLimitReset(sid, restored, INFO)).toBe('superseded');
    restarted.setRunning(false);
    // Restored automatic work must retain quota classification on a second limit.
    restarted.coordinator.onTurnEvent(sid, 'error', action === 'auto' ? 'weekly limit' : 'ordinary failure',
      action === 'auto' ? LIMIT_SIGNALS : { sdkError: 'authentication_failed' });
    restarted.coordinator.onTurnEvent(sid, 'done');
    await flush();
    expect(restarted.coordinator.getProjection(sid).recovery?.kind).toBe('active-turn');
    if (action === 'auto') {
      expect(groupCandidate).not.toHaveBeenCalled();
      expect(restarted.coordinator.getProviderGroupSwitchHoldId(sid)).toBeNull();
      expect(restarted.coordinator.scheduledQuotaOrigin(sid)).toEqual(snapshot.item.origin);
      const nextToken = restarted.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(restarted.coordinator.snapshotUsageLimitRecovery(sid, nextToken)?.item.origin).toEqual(snapshot.item.origin);
    }
    await restarted.coordinator.retryLastError(sid); await flush();
    expect(restarted.sendToAgent).toHaveBeenCalledTimes(2);
    expect(restarted.sendToAgent.mock.calls[0][3].origin).toBeUndefined();
  });

  it('does not restore across clear, and unloads runtime waiting for a later owner activation', async () => {
    const h = createHarness(); const sid = 'unloaded-quota';
    const snapshot = { kind: 'active-turn' as const, item: makeItem('input', 'work'), error: 'weekly limit' };
    const generation = h.coordinator.getGeneration(sid);
    h.coordinator.clearSession(sid);
    expect(h.coordinator.restoreUsageLimitRecovery(sid, snapshot, generation)).toBeNull();
    const token = h.coordinator.restoreUsageLimitRecovery(sid, snapshot, h.coordinator.getGeneration(sid))!;
    h.coordinator.unloadUsageLimitRecovery(sid, token);
    expect(h.coordinator.getProjection(sid).recovery).toBeNull();
    expect(h.coordinator.restoreUsageLimitRecovery(sid, snapshot, h.coordinator.getGeneration(sid))).not.toBeNull();
  });

  // Standard regression: register restores the quota recovery inside loadQueueSnapshot.
  // The saved continuation must run once while ordinary restored inputs stay paused in FIFO order.
  it.each(['active-turn', 'queue-head'] as const)('resumes restored %s quota input without releasing its paused tail', async (kind) => {
    const h = createHarness(); const sid = `restored-quota-tail-${kind}`;
    const snapshot = { kind, item: makeItem('quota-input', 'original work'), error: 'weekly limit' };
    let token!: number;
    h.setHasAssistantProgressAfter(async () => false);
    h.setLoadQueueSnapshot(async () => {
      token = h.coordinator.restoreUsageLimitRecovery(sid, snapshot, h.coordinator.getGeneration(sid))!;
      return [makeItem('tail-1', 'next work'), makeItem('tail-2', 'last work')];
    });
    await h.coordinator.ensureQueueRestored(sid);
    expect(h.coordinator.getProjection(sid).queuePaused).toBe(true);
    expect(h.coordinator.armUsageLimitWait(sid, token, 9_000_000)).toBe(true);
    expect(await h.coordinator.continueAfterUsageLimitReset(sid, token, INFO)).toBe('resumed');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(h.sendToAgent.mock.calls[0][1]).toMatchObject({ content: 'original work' });
    // A second quota failure must use the same permission to retry without opening the tail.
    h.setRunning(false); h.coordinator.onTurnEvent(sid, 'error', 'weekly limit', LIMIT_SIGNALS);
    const nextToken = h.onUsageLimitedTurnError.mock.calls.at(-1)?.[3] as number;
    expect(h.coordinator.armUsageLimitWait(sid, nextToken, 10_000_000)).toBe(true);
    expect(await h.coordinator.continueAfterUsageLimitReset(sid, nextToken, INFO)).toBe('resumed');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    h.setRunning(false); h.coordinator.onTurnEvent(sid, 'done'); await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    const projection = h.coordinator.getProjection(sid);
    expect(projection.queuePaused).toBe(true);
    expect(projection.pendingQueue.map(item => item.clientId)).toEqual(['tail-1', 'tail-2']);
  });

  // Unit regression: missing supplier run after first dispatch has uncertain local tool
  // effects, even when no output arrived. Never clone the original message on recovery.
  it.each(['continue', 'stop', 'close', 'delete', 'other-error'] as const)('supplier restart continuation is once-only and respects %s', async action => {
    const h = createHarness({ providerGroupSwitchCandidate: () => 'unavailable' });
    const sid = 'supplier-restart';
    h.setHasAssistantProgressAfter(async () => action === 'other-error');
    const continues = action === 'continue' || action === 'other-error';
    h.coordinator.enqueue(sid, makeItem('original', 'send a payment'));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'supplier restarted', { reason: action === 'other-error' ? 'remote_agent_lost' : 'remote_agent_restarted' });
    const candidate = h.onUsageLimitedTurnError.mock.calls.at(-1)?.[3] as number;
    h.coordinator.onTurnEvent(sid, 'done');
    const lease = h.coordinator.leaseUsageLimitRecovery(sid, candidate)!;
    expect(lease).not.toBeNull();
    const token = h.coordinator.rearmUsageLimitWait(sid, lease, Date.now())!;
    if (action === 'close') h.coordinator.onSessionClosed(sid);
    if (action === 'delete') h.coordinator.clearSession(sid);
    if (action === 'stop') h.coordinator.cancelUsageLimitWait(sid, token);
    const info = { reason: USAGE_LIMIT_RESET_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 1, sessionTotal: 0, agentReconnect: { computer: '' } };
    expect(await h.coordinator.continueAfterUsageLimitReset(sid, token, info)).toBe(continues ? 'resumed' : 'superseded');
    expect(await h.coordinator.continueAfterUsageLimitReset(sid, token, info)).toBe('superseded');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(continues ? 2 : 1);
    if (continues) {
      if (action === 'continue') expect(h.sendToAgent.mock.calls[1][1]).toMatchObject({ content: expect.stringContaining('Some tools may already have executed') });
      expect(h.sendToAgent.mock.calls[1][3].persistUserMessage).toMatchObject({ autoResume: true, autoResumeInfo: info });
      expect(h.sendToAgent.mock.calls[1][3].persistUserMessage?.autoResumeInfo?.error).toBe(action === 'other-error' ? 'supplier restarted' : undefined);
    }
  });

  const LIMIT_SIGNALS = { sdkError: 'rate_limit', usageResetAt: 5_000_000 };
  // Regression: scheduled quota failures used to discard recovery before the
  // reset-time resolver could run. A real run keeps Retry and the same origin.
  // Group retries also keep host-owned schedule provenance through preparation.
  it.each((['quota-reset', 'provider-group'] as const).flatMap(owner =>
    [true, false].map(progress => ({ owner, progress }))),
  )('keeps scheduled quota recovery and resumes once through $owner; progress=$progress', async ({ owner, progress }) => {
    const h = createHarness();
    const sid = 'scheduled-quota';
    const origin = { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: 'Check', runId: 'run-1' } as const;
    const send = h.sendToAgent.getMockImplementation()!;
    h.sendToAgent.mockImplementation((id, message, create, opts) => {
      if (h.sendToAgent.mock.calls.length > 1) {
        expect(h.coordinator.scheduledQuotaOrigin(id, opts.persistUserMessage?.clientId)).toEqual(origin);
      }
      return send(id, message, create, opts);
    });
    h.setHasAssistantProgressAfter(async () => progress);
    h.coordinator.enqueue(sid, makeItem('quota-original', 'original work', { origin }));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'weekly limit', LIMIT_SIGNALS);
    const token = h.onUsageLimitedTurnError.mock.calls.at(-1)?.[3] as number;
    expect(h.coordinator.getProjection(sid).recovery?.kind).toBe('active-turn');
    expect(h.coordinator.armUsageLimitWait(sid, token, 9_000_000)).toBe(true);
    h.coordinator.onTurnEvent(sid, 'done');
    expect(h.coordinator.getProjection(sid).usageLimitWait).toEqual({ resumeAt: 9_000_000 });
    const resume = owner === 'provider-group'
      ? () => h.coordinator.continueAfterProviderGroupRecovery(sid, token, INFO)
      : () => h.coordinator.continueAfterUsageLimitReset(sid, token, INFO);
    expect(await resume()).toBe('resumed');
    expect(await resume()).toBe('superseded');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1][1]).toMatchObject({ content: progress ? CONTINUE_AFTER_ERROR_PROMPT : 'original work' });
    expect(h.sendToAgent.mock.calls[1][3].origin).toEqual(origin);
  });
  const INFO = {
    reason: USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
    attempt: 1,
    maxAttempts: 3,
    sessionTotal: 0,
  };

  it('keeps scheduled quota recovery when the terminal arrives before persistence completes', async () => {
    const h = createHarness();
    const sid = 'scheduled-quota-persisting';
    const origin = { kind: 'scheduler', scheduleId: 'sch', scheduleName: 'Check', runId: 'run' } as const;
    const persisted = deferred<Record<string, never>>();
    mocks.createMessage.mockImplementationOnce(() => persisted.promise);
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      return sendSuccess();
    });
    h.coordinator.enqueue(sid, makeItem('original', 'work', { origin }));
    await flush();
    h.coordinator.onTurnEvent(sid, 'error', 'weekly limit', LIMIT_SIGNALS);
    persisted.resolve({});
    await flush();
    expect(h.coordinator.getProjection(sid).recovery?.kind).toBe('active-turn');
    expect(h.onUsageLimitedTurnError).toHaveBeenCalledOnce();
  });

  it.each(['manual', 'cancel'] as const)('hands scheduled quota recovery to the user on %s', async (action) => {
    const h = createHarness();
    const sid = 'scheduled-quota-takeover';
    h.setHasAssistantProgressAfter(async () => false);
    h.coordinator.enqueue(sid, makeItem('original', 'work', {
      origin: { kind: 'scheduler', scheduleId: 'sch', scheduleName: 'Check', runId: 'run' },
    }));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'weekly limit', LIMIT_SIGNALS);
    const token = h.onUsageLimitedTurnError.mock.calls.at(-1)?.[3] as number;
    h.coordinator.armUsageLimitWait(sid, token, 9_000_000);
    if (action === 'cancel') {
      h.coordinator.releaseScheduledUsageLimitRecovery(sid, 'run');
      expect(h.coordinator.getProjection(sid).error).toBe('weekly limit');
      expect(h.coordinator.getProjection(sid).recovery?.kind).toBe('active-turn');
      expect(await h.coordinator.continueAfterUsageLimitReset(sid, token, INFO)).toBe('superseded');
    }
    await h.coordinator.retryLastError(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1][3].origin).toBeUndefined();
    expect(await h.coordinator.continueAfterUsageLimitReset(sid, token, INFO)).toBe('superseded');
  });

  it('preserves a quota wait across provider cleanup but cancels it on explicit task close', async () => {
    const sid = 'quota-runtime-close';
    const { h, candidate } = await failWithLimit(sid, false);
    expect(h.coordinator.hasUsageLimitRecovery(sid, candidate)).toBe(true);
    h.coordinator.onSessionClosed(sid, { preserveAutoResumeIntent: true });
    expect(h.coordinator.armUsageLimitWait(sid, candidate, 9_000_000)).toBe(true);
    h.coordinator.onSessionClosed(sid);
    expect(h.coordinator.hasUsageLimitRecovery(sid)).toBe(false);
    expect(await h.coordinator.continueAfterUsageLimitReset(sid, candidate, INFO)).toBe('superseded');
    expect(h.coordinator.getProjection(sid).recovery?.kind).toBe('active-turn');
  });

  it('cancels a scheduled quota continuation during preparation and retains manual retry', async () => {
    const h = createHarness();
    const sid = 'quota-cancel-preparing';
    h.setHasAssistantProgressAfter(async () => false);
    h.coordinator.enqueue(sid, makeItem('original', 'work', {
      origin: { kind: 'scheduler', scheduleId: 'sch', scheduleName: 'Check', runId: 'run' },
    }));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'weekly limit', LIMIT_SIGNALS);
    const token = h.onUsageLimitedTurnError.mock.calls.at(-1)?.[3] as number;
    h.coordinator.armUsageLimitWait(sid, token, 9_000_000);
    const preparation = deferred<{ action: 'allow' }>();
    h.setScreenUserMessage(() => preparation.promise);
    await h.coordinator.continueAfterUsageLimitReset(sid, token, INFO);
    await flush();
    const clientId = h.onUiRetry.mock.calls.at(-1)?.[1] as string;
    h.coordinator.releaseScheduledUsageLimitRecovery(sid, 'other-run', clientId);
    h.coordinator.releaseScheduledUsageLimitRecovery(sid, 'run', clientId);
    preparation.resolve({ action: 'allow' });
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(h.coordinator.getProjection(sid).error).toBe('weekly limit');
    expect(h.coordinator.getProjection(sid).recovery?.kind).toBe('active-turn');
    await h.coordinator.retryLastError(sid);
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
  });

  // Unit regression (#6611): direct send rejections missed the transaction's bootstrap
  // wrappers. Drive the real transaction + coordinator for lazy creation and rehydrate;
  // a verified quota error must keep its reset metadata and original queued input.
  it.each([
    { rehydrate: false, resetAtMs: 5_000_000 },
    { rehydrate: true, resetAtMs: 5_000_000 },
    { rehydrate: false, resetAtMs: null },
    { rehydrate: true, resetAtMs: null },
  ])('preserves bootstrap quota through the send transaction (%j)', async ({ rehydrate, resetAtMs }) => {
    const h = createHarness();
    const sid = 'quota-bootstrap';
    const session: MakerSendTransactionSession = {
      id: sid, instanceId: 'runtime', agentKind: 'claude-code', workDir: '/repo',
      remoteHostId: null, isTurnRunning: () => false,
      send: vi.fn(async (_message, opts) => {
        await opts?.beforeProviderStart?.();
        await opts?.onAccepted?.();
        opts?.onDispatching?.();
        return { accepted: true as const };
      }),
    };
    const quota = new ProviderGroupUsageLimitError({ resetAtMs });
    const bootstrap = vi.fn(async () => ({
      session, didInjectOrcaInstructions: false, didInjectProjectContext: false,
    })).mockRejectedValueOnce(quota);
    const transaction = createMakerSendTransaction({
      getMainClassicalStyle, getResolvedMainLocale, readMcpAppModelContext: id => mcpAppModelContext(id),
      getSession: () => rehydrate ? session : undefined,
      closeSession: async () => {}, closeSessionIfCurrent: async () => {}, preflightBotRuntimeResources: async () => {},
      getSessionMeta: async () => ({}), ensureRemoteReadyForSessionStart: async () => {},
      checkWorkDirExists: async () => true, isOrcaMcpHydrated: () => !rehydrate,
      buildCreateOptsWithStderr: x => x, synthesizeOrcaVendorOptionsFromDb: async () => rehydrate,
      statDirectory: async () => ({ isDirectory: () => true }),
      readSessionExtraDirsFromDb: async () => [], readSessionWorkingDirFromDb: async () => '/repo',
      readWorkingDirectoryRecoveryCreateOpts: async () => ({ agentKind: 'claude-code', workingDir: '/repo', model: 'claude-opus-4-7' }),
      withRehydrateCloseSuppressed: async (_id, fn) => fn(), bootstrapSession: bootstrap,
      markOrcaRoleIfNeeded: async () => {}, broadcastSessionCreated: () => {},
      prepareSendUserMessage: async (_id, message) => message as string,
      createDbMessage: async (id, row) => { await mocks.createMessage(id, row); },
      isSessionRunningError: () => false, log: { info: () => {}, warn: () => {} },
    });
    h.sendToAgent.mockImplementation(async (...args) =>
      (await transaction.sendToAgentAccepted(...args)).outcome);
    h.coordinator.enqueue(sid, makeItem('original', 'original task'));
    await flush();
    await h.sendToAgent.mock.results[0].value.catch(() => {});
    await flush();
    expect(bootstrap).toHaveBeenCalledOnce();
    expect(session.send).not.toHaveBeenCalled();
    expect(h.onUserMessagePersisted).not.toHaveBeenCalled();
    expect(h.onUsageLimitedTurnError).toHaveBeenCalledWith(sid,
      expect.objectContaining({ usageLimit: true, providerGroupUsageLimit: { resetAtMs } }),
      expect.objectContaining({ clientId: 'original' }), expect.any(Number));
    expect(h.coordinator.getProjection(sid).error).toBe(quota.message);
    expect(h.coordinator.getProjection(sid).pendingQueue[0].clientId).toBe('original');
    if (resetAtMs === null) {
      expect(h.coordinator.getProjection(sid).usageLimitWait).toBeNull();
      return;
    }
    const token = h.onUsageLimitedTurnError.mock.calls[0][3];
    expect(h.coordinator.armUsageLimitWait(sid, token, resetAtMs)).toBe(true);
    expect(await h.coordinator.continueAfterUsageLimitReset(sid, token, INFO)).toBe('resumed');
    await flush();
    await h.sendToAgent.mock.results[1].value;
    await flush();
    expect(session.send).toHaveBeenCalledOnce();
    expect(h.onUserMessagePersisted).toHaveBeenCalledOnce();
    expect(h.sendToAgent.mock.calls[1][3].persistUserMessage).toMatchObject({
      clientId: 'original', autoResumeInfo: INFO,
    });
    expect(h.coordinator.getProjection(sid).usageLimitWait).toBeNull();
  });

  // Unit regression (#6611): existing cap tests called noteUserAction directly,
  // missing the real queue-head Retry/Continue/new-input entrances before persistence.
  // Drive both production owners with injected timers: three failed auto attempts,
  // then a human action must start a fresh budget without reopening a channel turn.
  it.each(['retry', 'continue', 'new-input'] as const)('starts a fresh quota episode on queue-head %s before persistence', async action => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const h = createHarness();
    const sid = 'quota-manual-episode';
    const timers: Array<() => void> = [];
    const attempts: number[] = [];
    const guard = new UsageLimitAutoResume({
      now: () => 1_000_000,
      random: () => 0,
      setTimer: fn => { timers.push(fn); return fn; },
      clearTimer: () => {},
      isEligible: async () => true,
      resolveResetAt: async () => 5_000_000,
      arm: (id, token, at) => h.coordinator.armUsageLimitWait(id, token, at),
      isCurrent: (id, token) => h.coordinator.isUsageLimitWaitCurrent(id, token),
      cancel: (id, token) => { h.coordinator.cancelUsageLimitWait(id, token); },
      continueSession: (id, token, info) => {
        attempts.push(info.attempt);
        return h.coordinator.continueAfterUsageLimitReset(id, token, info);
      },
      log: () => {},
    });
    h.onUserAction.mockImplementation(id => guard.noteUserAction(id));
    h.onUsageLimitedTurnError.mockImplementation((id, signals, _item, token) => guard.onTurnError(id, signals, token));
    h.sendToAgent.mockRejectedValue(new ProviderGroupUsageLimitError({ resetAtMs: 5_000_000 }));
    try {
      h.coordinator.enqueue(sid, makeItem('original', 'original task'));
      await flush();
      for (let i = 0; i < USAGE_LIMIT_MAX_CONSECUTIVE_RESUMES; i++) {
        expect(timers).toHaveLength(1);
        timers.shift()!();
        await flush();
        await flush();
      }
      expect(attempts).toEqual([1, 2, 3]);
      expect(timers).toHaveLength(0);
      expect(h.coordinator.getProjection(sid).usageLimitWait).toBeNull();
      expect(h.onUserMessagePersisted).not.toHaveBeenCalled();
      expect(h.coordinator.getLastUserActionAt(sid)).toBe(1_000_000);
      clock.mockReturnValue(2_000_000);
      if (action === 'retry') await h.coordinator.retryLastError(sid);
      else h.coordinator.enqueue(sid, makeItem('next', action === 'continue' ? CONTINUE_AFTER_ERROR_PROMPT : 'new task'));
      await flush();
      expect(timers).toHaveLength(1);
      expect(h.coordinator.getProjection(sid).usageLimitWait).not.toBeNull();
      expect(h.onUiRetry).not.toHaveBeenCalled();
      expect(h.coordinator.getLastUserActionAt(sid)).toBe(2_000_000);
      clock.mockReturnValue(3_000_000);
      timers.shift()!();
      await flush();
      await flush();
      expect(attempts).toEqual([1, 2, 3, 1]);
      expect(h.coordinator.getLastUserActionAt(sid)).toBe(2_000_000);
      expect(h.sendToAgent.mock.calls.at(-1)?.[3].persistUserMessage?.clientId)
        .toBe(action === 'new-input' ? 'next' : 'original');
    } finally {
      guard.dispose();
    }
  });

  // Unit regression: group selection rejects before persistence. Existing tests covered only
  // running turns; the original queued message must be sent once, or retained after cancellation.
  it.each([false, true])('waits after a group quota rejection before dispatch (cancel=%s)', async (cancel) => {
    const h = createHarness();
    const sid = 'group-quota-before-send';
    h.sendToAgent.mockRejectedValueOnce(new ProviderGroupUsageLimitError({ resetAtMs: 5_000_000 }));
    h.coordinator.enqueue(sid, makeItem('q-original', 'original task'));
    await flush();
    expect(h.onUserMessagePersisted).not.toHaveBeenCalled();
    const candidate = h.onUsageLimitedTurnError.mock.calls.at(-1)?.[3] as number;
    expect(h.onUsageLimitedTurnError).toHaveBeenCalledWith(sid,
      expect.objectContaining({ usageLimit: true, providerGroupUsageLimit: { resetAtMs: 5_000_000 } }),
      expect.objectContaining({ clientId: 'q-original' }), expect.any(Number));
    expect(h.coordinator.armUsageLimitWait(sid, candidate, 9_000_000)).toBe(true);
    if (cancel) h.coordinator.cancelUsageLimitWait(sid, candidate);
    expect(await h.coordinator.continueAfterUsageLimitReset(sid, candidate, INFO)).toBe(cancel ? 'superseded' : 'resumed');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(cancel ? 1 : 2);
    if (!cancel) {
      const persisted = h.sendToAgent.mock.calls[1][3].persistUserMessage;
      expect(persisted).toMatchObject({ clientId: 'q-original', autoResumeInfo: INFO });
      expect(persisted?.autoResume, 'the first user input must remain visible and count as a user turn').toBeUndefined();
      expect(h.onUserMessagePersisted).toHaveBeenCalledTimes(1);
    }
  });

  // Unit regression for #6611 / usage-limit-auto-continue.md: the old preparation-failure
  // case did not cover a crash before durable acceptance. Exercise snapshot writes plus
  // legacy snapshot reads through the coordinator, then both explicit release entrances.
  it.each(['resume', 'input'] as const)('drops process-local quota activity across a crash before %s', async release => {
    const h = createHarness();
    const sid = 'quota-retry-crash';
    let snapshot: AgentInputQueuedMessage[] = [];
    h.persistQueueSnapshot.mockImplementation((_sessionId, items) => {
      // Capture bytes at the persistence boundary, not mutable mock call arguments.
      snapshot = JSON.parse(JSON.stringify(items));
    });
    await h.coordinator.ensureQueueRestored(sid);
    h.sendToAgent.mockRejectedValueOnce(new ProviderGroupUsageLimitError({ resetAtMs: 5_000_000 }));
    h.coordinator.enqueue(sid, makeItem('original', 'original task'));
    await flush();
    const candidate = h.onUsageLimitedTurnError.mock.calls.at(-1)?.[3] as number;
    h.coordinator.armUsageLimitWait(sid, candidate, 9_000_000);
    const acceptance = deferred<AgentInputSendResult>();
    h.sendToAgent.mockImplementationOnce(() => acceptance.promise);
    await h.coordinator.continueAfterUsageLimitReset(sid, candidate, INFO);
    await flush();
    expect(h.sendToAgent.mock.calls[1][3].persistUserMessage?.autoResumeInfo).toMatchObject(INFO);
    expect(snapshot[0]).toMatchObject({ clientId: 'original' });
    expect(snapshot[0].autoResumeInfo).toBeUndefined();

    // Also accept a snapshot produced by the previous version, which leaked this marker.
    snapshot[0].autoResumeInfo = INFO;
    const restarted = createHarness();
    restarted.setLoadQueueSnapshot(async () => snapshot);
    await restarted.coordinator.ensureQueueRestored(sid);
    await flush();
    expect(restarted.sendToAgent).not.toHaveBeenCalled();
    if (release === 'resume') restarted.coordinator.resume(sid);
    else restarted.coordinator.enqueue(sid, makeItem('next', 'next task'), { resumeRestorePausedQueue: true });
    await flush();
    expect(restarted.sendToAgent).toHaveBeenCalledOnce();
    const persisted = restarted.sendToAgent.mock.calls[0][3].persistUserMessage;
    expect(persisted).toMatchObject({ clientId: 'original' });
    expect(persisted?.autoResumeInfo).toBeUndefined();
    acceptance.resolve(sendSuccess());
    await flush();
  });

  it('does not keep automatic activity on a manual retry after preparation fails', async () => {
    const h = createHarness();
    const sid = 'quota-retry-preparation-failed';
    h.sendToAgent.mockRejectedValueOnce(new ProviderGroupUsageLimitError({ resetAtMs: 5_000_000 }));
    h.coordinator.enqueue(sid, makeItem('original', 'original task'));
    await flush();
    const candidate = h.onUsageLimitedTurnError.mock.calls.at(-1)?.[3] as number;
    h.coordinator.armUsageLimitWait(sid, candidate, 9_000_000);
    h.sendToAgent.mockRejectedValueOnce(new Error('preparation failed'));
    await h.coordinator.continueAfterUsageLimitReset(sid, candidate, INFO);
    await flush();
    expect(h.sendToAgent.mock.calls[1][3].persistUserMessage?.autoResumeInfo).toMatchObject(INFO);
    await h.coordinator.retryLastError(sid);
    await flush();
    expect(h.sendToAgent.mock.calls[2][3].persistUserMessage).toMatchObject({ clientId: 'original' });
    expect(h.sendToAgent.mock.calls[2][3].persistUserMessage?.autoResumeInfo).toBeUndefined();
  });

  it('does not arm a queue wait from an unverified provider error string', async () => {
    const h = createHarness();
    h.sendToAgent.mockRejectedValueOnce(new Error('usage_limit_reached; resets_at: 5000000'));
    h.coordinator.enqueue('unknown-quota', makeItem('q-original', 'original task'));
    await flush();
    expect(h.onUsageLimitedTurnError).not.toHaveBeenCalled();
  });

  // Unit regression: a completed user turn's SDK wake-up must retain recovery
  // ownership. Earlier quota cases failed while activeTurn was still present.
  it('keeps Fable wake-up errors visible and continues the original task after quota reset', async () => {
    const h = createHarness();
    const sid = 'fable-wake-quota';
    h.setHasAssistantProgressAfter(async () => true);
    h.coordinator.enqueue(sid, makeItem('q-original', 'original task'));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    h.coordinator.noteProviderInitiatedTurn(sid, 0);
    const message = "You've reached your Fable limit. Switch to another model to continue.";
    h.coordinator.onTurnEvent(sid, 'error', message, { sdkError: 'rate_limit', usageResetAt: 9_000_000 });
    h.coordinator.onTurnEvent(sid, 'done');
    expect(h.coordinator.getProjection(sid).error).toBe(message);
    const candidate = h.onUsageLimitedTurnError.mock.calls.at(-1)?.[3] as number;
    expect(candidate).toEqual(expect.any(Number));
    expect(h.coordinator.armUsageLimitWait(sid, candidate, 9_000_000)).toBe(true);
    expect(h.coordinator.getProjection(sid).usageLimitWait).toMatchObject({ resumeAt: 9_000_000 });
    expect(await h.coordinator.continueAfterUsageLimitReset(sid, candidate, INFO)).toBe('resumed');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1][3].persistUserMessage?.autoResume).toBe(true);
    expect(h.sendToAgent.mock.calls[1][1]).not.toEqual({ type: 'user', content: 'original task' });
  });

  it.each(['stop', 'close', 'clear', 'new-session', 'new-generation'] as const)(
    'does not restore a completed input for a stale provider wake after %s', async boundary => {
      const h = createHarness();
      const sid = 'stale-provider-wake';
      h.coordinator.enqueue(sid, makeItem('q-original', 'original task'));
      await flush();
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'done');
      if (boundary === 'stop') h.coordinator.stop(sid);
      if (boundary === 'close') h.coordinator.onSessionClosed(sid);
      if (boundary === 'clear') h.coordinator.clearSession(sid);
      if (boundary === 'new-session') h.setTurnSessionIdentity({});
      h.coordinator.noteProviderInitiatedTurn(sid, boundary === 'new-generation' ? 1 : 0);
      h.coordinator.onTurnEvent(sid, 'error', 'Fable limit', { sdkError: 'rate_limit' });
      expect(h.onUsageLimitedTurnError).not.toHaveBeenCalled();
      expect(h.coordinator.getProjection(sid).recovery).toBeNull();
    },
  );

  // L337 / unit: stored active-turn input goes through the real recovery owner and normalizer.
  // The last send is the engine boundary. Renderer options must never replace saved content.
  it.each((['quota', 'provider-group', 'manual'] as const).flatMap(owner =>
    (['ENOENT', 'EACCES'] as const).map(error => ({ owner, error }))),
  )('normalizes stored attachment replay through $owner after $error', async ({ owner, error }) => {
    let h = createHarness();
    const sid = 'stored-retry';
    const original = 'original accepted text';
    h.setHasAssistantProgressAfter(async () => false);
    const image = { id: 'img', name: 'img.png', path: 'cindy-media://blobs/' + 'b'.repeat(64) + '.png',
      ext: '.png', category: 'image' as const, mimeType: 'image/png', size: 32 };
    const persistedContent = JSON.stringify({ text: original, images: [{ url: image.path, mimeType: image.mimeType, originalName: image.name }] });
    h.coordinator.enqueue(sid, makeItem('original', original, { files: [image], persistedContent }));
    await flush();
    expect(h.onDispatchedUserTurn).toHaveBeenCalledOnce();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'quota exhausted', LIMIT_SIGNALS);
    await flush();
    expect(mocks.createMessage).toHaveBeenCalledWith(sid, expect.objectContaining({ clientId: 'original', content: persistedContent }), expect.anything());
    let token = h.onUsageLimitedTurnError.mock.calls.at(-1)?.[3] as number;
    const saved = h.coordinator.snapshotUsageLimitRecovery(sid, token);
    expect(saved).toMatchObject({ kind: 'active-turn', item: { persistedContent, files: [image] } });
    h = createHarness();
    h.setHasAssistantProgressAfter(async () => false);
    token = h.coordinator.restoreUsageLimitRecovery(sid, JSON.parse(JSON.stringify(saved)), h.coordinator.getGeneration(sid))!;
    expect(h.coordinator.armUsageLimitWait(sid, token, 9_000_000)).toBe(true);

    const fs = (await import('node:fs/promises')).default;
    const access = vi.spyOn(fs, 'access').mockRejectedValueOnce(Object.assign(new Error(error), { code: error }));
    const send = h.sendToAgent.getMockImplementation()!;
    const engine = vi.fn();
    const failure = vi.fn();
    h.sendToAgent.mockImplementationOnce(async (id, message, create, opts) => {
      const prepared = await normalizeUserMessage(id, message as Parameters<typeof normalizeUserMessage>[1], acceptedAttachmentReplay(opts))
        .catch(err => { failure(err); throw err; });
      engine(prepared);
      return send(id, prepared, create, opts);
    });
    try {
      if (owner === 'quota') await h.coordinator.continueAfterUsageLimitReset(sid, token, INFO);
      if (owner === 'provider-group') await h.coordinator.continueAfterProviderGroupRecovery(sid, token, INFO);
      if (owner === 'manual') await createInputRetryHarness(h.coordinator)(sid, {
        acceptedAttachmentReplay: true, files: [{ ...image, path: '/foreign/file' }], text: 'foreign input',
      });
      await flush();
      expect(access).toHaveBeenCalled();
      if (error === 'EACCES') {
        expect(failure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED' }));
        expect(engine).not.toHaveBeenCalled();
      } else {
        expect(engine).toHaveBeenCalledExactlyOnceWith({ type: 'user', content: [{ type: 'text', text: original }] });
        expect(failure).not.toHaveBeenCalled();
      }
    } finally { access.mockRestore(); }
  });

  // L337 / unit: a rejected queue head has no accepted history. A retry action cannot grant one.
  it('rejects a missing image on a never-dispatched queue head despite forged retry options', async () => {
    const h = createHarness();
    const sid = 'rejected-retry';
    h.sendToAgent.mockRejectedValueOnce(new ProviderGroupUsageLimitError({ resetAtMs: 5_000_000 }));
    const file = { id: 'img', name: 'original.png', ext: '.png', category: 'image' as const,
      path: 'cindy-media://blobs/' + 'c'.repeat(64) + '.png', size: 32, mimeType: 'image/png' };
    h.coordinator.enqueue(sid, makeItem('rejected', 'original text', { files: [file] }));
    await flush();
    expect(h.coordinator.getProjection(sid).recovery).toMatchObject({ kind: 'queue-head', clientId: 'rejected' });
    const rejected = vi.fn();
    h.sendToAgent.mockImplementationOnce(async (id, message, _create, opts) => {
      expect(acceptedAttachmentReplay(opts)).toBeUndefined();
      try { await normalizeUserMessage(id, message as Parameters<typeof normalizeUserMessage>[1], acceptedAttachmentReplay(opts)); }
      catch (error) { rejected(error); throw error; }
      return sendSuccess();
    });
    await createInputRetryHarness(h.coordinator)(sid, { acceptedAttachmentReplay: true, text: 'replace', files: [] });
    await flush();
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' }),
    ));
    expect(h.onDispatchedUserTurn).not.toHaveBeenCalled();
  });

  async function failWithLimit(sid: string, progress: boolean) {
    const h = createHarness();
    h.setHasAssistantProgressAfter(async () => progress);
    h.coordinator.enqueue(sid, makeItem('q-first', 'original long task'));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', "You've hit your session limit", LIMIT_SIGNALS);
    await flush();
    const candidate = h.onUsageLimitedTurnError.mock.calls.at(-1)?.[3] as number;
    return { h, candidate };
  }

  it.each([true, false])('only exhausts Gemini retries sent for this limit (Gemini retry: %s)', async gemini => {
    const sid = 'minute-limit-retry';
    const { h, candidate } = await failWithLimit(sid, false);
    expect(h.coordinator.armUsageLimitWait(sid, candidate, Date.now())).toBe(true);
    const info = { ...INFO, maxAttempts: 1, ...(gemini ? { geminiInputRetry: true as const } : {}) };
    expect(await h.coordinator.continueAfterUsageLimitReset(sid, candidate, info)).toBe('resumed');
    await flush();
    h.setRunning(false);
    const message = JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED',
      message: 'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count. Generate content input tokens per minute limit exceeded. Please retry in 56.6s.' } });
    h.coordinator.onTurnEvent(sid, 'error', message, { errorStatus: 429, usageLimit: true });
    await flush();
    expect(h.onUsageLimitedTurnError).toHaveBeenCalledTimes(gemini ? 1 : 2);
    expect(h.coordinator.getProjection(sid).errorReason).toBe(gemini ? 'gemini-input-retry-exhausted' : undefined);
  });

  // Unit: cancellation uses the actual recovery entry, not an activity-field
  // whitelist. The prior phase matrix only used service-generated metadata.
  it.each(['provider-group', 'quota-reset'] as const)('cancels only the recorded recovery owner: %s', async owner => {
    const sid = `recovery-owner-${owner}`;
    const { h, candidate } = await failWithLimit(sid, true);
    expect(h.coordinator.armUsageLimitWait(sid, candidate, 9_000_000)).toBe(true);
    h.setPendingInteraction(true);
    const outcome = owner === 'provider-group'
      ? await h.coordinator.continueAfterProviderGroupRecovery(sid, candidate, INFO)
      : await h.coordinator.continueAfterUsageLimitReset(sid, candidate, { ...INFO, agentReconnect: { computer: 'Computer' } });
    expect(outcome).toBe('resumed');
    await flush();
    expect(h.coordinator.getProjection(sid).pendingQueue.some(item => item.autoResume)).toBe(true);
    h.coordinator.cancelProviderGroupRecovery(sid);
    h.setPendingInteraction(false);
    h.coordinator.wakeSession(sid, 'recovery-owner-test');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(owner === 'provider-group' ? 1 : 2);
    if (owner === 'provider-group') {
      expect(h.coordinator.getProjection(sid).error).toBe("You've hit your session limit");
      await h.coordinator.retryLastError(sid);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    }
  });

  it('reports the limit error with a candidate token and keeps the normal error banner', async () => {
    const sid = 'usage-wait-notify';
    const { h, candidate } = await failWithLimit(sid, true);
    expect(h.onUsageLimitedTurnError).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ message: "You've hit your session limit", ...LIMIT_SIGNALS }),
      expect.objectContaining({ clientId: 'q-first' }),
      expect.any(Number),
    );
    expect(typeof candidate).toBe('number');
    const projection = latestProjection(h.projections);
    expect(projection.error).toBe("You've hit your session limit");
    // 候选还没排期,不显示等待。
    expect(projection.usageLimitWait).toBeNull();
  });

  it('projects the wait alongside the error and continues with the hidden prompt when it fires', async () => {
    const sid = 'usage-wait-continue';
    const { h, candidate } = await failWithLimit(sid, true);
    expect(h.coordinator.armUsageLimitWait(sid, candidate, 9_000_000)).toBe(true);
    const projection = latestProjection(h.projections);
    expect(projection.error).not.toBeNull();
    expect(projection.usageLimitWait).toEqual({ resumeAt: 9_000_000 });

    expect(await h.coordinator.continueAfterUsageLimitReset(sid, candidate, INFO)).toBe('resumed');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({
      type: 'user',
      content: CONTINUE_AFTER_ERROR_PROMPT,
    });
    const persist = h.sendToAgent.mock.calls[1]?.[3]?.persistUserMessage;
    expect(persist?.autoResume).toBe(true);
    expect(persist?.autoResumeInfo).toMatchObject({
      ...INFO,
      error: "You've hit your session limit",
    });
    // 自动动作不冒充用户点击。
    expect(h.onUiRetry).toHaveBeenLastCalledWith(sid, expect.any(String), 'auto', undefined);
    expect(latestProjection(h.projections).usageLimitWait).toBeNull();
  });

  it('restores the error and manual retry if the continuation is dropped before dispatch', async () => {
    const sid = 'usage-wait-dropped';
    const { h, candidate } = await failWithLimit(sid, true);
    expect(h.coordinator.armUsageLimitWait(sid, candidate, 9_000_000)).toBe(true);
    expect(await h.coordinator.continueAfterUsageLimitReset(sid, candidate, INFO)).toBe('resumed');
    const clientId = h.onUiRetry.mock.calls.at(-1)?.[1] as string;
    // 中断自愈的令牌对不上额度续跑项。
    expect(h.coordinator.restoreAutoResumeRecovery(sid, clientId, 7)).toBe(false);
    expect(h.coordinator.restoreAutoResumeRecovery(sid, clientId, null)).toBe(true);
    const projection = h.coordinator.getProjection(sid);
    expect(projection.error).toBe("You've hit your session limit");
    expect(projection.recovery?.kind).toBe('active-turn');

    // 已交给 vendor 的续跑不再回滚。
    const sent = await failWithLimit('usage-wait-dispatched', true);
    expect(sent.h.coordinator.armUsageLimitWait('usage-wait-dispatched', sent.candidate, 9_000_000)).toBe(true);
    await sent.h.coordinator.continueAfterUsageLimitReset('usage-wait-dispatched', sent.candidate, INFO);
    await flush();
    const sentClientId = sent.h.onUiRetry.mock.calls.at(-1)?.[1] as string;
    expect(sent.h.coordinator.restoreAutoResumeRecovery('usage-wait-dispatched', sentClientId, null)).toBe(false);
  });

  it('does not offer a retry when the continuation may already have reached the vendor', async () => {
    const sid = 'usage-wait-unconfirmed';
    const { h, candidate } = await failWithLimit(sid, true);
    expect(h.coordinator.armUsageLimitWait(sid, candidate, 9_000_000)).toBe(true);
    h.sendToAgent.mockImplementationOnce(async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      throw turnDispatchUnconfirmedError(`Session ${sessionId} terminated before provider acceptance`);
    });
    expect(await h.coordinator.continueAfterUsageLimitReset(sid, candidate, INFO)).toBe('resumed');
    await flush();
    const clientId = h.onUiRetry.mock.calls.at(-1)?.[1] as string;
    // 可能已被 vendor 接住:按已派发提交,不回滚成可重试错误。
    expect(h.onDiscardedQueuedMessage).not.toHaveBeenCalled();
    expect(h.onUnconfirmedAutoResumeTurn).toHaveBeenCalledTimes(1);
    expect(h.coordinator.restoreAutoResumeRecovery(sid, clientId, null)).toBe(false);
    const projection = h.coordinator.getProjection(sid);
    expect(projection.error).toContain('terminated before provider acceptance');
    expect(projection.recovery).toBeNull();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
  });

  it('re-sends the original input when the failed turn made no progress', async () => {
    const sid = 'usage-wait-clone';
    const { h, candidate } = await failWithLimit(sid, false);
    expect(h.coordinator.armUsageLimitWait(sid, candidate, 9_000_000)).toBe(true);
    expect(await h.coordinator.continueAfterUsageLimitReset(sid, candidate, INFO)).toBe('resumed');
    await flush();
    expect(h.sendToAgent.mock.calls[1]?.[3]?.persistUserMessage?.autoResume).toBe(true);
    expect(h.sendToAgent.mock.calls[1]?.[3]?.persistUserMessage?.content).toBe('original long task');
  });

  it('is invalidated by user actions, an explicit cancel and closing the task', async () => {
    const cleared = await failWithLimit('usage-wait-clear', true);
    expect(cleared.h.coordinator.armUsageLimitWait('usage-wait-clear', cleared.candidate, 9_000_000)).toBe(true);
    cleared.h.coordinator.clearError('usage-wait-clear');
    expect(latestProjection(cleared.h.projections).usageLimitWait).toBeNull();
    expect(cleared.h.coordinator.isUsageLimitWaitCurrent('usage-wait-clear', cleared.candidate)).toBe(false);
    expect(
      await cleared.h.coordinator.continueAfterUsageLimitReset('usage-wait-clear', cleared.candidate, INFO),
    ).toBe('superseded');

    const sent = await failWithLimit('usage-wait-user-send', true);
    expect(sent.h.coordinator.armUsageLimitWait('usage-wait-user-send', sent.candidate, 9_000_000)).toBe(true);
    sent.h.coordinator.enqueue('usage-wait-user-send', makeItem('q-second', 'do something else'));
    await flush();
    expect(sent.h.coordinator.isUsageLimitWaitCurrent('usage-wait-user-send', sent.candidate)).toBe(false);

    const cancelled = await failWithLimit('usage-wait-cancel', true);
    expect(cancelled.h.coordinator.armUsageLimitWait('usage-wait-cancel', cancelled.candidate, 9_000_000)).toBe(true);
    const projection = cancelled.h.coordinator.cancelUsageLimitWait('usage-wait-cancel');
    expect(projection.usageLimitWait).toBeNull();
    // 错误与手动重试入口保留。
    expect(projection.error).not.toBeNull();
    expect(projection.recovery?.kind).toBe('active-turn');
    expect(
      await cancelled.h.coordinator.continueAfterUsageLimitReset('usage-wait-cancel', cancelled.candidate, INFO),
    ).toBe('superseded');
    expect(cancelled.h.sendToAgent).toHaveBeenCalledTimes(1);

    const closed = await failWithLimit('usage-wait-closed', true);
    expect(closed.h.coordinator.armUsageLimitWait('usage-wait-closed', closed.candidate, 9_000_000)).toBe(true);
    closed.h.coordinator.onSessionClosed('usage-wait-closed');
    expect(closed.h.coordinator.getProjection('usage-wait-closed').usageLimitWait).toBeNull();
    expect(
      await closed.h.coordinator.continueAfterUsageLimitReset('usage-wait-closed', closed.candidate, INFO),
    ).toBe('superseded');
  });

  it('re-arms the wait after the session is closed for a provider group computer switch', async () => {
    const sid = 'usage-wait-switch';
    const { h, candidate } = await failWithLimit(sid, true);
    const lease = h.coordinator.leaseUsageLimitRecovery(sid, candidate);
    expect(lease).not.toBeNull();
    // 交接会关闭旧会话，关闭撤销了限额等待。
    h.coordinator.onSessionClosed(sid);
    expect(h.coordinator.armUsageLimitWait(sid, candidate, 9_000_000)).toBe(false);
    const token = h.coordinator.rearmUsageLimitWait(sid, lease!, 1);
    expect(typeof token).toBe('number');
    expect(await h.coordinator.continueAfterUsageLimitReset(sid, token!, INFO)).toBe('resumed');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: CONTINUE_AFTER_ERROR_PROMPT });
  });

  it('can hand the re-armed error back to the reset-time wait as a fresh candidate', async () => {
    const sid = 'usage-wait-switch-fallback';
    const { h, candidate } = await failWithLimit(sid, true);
    const lease = h.coordinator.leaseUsageLimitRecovery(sid, candidate);
    h.coordinator.onSessionClosed(sid);
    const token = h.coordinator.rearmUsageLimitWait(sid, lease!, null);
    expect(h.coordinator.hasUsageLimitRecovery(sid, token!)).toBe(true);
    h.coordinator.onSessionClosed(sid, { preserveAutoResumeIntent: true });
    // 只登记候选：还不显示等待，直到求出重置时刻再挂上。
    expect(latestProjection(h.projections).usageLimitWait).toBeNull();
    expect(h.coordinator.armUsageLimitWait(sid, token!, 9_000_000)).toBe(true);
    expect(latestProjection(h.projections).usageLimitWait).toEqual({ resumeAt: 9_000_000 });
  });

  it('does not re-arm after the user took over during the switch', async () => {
    const cleared = await failWithLimit('usage-wait-switch-clear', true);
    const lease = cleared.h.coordinator.leaseUsageLimitRecovery('usage-wait-switch-clear', cleared.candidate);
    cleared.h.coordinator.clearError('usage-wait-switch-clear');
    expect(cleared.h.coordinator.rearmUsageLimitWait('usage-wait-switch-clear', lease!, 1)).toBeNull();

    const sent = await failWithLimit('usage-wait-switch-send', true);
    const sentLease = sent.h.coordinator.leaseUsageLimitRecovery('usage-wait-switch-send', sent.candidate);
    sent.h.coordinator.enqueue('usage-wait-switch-send', makeItem('q-second', 'do something else'));
    await flush();
    expect(sent.h.coordinator.rearmUsageLimitWait('usage-wait-switch-send', sentLease!, 1)).toBeNull();

    // 候选令牌对不上(之后又有新错误)时拿不到句柄。
    const stale = await failWithLimit('usage-wait-switch-stale', true);
    expect(stale.h.coordinator.leaseUsageLimitRecovery('usage-wait-switch-stale', stale.candidate + 1)).toBeNull();
  });

  it('does not offer a wait for a shared-task guest turn', async () => {
    const h = createHarness();
    const sid = 'usage-wait-guest';
    h.coordinator.enqueue(sid, {
      ...makeItem('q-guest', 'guest instruction'),
      sharedTaskAuthor: {
        sharedTaskId: 'st-1',
        sessionId: sid,
        memberId: 'm-1',
        accountId: 'a-1',
        displayName: 'Guest',
      },
    });
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', "You've hit your session limit", LIMIT_SIGNALS);
    await flush();
    // 授权可能在等待期间被撤销:可交给即时组恢复，但不能挂额度重置等待。
    expect(h.onUsageLimitedTurnError).toHaveBeenCalledOnce();
    const token = h.onUsageLimitedTurnError.mock.calls[0][3];
    expect(h.coordinator.armUsageLimitWait(sid, token, 9_000_000)).toBe(false);
    expect(latestProjection(h.projections).error).toBe("You've hit your session limit");
  });

  // 访客 steer 的两种时序都不得挂等待:ACK 先到时本轮归属换成访客 steer 项(仅可即时组恢复);
  // 终态先到时 steer 仍在途、不形成可续的 recovery,也就不会报告候选。
  it('does not offer a wait once a guest steer joined the turn, even before its ack', async () => {
    const guest = (sid: string, clientId: string) => ({
      ...makeItem(clientId, 'guest steer'),
      sharedTaskAuthor: {
        sharedTaskId: 'st-1',
        sessionId: sid,
        memberId: 'm-1',
        accountId: 'a-1',
        displayName: 'Guest',
      },
    });
    for (const ackBeforeError of [true, false]) {
      const h = createHarness();
      const sid = `usage-wait-guest-steer-${ackBeforeError}`;
      h.sendToAgent.mockImplementationOnce(async () => {
        h.setRunning(true);
        return sendSuccess();
      });
      h.coordinator.enqueue(sid, makeItem('owner', 'owner task'));
      await flush();
      let ack!: () => void;
      h.steerToAgent.mockImplementationOnce(() => new Promise<void>((resolve) => { ack = resolve; }));
      const steering = h.coordinator.steer(sid, guest(sid, 'guest-steer'));
      await flush();
      if (ackBeforeError) {
        ack();
        await steering;
      }
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', "You've hit your session limit", LIMIT_SIGNALS);
      await flush();
      if (!ackBeforeError) {
        ack();
        await steering;
        await flush();
      }
      expect(h.onUsageLimitedTurnError).toHaveBeenCalledTimes(ackBeforeError ? 1 : 0);
      if (ackBeforeError) {
        const token = h.onUsageLimitedTurnError.mock.calls[0][3];
        expect(h.coordinator.armUsageLimitWait(sid, token, 9_000_000)).toBe(false);
      }
    }

    // 房主自己的 steer 不影响。
    const owner = createHarness();
    const ownerSid = 'usage-wait-owner-steer';
    owner.sendToAgent.mockImplementationOnce(async () => {
      owner.setRunning(true);
      return sendSuccess();
    });
    owner.coordinator.enqueue(ownerSid, makeItem('owner', 'owner task'));
    await flush();
    await owner.coordinator.steer(ownerSid, makeItem('owner-steer', 'more detail'));
    await flush();
    owner.setRunning(false);
    owner.coordinator.onTurnEvent(ownerSid, 'error', "You've hit your session limit", LIMIT_SIGNALS);
    await flush();
    expect(owner.onUsageLimitedTurnError).toHaveBeenCalledTimes(1);
  });

  it('rejects an arm for a superseded candidate even if a newer error is showing', async () => {
    const sid = 'usage-wait-stale';
    const { h, candidate } = await failWithLimit(sid, true);
    // 用户手动重试,随后新的一轮以非限额错误结束。
    await h.coordinator.retryLastError(sid);
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', 'some other failure');
    await flush();
    expect(h.coordinator.armUsageLimitWait(sid, candidate, 9_000_000)).toBe(false);
    expect(latestProjection(h.projections).usageLimitWait).toBeNull();
  });

  it('only cancels the matching wait when a token is given', async () => {
    const sid = 'usage-wait-token-cancel';
    const { h, candidate } = await failWithLimit(sid, true);
    expect(h.coordinator.armUsageLimitWait(sid, candidate, 9_000_000)).toBe(true);
    expect(h.coordinator.cancelUsageLimitWait(sid, candidate + 1000).usageLimitWait).toEqual({
      resumeAt: 9_000_000,
    });
    expect(h.coordinator.cancelUsageLimitWait(sid, candidate).usageLimitWait).toBeNull();
  });
});

describe('provider group computer switch hold', () => {
  // Unit regression: accepted guest turns must reach group recovery and retain
  // their attribution, but must never become a persisted, delayed quota wait.
  // A single-member reconnect has no synchronous switch hint (#11111); this
  // minimum input previously never reached the recovery callback.
  it.each([
    { hasOutput: false, candidate: 'usage-limit' as const },
    { hasOutput: true, candidate: 'usage-limit' as const },
    { hasOutput: false, candidate: null },
  ])('recovers a shared guest turn through the group (%j)', async ({ hasOutput, candidate }) => {
    const sid = 'shared-group-recovery';
    const h = createHarness({ providerGroupSwitchCandidate: () => candidate });
    const author = { sharedTaskId: 'st', sessionId: sid, memberId: 'm', accountId: 'guest', displayName: 'Guest' };
    h.coordinator.enqueue(sid, { ...makeItem('guest-original', 'guest request'), sharedTaskAuthor: author });
    await flush();
    h.setHasAssistantProgressAfter(async () => hasOutput);
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', candidate ? "You've hit your session limit" : 'remote agent disconnected',
      candidate ? { sdkError: 'rate_limit' } : { reason: 'remote_agent_lost' });
    await flush();
    expect(h.onUsageLimitedTurnError).toHaveBeenCalledOnce();
    const token = h.onUsageLimitedTurnError.mock.calls[0][3];
    expect(h.coordinator.getProviderGroupSwitchHoldId(sid) !== null).toBe(candidate !== null);
    expect(h.coordinator.armUsageLimitWait(sid, token, 9_000_000)).toBe(false);
    expect(h.coordinator.snapshotUsageLimitRecovery(sid, token)).toBeNull();
    const lease = h.coordinator.leaseUsageLimitRecovery(sid, token)!;
    const continueToken = h.coordinator.rearmUsageLimitWait(sid, lease, Date.now())!;
    await h.coordinator.continueAfterProviderGroupRecovery(sid, continueToken, {
      reason: USAGE_LIMIT_RESET_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 1, sessionTotal: 0,
      ...(candidate ? { agentSwitch: { from: 'A', to: 'B', cause: 'usage-limit' as const } }
        : { agentReconnect: { computer: 'A' } }),
    });
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.coordinator.isActiveInputAccountScoped(sid)).toBe(false);
  });

  // Unit integration: real coordinator + eligibility + guest-switch service.
  // Existing tests replaced eligibility with true; they could not catch bot's
  // exclusion or a second replay after a handoff closed the native session.
  it.each([
    { name: 'zero output', progress: false, blocked: false },
    { name: 'partial output', progress: true, blocked: false },
    { name: 'scheduled relay zero output', progress: false, blocked: false, patch: {
      origin: { kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'Check', runId: 'run' },
    } },
    { name: 'scheduled direct partial output', progress: true, blocked: false, patch: {
      origin: { kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'Check', runId: 'run' },
    } },
    { name: 'phone input', progress: false, blocked: false, patch: { fromMobileClient: true, fromDeviceLinkClient: true } },
    { name: 'session closes before eligibility', progress: false, blocked: false },
    { name: 'close then user takeover', progress: false, blocked: true },
    { name: 'another task', progress: false, blocked: true, patch: { origin: { kind: 'session', senderSessionId: 'sender', displayText: 'finish' } } },
    { name: 'unknown author', progress: false, blocked: true, patch: { autoReviewUserText: undefined } },
    { name: 'expired offer', progress: false, blocked: true },
    { name: 'user takeover', progress: false, blocked: true },
    // #8546: candidate recovery may decline a lost/closed remote turn. Even
    // with zero visible output, group recovery must not replay its work.
    { name: 'remote lost candidate declined', progress: false, blocked: true, groupMode: 'own', reason: 'remote_agent_lost' },
    { name: 'remote closed candidate declined', progress: false, blocked: true, reason: 'remote_agent_closed' },
    { name: 'model save during continuation', progress: true, blocked: true },
    { name: 'failed model save during continuation', progress: true, blocked: false },
    { name: 'model save while continuation queued', progress: true, blocked: true },
    { name: 'failed model save while continuation queued', progress: true, blocked: false },
    { name: 'model save while continuation preparing', progress: true, blocked: true },
    { name: 'failed model save while continuation preparing', progress: true, blocked: false },
    { name: 'model save after continuation dispatched', progress: true, blocked: false },
    { name: 'model save in own group: continuation queued', progress: true, blocked: true, groupMode: 'own' },
    { name: 'model save in own group: continuation preparing', progress: false, blocked: true, groupMode: 'own' },
    { name: 'model save after reconnect: continuation queued', progress: true, blocked: true, groupMode: 'reconnect' },
    { name: 'model save after reconnect: continuation preparing', progress: false, blocked: true, groupMode: 'reconnect' },
    { name: 'model save during host preparation', progress: true, blocked: true },
    { name: 'failed model save during host preparation', progress: true, blocked: false },
    { name: 'model save after vendor reservation', progress: true, blocked: false },
  ] satisfies Array<{ name: string; progress: boolean; blocked: boolean; groupMode?: 'own' | 'reconnect'; reason?: string; patch?: Partial<AgentInputQueuedMessage> }>)('companion group recovery: $name', async ({ name, progress, blocked, ...input }) => {
    const sid = 'companion-failover';
    const groupMode = 'groupMode' in input ? input.groupMode : undefined;
    const reconnect = groupMode === 'reconnect';
    const reason = 'reason' in input ? input.reason : undefined;
    const limitMessage = reason ? '[REMOTE_AGENT_DISCONNECTED] connection lost'
      : reconnect ? '[REMOTE_AGENT_DEVICE_UNREACHABLE] connection lost' : 'You’ve hit your usage limit';
    let group!: ReturnType<typeof createProviderGroupService>;
    let now = 1;
    let offerToken = 'valid-offer';
    let expireFirstOffer = name === 'expired offer';
    const guestSwitch = createProviderGroupGuestSwitch(() => now);
    const h = createHarness({ providerGroupSwitchCandidate: (id, signals) => group.mayHandleTurnError(id, signals) ? providerGroupSwitchCause(signals, 'run') : null });
    h.onResumableTurnError.mockReturnValue(null);
    // A teammate quota error is now eligible for its model chain too. Exercise
    // the actual group service/continuation with that competing recovery enabled.
    if (!reason && !reconnect) {
      h.setResumableTurnErrorCandidate(isBotCandidateUnavailable);
      h.setResumableTurnErrorTakeover({ attempt: 1, maxAttempts: 5, sessionTotal: 1 });
    }
    let closedBeforeEligibility = false;
    // Model saves can win at progress lookup, in the queue or at pre-vendor
    // preparation. Existing wait-token tests missed the latter two boundaries.
    const savingModel = name.includes('model save');
    const saveQueued = name.endsWith('continuation queued');
    const savePreparing = name.endsWith('continuation preparing');
    const saveDispatched = name.endsWith('continuation dispatched');
    const saveHost = name.endsWith('host preparation');
    const saveReserved = name.endsWith('vendor reservation');
    const progressStarted = deferred<void>();
    const progressReady = deferred<void>();
    h.setHasAssistantProgressAfter(async () => {
      if (savingModel && !saveQueued && !savePreparing && !saveDispatched && !saveHost && !saveReserved) {
        progressStarted.resolve();
        await progressReady.promise;
      }
      return progress;
    });
    const originalSend = h.sendToAgent.getMockImplementation()!;
    const vendorSend = vi.fn(originalSend);
    const eligibleAtSend: boolean[] = [];
    h.sendToAgent.mockImplementation(async (id, message, createOpts, sendOpts) => {
      const dispatch = () => {
        eligibleAtSend.push(h.coordinator.ownsCompanionProviderGroupInput(id, {
          kind: 'before-send', clientId: sendOpts.persistUserMessage?.clientId,
        }) || !!h.coordinator.scheduledQuotaOrigin(id, sendOpts.persistUserMessage?.clientId));
        return vendorSend(id, message, createOpts, sendOpts);
      };
      if (saveHost && vendorSend.mock.calls.length === 1) {
        progressStarted.resolve();
        await progressReady.promise;
        const release = await acquireSendToSessionLock(id);
        try {
          if (sendOpts.signal?.aborted) return sessionDispatchFailure('model saved during host preparation');
          return await dispatch();
        } finally { release(); }
      }
      if (saveReserved && vendorSend.mock.calls.length === 1) {
        sendOpts.onVendorTurnReserved?.(1);
        progressStarted.resolve();
        await progressReady.promise;
        expect(sendOpts.signal?.aborted).not.toBe(true);
      }
      return dispatch();
    });
    const eligibility = createAutomaticContinueEligibility({
      ownerEpoch: () => 'owner', isPaused: id => h.coordinator.isExecutionPaused(id),
      readSession: async () => ({ source: 'bot', status: 'active', agentDeviceId: 'share:group' }), isShared: () => false,
      goalOwnsRecovery: async () => false,
      readCompanion: async () => ({ role: 'canonical', profileStatus: 'active', hiddenAt: null, shadowed: false }),
      ownsCompanionInput: (id, context) => (context.kind === 'failure' || context.kind === 'before-send')
        && h.coordinator.ownsCompanionProviderGroupInput(id, context),
      ownsScheduledQuotaInput: (id, clientId) => !!h.coordinator.scheduledQuotaOrigin(id, clientId),
    });
    const switchAgentLocation = vi.fn<ProviderGroupServiceDeps['switchAgentLocation']>(async id => {
      if (!groupMode) expect(guestSwitch.takeForOpen(id)).toBe(offerToken);
      h.coordinator.onSessionClosed(id);
      guestSwitch.release(id);
    });
    const members: ProviderGroupConfig['members'] = ['a', 'b'].map(device => ({
      key: `device:${device}:openai`, kind: 'device', agentDeviceId: device, providerId: 'openai',
      limit: 4, weight: 1, paused: false,
    }));
    const config: ProviderGroupConfig = { strategy: 'order', autoSwitch: true, members };
    let binding = { providerId: 'openai', memberKey: members[0]!.key, at: now };
    const directory: ProviderGroupServiceDeps['directory'] = {
      resolveMembers: async () => members.map(member => ({ member, label: member.key, state: 'ok' as const,
        view: { id: 'openai', name: 'openai', source: 'builtin', auth: { method: 'oauth', native: 'codex' }, agents: ['codex'], connected: true,
          models: { codex: [{ id: 'model', name: 'model', contextWindow: 200_000, efforts: [], defaultEffort: null }] },
          routing: { codex: { upstream: 'https://example.test', authStrategy: 'oauth-passthrough' } } },
      })),
      listCandidates: async () => [], readDeviceCatalog: async () => [], probe: async () => 'ok',
      memberLabel: member => member.key, invalidate: vi.fn(),
    };
    const router = createProviderGroupRouter({ directory, readGroup: () => config,
      listBindings: () => ({ [sid]: binding }), isTurnRunning: () => false, now: () => now});
    const fallback = vi.fn();
    const directGuest = { ownerRoute: 'share:group', requestSwitch: async () => offerToken };
    group = createProviderGroupService({
      router, directory, readGroup: () => config,
      readBinding: () => groupMode ? binding : null,
      writeBinding: async (_id, next) => { if (next) binding = { ...next, at: now }; },
      readResetAt: () => null,
      readSessionRow: async () => {
        // #5880 timing through the real coordinator: the native session may
        // close after the group captured its lease but before async eligibility.
        if (!closedBeforeEligibility && (name === 'session closes before eligibility' || name === 'close then user takeover')) {
          closedBeforeEligibility = true;
          h.coordinator.onSessionClosed(sid);
          if (name === 'close then user takeover') h.coordinator.clearError(sid);
        }
        return { agentKind: 'codex', model: 'model', providerId: 'openai', agentDeviceId: groupMode ? 'a' : 'share:group', remoteHostId: null, sdkSessionId: null };
      },
      isFailoverEligible: eligibility.providerGroup,
      leaseRecovery: (id: string, token: number) => h.coordinator.leaseUsageLimitRecovery(id, token),
      isLeaseCurrent: (id: string, lease: object) => h.coordinator.isUsageLimitRecoveryLeaseCurrent(id, lease),
      rearmContinue: (id: string, lease: object, at: number | null) => h.coordinator.rearmUsageLimitWait(id, lease, at),
      cancelContinue: (id: string, token: number) => h.coordinator.cancelUsageLimitWait(id, token),
      continueSession: async (id: string, token: number, info: Parameters<AgentInputCoordinator['continueAfterProviderGroupRecovery']>[2]) => {
        expect(await eligibility.providerGroup(id, { kind: 'failure', token })).toBe(true);
        expect(reconnect || reason === 'remote_agent_lost' ? info.agentReconnect : groupMode ? info.agentSwitch : info.groupSwitch).toBeDefined();
        return h.coordinator.continueAfterProviderGroupRecovery(id, token, info);
      },
      switchAgentLocation, guestSwitch, fallback, now: () => now, log: mocks.logger,
      ...(name === 'scheduled direct partial output' ? { directGuestSession: () => directGuest } : {}),
    // The service supplies real continuation metadata for each routing path.
    } satisfies Partial<ProviderGroupServiceDeps> as unknown as ProviderGroupServiceDeps);
    let handling: Promise<void> | undefined;
    h.onUsageLimitedTurnError.mockImplementation((id, signals, _item, token) => {
      const holdId = h.coordinator.getProviderGroupSwitchHoldId(id);
      const release = () => h.coordinator.releaseProviderGroupSwitchHold(id, holdId ?? undefined);
      if (expireFirstOffer) {
        expireFirstOffer = false;
        now += 120_001;
      }
      handling = group.onTurnError(id, signals, token, { beforeFallback: release, resumed: release }).finally(release);
      if (name === 'user takeover') {
        group.noteUserAction(id);
        h.coordinator.clearError(id);
      }
    });
    h.coordinator.enqueue(sid, makeItem('original', 'finish the task', { autoReviewUserText: 'finish the task', ...('patch' in input ? input.patch : {}) }));
    await flush();
    if (saveQueued) h.setPendingInteraction(true);
    if (savePreparing) h.getSdkSessionId.mockImplementationOnce(async () => {
      progressStarted.resolve();
      await progressReady.promise;
      return 'sdk-session';
    });
    expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'before-send', clientId: 'other' })).toBe(false);
    if (name !== 'scheduled direct partial output') guestSwitch.offer(sid, offerToken);
    h.setRunning(false);
    // The reported Codex error had only message/providerId, no sdkError code.
    h.coordinator.onTurnEvent(sid, 'error', limitMessage, reason ? { reason } : undefined);
    await flush();
    if (savingModel) {
      if (saveQueued || saveDispatched) await handling;
      else await progressStarted.promise;
      if (saveQueued || savePreparing) {
        expect(h.coordinator.getProjection(sid).usageLimitWait).toBeNull();
        expect(vendorSend).toHaveBeenCalledTimes(1);
      }
      if (saveQueued) expect(h.coordinator.getProjection(sid).pendingQueue.some(item => item.autoResume)).toBe(true);
      if (saveDispatched) expect(vendorSend).toHaveBeenCalledTimes(2);
      const save = createBotModelSelectionCoordinator({
        acquireSessionLock: acquireSendToSessionLock,
        cancelRecovery: id => { h.coordinator.cancelProviderGroupRecovery(id); },
        invalidate: id => group.noteUserAction(id),
      });
      try {
        if (name.startsWith('failed model save')) {
          await expect(save([sid], async () => { throw new Error('save failed'); })).rejects.toThrow('save failed');
        } else {
          await save([sid], async () => undefined);
        }
      } finally {
        progressReady.resolve();
        if (saveQueued) {
          h.setPendingInteraction(false);
          h.coordinator.wakeSession(sid, 'model-save-test');
        }
      }
    }
    await handling;
    await flush();
    if (reason) expect(h.onResumableTurnError).toHaveReturnedWith(null);
    expect(switchAgentLocation).toHaveBeenCalledTimes(reconnect || (blocked && !savingModel) ? 0 : 1);
    expect(vendorSend).toHaveBeenCalledTimes(blocked ? 1 : 2);
    expect(h.coordinator.getProviderGroupSwitchHoldId(sid)).toBeNull();
    expect(h.coordinator.getProjection(sid).usageLimitWait).toBeNull();
    if (!blocked) {
      expect(vendorSend.mock.calls[1]![1]).toEqual({ type: 'user', content: progress ? CONTINUE_AFTER_ERROR_PROMPT : 'finish the task' });
      expect(fallback).not.toHaveBeenCalled();
      if (name.startsWith('scheduled ')) expect(vendorSend.mock.calls[1]![3].origin).toMatchObject({ kind: 'scheduler', runId: 'run' });
      const originalToken = h.onUsageLimitedTurnError.mock.calls[0]![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token: originalToken })).toBe(false);
    } else if (name !== 'user takeover' && name !== 'close then user takeover') {
      expect(h.coordinator.getProjection(sid).error).toBe(limitMessage);
    }
    if ((savingModel || reason) && blocked) {
      expect(h.coordinator.getProjection(sid).pendingQueue.some(item => item.autoResume)).toBe(false);
      await h.coordinator.retryLastError(sid);
      await flush();
      expect(vendorSend).toHaveBeenCalledTimes(2);
      expect(h.coordinator.getProjection(sid).error).toBeNull();
    }
    if (name === 'expired offer') {
      h.onUiRetry.mockImplementation((id, _clientId, source) => {
        if (source === 'manual') group.noteUserAction(id);
      });
      await h.coordinator.retryLastError(sid);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(guestSwitch.takeNewRound(sid)).toBe(true);
      expect(guestSwitch.takeForOpen(sid)).toBeUndefined();
      // Retry starts a new round; the supplier can now issue a fresh offer for
      // the newly available member. The old, expired offer must never be reused.
      offerToken = 'fresh-offer';
      guestSwitch.offer(sid, offerToken);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      await handling;
      await flush();
      expect(switchAgentLocation).toHaveBeenCalledOnce();
      expect(h.sendToAgent).toHaveBeenCalledTimes(3);
      expect(h.coordinator.getProjection(sid).error).toBeNull();
      expect(guestSwitch.takeForOpen(sid)).toBeUndefined();
    }
    const expectedEligibility = Array(eligibleAtSend.length).fill(name !== 'unknown author' && name !== 'another task');
    // Initial scheduled input is not a human action; only its owned quota retry qualifies here.
    if (name.startsWith('scheduled ')) expectedEligibility[0] = false;
    expect(eligibleAtSend).toEqual(expectedEligibility);
    h.coordinator.onSessionClosed(sid);
  });

  // 测试价值
  // - 生产入口与可观察结果：AgentInputCoordinator.retryLastError / ownsCompanionProviderGroupInput +
  //   createAutomaticContinueEligibility + createProviderGroupService + runSessionExecutionAction；
  //   验证伙伴会话(source='bot')中跨任务转发输入(origin.kind='session' + 非字符串 autoReviewUserText)
  //   撞 usage-limit 后，无人操作仍拒绝换机；主人手动点重试保留原 origin/autoReviewUserText 与
  //   directSessionRecovery 边界，并在 before-send 与 failure(共享组 guestFailover / 自有组 / 多跳)
  //   触发换机；新到达的无人跨任务输入、非主人重试与 stop/clearError/模型保存均不继承。
  // - Bug／规则依据：docs/product-rules/provider-groups.md §6.1「伙伴主聊天与话题的故障换机」及现场反馈。
  // - 现有覆盖缺口：相邻 `companion group recovery: another task` 仅覆盖无人跨任务输入被拒绝，
  //   未覆盖手动重试（active-turn 零产出/有产出、directSessionRecovery、queue-head、多跳与失效边界）。
  // - 最小失败输入：source='bot' 活动伙伴收到 origin.kind='session' + autoReviewUserText={ kind: 'agent-request' }
  //   撞限额失败后调用 retryLastError(sid)，再进入 before-send 或再次撞限额。
  // - tier：unit（内存 fake + 真实协调器/资格/供应商组服务）。
  it.each([
    { name: 'shared group zero output', mode: 'shared' as const, progress: false },
    { name: 'shared group with progress', mode: 'shared' as const, progress: true },
    { name: 'shared group direct session input', mode: 'direct' as const, progress: false },
    { name: 'own group before-send and multi-hop failover', mode: 'own' as const, progress: false },
    { name: 'queue-head manual retry', mode: 'queue-head' as const, progress: false },
  ])('companion manual retry enables provider-group failover on forwarded input: $name', async ({ mode, progress }) => {
    const sid = `companion-manual-retry-${mode}-${progress ? 'progress' : 'zero'}`;
    const limitMessage = 'You’ve hit your usage limit';
    const forwardedOrigin = { kind: 'session' as const, senderSessionId: 'sender-task', displayText: 'check remote report' };
    const forwardedReviewText = { kind: 'agent-request' as const, request: { userText: null } };
    let group!: ReturnType<typeof createProviderGroupService>;
    let now = 1;
    let offerToken = 'offer-1';
    const guestSwitch = createProviderGroupGuestSwitch(() => now);
    const ownGroup = mode === 'own' || mode === 'queue-head';
    const members: ProviderGroupConfig['members'] = ['a', 'b', 'c'].map(device => ({
      key: `device:${device}:openai`, kind: 'device', agentDeviceId: device, providerId: 'openai',
      limit: 4, weight: 1, paused: false,
    }));
    const config: ProviderGroupConfig = { strategy: 'order', autoSwitch: true, members };
    let binding = { providerId: 'openai', memberKey: members[0]!.key, at: now };
    let activeDeviceId = ownGroup ? 'a' : 'share:group';
    const h = createHarness({
      providerGroupSwitchCandidate: (id, signals) =>
        group.mayHandleTurnError(id, signals) ? providerGroupSwitchCause(signals, 'run') : null,
    });
    h.onResumableTurnError.mockReturnValue(null);
    h.setHasAssistantProgressAfter(async () => progress);
    const originalSend = h.sendToAgent.getMockImplementation()!;
    const vendorSend = vi.fn(originalSend);
    const beforeSendEligibility: boolean[] = [];
    const ownerAuthoredAtSend: boolean[] = [];
    const ownerContinuationAtSend: boolean[] = [];
    let failFirstQueueHead = mode === 'queue-head';
    h.sendToAgent.mockImplementation(async (id, message, createOpts, sendOpts) => {
      const clientId = sendOpts.persistUserMessage?.clientId;
      beforeSendEligibility.push(h.coordinator.ownsCompanionProviderGroupInput(id, { kind: 'before-send', clientId }));
      ownerAuthoredAtSend.push(h.coordinator.isActiveInputOwnerAuthored(id));
      ownerContinuationAtSend.push(h.coordinator.isActiveInputOwnerContinuation(id));
      if (ownGroup) await group.beforeSend(id, { clientId });
      if (failFirstQueueHead) {
        failFirstQueueHead = false;
        return hostSendFailure('SEND_FAILED', limitMessage);
      }
      return vendorSend(id, message, createOpts, sendOpts);
    });
    const eligibility = createAutomaticContinueEligibility({
      ownerEpoch: () => 'owner',
      isPaused: id => h.coordinator.isExecutionPaused(id),
      readSession: async () => ({ source: 'bot', status: 'active', agentDeviceId: activeDeviceId }),
      isShared: () => false,
      goalOwnsRecovery: async () => false,
      readCompanion: async () => ({ role: 'canonical', profileStatus: 'active', hiddenAt: null, shadowed: false }),
      ownsCompanionInput: (id, context) => (context.kind === 'failure' || context.kind === 'before-send')
        && h.coordinator.ownsCompanionProviderGroupInput(id, context),
      ownsScheduledQuotaInput: (id, clientId) => !!h.coordinator.scheduledQuotaOrigin(id, clientId),
    });
    const switchAgentLocation = vi.fn<ProviderGroupServiceDeps['switchAgentLocation']>(async (id, next, opts) => {
      if (!ownGroup) expect(guestSwitch.takeForOpen(id)).toBe(offerToken);
      activeDeviceId = next.agentDeviceId ?? activeDeviceId;
      h.coordinator.onSessionClosed(id, opts?.beforeSend ? { preserveInputBoundary: true } : undefined);
      guestSwitch.release(id);
    });
    const directory: ProviderGroupServiceDeps['directory'] = {
      resolveMembers: async () => members.map(member => ({
        member, label: member.key, state: 'ok' as const,
        view: {
          id: 'openai', name: 'openai', source: 'builtin', auth: { method: 'oauth', native: 'codex' }, agents: ['codex'], connected: true,
          models: { codex: [{ id: 'model', name: 'model', contextWindow: 200_000, efforts: [], defaultEffort: null }] },
          routing: { codex: { upstream: 'https://example.test', authStrategy: 'oauth-passthrough' } },
        },
      })),
      listCandidates: async () => [], readDeviceCatalog: async () => [], probe: async () => 'ok',
      memberLabel: member => member.key, invalidate: vi.fn(),
    };
    const router = createProviderGroupRouter({
      directory, readGroup: () => config, listBindings: () => ({ [sid]: binding }), isTurnRunning: () => false, now: () => now,
    });
    const fallback = vi.fn();
    group = createProviderGroupService({
      router, directory, readGroup: () => config,
      readBinding: () => ownGroup ? binding : null,
      writeBinding: async (_id, next) => { if (next) binding = { ...next, at: now }; },
      readResetAt: () => null,
      isTurnRunning: () => false,
      readSessionRow: async () => ({
        agentKind: 'codex', model: 'model', providerId: 'openai', agentDeviceId: activeDeviceId, remoteHostId: null, sdkSessionId: null,
      }),
      isFailoverEligible: eligibility.providerGroup,
      leaseRecovery: (id, token) => h.coordinator.leaseUsageLimitRecovery(id, token),
      isLeaseCurrent: (id, lease) => h.coordinator.isUsageLimitRecoveryLeaseCurrent(id, lease),
      rearmContinue: (id, lease, at) => h.coordinator.rearmUsageLimitWait(id, lease, at),
      cancelContinue: (id, token) => h.coordinator.cancelUsageLimitWait(id, token),
      continueSession: async (id, token, info) => {
        expect(await eligibility.providerGroup(id, { kind: 'failure', token })).toBe(true);
        return h.coordinator.continueAfterProviderGroupRecovery(id, token, info);
      },
      switchAgentLocation, guestSwitch, fallback, now: () => now, log: mocks.logger,
    } satisfies Partial<ProviderGroupServiceDeps> as unknown as ProviderGroupServiceDeps);
    h.onUiRetry.mockImplementation((id, _clientId, source) => {
      if (source === 'manual') group.noteUserAction(id);
    });
    let handling: Promise<void> | undefined;
    h.onUsageLimitedTurnError.mockImplementation((id, signals, _item, token) => {
      const holdId = h.coordinator.getProviderGroupSwitchHoldId(id);
      const release = () => h.coordinator.releaseProviderGroupSwitchHold(id, holdId ?? undefined);
      handling = group.onTurnError(id, signals, token, { beforeFallback: release, resumed: release }).finally(release);
    });

    const initialItem = makeItem('forwarded-1', 'check remote report', {
      origin: forwardedOrigin,
      autoReviewUserText: forwardedReviewText,
    });
    if (mode === 'direct') {
      const runtime = { instanceId: 'live-direct-bot' };
      h.setTurnSessionIdentity(runtime);
      h.setTurnGeneration(1);
      h.coordinator.rememberDirectSessionInput(runtime, 1, initialItem, h.coordinator.getInputAbortSignal(sid),
        { permissionMode: 'auto', planMode: false });
      guestSwitch.offer(sid, offerToken);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage, undefined, { sessionInstanceId: 'live-direct-bot', sessionTurnGeneration: 1 });
    } else {
      h.coordinator.enqueue(sid, initialItem);
      if (mode === 'queue-head') {
        await vi.waitFor(() => expect(h.coordinator.getProjection(sid).recovery?.kind).toBe('queue-head'));
      } else {
        await vi.waitFor(() => expect(vendorSend).toHaveBeenCalledTimes(1));
        if (!ownGroup) guestSwitch.offer(sid, offerToken);
        h.setRunning(false);
        h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      }
    }
    await flush();
    await handling;
    await flush();

    // Unattended forwarded input must never auto-failover.
    expect(switchAgentLocation).not.toHaveBeenCalled();
    expect(h.coordinator.getProjection(sid).error).toContain(limitMessage);
    expect(h.coordinator.getProjection(sid).recovery?.kind).toBe(mode === 'queue-head' ? 'queue-head' : 'active-turn');
    if (ownGroup) router.markCooling('openai', members[0]!.key, now + 60_000);

    // Owner clicks manual Retry via real INPUT_RETRY_LAST_ERROR IPC handler: keeps original
    // origin/autoReviewUserText/directSessionRecovery, does not promote owner-author boundaries,
    // and enables companion group failover.
    const sendsBeforeRetry = vendorSend.mock.calls.length;
    await createInputRetryHarness(h.coordinator)(sid, {
      ownerConfirmed: true,
      confirmedRecoveryClientId: 'forwarded-1',
    });
    await vi.waitFor(() => expect(vendorSend).toHaveBeenCalledTimes(sendsBeforeRetry + 1));
    await flush();
    const retryCall = vendorSend.mock.calls.at(-1)!;
    expect(retryCall[1]).toEqual({ type: 'user', content: progress ? CONTINUE_AFTER_ERROR_PROMPT : 'check remote report' });
    expect(retryCall[3].persistUserMessage?.origin).toEqual(forwardedOrigin);
    if (mode === 'direct') {
      expect(retryCall[3].directSessionRecovery).toEqual({ permissionMode: 'auto', planMode: false });
      expect(h.coordinator.isActiveInputAccountScoped(sid)).toBe(false);
    }
    expect(ownerAuthoredAtSend.every(v => v === false)).toBe(true);
    expect(ownerContinuationAtSend.every(v => v === false)).toBe(true);
    expect(beforeSendEligibility.at(-1)).toBe(true);

    if (ownGroup) {
      // before-send relocated away from cooling member `a` to `b` before dispatch.
      expect(switchAgentLocation).toHaveBeenCalledTimes(1);
      expect(binding.memberKey).toBe('device:b:openai');
      expect(activeDeviceId).toBe('b');
    }

    // Now the retried turn hits usage-limit -> failure triggers failover (shared guestFailover or own group b -> c).
    offerToken = 'offer-manual-retry';
    if (!ownGroup) guestSwitch.offer(sid, offerToken);
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', limitMessage);
    await flush();
    await handling;
    await vi.waitFor(() => expect(vendorSend).toHaveBeenCalledTimes(sendsBeforeRetry + 2));
    await flush();

    expect(switchAgentLocation).toHaveBeenCalledTimes(ownGroup ? 2 : 1);
    if (ownGroup) {
      expect(binding.memberKey).toBe('device:c:openai');
      expect(activeDeviceId).toBe('c');
    }
    expect(h.coordinator.getProjection(sid).error).toBeNull();
    expect(beforeSendEligibility.at(-1)).toBe(true);
    if (mode === 'direct') {
      expect(vendorSend.mock.calls.at(-1)![3].directSessionRecovery).toEqual({ permissionMode: 'auto', planMode: false });
    }

    // Multi-hop: if the provider-group continuation derived from manual retry hits usage-limit again
    // on the same turn, it still inherits companion failover ownership.
    if (mode === 'shared' && !progress) {
      offerToken = 'offer-hop-2';
      guestSwitch.offer(sid, offerToken);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      await handling;
      await flush();
      expect(switchAgentLocation).toHaveBeenCalledTimes(2);
      expect(h.coordinator.getProjection(sid).error).toBeNull();
    }

    // Finish this turn, then verify a brand-new unattended forwarded input does NOT inherit eligibility.
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await flush();
    const switchesBeforeNext = switchAgentLocation.mock.calls.length;
    const sendsBeforeNext = vendorSend.mock.calls.length;
    offerToken = 'offer-later-unattended';
    if (!ownGroup) guestSwitch.offer(sid, offerToken);
    h.coordinator.enqueue(sid, makeItem('forwarded-next', 'later unattended task', {
      origin: forwardedOrigin,
      autoReviewUserText: forwardedReviewText,
    }));
    await vi.waitFor(() => expect(vendorSend).toHaveBeenCalledTimes(sendsBeforeNext + 1));
    await flush();
    expect(beforeSendEligibility.at(-1)).toBe(false);
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', limitMessage);
    await flush();
    await handling;
    await flush();
    expect(switchAgentLocation).toHaveBeenCalledTimes(switchesBeforeNext);
    expect(h.coordinator.getProjection(sid).error).toBe(limitMessage);
    h.coordinator.onSessionClosed(sid);
  });

  it.each([
    'omitted ownerConfirmed',
    'omitted IPC ownerConfirmed',
    'missing confirmedRecoveryClientId on IPC retry',
    'mismatched confirmedRecoveryClientId',
    'session_control retry',
    'shared-task caller',
    'shared-task authored item',
    'stop with keepQueue',
    'clearError',
    'clearError while retry active',
    'model save',
    'autoRetryLastError',
    'new owner input while retry active',
    'new owner input while retry queued',
    'updateQueuedWorkingDir preserves failover eligibility',
    'unattended queue traffic preserves confirmed retry',
    'automated compact preserves confirmed retry',
    'owner compact revokes confirmed retry',
  ] as const)('companion manual-retry failover enforces boundary: %s', async scenario => {
    const sid = `companion-manual-boundary-${scenario.replace(/\s+/g, '-')}`;
    const forwardedOrigin = { kind: 'session' as const, senderSessionId: 'sender', displayText: 'forwarded' };
    const forwardedReviewText = { kind: 'agent-request' as const, request: { userText: null } };
    const limitMessage = 'You’ve hit your usage limit';
    const h = createHarness();
    h.onResumableTurnError.mockReturnValue(null);
    h.setHasAssistantProgressAfter(async () => false);
    const originalSend = h.sendToAgent.getMockImplementation()!;
    const beforeSendEligible: boolean[] = [];
    let failBeforePersist = scenario === 'stop with keepQueue' || scenario === 'clearError';
    h.sendToAgent.mockImplementation(async (id, message, createOpts, sendOpts) => {
      beforeSendEligible.push(h.coordinator.ownsCompanionProviderGroupInput(id, {
        kind: 'before-send', clientId: sendOpts.persistUserMessage?.clientId,
      }));
      if (failBeforePersist) {
        failBeforePersist = false;
        return hostSendFailure('SEND_FAILED', limitMessage);
      }
      return originalSend(id, message, createOpts, sendOpts);
    });

    const item = makeItem('forwarded-boundary', 'forwarded', {
      origin: forwardedOrigin,
      autoReviewUserText: forwardedReviewText,
      ...(scenario === 'shared-task authored item'
        ? { sharedTaskAuthor: { sharedTaskId: 'st', sessionId: sid, memberId: 'm', accountId: 'guest', displayName: 'Guest' } }
        : {}),
    });
    h.coordinator.enqueue(sid, item);
    await flush();
    if (scenario !== 'stop with keepQueue' && scenario !== 'clearError') {
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
    }

    if (scenario === 'omitted ownerConfirmed') {
      await h.coordinator.retryLastError(sid);
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(false);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token })).toBe(false);
    } else if (scenario === 'omitted IPC ownerConfirmed') {
      await createInputRetryHarness(h.coordinator)(sid, undefined);
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(false);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token })).toBe(false);
    } else if (scenario === 'missing confirmedRecoveryClientId on IPC retry') {
      await createInputRetryHarness(h.coordinator)(sid, { ownerConfirmed: true });
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(false);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token })).toBe(false);
    } else if (scenario === 'mismatched confirmedRecoveryClientId') {
      await createInputRetryHarness(h.coordinator)(sid, {
        ownerConfirmed: true,
        confirmedRecoveryClientId: 'older-failed-item',
      });
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(false);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token })).toBe(false);
    } else if (scenario === 'session_control retry') {
      await runSessionExecutionAction(
        { targetSessionId: sid, action: 'retry', beforeMutation: async () => {} },
        { coordinator: h.coordinator, persist: async () => {}, compact: async () => {} },
      );
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(false);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token })).toBe(false);
    } else if (scenario === 'shared-task caller') {
      const capture = {
        author: { sharedTaskId: 'st', sessionId: sid, memberId: 'm', accountId: 'guest', displayName: 'Guest' },
        isCurrent: () => true,
        authorize: () => true,
      } as unknown as NonNullable<ReturnType<typeof getDeviceLinkInvokeContext>>['sharedTask'];
      await runDeviceLinkInvokeContext(
        { controllerDeviceId: 'guest-device', channel: 'maker:input:retry-last-error', sharedTask: capture },
        () => h.coordinator.retryLastError(sid, undefined, undefined, {
          ownerConfirmed: true,
          confirmedRecoveryClientId: 'forwarded-boundary',
        }),
      );
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(false);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token })).toBe(false);
    } else if (scenario === 'shared-task authored item') {
      await h.coordinator.retryLastError(sid, undefined, undefined, {
        ownerConfirmed: true,
        confirmedRecoveryClientId: 'forwarded-boundary',
      });
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(false);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token })).toBe(false);
    } else if (scenario === 'stop with keepQueue') {
      // Manual retry queues the head; before dispatch completes, Stop(keepQueue, pauseQueue) revokes the mark.
      h.setPendingInteraction(true);
      await h.coordinator.retryLastError(sid, undefined, undefined, {
        ownerConfirmed: true,
        confirmedRecoveryClientId: 'forwarded-boundary',
      });
      await flush();
      h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
      h.setPendingInteraction(false);
      h.coordinator.resume(sid);
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(false);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token })).toBe(false);
    } else if (scenario === 'clearError') {
      failBeforePersist = true;
      await h.coordinator.retryLastError(sid, undefined, undefined, {
        ownerConfirmed: true,
        confirmedRecoveryClientId: 'forwarded-boundary',
      });
      await flush();
      expect(h.coordinator.getProjection(sid).recovery?.kind).toBe('queue-head');
      h.coordinator.clearError(sid);
      h.coordinator.enqueue(sid, makeItem('ui-cont', CONTINUE_AFTER_ERROR_PROMPT, { originalSyntheticTrigger: 'continue' }));
      await flush();
      expect(beforeSendEligible).toEqual([false, true, false]);
    } else if (scenario === 'clearError while retry active') {
      // PR #14854 / r4773846460: clearError after a confirmed retry has already entered
      // activeTurn must still revoke all in-flight failover markers immediately.
      await h.coordinator.retryLastError(sid, undefined, undefined, {
        ownerConfirmed: true,
        confirmedRecoveryClientId: 'forwarded-boundary',
      });
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(true);
      h.coordinator.clearError(sid);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token })).toBe(false);
    } else if (scenario === 'model save') {
      await h.coordinator.retryLastError(sid, undefined, undefined, {
        ownerConfirmed: true,
        confirmedRecoveryClientId: 'forwarded-boundary',
      });
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(true);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      const lease = h.coordinator.leaseUsageLimitRecovery(sid, token)!;
      const continueToken = h.coordinator.rearmUsageLimitWait(sid, lease, 100)!;
      h.setPendingInteraction(true);
      await h.coordinator.continueAfterProviderGroupRecovery(sid, continueToken, INFO);
      await flush();
      h.coordinator.cancelProviderGroupRecovery(sid);
      h.setPendingInteraction(false);
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token: continueToken, lease })).toBe(false);
    } else if (scenario === 'autoRetryLastError') {
      await h.coordinator.retryLastError(sid, undefined, undefined, {
        ownerConfirmed: true,
        confirmedRecoveryClientId: 'forwarded-boundary',
      });
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(true);
      h.setResumableTurnErrorTakeover(INFO);
      h.onResumableTurnError.mockImplementationOnce(() => INFO);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', 'stream interrupted');
      await flush();
      await expect(h.coordinator.autoRetryLastError(sid, INFO.sessionTotal)).resolves.toBe('resumed');
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(false);
    } else if (scenario === 'new owner input while retry active') {
      await h.coordinator.retryLastError(sid, undefined, undefined, {
        ownerConfirmed: true,
        confirmedRecoveryClientId: 'forwarded-boundary',
      });
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(true);
      h.coordinator.enqueue(sid, makeItem('owner-newer-active', 'owner takes over'));
      await flush();
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token })).toBe(false);
    } else if (scenario === 'new owner input while retry queued') {
      h.coordinator.setInteractionLock(sid, 'retry-lock', true);
      await h.coordinator.retryLastError(sid, undefined, undefined, {
        ownerConfirmed: true,
        confirmedRecoveryClientId: 'forwarded-boundary',
      });
      await flush();
      h.coordinator.enqueue(sid, makeItem('owner-newer-queued', 'owner takes over while queued'));
      h.coordinator.setInteractionLock(sid, 'retry-lock', false);
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(false);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token })).toBe(false);
    } else if (scenario === 'updateQueuedWorkingDir preserves failover eligibility') {
      h.coordinator.setInteractionLock(sid, 'worktree-lock', true);
      await h.coordinator.retryLastError(sid, undefined, undefined, {
        ownerConfirmed: true,
        confirmedRecoveryClientId: 'forwarded-boundary',
      });
      await flush();
      h.coordinator.updateQueuedWorkingDir(sid, '/rebased/worktree');
      h.coordinator.setInteractionLock(sid, 'worktree-lock', false);
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(true);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token })).toBe(true);
    } else if (scenario === 'unattended queue traffic preserves confirmed retry') {
      h.coordinator.setInteractionLock(sid, 'traffic-lock', true);
      await h.coordinator.retryLastError(sid, undefined, undefined, {
        ownerConfirmed: true,
        confirmedRecoveryClientId: 'forwarded-boundary',
      });
      await flush();
      // Unattended cross-task, Orca, and plugin traffic arriving while queued or active
      // must NOT strip failover eligibility from the already owner-confirmed retry.
      h.coordinator.enqueue(sid, makeItem('forwarded-later', 'later cross-task', {
        origin: forwardedOrigin,
        autoReviewUserText: forwardedReviewText,
      }));
      h.coordinator.enqueue(sid, makeItem('plugin-task:later', 'plugin ping', {
        sourcePlugin: { pluginId: 'demo-plugin', name: 'Demo' },
      }));
      h.coordinator.setInteractionLock(sid, 'traffic-lock', false);
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(true);
      h.coordinator.enqueue(sid, makeItem('orca-later', 'orca report', {
        origin: { kind: 'orca', senderLabel: 'worker', displayText: 'orca' },
      }));
      await flush();
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token })).toBe(true);
    } else if (scenario === 'automated compact preserves confirmed retry') {
      // PR #14854 / r4773000082: automated session_control compact (ownerConfirmed=false)
      // must NOT strip failover eligibility from an owner-confirmed retry while queued or active.
      h.coordinator.setInteractionLock(sid, 'compact-lock', true);
      await h.coordinator.retryLastError(sid, undefined, undefined, {
        ownerConfirmed: true,
        confirmedRecoveryClientId: 'forwarded-boundary',
      });
      await flush();
      await h.coordinator.compact(sid, makeItem('compact-auto-queued', '').createOpts, { ownerConfirmed: false });
      h.coordinator.setInteractionLock(sid, 'compact-lock', false);
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(true);
      await h.coordinator.compact(sid, makeItem('compact-auto-active', '').createOpts, { ownerConfirmed: false });
      await flush();
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token })).toBe(true);
    } else if (scenario === 'owner compact revokes confirmed retry') {
      // Interactive /compact (ownerConfirmed=true) is an explicit owner takeover and revokes
      // failover eligibility from an already confirmed retry.
      h.coordinator.setInteractionLock(sid, 'compact-lock', true);
      await h.coordinator.retryLastError(sid, undefined, undefined, {
        ownerConfirmed: true,
        confirmedRecoveryClientId: 'forwarded-boundary',
      });
      await flush();
      await h.coordinator.compact(sid, makeItem('compact-owner-queued', '').createOpts, { ownerConfirmed: true });
      h.coordinator.setInteractionLock(sid, 'compact-lock', false);
      await flush();
      expect(beforeSendEligible.at(-1)).toBe(false);
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'error', limitMessage);
      await flush();
      const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
      expect(h.coordinator.ownsCompanionProviderGroupInput(sid, { kind: 'failure', token })).toBe(false);
    }
    h.coordinator.onSessionClosed(sid);
  });
  const LIMIT_SIGNALS = { sdkError: 'rate_limit', usageResetAt: 5_000_000 };
  const MESSAGE = "You've hit your session limit";
  const INFO = {
    reason: USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
    attempt: 1,
    maxAttempts: 1,
    sessionTotal: 0,
  };

  // #6671/r4339380528, unit: queue acceptance releases the original hold, so a
  // runtime close after onPersisted used to erase the product owner before the
  // real coordinator's onDiscarded outcome. Prior tests manually cleared the
  // gate and missed the upstream waiter. Import the close adapter used by register
  // with the real lifecycle/coordinator/controller and a paused send transaction.
  it.each(['failed', 'closed-failed', 'closed-dispatched'] as const)(
    'finishes the upstream waiter after a queued group continuation: %s', async outcome => {
      const sid = 'group-close-upstream';
      const h = createHarness({ providerGroupSwitchCandidate: () => 'overload' });
      const gate = createDeferredProductTurnFailureGate();
      let close!: () => void;
      const session = {
        id: sid, instanceId: 'original', getTurnGeneration: () => 0,
        setInteractionListener: vi.fn(),
        onStatusChange: (listener: (status: string) => void) => {
          close = () => listener('closed'); return () => {};
        },
      } as unknown as Session;
      const upstream = new UpstreamMergeController({
        read: () => ({ state: {
          id: 'group-close-operation', status: 'conflict', ref: 'main',
          upstreamCommit: 'a'.repeat(40), hasWorkspace: true, sessionId: sid,
        }, sessionOwner: 'account' }),
        write: vi.fn(), publish: vi.fn(), owner: () => 'account', hasWorkspace: () => true,
        exclusive: async run => run(),
        latest: async () => ({ ref: 'main', commit: 'a'.repeat(40) }),
        prepare: async state => state, cancel: async () => {},
        session: async (_state, _opts, bind) => { bind(sid); return sid; },
        running: () => false, refresh: async () => {}, cleanup: async () => true,
        apply: async state => ({ ...state, status: 'merged', commit: 'b'.repeat(40) }),
      } satisfies UpstreamMergeDependencies);
      await upstream.resolve(undefined, 'group-close-operation');
      const abort = new AbortController();
      let waiter: unknown = 'pending';
      const completion = upstream.waitForCompletion('group-close-operation', abort.signal)
        .then(state => { waiter = state.status; }, error => { waiter = error.code; });
      const settleFailure = () => gate.settle(sid,
        owner => owner.session === session && owner.generation === session.getTurnGeneration(),
        () => { void upstream.interrupt(sid); });
      const errors = createProviderGroupHeldTurnErrors({
        capture: () => null, persist: vi.fn(), surface: vi.fn(), settleFailure,
        ownerKey: () => 'account',
        releaseHold: (id, hold) => h.coordinator.releaseProviderGroupSwitchHold(id, hold),
      });
      const delivered = vi.fn();
      const terminals = createProviderGroupHeldWorkerTerminals({ deliver: delivered, ownerKey: () => 'account' });
      const recovery = createProviderGroupHeldRecovery({ errors, terminals, settleFailure, ownerKey: () => 'account' });
      const beforeCloseTeardown = createSessionCloseTeardown<Session>({
        clearCompactRuntimeRefresh: vi.fn(), cancelDirectAbortReconciliation: vi.fn(),
        clearPendingFailedTurnPersist: vi.fn(), isRehydrateCloseSuppressed: () => false,
        getProviderGroupSwitchHoldId: id => h.coordinator.getProviderGroupSwitchHoldId(id),
        hasPendingProviderGroupContinuation: recovery.hasPendingContinuation,
        clearDeferredProductTurnFailure: (id, runtime, options) => gate.clearSession(id, runtime, options),
      });
      const binding = createSessionBindingLifecycle({
        log: { warn: vi.fn() }, restoreInteractionListener: vi.fn(), beforeReplace: vi.fn(),
        onBind: vi.fn(), broadcastStatus: vi.fn(), captureCloseContext: () => null,
        cleanupClosedSession: () => h.coordinator.onSessionClosed(sid),
        beforeCloseTeardown, finalizeClosedSession: vi.fn(),
      });
      const registration = binding.beginBinding(session)!;
      binding.attachStatusListener(registration);
      const entered = deferred<void>(), finishSend = deferred<void>();
      h.onDiscardedQueuedMessage.mockImplementation(() => recovery.settleContinuation(sid, false));
      h.onDispatchedUserTurn.mockImplementation(() => {
        gate.clearSession(sid); recovery.settleContinuation(sid, true);
      });
      try {
        h.coordinator.enqueue(sid, makeItem('original-input', 'resolve upstream'));
        await flush();
        h.setRunning(false);
        const failure = { message: 'model at capacity', reason: 'upstream-overload' };
        h.coordinator.onTurnEvent(sid, 'error', failure.message, failure);
        const hold = h.coordinator.getProviderGroupSwitchHoldId(sid)!;
        expect(hold).toEqual(expect.any(Number));
        gate.defer(captureProductTurnFailureOwner(session, { type: 'error', source: 'codex', data: failure }));
        errors.stash(sid, hold, failure);
        terminals.stash(sid, hold, 'held-terminal');
        const token = h.onUsageLimitedTurnError.mock.calls.at(-1)![3];
        const lease = h.coordinator.leaseUsageLimitRecovery(sid, token)!;
        const rearmed = h.coordinator.rearmUsageLimitWait(sid, lease, 1)!;
        h.sendToAgent.mockImplementationOnce(async (id, _message, _opts, sendOpts) => {
          await persistQueuedUserMessage(id, sendOpts);
          entered.resolve();
          await finishSend.promise;
          return outcome === 'closed-dispatched' ? sendSuccess() : sessionDispatchFailure('group-close');
        });
        expect(await h.coordinator.continueAfterUsageLimitReset(sid, rearmed, INFO)).toBe('resumed');
        recovery.discard(sid, hold);
        recovery.release(sid, hold);
        await entered.promise;
        expect(h.coordinator.getProviderGroupSwitchHoldId(sid)).toBeNull();
        expect(h.coordinator.hasUsageLimitRecovery(sid)).toBe(false);
        if (outcome.startsWith('closed-')) close();
        expect(gate.pending(sid)).toBeDefined();
        finishSend.resolve();
        await flush();
        if (outcome === 'closed-dispatched') {
          await upstream.finish(sid);
          expect(delivered).not.toHaveBeenCalled();
          expect(upstream.status()?.status).toBe('merged');
        } else {
          expect(delivered).toHaveBeenCalledExactlyOnceWith(sid, 'held-terminal');
          expect(upstream.status()).toMatchObject({ status: 'failed', error: 'interrupted' });
        }
        await completion;
        expect(waiter).toBe(outcome === 'closed-dispatched' ? 'merged' : 'interrupted');
        expect(gate.pending(sid)).toBeUndefined();
      } finally {
        finishSend.resolve(); abort.abort(); await completion;
        h.coordinator.onSessionClosed(sid);
      }
    },
  );

  // Unit regression through onTurnEvent: an overload and a switch candidate used
  // to spend the generic retry budget instead of handing off (including a guest's
  // short-lived switch offer). #10090: teammate quota recovery must not preempt
  // group switching either; both persisted and pending-persist paths must agree.
  // Cover both a settled user row and an error arriving before that row persists.
  it.each([false, true].flatMap(pendingPersist => (['overload', 'usage-limit'] as const).map(cause => ({ pendingPersist, cause }))))('prioritizes group $cause recovery (pending persist: $pendingPersist)', async ({ pendingPersist, cause }) => {
    const sid = `group-${cause}-${pendingPersist}`;
    const signals = cause === 'usage-limit' ? { usageLimit: true } : { reason: 'upstream-overload', codexErrorInfo: 'serverOverloaded' };
    const candidate = vi.fn<NonNullable<AgentInputCoordinatorDeps['providerGroupSwitchCandidate']>>(
      () => cause,
    );
    const h = createHarness({ providerGroupSwitchCandidate: candidate });
    h.setResumableTurnErrorTakeover({ attempt: 1, maxAttempts: 5, sessionTotal: 1 });
    h.setResumableTurnErrorCandidate(signals => isInterruptedTurnError(signals) || isBotCandidateUnavailable(signals));
    const persisted = deferred<Record<string, never>>();
    if (pendingPersist) mocks.createMessage.mockImplementationOnce(() => persisted.promise);
    h.coordinator.enqueue(sid, makeItem('q-capacity', 'finish the task'));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', cause === 'usage-limit' ? 'Usage limit reached' : 'model at capacity', signals);
    if (pendingPersist) {
      expect(h.coordinator.isAutoResumeDeferred(sid)).toBe(true);
      expect(h.onUsageLimitedTurnError).not.toHaveBeenCalled();
      persisted.resolve({});
    }
    await flush();

    expect(h.coordinator.getProjection(sid)).toMatchObject({
      error: null,
      autoResumePending: { groupSwitchPending: { cause } },
      recovery: { kind: 'active-turn' },
    });
    expect(h.coordinator.isAutoResumePending(sid)).toBe(false);
    expect(h.onResumableTurnError).not.toHaveBeenCalled();
    expect(h.onUsageLimitedTurnError).toHaveBeenCalledExactlyOnceWith(
      sid,
      expect.objectContaining(signals),
      expect.objectContaining({ clientId: 'q-capacity' }),
      expect.any(Number),
    );
    if (pendingPersist) {
      expect(h.onResumableTurnErrorDiscarded).toHaveBeenCalledExactlyOnceWith(sid, {
        surfaceError: true,
        owner: expect.objectContaining({ clientId: 'q-capacity' }),
        providerGroupSwitchHoldId: h.coordinator.getProviderGroupSwitchHoldId(sid),
      });
    }
    expect(h.projections.every(projection => projection.error === null)).toBe(true);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  });

  it.each([null, 'unavailable'] as const)('keeps generic recovery when the switch cause is %s', async cause => {
    const h = createHarness({ providerGroupSwitchCandidate: () => cause });
    const takeover = { attempt: 1, maxAttempts: 5, sessionTotal: 1 };
    h.setResumableTurnErrorTakeover(takeover);
    h.coordinator.enqueue('group-recovery', makeItem('q-recovery', 'finish the task'));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent('group-recovery', 'error', 'retryable upstream failure', {
      reason: cause === null ? 'upstream-overload' : 'remote-agent-lost',
    });
    expect(h.coordinator.getProjection('group-recovery')).toMatchObject({ error: null, autoResumePending: takeover });
    expect(h.coordinator.isAutoResumePending('group-recovery')).toBe(true);
    expect(h.onUsageLimitedTurnError).not.toHaveBeenCalled();
  });

  // Unit regression for #6671 review: use the real remote-binding candidate and
  // async configuration check. The old test's constant candidate never covered
  // autoSwitch=false; usage-limit fallback cannot recover upstream-overload.
  it.each([false, true].flatMap(pendingPersist => (['overload', 'usage-limit'] as const).map(cause => ({ pendingPersist, cause }))))('restores $cause recovery after the remote group declines (pending persist: $pendingPersist)', async ({ pendingPersist, cause }) => {
    const sid = `remote-group-disabled-${cause}`;
    const signals = cause === 'usage-limit' ? { usageLimit: true } : { reason: 'upstream-overload' };
    let group!: ReturnType<typeof createProviderGroupService>;
    const h = createHarness({ providerGroupSwitchCandidate: (id, signals) => group.mayHandleTurnError(id, signals) ? providerGroupSwitchCause(signals, 'run') : null });
    const fallback = vi.fn();
    const remoteRead = vi.fn(async () => ({ strategy: 'expiring', autoSwitch: false, members: [] }));
    group = createProviderGroupService({
      readBinding: () => ({ providerId: 'codex', memberKey: 'local', groupDeviceId: 'other', at: 1 }),
      remote: { readGroup: remoteRead },
      leaseRecovery: (id: string, token: number) => h.coordinator.leaseUsageLimitRecovery(id, token),
      readResetAt: () => null,
      fallback,
      log: mocks.logger,
    } as unknown as ProviderGroupServiceDeps);
    const takeover = { attempt: 1, maxAttempts: 5, sessionTotal: 1 };
    h.setResumableTurnErrorTakeover(takeover);
    h.setResumableTurnErrorCandidate(signals => isInterruptedTurnError(signals) || isBotCandidateUnavailable(signals));
    const persisted = deferred<Record<string, never>>();
    if (pendingPersist) mocks.createMessage.mockImplementationOnce(() => persisted.promise);
    const adopted = vi.fn();
    let handling: Promise<void> | undefined;
    h.onUsageLimitedTurnError.mockImplementation((id, signals, _item, token) => {
      handling = group.onTurnError(id, signals, token, {
        notHandled: () => h.coordinator.resumeAfterProviderGroupDeclined(id, token, signals, adopted),
      });
    });
    h.coordinator.enqueue(sid, makeItem('capacity', 'finish the task'));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', cause === 'usage-limit' ? 'Usage limit reached' : 'model at capacity', signals);
    if (pendingPersist) persisted.resolve({});
    await flush();
    await handling;
    expect(remoteRead).toHaveBeenCalledExactlyOnceWith('other', 'codex');
    expect(h.onResumableTurnError).toHaveBeenCalledTimes(1);
    expect(adopted).toHaveBeenCalledExactlyOnceWith(1);
    expect(fallback).not.toHaveBeenCalled();
    expect(h.coordinator.getProviderGroupSwitchHoldId(sid)).toBeNull();
    expect(h.coordinator.getProjection(sid)).toMatchObject({ error: null, autoResumePending: takeover });
    expect(h.projections.every(projection => projection.error === null)).toBe(true);
    const token = h.onUsageLimitedTurnError.mock.calls[0]![3];
    // A duplicate/late callback no longer owns that failed turn.
    expect(h.coordinator.resumeAfterProviderGroupDeclined(sid, token, signals, adopted)).toBe(false);
    expect(adopted).toHaveBeenCalledTimes(1);
  });

  async function failWhileSwitching(sid: string, cause: 'usage-limit' | 'unavailable' | null = 'usage-limit') {
    const candidate = vi.fn<NonNullable<AgentInputCoordinatorDeps['providerGroupSwitchCandidate']>>(
      () => cause,
    );
    const h = createHarness({ providerGroupSwitchCandidate: candidate });
    h.setHasAssistantProgressAfter(async () => true);
    h.coordinator.enqueue(sid, makeItem('q-first', 'original long task'));
    await flush();
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'error', MESSAGE, LIMIT_SIGNALS);
    await flush();
    const token = h.onUsageLimitedTurnError.mock.calls.at(-1)?.[3] as number;
    return { h, candidate, token };
  }

  it('shows "switching computer" instead of the error while the group tries the next computer', async () => {
    const sid = 'group-hold';
    const { h, candidate } = await failWhileSwitching(sid);
    expect(candidate).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ message: MESSAGE, ...LIMIT_SIGNALS }),
      expect.objectContaining({ clientId: 'q-first' }),
    );
    // 登记先于第一次投影：一帧红横幅都不出。
    expect(h.projections.every((projection) => projection.error === null)).toBe(true);
    const projection = latestProjection(h.projections);
    expect(projection.autoResumePending).toMatchObject({
      error: MESSAGE,
      groupSwitchPending: { cause: 'usage-limit' },
    });
    expect(projection.usageLimitWait).toBeNull();
    // 重试入口与限额候选仍绑定这次错误，换电脑的交接照常拿得到句柄。
    expect(projection.recovery?.kind).toBe('active-turn');
    expect(h.onUsageLimitedTurnError).toHaveBeenCalledTimes(1);
    expect(h.coordinator.getProviderGroupSwitchHoldId(sid)).toEqual(expect.any(Number));
  });

  it('surfaces the error once the switch gives up', async () => {
    const sid = 'group-hold-release';
    const { h, token } = await failWhileSwitching(sid);
    const holdId = h.coordinator.getProviderGroupSwitchHoldId(sid)!;
    expect(h.coordinator.releaseProviderGroupSwitchHold(sid, holdId + 1)).toBe(false);
    expect(latestProjection(h.projections).error).toBeNull();
    expect(h.coordinator.releaseProviderGroupSwitchHold(sid, holdId)).toBe(true);
    const projection = latestProjection(h.projections);
    expect(projection.error).toBe(MESSAGE);
    expect(projection.autoResumePending).toBeUndefined();
    expect(h.coordinator.getProviderGroupSwitchHoldId(sid)).toBeNull();
    // 交回额度重置后自动继续：仍能挂上等待。
    expect(h.coordinator.armUsageLimitWait(sid, token, 9_000_000)).toBe(true);
    expect(latestProjection(h.projections).usageLimitWait).toEqual({ resumeAt: 9_000_000 });
  });

  it('never shows the error when the task continues on another computer', async () => {
    const sid = 'group-hold-resumed';
    const { h, token } = await failWhileSwitching(sid);
    const holdId = h.coordinator.getProviderGroupSwitchHoldId(sid)!;
    const lease = h.coordinator.leaseUsageLimitRecovery(sid, token);
    expect(lease).not.toBeNull();
    // 交接关闭旧会话，再凭句柄挂上续跑。
    h.coordinator.onSessionClosed(sid);
    const continueToken = h.coordinator.rearmUsageLimitWait(sid, lease!, 1);
    expect(continueToken).toEqual(expect.any(Number));
    expect(latestProjection(h.projections).error).toBeNull();
    expect(await h.coordinator.continueAfterUsageLimitReset(sid, continueToken!, INFO)).toBe('resumed');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.coordinator.getProviderGroupSwitchHoldId(sid)).toBeNull();
    // 迟到的结算碰不到已续上的这一轮。
    expect(h.coordinator.releaseProviderGroupSwitchHold(sid, holdId)).toBe(false);
    expect(h.projections.every((projection) => projection.error === null)).toBe(true);
  });

  it('keeps the normal error when the group will not switch', async () => {
    const sid = 'group-hold-none';
    const { h } = await failWhileSwitching(sid, null);
    expect(latestProjection(h.projections).error).toBe(MESSAGE);
    expect(latestProjection(h.projections).autoResumePending).toBeUndefined();
    expect(h.coordinator.getProviderGroupSwitchHoldId(sid)).toBeNull();
  });

  it('ends the hold when the user takes over', async () => {
    const sid = 'group-hold-user';
    const { h } = await failWhileSwitching(sid);
    const holdId = h.coordinator.getProviderGroupSwitchHoldId(sid)!;
    h.coordinator.enqueue(sid, makeItem('q-second', 'do something else'));
    await flush();
    expect(h.coordinator.getProviderGroupSwitchHoldId(sid)).toBeNull();
    expect(latestProjection(h.projections).autoResumePending?.groupSwitchPending).toBeUndefined();
    // 错误已不是当前状态：结算只清登记，不再弹横幅。
    expect(h.coordinator.releaseProviderGroupSwitchHold(sid, holdId)).toBe(false);
  });

  it('shows "reconnecting n/5" while waiting for the original computer, and "switching" once it gives up', async () => {
    const sid = 'group-hold-reconnect';
    const { h } = await failWhileSwitching(sid, 'unavailable');
    const holdId = h.coordinator.getProviderGroupSwitchHoldId(sid)!;
    expect(h.coordinator.setProviderGroupSwitchHoldProgress(sid, holdId + 1, { attempt: 1, maxAttempts: 5 })).toBe(false);
    expect(h.coordinator.setProviderGroupSwitchHoldProgress(sid, holdId, { attempt: 2, maxAttempts: 5 })).toBe(true);
    // 一次普通的重连：新旧端都显示「重新连接中 2/5」，不带 groupSwitchPending；错误仍不呈现。
    expect(latestProjection(h.projections).error).toBeNull();
    expect(latestProjection(h.projections).autoResumePending).toEqual({
      error: MESSAGE,
      attempt: 2,
      maxAttempts: 5,
      sessionTotal: 0,
    });
    expect(h.coordinator.setProviderGroupSwitchHoldProgress(sid, holdId, null)).toBe(true);
    expect(latestProjection(h.projections).autoResumePending).toMatchObject({
      attempt: 0,
      groupSwitchPending: { cause: 'unavailable' },
    });
    // 放出来之后不再改。
    expect(h.coordinator.releaseProviderGroupSwitchHold(sid, holdId)).toBe(true);
    expect(h.coordinator.setProviderGroupSwitchHoldProgress(sid, holdId, { attempt: 3, maxAttempts: 5 })).toBe(false);
    expect(latestProjection(h.projections).error).toBe(MESSAGE);
    expect(latestProjection(h.projections).autoResumePending).toBeUndefined();
  });

  it('shows progress on a message that has not gone out while the group waits before sending', async () => {
    const h = createHarness();
    const sid = 'group-send-reconnect';
    const send = deferred<AgentInputSendResult>();
    h.sendToAgent.mockImplementationOnce(async () => send.promise);
    h.coordinator.enqueue(sid, makeItem('q-1', 'hello'));
    await flush();
    h.coordinator.setProviderGroupSendReconnect(sid, { attempt: 1, maxAttempts: 5 });
    expect(latestProjection(h.projections).autoResumePending).toEqual({ attempt: 1, maxAttempts: 5, sessionTotal: 0 });
    h.coordinator.setProviderGroupSendReconnect(sid, 'switching');
    expect(latestProjection(h.projections).autoResumePending).toMatchObject({
      groupSwitchPending: { cause: 'unavailable' },
    });
    h.coordinator.setProviderGroupSendReconnect(sid, null);
    expect(latestProjection(h.projections).autoResumePending).toBeUndefined();
    // 派出去之后不再挂到这一轮上。
    send.resolve(sendSuccess());
    await flush();
    h.coordinator.setProviderGroupSendReconnect(sid, { attempt: 2, maxAttempts: 5 });
    expect(latestProjection(h.projections).autoResumePending).toBeUndefined();
  });
});


describe('Goal input boundary', () => {
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const boundary = source.slice(source.indexOf('export function isGoalInputBlocked'), source.indexOf('export function isSessionInTurn'));
  const compiled = transpileModule(boundary.replace(/export /g, '') + '\nreturn { isGoalInputBlocked, ensureGoalInputReady };', {
    compilerOptions: { target: ScriptTarget.ES2022 },
  }).outputText;
  it('uses the actual coordinator FIFO, approval locks, Stop and restore boundaries', async () => {
    const h = createHarness();
    let pendingInteraction = false;
    const gate = new Function('agentInputCoordinatorHolder', 'hasPendingAgentInteractionForSession', compiled)(
      h.coordinator, () => pendingInteraction,
    );
    expect(await gate.ensureGoalInputReady('goal-task')).toBe(true);
    h.coordinator.setInteractionLock('goal-task', 'approval', true);
    h.coordinator.enqueue('goal-task', makeItem('user-input', 'supplement'));
    expect(await gate.ensureGoalInputReady('goal-task')).toBe(false);
    expect(h.sendToAgent).not.toHaveBeenCalled();
    h.coordinator.setInteractionLock('goal-task', 'approval', false);
    await vi.waitFor(() => expect(h.sendToAgent).toHaveBeenCalledOnce());
    expect(gate.isGoalInputBlocked('goal-task')).toBe(true);
    h.coordinator.stop('goal-task');
    expect(await gate.ensureGoalInputReady('goal-task')).toBe(false);
    h.setRunning(false);
    h.coordinator.resume('goal-task');
    await vi.waitFor(async () => expect(await gate.ensureGoalInputReady('goal-task')).toBe(true));
    pendingInteraction = true;
    expect(await gate.ensureGoalInputReady('goal-task')).toBe(false);
    pendingInteraction = false;
    expect(await gate.ensureGoalInputReady('goal-task')).toBe(true);
  });
});

// Regression through production coordinator + remote runtime. Unit, no real waits.
// Orca contract 5a: a recoverable vendor boundary must not settle the Lead dispatch.
// Existing coverage only polls after autoResume has already completed.
it('keeps remote Lead reporting pending through real coordinator recovery stages', async () => {
  vi.useFakeTimers();
  const h = createHarness();
  const sid = 'capacity-real-coordinator';
  const takeover = { error: 'Selected model is at capacity.', reason: 'upstream-overload', attempt: 1, maxAttempts: 5, sessionTotal: 1 };
  h.setResumableTurnErrorTakeover(takeover);
  h.setResumableTurnErrorCandidate(() => true);
  h.setHasAssistantProgressAfter(async () => true);
  h.coordinator.enqueue(sid, makeItem('lead-input', 'original task'));
  await flush();
  expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  h.setRunning(false);
  h.coordinator.onTurnEvent(sid, 'error', takeover.error, { reason: takeover.reason });
  await flush();
  const backoff = h.coordinator.getProjection(sid);
  expect(backoff.autoResumePending).toMatchObject({ attempt: 1 });
  expect(backoff.turnInProgress).toBe(false);
  const gate = deferred<void>(), entered = deferred<void>();
  h.getSdkSessionId.mockImplementationOnce(async () => { entered.resolve(); await gate.promise; return 'sdk-session'; });
  h.setRunning(true);
  expect(await h.coordinator.autoRetryLastError(sid, takeover.sessionTotal)).toBe('resumed');
  await flush();
  h.setRunning(false);
  const queued = h.coordinator.getProjection(sid);
  expect(queued.autoResumePending).toBeUndefined();
  expect(queued.turnInProgress).toBe(false);
  expect(queued.pendingQueue.some(item => item.autoResume === true)).toBe(true);
  h.coordinator.wakeSession(sid, 'probe-idle');
  await entered.promise;
  const preparing = h.coordinator.getProjection(sid);
  expect(preparing.autoResumePending).toMatchObject({ attempt: 1 });
  expect(preparing.turnInProgress).toBe(true);
  gate.resolve();
  await flush();
  expect(h.sendToAgent).toHaveBeenCalledTimes(2);
  h.setRunning(false);
  h.coordinator.onTurnEvent(sid, 'done');
  await flush();
  const completed = h.coordinator.getProjection(sid);
  expect(completed.turnInProgress).toBe(false);
  for (const [phase, projection] of [['backoff', backoff], ['queued', queued], ['preparing', preparing]] as const) {
    let currentProjection = projection;
    let recovered = false;
    const calls: RemoteWorkerTurnEnd[] = [];
    const invoke = async (_device: string, channel: string, args: unknown[]): Promise<unknown> => {
      if (channel === 'maker:list-active') return { sessions: [{ sessionId: sid, isTurnRunning: false }] };
      if (channel === 'maker:input:get-projection') return { ...currentProjection, deliveryReceipts: [{ clientId: 'lead-input', state: 'accepted' }] };
      if (channel === 'local-db:history:messages') {
        const request = args[0] as { roles: string[] };
        const rows = [
          { id: 'u-1', clientId: 'lead-input', role: 'user', content: 'original task' },
          { id: 'partial', role: 'assistant', content: 'Partial before capacity error' },
          ...(recovered ? [
            { id: 'u-continue', role: 'user', content: 'Continue', agentMeta: { autoResume: true } },
            { id: 'final', role: 'assistant', content: 'FINAL_AFTER_CAPACITY_RECOVERY' },
          ] : []),
        ].filter(row => request.roles.includes(row.role)).reverse();
        return { items: rows, hasMore: false, terminal: null };
      }
      throw new Error(channel);
    };
    const runtime = createOrcaRemoteWorkerRuntime({
      notifyBlockedInput: vi.fn(),
      createReportId: () => 'report', readLeadReportReceipt: async () => 'unknown',
      captureReportedTurn: () => async commit => { await commit(true); },
      invoke, deviceName: () => 'execution device', saveReport: async () => {},
      onTurnStarted: async () => {}, captureTurnEnded: () => async turn => { calls.push(turn); return true; },
      onWorkerStateChanged: () => {}, now: () => 1, setTimeout: () => 0, clearTimeout: () => {}, log: { info: () => {}, warn: () => {} },
    });
    runtime.track({ workerId: 'w', teamId: 't', leadSessionId: 'lead', proxySessionId: 'proxy', deviceId: 'execution', remoteSessionId: sid, lastBridgedMessageId: null, pendingReport: { clientIds: ['lead-input'], baselineMessageId: null } }, { workingDir: '/qa' });
    await runtime.pollNow();
    expect(calls, phase).toEqual([]);
    currentProjection = completed;
    recovered = true;
    await runtime.pollNow();
    await runtime.pollNow();
    expect(calls, phase).toEqual([{ status: 'done', finalText: 'FINAL_AFTER_CAPACITY_RECOVERY' }]);
    runtime.stop();
  }
});

// Incident 2026-10-23: a teammate's verified relay of the owner's request reached the task
// with an empty review intent. Only the sending host's verified mark carries the owner's words.
describe('teammate relay review intent', () => {
  it.each([[true, '可以提交 pr'], [false, '']] as const)('uses the owner words only when verified=%s', async (ownerVerified, expected) => {
    const h = createHarness();
    h.coordinator.enqueue('s1', {
      ...makeItem('relay', 'envelope'),
      autoReviewUserText: { kind: 'agent-request', request: {
        userText: '可以提交 pr', sessionId: 'teammate', clientId: 'u1', ...(ownerVerified ? { ownerVerified: true as const } : {}),
      } },
    });
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0][3][AUTO_REVIEW_SOURCE_CONTENT]).toBe(expected);
  });
});

// Unit: ephemeral remote-exec-bg wakeups reference an in-memory ShellSession job
// and are hidden in queue UIs; they must never persist across restarts or leave
// a stopped session stuck in queuePaused with zero visible bubbles.
describe('remote-exec background wakeup lifecycle in coordinator', () => {
  it('excludes remote-exec-bg items from persisted snapshots and drops legacy restored ones', async () => {
    const h = createHarness();
    const sid = 'remote-exec-bg-snapshot';
    const bgItem = makeItem('remote-exec-bg:job-1', `${UI_ACTION_TRIGGER_PREFIX}Background command bg_1 exited.`);
    const userItem = makeItem('user-after-bg', 'continue normally');

    h.setLoadQueueSnapshot(async () => [bgItem]);
    await h.coordinator.ensureQueueRestored(sid);
    await flush();
    expect(h.coordinator.getProjection(sid).pendingQueue).toEqual([]);
    expect(h.coordinator.getProjection(sid).queuePaused).toBe(false);
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual([]);

    h.setRunning(true);
    h.coordinator.enqueue(sid, bgItem);
    h.coordinator.enqueue(sid, userItem);
    await flush();
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual(['user-after-bg']);
  });

  it('discards remote-exec-bg on stop(keepQueue, pauseQueue) without pausing an otherwise empty queue', async () => {
    const h = createHarness();
    const sid = 'remote-exec-bg-stop';
    const bgItem = makeItem('remote-exec-bg:job-2', `${UI_ACTION_TRIGGER_PREFIX}Background command bg_2 exited.`);
    const userItem = makeItem('user-keep', 'keep me paused');

    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(true);
    h.coordinator.enqueue(sid, bgItem);
    await flush();
    expect(latestProjection(h.projections).pendingQueue.map((item) => item.clientId)).toEqual(['remote-exec-bg:job-2']);

    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    await flush();
    const afterStopOnlyBg = latestProjection(h.projections);
    expect(afterStopOnlyBg.pendingQueue).toEqual([]);
    expect(afterStopOnlyBg.queuePaused).toBe(false);

    // When a user message is also queued, stop discards the wakeup and keeps the user message paused.
    h.setRunning(true);
    h.coordinator.enqueue(sid, bgItem);
    h.coordinator.enqueue(sid, userItem);
    await flush();
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    await flush();
    const afterStopMixed = latestProjection(h.projections);
    expect(afterStopMixed.pendingQueue.map((item) => item.clientId)).toEqual(['user-keep']);
    expect(afterStopMixed.queuePaused).toBe(true);
  });
});
