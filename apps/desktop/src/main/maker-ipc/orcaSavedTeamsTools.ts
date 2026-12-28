import path from 'node:path';
import { getManagedWorktreeNameFromBranch, ownsManagedBranch } from '../../shared/managedWorktreeBranches.js';
import { qualifyLocalWorkerBranch, qualifyWorkerRemoteSource } from '../../shared/orca-worker-project.js';
import { checkWorktreeSourceRef } from '../worktree/sourceRef.js';
import type { WorktreeMeta } from '../worktree/types.js';
import { matchDialogueWorkspacePath } from '../localDb/dialogueWorkdirSelfHeal.js';
import type { SavedTeamsToolErrorCode, SavedTeamsToolPort } from '@cindy/mcps';
import type { OrcaSavedTeam, OrcaSavedTeamsFailure, OrcaTeamFavoriteMember } from '@cindy/maker-shared/orca-saved-teams';
import type { SessionRowSnapshot } from '../localDb/sessionDispatchSnapshot.js';
import type { OrcaWorkerRecord } from '../localDb/orcaTeamStore.js';
import type { OrcaSavedTeamsService } from './orcaSavedTeamsCore.js';

const errors = {
  PERMISSION_DENIED: '只有账号持有者的任务可以使用常用团队。',
  OWNER_SCOPE_CHANGED: '账号或任务输入已切换，请重新读取常用团队。',
  UNSUPPORTED_CAPABILITY: '当前任务宿主不支持常用团队工具。',
  STORAGE_UNAVAILABLE: '无法读取或保存常用团队。',
  NOT_FOUND: '找不到这个 ID 对应的常用团队。',
  INVALID_PARAMS: '常用团队参数无效。',
  CONFLICT: '这条常用团队已在别处更新，请重新读取。',
  LIMIT_REACHED: '常用团队数量已达上限。',
  MEMBER_CONFIG_UNAVAILABLE: '没有可保存的成员，或无法完整读取当前团队的成员配置。',
  USER_CANCELLED: '未获得用户确认，没有删除常用团队。',
} satisfies Record<SavedTeamsToolErrorCode, string>;

const failure = (errorCode: SavedTeamsToolErrorCode) => ({ ok: false as const, errorCode, message: errors[errorCode] });
const result = (teams: readonly OrcaSavedTeam[]) => ({ ok: true as const, teams });

function storageFailure(reason: OrcaSavedTeamsFailure) {
  switch (reason) {
    case 'owner-changed': return failure('OWNER_SCOPE_CHANGED');
    case 'not-found': return failure('NOT_FOUND');
    case 'conflict': return failure('CONFLICT');
    case 'limit': return failure('LIMIT_REACHED');
    case 'invalid-input': return failure('INVALID_PARAMS');
    default: return failure('STORAGE_UNAVAILABLE');
  }
}

type WorkerPlacement = Pick<OrcaTeamFavoriteMember, 'workerDialogue' | 'workingDir' | 'worktree'>;

type PlacementFields = Pick<WorktreeMeta, 'path' | 'baseRepo' | 'branch' | 'sourceBranch'>;
type ManagedWorktreePlacement = Partial<PlacementFields & Pick<WorktreeMeta, 'managedBranch' | 'generation' | 'name' | 'pendingCommit' | 'activatingBranch'>>;

function isAbsoluteDirectory(directory: string | null | undefined, paths: typeof path.posix = path): directory is string {
  return typeof directory === 'string' && paths.isAbsolute(directory);
}

function relativeWithin(root: string, directory: string, paths: typeof path.posix = path): string | undefined {
  const relative = paths.relative(root, directory);
  return relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative) ? undefined : relative;
}

function isCompleteWorktree(
  meta: ManagedWorktreePlacement | null,
  paths: typeof path.posix = path,
): meta is PlacementFields & ManagedWorktreePlacement {
  return Boolean(meta && isAbsoluteDirectory(meta.path, paths) && isAbsoluteDirectory(meta.baseRepo, paths)
    && typeof meta.branch === 'string' && meta.branch && typeof meta.sourceBranch === 'string'
    && (!('managedBranch' in meta) || (!meta.pendingCommit && !meta.activatingBranch &&
      ownsManagedBranch({ ...meta, branch: meta.branch, name: meta.name ?? '' }))));
}

function reusableWorktreeSource(
  worktree: PlacementFields & ManagedWorktreePlacement,
  entries: readonly ManagedWorktreePlacement[],
  paths: typeof path.posix = path,
): string | undefined {
  const localBranch = (ref: string) => ref.replace(/^refs\/heads\//, '');
  const byBranch = new Map(entries.flatMap(entry => isAbsoluteDirectory(entry.baseRepo, paths) &&
    paths.relative(worktree.baseRepo, entry.baseRepo) === '' && typeof entry.branch === 'string'
    ? [[localBranch(entry.branch), entry] as const] : []));
  byBranch.set(localBranch(worktree.branch), worktree);
  const visited = new Set<string>();
  let sourceBranch: string | undefined = worktree.sourceBranch;
  while (sourceBranch !== undefined) {
    const checked = checkWorktreeSourceRef(sourceBranch);
    if (!checked.ok) return;
    const sourceRef = qualifyWorkerRemoteSource(checked.value);
    const isRemote = sourceRef.startsWith('refs/remotes/');
    const branch = isRemote ? sourceRef.replace(/^refs\/remotes\/[^/]+\//, '') : localBranch(sourceRef);
    const upstream = isRemote ? undefined : byBranch.get(branch);
    if (upstream) {
      if (!isCompleteWorktree(upstream, paths) || visited.has(branch)) return;
      visited.add(branch);
      sourceBranch = upstream.sourceBranch;
      continue;
    }
    if (getManagedWorktreeNameFromBranch(branch)) return;
    return isRemote ? sourceRef : qualifyLocalWorkerBranch(branch);
  }
  return undefined;
}

export function createSavedTeamWorkerPlacementReader(options: {
  readSession(id: string): Promise<SessionRowSnapshot | null>;
  readWorktree(id: string): ManagedWorktreePlacement | null;
  listWorktrees(): readonly ManagedWorktreePlacement[];
  listRecycled?: () => Promise<readonly { generation: string; phase: string; meta: WorktreeMeta; branchOwnership?: string }[]>;
  dialogueRoots(): readonly string[];
}) {
  return async (worker: OrcaWorkerRecord): Promise<WorkerPlacement | undefined> => {
    const row = await options.readSession(worker.sessionId);
    if (row?.status !== 'active') return;
    const paths = row.remoteHostId ? path.posix : path;
    const { workingDir, workspaceKind, worktreePath } = row;
    const meta = options.readWorktree(worker.sessionId);
    if (worktreePath || meta || worker.worktreeBranch) {
      if (worker.executionDevice || !isAbsoluteDirectory(workingDir, paths) || !isCompleteWorktree(meta, paths)) return;
      if (worktreePath && (!isAbsoluteDirectory(worktreePath, paths) || paths.relative(meta.path, worktreePath) !== '')) return;
      const subdirectory = relativeWithin(meta.path, workingDir, paths);
      if (subdirectory === undefined) return;
      const project = paths.join(meta.baseRepo, subdirectory);
      if (relativeWithin(meta.path, project, paths) !== undefined) return;
      const sourceBranch = reusableWorktreeSource(meta, options.listWorktrees(), paths);
      if (!sourceBranch) return;
      if (options.listRecycled && !sourceBranch.startsWith('refs/remotes/')) {
        const name = sourceBranch.replace(/^refs\/heads\//, '');
        const records = await options.listRecycled();
        if (records.some(record => record.phase !== 'restored' && record.branchOwnership === 'retained'
          && record.generation === record.meta.generation && record.meta.branch === name && ownsManagedBranch(record.meta)
          && paths.relative(meta.baseRepo, record.meta.baseRepo) === '')) return;
      }
      return { workingDir: project, worktree: { sourceBranch } };
    }
    if (worker.executionDevice) return worker.executionDevice.workingDir ? { workingDir: worker.executionDevice.workingDir } : {};
    if (!workingDir || !paths.isAbsolute(workingDir)) return;
    if (workspaceKind === 'project') return { workingDir };
    if (workspaceKind !== 'dialogue') return;
    if (options.dialogueRoots().some(root => matchDialogueWorkspacePath(workingDir, root)?.sessionIdSegment === worker.sessionId))
      return { workerDialogue: true };
    const lead = await options.readSession(worker.leadSessionId);
    if (lead?.workspaceKind === 'dialogue' && lead.workingDir && paths.relative(lead.workingDir, workingDir) === '') return {};
    return undefined;
  };
}

function savedTeamMember(worker: OrcaWorkerRecord, placement: WorkerPlacement): OrcaTeamFavoriteMember | undefined {
  const { session, executionDevice, modelIdentity } = worker;
  if (executionDevice && !modelIdentity) return;
  const agent = modelIdentity?.agentKind ?? session.agentKind;
  if (agent !== 'claude-code' && agent !== 'codex' && agent !== 'pi' && agent !== 'acp') return;
  const effort = modelIdentity ? modelIdentity.effort : session.effort;
  const modelGroup = modelIdentity ? modelIdentity.modelGroupRouteName : session.modelGroupRouteName;
  const agentDeviceId = modelIdentity ? modelIdentity.agentDeviceId : session.agentDeviceId;
  return {
    agent, role: worker.role, model: modelIdentity?.model ?? session.model,
    providerId: (modelIdentity ? modelIdentity.providerId : session.providerId) ?? null,
    followsWorkerPermissionDefault: true,
    ...(worker.bot ? { botId: worker.bot.id } : {}),
    ...(effort ? { effort } : {}),
    ...(executionDevice ? { executionDeviceId: executionDevice.deviceId } : { fast: session.fastMode }),
    ...(modelGroup ? { modelGroup } : {}),
    ...(agentDeviceId ? { agentDeviceId } : {}),
    ...placement,
  };
}

interface SavedTeamsGroupAccess {
  assertCurrent(): void;
  refresh(): Promise<void>;
}

interface SavedTeamsAdmission {
  assertCurrent(): void;
  groupAccess: SavedTeamsGroupAccess | null;
}

export async function admitOrcaSavedTeamsTask(options: {
  isAccountInputCurrent(): boolean;
  readTask(): Promise<SessionRowSnapshot | null>;
  assertOwner(): void;
  assertTaskAllowed?(check: () => void): Promise<void>;
  captureGroupAccess?(): Promise<SavedTeamsGroupAccess | null>;
}): Promise<SavedTeamsAdmission | undefined> {
  if (!options.isAccountInputCurrent()) return;
  let groupAccess: SavedTeamsGroupAccess | null = null;
  const check = () => {
    options.assertOwner();
    if (groupAccess) groupAccess.assertCurrent();
    if (!options.isAccountInputCurrent()) throw new Error('Saved teams caller changed');
  };
  check();
  const row = await options.readTask();
  if (!row || row.status !== 'active' || row.orcaRole === 'worker' || row.orcaRemoteLead) return;
  groupAccess = await options.captureGroupAccess?.() ?? null;
  await options.assertTaskAllowed?.(check);
  check();
  return { assertCurrent: check, groupAccess };
}

export function createOrcaSavedTeamsToolPort(options: {
  admit(context: Parameters<SavedTeamsToolPort>[0]): Promise<SavedTeamsAdmission | undefined>;
  service(): OrcaSavedTeamsService | undefined;
  readActiveTeam?(id: string): Promise<{ id: string } | null>;
  readWorkers(id: string): Promise<readonly OrcaWorkerRecord[]>;
  readWorkerPlacement(worker: OrcaWorkerRecord): Promise<WorkerPlacement | undefined>;
  confirmDelete(id: string, target: OrcaSavedTeam, signal?: AbortSignal): Promise<boolean>;
}): SavedTeamsToolPort {
  return async (context, request, signal) => {
    const id = context.sessionId;
    let check: (() => void) | undefined;
    try {
      signal?.throwIfAborted();
      const admission = await options.admit(context);
      if (!admission) return failure('PERMISSION_DENIED');
      const assertCurrent = () => {
        signal?.throwIfAborted();
        admission.assertCurrent();
      };
      check = assertCurrent;
      assertCurrent();
      const service = options.service();
      if (!service) return failure('UNSUPPORTED_CAPABILITY');
      const apply = async (operation: unknown) => {
        if (admission.groupAccess) await admission.groupAccess.refresh();
        assertCurrent();
        return service.apply(operation, assertCurrent);
      };

      if (request.kind === 'list' || request.kind === 'delete' || request.kind === 'use') {
        const read = await service.get();
        check();
        if (!read.ok) return storageFailure(read.reason);
        const selected = read.snapshot.favorites.find(team => team.id === request.id);
        if (request.kind === 'list') {
          if (admission.groupAccess) await admission.groupAccess.refresh();
          assertCurrent();
          return request.id === undefined ? result(read.snapshot.favorites) : selected ? result([selected]) : failure('NOT_FOUND');
        }
        if (!selected) return failure('NOT_FOUND');
        if (request.kind === 'use') {
          if (request.expectedRevision !== undefined && selected.revision !== request.expectedRevision) return failure('CONFLICT');
          if (!options.readActiveTeam) return failure('UNSUPPORTED_CAPABILITY');
          const active = await options.readActiveTeam(id);
          const workers = active ? await options.readWorkers(id) : [];
          if (admission.groupAccess) await admission.groupAccess.refresh();
          assertCurrent();
          return {
            ...result([selected]), activeTeamId: active?.id,
            labels: workers.flatMap(worker => worker.teamId === active?.id && worker.label ? [worker.label] : []),
            assertCurrent,
            assertReplayCurrent: admission.assertCurrent,
            async checkRevision() {
              assertCurrent();
              const latest = await service.get();
              assertCurrent();
              return latest.ok && latest.snapshot.favorites.some(team => team.id === selected.id && team.revision === selected.revision);
            },
            async isTeamCurrent(teamId: string) {
              assertCurrent();
              const current = await options.readActiveTeam!(id);
              assertCurrent();
              return current?.id === teamId;
            },
          };
        }
        if (selected.revision !== request.expectedRevision) return failure('CONFLICT');
        const approved = await options.confirmDelete(id, selected, signal).catch(() => false);
        check();
        if (!approved) return failure('USER_CANCELLED');
        const applied = await apply(request);
        check();
        return applied.ok ? result([]) : storageFailure(applied.reason);
      }

      let operation;
      if (request.kind !== 'rename' && 'source' in request.members) {
        const workers = (await options.readWorkers(id)).filter(worker => worker.leadSessionId === id);
        check();
        const byId = new Map(workers.map(worker => [worker.id, worker]));
        const selected = request.members.workerIds ? request.members.workerIds.map(workerId => byId.get(workerId)) : workers;
        if (!selected.length || selected.some(worker => !worker)) return failure('MEMBER_CONFIG_UNAVAILABLE');
        const members: OrcaTeamFavoriteMember[] = [];
        for (const worker of selected) {
          if (!worker) return failure('MEMBER_CONFIG_UNAVAILABLE');
          const placement = await options.readWorkerPlacement(worker);
          check();
          const member = placement && savedTeamMember(worker, placement);
          if (!member) return failure('MEMBER_CONFIG_UNAVAILABLE');
          members.push(member);
        }
        operation = { ...request, members };
      } else {
        operation = request;
      }
      const applied = await apply(operation);
      check();
      if (!applied.ok) return storageFailure(applied.reason);
      const selected = applied.snapshot.favorites.find(team => team.id === applied.valueId);
      return selected ? result([selected]) : failure('STORAGE_UNAVAILABLE');
    } catch {
      if (signal?.aborted) return request.kind === 'delete' ? failure('USER_CANCELLED')
        : { ...failure('USER_CANCELLED'), message: '已取消读取常用团队。' };
      if (!check) return failure('PERMISSION_DENIED');
      try { check(); } catch { return failure('OWNER_SCOPE_CHANGED'); }
      return failure('STORAGE_UNAVAILABLE');
    }
  };
}
