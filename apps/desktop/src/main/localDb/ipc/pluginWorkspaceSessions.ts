import { openSession, type OpenedSessionRow } from '../sessionOpening.js';

import { randomUUID } from 'node:crypto';

import { and, eq, isNull, isNotNull, ne, or } from 'drizzle-orm';

import { getCurrentDbClientSnapshot, getDbClient } from '../client/current';
import { sessions } from '../schema';
import { noteSessionHidden } from '../sessionFlagRegistry.js';
import { projectForNewTask } from '../../mcp-integrations/projectManagementCore.js';
import { touchRecentWorkdir } from './recentWorkdirsCore.js';
import { createLogger } from '../../logger';
import { pickSessionForWorkdir } from '../pluginWorkspaceDedupe';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import type { GhostErrandPermissionMode } from '../../../shared/ghost.js';

const log = createLogger('plugin-workspace-sessions');

export async function findActiveSessionByWorkdir(dirAbs: string): Promise<string | null> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ id: sessions.id, workingDir: sessions.workingDir, updatedAt: sessions.updatedAt })
    .from(sessions)
    .where(
      and(
        eq(sessions.status, 'active'),
        or(eq(sessions.workspaceKind, 'project'), eq(sessions.source, 'plugin')),
        isNull(sessions.hiddenAt),
        isNotNull(sessions.workingDir),
        isNull(sessions.remoteHostId),
        or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker')),
        isNull(sessions.orcaRemoteLead),
      ),
    );
  return pickSessionForWorkdir(rows, dirAbs);
}

export async function createPluginDraftSession(params: {
  dirAbs: string;
  title: string | null;
  ghostId: string;
  shouldContinue?: () => boolean;
  defaults?: {
    permissionMode?: GhostErrandPermissionMode;
    agentKind?: 'cc' | 'codex' | 'pi' | 'acp';
    model?: string;
    effort?: string;
    fastMode?: boolean | 'ultrafast';
    providerId?: string | null;
    agentDeviceId?: string;
  };
  notifySessionCreated?: (info: { sessionId: string; workdir?: string }) => void;
}): Promise<string | null> {
  if (params.shouldContinue && !params.shouldContinue()) return null;
  const now = Date.now();
  const id = randomUUID();
  const owner = getCurrentDbClientSnapshot();
  const workingDir = normalizeWorkingDirForStorage(params.dirAbs) ?? undefined;
  let insertRow;
  try {
    ({ row: insertRow } = await openSession({ id, now, source: 'plugin',
      body: { ...params.defaults, workingDir, ...await projectForNewTask(workingDir), ...(params.title ? { title: params.title } : {}) },
      assertCurrent: () => {
        if (getCurrentDbClientSnapshot() !== owner || (params.shouldContinue && !params.shouldContinue()))
          throw new Error('SESSION_OPEN_CANCELLED');
      },
    }));
  } catch (error) {
    if (error instanceof Error && error.message === 'SESSION_OPEN_CANCELLED') return null;
    throw error;
  }
  if (insertRow.projectDir) void touchRecentWorkdir(insertRow.projectDir, now);
  try {
    params.notifySessionCreated?.({
      sessionId: id,
      ...(insertRow.workingDir ? { workdir: insertRow.workingDir } : {}),
    });
  } catch (error) {
    log.warn('[plugin-workspace] notifySessionCreated failed', {
      sessionId: id,
      err: error instanceof Error ? error.message : String(error),
    });
  }
  log.info('[plugin-workspace] draft session created', {
    sessionId: id,
    ghostId: params.ghostId,
    workingDir: insertRow.workingDir,
  });
  return id;
}

export async function createPluginTaskSession(params: {
  ghostId: string;
  sessionId?: string;
  onPersistenceStarted?: () => void;
  shouldContinue?: () => boolean;
  title: string | null;
  agentKind?: 'cc' | 'codex' | 'pi' | 'acp';
  model?: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  providerId?: string | null;
  agentDeviceId?: string;
  permissionMode: GhostErrandPermissionMode;
  workingDir?: string;
  projectDir?: string;
  worktreePath?: string;
  hidden?: boolean;
  notifySessionCreated?: (info: { sessionId: string; workdir?: string }) => void;
}): Promise<string> {
  if (params.shouldContinue && !params.shouldContinue()) throw new Error('Plugin task owner changed');
  const now = Date.now();
  const id = params.sessionId ?? randomUUID();
  const workingDir = params.workingDir
    ? (normalizeWorkingDirForStorage(params.workingDir) ?? undefined)
    : undefined;
  const projectDir = params.projectDir !== undefined
    ? (normalizeWorkingDirForStorage(params.projectDir) ?? undefined)
    : workingDir;
  const worktreePath = params.worktreePath !== undefined
    ? (normalizeWorkingDirForStorage(params.worktreePath) ?? undefined)
    : undefined;
  const owner = getCurrentDbClientSnapshot();
  const assertCurrent = () => {
    if (getCurrentDbClientSnapshot() !== owner || (params.shouldContinue && !params.shouldContinue()))
      throw new Error('Plugin task owner changed');
  };
  const membership = await projectForNewTask(workingDir, params.projectDir !== undefined ? projectDir : undefined);
  assertCurrent();
  if (params.hidden) noteSessionHidden(id, true);
  let commit: ((row: OpenedSessionRow, assertRowCurrent: () => void) => Promise<void>) | undefined;
  if (worktreePath) {
    const db = getDbClient().drizzle;
    commit = async (row, assertRowCurrent) => {
      await db.insert(sessions).values({ ...row, worktreePath }).run();
      assertRowCurrent();
    };
  }
  const openParams = { id, now, source: 'plugin' as const,
    ...(params.hidden ? { hiddenAt: now } : {}),
    body: { workingDir, ...membership, permissionMode: params.permissionMode,
      agentKind: params.agentKind, model: params.model, effort: params.effort,
      fastMode: params.fastMode, providerId: params.providerId,
      ...(params.agentDeviceId ? { agentDeviceId: params.agentDeviceId } : {}),
      ...(params.title ? { title: params.title } : {}) },
    assertCurrent,
    onPersistenceStarted: params.onPersistenceStarted,
  };
  const { row: insertRow } = commit ? await openSession(openParams, commit) : await openSession(openParams);
  if (params.shouldContinue && !params.shouldContinue()) throw new Error('Plugin task owner changed');
  if (projectDir && insertRow.workingDir) {
    void touchRecentWorkdir(insertRow.projectDir, now);
  }
  try {
    params.notifySessionCreated?.({
      sessionId: id,
      ...(insertRow.workingDir ? { workdir: insertRow.workingDir } : {}),
    });
  } catch (error) {
    log.warn('[plugin-task] notifySessionCreated failed', {
      sessionId: id,
      err: error instanceof Error ? error.message : String(error),
    });
  }
  log.info('[plugin-task] session created', {
    sessionId: id,
    ghostId: params.ghostId,
    hidden: params.hidden === true,
    workspaceKind: insertRow.workspaceKind,
    workingDir: insertRow.workingDir,
  });
  return id;
}
