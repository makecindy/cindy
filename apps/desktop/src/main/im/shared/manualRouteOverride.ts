import { eq } from 'drizzle-orm';

import { dbToMakerEngineKind } from '../../../shared/agentKindConversion.js';
import {
  IM_DEFAULT_SETTINGS_CHANNELS,
  type ImDefaultSettingsChannel,
} from '../../../shared/imDefaultSettings.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState.js';
import { getDbClient } from '../../localDb/client/current';
import { sessions } from '../../localDb/schema';
import { createLogger } from '../../logger';
import {
  buildImManualRouteOverrideRecord,
  parseImDefaultRouteRecord,
  preserveImWorkspaceOrigin,
  type ImDefaultRoute,
} from './channelDefaultRoute';

const log = createLogger('im:default-route');

export async function markImSessionManualRouteOverride(sessionId: string): Promise<void> {
  const ownerScopeKey = activeOwnerScopeKey();
  const dbClient = getDbClient();
  const [row] = await dbClient
    .drizzle.select({
      source: sessions.source,
      status: sessions.status,
      remoteHostId: sessions.remoteHostId,
      orcaRole: sessions.orcaRole,
      agentKind: sessions.agentKind,
      model: sessions.model,
      providerId: sessions.providerId,
      agentDeviceId: sessions.agentDeviceId,
      effort: sessions.effort,
      feishuBotAppId: sessions.feishuBotAppId,
      imBotContextId: sessions.imBotContextId,
      imDefaultRoute: sessions.imDefaultRoute,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!row) return;
  if (row.status !== 'active' || row.remoteHostId || row.orcaRole || !row.model) return;
  const source = row.source;
  const personal = source && IM_DEFAULT_SETTINGS_CHANNELS.includes(source as ImDefaultSettingsChannel)
    && (source === 'feishu' ? !!row.feishuBotAppId : !!row.imBotContextId);
  const existing = parseImDefaultRouteRecord(row.imDefaultRoute);
  if (!personal && !existing) return;
  const route: ImDefaultRoute = {
    agentKind: dbToMakerEngineKind(row.agentKind),
    model: row.model,
    providerId: row.providerId?.trim() || null,
    agentDeviceId: row.agentDeviceId ?? null,
    effort: row.effort ?? null,
  };
  if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey) {
    throw new Error('app session owner changed before manual override marker write; retry the selection');
  }
  await dbClient
    .drizzle.update(sessions)
    .set({
      imDefaultRoute: buildImManualRouteOverrideRecord(
        route,
        preserveImWorkspaceOrigin(row.imDefaultRoute),
      ),
    })
    .where(eq(sessions.id, sessionId));
  log.info(
    `manual route override recorded session=...${sessionId.slice(-8)} ` +
      `(${route.agentKind}/${route.model}; stops following channel defaults)`,
  );
}
