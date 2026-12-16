import { eq } from 'drizzle-orm';

import type { DbClient } from '../client/DbClient';
import type { sessionPatchToRow } from '../mapper';
import { sessions } from '../schema';
import { withSessionRouteLock } from '../sessionRouteLock.js';
import { withWorktreeMutation } from './createUserSession.js';
import type { touchRecentWorkdir as touchRecentWorkdirInDb } from './recentWorkdirsCore.js';
import { throwIpcError } from '../../utils/ipcValidate';
import { managedWorktreeRoot } from '../../worktree/managedResourcePath.js';
import {
  isNonNativeWindowsPath,
  resolvePhysicalPath,
} from '../../task-management/physicalWorktree.js';
import { isRetainableProjectSession } from '../../../shared/sessionSource.js';
import {
  normalizeWorkingDirForStorage,
  workingDirEquals,
} from '../../../shared/workingDir.js';
import {
  WORKTREE_MOVE_BLOCKED_CODE,
  WORKTREE_MOVE_BLOCKED_MESSAGE,
} from '../../../shared/worktreeMoveGuardError.js';

export interface SessionWorkingDirMoveGuard {
  assertCurrent: () => void;
  beforeWrite?: () => void | Promise<void>;
  preSend?: () => void;
}

export type SessionWorktreeBindingLookup = (sessionId: string) => string | null;

export function assertSessionWorkspaceKindPatch(p: Record<string, unknown>): void {
  if (p.projectDir !== undefined) {
    throwIpcError('INVALID_PARAMS', 'projectDir is derived by the project move');
  }
  if (p.workspaceKind !== undefined) {
    const value = p.workspaceKind;
    if (value !== 'project' && value !== 'dialogue') {
      throwIpcError('INVALID_PARAMS', `invalid workspaceKind: ${String(value)}`);
    }
  }
}

export function normalizeSessionWorkingDirPatch(p: Record<string, unknown>): void {
  if (typeof p.workingDir === 'string') {
    p.workingDir = normalizeWorkingDirForStorage(p.workingDir) ?? null;
  }
}

export async function assertReviewSessionPatchAllowed({
  db,
  sid,
  p,
}: {
  db: DbClient['drizzle'];
  sid: string;
  p: Record<string, unknown>;
}): Promise<void> {
  const REVIEW_IMMUTABLE_FIELDS = new Set([
    'workingDir',
    'workspaceKind',
    'model',
    'providerId',
    'contextWindowBudget',
    'effort',
    'permissionMode',
    'fastMode',
    'planModeEnabled',
    'orcaRole',
    'extraDirs',
    'writableDirs',
  ]);
  if (Object.keys(p).some((key) => REVIEW_IMMUTABLE_FIELDS.has(key))) {
    const [target] = await db
      .select({ source: sessions.source })
      .from(sessions)
      .where(eq(sessions.id, sid))
      .limit(1);
    if (target?.source === 'review') {
      throwIpcError(
        'UNSUPPORTED_CAPABILITY',
        'Review task settings are fixed to the source task',
      );
    }
  }
}

export async function prepareSessionWorkingDirMove({
  db,
  sid,
  p,
  moveGuard,
  opts,
  sessionWorktreeBindingLookup,
}: {
  db: DbClient['drizzle'];
  sid: string;
  p: Record<string, unknown>;
  moveGuard?: SessionWorkingDirMoveGuard;
  opts: { closeIdleSessionForMove?: (sessionId: string, storedAgentKind: string) => Promise<boolean> };
  sessionWorktreeBindingLookup: SessionWorktreeBindingLookup | null;
}) {
  const beforeMove =
    p.workingDir !== undefined
      ? (
          await db
            .select({
              workingDir: sessions.workingDir,
              agentKind: sessions.agentKind,
              remoteHostId: sessions.remoteHostId,
            })
            .from(sessions)
            .where(eq(sessions.id, sid))
        )[0]
      : undefined;
  const requestedWorkingDir = typeof p.workingDir === 'string' ? p.workingDir : null;
  const clearsWorkingDir = Object.prototype.hasOwnProperty.call(p, 'workingDir') && p.workingDir === null;
  if (
    beforeMove &&
    !beforeMove.remoteHostId &&
    (requestedWorkingDir !== null || clearsWorkingDir) &&
    (clearsWorkingDir || !workingDirEquals(requestedWorkingDir, beforeMove.workingDir))
  ) {
    let ownedWorktreeRoot: string | null = null;
    if (sessionWorktreeBindingLookup) {
      const liveWorktreePath = sessionWorktreeBindingLookup(sid);
      ownedWorktreeRoot = liveWorktreePath ? managedWorktreeRoot(liveWorktreePath) : null;
    } else if (beforeMove.workingDir) {
      ownedWorktreeRoot = managedWorktreeRoot(beforeMove.workingDir);
    }
    if (ownedWorktreeRoot && requestedWorkingDir && p.workspaceKind === 'project') {
      p.projectDir = requestedWorkingDir;
      delete p.workingDir;
      return beforeMove;
    }
    const targetWorktreeRoot = requestedWorkingDir
      ? managedWorktreeRoot(requestedWorkingDir)
      : null;
    if (ownedWorktreeRoot && !workingDirEquals(ownedWorktreeRoot, targetWorktreeRoot)) {
      throwIpcError(WORKTREE_MOVE_BLOCKED_CODE, WORKTREE_MOVE_BLOCKED_MESSAGE);
    }
  }
  const movingLocalSession =
    beforeMove &&
    !beforeMove.remoteHostId &&
    beforeMove.workingDir &&
    typeof p.workingDir === 'string' &&
    p.workingDir &&
    normalizeWorkingDirForStorage(beforeMove.workingDir) !== p.workingDir;
  if (movingLocalSession) {
    await moveGuard?.beforeWrite?.();
    moveGuard?.assertCurrent();
    if (!opts.closeIdleSessionForMove) {
      throwIpcError('INTERNAL', '会话移动 runtime 操作未配置');
    }
    const idle = await opts.closeIdleSessionForMove(sid, beforeMove.agentKind);
    if (idle === false) {
      throwIpcError('PRECONDITION_FAILED', '运行中的任务不能移动');
    }
  }
  return beforeMove;
}

export async function relocateClaudeTranscriptsForMove({
  sid,
  p,
  beforeMove,
  moveGuard,
  dbClient,
  setObj,
}: {
  sid: string;
  p: Record<string, unknown>;
  beforeMove: Awaited<ReturnType<typeof prepareSessionWorkingDirMove>>;
  moveGuard?: SessionWorkingDirMoveGuard;
  dbClient: DbClient;
  setObj: ReturnType<typeof sessionPatchToRow>;
}): Promise<void> {
  if (
    beforeMove &&
    beforeMove.agentKind === 'cc' &&
    !beforeMove.remoteHostId &&
    beforeMove.workingDir &&
    typeof p.workingDir === 'string' &&
    p.workingDir &&
    normalizeWorkingDirForStorage(beforeMove.workingDir) !== p.workingDir
  ) {
    const m = await import('../../maker-host/claude-transcript-relocation.js');
    moveGuard?.assertCurrent();
    await moveGuard?.beforeWrite?.();
    moveGuard?.assertCurrent();
    const reloc = await m.relocateClaudeTranscriptsForSessionMove(
      sid,
      beforeMove.workingDir,
      p.workingDir,
      ...(moveGuard ? [{
        client: dbClient, assertCurrent: moveGuard.assertCurrent,
        ...(moveGuard.preSend && { preSend: moveGuard.preSend }),
      }] : []),
    );
    if (reloc.persistedSdkSessionId) {
      p.sdkSessionId = reloc.persistedSdkSessionId;
      setObj.sdkSessionId = reloc.persistedSdkSessionId;
    }
  }
}

export async function recordRecentWorkdirForMove<OwnerScope>({
  projectTargetChanged,
  row,
  dbClient,
  ownerScope,
  touchRecentWorkdir,
  broadcastRecentWorkdirsChanged,
}: {
  projectTargetChanged: boolean;
  row: {
    workspaceKind: string | null;
    workingDir: string | null;
    projectDir: string | null;
    remoteHostId: string | null;
    source?: unknown;
    orcaRole?: unknown;
  };
  dbClient: DbClient;
  ownerScope: OwnerScope;
  touchRecentWorkdir: typeof touchRecentWorkdirInDb;
  broadcastRecentWorkdirsChanged: (path: string, ownerScope: OwnerScope) => void;
}): Promise<void> {
  if (
    projectTargetChanged &&
    row.workspaceKind === 'project' &&
    row.workingDir &&
    !row.remoteHostId &&
    isRetainableProjectSession(row)
  ) {
    const touched = await touchRecentWorkdir(
      row.projectDir ?? row.workingDir,
      Date.now(),
      process.platform,
      dbClient,
    );
    if (touched) broadcastRecentWorkdirsChanged(row.projectDir ?? row.workingDir, ownerScope);
  }
}

export async function withSessionWorkingDirMoveLocks<T>({
  sid,
  p,
  moveGuard,
  db,
  update,
}: {
  sid: string;
  p: Record<string, unknown>;
  moveGuard?: SessionWorkingDirMoveGuard;
  db: DbClient['drizzle'];
  update: () => Promise<T>;
}): Promise<T> {
  if (p.workingDir === undefined && !moveGuard) return update();
  return withSessionRouteLock(sid, async () => {
    const [binding] = await db
      .select({ remoteHostId: sessions.remoteHostId })
      .from(sessions)
      .where(eq(sessions.id, sid))
      .limit(1);
    const resource =
      !binding?.remoteHostId && typeof p.workingDir === 'string'
        ? managedWorktreeRoot(p.workingDir)
        : null;
    const resources = await readSessionWorktreeResources(db, sid);
    if (resource) resources.push(resource);
    return withWorktreeMutation(resources, update);
  });
}

export interface SessionWorktreeState {
  exists: boolean;
  resources: string[];
  workingDir: string | null;
  worktreePath: string | null;
  remoteHostId: string | null;
}

export async function readSessionWorktreeState(
  db: DbClient['drizzle'],
  sessionId: string,
  options: { strictPhysicalLookup?: boolean } = {},
): Promise<SessionWorktreeState> {
  try {
    const [row] = await db
      .select({
        workingDir: sessions.workingDir,
        worktreePath: sessions.worktreePath,
        remoteHostId: sessions.remoteHostId,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!row) {
      return {
        exists: false,
        resources: [],
        workingDir: null,
        worktreePath: null,
        remoteHostId: null,
      };
    }
    if (row.remoteHostId) {
      return {
        exists: true,
        resources: [],
        workingDir: row.workingDir ?? null,
        worktreePath: row.worktreePath ?? null,
        remoteHostId: row.remoteHostId,
      };
    }
    const roots = new Set<string>();
    for (const value of [row.workingDir, row.worktreePath]) {
      if (!value || !value.trim()) continue;
      const lexical = managedWorktreeRoot(value);
      if (lexical) {
        roots.add(lexical);
        continue;
      }
      if (isNonNativeWindowsPath(value)) continue;
      try {
        const physical = await resolvePhysicalPath(value);
        const physicalRoot = managedWorktreeRoot(physical);
        if (physicalRoot) roots.add(physicalRoot);
      } catch (err) {
        if (options.strictPhysicalLookup) throw err;
      }
    }
    return {
      exists: true,
      resources: [...roots],
      workingDir: row.workingDir ?? null,
      worktreePath: row.worktreePath ?? null,
      remoteHostId: null,
    };
  } catch {
    throwIpcError('PRECONDITION_FAILED', 'Worktree references are temporarily unavailable');
  }
}

export async function readSessionWorktreeResources(
  db: DbClient['drizzle'],
  sessionId: string,
  options?: { strictPhysicalLookup?: boolean },
): Promise<string[]> {
  return (await readSessionWorktreeState(db, sessionId, options)).resources;
}
