import path from 'node:path';
import { inArray } from 'drizzle-orm';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles } from '../localDb/schema.js';
import { teammateWorkspaceDir } from './botProjectMemory.js';
import { TIDY_MIN_HUMAN_MESSAGES, type TidyTeammateInput } from './globalMemoryTidy.js';

export interface TidyProfileResources {
  demotedBotIds(): readonly string[];
  readProfile(botId: string): Promise<{ capabilities: unknown }>;
}

export async function listLocalTeammatesForTidy(ownerRoot: string, resources: TidyProfileResources): Promise<TidyTeammateInput[]> {
  const rows = await getDbClient().drizzle
    .select({ id: botProfiles.id, displayName: botProfiles.displayName })
    .from(botProfiles)
    .where(inArray(botProfiles.status, ['active', 'paused']));
  const demoted = new Set(resources.demotedBotIds());
  const result: TidyTeammateInput[] = [];
  for (const row of rows) {
    if (demoted.has(row.id)) continue;
    let memoryEnabled = true;
    try {
      const profile = await resources.readProfile(row.id);
      const capabilities = profile.capabilities as unknown as { memory?: unknown };
      if (capabilities?.memory === false) memoryEnabled = false;
    } catch {
    }
    result.push({
      botId: row.id,
      displayName: row.displayName,
      workspace: teammateWorkspaceDir(ownerRoot, row.id),
      memoryEnabled,
    });
  }
  return result;
}

function extractMessageText(content: string): string {
  try {
    const parsed = JSON.parse(content) as unknown;
    if (typeof parsed === 'string') return parsed;
    if (parsed && typeof parsed === 'object' && typeof (parsed as { text?: unknown }).text === 'string') {
      return (parsed as { text: string }).text;
    }
    return '';
  } catch {
    return content;
  }
}

function isHumanMessageRow(row: { content: string; agentMeta: string | null }): boolean {
  let meta: Record<string, unknown> = {};
  try {
    meta = row.agentMeta ? (JSON.parse(row.agentMeta) as Record<string, unknown>) : {};
  } catch {
    return false;
  }
  if (meta.sourcePlugin || meta.autoResume === true) return false;
  const origin = meta.origin as { kind?: unknown; scheduleId?: unknown; groupThread?: unknown; groupRequest?: unknown } | undefined;
  if (typeof meta.autoReviewUserText === 'string' && meta.autoReviewUserText.trim()) return true;
  if (origin?.groupThread || origin?.groupRequest) return true;
  if (extractMessageText(row.content).startsWith(UI_ACTION_TRIGGER_PREFIX)) return false;
  return !origin?.kind || (
    origin.kind === 'scheduler'
    && typeof origin.scheduleId === 'string'
    && origin.scheduleId.startsWith('hook:')
  );
}

export async function countHumanMessagesSince(botId: string, sinceMs: number, untilMs: number): Promise<number> {
  const PAGE_SIZE = 200;
  let cursorCreatedAt = untilMs;
  let cursorId: string | null = null;
  let count = 0;

  type UserMessageRow = { id: string; created_at: number; content: string; agent_meta: string | null };
  while (count < TIDY_MIN_HUMAN_MESSAGES) {
    const rows: UserMessageRow[] = cursorId === null
      ? await getDbClient().query<UserMessageRow>(
        `SELECT m.id, m.created_at, m.content, m.agent_meta
         FROM bot_session_links l
         JOIN messages m ON m.session_id = l.session_id
         WHERE l.bot_id = ?
           AND m.role = 'user'
           AND +m.rewind_at IS NULL
           AND m.created_at > ?
           AND m.created_at <= ?
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT ?`,
        [botId, sinceMs, cursorCreatedAt, PAGE_SIZE],
      )
      : await getDbClient().query<UserMessageRow>(
        `SELECT m.id, m.created_at, m.content, m.agent_meta
         FROM bot_session_links l
         JOIN messages m ON m.session_id = l.session_id
         WHERE l.bot_id = ?
           AND m.role = 'user'
           AND +m.rewind_at IS NULL
           AND m.created_at > ?
           AND (m.created_at, m.id) < (?, ?)
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT ?`,
        [botId, sinceMs, cursorCreatedAt, cursorId, PAGE_SIZE],
      );

    if (rows.length === 0) break;
    for (const row of rows) {
      if (isHumanMessageRow({ content: row.content, agentMeta: row.agent_meta })) {
        count += 1;
        if (count >= TIDY_MIN_HUMAN_MESSAGES) break;
      }
    }
    if (rows.length < PAGE_SIZE) break;
    const last = rows[rows.length - 1]!;
    cursorCreatedAt = last.created_at;
    cursorId = last.id;
  }
  return count;
}

export async function hasConcurrentTeammateActivity(
  botId: string,
  workspace: string,
  startedAt: number,
  finishedAt: number,
  tidySessionId?: string | null,
): Promise<boolean> {
  const workspacePrefix = workspace + path.sep;
  const row = await getDbClient().queryOne<{ hit: number }>(
    `SELECT 1 AS hit
     FROM messages m
     WHERE m.created_at > ?
       AND m.created_at <= ?
       AND m.session_id IS NOT ?
       AND (
         m.session_id IN (SELECT session_id FROM bot_session_links WHERE bot_id = ?)
         OR m.session_id IN (
           SELECT id FROM sessions
           WHERE working_dir = ? OR project_dir = ? OR substr(working_dir, 1, length(?)) = ?
         )
       )
     LIMIT 1`,
    [startedAt, finishedAt, tidySessionId ?? null, botId, workspace, workspace, workspacePrefix, workspacePrefix],
  );
  return Boolean(row);
}

export async function hasRunningTeammateTask(
  botId: string,
  workspace: string,
  isSessionRunning?: ((sessionId: string) => boolean | null) | null,
  excludeSessionId?: string | null,
): Promise<boolean> {
  if (!isSessionRunning) return true;
  const workspacePrefix = workspace + path.sep;
  const rows = await getDbClient().query<{ id: string }>(
    `SELECT DISTINCT session_id AS id
     FROM (
       SELECT session_id FROM bot_session_links WHERE bot_id = ?
       UNION
       SELECT id AS session_id FROM sessions
       WHERE working_dir = ? OR project_dir = ? OR substr(working_dir, 1, length(?)) = ?
     )
     WHERE session_id IS NOT ?
       AND session_id NOT LIKE 'global-memory-tidy-%'`,
    [botId, workspace, workspace, workspacePrefix, workspacePrefix, excludeSessionId ?? null],
  );
  for (const row of rows) {
    if (isSessionRunning(row.id) !== false) return true;
  }
  return false;
}
