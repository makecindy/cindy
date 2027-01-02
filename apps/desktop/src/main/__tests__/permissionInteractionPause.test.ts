import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { InteractionDecision, InteractionRequest, InteractionResolver } from '@cindy/maker-core';
import { pendingInteractionResolvers, hasCurrentPendingChoice } from '../maker-ipc/pendingInteractionRegistry.js';
import { taskInboxSection } from '@cindy/maker-shared/live-task-priority';
import { submitIpcQuestionAnswer } from '../maker-ipc/asyncQuestionInput.js';
import { createTurnNotificationRegistry } from '../maker-ipc/turnNotificationState.js';
import { selectMakerBroadcastTargets } from '../maker-ipc/broadcastTargets';
import { flushLocalDeltaBroadcastForSession } from '../maker-ipc/localDeltaBroadcast';
import { createSharedPermission, guardSharedPermissionAnswer, type SharedPermission } from '../maker-ipc/sharedPermission';
import { schedulePendingInteractionTimeout } from '../maker-ipc/interactionTimeout';
import { migratedDecisionResolver } from '../maker-ipc/sessionExecutionActions';
import { beginInteractionRoute, installDesktopInteractionHandler, type InteractionHandler, type InteractionSession } from '../maker-ipc/interactionRouter';
import {
  assertPluginInstallAlwaysAllowDecisionOrigin,
  attributeSubmittedCard,
  completeSharedProviderTrustDecision,
} from '../maker-ipc/interactionResolveOrigin';
import { assertSharedTaskInteractionResolveCurrent, assertSharedTaskInvoke, setSharedTaskInteractionReader, type SharedTaskPeerCapture } from '../device-link/sharedTaskDispatch.js';

const source = readFileSync(new URL('../maker-ipc/register.ts', import.meta.url), 'utf8');
const ast = ts.createSourceFile('register.ts', source, ts.ScriptTarget.ES2022, true);
const names = new Set([
  'installDesktopInteractionListener', 'wakePresetSilentTurnForInteraction', 'clearPendingInteraction', 'publishWorkerQuestionState', 'hasPendingWorkerQuestion',
  'schedulePendingPermissionTimeout',
  'resolvePendingInteraction', 'cancelPendingInteraction', 'reconcilePendingAsyncQuestionNotPending', 'defaultDecisionForPending',
  'cleanupPendingAgentInteractionsForSession', 'takePendingInteractionsForSession',
  'bindSharedPermission', 'broadcastToAllWindows', 'sendToLocalMakerWindows', 'getPendingInteractionsForSession',
]);
const functions = ast.statements.filter((node) => ts.isFunctionDeclaration(node)
  && node.name && names.has(node.name.text)).map(node => node.getText(ast).replace(/^export /, ''));
const stepsSource = readFileSync(new URL('../maker-ipc/sessionEventPreparationSteps.ts', import.meta.url), 'utf8');
const stepsAst = ts.createSourceFile('sessionEventPreparationSteps.ts', stepsSource, ts.ScriptTarget.ES2022, true);
functions.push(...stepsAst.statements.filter((node) => ts.isFunctionDeclaration(node)
  && node.name && names.has(node.name.text)).map(node => node.getText(stepsAst).replace(/^export /, '')));
let resolveHandlerSource = '';
let interactionReaderSource = '';
let userActionSource = '';
function visit(node: ts.Node): void {
  if (ts.isPropertyAssignment(node) && node.name.getText(ast) === 'onUserAction') {
    userActionSource = node.initializer.getText(ast);
  }
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'setSharedTaskInteractionReader') {
    interactionReaderSource = node.arguments[0].getText(ast);
  }
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'ipcMain.handle'
    && node.arguments[0]?.getText(ast) === 'MAKER_INVOKE.RESOLVE_INTERACTION') {
    resolveHandlerSource = node.arguments[1].getText(ast);
  }
  ts.forEachChild(node, visit);
}
visit(ast);
if (!resolveHandlerSource) throw new Error('Resolve interaction IPC handler missing');
if (!interactionReaderSource) throw new Error('Shared-task interaction reader missing');
if (!userActionSource) throw new Error('User action callback missing');
const compiled = ts.transpileModule(`${functions.join('\n')}
setSharedTaskInteractionReader(${interactionReaderSource});
return { install: installDesktopInteractionListener,
  answer: resolvePendingInteraction, reconcile: reconcilePendingAsyncQuestionNotPending,
  cleanup: cleanupPendingAgentInteractionsForSession,
  take: takePendingInteractionsForSession, broadcast: broadcastToAllWindows,
  userAction: ${userActionSource}, resolveFromIpc: ${resolveHandlerSource} };`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const MINUTE = 60_000;

function harness() {
  let sharedTask: SharedTaskPeerCapture | undefined;
  const held = new Set<string>();
  const coordinator = {
    isExecutionPaused: (id: string) => held.has(id),
    setExecutionPaused: (id: string, value: boolean) => { if (value) held.add(id); else held.delete(id); },
    onInteractionResolved: vi.fn(),
    onBotCapabilityRefreshReady: vi.fn(),
    refreshTailRecovery: vi.fn(),
  };
  const listeners = new Map<string, InteractionResolver>();
  const entries = pendingInteractionResolvers;
  const turn = { generation: 1, running: true };
  const dismiss = vi.fn();
  const dismissInteractionNotifications = vi.fn();
  const pendingSetup: Array<{ request: { kind: 'plugin_setup'; requestId: string } }> = [];
  const emptyBridge = { pendingSnapshots: () => [] };
  const deps = {
    maker: { getSession: () => ({ submitAsyncQuestionAnswer: vi.fn(async () => true) }) },
    submitIpcQuestionAnswer,
    isDeviceLinkInvoke: () => Boolean(sharedTask),
    createSharedPermission, guardSharedPermissionAnswer,
    getDeviceLinkInvokeContext: () => ({ sharedTask }),
    assertSharedTaskInteractionResolveCurrent,
    setSharedTaskInteractionReader,
    isPluginSetupInteractionDecision: () => false,
    assertResolveInteractionOrigin: vi.fn(), isPendingDesktopOnlyConfirmation: () => false,
    assertPluginInstallAlwaysAllowDecisionOrigin,
    completeSharedProviderTrustDecision,
    issueConfirmBridge: emptyBridge,
    mcpSetupBridge: emptyBridge, renameSessionsConfirmBridge: emptyBridge,
    orcaWorkerPermissionConfirmBridge: emptyBridge,
    ghostGrantConfirmBridge: emptyBridge,
    getInputHandoffService: () => undefined,
    providerGroupService: { resetUserSendExclusions: vi.fn() },
    usageLimitAutoResume: { noteUserAction: vi.fn() },
    networkRecoveryAutoResume: { noteUserAction: vi.fn() },
    cancelCoveredStartupContinuation: vi.fn(),
    scheduleBotRemoteResourceChangedForSession: vi.fn(),
    pendingInteractionResolvers: entries,
    isKnownOrcaWorkerSession: (id: string) => id === 'worker',
    broadcastSessionPatched: vi.fn(),
    agentInputCoordinatorHolder: coordinator, inputCoordinator: coordinator,
    schedulePendingInteractionTimeout,
    migratedDecisionResolver,
    installDesktopInteractionHandler,
    shouldNotifyAgentIslandForSession: () => false,
    flushAssistantBlock: vi.fn(), onInteractionMessage: vi.fn(),
    redactToolInputForUntrustedBoundary: (_tool: string, input: unknown) => input,
    BrowserWindow: { getAllWindows: () => [] },
    selectMakerBroadcastTargets,
    flushLocalDeltaBroadcastForSession,
    getActiveDataOwnerPushStamp: () => undefined,
    isDataOwnerBroadcastScopeCurrent: () => true,
    tapWindowBroadcast: vi.fn(),
    invalidateWorkersByLeadSingleFlight: vi.fn(),
    dismissSessionInteractionNotifications: dismissInteractionNotifications,
    log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
    attributeSubmittedCard, isTrustedAppRendererEvent: () => false,
    MAKER_PUSH: { INTERACTION_REQUEST: 'request', INTERACTION_DISMISSED: 'dismissed' },
    handleAgentIslandInteractionAfterBroadcast: vi.fn(), handleAgentIslandInteractionDismissed: vi.fn(),
    dismissRendererInteraction: dismiss, persistInteractionDecision: vi.fn(),
    goalAskAnswerObserver: null,
    turnNotificationRegistry: createTurnNotificationRegistry(),
    touchUserSendInDb: vi.fn(async (_sessionId: string) => {}),
    ghostSetupInteractionBridge: { cleanupForSession: vi.fn(), pendingSnapshots: () => pendingSetup },
  };
  const runtime = new Function(...Object.keys(deps), compiled)(...Object.values(deps)) as {
    install: (session: InteractionSession) => void;
    answer: (id: string, decision: InteractionDecision) => boolean;
    reconcile: (sessionId: string, requestId: string) => boolean;
    cleanup: (id: string, reason: string) => void;
    take: (id: string) => Array<{ resolve: (decision: InteractionDecision) => void; sharedPermission?: SharedPermission }>;
    resolveFromIpc: (event: unknown, id: string, decision: InteractionDecision) => Promise<{ accepted: boolean }>;
    broadcast: (channel: string, payload: unknown) => void;
    userAction: (sessionId: string) => void;
  };
  dismiss.mockImplementation((entry, requestId, reason, resolvedAs) => runtime.broadcast('dismissed', {
    sessionId: entry.sessionId, requestId, reason, resolvedAs,
  }));
  const request = (id = 'permission', sessionId = 'task', kind: InteractionRequest['kind'] = 'permission', channel?: InteractionHandler, signal?: AbortSignal, isBlocking?: boolean, delivery?: 'async') => {
    const session = {
      id: sessionId,
      instanceId: sessionId + '-instance',
      getTurnGeneration: () => turn.generation,
      setInteractionListener: (handler: InteractionResolver | null) => { if (handler) listeners.set(sessionId, handler); },
    };
    runtime.install(session);
    const lease = channel ? beginInteractionRoute(session, {
      route: { sessionId, turnId: 'turn', origin: { kind: 'hook', source: 'test' }, interactionSurface: 'channel-card', timeoutMs: 10 * MINUTE },
      handle: channel,
      onCancel: () => true,
    }) : undefined;
    const settled = vi.fn();
    const promise = listeners.get(sessionId)!({ kind, requestId: id, ...(delivery ? { delivery } : {}), toolName: 'Shell', input: {}, ...(isBlocking === undefined ? {} : { isBlocking }) } as InteractionRequest, signal);
    void promise.then(settled);
    return { promise, settled, lease };
  };
  return { ...runtime, request, entries, turn, invalidate: deps.scheduleBotRemoteResourceChangedForSession, dismiss, dismissInteractionNotifications, pendingSetup, patch: deps.broadcastSessionPatched,
    turnNotificationRegistry: deps.turnNotificationRegistry, touchUserSendInDb: deps.touchUserSendInDb,
    resetUserSendExclusions: deps.providerGroupService.resetUserSendExclusions,
    cancelCoveredStartupContinuation: deps.cancelCoveredStartupContinuation,
    setPaused: (id: string, paused: boolean) => coordinator.setExecutionPaused(id, paused),
    setSharedTask: (peer?: SharedTaskPeerCapture) => { sharedTask = peer; } };
}

beforeEach(() => { pendingInteractionResolvers.clear(); vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => { setSharedTaskInteractionReader(null); vi.clearAllTimers(); vi.useRealTimers(); });

it.each(['permission', 'ask_user_question', 'plan_review'] as const)('wakes a preset-silent task while %s is pending', async kind => {
  const h = harness();
  vi.setSystemTime(2_000);
  const task = { status: 'active', snoozedAt: new Date(1_000).toISOString(), snoozedUntil: new Date(10_000).toISOString(), userSendAt: '' };
  h.touchUserSendInDb.mockImplementation(async () => { task.userSendAt = new Date().toISOString(); });
  const waiting = { waiting: true, running: true, projectMuted: true };
  h.turnNotificationRegistry.beginTurn('task', { mode: 'silent', presetSilent: true });
  expect(taskInboxSection(task, waiting, Date.now())).toBe('snoozed');

  const request = h.request('silent-request', 'task', kind);
  expect(h.entries.has('silent-request')).toBe(true);
  expect(h.touchUserSendInDb).toHaveBeenCalledExactlyOnceWith('task');
  expect(taskInboxSection(task, waiting, Date.now())).toBe('inbox');
  expect(h.turnNotificationRegistry.isSilenced('task')).toBe(true);
  h.cleanup('task', 'session_closed');
  await request.promise;
});

it.each(['permission', 'ask_user_question'] as const)('isolates parallel %s cards during stop and reply', async kind => {
  const h = harness();
  const first = h.request('a', 'first', kind);
  const second = h.request('b', 'second', kind);
  h.cleanup('first', 'session_aborted');
  await expect(first.promise).resolves.toMatchObject(kind === 'permission' ? { behavior: 'deny' } : { dismissed: true });
  expect(second.settled).not.toHaveBeenCalled();
  const decision: InteractionDecision = kind === 'permission'
    ? { kind, behavior: 'allow' } : { kind, answers: { choice: 'yes' } };
  await expect(h.resolveFromIpc({}, 'b', decision)).resolves.toEqual({ accepted: true });
  await expect(second.promise).resolves.toEqual(decision);
});

it.each(['answer', 'skip', 'withdraw'] as const)('keeps queued async choices through turn completion until %s', async action => {
  const h = harness();
  const session = { instanceId: 'task-instance', isTurnRunning: () => h.turn.running, getTurnGeneration: () => h.turn.generation };
  const hasChoice = () => hasCurrentPendingChoice('task', session);
  const first = h.request('first', 'task', 'ask_user_question', undefined, undefined, false, 'async');
  const cancelled = new AbortController();
  const second = h.request('second', 'task', 'ask_user_question', undefined, cancelled.signal, false, 'async');
  expect(hasChoice()).toBe(true);
  h.turn.running = false;
  h.cleanup('task', 'turn_idle_reconcile');
  expect(hasChoice()).toBe(true);
  expect(hasCurrentPendingChoice('other', session)).toBe(false);
  expect(hasCurrentPendingChoice('task', { ...session, instanceId: 'replacement' })).toBe(false);
  h.turn.generation++;
  h.turn.running = true;
  expect(hasChoice()).toBe(false);
  h.turn.running = false;
  h.answer('first', { kind: 'ask_user_question', answers: { color: 'blue' } });
  await first.promise;
  expect(hasChoice()).toBe(true);
  if (action === 'withdraw') cancelled.abort();
  else h.answer('second', action === 'skip' ? { kind: 'ask_user_question', answers: {}, dismissed: true }
    : { kind: 'ask_user_question', answers: { color: 'red' } });
  await second.promise;
  expect(hasChoice()).toBe(false);
  expect(h.invalidate).toHaveBeenCalledTimes(4);
});

it('publishes the Worker list badge with Island disabled until its last question is answered', async () => {
  const h = harness();
  const a = h.request('a', 'worker', 'ask_user_question');
  const b = h.request('b', 'worker', 'ask_user_question');
  expect(h.patch).toHaveBeenLastCalledWith('worker', { orcaHasPendingQuestion: true });
  const answer = { kind: 'ask_user_question', answers: { choice: 'yes' } } as const;
  h.answer('a', answer);
  expect(h.patch).toHaveBeenLastCalledWith('worker', { orcaHasPendingQuestion: true });
  h.answer('b', answer);
  expect(h.patch).toHaveBeenLastCalledWith('worker', { orcaHasPendingQuestion: false });
  await Promise.all([a.promise, b.promise]);
});

it.each(['permission', 'ask_user_question', 'plan_review'] as const)('retires notifications after an accepted %s decision', async (kind) => {
  const h = harness();
  const pending = h.request('request', 'task', kind);
  const decision: InteractionDecision = kind === 'ask_user_question'
    ? { kind, answers: { choice: 'yes' } } : { kind, behavior: 'allow' };
  expect(h.dismissInteractionNotifications).not.toHaveBeenCalled();
  h.setPaused('task', true);
  expect(h.answer('request', decision)).toBe(false);
  expect(h.dismissInteractionNotifications).not.toHaveBeenCalled();
  h.setPaused('task', false);
  await expect(h.resolveFromIpc({}, 'request', decision)).resolves.toEqual({ accepted: true });
  await expect(pending.promise).resolves.toEqual(decision);
  expect(h.dismissInteractionNotifications).toHaveBeenCalledExactlyOnceWith('task');
});

it('reconciles a stale async question through the live cancellation path', async () => {
  const h = harness();
  const pending = h.request('question', 'task', 'ask_user_question', undefined, undefined, false, 'async');

  expect(h.reconcile('task', 'question')).toBe(true);
  await expect(pending.promise).resolves.toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });
  expect(h.entries.has('question')).toBe(false);
  expect(h.dismiss).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ sessionId: 'task' }),
    'question',
    'resolved',
    'deny',
    expect.objectContaining({ dismissed: true }),
  );
  expect(h.dismissInteractionNotifications).toHaveBeenCalledExactlyOnceWith('task');
});

it('keeps interaction reminders when new input only updates user activity', () => {
  const h = harness();
  h.request('permission', 'task');
  h.userAction('task');
  expect(h.cancelCoveredStartupContinuation).toHaveBeenCalledExactlyOnceWith('task');
  expect(h.resetUserSendExclusions).toHaveBeenCalledExactlyOnceWith('task');
  expect(h.entries.has('permission')).toBe(true);
  expect(h.dismissInteractionNotifications).not.toHaveBeenCalled();
});

it('keeps reminders until the last interaction in the task is handled', async () => {
  const h = harness();
  h.request('question', 'task', 'ask_user_question', undefined, undefined, false, 'async');
  h.request('permission', 'task');
  h.request('other-task-permission', 'other-task');
  expect(h.answer('permission', { kind: 'permission', behavior: 'allow' })).toBe(true);
  expect(h.dismissInteractionNotifications).not.toHaveBeenCalled();

  await expect(h.resolveFromIpc({}, 'question', { kind: 'ask_user_question', answers: { choice: 'yes' } }))
    .resolves.toEqual({ accepted: true });
  expect(h.dismissInteractionNotifications).toHaveBeenCalledExactlyOnceWith('task');
  expect(h.entries.has('other-task-permission')).toBe(true);
});

it('keeps reminders while a Host-owned setup confirmation is still pending', () => {
  const h = harness();
  h.request('permission', 'task');
  h.pendingSetup.push({ request: { kind: 'plugin_setup', requestId: 'setup' } });
  expect(h.answer('permission', { kind: 'permission', behavior: 'allow' })).toBe(true);
  expect(h.dismissInteractionNotifications).not.toHaveBeenCalled();
  h.pendingSetup.length = 0;
  h.broadcast('dismissed', { sessionId: 'task', requestId: 'setup', reason: 'resolved' });
  expect(h.dismissInteractionNotifications).toHaveBeenCalledExactlyOnceWith('task');
});

it('does not consume the pending decision when membership is revoked after dispatch admission', async () => {
  const h = harness();
  const p = h.request();
  let authorized = true;
  const peer: SharedTaskPeerCapture = {
    author: { sharedTaskId: 'shared', sessionId: 'task', memberId: 'guest', accountId: 'guest', displayName: 'Guest' },
    isCurrent: () => authorized, authorize: () => authorized,
  };
  const decision = { kind: 'permission', behavior: 'allow' } as const;
  assertSharedTaskInvoke(peer, { channel: 'maker:resolve-interaction', args: ['permission', decision] });
  await Promise.resolve();
  authorized = false;
  h.setSharedTask(peer);
  await expect(h.resolveFromIpc({}, 'permission', decision)).rejects.toThrow('PERMISSION_DENIED');
  expect(h.entries.has('permission')).toBe(true);
  expect(p.settled).not.toHaveBeenCalled();
  expect(h.dismiss).not.toHaveBeenCalled();
  h.setSharedTask(undefined);
  await expect(h.resolveFromIpc({}, 'permission', decision)).resolves.toEqual({ accepted: true });
  await expect(p.promise).resolves.toEqual(decision);
  expect(h.entries.has('permission')).toBe(false);
  expect(h.dismiss).toHaveBeenCalledTimes(1);
});

it.each(['ask_user_question', 'plan_review'] as const)('rejects guest decisions after %s is handed to Feishu, including already-admitted requests', async (kind) => {
  const h = harness();
  const p = h.request(kind, 'task', kind);
  const peer: SharedTaskPeerCapture = {
    author: { sharedTaskId: 'shared', sessionId: 'task', memberId: 'guest', accountId: 'guest', displayName: 'Guest' },
    isCurrent: () => true, authorize: () => true,
  };
  const decision: InteractionDecision = kind === 'ask_user_question'
    ? { kind, answers: { choice: 'yes' } } : { kind, behavior: 'allow' };
  const payload = { channel: 'maker:resolve-interaction', args: [kind, decision] };
  assertSharedTaskInvoke(peer, payload);
  await Promise.resolve();
  const [taken] = h.take('task');
  expect(h.entries.get(kind)?.migrated).toBe(true);
  expect(() => assertSharedTaskInvoke(peer, payload)).toThrow('PERMISSION_DENIED');
  h.setSharedTask(peer);
  await expect(h.resolveFromIpc({}, kind, decision)).rejects.toThrow('PERMISSION_DENIED');
  expect(h.entries.has(kind)).toBe(true);
  expect(p.settled).not.toHaveBeenCalled();
  taken.resolve(decision);
  await expect(p.promise).resolves.toEqual(decision);
  expect(h.entries.has(kind)).toBe(false);
});

it('keeps an authorized shared-task permission answer available after IM takeover', async () => {
  const h = harness();
  const p = h.request();
  const [taken] = h.take('task');
  expect(h.entries.get('permission')?.migrated).not.toBe(true);
  h.setSharedTask({
    author: { sharedTaskId: 'shared', sessionId: 'task', memberId: 'guest', accountId: 'guest', displayName: 'Guest' },
    isCurrent: () => true, authorize: () => true,
  });
  const answer = { kind: 'permission', behavior: 'allow' } as const;
  await expect(h.resolveFromIpc({}, 'permission', answer)).resolves.toEqual({ accepted: true });
  taken.resolve({ kind: 'permission', behavior: 'deny' });
  await expect(p.promise).resolves.toEqual(answer);
  expect(h.dismiss).toHaveBeenCalledTimes(1);
});

it('rejects a guest replacement tool input without consuming the pending request', async () => {
  const h = harness();
  const p = h.request();
  h.setSharedTask({
    author: { sharedTaskId: 'shared', sessionId: 'task', memberId: 'guest', accountId: 'guest', displayName: 'Guest' },
    isCurrent: () => true, authorize: () => true,
  });
  await expect(h.resolveFromIpc({}, 'permission', {
    kind: 'permission', behavior: 'allow', updatedInput: { command: 'different-command' },
  })).rejects.toThrow('PERMISSION_DENIED');
  expect(h.entries.has('permission')).toBe(true);
  expect(p.settled).not.toHaveBeenCalled();
  expect(h.dismiss).not.toHaveBeenCalled();
  const originalDecision = { kind: 'permission', behavior: 'allow' } as const;
  await expect(h.resolveFromIpc({}, 'permission', originalDecision)).resolves.toEqual({ accepted: true });
  await expect(p.promise).resolves.toEqual(originalDecision);
});

it('times out an untouched optional question but keeps an active editor pending', async () => {
  const h = harness();
  const untouched = h.request('untouched', 'idle-task', 'ask_user_question', undefined, undefined, false);
  const active = h.request('active', 'editing-task', 'ask_user_question', undefined, undefined, false);
  const blocking = h.request('blocking', 'blocking-task', 'ask_user_question');
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(untouched.settled).not.toHaveBeenCalled();
  expect(h.answer('active', { kind: 'ask_user_question', answers: {}, inProgress: true })).toBe(true);
  expect(h.answer('blocking', { kind: 'ask_user_question', answers: {}, inProgress: true })).toBe(false);
  expect(active.settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  await expect(untouched.promise).resolves.toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });
  expect(active.settled).not.toHaveBeenCalled();
  expect(blocking.settled).not.toHaveBeenCalled();
  h.answer('active', { kind: 'ask_user_question', answers: { choice: 'User answer' } });
  await expect(active.promise).resolves.toMatchObject({ answers: { choice: 'User answer' } });
  h.cleanup('blocking-task', 'session_closed');
});

it.each(['ask_user_question', 'permission'] as const)('rejects a colliding %s requestId without clobbering or cancelling the earlier session', async (kind) => {
  const h = harness();
  const first = h.request('shared-id', 'session-a', kind);
  const second = h.request('shared-id', 'session-b', kind);

  const expectedReject: InteractionDecision = kind === 'ask_user_question'
    ? { kind: 'ask_user_question', answers: {}, dismissed: true }
    : { kind: 'permission', behavior: 'deny', reason: 'duplicate_request_id' };
  await expect(second.promise).resolves.toEqual(expectedReject);
  expect(h.entries.get('shared-id')?.sessionId).toBe('session-a');
  expect(first.settled).not.toHaveBeenCalled();

  const abortThird = new AbortController();
  const third = h.request('shared-id', 'session-c', kind, undefined, abortThird.signal);
  abortThird.abort();
  await third.promise;
  expect(h.entries.get('shared-id')?.sessionId).toBe('session-a');
  expect(first.settled).not.toHaveBeenCalled();

  const answer: InteractionDecision = kind === 'ask_user_question'
    ? { kind: 'ask_user_question', answers: { q1: 'A' } }
    : { kind: 'permission', behavior: 'allow' };
  await expect(h.resolveFromIpc({}, 'shared-id', answer)).resolves.toEqual({ accepted: true });
  await expect(first.promise).resolves.toEqual(answer);
});
