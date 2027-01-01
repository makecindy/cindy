import { isCompanionShadowed } from '../companion-cloud/homes';
import { isCompanionModelUnavailableError } from '../companion-cloud/types';
import { officialCompanionLane } from './officialCompanionLane.js';
import { CompanionDispatchFailure } from './companionDispatchFailure.js';
import { eq } from 'drizzle-orm';
import { getDbClient } from '../localDb/client/current';
import { botProfiles, sessions } from '../localDb/schema';
import { ensureBotChannelLaneSession } from '../localDb/ipc/bots';
import { captureChannelAccount } from '../im/shared/openChannelSession';
import { throwIpcError } from '../utils/ipcValidate';

async function readActiveCompanionName(botId: string): Promise<string | null> {
  const [profile] = await getDbClient().drizzle
    .select({ status: botProfiles.status, displayName: botProfiles.displayName })
    .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
  return profile?.status === 'active' && !isCompanionShadowed(botId) ? profile.displayName : null;
}

export async function requireXCompanion(botId: string): Promise<void> {
  if (await readActiveCompanionName(botId) === null) throwIpcError('INVALID_PARAMS', 'Companion is unavailable');
}

export async function resolveOfficialCompanionTarget(provider: string, botId: string, externalKey: string, subject = '') {
  const assertAccount = captureChannelAccount();
  const companionName = await readActiveCompanionName(botId);
  if (companionName === null) throw new CompanionDispatchFailure('companion-unavailable', null);
  assertAccount();
  const { routeKey, title } = officialCompanionLane(provider, externalKey, subject);
  const lane = await ensureBotChannelLaneSession({ botId, routeKey, title }).catch((error: unknown) => {
    if (isCompanionModelUnavailableError(error)) throw new CompanionDispatchFailure('model-unavailable', companionName, error);
    throw error;
  });
  if (!lane.ok) {
    throw new CompanionDispatchFailure(lane.errorCode === 'NO_MODEL' ? 'no-model' : 'companion-unavailable', companionName);
  }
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
