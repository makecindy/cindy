import { and, eq, inArray, isNull, or } from 'drizzle-orm';

import { getDbClient } from '../localDb/client/current.js';
import { botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { broadcastBotLinkedProjectsChanged } from './botLinkedProjectStore.js';
import { broadcastBotRemoteResourceChanged } from './botRemoteResourceInvalidation.js';
import { setTaskResponsibility } from './botTaskResponsibility.js';
export { readBotResponsibilityScope } from './botTaskResponsibility.js';

type Failure = { ok: false; errorCode: string; message: string };
export type TeammateCallerResult = { ok: true; botId: string } | Failure;

export async function resolveTeammateMainCaller(callerSessionId: string): Promise<TeammateCallerResult> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({
      botId: botSessionLinks.botId,
      role: botSessionLinks.role,
      sessionStatus: sessions.status,
      remoteHostId: sessions.remoteHostId,
      profileStatus: botProfiles.status,
      linkArchivedAt: botSessionLinks.archivedAt,
    })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(eq(botSessionLinks.sessionId, callerSessionId), eq(sessions.source, 'bot')))
    .limit(1);
  if (!row) return { ok: false, errorCode: 'NOT_A_BOT_SESSION', message: '当前任务不属于任何伙伴' };
  if (row.sessionStatus !== 'active' || row.profileStatus !== 'active' || row.linkArchivedAt !== null) {
    return { ok: false, errorCode: 'BOT_SESSION_INACTIVE', message: '伙伴或它的主任务已停用' };
  }
  if (row.remoteHostId) {
    return { ok: false, errorCode: 'REMOTE_WORKBENCH_UNAVAILABLE', message: '远端伙伴暂不支持项目关联' };
  }
  return { ok: true, botId: row.botId };
}

async function readWorkbenchTarget(taskId: string): Promise<{
  status: string; botLinked: boolean; remoteHostId: string | null; orcaRole: string | null;
} | null> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({
      status: sessions.status,
      remoteHostId: sessions.remoteHostId,
      orcaRole: sessions.orcaRole,
      orcaRemoteLead: sessions.orcaRemoteLead,
    })
    .from(sessions)
    .where(eq(sessions.id, taskId))
    .limit(1);
  if (!row) return null;
  const [link] = await db
    .select({ id: botSessionLinks.id, role: botSessionLinks.role })
    .from(botSessionLinks)
    .where(and(eq(botSessionLinks.sessionId, taskId), isNull(botSessionLinks.archivedAt)))
    .limit(1);
  const isNativeBotLane = Boolean(link && link.role !== 'collab');
  return {
    status: row.status,
    botLinked: isNativeBotLane,
    remoteHostId: row.remoteHostId ?? null,
    orcaRole: row.orcaRole ?? (row.orcaRemoteLead ? 'worker' : null),
  };
}

async function resolveBotTaskCreator(callerSessionId: string): Promise<string | null> {
  const [row] = await getDbClient().drizzle
    .select({ botId: botSessionLinks.botId })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(
      eq(botSessionLinks.sessionId, callerSessionId),
      inArray(botSessionLinks.role, ['canonical', 'thread', 'channel', 'group', 'routine', 'collab']),
      isNull(botSessionLinks.archivedAt),
      or(eq(sessions.source, 'bot'), eq(botSessionLinks.role, 'collab')),
      eq(sessions.status, 'active'),
      isNull(sessions.remoteHostId),
      eq(botProfiles.status, 'active'),
    ))
    .limit(1);
  return row?.botId ?? null;
}

export async function captureBotCreatedTaskResponsibility(callerSessionId?: string,
  options?: { remoteDeviceId: string },
  check?: () => void,
) {
  if (!callerSessionId || isAppSessionBoundaryPending()) return null;
  const scope = activeOwnerScopeKey();
  const root = ownerScopedUserDataPath();
  const botId = await resolveBotTaskCreator(callerSessionId);
  if (!botId) return null;
  const assertCurrent = () => {
    check?.();
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope) throw new Error('OWNER_SCOPE_CHANGED');
  };
  assertCurrent();
  return async (sessionId: string) => {
    assertCurrent();
    if (options?.remoteDeviceId) {
      const prefix = `${options.remoteDeviceId}::`;
      if (!sessionId.startsWith(prefix) || !sessionId.slice(prefix.length) || sessionId.slice(prefix.length).includes('::')) return;
    } else {
      const target = await readWorkbenchTarget(sessionId);
      if (!target || target.status !== 'active' || target.botLinked || target.remoteHostId || target.orcaRole === 'worker') return;
    }
    assertCurrent();
    await setTaskResponsibility(root, botId, sessionId, true, assertCurrent, { created: true });
    check?.();
    broadcastBotLinkedProjectsChanged(botId);
    broadcastBotRemoteResourceChanged(botId);
  };
}

export async function recordBotCollabLeadResponsibility(
  leadBotId: string,
  leadSessionId: string,
  check?: () => void,
): Promise<void> {
  if (!leadBotId || !leadSessionId || isAppSessionBoundaryPending()) return;
  const scope = activeOwnerScopeKey();
  const root = ownerScopedUserDataPath();
  const assertCurrent = () => {
    check?.();
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope) throw new Error('OWNER_SCOPE_CHANGED');
  };
  assertCurrent();
  const target = await readWorkbenchTarget(leadSessionId);
  if (!target || target.status !== 'active' || target.botLinked || target.remoteHostId || target.orcaRole === 'worker') {
    return;
  }
  assertCurrent();
  await setTaskResponsibility(root, leadBotId, leadSessionId, true, assertCurrent, { created: true });
  check?.();
  broadcastBotLinkedProjectsChanged(leadBotId);
  broadcastBotRemoteResourceChanged(leadBotId);
}
