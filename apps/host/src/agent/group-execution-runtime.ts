import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { Maker } from '@cindy/maker-core';
import { botGroupLiveTaskStateOfPhase } from '@cindy/maker-shared/botGroupChat';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import { listPrRefs } from '../../../desktop/src/main/git-context/prRefsStore.js';
import { ensureDialogueWorkspaceDir } from '../../../desktop/src/main/localDb/dialogueWorkspace.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { recordSessionTurnDeliveredElsewhere } from '../../../desktop/src/main/localDb/sessionActiveTurn.js';
import { openSession, type SessionOpenBody } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { getSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { createBotGroupWorkDir } from '../../../desktop/src/main/maker-ipc/botGroupWorkDir.js';
import { createBotGroupAttachmentStoreCore } from '../../../desktop/src/main/maker-ipc/botGroupAttachmentsCore.js';
import { teammateWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import { createBotPermissionSync } from '../../../desktop/src/main/maker-ipc/botPermissionSyncCore.js';
import { markGroupCindyTask } from '../../../desktop/src/main/maker-ipc/groupCollaborationSkill.js';
import { refineGroupTopic } from '../../../desktop/src/main/maker-ipc/groupTaskNaming.js';
import { findRepositoriesFolders, findRepositoryFolders } from '../../../desktop/src/main/maker-ipc/groupProjectFolder.js';
import { prepareHandoffWorktree, type HandoffWorktreeDeps } from '../../../desktop/src/main/maker-ipc/handoffWorktree.js';
import { SessionEffortUnsupportedError, SessionModelUnavailableError } from '../../../desktop/src/main/maker-ipc/sessionExecutionSelection.js';
import { listVisibleRegisteredProjectPaths, projectForNewTask, registeredTaskProject, validateGroupProjectDir } from '../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import { hostHandoffSourceResolvers } from './handoff-source-resolvers.js';
import { gitExec } from '../../../desktop/src/main/worktree/gitExec.js';
import { runGit } from '../../../desktop/src/main/git-review/gitRunner.js';
import { getForSession, listAll, revParseCommit } from '../../../desktop/src/main/worktree/WorktreeManager.js';
import type { HostGroupExecutionBindings, HostGroupExecutionScope } from './group-execution-entry.js';
import { createHostGroupExecutionLocal, type createHostGroupToolAuthority } from './group-execution-local.js';
import type { HostWorktreeLifecycle } from './worktree-lifecycle.js';
import { hostBlobStore } from '../media-store.js';

type Runtime = HostGroupExecutionBindings['runtime'];

export function bindHostGroupExecutionRuntime(scope: HostGroupExecutionScope, ports: {
  input: {
    dispatchGroup(input: Parameters<Runtime['dispatch']>[0], current: () => void): ReturnType<Runtime['dispatch']>;
    isGroupInputLive(id: string, clientId: string): boolean;
    hasQueuedItems?(id: string): boolean;
    stopGroupInput(id: string, clientId: string): Promise<void>;
    closeRuntime(id: string): Promise<void>;
  };
  maker: () => Maker | null;
  companionCanClaim(botId: string): boolean;
  readPrimaryRoute: Parameters<typeof createHostGroupExecutionLocal>[0]['lane']['readPrimaryRoute'];
  openDefaults(fallback?: boolean): Promise<SessionOpenBody>;
  sessionCreated(id: string): void;
  sessionPatched(id: string, patch: Record<string, unknown>, ownerStamp?: DataOwnerPushStamp): void;
  pendingInteraction(id: string): boolean;
  acknowledgeAttention?(id: string): Promise<void>;
  readLocalActivity(id: string): Promise<SessionActivitySnapshot>;
  worktree: HostWorktreeLifecycle;
  authority: ReturnType<typeof createHostGroupToolAuthority>;
  translate: (key: string) => string;
  decidePlan: HostGroupExecutionBindings['decidePlan'];
  log: NonNullable<Runtime['log']>;
}): HostGroupExecutionBindings {
  const assertCurrent = () => { if (!scope.current()) throw new Error('OWNER_CHANGED'); };
  assertCurrent();
  const root = ownerScopedUserDataPath();
  const attachments = createBotGroupAttachmentStoreCore({
    ownerRoot: () => root, db: () => scope.owner.client.drizzle,
    blobStore: hostBlobStore, assertCurrent, log: ports.log,
  });
  const { syncBotLanePermission, syncBotLinkedLanePermissions } = createBotPermissionSync({
    getMakerIfReady: ports.maker, broadcastSessionPatched: ports.sessionPatched,
  });
  const local = createHostGroupExecutionLocal({
    ...scope, userDataDir: root, translate: ports.translate, authority: ports.authority, registeredProject: registeredTaskProject,
    log: ports.log, announceArchived: (id, ownerStamp) => ports.sessionPatched(id, { status: 'archived' }, ownerStamp),
    lane: {
      readPrimaryRoute: ports.readPrimaryRoute, syncLanePermission: syncBotLanePermission, syncLinkedPermissions: syncBotLinkedLanePermissions,
      sessionCreated: ports.sessionCreated,
      sessionArchived: id => ports.sessionPatched(id, { status: 'archived' }),
    },
  });
  const worktree: HandoffWorktreeDeps = {
    getForSession, listAll, detectCwd: ports.worktree.detect, listBranches: ports.worktree.listBranches,
    suggestName: ports.worktree.suggestName, resolveCommit: revParseCommit,
    ...hostHandoffSourceResolvers, createId: randomUUID,
    createWorktree: (request, options) => ports.worktree.createWorktree(request, {
      ...options, awaitFullCheckout: true, assertWriteAllowed: assertCurrent,
    }),
  };
  const workDir = createBotGroupWorkDir({
    ownerRoot: () => root,
    defaultFolder: async () => {
      assertCurrent();
      return ensureDialogueWorkspaceDir(randomUUID(), Date.now());
    },
    detectRepo: ports.worktree.detect,
    async prepareWorktree(projectDir) {
      assertCurrent();
      const prepared = await prepareHandoffWorktree(worktree, undefined, projectDir);
      assertCurrent();
      return prepared.ok ? { ok: true, sessionId: prepared.sessionId, workingDir: prepared.meta.path, branch: prepared.meta.branch } : prepared;
    },
    git: async (args, cwd) => (await gitExec(args, cwd, { timeoutMs: 10_000, repairSafeDirectory: false })).stdout,
    async trashItem() { throw new Error('CLOUD_GROUP_FOLDER_TRASH_UNAVAILABLE'); },
  });
  const readTask = async (id: string) => {
    assertCurrent();
    const [row] = await scope.owner.client.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1);
    assertCurrent();
    return row;
  };
  const runtime: Runtime = {
    log: ports.log, workDir,
    refineTopicTitle: refineGroupTopic,
    ensureLane: async input => {
      try { return await local.ensureLane(input); }
      catch (error) { return { ok: false, errorCode: 'LANE_UNAVAILABLE', message: error instanceof Error ? error.message : String(error) }; }
    },
    syncLanePermission: async id => { assertCurrent(); await syncBotLanePermission(id); assertCurrent(); },
    readLaneContext(id) {
      const session = ports.maker()?.getSession(id);
      if (!session || session.getStatus() !== 'active' || !session.sdkSessionId) return null;
      return { key: JSON.stringify([session.instanceId, session.sdkSessionId, session.agentKind, session.model,
        getSessionProvider(id), session.getTurnGeneration()]), contextTokens: session.getUsageSnapshot().contextTokens };
    },
    dispatch: input => ports.input.dispatchGroup(input, assertCurrent),
    abortLane: (id, clientId) => clientId ? ports.input.stopGroupInput(id, clientId) : ports.input.closeRuntime(id),
    async closeLanes(ids) {
      assertCurrent();
      await Promise.allSettled(ids.map(id => ports.input.closeRuntime(id)));
    },
    isGroupInputLive: ports.input.isGroupInputLive,
    hasPendingInteraction: ports.pendingInteraction,
    onGroupAssistantReplyDelivered: async (sessionId, turn) => {
      assertCurrent();
      const isBusyOrWaiting = () =>
        Boolean(ports.maker()?.getSession(sessionId)?.isTurnRunning()) ||
        ports.pendingInteraction(sessionId) ||
        Boolean(ports.input.hasQueuedItems?.(sessionId));
      if (isBusyOrWaiting()) return;
      const handledAt = Date.now();
      const recorded = await recordSessionTurnDeliveredElsewhere(sessionId, handledAt, turn);
      assertCurrent();
      if (!recorded || isBusyOrWaiting()) return;
      await ports.acknowledgeAttention?.(sessionId).catch(() => undefined);
    },
    projectOfWorkDir: async dir => (await projectForNewTask(dir)).projectDir,
    async ensureGroupAssistantSession({ sessionId, title, projectDir }) {
      try {
        const row = sessionId ? await readTask(sessionId) : undefined;
        const stored = row?.workspaceKind === 'project' ? row.projectDir ?? row.workingDir : null;
        if (row?.status === 'active' && stored === projectDir && !row.remoteHostId && !row.agentDeviceId)
          return { ok: true, sessionId: row.id, created: false };
        const open = async (fallback = false, omitEffort = false) => openSession({ assertCurrent, body: {
          ...(await ports.openDefaults(fallback)), ...(omitEffort ? { effort: undefined } : {}),
          title, projectDir, workspaceKind: projectDir ? 'project' : 'dialogue',
          workingDir: projectDir ?? undefined,
        } });
        let modelFallback: { name?: string } | undefined;
        const { row: created } = await open().catch(error => {
          if (error instanceof SessionEffortUnsupportedError) return open(false, true);
          throw error;
        }).catch(async error => {
          if (!(error instanceof SessionModelUnavailableError)) throw error;
          const fallback = await open(true);
          modelFallback = { name: fallback.row.model };
          return fallback;
        });
        markGroupCindyTask(created.id);
        ports.sessionCreated(created.id);
        return { ok: true, sessionId: created.id, created: true, ...(modelFallback ? { modelFallback } : {}) };
      } catch (error) {
        return { ok: false, errorCode: error instanceof SessionModelUnavailableError ? 'MODEL_UNAVAILABLE' : 'LANE_UNAVAILABLE',
          message: error instanceof Error ? error.message : String(error) };
      }
    },
    async readGroupTaskStatus(id, options) {
      const row = await readTask(id);
      if (!row || row.status === 'deleted' || row.remoteHostId || row.agentDeviceId) return null;
      const [activity, refs] = await Promise.all([ports.readLocalActivity(id), listPrRefs(id).catch(() => [])]);
      assertCurrent();
      const phase = ports.pendingInteraction(id) ? 'needs-interaction' : activity.phase;
      const prUrl = refs.find(ref => /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(ref.url))?.url;
      return { title: row.title, state: botGroupLiveTaskStateOfPhase(phase), ...(prUrl ? { prUrl } : {}), ...(options?.model ? { model: row.model } : {}) };
    },
  };
  return { local, runtime, decidePlan: ports.decidePlan, prepareAttachments: attachments.prepare,
    companion: {
      installConfirmed: ports.companionCanClaim,
      isShadowed: () => false,
      isDirectRoom: () => false,
      receivePrivateReport: async () => false,
      kickMirror: () => {},
    },
    projects: {
      executorProject: botId => registeredTaskProject(teammateWorkspaceDir(root, botId)),
      validate: validateGroupProjectDir,
      async findRegistered(repository) {
        assertCurrent();
        const registered = await listVisibleRegisteredProjectPaths();
        if (!registered.ok) throw new Error(registered.message);
        return findRepositoryFolders(registered.paths, repository, {
          remotes: async dir => (await runGit(['config', '--get-regexp', '^remote\\..*\\.url$'],
            { cwd: dir, timeoutMs: 3_000, allowedExitCodes: [0, 1, 128] })).stdout.split('\n').map(line => line.trim().split(/\s+/)[1] ?? '').filter(Boolean),
          isMainCheckout: async dir => (await stat(path.join(dir, '.git'))).isDirectory(),
        });
      },
      async findRegisteredMany(repositories) {
        assertCurrent();
        const registered = await listVisibleRegisteredProjectPaths();
        if (!registered.ok) throw new Error(registered.message);
        return findRepositoriesFolders(registered.paths, repositories, {
          remotes: async dir => (await runGit(['config', '--get-regexp', '^remote\\..*\\.url$'],
            { cwd: dir, timeoutMs: 3_000, allowedExitCodes: [0, 1, 128] })).stdout.split('\n').map(line => line.trim().split(/\s+/)[1] ?? '').filter(Boolean),
          isMainCheckout: async dir => (await stat(path.join(dir, '.git'))).isDirectory(),
        });
      },
    },
  };
}
