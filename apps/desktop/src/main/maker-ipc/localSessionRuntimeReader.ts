import type { EngineKind, Session, SessionMeta } from '@cindy/maker-core';
import type { SessionRuntimeSnapshot } from '@cindy/mcps';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { parsePluginEngineProviderId } from '../../shared/pluginEngineProviderId.js';
import { isPluginEngineEffort } from '../../shared/pluginEngines.js';
import type { SessionRuntimeResult } from './sessionControlService.js';

type LocalProfileRow = Pick<SessionMeta, 'model' | 'providerId' | 'effort' | 'permissionMode'> & {
  fastMode?: boolean | 'ultrafast' | null;
  agentDeviceId?: string | null;
};

export function projectAcpRuntimeProfiles(
  row: Omit<LocalProfileRow, 'permissionMode' | 'effort'> & { effort?: unknown },
  live?: Pick<Session, 'agentKind' | 'model'> & Partial<Pick<Session, 'getFastMode'>> | null,
) {
  const baseline = {
    agentKind: 'acp' as const, model: row.model,
    providerId: parsePluginEngineProviderId(row.providerId)?.providerId ?? null,
    agentDeviceId: row.agentDeviceId?.trim() || null,
    effort: isPluginEngineEffort(row.effort) ? row.effort : null, fastMode: row.fastMode ?? false,
  };
  return { baseline, effective: live?.agentKind === 'acp' ? {
    ...baseline, model: live.model, fastMode: live.getFastMode?.() ?? baseline.fastMode,
  } : baseline };
}

export function createLocalSessionRuntimeReader(deps: {
  readQueueBlock(id: string): Promise<SessionRuntimeSnapshot['queueBlock']>;
  readAcpTask(id: string): Promise<LocalProfileRow | null>;
  readActivity(id: string): Promise<SessionActivitySnapshot>;
  live(id: string): Pick<Session, 'agentKind' | 'model' | 'getTurnControlSnapshot'> & Partial<Pick<Session, 'getFastMode'>> | undefined;
  readControl(
    id: string,
    agentDeviceId: string | null,
  ): Promise<Pick<SessionRuntimeSnapshot<EngineKind>,
    'runtimeGeneration' | 'fallbackEnabled' | 'lastRouteChange' | 'pendingMutation' | 'routeSource' | 'contextTokens'>>;
  ownerGuard(): () => boolean;
  readOther(params: { targetSessionId: string }): Promise<SessionRuntimeResult>;
}) {
  return async (params: { targetSessionId: string }): Promise<
    { ok: true; runtime: SessionRuntimeSnapshot<EngineKind> } | Extract<SessionRuntimeResult, { ok: false }>
  > => {
    const id = params.targetSessionId;
    const current = deps.ownerGuard();
    const row = await deps.readAcpTask(id);
    const missing = { ok: false, errorCode: 'NOT_FOUND', message: `session ${id} not found` } as const;
    if (!current()) return missing;
    if (!row) {
      const result = await deps.readOther(params);
      return current() ? result : missing;
    }
    const agentDeviceId = typeof row.agentDeviceId === 'string' && row.agentDeviceId.trim()
      ? row.agentDeviceId.trim()
      : null;
    const [activity, control] = await Promise.all([deps.readActivity(id), deps.readControl(id, agentDeviceId)]);
    if (!current()) return missing;
    const queueBlock = await deps.readQueueBlock(id);
    if (!current()) return missing;
    const live = deps.live(id);
    const turn = live?.getTurnControlSnapshot();
    const { baseline, effective } = projectAcpRuntimeProfiles(row, live);
    return { ok: true, runtime: {
      queueBlock,
      ...activity, ...control, permissionMode: row.permissionMode,
      turnGeneration: turn?.turnGeneration ?? null, gracefulStopState: turn?.gracefulStopState ?? 'none',
      baselineProfile: baseline,
      effectiveProfile: effective,
    } };
  };
}
