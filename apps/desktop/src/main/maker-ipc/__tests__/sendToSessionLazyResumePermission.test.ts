import { syncNewMakerDraftCache, getSelectedAppDefaultRoute, getSelectedNewMakerPermissionMode, getSelectedNewMakerModelGroup, getGroupAssistantPluginSelection, getSelectedNewMakerRoute, GroupCindyRemoteEngineError } from '../../maker-host/newMakerDefaultsCache.js';
import { admitPluginEngineSwitchTarget } from '../pluginEngineSessionAdmission.js';
import { resolveSessionExecutionSelection, SessionModelUnavailableError, type SessionModelSelection } from '../sessionExecutionSelection.js';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../../../shared/pluginEngines.js';
import * as path from 'node:path';
import { createSessionOptionsReconciler, type SessionExecutionRow } from '../sessionOptionsReconciler.js';
import type { MakerSessionCreateOpts } from '../sessionRequest.js';
import { isBotGroupInTaskClientId } from '../../../shared/botGroupChat.js';
import { isShadowedCompanionSession, SHADOWED_COMPANION_INPUT_MESSAGE } from '../botSessionInputGuard.js';
import { createRemoteSessionHandoff } from '../../mcp-integrations/sessionHandoffRemote.js';
import { BotRouteWaitingForIdleError } from '../modelSelectionBusyError.js';
import { BotCapabilityRefreshDeferredError } from '../botCompactRuntimeRefresh.js';
import { createScheduledModelScope } from '../scheduledModelSelection.js';
import { assertTaskActionCurrent, hasTaskActionAuthorization } from '../taskActionAuthorization.js';
import { withRemoteAccountReads } from '../../subscription-accounts/remotePreflight.js';
import { deliverRemotePluginTaskReturn } from '../remotePluginTaskReturn.js';
import { createSessionHandoffHandler, type SessionHandoffSendParams, type SessionHandoffSendResult } from '../sessionHandoffCore.js';
import {
  assertSessionNotRestarting, sendToSessionLocks, trackSendToSessionLockRun, SessionRestartInProgressError,
  waitForSendToSessionLock, withSessionRestartLock,
} from '../sendToSessionLock.js';
import { createOrcaInterAgentDispatcher, type OrcaInterAgentSendToSessionInternalResult } from '../orcaInterAgentDispatcher.js';
import { INPUT_HANDOFF_RESULT_CLIENT_ID_PREFIX, UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import type { Session } from '@cindy/maker-core';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import {
  captureHostWakeRoute, channelTurnReservation, channelTurnSourceFor, createChannelTurnObserver, hostWakeRouteFor, hostWakeRouteOf,
  noteAppSteer, onChannelTurn, runHostWake, stampHostWakeInput,
} from '../channelTurnSignal.js';
/**
 * #5788:插件 errand 派活走 sendToSessionInternal 的 lazy-resume 时,必须按会话落库的
 * 权限档恢复,不能落到 main 侧通路的缺省 bypass。否则插件任务被提权,errand 复用判定也会
 * 因活跃会话的档位(bypass)≠ 任务设置的档位而每轮失败、另开新会话。
 *
 * 冷恢复统一按落库权限起档;`sourcePlugin` 只是来源标签,不能当权限判据
 * (docs/product-rules/message-source.md)。
 *
 * 伙伴后台任务同理(docs/product-rules/cindy-bots-runtime.md:后台任务继承发起时实际生效的
 * 权限档):它的会话按发起时的档位与 Plan 落库,冷启动同样不能退回 bypass。本文件属 guard
 * tier:派发逻辑在 register.ts 的单个闭包里,没有可单独调用的生产入口;权限回归的失效后果
 * 是后台任务被静默提权到 Full access。
 */
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import ts from 'typescript';

import { describe, expect, it, vi } from 'vitest';
import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import { canRecoverDirectSessionOrigin } from '../queuedInputOrigin.js';
import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_USER_INTENT, AUTO_REVIEW_DELEGATED_CONTINUATION, TurnDispatchRejectedError, toSessionDispatchOutcome, type SendOptions, type SessionSendOptions } from '@cindy/maker-core';
import { assertDesktopSendDispatched } from '../../maker-host/send-outcome.js';
import { restoreAutoReviewUserIntent } from '../autoReviewUserIntent.js';
import { verifiedOwnerRequestText } from '../../../shared/forwardedRequest.js';
import { createWireNoteMemory } from '../wireNoteMemory.js';
import { resolveSendToSessionCreateRoute, selectCompanionTaskModel } from '../sendToSessionExecutionConfig.js';
import { sessionQueueOriginForDispatcher } from '../sessionControlService.js';
import type { CompanionTaskModel } from '../../../shared/companionTaskModelSettings.js';
import { checkWorktreeBaseRefArg } from '../../worktree/sourceRef.js';
import { isInSystemTemporaryDirectory } from '../../worktree/temporaryLocation.js';
import { shouldRecycleHandoffWorktreeOnFailure } from '../handoffWorktree.js';
import { builtinAgentKindOrNull, hasBuiltinAgentKind, requireBuiltinAgentKind } from '../../maker-host/engineKind.js';
import { createGhostAgentTurnRunner, type GhostAgentTurnRunnerDeps } from '../ghostAgentTurnRunner.js';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../agent-input-coordinator.js';
import { providerGroupSwitchCause } from '../../provider-group/failurePolicy.js';
import { sanitizeSourceName, buildMessageSourceNote, messageSourceSenderFromMeta } from '@cindy/maker-shared/message-source';
import { buildSessionCreatedBy, serializeSessionCreatedBy } from '../../../shared/sessionOrigin.js';
import { toGroupTaskFile } from '../groupTaskFiles.js';

const registerSource = readFileSync(resolve(__dirname, '..', 'register.ts'), 'utf8').replace(
  /\r\n?/g,
  '\n',
);

function lazyResumeCreateOpts(): string {
  const start = registerSource.indexOf('async function sendToSessionInternal(params: {');
  const resume = registerSource.indexOf("lockStage = 'lazy-resume-bootstrap';", start);
  const end = registerSource.indexOf('await synthesizeOrcaVendorOptionsFromDb(targetSessionId, createOpts);', resume);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(resume).toBeGreaterThan(start);
  expect(end).toBeGreaterThan(resume);
  return registerSource.slice(resume, end);
}

describe('sendToSessionInternal lazy-resume permission mode', () => {
  it('restores the stored permission mode without an opt-in', () => {
    expect(lazyResumeCreateOpts()).toContain(
      'permissionMode: permissionModeOrAsk(dbRow.permissionMode),',
    );
  });

  it('does not derive the permission decision from the source label', () => {
    const opts = lazyResumeCreateOpts();
    expect(opts).not.toMatch(/^\s*permissionMode: 'bypassPermissions',$/m);
    expect(opts).not.toMatch(/permissionMode:[^\n]*sourcePlugin/);
  });

  it('has the Ghost errand dispatch request the stored permission mode', () => {
    const runner = registerSource.indexOf('createGhostErrandRunner({');
    const dispatch = registerSource.indexOf('dispatch: async ({ targetSessionId, message, ghostId }) => {', runner);
    const call = registerSource.indexOf('const r = await sendToSessionInternal({', dispatch);
    const close = registerSource.indexOf('});', call);
    expect(runner).toBeGreaterThanOrEqual(0);
    expect(dispatch).toBeGreaterThan(runner);
    expect(call).toBeGreaterThan(dispatch);
    expect(registerSource.slice(call, close)).toContain('resumeWithStoredPermissionMode: true,');
  });

  it('reads the persisted permission mode, effort, and fastMode in the row snapshot used by lazy resume', () => {
    const sessionsSource = readFileSync(resolve(__dirname, '..', '..', 'localDb', 'sessionDispatchSnapshot.ts'), 'utf8');
    const select = sessionsSource.slice(sessionsSource.indexOf('async function selectSessionRowSnapshot('));
    const fields = select.slice(0, select.indexOf('.from(sessions)'));
    expect(fields).toContain('permissionMode: sessions.permissionMode,');
    expect(fields).toContain('effort: sessions.effort,');
    expect(fields).toContain('fastMode: sessions.fastMode,');
  });

  it('refreshes permissionMode from DB before a queued follow-up starts the harness', async () => {
    const reconcile = createSessionOptionsReconciler({ log: { warn() {} },
      readSession: async () => ({ model: 'm', permissionMode: 'ask', agentKind: 'cc' }) });
    const co = { agentKind: 'claude-code', permissionMode: 'bypassPermissions' } as MakerSessionCreateOpts;
    await reconcile('task', co);
    expect(co.permissionMode).toBe('ask');
  });
});

/**
 * 伙伴后台任务冷启动的行为回归(2026-10-13 真机:按 Auto 委派的任务落库为 Auto,首次派发
 * 经 lazy-resume 被缺省 bypass 启动;绑定它的 PR 心跳每轮都在排队受理时因「落库 ≠ 运行态」
 * 被取消)。截取生产源码原样转译后执行:按库内档位恢复的 Host 派发 →
 * dispatchBotSessionMessage → 整个 sendToSessionInternal。闭包外依赖用合成桩注入,未声明的
 * 依赖一被读取就报错,避免桩悄悄改变执行路径。断言 lazy-resume 交给 bootstrapSession(随后
 * 进入 maker.createSession)的创建参数。
 */
function botTaskDispatchSlice(): string {
  const slice = (startMarker: string, endMarker: string, from = 0): string => {
    const start = registerSource.indexOf(startMarker, from);
    expect(start, startMarker).toBeGreaterThanOrEqual(0);
    const end = registerSource.indexOf(endMarker, start);
    expect(end, endMarker).toBeGreaterThan(start);
    return registerSource.slice(start, end);
  };
  const lockReturn = 'return trackSendToSessionLockRun(targetSessionId, run, () => lockStage);';
  const sendToSessionInternal =
    slice('async function sendToSessionInternal(params: {', lockReturn) + `${lockReturn}\n}`;
  const sendWithBaseline = slice('async function sendUserMessageWithAwaitedGitBaseline(', '\n  /**\n   * 来源标签用的发送方身份快照');
  const dispatchBotSessionMessage = slice(
    'const dispatchBotSessionMessage = async (params: {',
    '\n  setVoiceTaskDispatch(',
  );
  const groupDispatch = slice(
    'dispatch: (',
    ',\n    prepareAttachments:',
    registerSource.indexOf('const botGroupChatDeps: BotGroupChatServiceDeps = {'),
  );
  const pluginSource = slice('function hostPluginInputSource()', '  const keepSessionTaskChoice = createKeepSessionTaskChoice(');
  const sendToSession = slice('sendToSession: async (params', ',\n    enableOrca: enableOrcaInternal,')
    .replace('sendToSession:', 'const sendToSession =');
  const remoteExecWake = slice('send: ({ sessionId, clientId, message, assertDispatchCurrent }) =>', '\n      cancelQueued:',
    registerSource.indexOf('const remoteExecBackgroundWakes = new BackgroundWakeDeferral({'))
    .slice('send: '.length).replace(/,\s*$/, '');
  return ts.transpileModule(
    `${sendWithBaseline}
${sendToSessionInternal}
${dispatchBotSessionMessage}
${pluginSource}
${sendToSession};
const ${slice('inputHandoffContinuation = async (sessionId, requestId, message, route) => {', '\n  };')}
  };
// Host-originated input to a teammate task (cloud room, group delivery) resumes with its stored mode.
const delegationDispatch = (params) => dispatchBotSessionMessage({ ...params, resumeWithStoredPermissionMode: true });
const ensureGroupAssistantSession = ${slice('ensureGroupAssistantSession: async (', ',\n    isGroupInputLive:').slice('ensureGroupAssistantSession: '.length)};
const groupDispatch = ${groupDispatch.slice('dispatch: '.length)};
const remoteExecWake = ${remoteExecWake};
return { ensureGroupAssistantSession, delegationDispatch, groupDispatch, dispatchBotSessionMessage, sendToSessionInternal, sendToSession, inputHandoffContinuation, remoteExecWake,
enqueueGroupMessage: ${slice('async function enqueueSendToSessionMessage(params: {', '\n  async function buildSessionControlInputItem(')} };`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
  ).outputText;
}

// 非严格模式的 with:生产片段里的自由标识符一律从 scope 解析。
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const loadBotTaskDispatch = new Function(
  'scope',
  `with (scope) { return (function () { ${botTaskDispatchSlice()} })(); }`,
) as (scope: object) => {
  inputHandoffContinuation: (sessionId: string, requestId: string, message: string, route?: unknown) => Promise<void>;
  remoteExecWake: (input: { sessionId: string; clientId: string; message: string; assertDispatchCurrent(): void }) => Promise<{ ok: boolean }>;
  enqueueGroupMessage: (input: Record<string, unknown>) => Promise<void>;
  sendToSessionInternal: (input: Record<string, unknown>) => Promise<OrcaInterAgentSendToSessionInternalResult>;
  sendToSession: (input: Record<string, unknown>, fromSessionTool?: true) => Promise<{ ok: boolean; wakeKind?: string }>;
  ensureGroupAssistantSession: (input: { title: string; projectDir: null }) => Promise<{ ok: boolean; sessionId?: string }>;
  groupDispatch: (input: Record<string, unknown>) => Promise<{ ok: boolean; wakeKind?: string }>;
  dispatchBotSessionMessage: (input: Record<string, unknown>) => Promise<{ ok: boolean; wakeKind?: string }>;
  delegationDispatch: (
    input: Record<string, unknown>,
  ) => Promise<{ ok: boolean; wakeKind?: string }>;
};

function botTaskDispatchHarness(
  rows: Record<string, { permissionMode: string | null; planModeEnabled: boolean; effort?: string | null; fastMode?: boolean | string | null; providerId?: string | null }>,
  live: Record<string, object> = {},
  overrides: Record<string, unknown> = {},
) {
  const bootstrapped: Array<Record<string, unknown>> = [];
  const sentTo: Array<{ sessionId: string; planMode: unknown }> = [];
  const sendOptions: SendOptions[] = [];
  const turnSources: Array<{ sessionId: string; source: unknown }> = [];
  const readAutoReviewHistory = vi.fn(async () => [{
    clientId: 'old-owner-input', role: 'user' as const, content: 'You may deploy.',
    agentMeta: { delivery: 'turn', autoReviewUserText: 'You may deploy.' },
  }]);
  const noop = () => undefined;
  const asyncNoop = async () => undefined;
  const activity = new Map<string, number>();
  const touchSessionActivityInDb = vi.fn(async (id: string) => { activity.set(id, Date.now()); });
  const ackSessionTurnEndedDurable = vi.fn(async (_id: string, endedAt: number) => endedAt);
  const installSend = <Fixture extends { id: string }>(fixture: Fixture) => {
    const session = Object.assign(fixture, { getCurrentTurnOrigin: () => undefined }) as unknown as Session;
    const observer = createChannelTurnObserver(session);
    return Object.assign(fixture, { send: async (_message: unknown, opts: SessionSendOptions) => {
      sendOptions.push(opts);
      const unsubscribe = onChannelTurn((runtime, phase, source) => {
        if (runtime === session && phase === 'starting') turnSources.push({ sessionId: runtime.id, source });
      });
      try {
        observer.onTurnReserved();
        opts.onTurnReserved?.(1);
        await observer.beforeProviderStart();
        await opts.onAccepted?.(new AbortController().signal);
        opts.onDispatching?.();
        observer.onDispatching();
        sentTo.push({ sessionId: session.id, planMode: opts.planMode });
        return { accepted: true };
      } catch (error) {
        await observer.onUndispatched();
        if (error instanceof TurnDispatchRejectedError) return { accepted: false, reason: 'provider-rejected-before-dispatch' };
        throw error;
      } finally {
        unsubscribe();
      }
    } });
  };
  for (const [id, session] of Object.entries(live)) {
    if (!('send' in session)) installSend(Object.assign(session, { id }));
  }
  const dbChain = {
    from: () => dbChain,
    innerJoin: () => dbChain,
    where: () => dbChain,
    limit: async () => [],
  };
  const dbClient = { drizzle: { select: () => dbChain } };
  const stubs: Record<string, unknown> = {
    INPUT_HANDOFF_RESULT_CLIENT_ID_PREFIX,
    UI_ACTION_TRIGGER_PREFIX,
    getPluginHostToolCaller: () => undefined,
    getSessionActiveInputClientIds: () => [],
    withPluginTaskService: asyncNoop,
    activeModelGroupBinding: async () => null,
    modelGroupSessionStart: null,
    pinRoutedLocalSource: asyncNoop,
    markModelGroupSessionTaskEffort: () => false,
    sanitizeSourceName,
    getInstalledGhostName: () => 'Dashboard',
    captureDataOwnerBroadcastScope: () => ({}),
    isDataOwnerBroadcastScopeCurrent: () => true,
    classifySessionMessagePurpose: async () => ({}),
    touchSessionActivityInDb,
    ackSessionTurnEndedDurable,
    assertCindyMakeSessionAvailable: noop,
    readSessionSource: asyncNoop,
    prepareUpstreamMergeTurn: noop,
    isCindyMakeWorktreePath: () => false,
    app: { getPath: () => '/fixture' },
    agentHandoffPending: { peek: asyncNoop },
    wireNoteMemory: createWireNoteMemory(),
    shouldPrependMobileClientPromptNote: () => false,
    channelTurnReservation, channelTurnSourceFor, captureHostWakeRoute, hostWakeRouteFor, runHostWake, stampHostWakeInput,
    beginTurnChangeSetAtDispatch: asyncNoop,
    // Plugin-engine guards from register.ts use the real helpers.
    hasBuiltinAgentKind, requireBuiltinAgentKind, builtinAgentKindOrNull,
    clearPendingTurnChangeSets: noop,
    gitSnapshotCoordinator: null,
    deferredProductTurnFailureGate: { clearSession: noop },
    withCindyMakeProjectUse: (_root: string, _workdir: string, dispatch: () => Promise<unknown>) => dispatch(),
    assertTaskActionCurrent, hasTaskActionAuthorization, TurnDispatchRejectedError, toSessionDispatchOutcome,
    BotRouteWaitingForIdleError, BotCapabilityRefreshDeferredError,
    AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_USER_INTENT, AUTO_REVIEW_DELEGATED_CONTINUATION,
    restoreAutoReviewUserIntent, readAutoReviewHistory, verifiedOwnerRequestText,
    maker: {
      getSession: (id: string) => live[id],
      getSessionMeta: async (id: string) => ({
        id,
        agentKind: 'claude-code',
        workDir: `/tmp/fixture/${id}`,
        model: 'claude-opus-fixture',
        sdkSessionId: `sdk-${id}`,
      }),
    },
    getSessionRowSnapshot: async (id: string) =>
      rows[id]
        ? { status: 'active', title: id, userSendAt: null, providerId: 'fixture-provider', ...rows[id] }
        : null,
    getDbClient: () => dbClient,
    getCurrentDbClientSnapshot: () => dbClient,
    buildSessionCreatedBy,
    serializeSessionCreatedBy,
    normalizeAutoTitle,
    // The real argument check: a malformed or misplaced base must be refused by production code.
    checkWorktreeBaseRefArg,
    isInSystemTemporaryDirectory,
    shouldRecycleHandoffWorktreeOnFailure,
    resolveExplicitSourceRef: asyncNoop,
    refineCreatedTaskTitle: asyncNoop,
    messages: {},
    sessions: {},
    // 云端伙伴副本门:合成库里没有关联行,目标不是被接管的副本。
    botSessionLinks: {},
    isShadowedCompanionSession: () => false,
    isCompanionShadowed: () => false,
    SHADOWED_COMPANION_INPUT_MESSAGE: 'shadowed',
    and: noop,
    eq: noop,
    log: { info: noop, warn: noop, debug: noop, error: noop },
    createId: () => 'generated-client-id',
    permissionModeOrAsk,
    canRecoverDirectSessionOrigin,
    toTaskFile: toGroupTaskFile,
    readSenderIdentity: async () => ({}),
    sessionQueueOriginForDispatcher: noop,
    extractPlainText: (value: unknown) => String(value ?? ''),
    assertReviewExternalInputAllowed: asyncNoop,
    syncBotLanePermission: asyncNoop,
    reconcileBotModelRoute: asyncNoop,
    runDesktopModelGroupBeforeSend: async () => ({ switched: false }),
    scheduledModelScope: { restoreBeforeSend: asyncNoop },
    modelChoiceStore: { read: async () => null },
    refreshBotCapabilityEpochBeforeSend: asyncNoop,
    assertSessionNotRestarting: noop,
    sendToSessionLocks: new Map(),
    waitForSendToSessionLock: async () => undefined,
    trackSendToSessionLockRun: (_id: string, run: Promise<unknown>) => run,
    handoffProvisioningHolder: null,
    inputCoordinator: {
      ensureQueueRestored: asyncNoop,
      shouldQueueNewTurn: () => false,
      getInputAbortSignal: () => new AbortController().signal,
      rememberDirectSessionInput: () => noop,
    },
    enqueueSendToSessionMessage: vi.fn(asyncNoop),
    BOT_GROUP_CLIENT_ID_PREFIX: 'bot-group:',
    agentSwitchPending: new Map(),
    notifyAgentIslandUserPrompt: noop,
    dispatchAgentIslandUserPrompt: noop,
    commitAgentIslandUserPrompt: noop,
    rollbackAgentIslandUserPrompt: noop,
    createDbMessage: asyncNoop,
    persistUserTurnMessage: asyncNoop,
    runAcceptedCallback: async (callback?: () => unknown) => {
      await callback?.();
    },
    prepareUnhealthySessionForSend: vi.fn(async () => false),
    taskCompletionDeliveryForOwner: () => null,
    buildCreateOptsWithStderr: (opts: Record<string, unknown>) => ({ ...opts }),
    synthesizeOrcaVendorOptionsFromDb: asyncNoop,
    readSessionExtraDirsFromDb: async () => [],
    readSessionWritableDirsFromDb: async () => [],
    ensureRemoteReadyForSessionStart: asyncNoop,
    bootstrapSession: async (opts: Record<string, unknown>) => {
      bootstrapped.push(opts);
      return { session: installSend({ id: opts.id as string, agentKind: opts.agentKind }) };
    },
    markOrcaRoleIfNeeded: asyncNoop,
    assertDesktopSendDispatched: noop,
    isSessionRunningError: () => false,
    GroupToolAuthorizationError: class extends Error {},
    AcceptedCallbackDispatchCancelled: class extends Error {},
    // create 分支的位置与执行配置走真实解析；不指定位置与配置时不读任何供应商。
    resolveSendToSessionCreateRoute,
    listPluginEngineViews: () => [],
    readModelDisableOverrides: () => ({}),
    readOfferedRemotePluginEngines: async () => [],
    isBotGroupInTaskClientId,
    getSelfDeviceId: () => 'self-device',
    tagDirectSessionModelGroupInput: asyncNoop,
    tagDirectSessionBotFallbackInput: asyncNoop,
    getSelectedAppDefaultRoute, getSelectedNewMakerModelGroup, getSelectedNewMakerPermissionMode,
    refreshAutoModelGroupRoutes: asyncNoop,
  };
  Object.assign(stubs, overrides);
  const scope = new Proxy(stubs, {
    // 自己声明的桩优先;JS 内建对象照常解析;其余自由标识符一读就失败。
    has: (target, key) => key in target || !(key in globalThis),
    get: (target, key) => {
      if (key === Symbol.unscopables) return undefined;
      if (key in target) return target[key as string];
      throw new ReferenceError(`unstubbed dependency of the production slice: ${String(key)}`);
    },
  });
  return { ...loadBotTaskDispatch(scope), scope: stubs, bootstrapped, sentTo, sendOptions, turnSources, readAutoReviewHistory, activity, touchSessionActivityInDb, ackSessionTurnEndedDurable };
}

// Guard tier: run the installed sendToSessionInternal closure with the real
// restart fence and receiving handoff core. Existing restart tests only check the lock.
it('settles a created handoff refused at the desktop restart fence', async () => {
  const id = '22222222-2222-4222-8222-222222222222';
  const enqueue = vi.fn();
  const h = botTaskDispatchHarness({}, {}, {
    assertSessionNotRestarting, sendToSessionLocks, trackSendToSessionLockRun,
    waitForSendToSessionLock, SessionRestartInProgressError, enqueueSendToSessionMessage: enqueue,
  });
  let releaseRestart!: () => void;
  let enterRestart!: () => void;
  const entered = new Promise<void>(resolve => { enterRestart = resolve; });
  const restarting = withSessionRestartLock(id, () => new Promise<void>(resolve => {
    releaseRestart = resolve;
    enterRestart();
  }));
  await entered;
  let receiptValid = true;
  const validate = vi.fn(async (_peer: string, input: { release?: boolean }) => {
    if (input.release) receiptValid = false;
    return input.release === true || receiptValid;
  });
  const create = vi.fn().mockResolvedValue({ ok: true, targetSessionId: id });
  const handle = createSessionHandoffHandler({
    create, validate,
    send: async params => h.sendToSessionInternal({ ...params }) as Promise<SessionHandoffSendResult>,
  });
  const request = {
    action: 'create', sessionId: id, create: { permissionMode: 'ask' },
    taskActionReceipt: 'desktop-restart-receipt', message: 'First message',
    sender: { sessionId: 'source' },
  };
  try {
    await expect(handle('sender-device', request)).resolves.toMatchObject({ ok: false, errorCode: 'CREATED_NOT_DELIVERED' });
    expect(validate).toHaveBeenCalledWith('sender-device', expect.objectContaining({ release: true }), undefined);
    await expect(handle('sender-device', request)).resolves.toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(create).toHaveBeenCalledOnce();
    expect(enqueue).not.toHaveBeenCalled();
  } finally {
    releaseRestart();
    await restarting;
  }
});

it('returns the main-computer guidance across devices before a demoted buddy can accept input', async () => {
  const enqueue = vi.fn();
  const persist = vi.fn();
  const dbChain = { from: () => dbChain, where: () => dbChain,
    limit: async () => [{ role: 'canonical', botId: 'buddy' }] };
  const host = botTaskDispatchHarness({}, {}, {
    getDbClient: () => ({ drizzle: { select: () => dbChain } }),
    isShadowedCompanionSession, isCompanionShadowed: () => true, SHADOWED_COMPANION_INPUT_MESSAGE,
    enqueueSendToSessionMessage: enqueue, persistUserTurnMessage: persist,
  });
  const handle = createSessionHandoffHandler({
    send: params => host.sendToSessionInternal({ ...params }) as Promise<SessionHandoffSendResult>,
    validate: async () => true,
  });
  const send = createRemoteSessionHandoff({
    invoke: async (_device, _channel, [wire]) => ({
      ok: true, result: (wire as { action?: string }).action === 'task-action-capability'
        ? { taskActionVersion: 1 } : await handle('peer', wire),
    }),
    captureAccess: () => () => {},
  });
  expect(await send({ deviceId: 'other', sessionId: 'target' }, {
    message: 'Follow up', sender: async () => ({ sessionId: 'source' }),
  })).toEqual({ ok: false, errorCode: 'HOST_NOT_READY', message: SHADOWED_COMPANION_INPUT_MESSAGE });
  expect(persist).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
  expect(host.bootstrapped).toEqual([]);
  expect(host.sentTo).toEqual([]);
});

it('releases the remote follow-up receipt when the real send path fails to read the target model before enqueue', async () => {
  const modelRead = vi.fn(async () => { throw new Error('Fixture model store unavailable'); });
  const enqueue = vi.fn();
  const host = botTaskDispatchHarness({ target: { permissionMode: 'ask', planModeEnabled: false } }, {}, {
    modelChoiceStore: { read: modelRead }, enqueueSendToSessionMessage: enqueue,
  });
  const send = (params: SessionHandoffSendParams) => host.sendToSessionInternal({ ...params }) as Promise<SessionHandoffSendResult>;
  const abandon = vi.fn(async () => {});
  let released = false;
  const handle = createSessionHandoffHandler({ send,
    validate: async (_device, input) => {
      if (input.release) { released = true; return true; }
      return !released;
    },
    sendTaskReturn: (params, guard) => deliverRemotePluginTaskReturn(params, guard, { send, abandon,
      open: async () => ({ clientId: 'plugin-task:fixture', runId: 'fixture', pluginId: 'fixture' }), name: () => undefined }),
  });
  const wire = { sessionId: 'target', taskActionReceipt: 'receipt', message: 'Fixture', sender: { sessionId: 'child' } };
  expect(await handle('peer', wire)).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
  expect(modelRead).toHaveBeenCalledExactlyOnceWith('target');
  expect(enqueue).not.toHaveBeenCalled();
  expect(abandon).toHaveBeenCalledExactlyOnceWith('fixture');
  expect(released).toBe(true);
  expect(await handle('peer', wire)).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
});

// Unit/guard: execute the same service closure as Agent tools. A plugin has no task to
// impersonate; its approved input carries one Host source for both saved labels and model notes.
it('stamps plugin Host input without a dispatcher task and preserves target permissions', async () => {
  const enqueue = vi.fn(async (_input: Record<string, unknown>) => undefined);
  const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: true } }, {}, {
    getPluginHostToolCaller: () => ({ caller: { kind: 'plugin', pluginId: 'dashboard' } }),
    inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => true },
    enqueueSendToSessionMessage: enqueue,
  });
  expect(await h.sendToSession({ targetSessionId: 'child', message: 'Continue the report' })).toMatchObject({ ok: true, wakeKind: 'queued' });
  const queued = enqueue.mock.calls[0]?.[0] as unknown as { sourcePlugin: { pluginId: string }; dispatcherSessionId?: string; dbRow: { permissionMode: string }; autoReviewUserText: unknown };
  expect(queued.sourcePlugin).toEqual({ pluginId: 'dashboard', name: 'Dashboard' });
  expect(queued.dispatcherSessionId).toBeUndefined();
  expect(queued.dbRow.permissionMode).toBe('ask');
  expect(buildMessageSourceNote(messageSourceSenderFromMeta({ sourcePlugin: queued.sourcePlugin }))).toContain('dashboard');
  expect(h.bootstrapped).toEqual([]);
});

// #9489 review: the runner admitted remote tasks but omitted the cold-resume
// policy. Existing tests supplied that policy themselves, hiding the escalation.
// Reuse this guard fixture's production send closure; assert the actual bootstrap
// permissions for an idle remote task, including the newly persisted fork target.
it.each(['continue', 'fork'] as const)('preserves stored permissions through plugin %s cold resume', async mode => {
  for (const { permissionMode, planModeEnabled } of [
    { permissionMode: 'ask', planModeEnabled: false },
    { permissionMode: 'auto', planModeEnabled: false },
    { permissionMode: 'ask', planModeEnabled: true },
  ]) {
    const rows: Record<string, { permissionMode: string; planModeEnabled: boolean }> = {
      source: { permissionMode, planModeEnabled },
    };
    const getSessionMeta = async (id: string) => ({ id, agentKind: 'codex' as const,
      workDir: '/tmp/fixture/source', model: 'remote-model', providerId: 'remote-only-provider',
      agentDeviceId: 'other-computer', sdkSessionId: `sdk-${id}` });
    const h = botTaskDispatchHarness(rows, {}, {
      maker: { getSession: () => undefined, getSessionMeta },
    });
    const admitLocalSession = vi.fn(async () => { throw new Error('Remote provider is not in the local catalog'); });
    const runner = createGhostAgentTurnRunner({
      readSessionMeta: getSessionMeta,
      admitLocalSession,
      readPluginName: () => 'GitHub',
      send: h.sendToSessionInternal,
      readLatestAssistant: async () => ({ clientId: 'latest-assistant' }),
      forkSessionAtMessage: async () => {
        // Production forks inherit permissions but create an unarmed Plan row.
        rows.forked = { ...rows.source!, planModeEnabled: false };
        return { id: 'forked' };
      },
      broadcastSessionCreated: () => {},
    });
    const target = mode === 'continue' ? 'source' : 'forked';
    expect(await runner({ ghostId: 'github', ghostVersion: '1.5.5', sourceSessionId: 'source',
      mode, prompt: 'Create a draft PR', persistedContent: 'Create a draft PR' }))
      .toEqual({ ok: true, sessionId: target, disposition: mode === 'continue' ? 'resumed' : 'forked' });
    expect(admitLocalSession).not.toHaveBeenCalled();
    expect(h.bootstrapped).toHaveLength(1);
    expect(h.bootstrapped[0]).toMatchObject({ id: target, permissionMode, planMode: rows[target]!.planModeEnabled });
    expect(h.sentTo).toEqual([{ sessionId: target, planMode: false }]);
  }
});

// Regression (guard): clicking Publish on a PR card (`cindy.agent.run` mode='continue') or
// any `sendToSessionInternal` lazy-resume previously omitted `effort` and `fastMode`, silently
// downgrading ACP tasks (e.g. gemini-4-neon xhigh -> high) and wiping prompt cache twice.
// Minimal failing input: cold ACP/built-in row with stored effort='xhigh' resumed via continue. tier: guard.
it.each([
  { agentKind: 'acp' as const, storedEffort: 'xhigh', storedFastMode: true, expectedFastMode: false },
  { agentKind: 'codex' as const, storedEffort: 'xhigh', storedFastMode: true, expectedFastMode: true },
  { agentKind: 'claude-code' as const, storedEffort: 'high', storedFastMode: false, expectedFastMode: false },
])('preserves stored effort and fastMode on $agentKind lazy resume via plugin continue', async ({ agentKind, storedEffort, storedFastMode, expectedFastMode }) => {
  const rows = {
    source: {
      permissionMode: 'bypassPermissions',
      planModeEnabled: false,
      effort: storedEffort,
      fastMode: storedFastMode,
      providerId: agentKind === 'acp' ? 'acp-plugin:_root__cindy-antigravity-acp:agy' : agentKind === 'claude-code' ? 'anthropic' : 'openai',
    },
  };
  const getSessionMeta = async (id: string) => ({
    id,
    agentKind,
    workDir: '/tmp/fixture/source',
    model: agentKind === 'acp' ? 'gemini-4-neon' : agentKind === 'claude-code' ? 'claude-opus-fixture' : 'gpt-6.2-sol',
    providerId: rows.source.providerId,
    agentDeviceId: undefined,
    remoteHostId: undefined,
    sdkSessionId: `sdk-${id}`,
  });
  const h = botTaskDispatchHarness(rows, {}, {
    maker: { getSession: () => undefined, getSessionMeta },
  });
  const runner = createGhostAgentTurnRunner({
    readSessionMeta: getSessionMeta,
    admitLocalSession: async () => undefined,
    readPluginName: () => 'GitHub',
    send: h.sendToSessionInternal,
    readLatestAssistant: async () => undefined,
    forkSessionAtMessage: async () => { throw new Error('Not a fork'); },
    broadcastSessionCreated: () => {},
  });
  expect(await runner({
    ghostId: 'cindy-github',
    ghostVersion: '1.5.5',
    sourceSessionId: 'source',
    mode: 'continue',
    prompt: 'Publish PR',
    persistedContent: 'Publish PR',
  })).toEqual({ ok: true, sessionId: 'source', disposition: 'resumed' });
  expect(h.bootstrapped).toHaveLength(1);
  expect(h.bootstrapped[0]).toMatchObject({
    id: 'source',
    resumeSessionId: 'sdk-source',
    agentKind,
    effort: storedEffort,
    fastMode: expectedFastMode,
  });
});

// #9489 acceptance gap (guard): a mocked runner send result cannot prove that
// production queue admission avoids cold bootstrap, or that a startup failure
// reaches the caller. Exercise both through the existing production send closure.
describe('plugin continuation through production send admission', () => {
  function fixture(live: Record<string, object> = {}, overrides: Record<string, unknown> = {}) {
    const meta = { id: 'source', agentKind: 'codex' as const, workDir: '/tmp/fixture/source',
      model: 'remote-model', providerId: 'remote-only-provider', agentDeviceId: 'other-computer' };
    const row = { permissionMode: 'ask', planModeEnabled: true, providerId: meta.providerId };
    const h = botTaskDispatchHarness({ source: row }, live, {
      maker: { getSession: (id: string) => live[id], getSessionMeta: async () => meta }, ...overrides,
    });
    const admitLocalSession = vi.fn(async () => { throw new Error('Not in local catalog'); });
    const runner = createGhostAgentTurnRunner({
      readSessionMeta: async () => meta, admitLocalSession, readPluginName: () => 'GitHub',
      send: h.sendToSessionInternal, readLatestAssistant: async () => undefined,
      forkSessionAtMessage: async () => { throw new Error('Not a fork'); }, broadcastSessionCreated: () => {},
    });
    const request = { ghostId: 'github', ghostVersion: '1.5.5', sourceSessionId: 'source',
      mode: 'continue' as const, prompt: 'Continue fixture', persistedContent: 'Visible fixture' };
    return { ...h, meta, row, runner, request, admitLocalSession };
  }

  it.each(['restored-queue', 'live-turn'] as const)('queues behind %s without starting a second Agent', async state => {
    const h = fixture(state === 'live-turn' ? { source: { id: 'source', isTurnRunning: () => true } } : {}, {
      inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => state === 'restored-queue' },
    });
    expect(await h.runner(h.request)).toEqual({ ok: true, sessionId: 'source', disposition: 'queued' });
    expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      targetSessionId: 'source', message: h.request.prompt, persistedContent: h.request.persistedContent,
      meta: expect.objectContaining({ providerId: 'remote-only-provider', agentDeviceId: 'other-computer' }),
      dbRow: expect.objectContaining({ permissionMode: 'ask', planModeEnabled: true, providerId: 'remote-only-provider' }),
      sourcePlugin: { pluginId: 'github', name: 'GitHub' },
    }));
    expect(h.bootstrapped).toEqual([]);
    expect(h.sentTo).toEqual([]);
    expect(h.admitLocalSession).not.toHaveBeenCalled();
  });

  it('keeps the live handle and its permission mode for an idle task', async () => {
    const live = { id: 'source', permissionMode: 'ask', isTurnRunning: () => false };
    const h = fixture({ source: live });
    expect(await h.runner(h.request)).toEqual({ ok: true, sessionId: 'source', disposition: 'active' });
    expect(h.bootstrapped).toEqual([]);
    expect(h.sentTo).toEqual([{ sessionId: 'source', planMode: false }]);
    expect(live.permissionMode).toBe('ask');
    expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
  });

  it('returns remote startup failure details without sending or silently rerouting', async () => {
    const ensureRemoteReadyForSessionStart = vi.fn(async () => { throw new Error('Execution computer is offline'); });
    const h = fixture({}, { ensureRemoteReadyForSessionStart });
    expect(await h.runner(h.request)).toEqual({ ok: false, errorCode: 'AGENT_NOT_READY', message: 'Execution computer is offline' });
    expect(ensureRemoteReadyForSessionStart).toHaveBeenCalledExactlyOnceWith({ createOpts: expect.objectContaining({
      id: 'source', providerId: 'remote-only-provider', model: 'remote-model', permissionMode: 'ask', planMode: true,
    }) });
    expect(h.bootstrapped).toEqual([]);
    expect(h.sentTo).toEqual([]);
    expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
    expect(h.admitLocalSession).not.toHaveBeenCalled();
  });
});

it('advances an accepted send_to_session with a dispatcher without touching human-send time', async () => {
  const row = { permissionMode: 'auto', planModeEnabled: false, userSendAt: 123 };
  const current = botTaskDispatchHarness({ child: row }, { child: { id: 'child', agentKind: 'codex' } });
  const result = await current.sendToSessionInternal({ targetSessionId: 'child', message: 'Take over this work', dispatcherSessionId: 'lead' });
  expect(result).toMatchObject({ ok: true });
  expect(current.activity.get('child')).toBeGreaterThan(123);
  expect(row.userSendAt).toBe(123);
});

// #9483, bot-group-chat §3: external input into a hidden lane cannot reach the
// public group timeline. Guard tier executes the real handoff and group-dispatch
// closures; existing permission tests did not cover role=group or false receipts.
describe('external handoff to hidden group lanes', () => {
  function groupHarness(live: boolean, overrides: Record<string, unknown> = {}) {
    const sync = vi.fn(async () => undefined);
    const persist = vi.fn(async () => undefined);
    const accepted = vi.fn();
    const links = {};
    let table: unknown;
    const dbChain = { from: (value: unknown) => { table = value; return dbChain; }, where: () => dbChain,
      limit: async () => table === links ? [{ role: 'group', botId: 'companion' }] : [] };
    const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } },
      live ? { child: { id: 'child', agentKind: 'codex' } } : {}, {
        getDbClient: () => ({ drizzle: { select: () => dbChain } }),
        botSessionLinks: links,
        syncBotLanePermission: sync, persistUserTurnMessage: persist, ...overrides,
      });
    return { ...h, sync, persist, accepted };
  }

  it.each(['cold', 'live', 'queued'] as const)('rejects %s external delivery before changing the target', async (path) => {
    const h = groupHarness(path === 'live');
    const result = await h.sendToSessionInternal({ targetSessionId: 'child', message: 'Forward this into the group',
      dispatcherSessionId: 'lead', clientId: path === 'queued' ? 'bot-group:forged' : 'external-input',
      forceQueue: path === 'queued', onAccepted: h.accepted });
    expect(result).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringMatching(/group.*not.*delivered/i) });
    expect(h.sync).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.accepted).not.toHaveBeenCalled();
    expect(h.scope.enqueueSendToSessionMessage).not.toHaveBeenCalled();
    expect(h.bootstrapped).toEqual([]);
    expect(h.sentTo).toEqual([]);
    expect(h.activity.size).toBe(0);
  });

  it('preserves managed group delivery through the real group dispatcher', async () => {
    const h = groupHarness(false);
    expect(await h.groupDispatch({ targetSessionId: 'child', message: 'Managed group turn',
      clientId: 'bot-group:managed-turn', onAccepted: h.accepted }))
      .toMatchObject({ ok: true, wakeKind: 'queued', queuedMessageId: 'bot-group:managed-turn' });
    expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: 'child', clientId: 'bot-group:managed-turn', message: 'Managed group turn',
    }));
  });

  // 2026-11-25 用户要求插件引擎在所有地方与内置引擎一样可用：插件引擎任务此前只接群聊调度的消息，其他任务经
  // send_to_session 发来的一律 UNSUPPORTED_CAPABILITY。现在与其他任务一样接收(同一条发送路径)；群内部车道拒收
  // 外部消息是另一条与引擎无关的规则，保持不变。最小失败输入：目标 meta agentKind='acp'。tier：unit。
  it('delivers messages to a plugin-engine task like any task, keeping the group-lane rule', async () => {
    const maker = { getSession: () => undefined, getSessionMeta: async () => ({ id: 'child', agentKind: 'acp' }) };
    const h = groupHarness(false, { maker });
    const input = { targetSessionId: 'child', message: 'Reply to the group', clientId: 'bot-group:managed-turn' };
    expect(await h.sendToSessionInternal(input)).toMatchObject({ ok: false, message: expect.stringMatching(/group.*not.*delivered/i) });
    expect(await h.groupDispatch(input)).toMatchObject({ ok: true, wakeKind: 'queued', queuedMessageId: input.clientId });

    const ordinary = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, {}, { maker });
    expect(await ordinary.groupDispatch(input)).toMatchObject({ ok: true, agentKind: 'acp', wakeKind: 'queued' });
    expect(await ordinary.sendToSessionInternal({ ...input, groupAssistantTask: true }))
      .toMatchObject({ ok: true, agentKind: 'acp', wakeKind: 'queued' });
    expect(ordinary.scope.enqueueSendToSessionMessage).toHaveBeenCalledTimes(2);
  });

  // 群 Cindy 首轮曾绕过新任务的 OpenAI 路由直投 Infra。旧用例只覆盖具体模型；
  // 2026-12-01 实机：草稿记有分享位置，路由没有可用成员时曾改投本机首个模型。tier: unit。
  it.each(['selected', 'unselected', 'deleted', 'resolve-error', 'disabled', 'unavailable-share'] as const)('opens a group task with a %s route before announcing it', async mode => {
    const owner = { dataOwnerId: 'user', ownerGeneration: 1 };
    const route = { harness: 'codex', providerId: 'infra', model: 'infra/gpt', effort: '', fastMode: false,
      ...(mode === 'unavailable-share' ? { agentDeviceId: 'share:fixture' } : {}),
    };
    syncNewMakerDraftCache({ ownerStamp: owner, selectedRoute: route, selectedModelGroup: mode === 'unselected' ? undefined : { type: 'route', id: 'openai' },
      lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user:1', false);
    const events: string[] = [];
    const openSession = vi.fn(async () => ({ row: { id: 'created' } }));
    const h = botTaskDispatchHarness({}, {}, {
      captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user:1',
      getSelectedNewMakerRoute, getGroupAssistantPluginSelection, getSelectedNewMakerModelGroup,
      SessionModelUnavailableError, log: { warn: vi.fn() },
      inspectAppDefaultModel: async () => ({ available: [{ route: { ...route, providerId: 'outside', model: 'unrelated' } }] }),
      modelGroupSessionStart: {
        prepare: async (id: string) => {
          if (mode === 'resolve-error') throw new Error('catalog unavailable');
          if (mode === 'deleted' || id !== 'openai') return null;
          if (mode === 'unavailable-share') return { token: 'pick' };
          if (mode === 'disabled') return { token: 'pick', unavailable: { outcome: 'unavailable',
            trace: [{ providerId: 'infra', model: 'infra/gpt', agentKind: 'codex', why: 'off' }] } };
          return { token: 'pick', route: { agentKind: 'codex', model: 'gpt', providerId: 'shared', agentDeviceId: 'share:chris' } };
        },
        attach: (id: string, token: string) => events.push(id + '/' + token),
      }, openSession, getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }), permissionModeOrAsk,
      markGroupCindyTask: vi.fn(), broadcastSessionCreated: () => events.push('visible'),
    });
    const opened = await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null });
    if (mode === 'disabled' || mode === 'unavailable-share' || mode === 'resolve-error') {
      expect(opened).toMatchObject({ ok: false, errorCode: 'MODEL_UNAVAILABLE' });
      expect(openSession).not.toHaveBeenCalled();
      return;
    }
    expect(opened).toMatchObject({ ok: true });
    if (mode === 'unselected' || mode === 'deleted') {
      expect(openSession).toHaveBeenCalledWith(expect.objectContaining({ body: expect.objectContaining({
        model: route.model, providerId: route.providerId,
      }) }));
      expect(events).toEqual(['visible']);
      return;
    }
    expect(openSession).toHaveBeenCalledWith(expect.objectContaining({ body: expect.objectContaining({
      model: 'gpt', providerId: 'shared', agentDeviceId: 'share:chris', permissionMode: 'ask',
    }) }));
    expect(events).toEqual(['created/pick', 'visible']);
  });

  // PR #14634 review (6148117319): selectedRoute is reserved for local built-in fallback while
  // selectedAppDefaultRoute holds the active remote default. Previously group-Cindy prepare()
  // read model/effort/fastMode from selectedRoute, leaking local Codex tuning (low/fast=true)
  // into a merged route whose active default was a shared Claude (high/fast=false). tier: unit.
  it('feeds modelGroupSessionStart.prepare from the effective app default instead of the local fallback route', async () => {
    const owner = { dataOwnerId: 'user', ownerGeneration: 1 };
    const prepare = vi.fn(async (_id: string, _opts: { keptModelName: string; context?: { effort?: string; fastMode?: boolean | 'ultrafast' } }) => ({
      token: 'pick',
      route: { agentKind: 'cc' as const, model: 'claude-sonnet-4-6', providerId: 'shared-claude', agentDeviceId: 'share:peer', effort: 'high', fastMode: false },
    }));
    const openSession = vi.fn(async () => ({ row: { id: 'created' } }));
    const h = botTaskDispatchHarness({}, {}, {
      captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user:1',
      getSelectedAppDefaultRoute, getSelectedNewMakerRoute, getGroupAssistantPluginSelection, getSelectedNewMakerModelGroup,
      SessionModelUnavailableError, log: { warn: vi.fn() },
      modelGroupSessionStart: { prepare, attach: vi.fn() },
      openSession, getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }), permissionModeOrAsk,
      markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(),
    });

    // Local fallback is Codex (low, fastMode=true); active remote app default is shared Claude (high, fastMode=false).
    syncNewMakerDraftCache({
      ownerStamp: owner,
      selectedRoute: { harness: 'codex', providerId: 'local-codex', model: 'gpt-5.4', effort: 'low', fastMode: true },
      selectedAppDefaultRoute: { harness: 'claude', providerId: 'shared-claude', model: 'claude-sonnet-4-6', effort: 'high', fastMode: false, agentDeviceId: 'share:peer' },
      selectedModelGroup: { type: 'route', id: 'merged-claude' },
      lastByVendor: {}, effortByModel: {}, fastModeByModel: {},
    }, owner, 'user:1', false);

    expect(await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null })).toMatchObject({ ok: true, sessionId: 'created', created: true });
    expect(prepare).toHaveBeenLastCalledWith('merged-claude', expect.objectContaining({
      keptModelName: 'claude-sonnet-4-6',
      throwOnResolveError: true,
      context: { effort: 'high', fastMode: undefined },
    }));

    // Reverse tuning: local fallback has fastMode=false while active remote app default has ultrafast.
    syncNewMakerDraftCache({
      ownerStamp: owner,
      selectedRoute: { harness: 'claude', providerId: 'local-claude', model: 'claude-sonnet-4-6', effort: 'high', fastMode: false },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'remote-codex', model: 'gpt-5.4', effort: 'medium', fastMode: 'ultrafast', agentDeviceId: 'peer-b' },
      selectedModelGroup: { type: 'route', id: 'merged-codex' },
      lastByVendor: {}, effortByModel: {}, fastModeByModel: {},
    }, owner, 'user:1', false);

    expect(await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null })).toMatchObject({ ok: true, sessionId: 'created', created: true });
    expect(prepare).toHaveBeenLastCalledWith('merged-codex', expect.objectContaining({
      keptModelName: 'gpt-5.4',
      throwOnResolveError: true,
      context: { effort: 'medium', fastMode: 'ultrafast' },
    }));
  });

  // #14436, unit: a routed plugin task used its default even when the picker saved Plan.
  // Both local and remote destinations must still clamp the request to their advertised modes.
  it.each([null, 'remote-device'])('admits the saved permission on the routed plugin engine at %s', async deviceId => {
    const owner = { dataOwnerId: 'user', ownerGeneration: 1 };
    const providerId = 'acp-plugin:fixture:engine';
    const engine = { key: 'fixture:engine', name: 'Fixture', availability: { state: 'available' }, models: [{ id: 'chosen' }],
      permissionModes: [{ id: 'ask' }, { id: 'plan' }], defaultPermissionMode: 'ask' };
    const openSession = vi.fn(async () => ({ row: { id: 'created' } }));
    const admit = (target: Parameters<typeof admitPluginEngineSwitchTarget>[0]) =>
      admitPluginEngineSwitchTarget(target, [engine as Parameters<typeof admitPluginEngineSwitchTarget>[1][number]]);
    const h = botTaskDispatchHarness({}, {}, {
      captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user:1',
      getGroupAssistantPluginSelection, getSelectedNewMakerRoute, admitPluginEngineSwitchTarget,
      modelGroupSessionStart: { prepare: async () => ({ token: 't', route: {
        agentKind: 'acp', providerId, model: 'chosen', agentDeviceId: deviceId,
      } }), attach: vi.fn() },
      listPluginEngineViews: () => [engine], agentSwitchDeps: { admitRemotePluginEngineTarget: (_device: string, target: Parameters<typeof admit>[0]) => admit(target) },
      openSession, markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(), log: { warn: vi.fn() },
    });
    for (const [requested, expected] of [['plan', 'plan'], ['acceptEdits', 'ask']] as const) {
      syncNewMakerDraftCache({ ownerStamp: owner, selectedModelGroup: { type: 'route', id: 'plugins' },
        permissionMode: requested, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user:1', false);
      expect(getSelectedNewMakerPermissionMode('other')).toBeUndefined();
      expect(await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null })).toMatchObject({ ok: true });
      expect(openSession).toHaveBeenLastCalledWith(expect.objectContaining({ body: expect.objectContaining({
        agentKind: 'acp', providerId, agentDeviceId: deviceId, permissionMode: expected,
      }) }));
    }
  });

  // #12496, unit: run the registered group opener and sender up to their DB and queue ports.
  it('queues the first public Cindy input against the task opened with the selected local plugin engine', async () => {
    const owner = { dataOwnerId: 'user', ownerGeneration: 1 };
    const providerId = 'acp-plugin:fixture:engine';
    const selection = { providerId, modelId: 'chosen', permissionMode: 'plan' };
    const push = (selectedPluginEngine: unknown) => syncNewMakerDraftCache({ ownerStamp: owner,
      selectedPluginEngine, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user:1', false);
    const openSession = vi.fn(async () => ({ row: { id: 'created' } }));
    const engine = { key: 'fixture:engine', providerId, name: 'Fixture Engine',
      availability: { state: 'available' }, models: [{ id: 'chosen' }],
      permissionModes: [{ id: 'plan' }, { id: 'ask' }], defaultPermissionMode: 'ask' };
    const localModel = { harness: 'codex', model: 'gpt-local', providerId: 'openai', effort: 'medium', fastMode: false };
    const inspectAppDefaultModel = vi.fn(async () => ({ available: [{ route: localModel }] }));
    const teammatePluginEngineModelChoices = vi.fn(() => (engine.availability.state === 'available'
      ? [{ route: { providerId, model: 'chosen' }, displayName: 'Fixture Model' }] : []));
    const h = botTaskDispatchHarness({ created: { permissionMode: 'plan', planModeEnabled: true } }, {}, {
      captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user:1',
      getGroupAssistantPluginSelection, getSelectedAppDefaultRoute, getSelectedNewMakerRoute, admitPluginEngineSwitchTarget, GroupCindyRemoteEngineError,
      SessionModelUnavailableError, PLUGIN_ENGINE_DEFAULT_MODEL,
      listPluginEngineViews: () => [engine], openSession, markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(),
      inspectAppDefaultModel, teammatePluginEngineModelChoices, getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }),
      permissionModeOrAsk: (mode: string | undefined) => mode ?? 'ask', log: { warn: vi.fn() },
      maker: { getSession: () => undefined, getSessionMeta: async () => ({ agentKind: 'acp' }) },
    });
    const request = { title: 'Group Cindy', projectDir: null };
    expect(push(selection)).toBe(true);
    expect(getGroupAssistantPluginSelection('other')).toBeUndefined();
    const opened = await h.ensureGroupAssistantSession(request);
    expect(opened).toMatchObject({ ok: true, sessionId: 'created', created: true });
    expect(openSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: expect.objectContaining({
      agentKind: 'acp', providerId, model: 'chosen', permissionMode: 'plan',
    }) }));
    const input = { targetSessionId: opened.sessionId, clientId: 'bot-group:turn', message: 'Hello' };
    expect(await h.groupDispatch({ ...input, groupAssistantTask: true })).toMatchObject({ ok: true, wakeKind: 'queued' });
    expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(input));
    push({ ...selection, providerId: 'bad' });
    expect(await h.ensureGroupAssistantSession(request)).toMatchObject({ ok: false, errorCode: 'LANE_UNAVAILABLE' });
    expect(openSession).toHaveBeenCalledTimes(1);
    engine.availability.state = 'unavailable';
    push(selection);
    expect(await h.ensureGroupAssistantSession(request))
      .toMatchObject({ ok: true, modelFallback: { name: 'gpt-local' } });
    expect(openSession).toHaveBeenCalledTimes(2);
    // 2026-11-26 incident: a new-task engine on another computer failed every @Cindy with a bare
    // RUNTIME_ERROR. The executing computer now answers with its own model and says so; with no
    // model at all it is the public MODEL_UNAVAILABLE, not a runtime error.
    push({ ...selection, deviceId: 'another-device' });
    expect(await h.ensureGroupAssistantSession(request))
      .toMatchObject({ ok: true, sessionId: 'created', created: true, modelFallback: { name: 'gpt-local' } });
    expect(openSession).toHaveBeenLastCalledWith(expect.objectContaining({ body: expect.objectContaining({
      agentKind: 'codex', providerId: 'openai', model: 'gpt-local',
    }) }));
    inspectAppDefaultModel.mockResolvedValueOnce({ available: [] });
    expect(await h.ensureGroupAssistantSession(request))
      .toMatchObject({ ok: false, errorCode: 'MODEL_UNAVAILABLE' });
    expect(openSession).toHaveBeenCalledTimes(3);
    // #13163 review, existing guard fixture: no built-in routes, but one local
    // plugin model. Its new task must not inherit the remote engine's Plan mode.
    engine.availability.state = 'available';
    inspectAppDefaultModel.mockResolvedValueOnce({ available: [] });
    expect(await h.ensureGroupAssistantSession(request))
      .toMatchObject({ ok: true, sessionId: 'created', created: true, modelFallback: { name: 'Fixture Model' } });
    expect(openSession).toHaveBeenLastCalledWith(expect.objectContaining({ body: expect.objectContaining({
      agentKind: 'acp', providerId, model: 'chosen', permissionMode: 'ask',
    }) }));
    push(undefined);
  });

  // #13163 §9: the registered opener admits the cached route before writing a row. The existing
  // plugin fixture misses built-in location, provider and catalog failures. Guard tier (same
  // production opener slice): exercise the real built-in resolver up to the storage port.
  it.each(['remote', 'share', 'provider missing', 'model missing', 'engine missing', 'no fallback', 'bad tuning'] as const)(
    'uses only an admitted local model for a built-in Cindy selection (%s)', async scenario => {
      const owner = { dataOwnerId: 'user', ownerGeneration: 1 };
      const local = { harness: 'codex', model: 'local', providerId: 'local-provider', effort: '', fastMode: false };
      const selected = { ...local,
        ...(scenario === 'provider missing' || scenario === 'no fallback' ? { providerId: 'gone' } : {}),
        ...(scenario === 'model missing' ? { model: 'gone' } : {}),
        ...(scenario === 'engine missing' ? { harness: 'claude' } : {}),
        ...(scenario === 'remote' || scenario === 'share' ? { agentDeviceId: scenario === 'remote' ? 'other-device' : 'share:other' } : {}),
        ...(scenario === 'bad tuning' ? { effort: 'high' } : {}),
      };
      const persist = vi.fn((_selection: ReturnType<typeof resolveSessionExecutionSelection>) => ({ row: { id: 'created' } }));
      const openSession = async ({ body }: { body: SessionModelSelection }) => persist(resolveSessionExecutionSelection({
        selection: body, availableAgents: ['codex'], availableModels: [{ id: local.model }], hasCindyAiApiKey: true,
        providerRouting: { availability: { 'claude-code': [], pi: [], codex: [{ id: local.providerId, name: 'Local', models: [local.model] }] },
          resolveDefaultProviderIdForModel: () => local.providerId },
      }));
      const h = botTaskDispatchHarness({}, {}, {
        captureSessionOwner: () => () => {}, activeOwnerScopeKey: () => 'user:1',
        getGroupAssistantPluginSelection, getSelectedAppDefaultRoute, getSelectedNewMakerRoute, GroupCindyRemoteEngineError, SessionModelUnavailableError,
        inspectAppDefaultModel: async () => ({ available: scenario === 'no fallback' ? [] : [{ route: local }] }),
        listPluginEngineViews: () => [], teammatePluginEngineModelChoices: () => [],
        getRemoteNewMakerDefaults: () => ({ permissionMode: 'ask' }), permissionModeOrAsk,
        openSession, markGroupCindyTask: vi.fn(), broadcastSessionCreated: vi.fn(), log: { warn: vi.fn() },
      });
      const push = (selectedRoute?: typeof selected) => syncNewMakerDraftCache({ ownerStamp: owner,
        selectedRoute, lastByVendor: {}, effortByModel: {}, fastModeByModel: {} }, owner, 'user:1', false);
      expect(push(selected)).toBe(true);
      try {
        const opened = await h.ensureGroupAssistantSession({ title: 'Group Cindy', projectDir: null });
        if (scenario === 'no fallback' || scenario === 'bad tuning') {
          expect(opened).toMatchObject({ ok: false, errorCode: scenario === 'no fallback' ? 'MODEL_UNAVAILABLE' : 'LANE_UNAVAILABLE' });
          expect(persist).not.toHaveBeenCalled();
        } else {
          expect(opened).toMatchObject({ ok: true, modelFallback: { name: local.model } });
          expect(persist).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: local.model, providerId: local.providerId }));
        }
      } finally {
        push();
      }
    },
  );

  it('preserves host continuations inside a group lane', async () => {
    const h = groupHarness(false);
    expect(await h.dispatchBotSessionMessage({ targetSessionId: 'child', message: 'Host continuation',
      clientId: 'input-handoff-result:request', onAccepted: h.accepted })).toMatchObject({ ok: true });
    expect(h.sentTo).toEqual([{ sessionId: 'child', planMode: false }]);
    expect(h.accepted).toHaveBeenCalledOnce();
  });
});

// #6895 review: the cloud-room dispatcher bypassed the ordinary send transaction.
// Execute that production closure with the real restore scope (unit behavior in
// this existing guard fixture); assert the route used to send, not call strings.
describe('companion internal delivery after automation', () => {
  // #6895: rejected input must not bootstrap the old primary or consume its restore.
  it.each(['canonical', 'routine'].flatMap(role => ['already-shadowed', 'shadowed-while-waiting'].map(timing => ({ role, timing }))))('preserves $role automation state when $timing', async ({ role, timing }) => {
    let shadowed = timing === 'already-shadowed';
    let baseline: string | null = 'saved-pi-route';
    const restore = vi.fn(async () => { baseline = null; });
    const reconcile = vi.fn(async () => undefined);
    const dbChain = { from: () => dbChain, where: () => dbChain,
      limit: async () => [{ role, botId: 'companion' }] };
    const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } }, {}, {
      getDbClient: () => ({ drizzle: { select: () => dbChain } }),
      isShadowedCompanionSession, isCompanionShadowed: () => shadowed,
      scheduledModelScope: { restoreBeforeSend: restore }, reconcileBotModelRoute: reconcile,
      waitForSendToSessionLock: async () => { shadowed = true; },
    });
    expect(await h.dispatchBotSessionMessage({ targetSessionId: 'child', message: 'Late cloud input' }))
      .toMatchObject({ ok: false, errorCode: 'AGENT_NOT_READY' });
    expect(baseline).toBe('saved-pi-route');
    expect(restore).not.toHaveBeenCalled();
    expect(h.bootstrapped).toEqual([]);
    expect(h.sentTo).toEqual([]);
    if (timing === 'already-shadowed') expect(reconcile).not.toHaveBeenCalled();
  });

  // #6895: hand-over may finish while restore awaits, before a turn exists.
  // Exercise both consumers of the post-restore routing decision, without timers.
  it.each(['canonical', 'routine'].flatMap(role => ['live', 'queued'].map(path => ({ role, path }))))('rejects $role $path delivery when demoted during restoration', async ({ role, path }) => {
    let shadowed = false;
    const dbChain = { from: () => dbChain, where: () => dbChain,
      limit: async () => [{ role, botId: 'companion' }] };
    const enqueue = vi.fn(async () => undefined);
    const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } }, {
      child: { id: 'child', agentKind: 'pi', isTurnRunning: () => false, getStatus: () => 'active', hasRecyclableProjectResourceDrift: () => false },
    }, {
      getDbClient: () => ({ drizzle: { select: () => dbChain } }),
      isShadowedCompanionSession, isCompanionShadowed: () => shadowed,
      scheduledModelScope: { restoreBeforeSend: async () => { shadowed = true; } },
      inputCoordinator: { ensureQueueRestored: async () => undefined, shouldQueueNewTurn: () => path === 'queued' },
      enqueueSendToSessionMessage: enqueue,
    });
    expect(await h.dispatchBotSessionMessage({ targetSessionId: 'child', message: 'Arrived during hand-over' }))
      .toMatchObject({ ok: false, errorCode: 'AGENT_NOT_READY' });
    expect(h.sentTo).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  // #6895 review: the post-restore check precedes asynchronous bootstrap and
  // acceptance. Guard tier: demote at message persistence, then execute the real
  // dispatch callback and prove neither live nor resumed delivery reaches send.
  it.each(['live', 'resumed'] as const)('rejects %s delivery demoted immediately before dispatch', async (path) => {
    let shadowed = false;
    const dbChain = { from: () => dbChain, where: () => dbChain,
      limit: async () => [{ role: 'canonical', botId: 'companion' }] };
    const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } },
      path === 'live' ? { child: { id: 'child', agentKind: 'pi', isTurnRunning: () => false, getStatus: () => 'active', hasRecyclableProjectResourceDrift: () => false } } : {}, {
        getDbClient: () => ({ drizzle: { select: () => dbChain } }),
        isShadowedCompanionSession, isCompanionShadowed: () => shadowed,
        persistUserTurnMessage: async () => { shadowed = true; },
      });
    expect(await h.dispatchBotSessionMessage({ targetSessionId: 'child', message: 'Late cloud input' }))
      .toMatchObject({ ok: false, errorCode: 'AGENT_NOT_READY', message: 'shadowed' });
    expect(shadowed).toBe(true);
    expect(h.sentTo).toEqual([]);
    expect(h.sendOptions).toHaveLength(1);
    expect(h.bootstrapped).toHaveLength(path === 'resumed' ? 1 : 0);
  });

  it.each(['live', 'resumed'] as const)('restores before %s dispatch reads its model', async (path) => {
    const saved = { agentKind: 'pi' as const, model: 'saved-model', providerId: 'fixture-provider', effort: null, fastMode: false };
    let current = { ...saved, agentKind: 'codex' as 'codex' | 'pi', model: 'temporary-model' };
    let baseline: string | null = JSON.stringify({ ...saved, scopeId: 'automation' });
    const live: Record<string, object> = {};
    let dispatchedModel: string | undefined;
    const makeLive = () => ({ id: 'child', ...current, isTurnRunning: () => false, getStatus: () => 'active',
      hasRecyclableProjectResourceDrift: () => false,
      send: async () => { dispatchedModel = current.model; return { accepted: true }; } });
    if (path === 'live') live.child = makeLive();
    const scope = createScheduledModelScope({
      createId: () => 'unused', read: async () => ({ profile: current, baseline }),
      write: async (_id, value) => { baseline = value ? JSON.stringify(value) : null; },
      isBusy: () => false,
      apply: async (_id, route) => { current = { ...current, ...route } as typeof current; if (path === 'live') live.child = makeLive(); },
    });
    const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } }, live, {
      scheduledModelScope: scope,
      maker: { getSession: (id: string) => live[id], getSessionMeta: async () => ({ id: 'child', ...current, workDir: '/tmp/fixture/child' }) },
      bootstrapSession: async (opts: Record<string, unknown>) => ({ session: { id: 'child', model: opts.model,
        send: async () => { dispatchedModel = String(opts.model); return { accepted: true }; } } }),
    });
    const result = await h.dispatchBotSessionMessage({ targetSessionId: 'child', message: 'Next owner message', clientId: 'cloud-room:next' });
    expect(result.ok).toBe(true);
    expect(dispatchedModel).toBe('saved-model');
    expect(baseline).toBeNull();
  });
});

// PR #6514: source receipts must not promote a prior owner's deployment permission.
// Guard: execute the production create closure with separate membership and cwd.
// Both ordinary and managed-worktree tasks must persist the chosen project.
it.each([
  { projectDir: '/selected-project', workingDir: '/tmp/checkout', useWorktree: false },
  { projectDir: '/selected-project', workingDir: '/tmp/checkout', useWorktree: true },
  { projectDir: null, workingDir: '/tmp/checkout', useWorktree: false },
  { projectDir: null, workingDir: '/tmp/checkout', useWorktree: true },
  { projectDir: null, workingDir: undefined, useWorktree: false },
])('preserves resolved membership during creation ($projectDir, cwd=$workingDir, worktree=$useWorktree)', async ({ projectDir, workingDir, useWorktree }) => {
  const executionDir = useWorktree ? '/repo/.cindy-worktrees/child' : workingDir ?? '/managed/dialogues/new-child';
  const workspaceKind = projectDir === null ? 'dialogue' : 'project';
  const row = { id: 'new-child', permissionMode: 'auto', planModeEnabled: false, workingDir: executionDir, workspaceKind };
  const open = vi.fn(async (_input: unknown, create: (row: object, guard: () => Promise<void>) => Promise<unknown>) =>
    ({ row, value: await create(row, async () => {}) }));
  const h = botTaskDispatchHarness({ 'new-child': row }, {}, {
    openSession: open,
    validateHandoffWorkingDir: async (dir: string) => ({ ok: true, dir }),
    broadcastSessionCreated: vi.fn(),
    worktreeManager: {},
    resolveFreshSourceBranch: vi.fn(),
    prepareHandoffWorktree: async () => ({ ok: true, sessionId: 'new-child', meta: { path: executionDir, baseRepo: '/repo' } }),
  });
  const result = await h.sendToSessionInternal({ dispatcherSessionId: 'source', message: 'Work',
    projectDir, workingDir, useWorktree, forceQueue: true });
  expect(result).toMatchObject({ ok: true, projectDir, workingDir: executionDir, workspaceKind });
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ body: expect.objectContaining({
    projectDir, workingDir: workingDir === undefined ? '' : executionDir, workspaceKind,
  }) }), expect.any(Function));
  expect(h.bootstrapped[0]).toMatchObject({ projectDir, workingDir: executionDir });
});

// 2026-11-28 multi-computer retrospective: a project whose work branch is not the default one had
// every new task start from the default branch, and the receipt named neither the base nor the
// provider computer. This runs the production create closure: the tool test mocks the host, and
// no other case sends a base through it. Minimal input: one create per outcome. Unit tier.
it.each([
  { label: 'explicit base', params: { useWorktree: true, baseRef: ' origin/release/2.x ' }, ok: true },
  { label: 'default base', params: { useWorktree: true }, ok: true },
  { label: 'base without a worktree', params: { baseRef: 'release/2.x' }, ok: false },
  { label: 'malformed base', params: { useWorktree: true, baseRef: '--upload-pack=evil' }, ok: false },
  { label: 'unresolvable base', params: { useWorktree: true, baseRef: 'origin/gone' }, ok: false },
])('creates a local task worktree from the requested base and reports what took effect: $label', async ({ label, params, ok }) => {
  const prepare = vi.fn(async (_deps: unknown, _dispatcher: unknown, _dir: unknown, options?: { sourceRef?: string }) =>
    options?.sourceRef === 'origin/gone'
      ? { ok: false as const, message: 'no such ref' }
      : { ok: true as const, sessionId: 'new-child', staleBaseReason: options?.sourceRef ? 'fetch-failed' : undefined,
        meta: { path: '/repo/.cindy-worktrees/child', baseRepo: options?.sourceRef ? tmpdir() : '/repo',
          sourceBranch: options?.sourceRef ? `refs/remotes/${options.sourceRef}` : 'refs/remotes/origin/main' } });
  const open = vi.fn(async (input: { body: Record<string, unknown> }, create: (row: object, guard: () => Promise<void>) => Promise<unknown>) => {
    const row = { ...input.body, id: 'new-child', workspaceKind: 'project' };
    return { row, value: await create(row, async () => {}) };
  });
  const h = botTaskDispatchHarness({}, {}, {
    openSession: open, broadcastSessionCreated: vi.fn(), worktreeManager: {}, resolveFreshSourceBranch: vi.fn(),
    prepareHandoffWorktree: prepare,
  });
  const result = await h.sendToSessionInternal({ dispatcherSessionId: 'source', message: 'Work', forceQueue: true, ...params });
  if (!ok) {
    expect(result).toMatchObject({ ok: false, errorCode: label === 'unresolvable base' ? 'WORKTREE_UNAVAILABLE' : 'INVALID_ARGS' });
    if (label === 'unresolvable base') expect((result as { message: string }).message).toContain('base_ref "origin/gone"');
    else expect(prepare).not.toHaveBeenCalled();
    // Nothing is created for a refused base, and it never falls back to the default branch.
    expect(prepare).toHaveBeenCalledTimes(label === 'unresolvable base' ? 1 : 0);
    expect(open).not.toHaveBeenCalled();
    return;
  }
  const explicit = label === 'explicit base';
  expect(prepare.mock.calls[0]?.[3]).toEqual(explicit ? { sourceRef: 'origin/release/2.x' } : undefined);
  expect(result).toMatchObject({ ok: true, wakeKind: 'created', worktreePath: '/repo/.cindy-worktrees/child',
    worktreeBaseRef: explicit ? 'refs/remotes/origin/release/2.x' : 'refs/remotes/origin/main',
    // The source task runs on this computer's own provider, so the new task does too.
    providerDeviceId: null });
  expect((result as { worktreeBaseStaleReason?: string }).worktreeBaseStaleReason).toBe(explicit ? 'fetch-failed' : undefined);
  expect((result as { worktreeTemporaryLocation?: true }).worktreeTemporaryLocation).toBe(explicit ? true : undefined);
  expect(result).not.toHaveProperty('providerDeviceInherited');
});

// 2026-11-27: real sendToSessionInternal create closure with plugin engine (agentKind="acp").
// Validates before worktree creation and passes acp + providerId + model + effort into openSession/bootstrapSession.
it('creates a plugin-engine standalone task through sendToSessionInternal and rejects invalid config before worktree allocation', async () => {
  const providerId = 'acp-plugin:antigravity:antigravity';
  const engine = {
    key: 'antigravity:antigravity',
    providerId,
    ghostId: 'antigravity',
    harnessId: 'antigravity',
    name: 'Antigravity',
    availability: { state: 'available' },
    models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }],
    permissionModes: [{ id: 'default', displayName: 'Default' }, { id: 'bypassPermissions', displayName: 'Full access' }],
    defaultPermissionMode: 'default',
  };
  const prepareWorktree = vi.fn(async () => ({ ok: true, sessionId: 'acp-child', meta: { path: '/repo/.cindy-worktrees/acp-child', baseRepo: '/repo' } }));
  const open = vi.fn(async (input: { id?: string; body: Record<string, unknown> }, create: (row: object, guard: () => Promise<void>) => Promise<unknown>) => {
    const row = { ...input.body, id: input.id ?? 'acp-child', workspaceKind: 'project', workingDir: input.body.workingDir ?? '/tmp/fixture/source' };
    return { row, value: await create(row, async () => {}) };
  });
  const h = botTaskDispatchHarness({}, {}, {
    listPluginEngineViews: () => [engine],
    openSession: open,
    broadcastSessionCreated: vi.fn(),
    worktreeManager: {},
    resolveFreshSourceBranch: vi.fn(),
    prepareHandoffWorktree: prepareWorktree,
  });

  // Invalid effort must fail BEFORE allocating a worktree or calling openSession.
  const rejected = await h.sendToSessionInternal({
    dispatcherSessionId: 'source',
    message: 'Fix bug',
    useWorktree: true,
    execution: { agentKind: 'acp', providerId, model: 'gemini-4-neon', effort: 'ultra' },
  });
  expect(rejected).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  expect(prepareWorktree).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();

  const created = await h.sendToSessionInternal({
    dispatcherSessionId: 'source',
    message: 'Fix mobile QA ordering',
    execution: { agentKind: 'acp', providerId, model: 'gemini-4-neon', effort: 'xhigh' },
  });
  expect(created).toMatchObject({
    ok: true,
    wakeKind: 'created',
    agentKind: 'acp',
    providerId,
    model: 'gemini-4-neon',
    effort: 'xhigh',
    fastMode: false,
  });
  expect(open).toHaveBeenCalledWith(expect.objectContaining({
    body: expect.objectContaining({
      agentKind: 'acp',
      providerId,
      model: 'gemini-4-neon',
      effort: 'xhigh',
      fastMode: false,
    }),
  }), expect.any(Function));
  expect(h.bootstrapped[0]).toMatchObject({
    agentKind: 'acp',
    providerId,
    model: 'gemini-4-neon',
    effort: 'xhigh',
    fastMode: false,
  });
});

// Existing cold-start tests omitted the receipt. Execute the actual production dispatch closure
// for both idle branches; guard tier because register.ts has no separately exported entry.
describe('idle forwarded request authorization', () => {
  // Guard, 0.1.157 incident: run the actual Desktop send closure up to the
  // coordinator's terminal and group handoff boundary. The mock-receipt tests
  // below could not see Orca roles being rejected by the real coordinator.
  it.each((['send_to_session', 'plugin'] as const).flatMap(source => [
    ...([undefined, 'lead', 'worker'] as const).flatMap(role =>
      [false, true].map(forceQueue => ({ source, role, forceQueue, engine: 'claude-code' as const, grouped: true }))),
    ...(['lead', 'worker'] as const).map(role => ({ source, role, forceQueue: false, engine: 'codex' as const, grouped: true })),
    { source, role: 'lead' as const, forceQueue: false, engine: 'codex' as const, grouped: false },
  ]))('routes $source quota to its group (role=$role, queued=$forceQueue, engine=$engine, grouped=$grouped)', async (
    { source, role, forceQueue, engine, grouped },
  ) => {
    const id = 'recipient';
    const text = 'Follow up on the open change';
    const origin = { kind: 'session', senderSessionId: 'sender', displayText: text } as const;
    const sourcePlugin = { pluginId: 'github', name: 'GitHub' };
    const runtime = {
      id, instanceId: 'recipient-runtime', agentKind: engine, getTurnGeneration: () => 1,
      getStatus: () => 'active', isTurnRunning: () => false,
      stablePermissionModeState: { mode: 'auto', generation: 0 },
      stablePlanModeState: { enabled: false, generation: 0 },
    };
    const persist = vi.fn<AgentInputCoordinatorDeps['createUserMessage']>(async () => ({}) as Awaited<ReturnType<AgentInputCoordinatorDeps['createUserMessage']>>);
    const sent = Promise.withResolvers<void>();
    const dispatch = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async (sid, _message, _createOpts, opts) => {
      opts.onVendorTurnReserved?.(1);
      const write = opts.persistUserMessage!;
      await persistQueued(sid, write);
      return { kind: 'session-dispatch', source: 'test', dispatched: true };
    });
    async function persistQueued(sid: string, write: NonNullable<Parameters<typeof dispatch>[3]['persistUserMessage']>) {
      write.onPersisting?.();
      await persist(sid, { clientId: write.clientId, role: 'user', content: write.content });
      await write.onPersisted?.();
    }
    const group = vi.fn();
    const coordinator = new AgentInputCoordinator({
      sendToAgent: dispatch, steerToAgent: async () => {}, abortSession: async () => {},
      createUserMessage: persist, touchUserSend: async () => {}, emitProjection: () => {},
      onDispatchedUserTurn: () => sent.resolve(),
      isTurnRunning: () => false, hasPendingInteraction: () => false,
      getAgentKind: () => engine, getSdkSessionId: async () => 'native',
      getTurnGeneration: runtime.getTurnGeneration, getTurnSessionIdentity: () => directRuntime,
      providerGroupSwitchCandidate: (_sid, signals) => grouped ? providerGroupSwitchCause(signals, 'run') : null,
      onUsageLimitedTurnError: group,
    });
    const buildItem = async (input: Pick<AgentInputQueuedMessage, 'clientId' | 'origin' | 'sourcePlugin' | 'autoReviewUserText'>
      & { message: string }): Promise<AgentInputQueuedMessage> => ({
      clientId: input.clientId, text: input.message, persistedContent: input.message,
      model: 'claude-fixture', effort: '', workingDir: '/fixture', permissionMode: 'auto',
      createOpts: { agentKind: 'claude-code', model: 'claude-fixture', workingDir: '/fixture', orcaRole: role },
      chatMessage: { clientId: input.clientId, role: 'user', content: input.message, createdAt: '2026-12-04T00:00:00Z' },
      origin: input.origin, sourcePlugin: input.sourcePlugin, autoReviewUserText: input.autoReviewUserText,
    });
    const row = { id, orcaRole: role, permissionMode: 'auto', planModeEnabled: false };
    // A legacy Codex start can emit an error after resolving successfully.
    // Model only that provider boundary; the send receipt comes from production dispatch.
    const directRuntime = grouped ? runtime : {
      ...runtime,
      async send(_message: unknown, opts: SendOptions & { onAccepted?: () => Promise<void>; onDispatching?: () => void }) {
        await opts.onAccepted?.();
        opts.onDispatching?.();
        if (opts.throwOnStartFailure) throw new Error('turn/start failed: HTTP 429: rate limit exceeded');
        return { accepted: true };
      },
    };
    const h = botTaskDispatchHarness({ [id]: row }, { [id]: directRuntime }, {
      inputCoordinator: coordinator, assertDesktopSendDispatched, buildSessionControlInputItem: buildItem,
      persistUserTurnMessage: persist,
      sessionQueueOriginForDispatcher: () => source === 'plugin' ? undefined : origin,
      enqueueSendToSessionMessage: async (input: Parameters<typeof buildItem>[0]) => coordinator.enqueue(id, await buildItem(input)),
    });
    const receipt = source === 'plugin' && !forceQueue
      ? await createGhostAgentTurnRunner({
          readSessionMeta: async () => ({ ...runtime, agentDeviceId: 'member-a' }), admitLocalSession: async () => {},
          readPluginName: () => sourcePlugin.name, send: h.sendToSessionInternal, readLatestAssistant: async () => undefined,
          forkSessionAtMessage: async () => { throw new Error('unexpected fork'); }, broadcastSessionCreated: () => {},
        })({ ghostId: sourcePlugin.pluginId, ghostVersion: '1', sourceSessionId: id, mode: 'continue', prompt: text, persistedContent: text })
      : await h.sendToSessionInternal({ targetSessionId: id, message: text, forceQueue,
          ...(source === 'plugin' ? { sourcePlugin } : { dispatcherSessionId: 'sender', autoReviewUserText: { kind: 'agent-request' } }) });
    expect(receipt).toMatchObject({ ok: true });
    if (forceQueue) await sent.promise;
    if (grouped) expect(h.sentTo.length + dispatch.mock.calls.length).toBe(1);
    expect(persist).toHaveBeenCalledOnce();
    coordinator.onTurnEvent(id, 'error', 'Weekly usage limit reached', { sdkError: 'rate_limit' },
      { sessionInstanceId: runtime.instanceId, sessionTurnGeneration: 1 });
    if (engine === 'codex') {
      expect(group).not.toHaveBeenCalled();
      expect(coordinator.getProjection(id)).toMatchObject({ error: 'Weekly usage limit reached', recovery: null });
      expect(coordinator.getProjection(id).autoResumePending).toBeFalsy();
      expect(dispatch).not.toHaveBeenCalled();
    } else {
      expect(group).toHaveBeenCalledOnce();
      expect(coordinator.getProjection(id).autoResumePending?.groupSwitchPending?.cause).toBe('usage-limit');
    }
    coordinator.onSessionClosed(id);
  });

  // #13900, guard: exercise both real direct dispatch closures. A coordinator-only
  // test cannot detect a missing receipt at the new-task or idle send boundary.
  it.each([
    ['created', 'accepted'], ['already-active', 'accepted'], ['already-active', 'rejected'],
  ] as const)('retains quota recovery only for dispatched input (%s, %s)', async (wakeKind, outcome) => {
    const id = 'child';
    const row = { id, permissionMode: 'auto', planModeEnabled: false };
    const origin = { kind: 'session', senderSessionId: 'parent', displayText: 'inspect fixtures' };
    const userText = { kind: 'agent-request' };
    const runtime = { id, agentKind: 'codex', getTurnGeneration: () => 4, isTurnRunning: () => false,
      getStatus: () => 'active', stablePermissionModeState: { mode: 'auto' }, stablePlanModeState: { enabled: false } };
    if (outcome === 'rejected') {
      Object.assign(runtime, {
        agentKind: 'pi',
        hasRecyclableProjectResourceDrift: () => false,
        send: async (_message: unknown, opts: SessionSendOptions) => {
          await opts.onAccepted?.();
          opts.onDispatching?.();
          return { accepted: false, reason: 'provider-rejected-before-dispatch',
            diagnostic: 'pi-retry-history-unavailable', upstreamStatus: 503 };
        },
      });
    }
    const events: string[] = [];
    const revoke = vi.fn(() => { events.push('revoke'); });
    const capture = vi.fn(() => { events.push('dispatch'); return revoke; });
    const h = botTaskDispatchHarness({ child: row }, { child: runtime }, {
      assertDesktopSendDispatched,
      openSession: async () => ({ row, value: { session: runtime } }),
      getSessionRowSnapshotStrict: async () => row,
      broadcastSessionCreated: () => {},
      sessionQueueOriginForDispatcher: () => origin,
      inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => false,
        getInputAbortSignal: () => new AbortController().signal, rememberDirectSessionInput: capture },
      persistUserTurnMessage: async () => { events.push('persist'); },
      buildSessionControlInputItem: async (input: object) => ({ ...input, createOpts: {} }),
    });
    const result = await h.sendToSessionInternal({ message: 'inspect fixtures', autoReviewUserText: userText,
      ...(wakeKind === 'created' ? { createDefaults: { agentKind: 'codex', model: 'fixture',
        workingDir: '/tmp/fixture', permissionMode: 'auto' } } : { targetSessionId: id }),
    });
    if (outcome === 'rejected') {
      expect(result).toMatchObject({ ok: false, errorCode: 'INTERNAL',
        message: expect.stringMatching(/\[PI_RETRY_HISTORY_UNAVAILABLE\].*status 503/) });
      expect(events).toEqual(['persist', 'dispatch', 'revoke']);
      expect(h.touchSessionActivityInDb).not.toHaveBeenCalled();
      expect(h.ackSessionTurnEndedDurable).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ ok: true, wakeKind });
      expect(events).toEqual(['persist', 'dispatch']);
    }
    expect(capture).toHaveBeenCalledWith(runtime, 4, expect.objectContaining({
      origin, autoReviewUserText: userText, targetSessionId: id, message: 'inspect fixtures',
    }), expect.any(AbortSignal), { permissionMode: 'auto', planMode: false });
  });

  // 测试价值：验证 send_to_session 空闲直投在构造 recoveryItem 时给 createOpts 写入 modelGroupInputs 标记，
  // 从而在首次过载/限额失败时触发智能路由接替；依据 model-groups.md §4.7 与 #14052 实机排查；此前仅 queued sendToAgentAccepted
  // 写该标记；生产入口 sendToSessionInternal + tagDirectSessionModelGroupInput；最小失败输入为带智能路由绑定的直投会话；tier: guard。
  it('tags Smart Routing modelGroupInputs on direct send_to_session recovery items', async () => {
    const id = 'routed-direct-child';
    const row = { id, source: 'user', agentKind: 'codex', model: 'gpt-6', providerId: 'openai',
      permissionMode: 'auto', planModeEnabled: false };
    const runtime = {
      id, agentKind: 'codex', remoteHostId: null, isTurnRunning: () => false, getStatus: () => 'active',
      getTurnGeneration: () => 2,
      stablePermissionModeState: { mode: 'auto', generation: 0 },
      stablePlanModeState: { enabled: false, generation: 0 },
    };
    const modelGroupInputs = new WeakMap<object, 'enabled' | 'disabled'>();
    const tagStart = registerSource.indexOf('  async function tagDirectSessionModelGroupInput(');
    const tagEnd = registerSource.indexOf('\n  // The coordinator and the stable-session lookup', tagStart);
    expect(tagStart).toBeGreaterThanOrEqual(0);
    expect(tagEnd).toBeGreaterThan(tagStart);
    let autoSwitch = true;
    let binding: { selection: { id: string } } | null = { selection: { id: 'auto:openai' } };
    const readModeStart = registerSource.indexOf('  async function isModelGroupAutoSwitchEnabledForSelection(');
    const readModeEnd = registerSource.indexOf('  async function activeModelGroupBinding(', readModeStart);
    expect(readModeStart).toBeGreaterThanOrEqual(0);
    expect(readModeEnd).toBeGreaterThan(readModeStart);
    let routeLoaded = false;
    const refresh = vi.fn(async () => { routeLoaded = true; });
    const compiledTag = ts.transpileModule(
      `${registerSource.slice(readModeStart, readModeEnd)}
       ${registerSource.slice(tagStart, tagEnd)}
       return tagDirectSessionModelGroupInput;`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText;
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const tagDirectSessionModelGroupInput = new Function(
      'getSessionRowSnapshot', 'isModelGroupRecoverySource', 'activeModelGroupBinding',
      'modelGroupInputs', 'modelGroupAutoSwitchFor', 'readModelGroupsConfigForSelected',
      'findModelGroupRoute', 'refreshAutoModelGroupRoutes', compiledTag,
    )(
      async () => row,
      (source: string | null | undefined) => source !== 'review',
      async () => binding,
      modelGroupInputs,
      (config: { routeLoaded: boolean }) => config.routeLoaded && autoSwitch,
      () => ({ routeLoaded }),
      (config: { routeLoaded: boolean }) => config.routeLoaded,
      refresh,
    ) as (sessionId: string, createOpts: object) => Promise<void>;

    const captured: Array<{ createOpts: object }> = [];
    const origin = { kind: 'session', senderSessionId: 'source', displayText: 'follow up' };
    const h = botTaskDispatchHarness({ [id]: row }, { [id]: runtime }, {
      assertDesktopSendDispatched,
      sessionQueueOriginForDispatcher: () => origin,
      inputCoordinator: {
        ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => false,
        getInputAbortSignal: () => new AbortController().signal,
        rememberDirectSessionInput: (_runtime: object, _gen: number, item: { createOpts: object }) => {
          captured.push(item);
          return () => {};
        },
      },
      persistUserTurnMessage: async () => {},
      buildSessionControlInputItem: async (input: object) => ({ ...input, createOpts: { model: 'gpt-6' } }),
      tagDirectSessionModelGroupInput,
    });
    await h.sendToSessionInternal({
      targetSessionId: id, message: 'follow up', autoReviewUserText: { kind: 'agent-request' },
    });
    expect(captured).toHaveLength(1);
    expect(modelGroupInputs.get(captured[0].createOpts)).toBe('enabled');
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ waitRemote: true });

    // 测试价值：验证脚本/定时能力无 dispatcherSessionId 直投新建任务（queuedOrigin=undefined + agent-request）
    // 同样注册 directSessionRecovery 并打上智能路由标记，过载时能自动切换且横幅带重试；
    // 此前 directSource 仅放行 queuedOrigin.kind==='session'，导致脚本创建的新任务过载后既不自动切换也无重试；
    // 生产入口 sendToSessionInternal + tagDirectSessionModelGroupInput；最小失败输入为无 origin 的 createDefaults 直投；tier: unit。
    const scriptCaptured: Array<{ createOpts: object }> = [];
    const scriptRow = { id: 'script-child', source: 'desktop', agentKind: 'codex', model: 'gpt-6', providerId: 'openai',
      permissionMode: 'auto', planModeEnabled: false };
    const scriptRuntime = { ...runtime, id: 'script-child', send: vi.fn(async (_m: unknown, o?: { onAccepted?: () => Promise<void>; onDispatching?: () => void }) => {
      await o?.onAccepted?.(); o?.onDispatching?.(); return { accepted: true };
    }) };
    const scriptHarness = botTaskDispatchHarness({ 'script-child': scriptRow }, { 'script-child': scriptRuntime }, {
      assertDesktopSendDispatched,
      openSession: async () => ({ row: scriptRow, value: { session: scriptRuntime } }),
      getSessionRowSnapshotStrict: async () => scriptRow,
      broadcastSessionCreated: () => {},
      sessionQueueOriginForDispatcher: () => undefined,
      inputCoordinator: {
        ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => false,
        getInputAbortSignal: () => new AbortController().signal,
        rememberDirectSessionInput: (_runtime: object, _gen: number, item: { createOpts: object }) => {
          scriptCaptured.push(item);
          return () => {};
        },
      },
      persistUserTurnMessage: async () => {},
      buildSessionControlInputItem: async (input: object) => ({ ...input, createOpts: { model: 'gpt-6' } }),
      tagDirectSessionModelGroupInput,
    });
    await scriptHarness.sendToSessionInternal({
      message: 'merge PR #662',
      autoReviewUserText: { kind: 'agent-request' },
      createDefaults: { agentKind: 'codex', model: 'gpt-6', workingDir: '/tmp/fixture', permissionMode: 'auto' },
    });
    expect(scriptCaptured).toHaveLength(1);
    expect(modelGroupInputs.get(scriptCaptured[0].createOpts)).toBe('enabled');

    autoSwitch = false;
    await tagDirectSessionModelGroupInput(id, captured[0].createOpts);
    expect(modelGroupInputs.get(captured[0].createOpts)).toBe('disabled');

    binding = null;
    await tagDirectSessionModelGroupInput(id, captured[0].createOpts);
    expect(modelGroupInputs.has(captured[0].createOpts)).toBe(false);
  });

  // 测试价值：验证 createDefaults 路径（脚本自动化 sessions.dispatch）在携带 modelGroup 与无 runId 的
  // scheduler origin 时按智能路由选路、绑定持续托管、写消息 origin 并在首轮直发挂 recoveryItem 以支持
  // 首轮过载/限额故障接替；依据 model-groups.md §6.3 与 2026-12-02 实机问题；生产入口 sendToSessionInternal；
  // 最小失败输入为带 createDefaults + modelGroup + scheduler origin 的新建请求；tier: guard。
  it('routes createDefaults sessions through modelGroup and preserves scheduler origin with direct recovery', async () => {
    const origin = { kind: 'scheduler', scheduleId: 'sched-xdt', scheduleName: 'XDT PR 自动审核' };
    const openedBodies: Array<Record<string, unknown>> = [];
    const bootstrappedOpts: Array<Record<string, unknown>> = [];
    const persistedMeta: Array<Record<string, unknown>> = [];
    const pinned: Array<[string, string, string | undefined]> = [];
    const capturedRecovery: Array<{ origin?: unknown; createOpts: object }> = [];
    const taggedSessions: string[] = [];

    const prepare = vi.fn(async () => ({
      token: 'mg-token-1',
      route: {
        agentKind: 'cc',
        model: 'claude-sonnet-5-5',
        providerId: 'anthropic',
        effort: 'xhigh',
        fastMode: false,
        agentDeviceId: null,
        accountId: 'acct-1',
      },
    }));

    const directSendOpts: Array<Record<string, unknown>> = [];
    const runtime = {
      id: 'script-child', agentKind: 'claude-code', remoteHostId: null,
      isTurnRunning: () => false, getStatus: () => 'active', getTurnGeneration: () => 1,
      stablePermissionModeState: { mode: 'bypassPermissions', generation: 0 },
      stablePlanModeState: { enabled: false, generation: 0 },
      send: async (_msg: unknown, opts: { onAccepted?: () => Promise<void>; onDispatching?: () => void } & Record<string, unknown>) => {
        directSendOpts.push(opts);
        await opts.onAccepted?.();
        opts.onDispatching?.();
        return { accepted: true };
      },
    };

    const h = botTaskDispatchHarness({}, {}, {
      assertDesktopSendDispatched,
      modelGroupSessionStart: { prepare },
      pinRoutedLocalSource: async (sessionId: string, providerId: string, accountId?: string) => {
        pinned.push([sessionId, providerId, accountId]);
      },
      sessionQueueOriginForDispatcher: (input: { explicitOrigin?: unknown }) => input.explicitOrigin,
      openSession: async (input: { body: Record<string, unknown> }, create: (row: Record<string, unknown>, guard: () => Promise<void>) => Promise<unknown>) => {
        openedBodies.push(input.body);
        const row = { id: 'script-child', ...input.body };
        return { row, value: await create(row, async () => {}) };
      },
      bootstrapSession: async (opts: Record<string, unknown>) => {
        bootstrappedOpts.push(opts);
        return { session: runtime };
      },
      persistUserTurnMessage: async (_sid: string, msg: { agentMeta?: Record<string, unknown> }) => {
        if (msg.agentMeta) persistedMeta.push(msg.agentMeta);
      },
      broadcastSessionCreated: () => {},
      inputCoordinator: {
        ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => false,
        getInputAbortSignal: () => new AbortController().signal,
        rememberDirectSessionInput: (_rt: object, _gen: number, item: { origin?: unknown; createOpts: object }) => {
          capturedRecovery.push(item);
          return () => {};
        },
      },
      buildSessionControlInputItem: async (input: object) => ({ ...input, createOpts: {} }),
      tagDirectSessionModelGroupInput: async (sessionId: string) => { taggedSessions.push(sessionId); },
    });

    const res = await h.sendToSessionInternal({
      message: 'check PR #662',
      title: 'XDT PR #662 合入收尾',
      origin,
      modelGroup: 'group-worker',
      autoReviewUserText: { kind: 'agent-request' },
      createDefaults: {
        agentKind: 'codex',
        model: '',
        providerId: null,
        workingDir: '/tmp/xdt-ops',
        workspaceKind: 'project',
        projectDir: '/tmp/xdt',
        permissionMode: 'bypassPermissions',
        modelGroupLocalOnly: true,
      },
    });

    expect(res).toMatchObject({
      ok: true,
      targetSessionId: 'script-child',
      agentKind: 'claude-code',
      wakeKind: 'created',
      modelGroup: 'group-worker',
    });
    expect(prepare).toHaveBeenCalledWith('group-worker', {
      keptModelName: 'codex',
      scheduled: true,
      localOnly: true,
    });
    expect(openedBodies[0]).toMatchObject({
      agentKind: 'cc',
      model: 'claude-sonnet-5-5',
      providerId: 'anthropic',
      effort: 'xhigh',
    });
    expect(bootstrappedOpts[0]).toMatchObject({ modelGroupStart: 'mg-token-1' });
    expect(pinned).toEqual([['script-child', 'anthropic', 'acct-1']]);
    expect(persistedMeta[0]).toMatchObject({ origin });
    expect(directSendOpts[0]).toMatchObject({ origin });
    expect(capturedRecovery).toHaveLength(1);
    expect(capturedRecovery[0]?.origin).toEqual(origin);
    expect(taggedSessions).toEqual(['script-child']);

    // When modelGroup has no available candidate and createDefaults has no fallback model, fail closed.
    prepare.mockResolvedValueOnce({ token: 'mg-token-empty' } as never);
    const unavailable = await h.sendToSessionInternal({
      message: 'check PR #663',
      origin,
      modelGroup: 'group-worker',
      autoReviewUserText: { kind: 'agent-request' },
      createDefaults: {
        agentKind: 'codex',
        model: '',
        providerId: null,
        workingDir: '/tmp/xdt-ops',
        permissionMode: 'bypassPermissions',
      },
    });
    expect(unavailable).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });
  });

  // 2026-10-27 / unit: a new recipient must accept the same durable provenance as
  // an existing one; direct send previously left its next handoff without a source.
  it('queues the first verified request of a newly created task', async () => {
    const broadcast = vi.fn();
    const refineTitle = vi.fn();
    const row = { id: 'new-child', permissionMode: 'auto', planModeEnabled: false };
    const events: string[] = [];
    const beforeLocalTaskDispatch = vi.fn(async () => {
      await Promise.resolve();
      events.push('linked');
    });
    const enqueue = vi.fn(async (input: { onAccepted?: () => Promise<void> }) => {
      events.push('queued');
      await input.onAccepted?.();
    });
    const h = botTaskDispatchHarness({ 'new-child': row }, {}, {
      openSession: async (_input: unknown, create: (row: object, guard: () => Promise<void>) => Promise<unknown>) =>
        ({ row, value: await create(row, async () => {}) }),
      enqueueSendToSessionMessage: enqueue,
      broadcastSessionCreated: broadcast,
      refineCreatedTaskTitle: refineTitle,
    });
    const receipt = { kind: 'agent-request', request: {
      userText: 'Inspect fixtures', sessionId: 'owner', clientId: 'u1', ownerVerified: true } };
    expect(await h.sendToSessionInternal({ message: 'envelope', autoReviewUserText: receipt, beforeLocalTaskDispatch,
      createDefaults: { agentKind: 'codex', model: 'fixture', workingDir: '/tmp/fixture', permissionMode: 'auto' },
    })).toMatchObject({ ok: true, targetSessionId: 'new-child', wakeKind: 'created' });
    expect(beforeLocalTaskDispatch).toHaveBeenCalledExactlyOnceWith('new-child');
    expect(events).toEqual(['linked', 'queued']);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ targetSessionId: 'new-child', autoReviewUserText: receipt }));
    expect(refineTitle).toHaveBeenCalledExactlyOnceWith('new-child', 'envelope', { initialTitle: 'envelope' });
    expect(h.sendOptions).toHaveLength(0);
    expect(broadcast).toHaveBeenCalledWith('new-child');
    expect(broadcast).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['live', 'agent-request'], ['resumed', 'agent-request'],
    ['live', 'delegated-continuation'], ['resumed', 'delegated-continuation'],
  ] as const)('%s dispatch distinguishes %s from an authorization continuation', async (path, kind) => {
    const live: Record<string, object> = path === 'live' ? { child: {
      id: 'child', agentKind: 'claude-code', remoteHostId: null,
      isTurnRunning: () => false, getStatus: () => 'active',
    } } : {};
    const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } }, live);
    const result = await h.delegationDispatch({
      targetSessionId: 'child', message: 'Inspect only.', clientId: 'forwarded-inspection',
      autoReviewUserText: { kind, request: { userText: 'Inspect only.', sessionId: 'source', clientId: 'new-owner-input' } },
    });
    expect(result).toMatchObject({ ok: true, wakeKind: path === 'live' ? 'already-active' : 'resumed' });
    expect(h.sendOptions).toHaveLength(1);
    const opts = h.sendOptions[0];
    expect(opts[AUTO_REVIEW_SOURCE_CONTENT]).toBe('');
    if (kind === 'agent-request') {
      expect(opts[AUTO_REVIEW_USER_INTENT]).toBe('');
      expect(opts[AUTO_REVIEW_DELEGATED_CONTINUATION]).toBeUndefined();
      expect(h.readAutoReviewHistory).not.toHaveBeenCalled();
    } else {
      expect(opts[AUTO_REVIEW_USER_INTENT]).toContain('You may deploy.');
      expect(opts[AUTO_REVIEW_DELEGATED_CONTINUATION]).toBe(true);
      expect(h.readAutoReviewHistory).toHaveBeenCalledWith('child');
    }
  });

  // Incident 2026-10-23: the owner's relayed "可以提交 pr" reached the task with an empty
  // review intent. A relay the sending host verified carries exactly the owner's words.
  it.each(['live', 'resumed'] as const)('%s dispatch keeps a verified owner relay on the durable input path', async path => {
    const live: Record<string, object> = path === 'live' ? { child: {
      id: 'child', agentKind: 'claude-code', remoteHostId: null,
      isTurnRunning: () => false, getStatus: () => 'active',
    } } : {};
    const h = botTaskDispatchHarness({ child: { permissionMode: 'auto', planModeEnabled: false } }, live);
    await h.delegationDispatch({
      targetSessionId: 'child', message: 'envelope', clientId: 'verified-relay',
      autoReviewUserText: { kind: 'agent-request', request: {
        userText: 'Submit the PR.', sessionId: 'source', clientId: 'owner-input', ownerVerified: true } },
    });
    expect(h.scope.enqueueSendToSessionMessage).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: 'child', autoReviewUserText: { kind: 'agent-request', request: {
        userText: 'Submit the PR.', sessionId: 'source', clientId: 'owner-input', ownerVerified: true } },
    }));
    expect(h.sendOptions).toHaveLength(0);
    expect(h.readAutoReviewHistory).not.toHaveBeenCalled();
  });

  // 2026-12-01 回归：send_to_session 新建任务未覆盖路由时须继承来源任务的本机模型组，
  // 显式传 modelGroup 时按模型组选路并钉住本机账号槽位，无可用来源时 fail-closed 返回 PROVIDER_ROUTE_UNAVAILABLE。
  // 生产入口：sendToSessionInternal create 分支；最小输入：带活跃模型组绑定的 dispatcher；tier: guard。
  it('inherits dispatcher local model group on send_to_session create and fails closed when explicit modelGroup is unavailable', async () => {
    const parentRow = {
      id: 'parent-1',
      title: 'Parent',
      agentKind: 'codex',
      model: 'gpt-6',
      providerId: 'openai',
      effort: 'medium',
      fastMode: false,
      permissionMode: 'auto',
      planModeEnabled: false,
    };
    const childRow = {
      id: 'child-mg',
      workspaceKind: 'project',
      workingDir: '/tmp/fixture/parent-1',
      model: 'gpt-6',
      effort: 'high',
      fastMode: false,
      providerId: 'openai',
      agentDeviceId: null,
      permissionMode: 'auto',
      planModeEnabled: false,
    };
    const dbChain = {
      from: () => dbChain,
      innerJoin: () => dbChain,
      where: () => dbChain,
      limit: async () => [parentRow],
    };
    const prepare = vi.fn(async (groupId: string) => groupId === 'empty-group'
      ? { token: 'mg-unavailable-token' }
      : {
          token: 'mg-start-token',
          route: {
            agentKind: 'codex' as const,
            model: 'gpt-6',
            providerId: 'openai',
            accountId: 'second',
            effort: 'medium',
            agentDeviceId: null,
          },
        });
    const prepareHandoffWorktree = vi.fn(async () => ({ ok: false, message: 'worktree fixture' }));
    const pinRoutedLocalSource = vi.fn(async () => undefined);
    const markModelGroupSessionTaskEffort = vi.fn();
    const h = botTaskDispatchHarness({ 'parent-1': parentRow, 'child-mg': childRow }, {}, {
      getDbClient: () => ({ drizzle: { select: () => dbChain, update: () => ({ set: () => ({ where: async () => undefined }) }) } }),
      activeModelGroupBinding: vi.fn(async () => ({
        selection: { type: 'route' as const, id: 'frontline' },
        pickedKey: 'codex\u0000openai\u0000gpt-6',
        at: 1,
      })),
      maker: {
        getSession: () => undefined,
        getSessionMeta: async () => ({
          id: 'parent-1', agentKind: 'claude-code', model: 'claude-opus-fixture',
          workDir: '/tmp/fixture/parent-1', workspaceKind: 'project',
        }),
        getCapabilities: () => ({ availableModels: [{ id: 'gpt-6', efforts: ['medium', 'high'] }] }),
      },
      readClaudeApiKey: () => 'fixture-key',
      getProviderRoutingContext: async () => ({
        availability: { codex: [{ id: 'openai', name: 'OpenAI', models: ['gpt-6'], fastModels: [] }] },
        resolveDefaultProviderIdForModel: () => 'openai',
      }),
      worktreeManager: {}, resolveFreshSourceBranch: vi.fn(), prepareHandoffWorktree,
      modelGroupSessionStart: { prepare, attach: vi.fn(), dispatched: vi.fn() },
      pinRoutedLocalSource,
      markModelGroupSessionTaskEffort,
      openSession: async (_input: unknown, create: (row: object, guard: () => Promise<void>) => Promise<unknown>) =>
        ({ row: childRow, value: await create(childRow, async () => {}) }),
      broadcastSessionCreated: vi.fn(),
      refineCreatedTaskTitle: vi.fn(),
      persistUserTurnMessage: vi.fn(async () => undefined),
      notifyAgentIslandUserPrompt: vi.fn(),
      dispatchAgentIslandUserPrompt: vi.fn(),
      commitAgentIslandUserPrompt: vi.fn(),
      rollbackAgentIslandUserPrompt: vi.fn(),
      assertDesktopSendDispatched,
    });

    const unsupportedEffort = await h.sendToSessionInternal({
      dispatcherSessionId: 'parent-1', message: 'Delegate work', useWorktree: true,
      execution: { effort: 'max' },
    });
    expect(unsupportedEffort).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS', message: expect.stringContaining('effort') });
    const unsupportedFast = await h.sendToSessionInternal({
      dispatcherSessionId: 'parent-1', message: 'Delegate work', useWorktree: true,
      modelGroup: 'frontline', execution: { fastMode: true },
    });
    expect(unsupportedFast).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS', message: expect.stringContaining('fast mode') });
    expect(prepareHandoffWorktree).not.toHaveBeenCalled();
    expect(h.bootstrapped).toHaveLength(0);
    expect(pinRoutedLocalSource).not.toHaveBeenCalled();

    const inherited = await h.sendToSessionInternal({
      dispatcherSessionId: 'parent-1',
      message: 'Delegate work',
      execution: { effort: 'high' },
    });
    expect(inherited).toMatchObject({
      ok: true,
      targetSessionId: 'child-mg',
      wakeKind: 'created',
      modelGroup: 'frontline',
      providerId: 'openai',
    });
    expect(prepare).toHaveBeenCalledWith('frontline', expect.objectContaining({ keptModelName: 'claude-opus-fixture' }));
    expect(h.bootstrapped[0]).toMatchObject({ effort: 'high' });
    expect(pinRoutedLocalSource).toHaveBeenCalledWith('child-mg', 'openai', 'second');
    expect(h.bootstrapped[0]).toMatchObject({ id: 'child-mg', modelGroupStart: 'mg-start-token' });
    expect(markModelGroupSessionTaskEffort).toHaveBeenCalledWith('child-mg', 'high');

    // Explicit modelGroup with no available candidate must fail closed.
    const unavailable = await h.sendToSessionInternal({
      dispatcherSessionId: 'parent-1',
      message: 'Delegate work',
      modelGroup: 'empty-group',
    });
    expect(unavailable).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });

    // Explicit modelGroup combined with a concrete model override returns INVALID_ARGS.
    const conflict = await h.sendToSessionInternal({
      dispatcherSessionId: 'parent-1',
      message: 'Delegate work',
      modelGroup: 'frontline',
      execution: { model: 'gpt-6' },
    });
    expect(conflict).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  });
});

// #16273, guard tier: execute the production local tool wrapper and create/jump branches.
// Two bots with different chat routes and an inherited smart route must still use one preference.
describe('companion independent task dispatch', () => {
  function fixture(options: { remoteInvocation?: boolean; sharedSource?: boolean; chatProviderDevice?: string } = {}) {
    const first = { agentKind: 'codex', model: 'execution', providerId: 'codex-b', effort: 'high' } as const;
    let saved: CompanionTaskModel | null = first;
    const chatA = { id: 'a', source: 'bot', agentKind: 'claude-code', model: 'discussion', providerId: 'claude',
      effort: 'high', fastMode: true, permissionMode: 'ask', planModeEnabled: false };
    const chatB = { ...chatA, id: 'b', agentKind: 'codex', model: 'planning', providerId: 'codex-a',
      agentDeviceId: options.chatProviderDevice };
    const ordinary = { ...chatA, id: 'ordinary', source: 'desktop' };
    const sources = new Map([['a', chatA], ['b', chatB], ['ordinary', ordinary]]);
    const tasks = new Map<string, Record<string, unknown>>();
    const live = {
      a: { id: 'a', getStatus: () => 'active' },
      b: { id: 'b', getStatus: () => 'active' },
      ordinary: { id: 'ordinary', getStatus: () => 'active' },
    };
    let selectedId = '';
    const chain = {
      from: () => chain,
      where: (id: string) => { selectedId = id; return chain; },
      limit: async () => sources.has(selectedId) ? [sources.get(selectedId)] : [],
    };
    const readDefault = vi.fn(() => saved);
    const prepare = vi.fn(async (groupId: string) => groupId === 'missing-group' ? null : {
      token: 'group-token', route: { agentKind: 'cc', model: 'discussion', providerId: 'claude', effort: 'high' },
    });
    const prepareWorktree = vi.fn(async () => ({ ok: false, message: 'Not a Git project' }));
    const open = vi.fn(async (
      input: { body: Record<string, unknown> },
      run: (row: Record<string, unknown>, assertCurrent: () => void) => Promise<unknown>,
    ) => {
      const row = { id: `task-${tasks.size + 1}`, ...input.body, status: 'active', userSendAt: null, planModeEnabled: false };
      tasks.set(row.id, row);
      return { row, value: await run(row, () => {}) };
    });
    const h = botTaskDispatchHarness({}, live, {
      isDeviceLinkInvoke: () => options.remoteInvocation === true,
      isSessionSharedTaskActive: () => options.sharedSource === true,
      captureSessionAgentRequest: async (_id: string, message: string) => ({ message }),
      resolveSessionProject: async () => ({ ok: true, projectDir: null }),
      readSenderIdentity: async (id: string) => id === 'ordinary' ? {} : { dispatcherBot: { id, name: id } },
      sessionQueueOriginForDispatcher,
      eq: (_field: unknown, value: string) => value,
      getDbClient: () => ({ drizzle: { select: () => chain, update: () => ({ set: () => ({ where: async () => {} }) }) } }),
      getSessionRowSnapshot: async (id: string) => tasks.get(id),
      maker: {
        getSession: (id: keyof typeof live) => live[id],
        getSessionMeta: async (id: string) => ({ ...sources.get(id), ...tasks.get(id), workDir: path.join(tmpdir(), id) }),
        getCapabilities: (kind: string) => ({ availableModels: (kind === 'codex' ? ['planning', 'execution'] : ['discussion'])
          .map(id => ({ id, efforts: ['medium', 'high'], defaultEffort: 'medium' })) }),
      },
      getProviderRoutingContext: async () => ({
        availability: { 'claude-code': [{ id: 'claude', name: 'Claude', models: ['discussion'] }],
          codex: [{ id: 'codex-a', name: 'General', models: ['planning', 'execution'] },
            { id: 'codex-b', name: 'Work', models: ['execution'] }] },
        resolveDefaultProviderIdForModel: (kind: string) => kind === 'codex' ? 'codex-a' : 'claude',
      }),
      readClaudeApiKey: () => null,
      readCompanionTaskModel: readDefault,
      selectCompanionTaskModel,
      activeModelGroupBinding: async (id: string) => id === 'a' ? { selection: { type: 'route', id: 'from-chat' } } : null,
      modelGroupSessionStart: { prepare, attach: vi.fn() },
      openSession: open, broadcastSessionCreated: vi.fn(),
      worktreeManager: {}, prepareHandoffWorktree: prepareWorktree,
      inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => true },
    });
    return { ...h, first, open, prepare, prepareWorktree, readDefault,
      setDefault: (next: CompanionTaskModel | null) => { saved = next; },
      dispatch: (dispatcherSessionId: string, params: Record<string, unknown> = {}) =>
        h.sendToSession({ dispatcherSessionId, title: 'Independent task', message: 'Work', ...params }, true) };
  }

  it('applies one default across companions without inheriting the chat group or retuning existing tasks', async () => {
    const f = fixture();
    for (const [index, source] of ['a', 'b'].entries()) {
      expect(await f.dispatch(source)).toMatchObject({
        ok: true, targetSessionId: `task-${index + 1}`, ...f.first, fastMode: false, modelRouteSource: 'local-task-default',
      });
      expect(f.bootstrapped[index]).toMatchObject({ ...f.first, fastMode: false, permissionMode: 'ask' });
    }
    expect(f.prepare).not.toHaveBeenCalled();
    f.setDefault({ agentKind: 'claude-code', model: 'discussion', providerId: 'claude', effort: 'medium' });
    expect(await f.dispatch('a', { targetSessionId: 'task-1', execution: { model: 'ignore-me' } })).toMatchObject({
      ok: true, wakeKind: 'queued', model: 'execution', providerId: 'codex-b', effort: 'high', modelRouteSource: 'existing-task',
    });
    expect(f.open).toHaveBeenCalledTimes(2);
    expect(f.readDefault).toHaveBeenCalledTimes(2);
    f.setDefault(null);
    expect(await f.dispatch('a')).toMatchObject({ ok: true, model: 'discussion', modelGroup: 'from-chat', modelRouteSource: 'companion-chat' });
  });

  it('takes a one-off model or group ahead of the default and leaves the preference intact', async () => {
    const f = fixture();
    expect(await f.dispatch('a', { execution: { agentKind: 'codex', model: 'planning', providerId: 'codex-a', effort: 'medium' } }))
      .toMatchObject({ ok: true, model: 'planning', providerId: 'codex-a', effort: 'medium', modelRouteSource: 'task-request' });
    expect(await f.dispatch('a', { modelGroup: 'explicit-group' })).toMatchObject({
      ok: true, model: 'discussion', modelGroup: 'explicit-group', modelRouteSource: 'task-request',
    });
    expect(f.readDefault).not.toHaveBeenCalled();
    expect(await f.dispatch('a', { execution: { effort: 'medium' } })).toMatchObject({
      ok: true, model: 'execution', providerId: 'codex-b', effort: 'medium', modelRouteSource: 'local-task-default',
    });
    expect(await f.dispatch('b')).toMatchObject({ ok: true, ...f.first });
  });

  it('rejects a removed default, an unavailable explicit connection and an empty named group before allocating anything', async () => {
    const f = fixture();
    f.setDefault({ ...f.first, providerId: 'disconnected' });
    expect(await f.dispatch('a', { useWorktree: true })).toMatchObject({
      ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE', modelRouteFailure: 'local-task-default',
    });
    expect(await f.dispatch('a', { useWorktree: true, execution: { providerId: 'disconnected' } })).toMatchObject({
      ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE', modelRouteFailure: 'task-request',
    });
    expect(await f.dispatch('a', { useWorktree: true, modelGroup: 'missing-group' })).toMatchObject({
      ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE', modelRouteFailure: 'task-request',
    });
    expect(f.open).not.toHaveBeenCalled();
    expect(f.prepareWorktree).not.toHaveBeenCalled();
    expect(f.sentTo).toEqual([]);
  });

  it.each([
    { source: 'ordinary', options: {} },
    { source: 'a', options: { remoteInvocation: true } },
    { source: 'a', options: { sharedSource: true } },
  ])('does not read the preference for nonlocal or non-companion dispatch ($source $options)', async ({ source, options }) => {
    const f = fixture(options);
    const receipt = await f.dispatch(source);
    expect(receipt).toMatchObject({ ok: true, model: 'discussion' });
    expect(receipt).not.toHaveProperty('modelRouteSource');
    expect(f.readDefault).not.toHaveBeenCalled();
  });

  it('uses the local preference for a local task even if the chat borrows a provider, unless the task names a provider device', async () => {
    const device = 'model-computer';
    const f = fixture({ chatProviderDevice: device });
    expect(await f.dispatch('b')).toMatchObject({
      ok: true, ...f.first, providerDeviceId: null, modelRouteSource: 'local-task-default',
    });
    expect(await f.dispatch('b', { agentDeviceId: device })).toMatchObject({
      ok: true, model: 'planning', providerDeviceId: device,
    });
    expect(f.readDefault).toHaveBeenCalledOnce();
  });
});

// #10631 review, integration tier: stop can win during asynchronous input building.
// Execute the real group adapter and both enqueue paths; late onAccepted is too late.
describe('group dispatch cancellation during preparation', () => {
  it.each([false, true])('never enqueues a stopped execution (attachments=%s)', async attachments => {
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const preparing = new Promise<void>(resolve => { started = resolve; });
    const enqueue = vi.fn();
    let current = true;
    const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, {}, {
      path,
      inputCoordinator: { shouldQueueNewTurn: () => false, ensureQueueRestored: async () => {}, enqueue },
      buildSessionControlInputItem: async (input: Record<string, unknown>) => {
        started(); await gate; return { ...input, createOpts: {} };
      },
      orcaInterAgentDispatcher: { registerQueuedOrcaInterAgentAcceptedCallback: vi.fn() },
    });
    h.scope.enqueueSendToSessionMessage = h.enqueueGroupMessage;
    const dispatch = h.groupDispatch({ targetSessionId: 'child', clientId: 'bot-group:stopped',
      message: 'Cancelled group request', persistedContent: 'Cancelled group request',
      assertDispatchCurrent: () => { if (!current) throw new Error('STALE_EXECUTOR'); },
      onAccepted: vi.fn(),
      ...(attachments ? { attachments: [{ id: 'file', name: 'note.txt', path: '/fixture/note.txt', category: 'document', size: 1 }] } : {}),
    }).catch(error => ({ ok: false, message: String(error) }));
    await preparing;
    current = false; release();
    expect(await dispatch).toMatchObject({ ok: false });
    expect(enqueue).not.toHaveBeenCalled();
    expect(h.sentTo).toEqual([]);
  });
});

/** A Lead message to a Worker without a live runtime: the real dispatcher's cold fallback. */
function dispatchColdLeadInput(h: ReturnType<typeof botTaskDispatchHarness>) {
  const unexpectedQueue = () => { throw new Error('Expected the cold non-queued Orca fallback'); };
  const dispatcher = createOrcaInterAgentDispatcher({
    createId: () => 'orca-cold-input',
    getSessionMeta: async () => ({ agentKind: 'claude-code', workDir: '/fixture', model: 'fixture-model' }),
    getSessionRowSnapshot: async () => ({ title: 'child', status: 'active', userSendAt: null }),
    getLiveSession: () => undefined,
    shouldQueueNewTurn: () => false,
    hasSendToSessionLock: () => false,
    buildCreateOptsForQueuedSession: async () => unexpectedQueue(),
    enqueueQueuedMessage: unexpectedQueue,
    reserveNextQueuedMessage: async () => unexpectedQueue(),
    sendToSessionInternal: params => h.sendToSessionInternal({ ...params }),
    createDbMessage: async () => undefined,
    beginDirectTurnChangeSet: async () => undefined,
    abortDirectTurnChangeSet: () => undefined,
    resolveWorkerSenderLabel: async (_id, fallback) => fallback,
    isSessionRunningError: () => false,
    log: { info() {}, warn() {} },
  });
  return dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
    targetSessionId: 'child', rawContent: 'Continue', source: 'lead', senderLabel: 'Lead',
    meta: { source: 'permission-regression', context: 'cold lead dispatch' },
  });
}

describe.each(['ordinary task', 'Orca lead fallback', 'input handoff continuation'] as const)(
  '%s cold resume respects the recipient permission', entry => {
    it.each(['ask', 'auto', 'bypassPermissions'])(
      'preserves stored %s without a restore-policy flag', async permissionMode => {
        const row = { permissionMode, planModeEnabled: true };
        const h = botTaskDispatchHarness({ child: row }, {}, {
          captureSessionAgentRequest: async (_id: string, message: string) => ({ message }),
        });
        if (entry === 'ordinary task') {
          expect(await h.sendToSession({ targetSessionId: 'child', message: 'Continue', dispatcherSessionId: 'source' }))
            .toMatchObject({ ok: true, wakeKind: 'resumed' });
        } else if (entry === 'input handoff continuation') {
          await h.inputHandoffContinuation('child', 'request', 'Input completed', chatTurnRoute('child'));
        } else {
          expect(await dispatchColdLeadInput(h)).toMatchObject({ ok: true, mode: 'dispatched' });
        }
        expect(h.bootstrapped).toEqual([expect.objectContaining({ id: 'child', permissionMode })]);
        expect(h.bootstrapped[0]).not.toHaveProperty('planMode');
        expect(h.sentTo).toEqual([{ sessionId: 'child', planMode: false }]);
        // The cold-resumed runtime is new; the handoff's route is the task's, so the result still
        // answers in the chat whose turn asked for it. Other entries are ordinary app turns.
        expect(h.turnSources).toEqual([
          { sessionId: 'child', source: entry === 'input handoff continuation' ? 'provider-wake' : undefined },
        ]);
        expect(row).toEqual({ permissionMode, planModeEnabled: true });
      },
    );
  },
);

// Regression (2026-12-05, 0.1.161-beta): after a restart the Lead dispatched new work to its
// interrupted Worker. The Worker ran, yet it and the Lead's aggregate kept the interruption alert:
// only makerSendTransaction acknowledged a replaced interruption (#8787), and Orca delivery
// bypasses it. Production entry: the real dispatcher's cold fallback through sendToSessionInternal's
// lazy resume and the shared direct-send closure. Observable: one durable ack, strictly earlier than
// the provider dispatch, so the new turn's own interruption (startedAt > endedAt) still surfaces.
// Not covered before: the cancelled-dispatch case above only proves no ack without a dispatch.
// Minimal input: one Worker without a live runtime; tier: guard (register.ts closure slice).
it('acknowledges the replaced interruption once an Orca dispatch resumes the Worker', async () => {
  const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } });
  const bootstrap = h.scope.bootstrapSession as (opts: Record<string, unknown>) => Promise<{ session: Session }>;
  let dispatchedAt = 0;
  h.scope.bootstrapSession = async (opts: Record<string, unknown>) => {
    const created = await bootstrap(opts);
    const send = created.session.send.bind(created.session);
    created.session.send = (message, sendOpts) => send(message, { ...sendOpts, onDispatching: () => {
      dispatchedAt = Date.now();
      sendOpts?.onDispatching?.();
    } });
    return created;
  };

  expect(await dispatchColdLeadInput(h)).toMatchObject({ ok: true, mode: 'dispatched' });

  expect(h.ackSessionTurnEndedDurable).toHaveBeenCalledExactlyOnceWith('child', expect.any(Number));
  const [[, ackedAt]] = h.ackSessionTurnEndedDurable.mock.calls;
  expect(dispatchedAt).toBeGreaterThan(0);
  expect(ackedAt).toBeLessThan(dispatchedAt);
});

/** The route the input-handoff service captures when an IM turn of `sessionId` asks (real observer). */
function chatTurnRoute(sessionId: string) {
  const session = { id: sessionId, getCurrentTurnOrigin: () => ({ kind: 'user', surface: 'im' }) };
  createChannelTurnObserver(session as unknown as Session).onDispatching();
  return captureHostWakeRoute(sessionId);
}

// Regression (2026-12-05, official Telegram): a handoff continuation queued behind a running turn
// lost the chat it belonged to. Production entry: the real inputHandoffContinuation through
// sendToSessionInternal and enqueueSendToSessionMessage. The coordinator stamps the route on the
// row it is given inside the host's dispatch (agent-input-coordinator.test.ts) and
// makerSendTransaction resolves it; the owner's input queued the same way is outside that
// dispatch. Minimal input: one busy task; tier: unit.
it('enqueues an input handoff continuation inside its route, and no other input', async () => {
  const enqueued: Array<[string, unknown]> = [];
  const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, {}, {
    inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => true,
      enqueue: (sessionId: string, item: AgentInputQueuedMessage) => {
        enqueued.push([item.clientId, hostWakeRouteFor(sessionId, item.clientId)]);
      } },
    buildSessionControlInputItem: async (input: object) => ({ ...input, createOpts: {} }),
    orcaInterAgentDispatcher: { registerQueuedOrcaInterAgentAcceptedCallback: vi.fn() },
    captureSessionAgentRequest: async (_id: string, message: string) => ({ message }),
  });
  h.scope.enqueueSendToSessionMessage = h.enqueueGroupMessage;
  const route = chatTurnRoute('child');
  await h.inputHandoffContinuation('child', 'request', 'Input completed', route);
  expect(await h.sendToSession({ targetSessionId: 'child', message: 'typed meanwhile', dispatcherSessionId: 'source' }))
    .toMatchObject({ ok: true, wakeKind: 'queued' });
  expect(enqueued).toEqual([['input-handoff-result:request', route], [expect.any(String), undefined]]);
});

// A remote executor (cindy_exec) background command that exits wakes the task like a harness
// background task: answered where the last dispatched turn was answered. Production entry: the
// real remoteExecBackgroundWakes send, always queued; observable: whether the coordinator gets the
// row inside that route (it stamps the row there). Minimal input: last turn from a chat or the app.
it.each(['chat', 'app'] as const)('queues a remote executor wake inside the route of the last %s turn', async last => {
  const enqueued: Array<[string, unknown]> = [];
  const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, {}, {
    inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => true,
      enqueue: (sessionId: string, item: AgentInputQueuedMessage) => {
        enqueued.push([item.clientId, hostWakeRouteFor(sessionId, item.clientId)]);
      } },
    buildSessionControlInputItem: async (input: object) => ({ ...input, createOpts: {} }),
    orcaInterAgentDispatcher: { registerQueuedOrcaInterAgentAcceptedCallback: vi.fn() },
    runTaskActionRequest: (run: () => Promise<unknown>) => run(),
  });
  h.scope.enqueueSendToSessionMessage = h.enqueueGroupMessage;
  const lastTurn = { id: 'child', getCurrentTurnOrigin: () => (last === 'chat' ? { kind: 'user', surface: 'im' } : undefined) };
  createChannelTurnObserver(lastTurn as unknown as Session).onDispatching();
  expect(await h.remoteExecWake({ sessionId: 'child', clientId: 'remote-exec-wake:1',
    message: 'Background command exited', assertDispatchCurrent: () => undefined })).toMatchObject({ ok: true });
  expect(enqueued).toEqual([['remote-exec-wake:1', last === 'chat' ? captureHostWakeRoute('child') : undefined]]);
});

// Review (2026-12-05): a continuation sent straight to an idle task lost its chat when a quota or
// network error retried it. Production entry: the real inputHandoffContinuation's idle direct send;
// observable: the route on the recovery copy left with the coordinator, which retries with it
// (agent-input-coordinator.test.ts). A continuation without a route leaves an app copy. Unit tier.
it.each(['chat', 'local', 'retired at acceptance'] as const)('dispatches and records recovery for a direct input handoff (%s)', async (destination) => {
  const runtime = { id: 'child', agentKind: 'codex', getTurnGeneration: () => 1, isTurnRunning: () => false,
    getStatus: () => 'active', stablePermissionModeState: { mode: 'ask' }, stablePlanModeState: { enabled: false } };
  const recoveries: unknown[] = [];
  const h = botTaskDispatchHarness({ child: { permissionMode: 'ask', planModeEnabled: false } }, { child: runtime }, {
    inputCoordinator: { ensureQueueRestored: async () => {}, shouldQueueNewTurn: () => false,
      getInputAbortSignal: () => new AbortController().signal,
      rememberDirectSessionInput: (_runtime: object, _generation: number, item: AgentInputQueuedMessage) => {
        recoveries.push(hostWakeRouteOf(item));
        return () => undefined;
      } },
    buildSessionControlInputItem: async (input: object) => ({ ...input, createOpts: {} }),
    captureSessionAgentRequest: async (_id: string, message: string) => ({ message }),
    beginTurnChangeSetAtDispatch: async () => {
      if (destination === 'retired at acceptance') noteAppSteer('child');
    },
  });
  const route = destination === 'local' ? undefined : chatTurnRoute('child');
  await h.inputHandoffContinuation('child', 'request', 'Input completed', route);
  expect(h.sentTo).toEqual([{ sessionId: 'child', planMode: false }]);
  expect(recoveries).toEqual([route]);
  const source = destination === 'chat' ? 'provider-wake'
    : destination === 'retired at acceptance' ? 'provider-wake-local' : undefined;
  expect(h.turnSources).toEqual([{ sessionId: 'child', source }]);
});

describe('stored-mode Host dispatch keeps the persisted permission and Plan', () => {
  // PR #10271 / Greptile, guard: sendToSessionInternal kept the old provider snapshot after
  // account recovery changed the persisted source. Execute the real dispatch closure: a legacy
  // source becomes OpenAI, lazy bootstrap must use it without changing this entry's permission policy.
  it.each([true, false])('uses the recovered source for lazy bootstrap (stored permission=%s)', async storedMode => {
    const row = { permissionMode: 'ask', planModeEnabled: false, providerId: 'openai-old' };
    const readRecovered = vi.fn(async () => ({ ...row, status: 'active', title: 'child', userSendAt: null, sdkSessionId: null }));
    const h = botTaskDispatchHarness({ child: row }, {}, {
      prepareUnhealthySessionForSend: vi.fn(async () => { row.providerId = 'openai'; return true; }),
      getSessionRowSnapshotStrict: readRecovered,
    });
    const result = await h.sendToSessionInternal({ targetSessionId: 'child', message: 'Continue',
      clientId: 'recovered-source', resumeWithStoredPermissionMode: storedMode });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    expect(h.bootstrapped).toEqual([expect.objectContaining({ providerId: 'openai',
      resumeSessionId: undefined, permissionMode: 'ask' })]);
    expect(readRecovered).toHaveBeenCalledOnce();
  });

  it.each([
    ['auto', false, 'auto'],
    ['ask', false, 'ask'],
    ['bypassPermissions', false, 'bypassPermissions'],
    ['auto', true, 'auto'],
    [null, false, 'ask'],
    ['invalid-mode', false, 'ask'],
  ] as const)(
    'starts a %s task (Plan %s) with that mode instead of Full access',
    async (permissionMode, planModeEnabled, expectedMode) => {
      const h = botTaskDispatchHarness({ child: { permissionMode, planModeEnabled } });
      const onAccepted = vi.fn(async () => undefined);
      const result = await h.delegationDispatch({
        targetSessionId: 'child',
        message: 'Fixture delegated objective',
        clientId: 'bot-delegation-start:fixture',
        onAccepted,
      });
      expect(result).toMatchObject({ ok: true, wakeKind: 'resumed' });
      expect(h.bootstrapped).toHaveLength(1);
      expect(h.bootstrapped[0]).toMatchObject({
        id: 'child',
        permissionMode: expectedMode,
        planMode: planModeEnabled,
      });
      // 这次委派本身是普通执行:显式 planMode:false 不消耗用户保存的 Plan。
      expect(h.sentTo).toEqual([{ sessionId: 'child', planMode: false }]);
      expect(onAccepted).toHaveBeenCalledOnce();
    },
  );

  it('cold-starts the requesting task with its own persisted mode when the result is delivered', async () => {
    const h = botTaskDispatchHarness({ requester: { permissionMode: 'ask', planModeEnabled: false } });
    await h.delegationDispatch({
      targetSessionId: 'requester',
      message: 'Fixture completion notice',
      persistedContent: '[UI_ACTION_TRIGGER]Fixture completion notice',
      clientId: 'bot-delegation-completion:fixture:1',
    });
    expect(h.bootstrapped).toEqual([
      expect.objectContaining({ id: 'requester', permissionMode: 'ask', planMode: false }),
    ]);
  });

  it('sends to an already running task without rebuilding it or touching its permission', async () => {
    const setPermissionMode = vi.fn();
    const setPlanMode = vi.fn();
    const live = {
      id: 'child',
      agentKind: 'claude-code',
      remoteHostId: null,
      isTurnRunning: () => false,
      getStatus: () => 'active',
      setPermissionMode,
      setPlanMode,
    };
    const h = botTaskDispatchHarness(
      { child: { permissionMode: 'auto', planModeEnabled: false } },
      { child: live },
    );
    const result = await h.delegationDispatch({
      targetSessionId: 'child',
      message: 'Fixture interjection',
      clientId: 'bot-delegation-interject:fixture',
    });
    expect(result).toMatchObject({ ok: true, wakeKind: 'already-active' });
    expect(h.bootstrapped).toHaveLength(0);
    expect(h.sentTo).toEqual([{ sessionId: 'child', planMode: false }]);
    expect(setPermissionMode).not.toHaveBeenCalled();
    expect(setPlanMode).not.toHaveBeenCalled();
  });
});

/**
 * 排队项的冷启动(发送事务 lazy-create 前的 reconcileCreateOptsAgainstDb):伙伴委派等 Host
 * 输入入队时 createOpts.planMode 恒为 false(那一条消息按普通执行)。排队期间运行实例关闭后,
 * drain 冷启动若照搬它,会话的计划模式就与库内不一致,绑定的心跳又会被判失配。会话起档必须
 * 取库内值;本轮意图由发送事务另按原快照传给 send,不经这里。
 */
/**
 * 插件引擎任务(agent_kind = 'acp',docs/plans/acp-plugin-bridge.md)的首次发送:lazy-create 前的
 * 库内对齐曾用只认三种内置引擎的转换,把 'acp' 读成 Claude 并当作「引擎已切换」改写 createOpts,
 * 第一条消息就会在 Claude 上启动。最小失败输入:库内与 createOpts 都是 'acp'。
 */
describe('cold start of a plugin engine task', () => {
  it('keeps the plugin engine instead of reading the row as Claude', async () => {
    const reconcile = createSessionOptionsReconciler({ log: { warn() {} }, readSession: async () => ({
      agentKind: 'acp', model: 'deepseek-v4-pro', sdkSessionId: null, providerId: 'acp-plugin:dsh-acp:dsh',
      fastMode: false, permissionMode: 'ask', planModeEnabled: false,
    }) });
    const co = { agentKind: 'acp', workingDir: '/repo', model: 'deepseek-v4-pro', providerId: 'acp-plugin:dsh-acp:dsh' };
    await reconcile('task-1', co as unknown as MakerSessionCreateOpts);
    expect(co).toMatchObject({ agentKind: 'acp', providerId: 'acp-plugin:dsh-acp:dsh', model: 'deepseek-v4-pro' });
  });
});

describe('queued cold start keeps the persisted Plan', () => {
  function reconcileWithRow(row: SessionExecutionRow) {
    const reconcile = createSessionOptionsReconciler({ log: { warn() {} }, readSession: async () => row });
    return (id: string, co: Record<string, unknown>) => reconcile(id, co as MakerSessionCreateOpts);
  }

  it.each([true, false])('starts a queued Host input with the stored Plan %s', async (planModeEnabled) => {
    const reconcile = reconcileWithRow({
      agentKind: 'cc',
      model: 'claude-opus-fixture',
      sdkSessionId: 'sdk-child',
      providerId: 'fixture-provider',
      effort: 'high',
      fastMode: false,
      permissionMode: 'auto',
      planModeEnabled,
      agentDeviceId: null,
      remoteHostId: null,
    });
    // 入队时的快照:伙伴委派排队项 planMode=false,权限是旧值。
    const co: Record<string, unknown> = {
      agentKind: 'claude-code',
      permissionMode: 'bypassPermissions',
      planMode: false,
    };
    await reconcile('child', co);
    expect(co).toMatchObject({ permissionMode: 'auto', planMode: planModeEnabled });
  });
});

// #10692, guard-tier wiring: the real shared send preparation must pass the same
// read-only canonical history resolver as startup and retain the durable rebuild.
// Runtime tests cover allocation; this protects ordinary/retry/lazy Host consumers
// from silently omitting the injected resolver in register.ts's large closure.
describe('unbound Codex pre-send history wiring', () => {
  it('resolves history through the host and completes the original recovery before cancelling the usage wait', async () => {
    const start = registerSource.indexOf('export async function prepareUnhealthySessionForSend(');
    const end = registerSource.indexOf('let runtimePluginBudgetClearer:', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const body = ts.transpileModule(registerSource.slice(start, end).replace('export ', ''), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    const order: string[] = [];
    const assertCurrent = vi.fn();
    const history = vi.fn(async () => ({ historyHome: 'original-home' }));
    const rebuild = vi.fn(async (_id: string, check: () => void) => { check(); order.push('durable-handoff'); });
    const cancelUsageLimitWait = vi.fn(() => { order.push('cancel-wait'); });
    const failover = vi.fn();
    const prepare = vi.fn(async (id: string, deps: {
      resolveCodexHistoryHome(thread: string): Promise<string | undefined>;
      rebuild(id: string, check: () => void): Promise<void>;
    }) => {
      expect(await deps.resolveCodexHistoryHome('legacy-thread')).toBe('original-home');
      await deps.rebuild(id, assertCurrent);
      return true;
    });
    // A plugin engine account pool is asked first (plugin-engine-accounts/failover.ts); a Codex task is not its.
    const pluginPrepare = vi.fn(async () => false);
    const ports = { withRemoteAccountReads, subscriptionAccountRecoveryDeps: { rebuild },
      readCodexThreadStorageReadOnly: history,
      preparePluginEngineAccountForSend: pluginPrepare, readSubscriptionRuntimeSession: vi.fn(),
      prepareSubscriptionAccountForSend: prepare, prepareSubscriptionAccountFailover: failover,
      agentInputCoordinatorHolder: { cancelUsageLimitWait }, contextOverflowRolloverHolder: undefined };
    const run = new Function(...Object.keys(ports), `${body}; return prepareUnhealthySessionForSend;`)(...Object.values(ports));
    expect(await run('old-task')).toBe(true);
    expect(pluginPrepare).toHaveBeenCalledOnce();
    expect(history).toHaveBeenCalledExactlyOnceWith('legacy-thread');
    expect(rebuild).toHaveBeenCalledExactlyOnceWith('old-task', assertCurrent);
    expect(cancelUsageLimitWait).toHaveBeenCalledExactlyOnceWith('old-task');
    expect(order).toEqual(['durable-handoff', 'cancel-wait']);
    expect(failover).not.toHaveBeenCalled();
  });

  // 2026-11-28 regression: plugin engine account handoffs must forward `retry` (so zero-progress
  // auto-retries do not duplicate the user message in context handoff) and `invokeRemote` (remote Agent).
  it('forwards retry context and invokeRemote to plugin engine account handoffs before cancelling the usage wait', async () => {
    const start = registerSource.indexOf('export async function prepareUnhealthySessionForSend(');
    const end = registerSource.indexOf('let runtimePluginBudgetClearer:', start);
    const body = ts.transpileModule(registerSource.slice(start, end).replace('export ', ''), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    const assertCurrent = vi.fn();
    const prepareNativeSessionRecovery = vi.fn(async (_id: string, _mode: string, check: () => void) => { check(); });
    const cancelUsageLimitWait = vi.fn();
    const invokeRemote = vi.fn();
    const retry = { clientId: 'retry-1', text: 'continue' };
    const pluginPrepare = vi.fn(async (id: string, deps: {
      invokeRemote?: unknown;
      rebuild(id: string, check: () => void): Promise<void>;
    }) => {
      expect(deps.invokeRemote).toBe(invokeRemote);
      await deps.rebuild(id, assertCurrent);
      return true;
    });
    const prepare = vi.fn();
    const failover = vi.fn();
    const ports = {
      withRemoteAccountReads,
      subscriptionAccountRecoveryDeps: { rebuild: vi.fn(), invokeRemote, isRunning: vi.fn(), log: vi.fn() },
      readCodexThreadStorageReadOnly: vi.fn(),
      preparePluginEngineAccountForSend: pluginPrepare,
      readSubscriptionRuntimeSession: vi.fn(),
      prepareSubscriptionAccountForSend: prepare,
      prepareSubscriptionAccountFailover: failover,
      agentInputCoordinatorHolder: { cancelUsageLimitWait, getInputAbortSignal: () => undefined },
      contextOverflowRolloverHolder: { prepareNativeSessionRecovery },
    };
    const run = new Function(...Object.keys(ports), `${body}; return prepareUnhealthySessionForSend;`)(...Object.values(ports));
    expect(await run('acp-task', retry)).toBe(true);
    expect(pluginPrepare).toHaveBeenCalledOnce();
    expect(prepareNativeSessionRecovery).toHaveBeenCalledExactlyOnceWith('acp-task', 'retain-route', assertCurrent, undefined, retry);
    expect(cancelUsageLimitWait).toHaveBeenCalledExactlyOnceWith('acp-task');
    expect(prepare).not.toHaveBeenCalled();
    expect(failover).not.toHaveBeenCalled();
  });
});

// 依据：send_to_session create 分支在省略 working_dir 时此前缺省落到 bypassPermissions，
// 使 ask / auto / plan 会话借创建独立子任务（或解耦任务）静默提权；
// 既有测试只覆及插件显式传 inheritSourcePermissionMode:true 与跨电脑创建；
// 最小失败输入：dispatcher 权限为 ask/auto/plan 且未传 workingDir / inheritSourcePermissionMode。tier: guard。
describe('sendToSessionInternal create non-escalating permission inheritance', () => {
  it.each(['ask', 'auto', 'plan', 'bypassPermissions'] as const)(
    'inherits dispatcher permissionMode=%s without silently escalating to bypassPermissions',
    async (sourceMode) => {
      const openSessionCalls: Array<Record<string, unknown>> = [];
      const dbChain = {
        from: () => dbChain,
        where: () => dbChain,
        limit: async () => [{ id: 'source', title: 'Source', permissionMode: sourceMode, effort: 'medium', fastMode: false, providerId: 'anthropic' }],
      };
      const h = botTaskDispatchHarness({}, {}, {
        getDbClient: () => ({ drizzle: { select: () => dbChain } }),
        openSession: async (input: { body: Record<string, unknown> }, run: (row: Record<string, unknown>, assertCurrent: () => void) => Promise<unknown>) => {
          openSessionCalls.push(input.body);
          const row = { id: 'created-task', ...input.body };
          const value = await run(row, () => {});
          return { row, value };
        },
        broadcastSessionCreated: () => {},
        readClaudeApiKey: () => 'fixture-key',
        getProviderRoutingContext: async () => ({
          availability: { 'claude-code': [{ id: 'anthropic', name: 'Anthropic', models: ['claude-opus-fixture'] }], codex: [], pi: [] },
          resolveDefaultProviderIdForModel: () => 'anthropic',
        }),
        maker: {
          getSession: () => undefined,
          getSessionMeta: async () => ({
            id: 'source',
            agentKind: 'claude-code',
            workDir: '/tmp/fixture/source',
            projectDir: null,
            workspaceKind: 'dialogue',
            model: 'claude-opus-fixture',
            remoteHostId: null,
          }),
          getCapabilities: () => ({ availableModels: [{ id: 'claude-opus-fixture' }] }),
        },
      });
      const res = await h.sendToSessionInternal({
        dispatcherSessionId: 'source',
        message: 'Follow PR #122 in an independent task',
        title: '#122 Fix deadlock',
      });
      expect(res).toMatchObject({ ok: true, wakeKind: 'created' });
      expect(openSessionCalls).toHaveLength(1);
      expect(openSessionCalls[0]?.permissionMode).toBe(sourceMode);
      expect(h.bootstrapped[0]?.permissionMode).toBe(sourceMode);
    },
  );
});

// P1-1 guard tier: execute the real sendToSessionInternal closure with an injected
// handoffProvisioningHolder to verify preflight rejection, fast-path ready/rollback,
// async provisioning handoff, and jump-to-blocked queueing (never bypassing to base repo).
describe('sendToSessionInternal two-phase worktree provisioning wiring', () => {
  it('handles preflight rejection, fast-path rollback, fast-path ready, async provisioning, and blocked follow-up sends', async () => {
    const dbRows = new Map<string, Record<string, unknown>>();
    const deletedRows: string[] = [];
    const broadcasted: string[] = [];
    const enqueue = vi.fn(async () => undefined);
    let uuidSeq = 0;

    const makeHarness = (overrides: Record<string, unknown>) =>
      botTaskDispatchHarness(
        {},
        {},
        {
          randomUUID: () => `prov-sess-${++uuidSeq}`,
          openSession: vi.fn(async (input: { id?: string; body: Record<string, unknown> }) => {
            const id = input.id ?? `prov-sess-${++uuidSeq}`;
            const row = { ...input.body, id, status: 'active', userSendAt: null, planModeEnabled: false };
            dbRows.set(id, row);
            return { row, value: undefined };
          }),
          deleteUnsentSessionRow: vi.fn(async (id: string) => {
            deletedRows.push(id);
            dbRows.delete(id);
          }),
          getSessionRowSnapshot: async (id: string) => dbRows.get(id) ?? null,
          maker: {
            getSession: () => undefined,
            getSessionMeta: async (id: string) => {
              const row = dbRows.get(id);
              if (row) {
                return {
                  id,
                  agentKind: row.agentKind === 'cc' ? 'claude-code' : row.agentKind,
                  workDir: row.workingDir,
                  model: row.model,
                };
              }
              return { id, agentKind: 'claude-code', workDir: '/repo', model: 'claude-opus-fixture' };
            },
          },
          broadcastSessionCreated: (id: string) => broadcasted.push(id),
          awaitAgentInputQueueSnapshotPersistence: async () => undefined,
          enqueueSendToSessionMessage: enqueue,
          worktreeManager: {
            getForSession: () => null,
            listAll: () => [],
            detectCwd: async () => ({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isWorktree: false }),
          },
          resolveHandoffBaseRepo: vi.fn(async () => ({ baseRepo: '/repo' })),
          ...overrides,
        },
      );

    // 1. Preflight failure rejects before creating any DB row.
    {
      const holder = { beginProvisioning: vi.fn(), cancelProvisioning: vi.fn(), enforceLockIfBlocked: vi.fn(), isBlocked: () => false };
      const h = makeHarness({
        handoffProvisioningHolder: holder,
        resolveHandoffBaseRepo: vi.fn(async () => ({ baseRepo: null, message: 'Not a git repo' })),
      });
      const res = await h.sendToSessionInternal({ dispatcherSessionId: 'source', message: 'Work', useWorktree: true });
      expect(res).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE', message: 'Not a git repo' });
      expect(holder.beginProvisioning).not.toHaveBeenCalled();
      expect(dbRows.size).toBe(0);
    }

    // 2. Fast-path failure rolls back the unsent DB row and never enqueues or broadcasts.
    {
      const holder = {
        beginProvisioning: vi.fn(async () => ({ state: 'failed' as const, message: 'git worktree failed' })),
        cancelProvisioning: vi.fn(),
        enforceLockIfBlocked: vi.fn(),
        isBlocked: () => false,
      };
      const h = makeHarness({ handoffProvisioningHolder: holder });
      const res = await h.sendToSessionInternal({ dispatcherSessionId: 'source', message: 'Work', useWorktree: true });
      expect(res).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE', message: 'git worktree failed' });
      expect(deletedRows).toHaveLength(1);
      expect(dbRows.size).toBe(0);
      expect(enqueue).not.toHaveBeenCalled();
      expect(broadcasted).toEqual([]);
    }

    // 3. Fast-path ready returns wakeKind='created', worktreePath, enqueues, and broadcasts once.
    {
      const holder = {
        beginProvisioning: vi.fn(async ({ sessionId }: { sessionId: string }) => {
          const r = dbRows.get(sessionId);
          if (r) r.workingDir = '/repo/.cindy-worktrees/fast-wt';
          return { state: 'ready' as const, meta: { path: '/repo/.cindy-worktrees/fast-wt', baseRepo: tmpdir() } };
        }),
        cancelProvisioning: vi.fn(),
        enforceLockIfBlocked: vi.fn(),
        isBlocked: () => false,
      };
      const h = makeHarness({ handoffProvisioningHolder: holder });
      const res = await h.sendToSessionInternal({ dispatcherSessionId: 'source', message: 'Fast work', useWorktree: true });
      expect(res).toMatchObject({
        ok: true,
        wakeKind: 'created',
        worktreePath: '/repo/.cindy-worktrees/fast-wt',
        worktreeTemporaryLocation: true,
        workingDir: '/repo/.cindy-worktrees/fast-wt',
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(broadcasted).toHaveLength(1);
    }

    // 4. Slow/queued repo returns wakeKind='provisioning', worktreeStatus='provisioning',
    //    queues first message, and a follow-up jump send queues behind the lock (no direct bootstrap).
    {
      const blockedIds = new Set<string>();
      const enforceLockIfBlocked = vi.fn();
      const holder = {
        beginProvisioning: vi.fn(async ({ sessionId }: { sessionId: string }) => {
          blockedIds.add(sessionId);
          return { state: 'provisioning' as const };
        }),
        cancelProvisioning: vi.fn(),
        enforceLockIfBlocked,
        isBlocked: (id: string) => blockedIds.has(id),
      };
      const h = makeHarness({
        handoffProvisioningHolder: holder,
        resolveHandoffBaseRepo: vi.fn(async () => ({ baseRepo: tmpdir() })),
      });
      const res = await h.sendToSessionInternal({ dispatcherSessionId: 'source', message: 'Slow repo work', useWorktree: true });
      expect(res).toMatchObject({
        ok: true,
        wakeKind: 'provisioning',
        worktreeStatus: 'provisioning',
        worktreePath: null,
        worktreeTemporaryLocation: true,
      });
      const createdId = (res as { targetSessionId: string }).targetSessionId;
      expect(enqueue).toHaveBeenCalledTimes(2);

      // Follow-up jump to the provisioning session (even when shouldQueueNewTurn() is false)
      // MUST enqueue behind the lock instead of bootstrapping directly in the base repo.
      const followUp = await h.sendToSessionInternal({ targetSessionId: createdId, message: 'Extra context' });
      expect(followUp).toMatchObject({ ok: true, wakeKind: 'queued' });
      expect(enforceLockIfBlocked).toHaveBeenCalledWith(createdId);
      expect(enqueue).toHaveBeenCalledTimes(3);
      expect(h.bootstrapped).toEqual([]);
    }
  });

  // #14225: a saved picker choice survives process restart without an in-memory
  // intent. The task-to-task send must enter the normal queue before applying it.
  it.each(['manual', 'route'])('queues task-to-task input for a saved %s pick', async (kind) => {
    const enqueue = vi.fn(async () => undefined);
    const beforeSend = vi.fn(async () => { throw new Error('entered direct-send routing'); });
    const h = botTaskDispatchHarness(
      { canonical: { permissionMode: 'auto', planModeEnabled: false } },
      {},
      { modelChoiceStore: { read: async () => ({ choice: { kind } }) },
        runDesktopModelGroupBeforeSend: beforeSend, enqueueSendToSessionMessage: enqueue },
    );

    const result = await h.sendToSessionInternal({
      targetSessionId: 'canonical', message: 'Check status', clientId: 'saved-pick-input',
    });
    expect(result).toMatchObject({ ok: true, wakeKind: 'queued' });
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      targetSessionId: 'canonical', message: 'Check status',
    }));
    expect(beforeSend).not.toHaveBeenCalled();
  });

  it('queues bot voice handoffs cleanly when model-group reconcile defers until idle', async () => {
    const enqueue = vi.fn(async () => undefined);
    const runModelGroup = vi.fn(async () => ({ switched: false }));
    const h = botTaskDispatchHarness(
      { canonical: { permissionMode: 'auto', planModeEnabled: false } },
      {
        canonical: {
          id: 'canonical',
          agentKind: 'claude-code',
          isTurnRunning: () => true,
          getStatus: () => 'active',
          hasRecyclableProjectResourceDrift: () => false,
        },
      },
      {
        reconcileBotModelRoute: async () => {
          throw new BotRouteWaitingForIdleError(() => false);
        },
        runDesktopModelGroupBeforeSend: runModelGroup,
        enqueueSendToSessionMessage: enqueue,
      },
    );
    const res = await h.dispatchBotSessionMessage({
      targetSessionId: 'canonical',
      clientId: 'voice-task:call-1:u-busy',
      message: 'Check status',
      persistedContent: 'Check status',
      autoReviewUserText: {
        kind: 'agent-request',
        request: {
          sessionId: 'canonical',
          clientId: 'u-busy',
          plainBody: true,
          delegatedText: 'Check status',
        },
      },
      resumeWithStoredPermissionMode: true,
    });
    expect(res).toMatchObject({
      ok: true,
      wakeKind: 'queued',
      queuedMessageId: 'voice-task:call-1:u-busy',
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(runModelGroup).not.toHaveBeenCalled();
    expect(h.sentTo).toEqual([]);
  });
});
