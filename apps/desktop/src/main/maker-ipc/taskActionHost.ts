import { createLogger } from '../logger.js';
import { and, eq } from 'drizzle-orm';
import type { ToolCallAuthorizer } from '@cindy/mcps';
import type { Session } from '@cindy/maker-core';
import {
  botProfiles,
  botSessionLinks,
  sessions,
  orcaTeams,
  orcaWorkers,
} from '../localDb/schema.js';
import { tryGetDbClient } from '../localDb/client/current.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { watchCredentialGrantRevocation } from '../remote-agent/executor/credentialGrants.js';
import {
  admitTaskAction,
  isolateTaskActionAuthorizer,
  createTaskActionAuthorizer,
  TaskActionAuthorizationError,
  type TaskActionConfirmation,
  taskActionFingerprint,
  type TaskActionScope,
} from './taskActionAuthorization.js';

const log = createLogger('task-action');

type TaskActionSession = Pick<Session,
  'stablePermissionModeState' | 'stablePlanModeState' |
  'getCurrentTurnOrigin' | 'reviewHostPermissionAction'> & { readonly instanceId?: string };


/** The live turn identifies a continuation, not consent. Only its existing
 * permission reviewer may approve the exact action against restored user intent. */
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

/** Adapt the shared gate to Host facts. No transcript parsing or Agent-supplied approval fields. */
export function createDesktopTaskActionAuthorizer(deps: {
  getUiLocale?: TaskActionScope['getUiLocale'];
  input(sessionId: string, forSelfRewind?: boolean): {
    key: string;
    ownerInput: boolean;
    automatic?: boolean;
    orcaSenderSessionId?: string;
    /** Live runtime facts only; never persisted preferences or tool arguments. */
    permission?: {
      permissionMode: string;
      planModeEnabled?: boolean;
      isCurrent?: () => boolean;
    } | null;
    boundary: string;
    /** The coordinator's in-memory /clear fence; it can be ahead of `sessions.cleared_at`. */
    clearBoundaryMs?: number | null;
    /** Read lazily only for an exact self rewind; the coordinator owns these facts. */
    rewind?: { generation: number; signal: AbortSignal; locked: boolean; idle: boolean };
  };
  getSession(sessionId: string): TaskActionSession | undefined;
  confirm(sessionId: string, tool: string, args: unknown, context?: TaskActionConfirmation): Promise<boolean>;
}): ToolCallAuthorizer {
  return isolateTaskActionAuthorizer(async (call) => {
    // Per invocation: a concurrent automatic call must never inherit owner evidence.
    let admittedScope: TaskActionScope | null = null;
    let rejectedDecision: Awaited<ReturnType<ToolCallAuthorizer>> | null = null;
    const fingerprint = taskActionFingerprint(call);
    // Fixed host descriptions only. Arguments and message contents stay out of diagnostics.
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
      capture: async (call) => {
        if (!call.sessionId) throw new Error('TASK_UNAVAILABLE');
        const sessionId = call.sessionId;
        const db = tryGetDbClient();
        if (!db || isAppSessionBoundaryPending()) throw new Error('HOST_NOT_READY');
        const [caller] = await db.drizzle
          .select({
            source: sessions.source,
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
          .where(eq(sessions.id, sessionId))
          .limit(1);
        if (!caller) throw new Error('TASK_UNAVAILABLE');
        const input = deps.input(sessionId, selfRewind);
        const scheduled = !caller.botId && caller.source !== 'bot' &&
          deps.getSession(sessionId)?.getCurrentTurnOrigin()?.kind === 'scheduler';
        // User-authored ordinary work retains the existing Agent permission flow.
        if (
          !caller.botId &&
          caller.source !== 'bot' &&
          caller.source !== 'scheduler' &&
          !input.automatic && !scheduled
        )
          return null;
        if (caller.botId && (caller.botStatus !== 'active' || caller.archivedAt !== null))
          throw new Error('BOT_SESSION_INACTIVE');
        // Teammates use the same task flow as ordinary tasks: any task can already open a
        // Full Access task, so a teammate-only gate would protect nothing (2026-11-08).
        const ownerInput = input.ownerInput;
        // All execution modes use the normal runtime permission flow, including
        // automatic/resumed turns. Do not ask for owner consent a second time.
        // Shared guests keep their own boundary.
        // This is the Host admission snapshot, not an upstream approval receipt.
        // Its revocation lifetime starts here; the approval-to-Host handoff keeps
        // ordinary session semantics and is not made atomic by this gate.
        const permission = input.permission;
        const runtimePermissionApplies = caller.source !== 'shared'
          && ['bypassPermissions', 'auto', 'ask', 'default', 'acceptEdits'].includes(permission?.permissionMode ?? '')
          && permission != null
          && permission.planModeEnabled === false
          && permission.isCurrent?.() === true;
        const assertPermissionCurrent = () => {
          if (runtimePermissionApplies && permission?.isCurrent?.() !== true)
            throw expired('The task permission changed.');
        };
        const useRuntimePermissions = ownerInput || runtimePermissionApplies;
        // Retain scheduled-review recovery only when no live runtime decision can
        // be reused. A current permission flow must never be reviewed twice.
        const runtime = !useRuntimePermissions && scheduled
          ? captureScheduledRuntime(sessionId, deps.getSession, expired)
          : null;
        // A real Worker report continues its ordinary Lead's existing team. It
        // cannot authorize helper writes to unrelated tasks or create a new team.
        const readOrcaTeam = async () => {
          if (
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
        // An admitted message outlives the turn that sent it. Delivery stops only on
        // real revocation: account switch, sender cleared or deleted, companion paused
        // or archived, or team changed. The sender's live
        // Session incarnation, input generation and permission/Plan generation gate
        // executing this call (assertCurrent), never an already queued message.
        // The captured database client is the owner identity. A held app-session boundary alone
        // proves nothing: a same-owner Ghost projection repair holds it too. While it is pending
        // a delivery check cannot be answered, which is a failed check (kept for retry), not a
        // revocation; once the client is replaced the next check proves the owner changed.
        const assertSameOwner = (revokedAs: string) => {
          if (db !== tryGetDbClient()) throw revokedAs === 'TASK_ACTION_AUTHORIZATION_EXPIRED'
            ? expired('The active account changed.') : new Error(revokedAs);
          if (isAppSessionBoundaryPending()) throw new Error('HOST_NOT_READY');
        };
        const assertDeliveryCurrent = async () => {
          assertSameOwner('TASK_ACTION_AUTHORIZATION_EXPIRED');
          const [fresh] = await db.drizzle
            .select({
              status: sessions.status,
              clearedAt: sessions.clearedAt,
              botStatus: botProfiles.status,
              archivedAt: botSessionLinks.archivedAt,
              ...(selfRewind ? { permissionMode: sessions.permissionMode, planModeEnabled: sessions.planModeEnabled } : {}),
            })
            .from(sessions)
            .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
            .leftJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
            .where(eq(sessions.id, sessionId))
            .limit(1);
          if (!fresh || fresh.status === 'deleted') throw expired('The sending task was deleted.');
          if (fresh.clearedAt !== caller.clearedAt) throw expired('The sending task was cleared.');
          if (caller.botId && (fresh.botStatus !== 'active' || fresh.archivedAt !== null))
            throw expired('The sending teammate is inactive.');
          if (canRewind && (fresh.permissionMode !== caller.permissionMode || fresh.planModeEnabled !== caller.planModeEnabled))
            throw expired('The task permission or plan mode changed.');
          // /clear moves the coordinator's fence before persisting cleared_at, and persisting may
          // fail, so the sender's clear is also read from memory. A persisted boundary loaded late
          // (restart) is no newer than what admission already saw in the database.
          const clearedInMemory = deps.input(sessionId).clearBoundaryMs;
          if (clearedInMemory != null && clearedInMemory > Math.max(input.clearBoundaryMs ?? 0, caller.clearedAt ?? 0))
            throw expired('The sending task was cleared.');
          if (orcaTeam) {
            if ((await readOrcaTeam())?.id !== orcaTeam.id)
              throw expired('The team changed.');
          }
          assertSameOwner('OWNER_SCOPE_CHANGED');
        };
        const assertCurrentSync = () => {
          if (rewindPhase !== 'closed') {
            if (rewindPhase === 'stopped') runtime?.assertCurrent();
            else runtime?.assertInputCurrent();
            assertPermissionCurrent();
          }
          const current = deps.input(sessionId, selfRewind);
          if (
            isAppSessionBoundaryPending() || db !== tryGetDbClient()
          ) throw expired('The active account is changing.');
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
          delegated: !!orcaTeam,
          assertDeliveryCurrent,
          assertCurrentSync,
          assertCurrent: async () => {
            if (fingerprint !== taskActionFingerprint(call) ||
              (canRewind && (call.sessionId !== sessionId || call.server !== 'cindy_helper')))
              throw expired('The requested action changed.');
            await assertDeliveryCurrent();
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
                // Stop itself is synchronous. Capture its new abort fence before yielding;
                // another Stop, /clear or input boundary must never be mistaken for ours.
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
          // Owner requests and live execution modes use the normal Agent permission flow.
          // Retain delivery evidence so queues and later deliveries work too.
          admittedScope = scope;
          return null;
        }
        if (runtime && !scope.delegated) {
          // Session reuses Full Access / Auto / Ask and the owning task's restored
          // user intent. Do not turn scheduled text into a fresh owner request.
          const review = await runtime.session.reviewHostPermissionAction({
            kind: 'other',
            description: JSON.stringify({
              toolName: `mcp__${call.server}__${call.tool}`,
              input: structuredClone(call.args),
              // Host timing fact, not a grant: setup may have asked to wait
              // for a trigger which has now occurred. Owner scope still applies.
              context: { source: 'scheduler', phase: 'triggered-continuation' },
            }),
          });
          // A stale review must not open a confirmation for a newer task/input.
          const admission = await admitTaskAction(call, scope, fingerprint);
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
