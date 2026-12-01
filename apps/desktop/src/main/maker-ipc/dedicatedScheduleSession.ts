import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import type {
  DedicatedScheduleSessionRequest,
  ProvisionedDedicatedScheduleSession,
} from '@cindy/mcps';
import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import { getDbClient } from '../localDb/client/current.js';
import { botSessionLinks, sessions } from '../localDb/schema.js';
import { openSession, type OpenedSessionRow, type SessionOpenBody } from '../localDb/sessionOpening.js';
import { deleteUnsentSessionRow, removeEmptyDialogueDir } from '../localDb/provisionalSessions.js';
import { resolveSessionProject } from '../mcp-integrations/projectManagementCore.js';
import { validateHandoffWorkingDir } from './handoffWorkingDir.js';
import {
  prepareHandoffWorktree,
  resolveHandoffBaseRepo,
  type HandoffWorktreeDeps,
} from './handoffWorktree.js';
import { checkWorktreeBaseRefArg } from '../worktree/sourceRef.js';
import type { HandoffProvisioningService } from '../worktree/handoffProvisioning.js';
import { buildSessionCreatedBy } from '../../shared/sessionOrigin.js';
import { isReviewSessionSource } from '../../shared/sessionSource.js';

export type DedicatedScheduleSessionSourceRow = typeof sessions.$inferSelect;

export interface DedicatedScheduleSessionPorts {
  /** Capture current owner/profile-hold fence; returned guard throws when stale. */
  captureOwner(): () => void;
  /** Optional host-level check (e.g. TaskAction / plugin invocation still current). */
  assertActionCurrent?: () => Promise<void> | void;
  /** Optional host-specific admissibility check on the source task. */
  assertSourceAllowed?: (
    row: DedicatedScheduleSessionSourceRow,
    botRole: string | null,
  ) => Promise<void> | void;
  getDb?: () => ReturnType<typeof getDbClient>;
  openSession?: typeof openSession;
  resolveSessionProject?: typeof resolveSessionProject;
  validateWorkingDir?: typeof validateHandoffWorkingDir;
  worktree: Omit<HandoffWorktreeDeps, 'createId'>;
  /** Remove any pre-created or fast-path worktree on rollback. Must be safe when none exists. */
  discardWorktree: (sessionId: string, worktreePath?: string) => Promise<unknown>;
  /** Optional two-phase async worktree provisioning service (Desktop & Node Host both provide it). */
  provisioning?: () => HandoffProvisioningService | null;
  deleteUnsentSessionRow?: typeof deleteUnsentSessionRow;
  removeEmptyDialogueDir?: typeof removeEmptyDialogueDir;
  broadcastCreated: (sessionId: string) => void;
  createId?: () => string;
}

function isSamePathOrUnder(a: string, b: string): boolean {
  const norm = (p: string) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const na = norm(a);
  const nb = norm(b);
  return na === nb || na.startsWith(nb + path.sep);
}

/**
 * Shared Electron-free provisioner for `schedule_create({ dedicatedSession })`.
 *
 * Opens a durable Cindy session row inheriting project placement, working directory,
 * default execution route, and `permissionMode` (clamped via `permissionModeOrAsk`,
 * never escalating) from `sourceSessionId`, plus an isolated managed worktree when
 * requested — with zero LLM turns and zero agent process startup.
 *
 * Desktop (`mcp-providers.ts`) and Node Host (`apps/host/src/main.ts`) both wire
 * this single implementation.
 */
export function createDedicatedScheduleSessionProvisioner(
  ports: DedicatedScheduleSessionPorts,
): (request: DedicatedScheduleSessionRequest) => Promise<ProvisionedDedicatedScheduleSession> {
  const readDb = ports.getDb ?? getDbClient;
  const open = ports.openSession ?? openSession;
  const resolveProject = ports.resolveSessionProject ?? resolveSessionProject;
  const validateDir = ports.validateWorkingDir ?? validateHandoffWorkingDir;
  const deleteRow = ports.deleteUnsentSessionRow ?? deleteUnsentSessionRow;
  const cleanupDialogueDir = ports.removeEmptyDialogueDir ?? removeEmptyDialogueDir;
  const nextId = ports.createId ?? (() => randomUUID());

  return async (request) => {
    const assertOwner = ports.captureOwner();
    const checkCurrent = async () => {
      assertOwner();
      await ports.assertActionCurrent?.();
      assertOwner();
    };
    await checkCurrent();

    const useWorktreeMode = request.useWorktree ?? 'auto';
    const checkedBase = checkWorktreeBaseRefArg(request.baseRef, useWorktreeMode !== false);
    if (!checkedBase.ok) {
      throw new Error(`[INVALID_PARAMS] ${checkedBase.message}`);
    }
    const baseRef = checkedBase.value;

    const db = readDb().drizzle;
    const [found] = await db
      .select({
        row: sessions,
        botRole: botSessionLinks.role,
      })
      .from(sessions)
      .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
      .where(eq(sessions.id, request.sourceSessionId))
      .limit(1);
    await checkCurrent();

    if (!found || found.row.hiddenAt != null || found.row.status === 'deleted') {
      throw new Error(`[NOT_FOUND] source session ${request.sourceSessionId} not found`);
    }
    const { row: sourceRow, botRole } = found;
    if (sourceRow.remoteHostId) {
      throw new Error('[UNSUPPORTED_CAPABILITY] dedicatedSession is not supported for remote SSH tasks');
    }
    if (sourceRow.source === 'plugin-page' || !sourceRow.agentKind) {
      throw new Error('[UNSUPPORTED_CAPABILITY] dedicatedSession cannot inherit from a plugin page session');
    }
    if (isReviewSessionSource(sourceRow.source)) {
      throw new Error('[UNSUPPORTED_CAPABILITY] dedicatedSession cannot inherit from a read-only review task');
    }
    if (botRole === 'group') {
      throw new Error('[UNSUPPORTED_CAPABILITY] dedicatedSession cannot inherit from an internal group task');
    }
    await ports.assertSourceAllowed?.(sourceRow, botRole ?? null);
    await checkCurrent();

    let explicitWorkingDir: string | undefined;
    if (request.workingDir !== undefined) {
      const checkedDir = await validateDir(request.workingDir);
      await checkCurrent();
      if (!checkedDir.ok) {
        throw new Error(`[INVALID_PARAMS] ${checkedDir.message}`);
      }
      explicitWorkingDir = checkedDir.dir;
    }

    const project = await resolveProject({
      callerSessionId: sourceRow.id,
      ...(explicitWorkingDir !== undefined ? { workingDir: explicitWorkingDir } : {}),
    });
    await checkCurrent();
    if (!project.ok) {
      throw new Error(`[INVALID_PARAMS] ${project.message}`);
    }

    const workspaceKind: 'project' | 'dialogue' =
      project.projectDir === null ? 'dialogue' : 'project';

    let resolvedWorkingDir: string | undefined;
    if (explicitWorkingDir !== undefined) {
      resolvedWorkingDir = explicitWorkingDir;
    } else if (workspaceKind === 'project') {
      resolvedWorkingDir = sourceRow.workingDir || project.projectDir || undefined;
    }

    const effectiveDispatcherId =
      explicitWorkingDir !== undefined ? undefined : sourceRow.id;

    // Without a dedicated worktree, never pin the new session inside the source
    // task's managed worktree (it would disappear when the source task archives).
    if (useWorktreeMode === false && !explicitWorkingDir && resolvedWorkingDir) {
      const own = ports.worktree.getForSession(sourceRow.id);
      if (own && isSamePathOrUnder(resolvedWorkingDir, own.path)) {
        resolvedWorkingDir = own.baseRepo;
      }
    }

    const rawAgentKind =
      sourceRow.agentKind === 'claude-code' ? 'cc' : sourceRow.agentKind;
    if (
      rawAgentKind !== 'cc' &&
      rawAgentKind !== 'codex' &&
      rawAgentKind !== 'pi' &&
      rawAgentKind !== 'acp'
    ) {
      throw new Error(
        `[UNSUPPORTED_CAPABILITY] dedicatedSession cannot inherit unsupported agentKind "${sourceRow.agentKind}"`,
      );
    }
    const normalizedAgentKind: NonNullable<SessionOpenBody['agentKind']> = rawAgentKind;
    const inheritedPermissionMode = permissionModeOrAsk(sourceRow.permissionMode);
    const createdBySession =
      buildSessionCreatedBy({
        sessionId: sourceRow.id,
        title: sourceRow.title,
      }) ?? undefined;
    const sessionTitle = request.title?.trim() || undefined;

    const buildBody = (workingDir: string | undefined): SessionOpenBody => ({
      title: sessionTitle,
      agentKind: normalizedAgentKind,
      model: sourceRow.model,
      providerId: sourceRow.providerId,
      effort: sourceRow.effort || undefined,
      fastMode: normalizedAgentKind === 'acp' ? false : (sourceRow.fastMode ?? false),
      permissionMode: inheritedPermissionMode,
      workspaceKind,
      projectDir: project.projectDir,
      workingDir,
      ...(sourceRow.agentDeviceId ? { agentDeviceId: sourceRow.agentDeviceId } : {}),
      ...(createdBySession ? { createdBySession } : {}),
    });

    const insertRow = async (row: OpenedSessionRow, worktreePath?: string | null) => {
      await readDb().drizzle
        .insert(sessions)
        .values(worktreePath ? { ...row, worktreePath } : row)
        .run();
    };

    const makeCommit = (sessionId: string) => () => {
      assertOwner();
      ports.broadcastCreated(sessionId);
    };

    let wantWorktree = useWorktreeMode !== false;
    let worktreeStatus: ProvisionedDedicatedScheduleSession['worktreeStatus'];
    let asyncBaseRepo: string | null = null;

    if (wantWorktree) {
      if (!resolvedWorkingDir) {
        if (useWorktreeMode === true || baseRef) {
          throw new Error('[INVALID_PARAMS] dedicatedSession.useWorktree requires a project or workingDir');
        }
        wantWorktree = false;
        worktreeStatus = 'skipped-non-git';
      } else {
        const preflight = await resolveHandoffBaseRepo(
          ports.worktree,
          effectiveDispatcherId,
          resolvedWorkingDir,
        );
        await checkCurrent();
        if (preflight.baseRepo === null) {
          if (useWorktreeMode === 'auto' && !baseRef && preflight.reason === 'not-git-repo') {
            wantWorktree = false;
            worktreeStatus = 'skipped-non-git';
          } else {
            throw new Error(`[WORKTREE_UNAVAILABLE] ${preflight.message}`);
          }
        } else {
          asyncBaseRepo = preflight.baseRepo;
        }
      }
    }

    const provisioning = ports.provisioning?.() ?? null;
    if (wantWorktree && asyncBaseRepo && resolvedWorkingDir && provisioning && !baseRef) {
      const sessionId = nextId();
      await checkCurrent();
      const { row: openedRow } = await open(
        {
          id: sessionId,
          deferGitInit: true,
          assertCurrent: assertOwner,
          body: buildBody(resolvedWorkingDir),
        },
        async (row, assertCur) => {
          await checkCurrent();
          assertCur();
          await insertRow(row);
        },
      );
      let outcome: Awaited<ReturnType<HandoffProvisioningService['beginProvisioning']>>;
      try {
        outcome = await provisioning.beginProvisioning({
          sessionId,
          baseRepo: asyncBaseRepo,
          workingDir: resolvedWorkingDir,
          dispatcherSessionId: effectiveDispatcherId,
        });
      } catch (err) {
        provisioning.cancelProvisioning(sessionId);
        await ports.discardWorktree(sessionId).catch(() => undefined);
        await deleteRow(sessionId, readDb().drizzle).catch(() => undefined);
        throw err;
      }
      if (outcome.state === 'failed') {
        await ports.discardWorktree(sessionId).catch(() => undefined);
        await deleteRow(sessionId, readDb().drizzle).catch(() => undefined);
        throw new Error(`[WORKTREE_UNAVAILABLE] ${outcome.message}`);
      }
      const readyPath = outcome.state === 'ready' ? outcome.meta.path : null;
      return {
        sessionId,
        title: openedRow.title ?? sessionTitle ?? null,
        worktreeStatus: outcome.state === 'ready' ? 'ready' : 'provisioning',
        worktreePath: readyPath,
        commit: makeCommit(sessionId),
        rollback: async () => {
          if (outcome.state === 'provisioning') {
            provisioning.cancelProvisioning(sessionId);
          }
          await ports.discardWorktree(sessionId, readyPath ?? undefined).catch(() => undefined);
          await deleteRow(sessionId, readDb().drizzle).catch(() => undefined);
        },
      };
    }

    if (wantWorktree && resolvedWorkingDir) {
      const sessionId = nextId();
      const prep = await prepareHandoffWorktree(
        { ...ports.worktree, createId: () => sessionId },
        effectiveDispatcherId,
        resolvedWorkingDir,
        baseRef ? { sourceRef: baseRef } : undefined,
      );
      if (!prep.ok) {
        const detail = baseRef
          ? `Could not create the worktree from base_ref "${baseRef}": ${prep.message}`
          : prep.message;
        throw new Error(`[WORKTREE_UNAVAILABLE] ${detail}`);
      }
      try {
        await checkCurrent();
        const { row: openedRow } = await open(
          {
            id: sessionId,
            deferGitInit: true,
            assertCurrent: assertOwner,
            body: buildBody(prep.meta.path),
          },
          async (row, assertCur) => {
            await checkCurrent();
            assertCur();
            await insertRow(row, prep.meta.path);
          },
        );
        return {
          sessionId,
          title: openedRow.title ?? sessionTitle ?? null,
          worktreeStatus: 'ready',
          worktreePath: prep.meta.path,
          commit: makeCommit(sessionId),
          rollback: async () => {
            await ports.discardWorktree(sessionId, prep.meta.path).catch(() => undefined);
            await deleteRow(sessionId, readDb().drizzle).catch(() => undefined);
          },
        };
      } catch (err) {
        await ports.discardWorktree(sessionId, prep.meta.path).catch(() => undefined);
        await deleteRow(sessionId, readDb().drizzle).catch(() => undefined);
        throw err;
      }
    }

    const sessionId = nextId();
    await checkCurrent();
    let allocatedDialogueDir: string | undefined;
    try {
      const { row: openedRow } = await open(
        {
          id: sessionId,
          deferGitInit: true,
          assertCurrent: assertOwner,
          body: buildBody(resolvedWorkingDir),
        },
        async (row, assertCur) => {
          await checkCurrent();
          assertCur();
          if (workspaceKind === 'dialogue' && !resolvedWorkingDir && row.workingDir) {
            allocatedDialogueDir = row.workingDir;
          }
          await insertRow(row);
        },
      );
      return {
        sessionId,
        title: openedRow.title ?? sessionTitle ?? null,
        ...(worktreeStatus ? { worktreeStatus } : {}),
        worktreePath: null,
        commit: makeCommit(sessionId),
        rollback: async () => {
          await deleteRow(sessionId, readDb().drizzle).catch(() => undefined);
          if (allocatedDialogueDir) {
            cleanupDialogueDir(sessionId, allocatedDialogueDir);
          }
        },
      };
    } catch (err) {
      await deleteRow(sessionId, readDb().drizzle).catch(() => undefined);
      if (allocatedDialogueDir) {
        cleanupDialogueDir(sessionId, allocatedDialogueDir);
      }
      throw err;
    }
  };
}
