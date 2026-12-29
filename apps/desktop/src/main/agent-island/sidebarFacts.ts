import { eq, sql } from 'drizzle-orm';
import {
  isSessionRightStatusWaitingOrError,
  resolveSessionRightStatus,
  type SessionActivitySnapshot,
} from '@cindy/maker-shared/session-activity';
import { isGroupChatSidebarSession, isImSidebarSession } from '@cindy/maker-shared/session-list';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import type { AgentIslandSidebarVisibilityFallbackRules } from '../../shared/agentIsland.js';
import { parseSessionCreatedBy } from '../../shared/sessionOrigin.js';
import { isTeammateTaskSession } from '../../shared/sessionSource.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { IM_SESSION_CHANNEL_SQL } from '../localDb/sessionQueries.js';
import { isGroupCindyTask } from '../maker-ipc/groupCollaborationSkill.js';

const LEGACY_SCHEDULE_TITLE_PREFIX = '[Schedule] ';

export interface AgentIslandSessionSidebarFacts {
  source: string | null;
  imChannel?: string | null;
  title: string | null;
  pinnedAt: number | null;
  hasCreatedBySession: boolean;
  createdByGroup?: boolean;
  isGroupAssistant?: boolean;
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
    const createdBy = parseSessionCreatedBy(row.createdBySession ?? null);
    return {
      source: row.source ?? null,
      imChannel: row.imChannel ?? null,
      title: row.title ?? null,
      pinnedAt: row.pinnedAt ?? null,
      hasCreatedBySession: Boolean(row.createdBySession),
      createdByGroup: Boolean(createdBy?.groupId || createdBy?.groupName),
      isGroupAssistant: isGroupCindyTask(sessionId),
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
  activity?: Pick<SessionActivitySnapshot, 'phase' | 'attention'> | null,
): boolean {
  if (facts.pinnedAt != null) return false;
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
  if (
    rules.hideTaskCreated
    && facts.hasCreatedBySession
    && !(activity && isSessionRightStatusWaitingOrError(resolveSessionRightStatus(activity)))
  ) {
    return true;
  }
  if (
    rules.hideGroupChat
    && (
      facts.createdByGroup === true
      || facts.isGroupAssistant === true
      || isGroupChatSidebarSession({
        source: facts.source,
        companion: facts.companionRole ? { role: facts.companionRole } : null,
      })
    )
  ) {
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
