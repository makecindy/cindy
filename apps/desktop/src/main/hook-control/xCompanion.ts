import { isCompanionShadowed } from '../companion-cloud/homes';
import { officialCompanionLane } from './officialCompanionLane.js';
import { eq } from 'drizzle-orm';
import { getDbClient } from '../localDb/client/current';
import { botProfiles, sessions } from '../localDb/schema';
import { ensureBotChannelLaneSession } from '../localDb/ipc/bots';
import { captureChannelAccount } from '../im/shared/openChannelSession';
import { throwIpcError } from '../utils/ipcValidate';

export async function requireXCompanion(botId: string): Promise<void> {
  const [profile] = await getDbClient().drizzle.select({ status: botProfiles.status })
    .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
  if (profile?.status !== 'active' || isCompanionShadowed(botId)) throwIpcError('INVALID_PARAMS', 'Companion is unavailable');
}

export async function resolveOfficialCompanionTarget(provider: string, botId: string, externalKey: string, subject = '') {
  const assertAccount = captureChannelAccount();
  await requireXCompanion(botId);
  assertAccount();
  const { routeKey, title } = officialCompanionLane(provider, externalKey, subject);
  const lane = await ensureBotChannelLaneSession({ botId, routeKey, title });
  if (!lane.ok) throw new Error(lane.message);
  assertAccount();
  const [row] = await getDbClient().drizzle.select({ workingDir: sessions.workingDir })
    .from(sessions).where(eq(sessions.id, lane.sessionId)).limit(1);
  assertAccount();
  if (!row?.workingDir) throw new Error('Companion workspace is unavailable');
  return { sessionId: lane.sessionId, workingDir: row.workingDir, ...(lane.created ? { initialTopicTitle: title } : {}) };
}

export function resolveXCompanionTarget(botId: string, externalKey: string, subject = '') {
  return resolveOfficialCompanionTarget('x', botId, externalKey, subject);
}
