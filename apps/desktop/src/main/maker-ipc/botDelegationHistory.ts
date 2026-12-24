import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';

import { getDbClient } from '../localDb/client/current.js';
import { botDelegations, botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';
import type {
  BotDelegationArtifact,
  BotDelegationListResult,
  BotDelegationStatus,
  BotDelegationView,
} from '../../shared/botDelegation.js';

type DelegationRow = typeof botDelegations.$inferSelect;

function parseJson(value: string | null | undefined, fallback: unknown): unknown {
  try { return JSON.parse(value ?? '') as unknown; } catch { return fallback; }
}

function parseRecord(value: string | null | undefined): Record<string, unknown> {
  const parsed = parseJson(value, {});
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

function parseStringArray(value: string | null | undefined): string[] {
  const parsed = parseJson(value, []);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
}

function parseArtifacts(value: string | null | undefined): BotDelegationArtifact[] {
  const parsed = parseJson(value, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((item) => {
    const artifact = item as Partial<BotDelegationArtifact> | null;
    return artifact && typeof artifact === 'object'
      && typeof artifact.path === 'string' && typeof artifact.absolutePath === 'string'
      && ['added', 'modified', 'deleted', 'renamed'].includes(artifact.status ?? '')
      ? [artifact as BotDelegationArtifact] : [];
  });
}

function viewStatus(row: Pick<DelegationRow, 'status' | 'lastError'>): BotDelegationStatus {
  return row.status === 'failed' && /^TIMEOUT(?:_|:)/i.test(row.lastError ?? '') ? 'timed-out' : row.status;
}

export async function listBotDelegationHistory(callerSessionId: string, client = getDbClient()): Promise<BotDelegationListResult> {
  const db = client.drizzle;
  const [caller] = await db
    .select({
      botId: botSessionLinks.botId,
      role: botSessionLinks.role,
      routeKey: botSessionLinks.routeKey,
      sessionStatus: sessions.status,
      sessionSource: sessions.source,
      profileStatus: botProfiles.status,
    })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(eq(botSessionLinks.sessionId, callerSessionId))
    .limit(1);
  if (!caller
    || caller.sessionSource !== 'bot'
    || (caller.sessionStatus !== 'active' && caller.sessionStatus !== 'archived')
    || caller.profileStatus === 'deleting'
    || !['canonical', 'history', 'thread', 'routine', 'delegation', 'group'].includes(caller.role)) {
    return { ok: false, errorCode: 'NOT_A_BOT_SESSION', message: '当前任务不属于任何伙伴' };
  }
  const originRoute = caller.role === 'group' ? '$.groupOriginRoute' : caller.role === 'thread' ? '$.threadOriginRoute' : null;
  const rows = await db
    .select()
    .from(botDelegations)
    .where(and(
      eq(botDelegations.requestingBotId, caller.botId),
      originRoute
        ? sql`CASE WHEN json_valid(${botDelegations.permissionSnapshotJson}) THEN
            json_extract(${botDelegations.permissionSnapshotJson}, ${originRoute}) = ${caller.routeKey}
            ELSE 0 END`
        : undefined,
    ))
    .orderBy(desc(botDelegations.createdAt));
  const targetIds = [...new Set(rows.flatMap((row) => row.targetBotId ? [row.targetBotId] : []))];
  const childIds = rows.flatMap((row) => row.childSessionId ? [row.childSessionId] : []);
  const [profiles, children] = await Promise.all([
    targetIds.length
      ? db.select({ id: botProfiles.id, displayName: botProfiles.displayName }).from(botProfiles).where(inArray(botProfiles.id, targetIds))
      : [],
    childIds.length
      ? db.select({ id: sessions.id, title: sessions.title }).from(sessions).where(inArray(sessions.id, childIds))
      : [],
  ]);
  const names = new Map(profiles.map((profile) => [profile.id, profile.displayName]));
  const titles = new Map(children.map((child) => [child.id, child.title]));
  const firstLine = (row: DelegationRow) => row.objective.trim().split('\n')[0] ?? '';
  return {
    ok: true,
    delegations: rows.map((row): BotDelegationView => ({
      id: row.id,
      requestingBotId: row.requestingBotId,
      targetBotId: row.targetBotId,
      targetBotName: row.targetBotId ? (names.get(row.targetBotId) ?? row.targetBotId) : 'Cindy',
      parentSessionId: row.parentSessionId,
      childSessionId: row.childSessionId,
      title: row.childSessionId ? (titles.get(row.childSessionId) ?? firstLine(row)) : firstLine(row),
      objective: row.objective,
      contextRefs: parseStringArray(row.contextRefsJson),
      permissionSnapshot: parseRecord(row.permissionSnapshotJson),
      lineage: parseStringArray(row.lineageJson),
      targetProfileVersion: row.targetProfileVersion,
      depth: row.depth,
      status: viewStatus(row),
      pendingInteraction: null,
      resultSummary: row.resultSummary,
      artifacts: parseArtifacts(row.outputArtifactsJson),
      lastError: row.lastError,
      createdAt: row.createdAt,
      acceptedAt: row.acceptedAt,
      completedAt: row.completedAt,
      updatedAt: row.updatedAt,
    })),
  };
}

export async function listBotDelegationChildIds(botId: string, client = getDbClient()): Promise<string[]> {
  const rows = await client.drizzle
    .select({ childSessionId: botDelegations.childSessionId })
    .from(botDelegations)
    .where(and(eq(botDelegations.requestingBotId, botId), isNotNull(botDelegations.childSessionId)));
  return [...new Set(rows.flatMap((row) => row.childSessionId ? [row.childSessionId] : []))].sort();
}

const DELEGATION_CHILD_ID_BATCH = 200;

export async function listBotDelegationChildIdsForBots(
  botIds: readonly string[],
  client = getDbClient(),
): Promise<Map<string, string[]>> {
  const byBot = new Map<string, Set<string>>(botIds.map((botId) => [botId, new Set<string>()]));
  for (let start = 0; start < botIds.length; start += DELEGATION_CHILD_ID_BATCH) {
    const rows = await client.drizzle
      .select({ botId: botDelegations.requestingBotId, childSessionId: botDelegations.childSessionId })
      .from(botDelegations)
      .where(and(
        inArray(botDelegations.requestingBotId, botIds.slice(start, start + DELEGATION_CHILD_ID_BATCH)),
        isNotNull(botDelegations.childSessionId),
      ));
    for (const row of rows) if (row.childSessionId) byBot.get(row.botId)?.add(row.childSessionId);
  }
  return new Map([...byBot].map(([botId, ids]) => [botId, [...ids].sort()]));
}

export async function hasExplicitSessionTaskModel(sessionId: string): Promise<boolean> {
  const [row] = await getDbClient().drizzle
    .select({ permissionSnapshotJson: botDelegations.permissionSnapshotJson })
    .from(botDelegations)
    .where(eq(botDelegations.childSessionId, sessionId))
    .limit(1);
  return !!parseRecord(row?.permissionSnapshotJson).taskModelOverride;
}
