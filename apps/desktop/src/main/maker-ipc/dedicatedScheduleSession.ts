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
  type HandoffWorktreeDeps,
} from './handoffWorktree.js';
import { checkWorktreeBaseRefArg } from '../worktree/sourceRef.js';
import { buildSessionCreatedBy } from '../../shared/sessionOrigin.js';
import { readSessionSenderMessageAnchor } from './senderMessageAnchor.js';
import { isReviewSessionSource } from '../../shared/sessionSource.js';
import type { ModelGroupSessionStart, ModelGroupStartPrepared } from '../model-groups/sessionStart.js';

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
  discardWorktree: (sessionId: string, worktreePath: string) => Promise<unknown>;
  deleteUnsentSessionRow?: typeof deleteUnsentSessionRow;
  removeEmptyDialogueDir?: typeof removeEmptyDialogueDir;
  /** Optional Smart Routing starter: resolves `request.modelGroup` and binds it when committed. */
  modelGroupStart?: Pick<ModelGroupSessionStart, 'prepare' | 'attach'>;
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
    const sourceMessageClientId = await readSessionSenderMessageAnchor(db, sourceRow.id);
    const createdBySession =
      buildSessionCreatedBy({
        sessionId: sourceRow.id,
        title: sourceRow.title,
        messageClientId: sourceMessageClientId,
      }) ?? undefined;
    const sessionTitle = request.title?.trim() || undefined;

    let sessionAgentKind: NonNullable<SessionOpenBody['agentKind']> = normalizedAgentKind;
    let sessionModel: SessionOpenBody['model'] = sourceRow.model;
    let sessionProviderId: SessionOpenBody['providerId'] = sourceRow.providerId;
    let sessionEffort: string | undefined = sourceRow.effort || undefined;
    let sessionFastMode: boolean | 'ultrafast' = normalizedAgentKind === 'acp' ? false : (sourceRow.fastMode ?? false);
    let sessionAgentDeviceId: string | undefined = sourceRow.agentDeviceId || undefined;
    let preparedModelGroup: ModelGroupStartPrepared | null = null;

    const requestedGroupId = request.modelGroup?.trim();
    if (requestedGroupId && ports.modelGroupStart) {
      const routeContext = request.modelRoute?.effort || request.modelRoute?.fastMode
        ? {
            ...(request.modelRoute.effort ? { effort: request.modelRoute.effort } : {}),
            ...(request.modelRoute.fastMode ? { fastMode: request.modelRoute.fastMode } : {}),
          }
        : undefined;
      preparedModelGroup = await ports.modelGroupStart.prepare(requestedGroupId, {
        scheduled: true,
        keptModelName: request.modelRoute?.model?.trim() || sourceRow.model || normalizedAgentKind,
        localOnly: Boolean(request.modelRoute?.localOnly),
        ...(routeContext ? { context: routeContext } : {}),
      }).catch(() => null);
      await checkCurrent();
      if (preparedModelGroup?.route) {
        const { route } = preparedModelGroup;
        sessionAgentKind = route.agentKind;
        sessionModel = route.model;
        sessionProviderId = route.providerId;
        sessionEffort = route.effort || undefined;
        sessionFastMode = route.agentKind === 'acp' ? false : (route.fastMode ?? false);
        sessionAgentDeviceId = route.agentDeviceId || undefined;
      } else if (request.modelRoute?.model?.trim()) {
        const rawFallbackKind = request.modelRoute.agentKind === 'claude-code'
          ? 'cc'
          : request.modelRoute.agentKind;
        const fallbackKind: NonNullable<SessionOpenBody['agentKind']> =
          rawFallbackKind === 'cc' || rawFallbackKind === 'codex' || rawFallbackKind === 'pi' || rawFallbackKind === 'acp'
            ? rawFallbackKind
            : normalizedAgentKind;
        sessionAgentKind = fallbackKind;
        sessionModel = request.modelRoute.model.trim();
        sessionProviderId = request.modelRoute.providerId?.trim() || null;
        sessionEffort = request.modelRoute.effort || undefined;
        sessionFastMode = fallbackKind === 'acp' ? false : (request.modelRoute.fastMode ?? false);
        sessionAgentDeviceId = request.modelRoute.agentDeviceId === undefined
          ? (sourceRow.agentDeviceId || undefined)
          : (request.modelRoute.agentDeviceId.trim() || undefined);
      }
    }

    const buildBody = (workingDir: string | undefined): SessionOpenBody => ({
      title: sessionTitle,
      agentKind: sessionAgentKind,
      model: sessionModel,
      providerId: sessionProviderId,
      effort: sessionEffort,
      fastMode: sessionFastMode,
      permissionMode: inheritedPermissionMode,
      workspaceKind,
      projectDir: project.projectDir,
      workingDir,
      ...(sessionAgentDeviceId ? { agentDeviceId: sessionAgentDeviceId } : {}),
      ...(createdBySession ? { createdBySession } : {}),
    });

    const insertRow = async (row: OpenedSessionRow, worktreePath: string | null) => {
      await db
        .insert(sessions)
        .values(worktreePath ? { ...row, worktreePath } : row)
        .run();
    };

    const makeCommit = (sessionId: string) => () => {
      assertOwner();
      if (preparedModelGroup) {
        ports.modelGroupStart?.attach(sessionId, preparedModelGroup.token);
      }
      ports.broadcastCreated(sessionId);
    };

    let worktreeStatus: ProvisionedDedicatedScheduleSession['worktreeStatus'];
    const sessionId = nextId();
    let worktreePath: string | null = null;
    if (useWorktreeMode !== false && resolvedWorkingDir) {
      const prep = await prepareHandoffWorktree(
        { ...ports.worktree, createId: () => sessionId },
        effectiveDispatcherId,
        resolvedWorkingDir,
        baseRef ? { sourceRef: baseRef } : undefined,
      );
      if (prep.ok) {
        worktreePath = prep.meta.path;
        worktreeStatus = 'ready';
      } else if (useWorktreeMode === 'auto' && !baseRef && prep.reason === 'not-git-repo') {
        worktreeStatus = 'skipped-non-git';
      } else {
        const detail = baseRef
          ? `Could not create the worktree from base_ref "${baseRef}": ${prep.message}`
          : prep.message;
        throw new Error(`[WORKTREE_UNAVAILABLE] ${detail}`);
      }
    } else if (useWorktreeMode === true || baseRef) {
      throw new Error('[INVALID_PARAMS] dedicatedSession.useWorktree requires a project or workingDir');
    } else if (useWorktreeMode === 'auto') {
      worktreeStatus = 'skipped-non-git';
    }

    let allocatedDialogueDir: string | undefined;
    const rollback = async () => {
      try {
        await deleteRow(sessionId, db);
        const remaining = await db.select({ id: sessions.id }).from(sessions)
          .where(eq(sessions.id, sessionId)).get();
        if (remaining) return;
      } catch {
        return;
      }
      if (worktreePath) {
        await ports.discardWorktree(sessionId, worktreePath).catch(() => undefined);
      }
      if (allocatedDialogueDir) {
        cleanupDialogueDir(sessionId, allocatedDialogueDir);
      }
    };
    try {
      await checkCurrent();
      const { row: openedRow } = await open(
        {
          id: sessionId,
          deferGitInit: true,
          assertCurrent: assertOwner,
          body: buildBody(worktreePath ?? resolvedWorkingDir),
        },
        async (row, assertCur) => {
          await checkCurrent();
          assertCur();
          if (workspaceKind === 'dialogue' && !worktreePath && !resolvedWorkingDir && row.workingDir) {
            allocatedDialogueDir = row.workingDir;
          }
          await insertRow(row, worktreePath);
        },
      );
      return {
        sessionId,
        title: openedRow.title ?? sessionTitle ?? null,
        ...(worktreeStatus ? { worktreeStatus } : {}),
        worktreePath,
        commit: makeCommit(sessionId),
        rollback,
      };
    } catch (err) {
      await rollback();
      throw err;
    }
  };
}
