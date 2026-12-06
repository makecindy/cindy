/**
 * The runtime projection of a task that the desktop broadcasts after a runtime change (model,
 * provider, effort, fast mode), the projector every task read goes through (mapper.ts
 * setSessionRuntimeProjector), the cleanup at a task's archive or delete (sessionRuntimeCleanup.ts
 * setSessionRuntimeCleanup), and the update of a scheduled task's saved preferences. Moved
 * verbatim out of register.ts so the Node Host runs the same steps; register.ts binds the ports.
 *
 * - A task with a saved scheduled baseline projects that baseline (scheduled preferences win over the
 *   task row); otherwise the task row, or the caller's baseline, through projectSessionRuntimeControl.
 * - updateScheduledPreference writes the saved baseline only when it is still the one the caller read
 *   (or when the caller passed none), then broadcasts the projection.
 *
 * The broadcast itself (localDb/ipc/sessions.ts, which loads Electron) comes in as a port.
 */
import { and, eq } from 'drizzle-orm';
import { dbToMakerAgentKind, dbToMakerEngineKind, isPluginEngineKind, makerToDbAgentKind } from '../../shared/agentKindConversion.js';
import type { ModelGroupAgentKind, ModelGroupSessionBindingView } from '../../shared/modelGroups.js';
import {
  parseScheduledModelBaseline,
  type ScheduledBaselinePermissionMode,
  type ScheduledModelBaseline,
} from '../../shared/scheduledModelBaseline';
import { getDbClient } from '../localDb/client/current.js';
import type { SessionRuntimeProjector } from '../localDb/mapper.js';
import { sessions } from '../localDb/schema.js';
import { clearModelGroupSessionState } from '../model-groups/sessionBindings.js';
import type { ScheduledModelPreferencePatch } from './scheduledModelSelection';
import { clearSessionProvider } from '../maker-host/session-provider-store.js';
import { setSessionEffort, setSessionFastMode } from '../maker-host/session-effort-store.js';
import {
  captureSessionRuntimeControlOwnerEpoch,
  clearSessionRuntimeControlState,
  projectSessionRuntimeControl,
  sessionRuntimeControlOwnerEpochMatches,
  type SessionRuntimeProfile,
} from './sessionRuntimeControl.js';

export interface SessionRuntimeProjectionPorts {
  broadcastSessionPatched: typeof import('../localDb/ipc/sessions.js').broadcastSessionPatched;
  projectModelGroupBinding?: (
    sessionId: string,
    target: { agentKind?: string | null; providerId?: string | null; model?: string | null; agentDeviceId?: string | null; pendingModelChoice?: string | null },
  ) => ModelGroupSessionBindingView | null | undefined;
}

/** broadcastSessionRuntimeProjection and projectScheduledPreferences, as register.ts declared them. */
export function createSessionRuntimeProjection(ports: SessionRuntimeProjectionPorts) {
  const { broadcastSessionPatched, projectModelGroupBinding } = ports;

  const broadcastSessionRuntimeProjection = async (
    sessionId: string,
    baselineOverride?: SessionRuntimeProfile,
    opts?: { publishRowRoute?: boolean },
  ): Promise<void> => {
    const [saved] = await getDbClient().drizzle
      .select({ value: sessions.scheduledModelBaseline, pendingModelChoice: sessions.pendingModelChoice }).from(sessions)
      .where(eq(sessions.id, sessionId)).limit(1);
    const scheduledBaseline = parseScheduledModelBaseline(saved?.value);
    if (scheduledBaseline) {
      const projected = projectScheduledPreferences(sessionId, scheduledBaseline) as Record<string, unknown>;
      const effective = projected.runtimeEffective as SessionRuntimeProfile | undefined;
      const binding = projectModelGroupBinding?.(sessionId, {
        pendingModelChoice: saved?.pendingModelChoice,
        agentKind: effective ? makerToDbAgentKind(effective.agentKind) : (projected.agentKind as string | null | undefined),
        providerId: effective ? effective.providerId : (projected.providerId as string | null | undefined),
        model: effective ? effective.model : (projected.model as string | null | undefined),
        agentDeviceId: (effective?.agentDeviceId !== undefined
          ? effective.agentDeviceId
          : (projected.agentDeviceId as string | null | undefined)) ?? null,
      });
      broadcastSessionPatched(
        sessionId,
        binding === undefined ? projected : { ...projected, modelGroupBinding: binding },
      );
      return;
    }
    let baseline = baselineOverride;
    let agentDeviceId = baseline?.agentDeviceId;
    let rowPermissionMode: string | null | undefined;
    if (!baseline) {
      const [row] = await getDbClient()
        .drizzle.select({
          agentKind: sessions.agentKind,
          agentDeviceId: sessions.agentDeviceId,
          model: sessions.model,
          providerId: sessions.providerId,
          effort: sessions.effort,
          fastMode: sessions.fastMode,
          permissionMode: sessions.permissionMode,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      if (!row) return;
      rowPermissionMode = row.permissionMode;
      // Plugin-engine tasks have no catalog runtime profile, but they still carry smart-routing
      // binding state (e.g. pending switch into a route, ACP member in a route, or detaching after
      // switching to ACP) so the renderer refreshes its managed-route indicator immediately.
      if (row.agentKind === 'acp') {
        const binding = projectModelGroupBinding?.(sessionId, {
          pendingModelChoice: saved?.pendingModelChoice,
          agentKind: row.agentKind,
          providerId: row.providerId?.trim() || null,
          model: row.model,
          agentDeviceId: row.agentDeviceId ?? null,
        });
        if (opts?.publishRowRoute) {
          broadcastSessionPatched(sessionId, {
            agentKind: 'acp',
            agentDeviceId: row.agentDeviceId ?? null,
            model: row.model,
            providerId: row.providerId?.trim() || null,
            effort: row.effort ?? '',
            fastMode: false as const,
            ...(row.permissionMode ? { permissionMode: row.permissionMode } : {}),
            // Explicit null survives JSON serialization over Device Link / Node Host SSE
            // so remote controllers clear stale built-in runtime projections instead of retaining them.
            runtimeBaseline: null,
            runtimeEffective: null,
            runtimePending: null,
            runtimeBaselineRecoveryPending: false,
            ...(binding !== undefined ? { modelGroupBinding: binding } : {}),
          });
          return;
        }
        if (binding !== undefined) {
          broadcastSessionPatched(sessionId, { modelGroupBinding: binding });
        }
        return;
      }
      agentDeviceId = row.agentDeviceId;
      baseline = {
        agentKind: dbToMakerAgentKind(row.agentKind),
        model: row.model,
        providerId: row.providerId?.trim() || null,
        effort: row.effort,
        fastMode: (row.fastMode === 'ultrafast' ? 'ultrafast' : row.fastMode === true),
      };
    }
    const projected = projectSessionRuntimeControl(sessionId, baseline, agentDeviceId) as Record<string, unknown>;
    const effective = (projected.runtimeEffective as SessionRuntimeProfile | undefined) ?? baseline;
    const binding = projectModelGroupBinding?.(sessionId, {
      pendingModelChoice: saved?.pendingModelChoice,
      agentKind: makerToDbAgentKind(effective.agentKind),
      providerId: effective.providerId,
      model: effective.model,
      agentDeviceId: (effective.agentDeviceId !== undefined ? effective.agentDeviceId : agentDeviceId) ?? null,
    });
    const rowRoutePatch = opts?.publishRowRoute
      ? {
          agentDeviceId: agentDeviceId ?? null,
          ...(rowPermissionMode ? { permissionMode: rowPermissionMode } : {}),
        }
      : null;
    broadcastSessionPatched(
      sessionId,
      {
        ...projected,
        ...(rowRoutePatch ?? {}),
        ...(binding !== undefined ? { modelGroupBinding: binding } : {}),
      },
    );
  };
  const projectScheduledPreferences = (sessionId: string, saved: ScheduledModelBaseline): ReturnType<SessionRuntimeProjector> => {
    const permissionProjection = saved.permissionMode ? { permissionMode: saved.permissionMode } : {};
    if (saved.agentKind === 'acp') {
      return {
        agentKind: 'acp' as unknown as NonNullable<ReturnType<SessionRuntimeProjector>['agentKind']>,
        ...(saved.agentDeviceId !== undefined ? { agentDeviceId: saved.agentDeviceId } : {}),
        model: saved.model,
        providerId: saved.providerId,
        effort: saved.effort ?? '',
        fastMode: false as const,
        ...permissionProjection,
        runtimeBaseline: null,
        runtimeEffective: null,
        runtimePending: null,
        runtimeBaselineRecoveryPending: false,
      };
    }
    const baseline: SessionRuntimeProfile = {
      agentKind: saved.agentKind, model: saved.model, providerId: saved.providerId,
      ...(saved.agentDeviceId !== undefined ? { agentDeviceId: saved.agentDeviceId } : {}),
      effort: saved.effort, fastMode: saved.fastMode,
    };
    return {
      ...projectSessionRuntimeControl(sessionId, baseline),
      agentKind: makerToDbAgentKind(baseline.agentKind),
      ...(baseline.agentDeviceId !== undefined ? { agentDeviceId: baseline.agentDeviceId } : {}),
      model: baseline.model,
      providerId: baseline.providerId,
      effort: baseline.effort ?? '',
      fastMode: baseline.fastMode,
      ...permissionProjection,
      runtimeBaseline: baseline,
      runtimeEffective: baseline,
      runtimePending: null,
      runtimeBaselineRecoveryPending: !saved.pendingBotProfileVersion,
    };
  };
  return { broadcastSessionRuntimeProjection, projectScheduledPreferences };
}

export interface SessionRuntimeProjectorPorts {
  pendingWorkerQuestion?(sessionId: string): boolean | undefined;
  /** createSessionRuntimeProjection's projectScheduledPreferences. */
  projectScheduledPreferences(sessionId: string, saved: ScheduledModelBaseline): ReturnType<SessionRuntimeProjector>;
  /** Whether the task has its own runtime plugin selection (the desktop reads runtime-plugin-settings). */
  runtimePluginsSelected(sessionId: string): boolean;
  /** Optional smart-routing binding view; omitted when undefined (e.g. guest/shared viewer or unbound). */
  projectModelGroupBinding?(
    sessionId: string,
    target: { agentKind?: string | null; providerId?: string | null; model?: string | null; agentDeviceId?: string | null; pendingModelChoice?: string | null },
  ): ModelGroupSessionBindingView | null | undefined;
}

/**
 * The task read projector, as register.ts passed it to setSessionRuntimeProjector: a task with a saved
 * scheduled baseline reads that baseline, any other task its row through projectSessionRuntimeControl
 * (the accepted runtime override, when there is one, is what it reads as effective).
 * Plugin-engine tasks have no catalog runtime profile, so the row's engine kind and model stay as
 * stored; projecting them would turn the task into Claude Code.
 */
export function createSessionRuntimeProjector(ports: SessionRuntimeProjectorPorts): SessionRuntimeProjector {
  const { projectScheduledPreferences, projectModelGroupBinding } = ports;
  return (session) => {
    const runtimePluginsSelected = ports.runtimePluginsSelected(session.id);
    const pending = ports.pendingWorkerQuestion?.(session.id);
    const status = { runtimePluginsSelected, ...(pending === undefined ? {} : { orcaHasPendingQuestion: pending }) };
    const baseline = parseScheduledModelBaseline(session.scheduledModelBaseline);
    if (!baseline && isPluginEngineKind(session.agentKind)) {
      const binding = projectModelGroupBinding?.(session.id, {
      pendingModelChoice: session.pendingModelChoice,
        agentKind: session.agentKind,
        providerId: session.providerId?.trim() || null,
        model: session.model,
        agentDeviceId: session.agentDeviceId ?? null,
      });
      return { ...status, ...(binding ? { modelGroupBinding: binding } : {}) };
    }
    const projection = baseline ? projectScheduledPreferences(session.id, baseline) : projectSessionRuntimeControl(session.id, {
      agentKind: dbToMakerAgentKind(session.agentKind),
      model: session.model,
      providerId: session.providerId?.trim() || null,
      effort: session.effort as SessionRuntimeProfile['effort'],
      fastMode: session.fastMode,
    }, session.agentDeviceId);
    const effective = projection.runtimeEffective as SessionRuntimeProfile | null | undefined;
    const projectedAgentDeviceId =
      effective?.agentDeviceId !== undefined
        ? effective.agentDeviceId
        : projection.agentDeviceId !== undefined
          ? projection.agentDeviceId
          : session.agentDeviceId;
    const binding = projectModelGroupBinding?.(session.id, {
      pendingModelChoice: session.pendingModelChoice,
      agentKind: effective ? makerToDbAgentKind(effective.agentKind) : (projection.agentKind ?? session.agentKind),
      providerId: effective
        ? effective.providerId
        : (projection.providerId !== undefined ? projection.providerId : session.providerId?.trim() || null),
      model: effective ? effective.model : (projection.model ?? session.model),
      agentDeviceId: projectedAgentDeviceId ?? null,
    });
    return { ...projection, ...status, ...(binding ? { modelGroupBinding: binding } : {}) };
  };
}

export interface SessionRuntimeCleanupPorts {
  forgetPendingModelSelection?: (sessionId: string) => void;
  /** A start of the task still in progress on another computer (remote-agent startRemote.ts). */
  cancelPendingRemoteStart(sessionId: string): void;
  /** Cancel any in-flight asynchronous worktree provisioning and clear its lock/state. */
  cancelWorktreeProvisioning?(sessionId: string): void;
  /** The working-directory recovery's memory of the task (workingDirectoryRecovery.discard). */
  discardWorkingDirectoryRecovery(sessionId: string): void;
  clearDeferredCredentialSelection(sessionId: string): void;
  /** createSessionRuntimeProjection's broadcastSessionRuntimeProjection. */
  broadcastSessionRuntimeProjection(sessionId: string): Promise<void>;
  log: { debug(message: string, context?: Record<string, unknown>): void };
}

/**
 * The cleanup at a task's archive or delete, as register.ts passed it to setSessionRuntimeCleanup
 * (cleanupSessionRuntimeForTerminalStatus runs it): the task's runtime control state (an accepted
 * runtime override included), provider, effort and Fast go, and the projection is pushed again.
 */
export function createSessionRuntimeCleanup(ports: SessionRuntimeCleanupPorts): (sessionId: string) => void {
  const { cancelPendingRemoteStart, broadcastSessionRuntimeProjection, log } = ports;
  return (sessionId) => {
    // 任务在另一台电脑上还没启动完：让那台停下，不再迟到地启动、跑完这一轮。
    cancelPendingRemoteStart(sessionId);
    ports.cancelWorktreeProvisioning?.(sessionId);
    ports.discardWorkingDirectoryRecovery(sessionId);
    ports.clearDeferredCredentialSelection(sessionId);
    clearSessionRuntimeControlState(sessionId);
    clearModelGroupSessionState(sessionId);
    ports.forgetPendingModelSelection?.(sessionId);
    clearSessionProvider(sessionId);
    setSessionEffort(sessionId, null);
    setSessionFastMode(sessionId, false);
    void broadcastSessionRuntimeProjection(sessionId).catch((error) => {
      log.debug('session runtime cleanup projection failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };
}
/** updateScheduledPreference, as register.ts declared it. */
export function createUpdateScheduledPreference(ports: {
  broadcastSessionRuntimeProjection: ReturnType<typeof createSessionRuntimeProjection>['broadcastSessionRuntimeProjection'];
}) {
  const { broadcastSessionRuntimeProjection } = ports;
  const updateScheduledPreference = async (
    sessionId: string,
    patch: ScheduledModelPreferencePatch | null,
    expectedBaseline?: string | null,
  ) => {
    const db = getDbClient().drizzle;
    const [row] = await db.select({ baseline: sessions.scheduledModelBaseline }).from(sessions)
      .where(eq(sessions.id, sessionId)).limit(1);
    const baseline = parseScheduledModelBaseline(row?.baseline);
    if (expectedBaseline !== undefined && row?.baseline !== expectedBaseline) return false;
    if (!baseline) return true;
    const updated = await db.update(sessions).set({
      scheduledModelBaseline: patch ? JSON.stringify({ ...baseline, ...patch }) : null,
    }).where(and(eq(sessions.id, sessionId), eq(sessions.scheduledModelBaseline, row.baseline!)))
      .returning({ id: sessions.id });
    if (!updated.length) return false;
    await broadcastSessionRuntimeProjection(
      sessionId,
      undefined,
      patch === null ? { publishRowRoute: true } : undefined,
    );
    return true;
  };
  return updateScheduledPreference;
}

export interface RetireScheduledBaselineTarget {
  agentKind: ModelGroupAgentKind;
  providerId: string;
  model: string;
  agentDeviceId: string | null;
}

/**
 * Retire an un-restored scheduled_model_baseline after pre-send smart routing has switched
 * the task onto an available route candidate. Restores any narrowed permissionMode when the
 * target harness supports it, then broadcasts the settled row projection.
 */
export function createRetireScheduledBaseline(ports: {
  broadcastSessionRuntimeProjection: ReturnType<typeof createSessionRuntimeProjection>['broadcastSessionRuntimeProjection'];
  resolvePermissionMode?: (
    target: RetireScheduledBaselineTarget,
    savedMode: ScheduledBaselinePermissionMode,
  ) => Promise<ScheduledBaselinePermissionMode | undefined> | ScheduledBaselinePermissionMode | undefined;
  getLiveSession?: (sessionId: string) => {
    stablePermissionModeState?: { mode?: string | null } | null;
    setPermissionMode(mode: ScheduledBaselinePermissionMode): Promise<unknown>;
  } | null | undefined;
}) {
  return async (
    sessionId: string,
    expectedBaseline: string,
    target: RetireScheduledBaselineTarget,
  ): Promise<boolean> => {
    const owner = captureSessionRuntimeControlOwnerEpoch();
    const db = getDbClient().drizzle;
    const [current] = await db.select({
      baseline: sessions.scheduledModelBaseline,
      permissionMode: sessions.permissionMode,
    }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (!current || current.baseline !== expectedBaseline) return false;
    const savedMode = parseScheduledModelBaseline(expectedBaseline)?.permissionMode;
    let nextPermissionMode: ScheduledBaselinePermissionMode | undefined;
    if (savedMode !== undefined && savedMode !== current.permissionMode) {
      nextPermissionMode = ports.resolvePermissionMode
        ? await ports.resolvePermissionMode(target, savedMode)
        : (dbToMakerEngineKind(target.agentKind) === 'acp' ? undefined : savedMode);
    }
    if (!sessionRuntimeControlOwnerEpochMatches(owner)) return false;
    const updated = await db.update(sessions).set({
      scheduledModelBaseline: null,
      ...(nextPermissionMode && nextPermissionMode !== current.permissionMode
        ? { permissionMode: nextPermissionMode }
        : {}),
    }).where(and(
      eq(sessions.id, sessionId),
      eq(sessions.status, 'active'),
      eq(sessions.scheduledModelBaseline, expectedBaseline),
    )).returning({ id: sessions.id });
    if (!updated.length) return false;
    if (nextPermissionMode && nextPermissionMode !== current.permissionMode) {
      const live = ports.getLiveSession?.(sessionId);
      if (live && live.stablePermissionModeState?.mode !== nextPermissionMode) {
        await live.setPermissionMode(nextPermissionMode).catch(() => {});
      }
    }
    await ports.broadcastSessionRuntimeProjection(sessionId, undefined, { publishRowRoute: true });
    return true;
  };
}
