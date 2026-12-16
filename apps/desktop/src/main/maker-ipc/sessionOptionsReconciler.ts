import { eq } from 'drizzle-orm';
import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import { dbToMakerEngineKind } from '../../shared/agentKindConversion.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import type { MakerSessionCreateOpts as CreateOpts } from './sessionRequest.js';
import type { createLogger } from '../logger.js';

export type SessionExecutionRow = Partial<Pick<typeof sessions.$inferSelect,
  'agentKind' | 'model' | 'sdkSessionId' | 'providerId' | 'effort' | 'fastMode' |
  'permissionMode' | 'planModeEnabled' | 'agentDeviceId' | 'remoteHostId' | 'workingDir' | 'source'>> & Pick<typeof sessions.$inferSelect, 'model'>;

export async function readSessionExecutionRow(sessionId: string): Promise<SessionExecutionRow | undefined> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({
      workingDir: sessions.workingDir,
      source: sessions.source,
      agentKind: sessions.agentKind,
      model: sessions.model,
      sdkSessionId: sessions.sdkSessionId,
      providerId: sessions.providerId,
      effort: sessions.effort,
      fastMode: sessions.fastMode,
      permissionMode: sessions.permissionMode,
      planModeEnabled: sessions.planModeEnabled,
      agentDeviceId: sessions.agentDeviceId,
      remoteHostId: sessions.remoteHostId,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return row;
}

export function createSessionOptionsReconciler(deps: {
  log: Pick<ReturnType<typeof createLogger>, 'warn'>;
  readSession?: (sessionId: string) => Promise<SessionExecutionRow | null | undefined>;
}) {
  const { log } = deps;
  const loadSession = deps.readSession ?? readSessionExecutionRow;
  return async function reconcileCreateOptsAgainstDb(sessionId: string, co: CreateOpts): Promise<void> {
    try {
      const row = await loadSession(sessionId);
      if (!row) return;
      if (!co.remoteHostId && !row.remoteHostId) {
        co.agentDeviceId = row.agentDeviceId ?? undefined;
      }
      const dbMakerKind = dbToMakerEngineKind(row.agentKind);
      if (co.agentKind !== dbMakerKind) {
        log.warn('lazy-create: createOpts agentKind drifted from DB (agent switch); reconciling', {
          sessionId,
          staleAgentKind: co.agentKind,
          dbAgentKind: dbMakerKind,
        });
        co.agentKind = dbMakerKind;
      }
      co.model = row.model ?? undefined;
      co.resumeSessionId = row.sdkSessionId ?? undefined;
      if (!row.sdkSessionId && co.vendorOptions) {
        const freshVendorOptions = { ...co.vendorOptions };
        for (const key of ['resumeSessionAt', 'forkSession', 'threadId', 'tailTurnsToDrop']) {
          delete freshVendorOptions[key];
        }
        co.vendorOptions =
          Object.keys(freshVendorOptions).length > 0 ? freshVendorOptions : undefined;
      }
      co.providerId = row.providerId;
      co.effort = (row.effort ?? undefined) as CreateOpts['effort'];
      co.fastMode = (row.fastMode ?? false);
      co.permissionMode = permissionModeOrAsk(row.permissionMode);
      co.planMode = row.planModeEnabled === true;
    } catch (error) {
      log.warn('lazy-create: DB reconciliation failed; refusing stale native bootstrap', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };
}
