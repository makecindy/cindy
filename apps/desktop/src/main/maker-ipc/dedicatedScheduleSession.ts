import { inheritedSessionSpeed } from '../../shared/pluginEngines.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { desc, eq } from 'drizzle-orm';
import type {
  DedicatedScheduleSessionRequest,
  ProvisionedDedicatedScheduleSession,
} from '@cindy/mcps';
import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles, botSessionLinks, recentWorkdirs, sessions } from '../localDb/schema.js';
import { openSession, type OpenedSessionRow, type SessionOpenBody } from '../localDb/sessionOpening.js';
import { deleteUnsentSessionRow, removeEmptyDialogueDir } from '../localDb/provisionalSessions.js';
import { resolveSessionProject } from '../mcp-integrations/projectManagementCore.js';
import { validateHandoffWorkingDir } from './handoffWorkingDir.js';
import {
  prepareHandoffWorktree,
  type HandoffWorktreeDeps,
} from './handoffWorktree.js';
import { checkWorktreeBaseRefArg } from '../worktree/sourceRef.js';
import { readRecycleRecord, type WorktreeRecycleRecord } from '../worktree/recycleJournal.js';
import { getManagedWorktreeBasePath, isManagedWorktreeDirectoryName } from '../../shared/managedWorktreePaths.js';
import { buildSessionCreatedBy, parseSessionCreatedBy } from '../../shared/sessionOrigin.js';
import { readSessionSenderMessageAnchor } from './senderMessageAnchor.js';
import { isReviewSessionSource } from '../../shared/sessionSource.js';
import type { ModelGroupSessionStart, ModelGroupStartPrepared } from '../model-groups/sessionStart.js';
import type { ActiveModelGroupBindingReader } from '../model-groups/startBridge.js';

export type DedicatedScheduleSessionSourceRow = typeof sessions.$inferSelect;

export interface DedicatedScheduleSessionPorts {
  captureOwner(): () => void;
  captureBotCreation(sourceSessionId: string, botId: string, assertOwner: () => void): Promise<((sessionId: string) => Promise<void>) | null>;
  assertActionCurrent?: () => Promise<void> | void;
  assertSourceAllowed?: (
    row: DedicatedScheduleSessionSourceRow,
    botRole: string | null,
  ) => Promise<void> | void;
  getDb?: () => ReturnType<typeof getDbClient>;
  openSession?: typeof openSession;
  resolveSessionProject?: typeof resolveSessionProject;
  validateWorkingDir?: typeof validateHandoffWorkingDir;
  resolveGitHubRepos?: (dir: string) => Promise<ReadonlySet<string>>;
  readRecycleRecord?: (worktreePath: string, sessionId?: string) => Promise<WorktreeRecycleRecord | null>;
  worktree: Omit<HandoffWorktreeDeps, 'createId'>;
  discardWorktree: (sessionId: string, worktreePath: string) => Promise<unknown>;
  deleteUnsentSessionRow?: typeof deleteUnsentSessionRow;
  removeEmptyDialogueDir?: typeof removeEmptyDialogueDir;
  modelGroupStart?: Pick<ModelGroupSessionStart, 'prepare' | 'attach'> & {
    readSourceBinding: ActiveModelGroupBindingReader;
  };
  broadcastCreated: (sessionId: string) => void;
  createId?: () => string;
}

const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const MAX_GIT_ASCENT = 32;
const MAX_CANDIDATE_REPO_CHECKS = 40;
const MAX_CANDIDATE_PROJECT_ROWS = 500;

function extractGitHubSlugFromRemoteUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
  const match = /(?:github\.com[:/])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(trimmed);
  return match ? match[1].toLowerCase() : null;
}

async function resolveGitConfigPath(startDir: string): Promise<string | null> {
  let dir: string;
  try {
    dir = await fs.promises.realpath(startDir);
  } catch {
    return null;
  }
  for (let depth = 0; depth < MAX_GIT_ASCENT; depth += 1) {
    const dotGit = path.join(dir, '.git');
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(dotGit);
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
      continue;
    }
    if (st.isDirectory()) {
      return path.join(dotGit, 'config');
    }
    if (!st.isFile() || st.size <= 0 || st.size > 4096) return null;
    try {
      const raw = await fs.promises.readFile(dotGit, 'utf8');
      const match = /^gitdir:\s*([^\r\n\0]+?)\s*$/m.exec(raw);
      if (!match) return null;
      const gitDir = await fs.promises.realpath(path.resolve(dir, match[1].trim()));
      const commonPath = path.join(gitDir, 'commondir');
      try {
        const commonSt = await fs.promises.lstat(commonPath);
        if (commonSt.isFile() && commonSt.size > 0 && commonSt.size <= 4096) {
          const rawCommon = (await fs.promises.readFile(commonPath, 'utf8')).trim();
          if (rawCommon && !/[\r\n\0]/.test(rawCommon)) {
            const commonDir = await fs.promises.realpath(path.resolve(gitDir, rawCommon));
            return path.join(commonDir, 'config');
          }
        }
      } catch {
      }
      return path.join(gitDir, 'config');
    } catch {
      return null;
    }
  }
  return null;
}

export async function readDirGitHubRepos(dir: string): Promise<ReadonlySet<string>> {
  const slugs = new Set<string>();
  const configPath = await resolveGitConfigPath(dir);
  if (!configPath) return slugs;
  try {
    const st = await fs.promises.stat(configPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_GIT_CONFIG_BYTES) return slugs;
    const text = await fs.promises.readFile(configPath, 'utf8');
    let inRemote = false;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
      if (trimmed.startsWith('[')) {
        inRemote = /^\[remote\s+"[^"]+"\]/i.test(trimmed);
        continue;
      }
      if (!inRemote) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
      if (key !== 'url') continue;
      const slug = extractGitHubSlugFromRemoteUrl(trimmed.slice(eqIdx + 1));
      if (slug) slugs.add(slug);
    }
  } catch {
  }
  return slugs;
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSamePathOrUnder(a: string, b: string): boolean {
  const na = normalizePathForCompare(a);
  const nb = normalizePathForCompare(b);
  return na === nb || na.startsWith(nb + path.sep);
}

async function canonicalPathForCompare(p: string): Promise<string> {
  const resolved = path.resolve(p);
  try {
    const real = await fs.promises.realpath(resolved);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  } catch {
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }
}

function findManagedWorktreeRoot(candidatePath: string): string | null {
  try {
    let current = path.resolve(candidatePath);
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) return null;
      if (isManagedWorktreeDirectoryName(path.basename(parent)) && path.basename(current)) {
        return current;
      }
      current = parent;
    }
  } catch {
    return null;
  }
}

async function resolveInheritedBaseWorkingDir(
  candidate: string,
  sourceRow: DedicatedScheduleSessionSourceRow,
  projectDir: string | null,
  worktree: DedicatedScheduleSessionPorts['worktree'],
  readRecycle: NonNullable<DedicatedScheduleSessionPorts['readRecycleRecord']>,
): Promise<{ dir: string; unwrapped: boolean; liveDispatcherDir?: string }> {
  const own = worktree.getForSession(sourceRow.id);
  if (own && isSamePathOrUnder(candidate, own.path)) {
    return { dir: own.baseRepo, unwrapped: true, liveDispatcherDir: candidate };
  }

  const allRegistered = worktree.listAll();
  const enclosingRegistered = allRegistered
    .filter((meta) => isSamePathOrUnder(candidate, meta.path))
    .sort((a, b) => b.path.length - a.path.length)[0];
  const managedRoot = findManagedWorktreeRoot(candidate);
  const candidateWorktreeRoot =
    enclosingRegistered?.path ??
    managedRoot ??
    (sourceRow.worktreePath && isSamePathOrUnder(candidate, sourceRow.worktreePath)
      ? sourceRow.worktreePath
      : null);
  if (!candidateWorktreeRoot) {
    return { dir: candidate, unwrapped: false };
  }

  const det = await worktree.detectCwd(candidate).catch(() => null);
  if (det?.isGitRepo && det.repoRoot) {
    if (!det.isInsideWorktree) {
      return { dir: candidate, unwrapped: false };
    }
    const canonicalRoot = await canonicalPathForCompare(det.repoRoot);
    for (const meta of allRegistered) {
      if (await canonicalPathForCompare(meta.path) === canonicalRoot) {
        return { dir: meta.baseRepo, unwrapped: true };
      }
    }
    const recycleRecord =
      (await readRecycle(det.repoRoot, sourceRow.id).catch(() => null)) ??
      (await readRecycle(det.repoRoot).catch(() => null));
    if (recycleRecord?.meta.baseRepo) {
      return { dir: recycleRecord.meta.baseRepo, unwrapped: true };
    }
    const parsedBase = getManagedWorktreeBasePath(det.repoRoot);
    if (parsedBase) {
      return { dir: path.resolve(parsedBase), unwrapped: true };
    }
    return { dir: candidate, unwrapped: false };
  }

  if (enclosingRegistered) {
    return { dir: enclosingRegistered.baseRepo, unwrapped: true };
  }
  const recycleRecord =
    (await readRecycle(candidateWorktreeRoot, sourceRow.id).catch(() => null)) ??
    (await readRecycle(candidateWorktreeRoot).catch(() => null));
  if (recycleRecord?.meta.baseRepo) {
    return { dir: recycleRecord.meta.baseRepo, unwrapped: true };
  }
  const parsedBase = getManagedWorktreeBasePath(candidateWorktreeRoot);
  if (parsedBase) {
    return { dir: path.resolve(parsedBase), unwrapped: true };
  }
  if (
    projectDir &&
    !isSamePathOrUnder(projectDir, candidateWorktreeRoot) &&
    getManagedWorktreeBasePath(projectDir) === null
  ) {
    return { dir: projectDir, unwrapped: true };
  }
  return { dir: candidate, unwrapped: false };
}

export function createDedicatedScheduleSessionProvisioner(
  ports: DedicatedScheduleSessionPorts,
): (request: DedicatedScheduleSessionRequest) => Promise<ProvisionedDedicatedScheduleSession> {
  const readDb = ports.getDb ?? getDbClient;
  const open = ports.openSession ?? openSession;
  const resolveProject = ports.resolveSessionProject ?? resolveSessionProject;
  const validateDir = ports.validateWorkingDir ?? validateHandoffWorkingDir;
  const resolveGitHubRepos = ports.resolveGitHubRepos ?? readDirGitHubRepos;
  const readRecycle = ports.readRecycleRecord ?? readRecycleRecord;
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
        botId: botSessionLinks.botId,
        botRole: botSessionLinks.role,
        botLinkArchivedAt: botSessionLinks.archivedAt,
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
    let sourceBotId: string | undefined;
    let sourceBotName: string | undefined;
    if (
      found.botId &&
      found.botLinkArchivedAt == null &&
      (botRole === 'canonical' ||
        botRole === 'thread' ||
        botRole === 'channel' ||
        botRole === 'group' ||
        botRole === 'routine' ||
        botRole === 'collab')
    ) {
      let profile: { displayName: string; status: string } | undefined;
      try {
        [profile] = await db
          .select({ displayName: botProfiles.displayName, status: botProfiles.status })
          .from(botProfiles)
          .where(eq(botProfiles.id, found.botId))
          .limit(1);
      } catch {
        profile = undefined;
      }
      if (!profile || profile.status !== 'deleting') {
        sourceBotId = found.botId;
        sourceBotName = profile?.displayName || found.botId;
      }
    }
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

    let project = await resolveProject({
      callerSessionId: sourceRow.id,
      ...(explicitWorkingDir !== undefined ? { workingDir: explicitWorkingDir } : {}),
    });
    await checkCurrent();
    if (!project.ok) {
      throw new Error(`[INVALID_PARAMS] ${project.message}`);
    }

    let workspaceKind: 'project' | 'dialogue' =
      project.projectDir === null ? 'dialogue' : 'project';

    let resolvedWorkingDir: string | undefined;
    if (explicitWorkingDir !== undefined) {
      resolvedWorkingDir = explicitWorkingDir;
    } else if (workspaceKind === 'project') {
      resolvedWorkingDir = sourceRow.workingDir || project.projectDir || undefined;
    }

    let effectiveDispatcherId =
      explicitWorkingDir !== undefined ? undefined : sourceRow.id;
    let handoffWorktreeDir: string | undefined;
    if (explicitWorkingDir === undefined && resolvedWorkingDir) {
      const inherited = await resolveInheritedBaseWorkingDir(
        resolvedWorkingDir,
        sourceRow,
        project.projectDir,
        ports.worktree,
        readRecycle,
      );
      await checkCurrent();
      if (inherited.unwrapped) {
        resolvedWorkingDir = inherited.dir;
        if (inherited.liveDispatcherDir) {
          handoffWorktreeDir = inherited.liveDispatcherDir;
        } else {
          effectiveDispatcherId = undefined;
        }
      }
    }
    let skippedRepoMismatch = false;

    const wantRepo = request.expectedRepo?.trim().toLowerCase();
    if (explicitWorkingDir === undefined && wantRepo && resolvedWorkingDir) {
      const sourceRepos = await resolveGitHubRepos(resolvedWorkingDir);
      await checkCurrent();
      if (sourceRepos.size > 0 && !sourceRepos.has(wantRepo)) {
        const candidates: string[] = [];
        const seenCandidates = new Set<string>();
        const addCandidate = (raw: string | null | undefined) => {
          const trimmed = typeof raw === 'string' ? raw.trim() : '';
          if (!trimmed || !path.isAbsolute(trimmed)) return;
          const key = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
          if (seenCandidates.has(key)) return;
          seenCandidates.add(key);
          candidates.push(trimmed);
        };
        for (const wt of ports.worktree.listAll()) addCandidate(wt.baseRepo);
        try {
          const registered = await db
            .select({ path: recentWorkdirs.path })
            .from(recentWorkdirs)
            .orderBy(desc(recentWorkdirs.lastUsedAt))
            .limit(MAX_CANDIDATE_PROJECT_ROWS);
          await checkCurrent();
          for (const row of registered) addCandidate(row.path);
        } catch {
        }
        try {
          const rows = await db
            .selectDistinct({ projectDir: sessions.projectDir })
            .from(sessions)
            .limit(MAX_CANDIDATE_PROJECT_ROWS);
          await checkCurrent();
          for (const row of rows) addCandidate(row.projectDir);
        } catch {
        }
        let matchedWorkingDir: string | undefined;
        let checked = 0;
        for (const candidate of candidates) {
          if (checked >= MAX_CANDIDATE_REPO_CHECKS) break;
          if (isSamePathOrUnder(candidate, resolvedWorkingDir) && isSamePathOrUnder(resolvedWorkingDir, candidate)) continue;
          checked += 1;
          const repos = await resolveGitHubRepos(candidate);
          await checkCurrent();
          if (!repos.has(wantRepo)) continue;
          const validated = await validateDir(candidate);
          await checkCurrent();
          if (!validated.ok) continue;
          const candidateProject = await resolveProject({
            callerSessionId: sourceRow.id,
            projectDir: validated.dir,
            workingDir: validated.dir,
          });
          await checkCurrent();
          if (!candidateProject.ok) continue;
          matchedWorkingDir = validated.dir;
          break;
        }
        if (matchedWorkingDir) {
          resolvedWorkingDir = matchedWorkingDir;
          effectiveDispatcherId = undefined;
          handoffWorktreeDir = undefined;
        } else {
          resolvedWorkingDir = undefined;
          effectiveDispatcherId = undefined;
          handoffWorktreeDir = undefined;
          workspaceKind = 'dialogue';
          project = { ok: true, projectDir: null };
          skippedRepoMismatch = true;
        }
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
    const inheritedOrigin = parseSessionCreatedBy(sourceRow.createdBySession ?? null);
    const createdBySession =
      buildSessionCreatedBy({
        sessionId: sourceRow.id,
        title: sourceRow.title,
        botId: sourceBotId,
        botName: sourceBotName,
        groupId: sourceBotId ? undefined : inheritedOrigin?.groupId,
        groupName: sourceBotId ? undefined : inheritedOrigin?.groupName,
        messageClientId: sourceMessageClientId,
      }) ?? undefined;
    const recordBotCreation =
      sourceBotId
        ? await ports.captureBotCreation(sourceRow.id, sourceBotId, assertOwner).catch(() => null)
        : null;
    const sessionTitle = request.title?.trim() || undefined;

    let sessionAgentKind: NonNullable<SessionOpenBody['agentKind']> = normalizedAgentKind;
    let sessionModel: SessionOpenBody['model'] = sourceRow.model;
    let sessionProviderId: SessionOpenBody['providerId'] = sourceRow.providerId;
    let sessionEffort: string | undefined = sourceRow.effort || undefined;
    let sessionFastMode: boolean | 'ultrafast' = sourceRow.fastMode ?? false;
    let sessionAgentDeviceId: string | undefined = sourceRow.agentDeviceId || undefined;
    let preparedModelGroup: ModelGroupStartPrepared | null = null;

    let requestedGroupId = request.modelGroup?.trim() || undefined;
    let inheritedBindingEffort: string | undefined;
    let inheritedTaskEffort = false;
    if (!requestedGroupId && !request.modelRoute && ports.modelGroupStart) {
      const parentBinding = await ports.modelGroupStart.readSourceBinding(sourceRow.id, sourceRow).catch(() => null);
      await checkCurrent();
      if (parentBinding?.selection.type === 'route' && !parentBinding.selection.deviceId) {
        requestedGroupId = parentBinding.selection.id;
        if (parentBinding.taskEffort) {
          inheritedBindingEffort = parentBinding.taskEffortLevel ?? (sourceRow.effort || undefined);
          inheritedTaskEffort = inheritedBindingEffort !== undefined;
        }
      }
    }
    if (requestedGroupId && ports.modelGroupStart) {
      const resolvedEffort = request.modelRoute?.effort || inheritedBindingEffort;
      const routeContext = resolvedEffort || request.modelRoute?.fastMode
        ? {
            ...(resolvedEffort ? { effort: resolvedEffort } : {}),
            ...(!request.modelRoute?.effort && inheritedTaskEffort ? { taskEffort: true as const } : {}),
            ...(request.modelRoute?.fastMode ? { fastMode: request.modelRoute.fastMode } : {}),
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
        sessionFastMode = route.fastMode ?? false;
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
        sessionFastMode = request.modelRoute.fastMode ?? false;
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
      ...inheritedSessionSpeed(sessionAgentKind, sessionFastMode),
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
      if (recordBotCreation) {
        void recordBotCreation(sessionId).catch(() => undefined);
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
        handoffWorktreeDir ?? resolvedWorkingDir,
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
      worktreeStatus = skippedRepoMismatch ? 'skipped-repo-mismatch' : 'skipped-non-git';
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
