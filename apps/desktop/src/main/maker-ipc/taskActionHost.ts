import { createLogger } from '../logger.js';
import { and, eq, sql } from 'drizzle-orm';
import type { ToolCallAuthorizer } from '@cindy/mcps';
import type { Session } from '@cindy/maker-core';
import {
  evaluateTaskActionPolicy,
  isSessionDispatchAction,
  resolveHostExecutionSubject,
  type ExecutionSubject,
} from '@cindy/maker-shared/execution-policy';
import {
  botProfiles,
  botSessionLinks,
  sessions,
  orcaTeams,
  orcaWorkers,
} from '../localDb/schema.js';
import { tryGetDbClient } from '../localDb/client/current.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { readChannelToolScope } from '../im/shared/channelToolScope.js';
import { activeSharedGuestTurnToken } from '../maker-host/sharedGuestTurnRegistry.js';
import { watchCredentialGrantRevocation } from '../remote-agent/executor/credentialGrants.js';
import { captureSessionPermissionRevision } from './sessionPermissionChange.js';
import {
  admitTaskAction,
  isolateTaskActionAuthorizer,
  createTaskActionAuthorizer,
  type DirectGroupAttachmentSummarizer,
  hasDirectGroupAttachments,
  hasGroupAttachments,
  tagLocalTaskActionDeliveryGuard,
  TaskActionAuthorizationError,
  type LocalTaskActionDeliveryBaseline,
  type PersistedLocalTaskActionAuth,
  type TaskActionConfirmation,
  type TaskActionDeliveryGuard,
  taskActionFingerprint,
  type TaskActionScope,
} from './taskActionAuthorization.js';
import {
  isReceiptRouteEligibleArgs,
  localSendToSessionTarget,
  readDispatchReceiptStatus,
  resolveSendToSessionDispatchReceipt,
} from './dispatchReceipt.js';

const log = createLogger('task-action');

type LocalDeliveryDb = NonNullable<ReturnType<typeof tryGetDbClient>>;

async function verifyLocalTaskActionDelivery(params: {
  db: LocalDeliveryDb;
  baseline: LocalTaskActionDeliveryBaseline;
  targetSessionId?: string;
  getSenderClearBoundaryMs(sessionId: string): number | null;
  assertHostOwnerCurrent?: () => void;
  requireNonGroupRole?: boolean;
  expired(reason: string): Error;
  selfRewind?: {
    permissionMode: string | null | undefined;
    planModeEnabled: boolean | null | undefined;
  };
}): Promise<void> {
  const {
    db,
    baseline,
    targetSessionId,
    getSenderClearBoundaryMs,
    assertHostOwnerCurrent,
    requireNonGroupRole = false,
    expired,
    selfRewind,
  } = params;
  const assertSameOwner = (revokedAs: string) => {
    if (db !== tryGetDbClient()) {
      throw revokedAs === 'TASK_ACTION_AUTHORIZATION_EXPIRED'
        ? expired('The active account changed.')
        : new Error(revokedAs);
    }
    if (isAppSessionBoundaryPending()) throw new Error('HOST_NOT_READY');
    assertHostOwnerCurrent?.();
  };
  assertSameOwner('TASK_ACTION_AUTHORIZATION_EXPIRED');
  const [fresh] = await db.drizzle
    .select({
      status: sessions.status,
      clearedAt: sessions.clearedAt,
      botId: botSessionLinks.botId,
      role: botSessionLinks.role,
      botStatus: botProfiles.status,
      archivedAt: botSessionLinks.archivedAt,
      ...(selfRewind ? { permissionMode: sessions.permissionMode, planModeEnabled: sessions.planModeEnabled } : {}),
    })
    .from(sessions)
    .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
    .leftJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(eq(sessions.id, baseline.senderSessionId))
    .limit(1);
  if (!fresh || fresh.status === 'deleted') throw expired('The sending task was deleted.');
  if (requireNonGroupRole && fresh.role === 'group') {
    throw expired('The sending task is a group session.');
  }
  if ((fresh.clearedAt ?? null) !== baseline.senderClearedAt) {
    throw expired('The sending task was cleared.');
  }
  if (fresh.botId !== undefined) {
    const liveBotId = fresh.botId ?? null;
    const expectedBotId = baseline.senderBotId ?? null;
    if (liveBotId !== expectedBotId) {
      throw expired('The sending teammate changed.');
    }
    if (liveBotId !== null && (fresh.botStatus !== 'active' || fresh.archivedAt !== null)) {
      throw expired('The sending teammate is inactive.');
    }
  } else if (baseline.senderBotId && (fresh.botStatus !== 'active' || fresh.archivedAt !== null)) {
    throw expired('The sending teammate is inactive.');
  }
  if (
    selfRewind
    && (fresh.permissionMode !== selfRewind.permissionMode || fresh.planModeEnabled !== selfRewind.planModeEnabled)
  ) {
    throw expired('The task permission or plan mode changed.');
  }
  const clearedInMemory = getSenderClearBoundaryMs(baseline.senderSessionId);
  if (
    clearedInMemory != null
    && clearedInMemory > Math.max(baseline.senderClearBoundaryMs ?? 0, baseline.senderClearedAt ?? 0)
  ) {
    throw expired('The sending task was cleared.');
  }
  if (requireNonGroupRole && targetSessionId) {
    const [targetLink] = await db.drizzle
      .select({ role: botSessionLinks.role })
      .from(botSessionLinks)
      .where(eq(botSessionLinks.sessionId, targetSessionId))
      .limit(1);
    if (targetLink?.role === 'group') {
      throw expired('The target task is a group session.');
    }
  }
  if (baseline.orcaTeam) {
    const [team] = await db.drizzle
      .select({ id: orcaTeams.id })
      .from(orcaTeams)
      .innerJoin(orcaWorkers, eq(orcaWorkers.teamId, orcaTeams.id))
      .where(
        and(
          eq(orcaTeams.leadSessionId, baseline.senderSessionId),
          eq(orcaTeams.status, 'active'),
          eq(orcaWorkers.sessionId, baseline.orcaTeam.workerSessionId),
        ),
      )
      .limit(1);
    if (team?.id !== baseline.orcaTeam.teamId) throw expired('The team changed.');
  }
  assertSameOwner('OWNER_SCOPE_CHANGED');
}

export function createRestoredLocalTaskActionDeliveryGuard(
  targetSessionId: string,
  auth: PersistedLocalTaskActionAuth,
  deps: {
    getSenderClearBoundaryMs(sessionId: string): number | null;
    assertHostOwnerCurrent?: () => void;
    expectedDb?: unknown;
  },
): TaskActionDeliveryGuard {
  const db = tryGetDbClient();
  if (deps.expectedDb && db && db !== deps.expectedDb) {
    throw new Error('OWNER_SCOPE_CHANGED');
  }
  if (!db || isAppSessionBoundaryPending()) {
    throw new Error('HOST_NOT_READY');
  }
  const { textDigest: _ignored, ...baseline } = auth;
  const expired = (reason: string) => {
    log.info('Restored task action authorization expired', {
      senderSessionId: baseline.senderSessionId,
      reason,
    });
    return new TaskActionAuthorizationError(reason);
  };
  const guard: TaskActionDeliveryGuard = () =>
    verifyLocalTaskActionDelivery({
      db,
      baseline,
      targetSessionId,
      getSenderClearBoundaryMs: deps.getSenderClearBoundaryMs,
      assertHostOwnerCurrent: deps.assertHostOwnerCurrent,
      requireNonGroupRole: true,
      expired,
    });
  return tagLocalTaskActionDeliveryGuard(guard, baseline);
}

export function describeTaskActionBlock(params: {
  tool: string;
  server?: string;
  source: string | null | undefined;
  permission: { permissionMode: string; planModeEnabled?: boolean; isCurrent?: () => boolean } | null | undefined;
  dispatcherSessionId?: string;
  subject?: ExecutionSubject;
}): string {
  const subject =
    params.subject
    ?? resolveHostExecutionSubject({
      accountScopeActive: true,
      outlet: params.source === 'scheduler' ? 'scheduler' : params.source === 'bot' ? 'companion' : 'session-handoff',
      sharedTaskGuest: params.source === 'shared',
    });
  const verdict = evaluateTaskActionPolicy(subject, {
    action: params.server ? { server: params.server, tool: params.tool } : undefined,
    permission: params.permission,
  });
  const reasons: string[] = [
    verdict.verdict === 'deny'
      ? verdict.reason
      : 'This automatic turn is not covered by the task permission.',
  ];
  if (subject.zone === 'external' && subject.surface === 'cloud-group') {
    if (params.tool === 'set_group_avatar') {
      reasons.push('不能借用其他成员的账号权限，请改用群助手或自己的伙伴更换群头像。');
    } else if (params.tool === 'send_to_session') {
      reasons.push(
        "Group turns triggered by another member, the group assistant, or another member's buddy cannot start or message other sessions even when group tool access is enabled. There is no toggle to allow cross-session dispatch for non-owner turns; ask the account user to send the request directly or dispatch the session themselves.",
      );
    } else {
      reasons.push(
        'Group turns not sent directly by the account user cannot perform account-level task actions even when group tool access is enabled; ask the account user to run this action directly.',
      );
    }
  }
  if (subject.zone === 'self' && params.tool === 'send_to_session' && params.dispatcherSessionId) {
    reasons.push(`Replies to the task whose message started this turn (target_session_id "${params.dispatcherSessionId}", with only message, delivery, silent and receipt_status) are admitted without this check.`);
  }
  return reasons.join(' ');
}

type TaskActionSession = Pick<Session,
  'stablePermissionModeState' | 'stablePlanModeState' |
  'getCurrentTurnOrigin' | 'reviewHostPermissionAction'> & Partial<Pick<Session, 'instanceId' | 'stoppingDeliveryState'>>;


function captureScheduledRuntime(
  sessionId: string,
  getSession: (id: string) => TaskActionSession | undefined,
  expired: (reason: string) => Error,
) {
  const session = getSession(sessionId);
  const origin = session?.getCurrentTurnOrigin();
  if (!session || origin?.kind !== 'scheduler') return null;
  const permissionState = session.stablePermissionModeState;
  const planState = session.stablePlanModeState;
  if (!permissionState || !planState || planState.enabled || permissionState.mode === 'plan') return null;
  const permission = { ...permissionState };
  const plan = { ...planState };
  const assertCurrent = () => {
    const currentPermission = session.stablePermissionModeState;
    const currentPlan = session.stablePlanModeState;
    if (getSession(sessionId) !== session) throw expired('The task runtime changed.');
    if (!currentPermission || !currentPlan ||
      currentPermission.generation !== permission.generation ||
      currentPermission.mode !== permission.mode || currentPlan.enabled ||
      currentPlan.generation !== plan.generation) {
      throw expired('The task permission or plan mode changed.');
    }
  };
  return {
    session,
    assertCurrent,
    assertInputCurrent() {
      assertCurrent();
      if (session.getCurrentTurnOrigin() !== origin) {
        throw expired('The scheduled turn changed.');
      }
    },
  };
}

export function createDesktopTaskActionAuthorizer(deps: {
  getUiLocale?: TaskActionScope['getUiLocale'];
  sharedTaskGuestsMayDelegate?(): boolean;
  input(sessionId: string, forSelfRewind?: boolean): {
    key: string;
    ownerInput: boolean;
    accountScoped?: boolean;
    groupInput?: boolean;
    automatic?: boolean;
    orcaSenderSessionId?: string;
    dispatcherSessionId?: string;
    permission?: {
      permissionMode: string;
      planModeEnabled?: boolean;
      isCurrent?: () => boolean;
    } | null;
    boundary: string;
    clearBoundaryMs?: number | null;
    rewind?: { generation: number; signal: AbortSignal; locked: boolean; idle: boolean };
  };
  getSession(sessionId: string): TaskActionSession | undefined;
  confirm(sessionId: string, tool: string, args: unknown, context?: TaskActionConfirmation): Promise<boolean>;
  summarizeDirectGroupAttachments?: DirectGroupAttachmentSummarizer;
}): ToolCallAuthorizer {
  return isolateTaskActionAuthorizer(async (call) => {
    let admittedScope: TaskActionScope | null = null;
    let rejectedDecision: Awaited<ReturnType<ToolCallAuthorizer>> | null = null;
    const fingerprint = taskActionFingerprint(call);
    const expired = (reason: string) => {
      log.info('Task action authorization expired', { sessionId: call.sessionId, tool: call.tool, reason });
      return new TaskActionAuthorizationError(reason);
    };
    const rewindArgs = call.args as { session_id?: string; message_client_id?: string; stop_if_running?: boolean };
    const selfRewind = call.server === 'cindy_helper' && call.tool === 'rewind_session' &&
      rewindArgs?.stop_if_running === true && typeof rewindArgs.session_id === 'string' &&
      rewindArgs.session_id.replace(/^local::/, '') === call.sessionId &&
      typeof rewindArgs.message_client_id === 'string' && rewindArgs.message_client_id.length > 0;
    const decision = await createTaskActionAuthorizer({
      confirm: (sessionId, tool, args) => deps.confirm(sessionId, tool, args, { server: call.server }),
      ...(deps.summarizeDirectGroupAttachments
        ? { summarizeDirectGroupAttachments: deps.summarizeDirectGroupAttachments }
        : {}),
      capture: async (call) => {
        if (!call.sessionId) throw new Error('TASK_UNAVAILABLE');
        const sessionId = call.sessionId;
        const db = tryGetDbClient();
        if (!db || isAppSessionBoundaryPending()) throw new Error('HOST_NOT_READY');
        const localTarget = localSendToSessionTarget(call);
        const [caller] = await db.drizzle
          .select({
            ...(localTarget ? { privateTopicTarget: sql<number>`EXISTS (
              SELECT 1 FROM bot_session_links WHERE session_id = ${localTarget} AND role = 'thread'
            )` } : {}),
            source: sessions.source,
            clearedAt: sessions.clearedAt,
            botId: botSessionLinks.botId,
            role: botSessionLinks.role,
            routeKey: botSessionLinks.routeKey,
            botStatus: botProfiles.status,
            archivedAt: botSessionLinks.archivedAt,
            ...(selfRewind ? { permissionMode: sessions.permissionMode, planModeEnabled: sessions.planModeEnabled } : {}),
          })
          .from(sessions)
          .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
          .leftJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
          .where(eq(sessions.id, sessionId))
          .limit(1);
        if (!caller) throw new Error('TASK_UNAVAILABLE');
        const input = deps.input(sessionId, selfRewind);
        const dispatchReceipt = resolveSendToSessionDispatchReceipt(call, input.dispatcherSessionId);
        const requestedReceiptStatus = call.server === 'cindy_helper' && call.tool === 'send_to_session'
          ? (call.args as Record<string, unknown> | null)?.receipt_status
          : undefined;
        if (requestedReceiptStatus !== undefined && (!dispatchReceipt || !readDispatchReceiptStatus(requestedReceiptStatus))) {
          rejectedDecision = {
            ok: false,
            errorCode: 'INVALID_ARGS',
            message: input.dispatcherSessionId
              ? `receipt_status only applies when replying to the task whose message started this turn (target_session_id "${input.dispatcherSessionId}"), and must be done, failed or blocked. Nothing was sent.`
              : 'receipt_status only applies when replying to the task whose message started this turn, and this turn was not started by another task. Nothing was sent.',
          };
          return null;
        }
        const sendingSession = deps.getSession(sessionId);
        const privateReturn = caller.privateTopicTarget && caller.source === 'desktop';
        const revisionCurrent = privateReturn ? captureSessionPermissionRevision(sessionId) : undefined;
        const permissionGeneration = privateReturn ? sendingSession?.stablePermissionModeState?.generation : undefined;
        const planGeneration = privateReturn ? sendingSession?.stablePlanModeState?.generation : undefined;
        const channelScope = readChannelToolScope({
          sessionId,
          sessionInstanceId: sendingSession?.instanceId,
        });
        let channelOwnerCurrent = channelScope?.requesterIsOwner === true;
        if (channelOwnerCurrent && channelScope?.assertCurrent) {
          try {
            channelScope.assertCurrent();
          } catch {
            channelOwnerCurrent = false;
          }
        }
        const sharedGuestTurn = activeSharedGuestTurnToken(sessionId);
        const sharedGuestActive = sharedGuestTurn !== undefined;
        const channelGuestActive = channelScope !== null && !channelOwnerCurrent;
        const scheduled = !caller.botId && caller.source !== 'bot' &&
          sendingSession?.getCurrentTurnOrigin()?.kind === 'scheduler';
        if (
          !caller.botId &&
          caller.source !== 'bot' &&
          caller.source !== 'scheduler' &&
          !sharedGuestActive &&
          !channelGuestActive &&
          !input.automatic && !scheduled && !dispatchReceipt && !(input.ownerInput && caller.privateTopicTarget)
        )
          return null;
        if (caller.botId && (caller.botStatus !== 'active' || caller.archivedAt !== null))
          throw new Error('BOT_SESSION_INACTIVE');
        const permission = input.permission;
        const coordinatorGuestActive =
          channelScope === null && !scheduled && !input.ownerInput && Boolean(input.automatic) && input.accountScoped === false;
        const subject = resolveHostExecutionSubject({
          accountScopeActive:
            channelScope !== null ? channelOwnerCurrent : !coordinatorGuestActive,
          outlet: caller.botId || caller.source === 'bot'
            ? 'companion'
            : channelScope !== null
              ? 'im-owner'
              : caller.source === 'scheduler'
                ? 'scheduler'
                : input.ownerInput
                  ? 'desktop'
                  : 'session-handoff',
          sessionId,
          botId: caller.botId,
          botLinkRole: caller.role,
          botRouteKey: caller.routeKey,
          channelNonOwner: channelGuestActive,
          fallbackExternalSurface: input.groupInput ? 'cloud-group' : undefined,
          sharedTaskGuest: caller.source === 'shared' || sharedGuestActive,
          sharedTaskGuestDelegation: sharedGuestActive && caller.source !== 'shared' &&
            isSessionDispatchAction(call) && deps.sharedTaskGuestsMayDelegate?.() === true,
        });
        const ownerInput = subject.zone === 'self' && input.ownerInput;
        const receiptRoute = !!dispatchReceipt &&
          subject.zone === 'self' && caller.role !== 'group' &&
          isReceiptRouteEligibleArgs(call.args);
        const policyVerdict = evaluateTaskActionPolicy(subject, {
          action: call,
          ownerDirectInput: ownerInput,
          permission,
          isReceiptReply: receiptRoute,
        });
        const runtimePermissionApplies =
          evaluateTaskActionPolicy(subject, { action: call, permission }).verdict === 'allow-runtime-permissions';
        const assertPermissionCurrent = () => {
          if (revisionCurrent?.() === false ||
            ((privateReturn || (runtimePermissionApplies && !receiptRoute)) && permission?.isCurrent?.() !== true))
            throw expired('The task permission changed.');
        };
        const useRuntimePermissions = policyVerdict.verdict === 'allow-runtime-permissions';
        const runtime = !useRuntimePermissions && subject.zone === 'self' && scheduled
          ? captureScheduledRuntime(sessionId, deps.getSession, expired)
          : null;
        const readOrcaTeam = async () => {
          if (
            subject.zone !== 'self' ||
            caller.botId ||
            caller.source === 'bot' ||
            caller.source === 'scheduler' ||
            call.server !== 'cindy_orca' ||
            !input.orcaSenderSessionId
          )
            return null;
          const [team] = await db.drizzle
            .select({ id: orcaTeams.id })
            .from(orcaTeams)
            .innerJoin(orcaWorkers, eq(orcaWorkers.teamId, orcaTeams.id))
            .where(
              and(
                eq(orcaTeams.leadSessionId, sessionId),
                eq(orcaTeams.status, 'active'),
                eq(orcaWorkers.sessionId, input.orcaSenderSessionId),
              ),
            )
            .limit(1);
          return team ?? null;
        };
        const orcaTeam = useRuntimePermissions ? null : await readOrcaTeam();
        const rewindSession = selfRewind && input.rewind ? deps.getSession(sessionId) : undefined;
        const rewindPermission = rewindSession?.stablePermissionModeState;
        const rewindPlan = rewindSession?.stablePlanModeState;
        const canRewind = !!(rewindSession && rewindPermission && rewindPlan && !rewindPlan.enabled &&
          rewindPermission.mode !== 'plan' && input.rewind);
        const permissionAtRewind = rewindPermission && { ...rewindPermission };
        const planAtRewind = rewindPlan && { ...rewindPlan };
        let rewindPhase: 'input' | 'stopped' | 'closed' = 'input';
        let rewindSignal = input.rewind?.signal;
        let idleKey = input.rewind?.idle ? input.key : undefined;
        let rewindRevoked = false;
        let rewindFinished = false;
        let unwatchRewind: (() => void) | undefined;
        const deliveryBaseline: LocalTaskActionDeliveryBaseline = {
          senderSessionId: sessionId,
          senderClearedAt: caller.clearedAt ?? null,
          senderClearBoundaryMs: input.clearBoundaryMs ?? null,
          ...(caller.botId ? { senderBotId: caller.botId } : {}),
          ...(orcaTeam && input.orcaSenderSessionId
            ? { orcaTeam: { teamId: orcaTeam.id, workerSessionId: input.orcaSenderSessionId } }
            : {}),
        };
        const assertDelegationCurrent = () => {
          if (sharedGuestActive && deps.sharedTaskGuestsMayDelegate?.() !== true)
            throw expired('Guest delegation was revoked.');
        };
        const assertSenderCurrent = revisionCurrent ? () => {
          if (!revisionCurrent() || !sendingSession || !permission) throw expired('The task permission changed.');
          const current = deps.getSession(sessionId);
          const check = (session: TaskActionSession) => {
            const stopping = session.stoppingDeliveryState;
            if (session === sendingSession && current === sendingSession && !stopping) {
              if (permission.isCurrent?.() !== true) throw expired('The task permission changed.');
              return;
            }
            const mode = stopping?.permission ?? session.stablePermissionModeState;
            const plan = stopping?.plan ?? session.stablePlanModeState;
            if (!mode || !plan || (mode.mode ?? 'ask') !== permission.permissionMode || plan.enabled !== permission.planModeEnabled ||
              (session === sendingSession && (mode.generation !== permissionGeneration || plan.generation !== planGeneration))) {
              throw expired('The task permission or plan mode changed.');
            }
          };
          check(sendingSession);
          if (current && current !== sendingSession) check(current);
        } : undefined;
        const verifyDelivery: TaskActionDeliveryGuard = () =>
          verifyLocalTaskActionDelivery({
            db,
            baseline: deliveryBaseline,
            assertHostOwnerCurrent: assertSenderCurrent,
            getSenderClearBoundaryMs: (id) => deps.input(id).clearBoundaryMs ?? null,
            expired,
            ...(canRewind
              ? {
                  selfRewind: {
                    permissionMode: caller.permissionMode,
                    planModeEnabled: caller.planModeEnabled,
                  },
                }
              : {}),
          });
        const assertDeliveryCurrent: TaskActionDeliveryGuard = sharedGuestActive
          ? async () => { await verifyDelivery(); assertDelegationCurrent(); }
          : verifyDelivery;
        if (assertSenderCurrent) assertDeliveryCurrent.assertSenderCurrent = assertSenderCurrent;
        if (!canRewind && !sharedGuestActive && caller.role !== 'group') {
          tagLocalTaskActionDeliveryGuard(assertDeliveryCurrent, deliveryBaseline);
        }
        const assertCurrentSync = () => {
          if (rewindPhase !== 'closed') {
            if (rewindPhase === 'stopped') runtime?.assertCurrent();
            else runtime?.assertInputCurrent();
            assertPermissionCurrent();
          }
          const current = deps.input(sessionId, selfRewind);
          if (isAppSessionBoundaryPending() || db !== tryGetDbClient())
            throw expired('The active account is changing.');
          if (activeSharedGuestTurnToken(sessionId) !== sharedGuestTurn)
            throw expired('The shared guest turn changed.');
          assertDelegationCurrent();
          if (channelScope !== null || sharedGuestActive) {
            if (readChannelToolScope({ sessionId, sessionInstanceId: deps.getSession(sessionId)?.instanceId }) !== channelScope) {
              throw expired('The active channel scope changed.');
            }
            if (channelScope?.assertCurrent) {
              try {
                channelScope.assertCurrent();
              } catch {
                throw expired('The active channel owner changed.');
              }
            }
          }
          if (canRewind) {
            const boundary = current.rewind;
            if (fingerprint !== taskActionFingerprint(call) || call.sessionId !== sessionId || call.server !== 'cindy_helper' ||
              rewindFinished || rewindRevoked || !boundary || boundary.generation !== input.rewind!.generation ||
              rewindSignal?.aborted || boundary.signal !== rewindSignal)
              throw expired('The rewind request changed.');
            if (rewindPhase === 'closed') {
              if (deps.getSession(sessionId) !== undefined) throw expired('The task runtime changed.');
            } else {
              const permission = rewindSession!.stablePermissionModeState, plan = rewindSession!.stablePlanModeState;
              if (deps.getSession(sessionId) !== rewindSession || !permission || !plan ||
                permission.generation !== permissionAtRewind!.generation || permission.mode !== permissionAtRewind!.mode ||
                plan.generation !== planAtRewind!.generation || plan.enabled !== planAtRewind!.enabled)
                throw expired('The task runtime or permission changed.');
            }
            if (rewindPhase !== 'input') {
              if (!boundary.locked || (idleKey !== undefined ? current.key !== idleKey :
                !boundary.idle && current.key !== input.key)) throw expired('The rewind state changed.');
              if (boundary.idle) idleKey = current.key;
              return;
            }
          }
          if (current.boundary !== input.boundary || current.key !== input.key)
            throw expired('The active input changed.');
        };
        const scope: TaskActionScope = {
          getUiLocale: deps.getUiLocale,
          key: input.key,
          ownerInput,
          delegated: !!orcaTeam || receiptRoute,
          ...(dispatchReceipt ? { dispatchReceipt: { ...dispatchReceipt, ...(receiptRoute ? { receiptRoute: true as const } : {}) } } : {}),
          ...(!ownerInput && !orcaTeam && !receiptRoute
            ? {
                deniedReason: describeTaskActionBlock({
                  tool: call.tool,
                  server: call.server,
                  source: caller.source,
                  permission,
                  dispatcherSessionId: input.dispatcherSessionId,
                  subject,
                }),
              }
            : {}),
          assertDeliveryCurrent,
          assertCurrentSync,
          assertCurrent: async () => {
            if (fingerprint !== taskActionFingerprint(call) ||
              (canRewind && (call.sessionId !== sessionId || call.server !== 'cindy_helper')))
              throw expired('The requested action changed.');
            await verifyDelivery();
            assertCurrentSync();
          },
          ...(canRewind ? {
            rewindTarget: { sessionId, clientId: rewindArgs.message_client_id! },
            rewindBoundary: async <T>(target: string, clientId: string, phase: 'stop' | 'native-close', operation: () => T | Promise<T>): Promise<T> => {
              if (target !== sessionId || clientId !== rewindArgs.message_client_id ||
                fingerprint !== taskActionFingerprint(call) || rewindPhase === 'closed')
                throw expired('The rewind target changed.');
              await scope.assertCurrent();
              assertCurrentSync();
              if (!deps.input(sessionId, true).rewind?.locked) throw expired('The rewind state changed.');
              if (phase === 'stop') {
                if (rewindPhase !== 'input') throw expired('The rewind state changed.');
                const result = operation();
                const next = deps.input(sessionId, true).rewind;
                if (!rewindSignal?.aborted || !next || next.signal === rewindSignal)
                  throw expired('The rewind state changed.');
                rewindSignal = next.signal;
                rewindPhase = 'stopped';
                await scope.assertCurrent();
                return await result;
              }
              if (!deps.input(sessionId, true).rewind?.idle) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
              const result = await operation();
              rewindPhase = 'closed';
              await scope.assertCurrent();
              return result;
            },
            startRewind: () => {
              unwatchRewind = watchCredentialGrantRevocation(sessionId, () => { rewindRevoked = true; });
            },
            finishRewind: () => { rewindFinished = true; unwatchRewind?.(); },
          } : {}),
        };
        if (useRuntimePermissions) {
          admittedScope = scope;
          return null;
        }
        if (runtime && !scope.delegated) {
          const review = await runtime.session.reviewHostPermissionAction({
            kind: 'other',
            description: JSON.stringify({
              toolName: `mcp__${call.server}__${call.tool}`,
              input: structuredClone(call.args),
              context: { source: 'scheduler', phase: 'triggered-continuation' },
            }),
          });
          const admission = await admitTaskAction(call, scope, fingerprint);
          if (hasGroupAttachments(call) || hasDirectGroupAttachments(call)) {
            if (!admission.ok) return { rejected: admission };
            if (review.verdict !== 'allow' && review.verdict !== 'ask') {
              return { rejected: { ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_REQUIRED', message: 'Scheduled action denied.' } };
            }
            return { scheduledAttachment: scope, fingerprint };
          }
          if (!admission.ok) {
            rejectedDecision = admission;
            return null;
          }
          if (review.verdict === 'allow' || (review.verdict === 'ask' &&
            await deps.confirm(sessionId, call.tool, structuredClone(call.args)))) {
            admittedScope = scope;
            return null;
          }
        }
        return scope;
      },
    })(call);
    return rejectedDecision ?? (decision.ok && admittedScope
      ? admitTaskAction(call, admittedScope, fingerprint) : decision);
  });
}
