import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import type { QuerySessionEntry } from '@cindy/slack-hook-protocol';

import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { isProvisionalSession } from '../localDb/provisionalSessions.js';
import { HOOK_CHAT_WORKSPACE_ALIAS } from '../../shared/hookControlIpc.js';
import { DESKTOP_TASK_LIST_SESSION_SOURCES } from '../../shared/sessionSource.js';
import { availableProjectRoots } from './paths.js';

const VISIBLE_SESSION_SOURCES = new Set<string>(DESKTOP_TASK_LIST_SESSION_SOURCES);
const MAX_SESSION_TITLE_CHARS = 200;

interface RecentSessionRow {
  id: string;
  title: string;
  workingDir: string | null;
  workspaceKind: 'project' | 'dialogue';
  source: string;
  userSendAt: number | null;
  updatedAt: number;
}

export function minimiseRecentSessions(
  rows: readonly RecentSessionRow[],
  workspaces: Readonly<Record<string, string>>,
  removedProjects: Readonly<Record<string, string>> = {},
): QuerySessionEntry[] {
  const aliases = Object.entries(workspaces).sort((a, b) => b[1].length - a[1].length);
  const roots = Object.values(workspaces);
  const removedRoots = Object.values(removedProjects);
  const result: QuerySessionEntry[] = [];
  for (const row of rows) {
    if (!VISIBLE_SESSION_SOURCES.has(row.source)) continue;
    let workspace: string | null = null;
    if (row.workspaceKind === 'dialogue') {
      workspace = HOOK_CHAT_WORKSPACE_ALIAS;
    } else if (row.workingDir) {
      const available = availableProjectRoots(roots, removedRoots, row.workingDir);
      workspace = aliases.find(([, base]) => available.includes(base))?.[0] ?? null;
    }
    if (!workspace) continue;
    const title = (row.title.trim() || 'Untitled session').slice(0, MAX_SESSION_TITLE_CHARS);
    const lastActiveAt = Math.max(1, Math.trunc(row.userSendAt ?? row.updatedAt));
    result.push({
      id: row.id,
      title,
      workspace,
      lastActiveAt,
    });
    if (result.length === 20) break;
  }
  return result;
}

export async function listRecentHookSessions(
  workspaces: Readonly<Record<string, string>>,
  removedProjects: Readonly<Record<string, string>> = {},
): Promise<QuerySessionEntry[]> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({
      id: sessions.id,
      title: sessions.title,
      workingDir: sessions.workingDir,
      workspaceKind: sessions.workspaceKind,
      source: sessions.source,
      userSendAt: sessions.userSendAt,
      updatedAt: sessions.updatedAt,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.status, 'active'),
        isNull(sessions.remoteHostId),
        or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker')),
        isNull(sessions.orcaRemoteLead),
        inArray(sessions.source, DESKTOP_TASK_LIST_SESSION_SOURCES),
        isNull(sessions.hiddenAt),
      ),
    )
    .orderBy(desc(sql`COALESCE(${sessions.userSendAt}, ${sessions.updatedAt})`))
    .limit(100);
  return minimiseRecentSessions(rows.filter((row) => !isProvisionalSession(row.id)), workspaces, removedProjects);
}
