import { and, eq, inArray, isNull } from 'drizzle-orm';
import { dbToMakerEngineKind, isPluginEngineKind, makerToDbEngineKind } from '../../shared/agentKindConversion.js';
import {
  isScheduledBaselinePermissionMode,
  parseScheduledModelBaseline,
  type ScheduledModelBaseline,
} from '../../shared/scheduledModelBaseline.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { agentDeviceRouteFields } from '../localDb/agentSwitchRows.js';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';
import type { SessionModelChoiceCommit } from '../localDb/sessionModelChoice.js';
import { readAgentSwitchSessionRow } from './agentSwitchDepsCore.js';
import type { MakerSessionAgentSwitchHandlerDeps } from './sessionAgentSwitchHandler.js';
import {
  clearNoopScheduledModelBaseline,
  writeScheduledModelBaselineIfProfileCurrent,
  type ScheduledModelSelection,
} from './scheduledModelSelection.js';
import { captureSessionRuntimeControlOwnerEpoch, sessionRuntimeControlOwnerEpochMatches } from './sessionRuntimeControl.js';
import type { createSessionRuntimeProjection } from './sessionRuntimeProjection.js';

export function createScheduledModelBaselineStore({ broadcastSessionRuntimeProjection }: {
  broadcastSessionRuntimeProjection: ReturnType<typeof createSessionRuntimeProjection>['broadcastSessionRuntimeProjection'];
}) {
  return {
    read: async (sessionId: string) => {
      const [row] = await getDbClient().drizzle.select({
        agentKind: sessions.agentKind, model: sessions.model, providerId: sessions.providerId,
        effort: sessions.effort, fastMode: sessions.fastMode, permissionMode: sessions.permissionMode,
        baseline: sessions.scheduledModelBaseline,
        pendingModelChoice: sessions.pendingModelChoice,
        agentDeviceId: sessions.agentDeviceId, source: sessions.source, sdkSessionId: sessions.sdkSessionId,
        status: sessions.status, botId: botProfiles.id, profileVersion: botProfiles.currentVersion,
      }).from(sessions)
        .leftJoin(botSessionLinks, and(eq(botSessionLinks.sessionId, sessions.id),
          isNull(botSessionLinks.archivedAt), inArray(botSessionLinks.role, ['canonical', 'group', 'channel', 'thread', 'routine'])))
        .leftJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
        .where(eq(sessions.id, sessionId)).limit(1);
      const savedBaseline = parseScheduledModelBaseline(row?.baseline);
      const permanentAgentKind = savedBaseline && !savedBaseline.pendingBotProfileVersion
        ? makerToDbEngineKind(savedBaseline.agentKind)
        : row?.agentKind;
      return row?.status === 'active' && !(isPluginEngineKind(permanentAgentKind) && row.source === 'bot') ? { baseline: row.baseline,
        pendingModelChoice: row.pendingModelChoice,
        profileRevision: row.botId ? JSON.stringify([row.botId, row.profileVersion]) : null, sdkSessionId: row.sdkSessionId, profile: {
        agentKind: dbToMakerEngineKind(row.agentKind), model: row.model, providerId: row.providerId,
        agentDeviceId: row.agentDeviceId,
        effort: row.effort, fastMode: row.agentKind === 'acp' ? false : row.fastMode,
        ...(isScheduledBaselinePermissionMode(row.permissionMode) ? { permissionMode: row.permissionMode } : {}),
      } } : null;
    },
    write: async (
      sessionId: string, baseline: ScheduledModelBaseline | null, profileRevision?: string | null,
      expectedBaseline: string | null = null, restoredProfile?: ScheduledModelSelection,
    ) => {
      const owner = captureSessionRuntimeControlOwnerEpoch();
      const client = getDbClient();
      if (baseline) {
        const written = await writeScheduledModelBaselineIfProfileCurrent(
          client, sessionId, baseline, profileRevision ?? null, expectedBaseline,
        );
        if (!sessionRuntimeControlOwnerEpochMatches(owner)) throw new Error('Account changed during scheduled model selection');
        if (written) await broadcastSessionRuntimeProjection(sessionId);
        return written;
      }
      const db = client.drizzle;
      const saved = restoredProfile ?? parseScheduledModelBaseline(expectedBaseline);
      if (!sessionRuntimeControlOwnerEpochMatches(owner)) throw new Error('Account changed during scheduled model selection');
      const updated = await db.update(sessions)
        .set({
          scheduledModelBaseline: null,
          ...(saved ? {
            agentKind: makerToDbEngineKind(saved.agentKind), model: saved.model,
            providerId: saved.providerId,
            ...agentDeviceRouteFields(saved.agentDeviceId),
            effort: isPluginEngineKind(saved.agentKind) && saved.effort === null
              ? ('' as typeof sessions.$inferInsert['effort'])
              : (saved.effort ?? undefined),
            fastMode: isPluginEngineKind(saved.agentKind) ? false : saved.fastMode,
            ...(saved.permissionMode ? { permissionMode: saved.permissionMode } : {}),
          } : {}),
        })
        .where(and(eq(sessions.id, sessionId), expectedBaseline === null
          ? isNull(sessions.scheduledModelBaseline) : eq(sessions.scheduledModelBaseline, expectedBaseline)))
        .returning({ id: sessions.id });
      if (!updated.length) return false;
      await broadcastSessionRuntimeProjection(sessionId, undefined, { publishRowRoute: true });
      return true;
    },
    clearNoop: async (sessionId: string, raw: string, baseline: ScheduledModelBaseline) => {
      const owner = captureSessionRuntimeControlOwnerEpoch();
      const cleared = await clearNoopScheduledModelBaseline(getDbClient(), sessionId, raw, baseline);
      if (!sessionRuntimeControlOwnerEpochMatches(owner)) throw new Error('Account changed during scheduled model selection');
      if (cleared) await broadcastSessionRuntimeProjection(sessionId, undefined, { publishRowRoute: true });
      return cleared;
    },
  };
}

export function createSameEngineModelChoicePreparer(deps: Required<Pick<MakerSessionAgentSwitchHandlerDeps,
  'resolveBuiltinPermissionMode' | 'admitPluginEngineTarget' | 'admitRemotePluginEngineTarget'>>) {
  return async (
    sessionId: string, model: string, providerId: string | null | undefined, commit: SessionModelChoiceCommit,
  ): Promise<SessionModelChoiceCommit> => {
    if (commit.scheduledBaseline === null) return commit;
    const owner = captureSessionRuntimeControlOwnerEpoch();
    const row = await readAgentSwitchSessionRow(sessionId);
    const scheduledBaseline = row?.scheduledModelBaseline ?? null;
    if (!row || (commit.scheduledBaseline !== undefined && commit.scheduledBaseline !== scheduledBaseline)) {
      throwIpcError('HARNESS_SWITCH_NOT_READY', 'Model selection changed; retry with the latest selection');
    }
    const savedMode = parseScheduledModelBaseline(scheduledBaseline)?.permissionMode;
    let permissionMode: SessionModelChoiceCommit['permissionMode'];
    if (savedMode !== undefined && savedMode !== row.permissionMode) {
      const agent = dbToMakerEngineKind(row.agentKind);
      if (agent === 'acp') {
        const target = { model, providerId: providerId ?? row.providerId ?? '', permissionMode: savedMode };
        const admitted = row.agentDeviceId
          ? await deps.admitRemotePluginEngineTarget(row.agentDeviceId, target)
          : await deps.admitPluginEngineTarget(target);
        if (isScheduledBaselinePermissionMode(admitted.permissionMode)) permissionMode = admitted.permissionMode;
      } else {
        permissionMode = deps.resolveBuiltinPermissionMode(agent, savedMode);
      }
    }
    if (!sessionRuntimeControlOwnerEpochMatches(owner)) throwIpcError('PRECONDITION_FAILED', 'Account changed while applying the route');
    return { ...commit, scheduledBaseline, ...(permissionMode !== row.permissionMode ? { permissionMode } : {}) };
  };
}
