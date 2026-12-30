import { isAbsolute } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { getCurrentDbClientSnapshot } from '../client/current.js';
import { sessions } from '../schema.js';
import { projectForNewTask, projectForUserTask } from '../../mcp-integrations/projectManagementCore.js';
import { openSession } from '../sessionOpening.js';
import { sessionCreateToRow, sessionToCamel, normalizeRemoteHostId } from '../mapper.js';
import { ensureDialogueWorkspaceDir } from '../dialogueWorkspace.js';
import { resolveBusinessSessionId } from '../../sessionIds.js';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { projectSessionContextWindow, type ContextWindowSession } from '../../../shared/sessionContextWindow.js';
import { isRetainableProjectSession } from '../../../shared/sessionSource.js';
import { requireObject, requireString, throwIpcError } from '../../utils/ipcValidate.js';
import { isDeviceLinkInvoke } from '../../device-link/invoke-context.js';
import { isSharedTaskPeer, parseProviderSharePeer } from '@cindy/device-link';
import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines.js';
import { assertRendererSessionSourceAllowed } from './sessionSourceGuard.js';
import { consumeWritableDirectoryPickerGrants, WritableDirectoryPickerGrantError } from '../../maker-ipc/writableDirectoryPickerGrant.js';
import { forgetProvisionalSession, isProvisionalSession, markProvisionalSession } from '../provisionalSessions.js';
import { touchRecentWorkdir } from './recentWorkdirsCore.js';
import { managedWorktreeRoot } from '../../worktree/managedResourcePath.js';
import { withWorktreeResourceLocks } from '../../worktree/resourceLock.js';
import { createLogger } from '../../logger.js';
import { withSessionRouteLock } from '../sessionRouteLock.js';
import { createWorktreeCreateProgressEmitter } from '../../worktree/createProgressThrottleCore.js';
import type { CreateWorktreeReq, CreateWorktreeResp } from '../../worktree/types.js';
import type { WorktreeProvisioningProgress } from '../../../shared/worktreeProvisioning.js';
import { isValidWorktreeSparseProfileId } from '../../../shared/worktreeSparseProfile.js';

const log = createLogger('local-db-sessions');
const inflightLocalPluginWorktreeCreates = new WeakMap<object, Set<string>>();

function getInflightLocalPluginWorktreeCreates(owner: object): Set<string> {
  let set = inflightLocalPluginWorktreeCreates.get(owner);
  if (!set) {
    set = new Set<string>();
    inflightLocalPluginWorktreeCreates.set(owner, set);
  }
  return set;
}

export interface UserSessionCreatePorts {
  review?: { parentId: string; operationId: string; token: string };
  expectedWorkspaceKind?: 'dialogue' | 'project';
  assertCurrent?: () => void;
  assertBeforeInsert?: () => void;
  didInsert?: () => void;
  ignoreLocalDraftDefaults?: boolean;
  resolveContextWindow?: (session: ContextWindowSession) => number | null;
  senderId: number;
  userDataDir: string;
  notifyPluginSessionCreated(input: { sessionId: string; workdir?: string }): void;
  authorizeWritableDirs?: (dirs: readonly string[]) => void;
  onWorktreeCreateProgress?: (sessionId: string, progress: WorktreeProvisioningProgress) => void;
  localPluginWorktrees?: {
    create(
      request: CreateWorktreeReq,
      assertCurrent: () => void,
      onProgress?: (progress: WorktreeProvisioningProgress) => void,
    ): Promise<CreateWorktreeResp>;
    discard(sessionId: string, path: string, canRemove: () => Promise<boolean>): Promise<unknown>;
  };
}

export async function withWorktreeMutation<T>(resources: string[], task: () => Promise<T>): Promise<T> {
  try {
    return await withWorktreeResourceLocks(resources, task);
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code && error instanceof Error && error.message.startsWith(`[${code}]`)) throw error;
    log.warn('worktree mutation postponed', { code: code ?? 'unavailable' });
    throwIpcError(
      'PRECONDITION_FAILED',
      'Worktree is busy or its recovery record could not be saved',
    );
  }
}

export async function createUserSession(body: unknown, ports: UserSessionCreatePorts) {
    const owner = getCurrentDbClientSnapshot();
    const assertOwner = () => {
      ports.assertCurrent?.();
      if (!owner || getCurrentDbClientSnapshot() !== owner) throwIpcError('PRECONDITION_FAILED', 'Account changed; create the task again');
    };
    assertOwner();
    const db = owner!.client.drizzle;
    const now = Date.now();
    const bodyObj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const id = resolveBusinessSessionId(bodyObj.id);
    const { provisional: provisionalFlag, localPluginWorktree, createdBySession: _createdBySession, ...sessionBody } = bodyObj;
    const provisional = provisionalFlag === true;
    if (provisional && (
      bodyObj.remoteHostId || bodyObj.agentDeviceId || bodyObj.orcaRole || bodyObj.source !== undefined
      || (Array.isArray(bodyObj.writableDirs) && bodyObj.writableDirs.length > 0)
    )) {
      throwIpcError('INVALID_PARAMS', 'only ordinary local tasks can be opened before the first send');
    }
    const createBody = sessionBody as Parameters<typeof sessionCreateToRow>[1];
    const ALLOWED_AGENT_KINDS = new Set<string>(['cc', 'codex', 'pi', 'acp']);
    if (bodyObj.agentKind !== undefined && !ALLOWED_AGENT_KINDS.has(bodyObj.agentKind as string)) {
      throwIpcError('INVALID_PARAMS', `invalid agentKind: ${String(bodyObj.agentKind)}`);
    }
    if (bodyObj.agentKind === 'acp') {
      if (isDeviceLinkInvoke()) throwIpcError('INVALID_PARAMS', 'plugin engine tasks can only be created on this computer');
      if (!pluginEngineKeyFromProviderId(typeof bodyObj.providerId === 'string' ? bodyObj.providerId : null)) {
        throwIpcError('INVALID_PARAMS', 'a plugin engine task needs providerId acp-plugin:<plugin>:<harness>');
      }
      if (bodyObj.remoteHostId) {
        throwIpcError('INVALID_PARAMS', 'plugin engine tasks do not run in SSH workspaces');
      }
      if (bodyObj.agentDeviceId !== undefined && bodyObj.agentDeviceId !== null
        && (typeof bodyObj.agentDeviceId !== 'string'
          || isSharedTaskPeer(bodyObj.agentDeviceId)
          || Boolean(parseProviderSharePeer(bodyObj.agentDeviceId)))) {
        throwIpcError('INVALID_PARAMS', 'invalid agentDeviceId for plugin engine task');
      }
    }
    if (
      bodyObj.title !== undefined &&
      (typeof bodyObj.title !== 'string' || bodyObj.title.length > 200)
    ) {
      throwIpcError('INVALID_PARAMS', 'title must be a string no longer than 200 characters');
    }
    const ALLOWED_WORKSPACE_KINDS = new Set<string>(['project', 'dialogue']);
    if (
      bodyObj.workspaceKind !== undefined &&
      !ALLOWED_WORKSPACE_KINDS.has(bodyObj.workspaceKind as string)
    ) {
      throwIpcError('INVALID_PARAMS', `invalid workspaceKind: ${String(bodyObj.workspaceKind)}`);
    }
    const ALLOWED_ORCA_ROLES = new Set<string>(['lead', 'worker']);
    if (
      bodyObj.orcaRole !== undefined &&
      bodyObj.orcaRole !== null &&
      !ALLOWED_ORCA_ROLES.has(bodyObj.orcaRole as string)
    ) {
      throwIpcError('INVALID_PARAMS', `invalid orcaRole: ${String(bodyObj.orcaRole)}`);
    }
    if (
      bodyObj.agentDeviceId !== undefined &&
      bodyObj.agentDeviceId !== null &&
      (typeof bodyObj.agentDeviceId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(bodyObj.agentDeviceId))
    ) {
      throwIpcError('INVALID_PARAMS', 'agentDeviceId must be a device id');
    }
    const requestedKind =
      (createBody?.workspaceKind as 'project' | 'dialogue' | undefined) ?? 'project';
    const explicitWorkingDir =
      normalizeWorkingDirForStorage(
        typeof createBody?.workingDir === 'string' ? createBody.workingDir : null,
      ) ?? undefined;
    const worktrees = ports.localPluginWorktrees;
    let worktreeRequest: CreateWorktreeReq | undefined;
    let projectLookupDir = explicitWorkingDir;
    if (localPluginWorktree !== undefined) {
      if (!worktrees || bodyObj.agentKind !== 'acp' || requestedKind !== 'project' ||
        provisional || bodyObj.source !== undefined || bodyObj.orcaRole ||
        !explicitWorkingDir || !isAbsolute(explicitWorkingDir) || explicitWorkingDir.includes('\0') ||
        explicitWorkingDir.length > 4096) {
        throwIpcError('INVALID_PARAMS', 'Worktree creation requires an ordinary local plugin engine project task');
      }
      const request = requireObject(localPluginWorktree, 'localPluginWorktree');
      if (request.sourceDir !== undefined) {
        const dir = requireString(request.sourceDir, 'worktree.sourceDir');
        if (!isAbsolute(dir) || dir.includes('\0') || dir.length > 4096) {
          throwIpcError('INVALID_PARAMS', 'Invalid worktree source directory');
        }
        projectLookupDir = normalizeWorkingDirForStorage(dir) ?? explicitWorkingDir;
      }
      const name = requireString(request.name, 'worktree.name');
      const sourceBranch = requireString(request.sourceBranch, 'worktree.sourceBranch');
      const sparseProfile = request.sparseProfile === undefined
        ? undefined
        : requireString(request.sparseProfile, 'worktree.sparseProfile');
      if (name.length > 20 || sourceBranch.length > 1024 || sourceBranch.startsWith('-') || sourceBranch.includes('\0')) {
        throwIpcError('INVALID_PARAMS', 'Invalid worktree name or source branch');
      }
      if (sparseProfile !== undefined && !isValidWorktreeSparseProfileId(sparseProfile)) {
        throwIpcError('INVALID_PARAMS', 'Invalid worktree sparse profile');
      }
      worktreeRequest = {
        sessionId: id,
        baseRepo: explicitWorkingDir,
        name,
        sourceBranch,
        ...(sparseProfile ? { sparseProfile } : {}),
      };
    }
    assertRendererSessionSourceAllowed({
      source: bodyObj.source,
      workingDir: explicitWorkingDir,
      remoteHostId: createBody?.remoteHostId,
      userData: ports.userDataDir,
    });
    const localUserProject = createBody?.workspaceKind === 'project' && !createBody.remoteHostId &&
      createBody.projectDir === undefined && !ports.review && !createBody.source && (!isDeviceLinkInvoke() || !createBody.orcaRole);
    const membership = localUserProject && projectLookupDir
      ? await projectForUserTask(projectLookupDir)
      : requestedKind === 'project' && !createBody?.remoteHostId
        ? await projectForNewTask(explicitWorkingDir, createBody?.projectDir)
        : requestedKind === 'dialogue' ? { projectDir: null, workspaceKind: 'dialogue' as const } : undefined;
    assertOwner();
    const workspaceKind = membership?.workspaceKind ?? requestedKind;
    if (ports.expectedWorkspaceKind && ports.expectedWorkspaceKind !== workspaceKind)
      throwIpcError('PRECONDITION_FAILED', 'Project membership changed before task creation');
    const workingDir =
      workspaceKind === 'dialogue' && !explicitWorkingDir
        ? ensureDialogueWorkspaceDir(id, now)
        : explicitWorkingDir ?? membership?.projectDir ?? undefined;
    if (workspaceKind === 'dialogue' && !explicitWorkingDir) {
      log.info('[localDb] allocated dialogue workspace', { sessionId: id, workingDir });
    }
    const requestedWritableDirs = createBody?.writableDirs ?? [];
    if (
      !Array.isArray(requestedWritableDirs) ||
      !requestedWritableDirs.every((dir) => typeof dir === 'string')
    ) {
      throwIpcError('INVALID_PARAMS', 'writableDirs must be string[]');
    }
    const requestedRemoteHostId = normalizeRemoteHostId(createBody?.remoteHostId);
    if (requestedRemoteHostId && requestedWritableDirs.length > 0) {
      throwIpcError(
        'PRECONDITION_FAILED',
        'remote writable directories can only be revoked from an existing task',
      );
    }
    if (!requestedRemoteHostId && requestedWritableDirs.length > 0) {
      try {
        if (ports.authorizeWritableDirs) ports.authorizeWritableDirs(requestedWritableDirs);
        else await consumeWritableDirectoryPickerGrants({
          scopeId: id,
          senderId: ports.senderId,
          requestedDirs: requestedWritableDirs,
          previousDirs: [],
        });
      } catch (error) {
        throwIpcError(
          error instanceof WritableDirectoryPickerGrantError ? error.code : 'PRECONDITION_FAILED',
          error instanceof Error ? error.message : 'Writable directory authorization failed',
        );
      }
    }
    assertOwner();
    const markedProvisional = provisional && !isProvisionalSession(id);
    if (markedProvisional) {
      const managedDir = workspaceKind === 'dialogue' && !explicitWorkingDir ? workingDir : undefined;
      markProvisionalSession(id, now, managedDir);
    }
    let insertRow: Awaited<ReturnType<typeof openSession>>['row'];
    let row: typeof sessions.$inferSelect | undefined;
    try {
      ({ row: insertRow } = await openSession({ id, now, assertCurrent: assertOwner, assertWritable: ports.assertBeforeInsert ? assertOwner : undefined,
        body: { ...createBody, ...membership, workspaceKind, workingDir },
        ...(ports.review ? { source: 'review' as const,
          finalize: () => ({ permissionMode: 'ask' as const, parentSessionId: ports.review!.parentId }) } : {}),
        ...(ports.ignoreLocalDraftDefaults ? { ignoreLocalDraftDefaults: true } : {}),
        ...(ports.review || provisional || worktreeRequest ? { deferGitInit: true } : {}),
      }, async (prepared, assertCurrent) => {
        if (worktreeRequest && worktrees) {
          const request = worktreeRequest;
          const ownerInflight = getInflightLocalPluginWorktreeCreates(owner!);
          const isUnclaimed = async () => {
            assertCurrent();
            const [existing] = await db.select({ id: sessions.id }).from(sessions)
              .where(eq(sessions.id, id)).limit(1);
            assertCurrent();
            return !existing;
          };
          await withSessionRouteLock(id, async () => {
            assertCurrent();
            if (ownerInflight.has(id) || !(await isUnclaimed())) {
              throwIpcError('PRECONDITION_FAILED', 'The task already exists');
            }
            ownerInflight.add(id);
          }, undefined, () => 'createUserSession:reserve');
          try {
            const onProgress = ports.onWorktreeCreateProgress
              ? createWorktreeCreateProgressEmitter((progress) => {
                  ports.onWorktreeCreateProgress?.(request.sessionId, progress);
                })
              : undefined;
            const result = await (onProgress
              ? worktrees.create(request, assertCurrent, onProgress)
              : worktrees.create(request, assertCurrent));
            if (!result.ok) throwIpcError('PRECONDITION_FAILED', 'Could not create the task worktree');
            const worktreePath = normalizeWorkingDirForStorage(result.meta.path)!;
            const isWorktreeUnclaimed = async () => {
              assertCurrent();
              const [existing] = await db.select({
                id: sessions.id,
                workingDir: sessions.workingDir,
                worktreePath: sessions.worktreePath,
              }).from(sessions).where(eq(sessions.id, id)).limit(1);
              assertCurrent();
              if (!existing) return true;
              return existing.workingDir !== worktreePath && existing.worktreePath !== worktreePath;
            };
            try {
              await withSessionRouteLock(id, async () => {
                await withWorktreeMutation([worktreePath], async () => {
                  assertCurrent();
                  if (!(await isUnclaimed())) {
                    throwIpcError('PRECONDITION_FAILED', 'The task already exists');
                  }
                  assertCurrent();
                  ports.assertBeforeInsert?.();
                  await db.insert(sessions).values({ ...prepared, workingDir: worktreePath, worktreePath });
                });
              }, undefined, () => 'createUserSession:commit');
            } catch (error) {
              await worktrees.discard(id, result.meta.path, isWorktreeUnclaimed).catch(() => {
                log.warn('Could not discard an unclaimed plugin task worktree', { sessionId: id });
              });
              throw error;
            }
          } finally {
            ownerInflight.delete(id);
          }
          return;
        }
        const resource = !prepared.remoteHostId && prepared.workingDir
          ? managedWorktreeRoot(prepared.workingDir) : null;
        const insert = async () => {
          assertCurrent();
          ports.assertBeforeInsert?.();
          const review = ports.review;
          if (review) {
            db.transaction(t => {
              const owned = t.get(sql`SELECT 1 FROM review_start_receipts r JOIN messages m
                ON m.session_id=r.source_session_id AND m.client_id='review:source-lease:v1' AND m.content=r.original_token
                WHERE r.source_session_id=${review.parentId} AND r.operation_id=${review.operationId}
                AND r.owner_scope=${owner!.userId} AND r.original_token=${review.token}
                AND r.child_id=${id} AND r.phase='card-created'`);
              if (!owned) throwIpcError('PRECONDITION_FAILED', 'Reviewer reservation changed');
              t.insert(sessions).values(prepared).run();
            }, { behavior: 'immediate' });
          } else await db.insert(sessions).values(prepared).run();
          ports.didInsert?.();
        };
        if (resource) await withWorktreeMutation([resource], insert);
        else await insert();
      }));
      [row] = await db.select().from(sessions).where(eq(sessions.id, id));
      assertOwner();
    } catch (error) {
      if (markedProvisional) forgetProvisionalSession(id);
      throw error;
    }
    if (!row) throwIpcError('NOT_FOUND', 'Session 创建后查询失败');
    if (provisional) {
      log.info('provisional session opened', { sessionId: id, workspaceKind: insertRow.workspaceKind });
      return sessionToCamel({ ...row, messageCount: 0 });
    }
    if (
      !ports.review && insertRow.workspaceKind === 'project' &&
      insertRow.workingDir &&
      !insertRow.remoteHostId &&
      isRetainableProjectSession(insertRow)
    ) {
      void touchRecentWorkdir(insertRow.projectDir ?? insertRow.workingDir, now);
    }
    ports.notifyPluginSessionCreated({ sessionId: id, ...(row.workingDir ? { workdir: row.workingDir } : {}) });
    return sessionToCamel(projectSessionContextWindow({ ...row, messageCount: 0 }, ports.resolveContextWindow));
}
