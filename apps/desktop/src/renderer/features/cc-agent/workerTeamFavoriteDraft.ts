import { normalizeOrcaRemoteWorkerWorkingDir, stripOrcaRemoteWorkerTrailingSpaces } from '@cindy/device-link';
import { isExpandedModelGroupId } from '../../../shared/modelGroups';
import { deviceLinkBrowseAdapter } from '@/components/new-chat/remoteBrowseAdapters';
import type { AgentCapabilities } from '@/hooks/useAgentCapabilities';
import { orcaWorkflowsForDevice } from '@/lib/makerTransport';
import type { OrcaTeamFavoriteMember } from '@/state/orcaTeamFavorites';
import { qualifyLocalWorkerBranch, type WorkerProjectContext } from '../../../shared/orca-worker-project';
import { selectTrailingSpaceWorkingDir, type RemoteWorkingDirCheckResult } from '../../../shared/remoteWorkerDirectory';
import { workingDirEquals } from '../../../shared/workingDir';
import type { PluginEngineEffort } from '../../../shared/pluginEngines';
import type { SelectableCompanion } from './WorkerFormFields';
import { createWorkerDraft, isAbsoluteRemoteDir, resolveCompanionWorkerRole, savedWorkerRouteTaskEffort, type WorkerDraftValues, type WorkerFavoriteProjectIssue, type WorkerMemberDraft } from './workerFormDraft';
import type { WorkerTeamDevice } from './workerTeamDraft';
import type { WorkerTeamDraftMemory } from './workerTeamDraftMemory';

export interface WorkerTeamFavoritesContext {
  leadSessionId?: string;
  leadIsOnCurrentComputer: boolean;
  leadHostDeviceId?: string;
  sshRemote?: boolean;
  capabilities: Pick<AgentCapabilities, 'supportsOrcaWorkerProject' | 'supportsOrcaWorkerDialogue'> | null;
}

export function canUseWorkerTeamFavorites(context: WorkerTeamFavoritesContext | undefined): boolean {
  return context?.leadIsOnCurrentComputer === true
    && (context.sshRemote === true || context.capabilities?.supportsOrcaWorkerProject === true);
}

type ProjectField = WorkerFavoriteProjectIssue['field'];
export type FavoriteMemberField = 'executionDevice' | 'companion' | 'model' | ProjectField;

export function workerTeamDraftSignature(
  members: readonly WorkerMemberDraft[],
  { withTasks = true, companionByKey }: { withTasks?: boolean; companionByKey?: ReadonlyMap<string, { name: string }> } = {},
): string {
  return JSON.stringify(members.map(({ values }) => [
    withTasks ? values.initialTask : '',
    snapshotWorkerTeamMember(values, values.selectedBotKey ? companionByKey?.get(values.selectedBotKey) : undefined),
  ]));
}

export function parkWorkerTeamDraft(
  memory: WorkerTeamDraftMemory,
  members: readonly WorkerMemberDraft[],
  baselineSignature = memory.selection?.signature,
): WorkerTeamDraftMemory {
  if (!members.length || workerTeamDraftSignature(members) === baselineSignature) return memory;
  const selection = memory.selection;
  return selection?.favoriteId != null
    ? { ...memory, favoriteDrafts: new Map(memory.favoriteDrafts).set(selection.favoriteId, {
      members, revision: selection.revision, signature: selection.signature, justSavedSignature: selection.justSavedSignature,
      persistedSignature: selection.persistedSignature,
    }) }
    : { ...memory, unsavedDraft: members };
}

export function snapshotWorkerTeamMember(values: WorkerDraftValues, companion?: { name: string }): OrcaTeamFavoriteMember {
  const { pluginEngine, executionDeviceId, project } = values;
  const companionPrefix = `${executionDeviceId ?? 'local'}:`;
  const botId = values.selectedBotKey?.startsWith(companionPrefix)
    ? values.selectedBotKey.slice(companionPrefix.length)
    : values.selectedBotKey ?? undefined;
  const role = values.selectedRole ?? (botId ? values.customRole : values.customRole.trim());
  const providerId = pluginEngine?.providerId ?? values.providerSource;
  const companionDefaults = !!botId && !values.modelSelectionChosen && !values.modelGroup && !pluginEngine;
  const effort = values.modelGroup ? values.routeTaskEffort : pluginEngine ? pluginEngine.effort : values.effort;
  const customGroup = !!values.modelGroup && !isExpandedModelGroupId(values.modelGroup);
  const fast = pluginEngine ? !customGroup && pluginEngine.fastMode : values.fast;
  const localDirectory = project.target && 'directory' in project.target ? project.target.directory : undefined;
  const workingDir = executionDeviceId
    ? values.remoteDirMode === 'path' ? normalizeOrcaRemoteWorkerWorkingDir(values.remoteDir) || undefined : undefined
    : localDirectory;
  return {
    role: botId && !role.trim() ? resolveCompanionWorkerRole(companion) : role,
    ...(botId ? { botId } : {}),
    agent: pluginEngine ? 'acp' : values.agent,
    model: companionDefaults ? '' : pluginEngine?.modelId ?? values.model,
    ...(values.modelGroup ? { modelGroup: values.modelGroup } : {}),
    ...(!companionDefaults && effort ? { effort } : {}),
    ...(!companionDefaults && fast ? { fast } : {}),
    providerId: companionDefaults || (botId && providerId === '') ? null : providerId,
    ...(values.permissionChosen
      ? { workerPermissionMode: values.selectedWorkerPermissionMode }
      : { followsWorkerPermissionDefault: true as const }),
    ...(executionDeviceId ? { executionDeviceId } : {}),
    ...(!companionDefaults && (pluginEngine?.deviceId ?? values.agentDeviceId)
      ? { agentDeviceId: pluginEngine?.deviceId ?? values.agentDeviceId } : {}),
    ...(workingDir ? { workingDir } : {}),
    ...(!executionDeviceId && project.target && 'dialogue' in project.target ? { workerDialogue: true as const } : {}),
    ...(!executionDeviceId && project.worktreeChecked ? { worktree: { sourceBranch: project.sourceBranch } } : {}),
  };
}

export function restoreWorkerTeamFavoriteMember(snapshot: OrcaTeamFavoriteMember): WorkerDraftValues {
  const defaults = createWorkerDraft(false);
  const executionDeviceId = snapshot.executionDeviceId ?? null;
  const directory = snapshot.workingDir ?? snapshot.projectPath;
  const pluginEngine = snapshot.agent === 'acp' ? {
    providerId: snapshot.providerId ?? '',
    modelId: snapshot.model,
    ...(snapshot.effort ? { effort: snapshot.effort as PluginEngineEffort } : {}),
    ...(snapshot.fast ? { fastMode: snapshot.fast } : {}),
    ...(snapshot.agentDeviceId ? { deviceId: snapshot.agentDeviceId } : {}),
  } : null;
  return {
    ...defaults,
    selectedRole: snapshot.role,
    selectedBotKey: snapshot.botId ? `${executionDeviceId ?? 'local'}:${snapshot.botId}` : null,
    executionDeviceId,
    agent: snapshot.agent === 'acp' ? defaults.agent : snapshot.agent,
    model: snapshot.model,
    effort: (snapshot.effort ?? '') as WorkerDraftValues['effort'],
    fast: snapshot.agent === 'acp' ? false : snapshot.fast ?? false,
    providerSource: snapshot.providerId,
    agentDeviceId: snapshot.agentDeviceId ?? null,
    modelGroup: snapshot.modelGroup ?? null,
    modelGroupOrigin: snapshot.modelGroup ? 'restored' : null,
    routeTaskEffort: savedWorkerRouteTaskEffort(snapshot),
    pluginEngine,
    pluginEngineOrigin: pluginEngine ? 'restored' : null,
    modelSelectionChosen: !snapshot.botId || !!snapshot.model || !!snapshot.modelGroup || !!pluginEngine,
    restoredModelSelection: !snapshot.botId || !!snapshot.model || !!snapshot.modelGroup || !!pluginEngine,
    remoteDirMode: executionDeviceId && directory ? 'path' : 'dialogue',
    remoteDir: executionDeviceId ? directory ?? '' : '',
    project: {
      target: snapshot.workerDialogue ? { dialogue: true } : !executionDeviceId && directory ? { directory } : undefined,
      worktreeChecked: !!snapshot.worktree,
      sourceBranch: snapshot.worktree?.sourceBranch ?? '',
    },
    selectedWorkerPermissionMode: snapshot.workerPermissionMode ?? defaults.selectedWorkerPermissionMode,
    permissionChosen: snapshot.followsWorkerPermissionDefault !== true && snapshot.workerPermissionMode !== undefined,
  };
}

export function unavailableFavoriteMemberFields(
  values: WorkerDraftValues,
  devices: readonly WorkerTeamDevice[],
  companions: readonly SelectableCompanion[],
  options?: { sshRemote?: boolean },
): FavoriteMemberField[] {
  const device = devices.find(({ deviceId }) => values.executionDeviceId === deviceId);
  const companion = companions.find(({ key }) => values.selectedBotKey === key);
  const fields: FavoriteMemberField[] = [];
  if (values.executionDeviceId && (options?.sshRemote === true || !device?.online || !device.supported)) fields.push('executionDevice');
  if (options?.sshRemote === true && values.agentDeviceId && !fields.includes('executionDevice')) fields.push('executionDevice');
  if (values.selectedBotKey && (options?.sshRemote === true || !companion?.supported || companion.deviceId !== values.executionDeviceId
    || (companion.kind !== 'local' && !device?.supportsCompanionWorker))) fields.push('companion');
  return fields;
}

export function favoriteFieldValue(values: WorkerDraftValues, field: ProjectField): string {
  switch (field) {
    case 'project':
      return JSON.stringify([values.executionDeviceId, values.remoteDirMode, normalizeOrcaRemoteWorkerWorkingDir(values.remoteDir), values.project.target]);
    case 'directoryUnchecked':
      return JSON.stringify([values.executionDeviceId, values.remoteDirMode, normalizeOrcaRemoteWorkerWorkingDir(values.remoteDir)]);
    case 'worktree':
      return JSON.stringify([values.executionDeviceId, values.project.target, values.project.worktreeChecked, values.project.sourceBranch]);
  }
}

function hasParentSegment(directory: string): boolean {
  return stripOrcaRemoteWorkerTrailingSpaces(directory).split('/').includes('..');
}

function resolvePosixDirectory(directory: string): string {
  const parts: string[] = [];
  for (const part of directory.split('/')) {
    if (part && part !== '.') parts.push(part);
  }
  return '/' + parts.join('/');
}

export function createFavoriteProjectCheck(context: WorkerTeamFavoritesContext) {
  const { leadSessionId } = context;
  const projects = new Map<string | undefined, Promise<WorkerProjectContext | null>>();
  const remoteDirectories = new Map<string, Promise<RemoteWorkingDirCheckResult>>();
  const branches = new Map<string, Promise<readonly string[]>>();
  const branchPreferences = new Map<string, Promise<string | undefined>>();
  const readProject = (directory?: string): Promise<WorkerProjectContext | null> => {
    if (!leadSessionId) return Promise.resolve(null);
    const existing = projects.get(directory);
    if (existing) return existing;
    const workflows = context.leadHostDeviceId
      ? orcaWorkflowsForDevice(context.leadHostDeviceId) : window.electronAPI.localDb.orcaWorkflows;
    const request = (directory === undefined
      ? workflows.projectContext(leadSessionId)
      : Promise.all([readProject(), workflows.projectContext(leadSessionId, directory)]).then(([base, selected]) =>
        base && { ...base, selected },
      )).catch(() => null);
    projects.set(directory, request);
    return request;
  };
  const readRemoteDirectory = (device: string, directory: string) => {
    const key = JSON.stringify([device, directory]);
    const existing = remoteDirectories.get(key);
    if (existing) return existing;
    const request = deviceLinkBrowseAdapter(device, true).statPath(directory)
      .then<RemoteWorkingDirCheckResult, RemoteWorkingDirCheckResult>(
        ({ kind }) => kind === 'dir' ? { allowed: true, source: 'filesystem' }
          : { allowed: false, reason: kind === 'missing' ? 'not-found' : 'not-directory' },
        () => ({ allowed: false, reason: 'unavailable' }),
      );
    remoteDirectories.set(key, request);
    return request;
  };
  const readBranches = (baseRepo: string) => {
    const existing = branches.get(baseRepo);
    if (existing) return existing;
    const request = window.electronAPI.worktreeListBranches({ baseRepo })
      .then((result) => {
        const { branches: listed, remoteDefaultBranch } = result as { branches?: string[]; remoteDefaultBranch?: string };
        return remoteDefaultBranch ? [...(listed ?? []), remoteDefaultBranch] : listed ?? [];
      }, () => []);
    branches.set(baseRepo, request);
    return request;
  };

  const readPreferredBranch = (baseRepo: string) => {
    const existing = branchPreferences.get(baseRepo);
    if (existing) return existing;
    const request = window.electronAPI.getNewMakerWorktreeBranchPreference(baseRepo)
      .then((result) => (result as { sourceBranch?: string } | null)?.sourceBranch, () => undefined);
    branchPreferences.set(baseRepo, request);
    return request;
  };
  const sameDirectory = (left: string | null | undefined, right: string | null | undefined) =>
    workingDirEquals(left, right, { windows: window.electronAPI.platform === 'win32' });

  return async (snapshot: OrcaTeamFavoriteMember, deviceAvailable: boolean, saving = false): Promise<{
    snapshot: OrcaTeamFavoriteMember;
    fields: ProjectField[];
  }> => {
    const fields: ProjectField[] = [];
    const { executionDeviceId, workerDialogue, workingDir, projectPath, worktree } = snapshot;
    if (context.sshRemote === true) {
      if (worktree) fields.push('worktree');
      if (workerDialogue || workingDir || projectPath) fields.push('project');
      return { snapshot, fields };
    }
    if (executionDeviceId) {
      if (worktree) fields.push('worktree');
      if (workerDialogue || projectPath || (workingDir && !isAbsoluteRemoteDir(workingDir))) fields.push('project');
      else if (workingDir && !deviceAvailable) fields.push('directoryUnchecked');
      else if (workingDir) {
        const selected = workingDir.startsWith('/') && workingDir.endsWith(' ') && !hasParentSegment(workingDir)
          ? await selectTrailingSpaceWorkingDir(workingDir, dir => readRemoteDirectory(executionDeviceId, dir), resolvePosixDirectory)
          : await readRemoteDirectory(executionDeviceId, workingDir);
        if (!selected.allowed) fields.push('project');
        else if (selected.workingDir) return { snapshot: { ...snapshot, workingDir: selected.workingDir }, fields };
      }
      return { snapshot, fields };
    }
    if (workerDialogue) {
      if (context.capabilities?.supportsOrcaWorkerDialogue !== true || workingDir || projectPath) fields.push('project');
      if (worktree) fields.push('worktree');
      return { snapshot, fields };
    }
    const directory = workingDir ?? projectPath;
    if (!directory && !worktree) return { snapshot, fields };
    const project = await readProject(directory);
    const selected = project?.selected;
    const projectRoot = selected?.baseRepo ?? selected?.directory;
    if (!selected?.exists || (projectPath && !sameDirectory(projectRoot, projectPath))) fields.push('project');
    const resolvedSnapshot = saving && workingDir && selected?.exists && projectRoot
      ? { ...snapshot, projectPath: projectRoot, workingDir: selected.directory } : snapshot;
    if (worktree) {
      let sourceBranch = saving ? qualifyLocalWorkerBranch(worktree.sourceBranch) : worktree.sourceBranch;
      if (saving && project && selected?.baseRepo && !sourceBranch) {
        if (selected.directory !== project.inherited.directory && !sameDirectory(selected.baseRepo, project.inherited.baseRepo)) {
          const remembered = await readPreferredBranch(selected.baseRepo);
          if (remembered && (await readBranches(selected.baseRepo)).includes(remembered)) {
            sourceBranch = qualifyLocalWorkerBranch(remembered);
          }
        }
        if (!sourceBranch && selected.branch) {
          sourceBranch = selected.headState === 'branch' ? qualifyLocalWorkerBranch(selected.branch) : selected.branch;
        }
      }
      if (!selected?.exists || !selected.baseRepo || selected.headState === 'unborn'
        || (project?.dialogue && selected.directory === project.inherited.directory) || !sourceBranch) {
        fields.push('worktree');
      } else if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sourceBranch)) {
        const available = (selected.branch && qualifyLocalWorkerBranch(selected.branch) === sourceBranch)
          || (await readBranches(selected.baseRepo)).some((name) => name === sourceBranch || qualifyLocalWorkerBranch(name) === sourceBranch);
        if (!available) fields.push('worktree');
      }
      return { snapshot: { ...resolvedSnapshot, worktree: { sourceBranch } }, fields };
    }
    return { snapshot: resolvedSnapshot, fields };
  };
}
