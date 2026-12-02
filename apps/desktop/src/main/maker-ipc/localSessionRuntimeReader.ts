import type { EngineKind, Session, SessionMeta } from '@cindy/maker-core';
import type { SessionRuntimeSnapshot } from '@cindy/mcps';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { isPluginEngineProviderIdShape } from '../../shared/subscriptionAccounts.js';
import { isPluginEngineEffort } from '../../shared/pluginEngines.js';
import type { SessionRuntimeResult } from './sessionControlService.js';

type LocalProfileRow = Pick<SessionMeta, 'model' | 'providerId' | 'effort' | 'permissionMode'>;

/** Local MCP reads only. Catalog-backed controls and the remote handoff retain their own profiles. */
export function createLocalSessionRuntimeReader(deps: {
  readAcpTask(id: string): Promise<LocalProfileRow | null>;
  readActivity(id: string): Promise<SessionActivitySnapshot>;
  live(id: string): Pick<Session, 'agentKind' | 'model' | 'getTurnControlSnapshot'> | undefined;
  readControl(id: string): Promise<Pick<SessionRuntimeSnapshot,
    'runtimeGeneration' | 'fallbackEnabled' | 'lastRouteChange' | 'pendingMutation' | 'routeSource'>>;
  ownerGuard(): () => boolean;
  readOther(params: { targetSessionId: string; includeManualCompact?: boolean }): Promise<SessionRuntimeResult>;
}) {
  return async (params: { targetSessionId: string; includeManualCompact?: boolean }): Promise<
    { ok: true; runtime: SessionRuntimeSnapshot<EngineKind> } | Extract<SessionRuntimeResult, { ok: false }>
  > => {
    const id = params.targetSessionId;
    const current = deps.ownerGuard();
    const row = await deps.readAcpTask(id);
    const missing = { ok: false, errorCode: 'NOT_FOUND', message: `session ${id} not found` } as const;
    if (!current()) return missing;
    if (!row) return deps.readOther(params);
    const [activity, control] = await Promise.all([deps.readActivity(id), deps.readControl(id)]);
    if (!current()) return missing;
    const live = deps.live(id);
    const turn = live?.getTurnControlSnapshot();
    const baseline = {
      agentKind: 'acp' as const, model: row.model,
      providerId: isPluginEngineProviderIdShape(row.providerId) ? row.providerId : null,
      agentDeviceId: null, effort: isPluginEngineEffort(row.effort) ? row.effort : null, fastMode: false,
    };
    return { ok: true, runtime: {
      ...activity, ...control, permissionMode: row.permissionMode,
      turnGeneration: turn?.turnGeneration ?? null, gracefulStopState: turn?.gracefulStopState ?? 'none',
      baselineProfile: baseline,
      effectiveProfile: live?.agentKind === 'acp' ? { ...baseline, model: live.model } : baseline,
    } };
  };
}
