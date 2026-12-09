import { and, desc, eq, isNull } from 'drizzle-orm';
import type { BotModelRoute } from '../../../shared/botModelChain.js';
import { readBotProjectMode } from '../../../shared/botProjectMode.js';
import { isIpcError } from '../../../shared/ipc-errors.js';
import { privateBotWorkspace } from '../../maker-ipc/botWorkspaceRuntime.js';
import { resolveBusinessSessionId } from '../../sessionIds.js';
import { getDbClient } from '../client/current.js';
import type { BotGroupsCreateLaneResult } from '../client/tx/types.js';
import { botProfileVersions, botProfiles, botSessionLinks, sessions } from '../schema.js';
import { openSession } from '../sessionOpening.js';
import { parseJson } from './botProfileWriterCore.js';
import { botSessionPayload, botSessionRouteFields } from './botSessionCore.js';

export type EnsureBotChannelLaneResult =
  | { ok: true; sessionId: string; created: boolean }
  | { ok: false; errorCode: 'BOT_UNAVAILABLE' | 'NO_MODEL'; message: string };

export async function findBotChannelLaneSession(botId: string, routeKey: string): Promise<string | null> {
  return findBotOwnedLaneSession(botId, routeKey, 'channel');
}

async function findBotOwnedLaneSession(
  botId: string,
  routeKey: string,
  role: 'channel',
  status: 'active' | 'archived' = 'active',
): Promise<string | null> {
  const [existing] = await getDbClient()
    .drizzle.select({ sessionId: botSessionLinks.sessionId })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(
      eq(botSessionLinks.botId, botId),
      eq(botSessionLinks.role, role),
      eq(botSessionLinks.routeKey, routeKey),
      isNull(botSessionLinks.archivedAt),
      eq(sessions.source, 'bot'),
      eq(sessions.status, status),
    ))
    .orderBy(desc(sessions.updatedAt))
    .limit(1);
  return existing?.sessionId ?? null;
}

export function createBotChannelLanes(ports: {
  captureOwner(): { userDataDir: string; assertCurrent(): void };
  primaryRoute(config: Record<string, unknown>): Promise<BotModelRoute | null>;
  restore(id: string): Promise<unknown>;
  syncLane(id: string): Promise<void>; syncLinked(id: string): Promise<void>;
  onDeletedArchive(id: string): void; created(id: string): void;
}) {
  async function resumeArchivedBotOwnedLaneSession(
    botId: string,
    routeKey: string,
    role: 'channel',
  ): Promise<string | null> {
    const archived = await findBotOwnedLaneSession(botId, routeKey, role, 'archived');
    if (!archived) return null;
    try {
      await ports.restore(archived);
    } catch (error) {
      if (!(isIpcError(error) && error.code === 'NOT_FOUND')) throw error;
      ports.onDeletedArchive(archived);
      return null;
    }
    return archived;
  }

  async function ensureBotChannelLaneSession(input: {
    botId: string;
    routeKey: string;
    title: string;
  }): Promise<EnsureBotChannelLaneResult> {
    return ensureBotOwnedLaneSession(input, 'channel');
  }

  async function ensureBotOwnedLaneSession(input: { botId: string; routeKey: string; title: string }, role: 'channel'): Promise<EnsureBotChannelLaneResult> {
    const owner = ports.captureOwner();
    const client = getDbClient();
    const db = client.drizzle;
    const existing = await findBotOwnedLaneSession(input.botId, input.routeKey, role)
      ?? await resumeArchivedBotOwnedLaneSession(input.botId, input.routeKey, role);
    if (existing) {
      await ports.syncLane(existing);
      owner.assertCurrent();
      return { ok: true, sessionId: existing, created: false };
    }
    const [profile] = await db.select().from(botProfiles).where(eq(botProfiles.id, input.botId)).limit(1);
    if (!profile || profile.status !== 'active') {
      return { ok: false, errorCode: 'BOT_UNAVAILABLE', message: '伙伴当前不可用' };
    }
    const [profileVersion] = await db
      .select()
      .from(botProfileVersions)
      .where(and(
        eq(botProfileVersions.botId, input.botId),
        eq(botProfileVersions.version, profile.currentVersion),
      ))
      .limit(1);
    if (!profileVersion) return { ok: false, errorCode: 'BOT_UNAVAILABLE', message: '伙伴资料版本不存在' };
    const config = parseJson(profileVersion.capabilitiesJson);
    const primaryRoute = await ports.primaryRoute(config);
    if (!primaryRoute) return { ok: false, errorCode: 'NO_MODEL', message: '伙伴还没有可用模型' };
    const workspace = await privateBotWorkspace(input.botId, readBotProjectMode(config), { ownerUserDataPath: () => owner.userDataDir });
    const now = Date.now();
    const sessionId = resolveBusinessSessionId(undefined);
    let result: BotGroupsCreateLaneResult;
    try {
      ({ value: result } = await openSession({
        id: sessionId, now, source: 'bot', assertCurrent: owner.assertCurrent,
        body: { title: input.title, ...workspace, ...botSessionRouteFields(config, primaryRoute) },
      }, row => client.tx<BotGroupsCreateLaneResult>('bots.createChannelLane', {
        botId: input.botId,
        routeKey: input.routeKey,
        session: botSessionPayload(row),
      })));
    } catch (cause) {
      if ((cause as { code?: unknown } | null)?.code === 'BOT_UNAVAILABLE'
        || (cause instanceof Error && cause.message.includes('伙伴当前不可用'))) {
        return { ok: false, errorCode: 'BOT_UNAVAILABLE', message: '伙伴当前不可用' };
      }
      throw cause;
    }
    owner.assertCurrent();
    if (result.permissionRepairCanonicalSessionId) {
      await ports.syncLinked(result.permissionRepairCanonicalSessionId);
      owner.assertCurrent();
    }
    if (result.created) ports.created(result.sessionId);
    return { ok: true, sessionId: result.sessionId, created: result.created };
  }

  return { ensure: ensureBotChannelLaneSession };
}
