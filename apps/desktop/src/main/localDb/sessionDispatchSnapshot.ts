import type { FastMode } from '@cindy/maker-shared';
import { eq, sql } from 'drizzle-orm';
import { sessions } from './schema.js';
import { getDbClient } from './client/current.js';
import { createLogger } from '../logger.js';
import { historyCompanionJson, parseHistoryCompanion } from './historyCompanion.js';

const log = createLogger('sessions');

export async function readSessionSource(sessionId: string): Promise<string | null> {
  const [row] = await getDbClient()
    .drizzle.select({ source: sessions.source })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return row?.source ?? null;
}

export interface SessionRowSnapshot {
  status: string;
  permissionMode?: string | null;
  planModeEnabled?: boolean | null;
  title: string | null;
  userSendAt: number | null;
  workingDir: string | null;
  worktreePath?: string | null;
  projectDir?: string | null;
  companion?: ReturnType<typeof parseHistoryCompanion>;
  workspaceKind: string | null;
  providerId: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
  orcaRole?: 'lead' | 'worker' | null;
  orcaRemoteLead?: string | null;
  agentKind?: string | null;
  source?: string | null;
  sideChatPromoted?: boolean;
  sideChatClosePending?: boolean;
  model?: string | null;
  effort?: string | null;
  fastMode?: FastMode | null;
  sdkSessionId?: string | null;
  clearedAt?: number | null;
  hiddenAt?: number | null;
  archivedAt?: number | null;
  lastTurnEndedAt?: number | null;
  activeTurnStartedAt?: number | null;
  contextTokens?: number | null;
  scheduledModelBaseline?: string | null;
}

async function selectSessionRowSnapshot(id: string): Promise<SessionRowSnapshot | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({
      status: sessions.status,
      permissionMode: sessions.permissionMode,
      planModeEnabled: sessions.planModeEnabled,
      title: sessions.title,
      userSendAt: sessions.userSendAt,
      workingDir: sessions.workingDir,
      worktreePath: sessions.worktreePath,
      projectDir: sessions.projectDir,
      companionJson: historyCompanionJson(sql`${sessions.id}`),
      workspaceKind: sessions.workspaceKind,
      providerId: sessions.providerId,
      clearedAt: sessions.clearedAt,
      hiddenAt: sessions.hiddenAt,
      archivedAt: sessions.archivedAt,
      remoteHostId: sessions.remoteHostId,
      agentDeviceId: sessions.agentDeviceId,
      orcaRole: sessions.orcaRole,
      orcaRemoteLead: sessions.orcaRemoteLead,
      agentKind: sessions.agentKind,
      source: sessions.source,
      sideChatPromoted: sessions.sideChatPromoted,
      sideChatClosePending: sessions.sideChatClosePending,
      model: sessions.model,
      effort: sessions.effort,
      fastMode: sessions.fastMode,
      sdkSessionId: sessions.sdkSessionId,
      lastTurnEndedAt: sessions.lastTurnEndedAt,
      activeTurnStartedAt: sessions.activeTurnStartedAt,
      contextTokens: sessions.contextTokens,
      scheduledModelBaseline: sessions.scheduledModelBaseline,
    })
    .from(sessions)
    .where(eq(sessions.id, id))
    .limit(1);
  if (!row) return null;
  const { companionJson, ...snapshot } = row;
  return { ...snapshot, companion: parseHistoryCompanion(companionJson) };
}

export async function getSessionRowSnapshotStrict(id: string): Promise<SessionRowSnapshot | null> {
  return selectSessionRowSnapshot(id);
}

export async function getSessionRowSnapshot(id: string): Promise<SessionRowSnapshot | null> {
  try {
    return await selectSessionRowSnapshot(id);
  } catch (err) {
    log.warn('getSessionRowSnapshot failed', {
      sessionId: id,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
