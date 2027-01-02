import { and, eq } from 'drizzle-orm';
import { dbToMakerAgentKind, isPluginEngineKind, makerToDbAgentKind } from '../../shared/agentKindConversion.js';
import type { ModelGroupAgentKind, ModelGroupSessionListBindingView } from '../../shared/modelGroups.js';
import {
  parseScheduledModelBaseline,
  type ScheduledBaselinePermissionMode,
  type ScheduledModelBaseline,
} from '../../shared/scheduledModelBaseline';
import { getDbClient } from '../localDb/client/current.js';
import type { SessionRuntimeProjector } from '../localDb/mapper.js';
import { sessions } from '../localDb/schema.js';
import { createLogger } from '../logger.js';
import { clearModelGroupSessionState } from '../model-groups/sessionBindings.js';
import { localAccountBindingSlot, retargetScheduledModelBaseline, updateScheduledModelBaselineIfUnchanged, type ScheduledModelPreferencePatch } from './scheduledModelSelection';
import { clearSessionProvider } from '../maker-host/session-provider-store.js';
import { setSessionEffort, setSessionFastMode } from '../maker-host/session-effort-store.js';
import {
  captureSessionRuntimeControlOwnerEpoch,
  clearSessionRuntimeControlState,
  projectSessionRuntimeControl,
  sessionRuntimeControlOwnerEpochMatches,
  type SessionRuntimeProfile,
} from './sessionRuntimeControl.js';

const log = createLogger('session-runtime-projection');

export interface SessionRuntimeProjectionPorts {
  broadcastSessionPatched: typeof import('../localDb/ipc/sessions.js').broadcastSessionPatched;
  projectModelGroupBinding?: (
    sessionId: string,
    target: { agentKind?: string | null; providerId?: string | null; model?: string | null; agentDeviceId?: string | null; pendingModelChoice?: string | null; sdkSessionId?: string | null },
  ) => ModelGroupSessionListBindingView | undefined;
}

export function createSessionRuntimeProjection(ports: SessionRuntimeProjectionPorts) {
  const { broadcastSessionPatched, projectModelGroupBinding } = ports;

  const broadcastSessionRuntimeProjection = async (
    sessionId: string,
    baselineOverride?: SessionRuntimeProfile,
    opts?: { publishRowRoute?: boolean },
    assertCurrent?: () => void,
  ): Promise<void> => {
    assertCurrent?.();
    const [saved] = await getDbClient().drizzle
      .select({ value: sessions.scheduledModelBaseline, pendingModelChoice: sessions.pendingModelChoice, sdkSessionId: sessions.sdkSessionId }).from(sessions)
      .where(eq(sessions.id, sessionId)).limit(1);
    assertCurrent?.();
    const scheduledBaseline = parseScheduledModelBaseline(saved?.value);
    if (scheduledBaseline) {
      const projected = projectScheduledPreferences(sessionId, scheduledBaseline) as Record<string, unknown>;
      const effective = projected.runtimeEffective as SessionRuntimeProfile | undefined;
      const binding = projectModelGroupBinding?.(sessionId, {
        pendingModelChoice: saved?.pendingModelChoice,
        sdkSessionId: saved?.sdkSessionId,
        agentKind: effective ? makerToDbAgentKind(effective.agentKind) : (projected.agentKind as string | null | undefined),
        providerId: effective ? effective.providerId : (projected.providerId as string | null | undefined),
        model: effective ? effective.model : (projected.model as string | null | undefined),
        agentDeviceId: (effective?.agentDeviceId !== undefined
          ? effective.agentDeviceId
          : (projected.agentDeviceId as string | null | undefined)) ?? null,
      });
      broadcastSessionPatched(
        sessionId,
        { ...projected, ...binding },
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
      assertCurrent?.();
      if (!row) return;
      rowPermissionMode = row.permissionMode;
      if (row.agentKind === 'acp') {
        const binding = projectModelGroupBinding?.(sessionId, {
          pendingModelChoice: saved?.pendingModelChoice,
          sdkSessionId: saved?.sdkSessionId,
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
            fastMode: row.fastMode ?? false,
            ...(row.permissionMode ? { permissionMode: row.permissionMode } : {}),
            runtimeBaseline: null,
            runtimeEffective: null,
            runtimePending: null,
            runtimeBaselineRecoveryPending: false,
            ...binding,
          });
          return;
        }
        if (binding !== undefined) {
          broadcastSessionPatched(sessionId, { ...binding });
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
      sdkSessionId: saved?.sdkSessionId,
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
        ...binding,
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
        fastMode: saved.fastMode,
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
  projectScheduledPreferences(sessionId: string, saved: ScheduledModelBaseline): ReturnType<SessionRuntimeProjector>;
  runtimePluginsSelected(sessionId: string): boolean;
  projectModelGroupBinding?(
    sessionId: string,
    target: { agentKind?: string | null; providerId?: string | null; model?: string | null; agentDeviceId?: string | null; pendingModelChoice?: string | null; sdkSessionId?: string | null },
  ): ModelGroupSessionListBindingView | undefined;
}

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
        sdkSessionId: session.sdkSessionId,
        agentKind: session.agentKind,
        providerId: session.providerId?.trim() || null,
        model: session.model,
        agentDeviceId: session.agentDeviceId ?? null,
      });
      return { ...status, ...binding };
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
      sdkSessionId: session.sdkSessionId,
      agentKind: effective ? makerToDbAgentKind(effective.agentKind) : (projection.agentKind ?? session.agentKind),
      providerId: effective
        ? effective.providerId
        : (projection.providerId !== undefined ? projection.providerId : session.providerId?.trim() || null),
      model: effective ? effective.model : (projection.model ?? session.model),
      agentDeviceId: projectedAgentDeviceId ?? null,
    });
    return { ...projection, ...status, ...binding };
  };
}

export interface SessionRuntimeCleanupPorts {
  cancelDeferredQuietArchive(sessionId: string): void;
  forgetPendingModelSelection?: (sessionId: string) => void;
  cancelPendingRemoteStart(sessionId: string): void;
  cancelWorktreeProvisioning?(sessionId: string): void;
  discardWorkingDirectoryRecovery(sessionId: string): void;
  clearDeferredCredentialSelection(sessionId: string): void;
  onSessionArchived?: (sessionId: string) => void;
  broadcastSessionRuntimeProjection(sessionId: string): Promise<void>;
  log: { debug(message: string, context?: Record<string, unknown>): void };
}

export function createSessionRuntimeCleanup(ports: SessionRuntimeCleanupPorts): (sessionId: string) => void {
  const { cancelPendingRemoteStart, broadcastSessionRuntimeProjection, log } = ports;
  return (sessionId) => {
    ports.cancelDeferredQuietArchive(sessionId);
    cancelPendingRemoteStart(sessionId);
    ports.onSessionArchived?.(sessionId);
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
export function createUpdateScheduledPreference(ports: {
  broadcastSessionRuntimeProjection: ReturnType<typeof createSessionRuntimeProjection>['broadcastSessionRuntimeProjection'];
  onBaselineCleared?: (sessionId: string, baseline: ScheduledModelBaseline) => Promise<void>;
  releaseRemovedAccount?: (previous: ScheduledModelBaseline, next: ScheduledModelBaseline) => ScheduledModelBaseline;
}) {
  const { broadcastSessionRuntimeProjection, onBaselineCleared, releaseRemovedAccount } = ports;
  const updateScheduledPreference = async (
    sessionId: string,
    patch: ScheduledModelPreferencePatch | null,
    expectedBaseline?: string | null,
    repicked = false,
  ) => {
    const db = getDbClient().drizzle;
    const [row] = await db.select({ baseline: sessions.scheduledModelBaseline }).from(sessions)
      .where(eq(sessions.id, sessionId)).limit(1);
    const baseline = parseScheduledModelBaseline(row?.baseline);
    if (expectedBaseline !== undefined && row?.baseline !== expectedBaseline) return false;
    if (!baseline) return true;
    const patched = patch && { ...baseline, ...patch };
    const next = patched && repicked ? releaseRemovedAccount?.(baseline, patched) ?? patched : patched;
    const updated = await db.update(sessions).set({
      scheduledModelBaseline: next ? JSON.stringify(next) : null,
    }).where(and(eq(sessions.id, sessionId), eq(sessions.scheduledModelBaseline, row.baseline!)))
      .returning({ id: sessions.id });
    if (!updated.length) return false;
    if (patch === null) {
      await onBaselineCleared?.(sessionId, baseline);
    }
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

export function createRetireScheduledBaseline(ports: {
  broadcastSessionRuntimeProjection: ReturnType<typeof createSessionRuntimeProjection>['broadcastSessionRuntimeProjection'];
  resolvePermissionMode: (
    target: RetireScheduledBaselineTarget,
    savedMode: ScheduledBaselinePermissionMode,
  ) => Promise<ScheduledBaselinePermissionMode | undefined> | ScheduledBaselinePermissionMode | undefined;
  getLiveSession?: (sessionId: string) => {
    stablePermissionModeState?: { mode?: string | null } | null;
    setPermissionMode(mode: ScheduledBaselinePermissionMode): Promise<unknown>;
  } | null | undefined;
  closeSession: (sessionId: string) => Promise<unknown>;
  onBaselineCleared?: (sessionId: string, baseline: ScheduledModelBaseline) => Promise<void>;
}) {
  return async (
    sessionId: string,
    expectedBaseline: string,
    target: RetireScheduledBaselineTarget,
    assertCurrent?: () => void,
  ): Promise<boolean> => {
    const owner = captureSessionRuntimeControlOwnerEpoch();
    const db = getDbClient().drizzle;
    const [current] = await db.select({
      baseline: sessions.scheduledModelBaseline,
      permissionMode: sessions.permissionMode,
    }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (!current || current.baseline !== expectedBaseline) return false;
    const savedBaseline = parseScheduledModelBaseline(expectedBaseline);
    const savedMode = savedBaseline?.permissionMode;
    const nextPermissionMode = savedMode === undefined ? undefined : await ports.resolvePermissionMode(target, savedMode);
    if (!sessionRuntimeControlOwnerEpochMatches(owner)) return false;
    assertCurrent?.();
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
    if (savedBaseline) {
      await ports.onBaselineCleared?.(sessionId, savedBaseline);
    }
    if (nextPermissionMode) {
      const live = ports.getLiveSession?.(sessionId);
      if (live && live.stablePermissionModeState?.mode !== nextPermissionMode) {
        let rejected = false;
        await live.setPermissionMode(nextPermissionMode).catch(() => { rejected = true; });
        if (rejected && ports.getLiveSession?.(sessionId) === live) await ports.closeSession(sessionId);
      }
    }
    await ports.broadcastSessionRuntimeProjection(sessionId, undefined, { publishRowRoute: true });
    return true;
  };
}

function safeErrorCode(error: unknown): string {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'UNKNOWN';
}

export function createRetargetScheduledBaseline(ports: {
  broadcastSessionRuntimeProjection: ReturnType<typeof createSessionRuntimeProjection>['broadcastSessionRuntimeProjection'];
}) {
  return async (
    sessionId: string,
    expectedBaseline: string,
    target: Parameters<typeof retargetScheduledModelBaseline>[1],
    assertCurrent?: () => void,
  ): Promise<boolean> => {
    const saved = parseScheduledModelBaseline(expectedBaseline);
    if (!saved) return false;
    assertCurrent?.();
    const next = retargetScheduledModelBaseline(saved, target, localAccountBindingSlot);
    const updated = await updateScheduledModelBaselineIfUnchanged(getDbClient(), sessionId, next, expectedBaseline);
    if (!updated) return false;
    assertCurrent?.();
    await ports.broadcastSessionRuntimeProjection(sessionId, undefined, { publishRowRoute: true }, assertCurrent).catch((error) => {
      log.warn('scheduled baseline retarget projection failed', { sessionId, code: safeErrorCode(error) });
    });
    assertCurrent?.();
    return true;
  };
}
