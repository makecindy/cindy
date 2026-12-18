import { eq, inArray, ne } from 'drizzle-orm';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { isWorkbenchTaskSource } from '../../shared/botWorkbench.js';
import { parseSessionCreatedBy } from '../../shared/sessionOrigin.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { botDelegations, botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';
import {
  readTaskResponsibilities,
  removeTaskResponsibility,
  setTaskResponsibility,
  type TaskResponsibilities,
} from './botTaskResponsibility.js';

export const MAX_TASK_ATTACHMENT_BATCH = 50;

export type TaskBotAttachmentErrorCode =
  | 'INVALID_ARGS'
  | 'REMOTE_UNSUPPORTED'
  | 'NOT_FOUND'
  | 'BOT_UNAVAILABLE'
  | 'UNSUPPORTED_TARGET'
  | 'TASK_IN_BOT_WORKSPACE'
  | 'TASK_CREATED_BY_BOT';

export type SetTaskBotAttachmentResult =
  | {
      ok: true;
      botId: string | null;
      updatedSessionIds: string[];
      unchangedSessionIds: string[];
      affectedBotIds: string[];
    }
  | {
      ok: false;
      errorCode: TaskBotAttachmentErrorCode;
      message: string;
    };

export interface TaskBotAttachmentPorts {
  client: DbClient;
  userDataDir: string;
  assertCurrent(): void;
  notifyBotChanged?(botId: string): void;
}

export interface SetTaskBotAttachmentInput {
  sessionIds: readonly string[];
  botId: string | null;
}

function fail(errorCode: TaskBotAttachmentErrorCode, message: string): SetTaskBotAttachmentResult {
  return { ok: false, errorCode, message };
}

export async function setTaskBotAttachment(
  ports: TaskBotAttachmentPorts,
  input: SetTaskBotAttachmentInput,
): Promise<SetTaskBotAttachmentResult> {
  ports.assertCurrent();
  if (!Array.isArray(input.sessionIds) || input.sessionIds.length === 0) {
    return fail('INVALID_ARGS', 'sessionIds must contain at least one task ID');
  }
  if (input.sessionIds.length > MAX_TASK_ATTACHMENT_BATCH) {
    return fail('INVALID_ARGS', `At most ${MAX_TASK_ATTACHMENT_BATCH} tasks can be updated at once`);
  }
  const uniqueSessionIds: string[] = [];
  const seenSessionIds = new Set<string>();
  for (const rawId of input.sessionIds) {
    if (typeof rawId !== 'string' || !rawId.trim() || rawId.length > 128) {
      return fail('INVALID_ARGS', 'Invalid task ID');
    }
    const id = rawId.trim();
    if (id.includes('::')) {
      return fail('REMOTE_UNSUPPORTED', '仅支持操作本机任务，不支持带设备前缀的远端任务 ID');
    }
    if (!seenSessionIds.has(id)) {
      seenSessionIds.add(id);
      uniqueSessionIds.push(id);
    }
  }

  let targetBotId: string | null = null;
  if (input.botId !== null) {
    if (typeof input.botId !== 'string' || !input.botId.trim() || input.botId.length > 128) {
      return fail('INVALID_ARGS', 'botId must be a non-empty string or null');
    }
    targetBotId = input.botId.trim();
  }

  const db = ports.client.drizzle;
  if (targetBotId !== null) {
    const [targetBot] = await db
      .select({ id: botProfiles.id, status: botProfiles.status, hiddenAt: botProfiles.hiddenAt })
      .from(botProfiles)
      .where(eq(botProfiles.id, targetBotId))
      .limit(1);
    ports.assertCurrent();
    if (!targetBot || targetBot.status === 'deleting') {
      return fail('NOT_FOUND', '目标伙伴不存在');
    }
    if (targetBot.status === 'archived' || targetBot.hiddenAt !== null) {
      return fail('BOT_UNAVAILABLE', '目标伙伴已停用或隐藏，无法挂靠任务');
    }
  }

  const [sessionRows, linkRows, delegationRows, activeBotRows] = await Promise.all([
    db
      .select({
        id: sessions.id,
        status: sessions.status,
        source: sessions.source,
        hiddenAt: sessions.hiddenAt,
        remoteHostId: sessions.remoteHostId,
        orcaRole: sessions.orcaRole,
        orcaRemoteLead: sessions.orcaRemoteLead,
        workingDir: sessions.workingDir,
        projectDir: sessions.projectDir,
        createdBySession: sessions.createdBySession,
      })
      .from(sessions)
      .where(inArray(sessions.id, uniqueSessionIds)),
    db
      .select({ sessionId: botSessionLinks.sessionId, botId: botSessionLinks.botId, role: botSessionLinks.role })
      .from(botSessionLinks)
      .where(inArray(botSessionLinks.sessionId, uniqueSessionIds)),
    db
      .select({ childSessionId: botDelegations.childSessionId, requestingBotId: botDelegations.requestingBotId })
      .from(botDelegations)
      .where(inArray(botDelegations.childSessionId, uniqueSessionIds)),
    db
      .select({ id: botProfiles.id })
      .from(botProfiles)
      .where(ne(botProfiles.status, 'deleting')),
  ]);
  ports.assertCurrent();

  const recordsByBot = new Map<string, TaskResponsibilities>();
  await Promise.all(
    activeBotRows.map(async ({ id }) => {
      try {
        const records = await readTaskResponsibilities(ports.userDataDir, id);
        recordsByBot.set(id, records);
      } catch (error) {
        if (id === targetBotId) throw error;
        recordsByBot.set(id, {});
      }
    }),
  );
  ports.assertCurrent();

  const sessionById = new Map(sessionRows.map((row) => [row.id, row]));
  const linksBySessionId = new Map<string, Array<{ botId: string; role: string }>>();
  for (const row of linkRows) {
    const list = linksBySessionId.get(row.sessionId) ?? [];
    list.push({ botId: row.botId, role: row.role });
    linksBySessionId.set(row.sessionId, list);
  }
  const delegationsBySessionId = new Map<string, Set<string>>();
  for (const row of delegationRows) {
    if (!row.childSessionId) continue;
    const set = delegationsBySessionId.get(row.childSessionId) ?? new Set<string>();
    set.add(row.requestingBotId);
    delegationsBySessionId.set(row.childSessionId, set);
  }

  interface PlannedTaskUpdate {
    sessionId: string;
    targetCreated: boolean;
    needsTargetWrite: boolean;
    clearAttachedBotIds: string[];
  }
  const plan: PlannedTaskUpdate[] = [];

  for (const sessionId of uniqueSessionIds) {
    const row = sessionById.get(sessionId);
    if (!row || (row.status !== 'active' && row.status !== 'archived') || row.hiddenAt !== null) {
      return fail('NOT_FOUND', `任务 ${sessionId} 不存在或已删除`);
    }
    if (
      row.remoteHostId !== null
      || row.orcaRole === 'worker'
      || row.orcaRemoteLead !== null
      || row.source === 'bot'
      || row.source === 'plugin-page'
      || !isWorkbenchTaskSource(row.source)
      || (linksBySessionId.get(sessionId)?.length ?? 0) > 0
    ) {
      return fail('UNSUPPORTED_TARGET', '仅支持将本机普通任务挂靠到伙伴名下，不支持伙伴对话、渠道、群聊、插件页或协同 Worker 任务');
    }
    if (teammateFolderOfProjectPath(sessionProjectDirectory(row)) !== null) {
      return fail('TASK_IN_BOT_WORKSPACE', '该任务位于伙伴专属工作区内，已归属对应伙伴');
    }

    const creatorBotIds = new Set<string>(delegationsBySessionId.get(sessionId));
    const originBotId = parseSessionCreatedBy(row.createdBySession ?? null)?.botId;
    if (originBotId) creatorBotIds.add(originBotId);
    for (const [botId, records] of recordsByBot) {
      if (records[sessionId]?.created === true) creatorBotIds.add(botId);
    }
    if (creatorBotIds.size > 0) {
      if (targetBotId === null) {
        return fail('TASK_CREATED_BY_BOT', '该任务由伙伴发起创建，不支持直接取消归属');
      }
      if (!creatorBotIds.has(targetBotId)) {
        return fail('TASK_CREATED_BY_BOT', '该任务已由其他伙伴发起创建，暂不支持直接改挂到其他伙伴名下');
      }
    }

    const attachedBotIds = [...recordsByBot.entries()]
      .filter(([, records]) => records[sessionId]?.attached === true)
      .map(([botId]) => botId);
    const targetRecords = targetBotId !== null ? recordsByBot.get(targetBotId) : undefined;
    const targetEntry = targetRecords?.[sessionId];
    const targetCreated = targetBotId !== null && creatorBotIds.has(targetBotId);
    const needsTargetWrite = targetBotId !== null && (
      !targetEntry
      || targetEntry.responsible !== true
      || (!targetCreated && targetEntry.attached !== true)
    );
    const clearAttachedBotIds = attachedBotIds.filter((botId) =>
      botId !== targetBotId && recordsByBot.get(botId)?.[sessionId]?.created !== true);

    plan.push({
      sessionId,
      targetCreated,
      needsTargetWrite,
      clearAttachedBotIds,
    });
  }

  const updatedSessionIds: string[] = [];
  const unchangedSessionIds: string[] = [];
  const affectedBotIds = new Set<string>();

  for (const item of plan) {
    ports.assertCurrent();
    let changed = false;
    if (targetBotId !== null && item.needsTargetWrite) {
      await setTaskResponsibility(
        ports.userDataDir,
        targetBotId,
        item.sessionId,
        true,
        ports.assertCurrent,
        item.targetCreated ? { created: true } : { attached: true },
      );
      affectedBotIds.add(targetBotId);
      changed = true;
    }
    for (const prevBotId of item.clearAttachedBotIds) {
      await removeTaskResponsibility(ports.userDataDir, prevBotId, item.sessionId, ports.assertCurrent);
      affectedBotIds.add(prevBotId);
      changed = true;
    }
    if (changed) updatedSessionIds.push(item.sessionId);
    else unchangedSessionIds.push(item.sessionId);
  }

  const sortedAffected = [...affectedBotIds].sort();
  for (const id of sortedAffected) {
    ports.notifyBotChanged?.(id);
  }

  return {
    ok: true,
    botId: targetBotId,
    updatedSessionIds,
    unchangedSessionIds,
    affectedBotIds: sortedAffected,
  };
}
