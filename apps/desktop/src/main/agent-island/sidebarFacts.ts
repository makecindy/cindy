import { eq, sql } from 'drizzle-orm';
import { isImSidebarSession } from '@cindy/maker-shared/session-list';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import type { AgentIslandSidebarVisibilityFallbackRules } from '../../shared/agentIsland.js';
import { isTeammateTaskSession } from '../../shared/sessionSource.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { IM_SESSION_CHANNEL_SQL, LAST_USER_TURN_FROM_AUTOMATION_SQL } from '../localDb/sessionQueries.js';

const LEGACY_SCHEDULE_TITLE_PREFIX = '[Schedule] ';

/** Minimal persisted facts needed to apply sidebar hide rules before renderer sync catches up. */
export interface AgentIslandSessionSidebarFacts {
  source: string | null;
  imChannel?: string | null;
  lastUserTurnFromAutomation?: boolean;
  title: string | null;
  pinnedAt: number | null;
  hasCreatedBySession: boolean;
  workingDir: string | null;
  projectDir: string | null;
  companionRole: string | null;
}

export async function readAgentIslandSessionSidebarFacts(
  sessionId: string,
): Promise<AgentIslandSessionSidebarFacts | null> {
  try {
    const [row] = await getDbClient()
      .drizzle.select({
        source: sessions.source,
        imChannel: IM_SESSION_CHANNEL_SQL,
        lastUserTurnFromAutomation: LAST_USER_TURN_FROM_AUTOMATION_SQL,
        title: sessions.title,
        pinnedAt: sessions.pinnedAt,
        createdBySession: sessions.createdBySession,
        workingDir: sessions.workingDir,
        projectDir: sessions.projectDir,
        companionRole: sql<string | null>`(SELECT l.role FROM bot_session_links l WHERE l.session_id = ${sessions.id} LIMIT 1)`,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!row) return null;
    return {
      source: row.source ?? null,
      imChannel: row.imChannel ?? null,
      lastUserTurnFromAutomation: Boolean(row.lastUserTurnFromAutomation),
      title: row.title ?? null,
      pinnedAt: row.pinnedAt ?? null,
      hasCreatedBySession: Boolean(row.createdBySession),
      workingDir: row.workingDir ?? null,
      projectDir: row.projectDir ?? null,
      companionRole: row.companionRole ?? null,
    };
  } catch {
    return null;
  }
}

export function isLocalSessionHiddenByFallbackRules(
  facts: AgentIslandSessionSidebarFacts,
  rules: AgentIslandSidebarVisibilityFallbackRules,
): boolean {
  // Pinned tasks remain visible in the sidebar regardless of hide toggles.
  if (facts.pinnedAt != null) return false;
  // Main companion chats and private threads live in the Teammates entry, not the task list.
  if (
    facts.companionRole === 'canonical'
    || facts.companionRole === 'history'
    || facts.companionRole === 'thread'
  ) {
    return false;
  }
  if (rules.hideAutomations) {
    if (
      facts.source === 'scheduler'
      || facts.title?.startsWith(LEGACY_SCHEDULE_TITLE_PREFIX) === true
      || facts.companionRole === 'routine'
      || facts.lastUserTurnFromAutomation === true
    ) {
      return true;
    }
  }
  if (
    rules.hideIm
    && isImSidebarSession({
      source: facts.source,
      imChannel: facts.imChannel,
      companion: facts.companionRole ? { role: facts.companionRole } : null,
    })
  ) {
    return true;
  }
  if (rules.hideTaskCreated && facts.hasCreatedBySession) {
    return true;
  }
  if (rules.hideTeammates) {
    const dir = sessionProjectDirectory({
      projectDir: facts.projectDir,
      workingDir: facts.workingDir,
    });
    const companion = facts.companionRole ? { role: facts.companionRole } : null;
    if (
      isTeammateTaskSession({ source: facts.source, companion })
      || teammateFolderOfProjectPath(dir) !== null
    ) {
      return true;
    }
  }
  return false;
}
