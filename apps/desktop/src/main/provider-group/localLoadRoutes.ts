import { inArray } from 'drizzle-orm';
import type { DbClient } from '../localDb/client/DbClient.js';
import { sessions } from '../localDb/schema.js';
import { dbToMakerAgentKind } from '../../shared/agentKindConversion.js';
import { isPluginEngineKind } from '../../shared/pluginEngines.js';
import type { ProviderLocalLoadRoute } from './localLoad.js';

export async function readProviderLocalLoadRoutes(db: DbClient['drizzle'], sessionIds: readonly string[]): Promise<ProviderLocalLoadRoute[]> {
  const rows = await db
    .select({
      id: sessions.id,
      agentKind: sessions.agentKind,
      model: sessions.model,
      providerId: sessions.providerId,
      agentDeviceId: sessions.agentDeviceId,
      remoteHostId: sessions.remoteHostId,
    })
    .from(sessions)
    .where(inArray(sessions.id, [...sessionIds]));
  return rows
    .filter((row) => !isPluginEngineKind(row.agentKind))
    .map((row) => ({
      id: row.id,
      agentKind: dbToMakerAgentKind(row.agentKind),
      model: row.model ?? null,
      providerId: row.providerId ?? null,
      agentDeviceId: row.agentDeviceId ?? null,
      remoteHostId: row.remoteHostId ?? null,
    }));
}
