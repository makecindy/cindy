import { and, eq, isNull } from 'drizzle-orm';

import { dbToMakerEngineKind } from '../../shared/agentKindConversion.js';
import { getDbClient } from '../localDb/client/current';
import { sessions } from '../localDb/schema';
import { buildImDefaultRouteRecord, parseImDefaultRouteRecord } from '../im/shared/channelDefaultRoute.js';
import type { SessionRouteRow } from '../im/shared/channelDefaultRouteSync.js';

const HOOK_FINGERPRINT_PREFIX = '["hook",';
export const HOOK_REFOLLOW_FINGERPRINT = JSON.stringify(['hook', 'refollow']);

function isHookFingerprint(fp: string): boolean {
  if (fp.startsWith(HOOK_FINGERPRINT_PREFIX)) return true;
  try {
    const outer: unknown = JSON.parse(fp);
    return Array.isArray(outer) && typeof outer[0] === 'string'
      && outer[0].startsWith(HOOK_FINGERPRINT_PREFIX);
  } catch {
    return false;
  }
}

export function isHookDefaultRouteRow(row: SessionRouteRow): boolean {
  const record = parseImDefaultRouteRecord(row.imDefaultRoute);
  return row.status === 'active' && !row.remoteHostId && !row.orcaRole && !!row.model
    && !row.imBotContextId && !row.feishuBotAppId
    && record !== null && isHookFingerprint(record.fp);
}

export async function writeHookDefaultRouteRecord(sessionId: string, fingerprint: string): Promise<void> {
  const db = getDbClient();
  const [row] = await db.drizzle
    .select({
      agentKind: sessions.agentKind,
      model: sessions.model,
      providerId: sessions.providerId,
      agentDeviceId: sessions.agentDeviceId,
      effort: sessions.effort,
      imDefaultRoute: sessions.imDefaultRoute,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!row?.model || row.imDefaultRoute !== null) return;
  await db.drizzle
    .update(sessions)
    .set({
      imDefaultRoute: buildImDefaultRouteRecord(fingerprint, {
        agentKind: dbToMakerEngineKind(row.agentKind),
        model: row.model,
        providerId: row.providerId?.trim() || null,
        agentDeviceId: row.agentDeviceId ?? null,
        effort: row.effort ?? null,
      }),
    })
    .where(and(eq(sessions.id, sessionId), isNull(sessions.imDefaultRoute)));
}
