import type { TFunction } from 'i18next';
import { collapseWorktreeDirForGrouping, groupingWorktreeBaseRepo } from '@cindy/maker-shared/worktree-paths';
import type { WorktreeMeta } from '@/lib/worktree.types';
import { sessionsStore } from '@/lib/sessionsStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { isActiveWorkerStatus } from '../../../shared/orca-worker-status';
import { isOrcaWorkerPermissionMode } from '../../../shared/orca-worker-permission-mode';
import { workingDirComparisonKey } from '../../../shared/workingDir';
import type { WorkerInfo } from './hooks/workerProjectionStore';
import type { WorkerTeamAppend } from './workerTeamDraft';
import { pathBasename } from './sidebar/sessionWorktreeInfo';
import { formatWorkerTeamName } from './workerLabel';

export function snapshotWorkerTeamAppend(
  id: string,
  workers: readonly WorkerInfo[],
  leadDeviceId: string | null,
  t: TFunction,
  worktrees?: Readonly<Record<string, Pick<WorktreeMeta, 'baseRepo' | 'path' | 'branch' | 'name'>>>,
): WorkerTeamAppend {
  const activeWorkers = workers.filter(worker => isActiveWorkerStatus(worker.status));
  const remoteSessions = leadDeviceId || activeWorkers.some(worker => worker.executionDevice)
    ? remoteProjectsStore.getVisibleMergedRemoteSessions() : [];
  const findLeadDeviceSession = (id: string) => leadDeviceId
    ? remoteSessions.find(session => session.id === id && session.deviceLinkDeviceId === leadDeviceId)
    : sessionsStore.findById(id);
  return {
    id,
    occupiedLabels: workers.flatMap(({ label }) => label ? [label] : []),
    existingMembers: activeWorkers.map(worker => {
      const execution = worker.executionDevice;
      const remoteSession = execution && remoteSessions.find(session => session.id === execution.remoteSessionId
        && session.deviceLinkDeviceId === execution.deviceId && session.orcaRemoteLead
        && session.orcaRemoteLead.leadSessionId === worker.leadSessionId);
      const session = execution ? undefined : findLeadDeviceSession(worker.sessionId);
      const permissionMode = (remoteSession ?? session)?.permissionMode ?? (execution ? undefined : worker.permissionMode);
      const lead = !execution && worker.leadSessionId
        ? findLeadDeviceSession(worker.leadSessionId) : undefined;
      const workingDir = session?.workingDir || (execution ? undefined : worker.workingDir);
      const leadDir = workingDirComparisonKey(lead?.workingDir, { windows: true });
      const normalizedDir = workingDirComparisonKey(workingDir, { windows: true });
      const leadPrefix = leadDir?.endsWith('/') ? leadDir : leadDir ? leadDir + '/' : null;
      const followsLeadTaskDirectory = lead?.workspaceKind === 'dialogue' && leadDir && normalizedDir === leadDir;
      const usesTaskDirectory = remoteSession?.workspaceKind === 'dialogue' || (
        session?.workspaceKind === 'dialogue' && (!leadPrefix || !normalizedDir
          || (normalizedDir !== leadDir && !normalizedDir.startsWith(leadPrefix)))
      );
      const directoryLabelKey = followsLeadTaskDirectory ? 'orca.teamView.followLeadProject'
        : usesTaskDirectory ? 'newChat.folderPicker.dialogue' : undefined;
      const rawDir = execution?.workingDir ?? remoteSession?.workingDir ?? workingDir;
      const localWorktree = !directoryLabelKey && !execution && !leadDeviceId ? worktrees?.[worker.sessionId] : undefined;
      const explicitProject = execution ? remoteSession?.projectDir : session?.projectDir;
      const projectDir = explicitProject || rawDir;
      const projectPath = directoryLabelKey ? rawDir
        : localWorktree?.baseRepo ?? (projectDir ? collapseWorktreeDirForGrouping(projectDir) : undefined);
      const worktreeBase = !directoryLabelKey && rawDir ? groupingWorktreeBaseRepo(rawDir) : null;
      const worktreeParts = worktreeBase && rawDir
        ? rawDir.slice(worktreeBase.length).split(/^[A-Za-z]:[\\/]|^\\\\/.test(rawDir) ? /[\\/]+/ : /\/+/).filter(Boolean)
        : [];
      const derivedWorktreeName = worktreeParts[worktreeParts[0]?.toLowerCase() === '.claude' ? 2 : 1];
      return {
        id: worker.workerId,
        name: formatWorkerTeamName(worker, t),
        identity: { workerId: worker.workerId, role: worker.role, label: worker.label, bot: worker.bot },
        agent: worker.agent,
        agentDeviceId: worker.agentDeviceId,
        providerId: worker.providerId,
        modelId: worker.model,
        status: worker.status,
        worktreeBranch: directoryLabelKey ? undefined : localWorktree?.branch || worker.worktreeBranch || derivedWorktreeName || undefined,
        worktreePath: localWorktree?.path ?? (worktreeBase ? rawDir : undefined),
        modelGroupRouteName: worker.modelGroupRouteName,
        effort: worker.effort,
        executionDeviceId: worker.executionDevice?.deviceId ?? null,
        ...(isOrcaWorkerPermissionMode(permissionMode) ? { permissionMode } : {}),
        projectLabel: directoryLabelKey ? t(directoryLabelKey) : projectPath ? pathBasename(projectPath) : undefined,
        projectPath,
        avatar: worker.bot && { ...worker.bot, deviceId: worker.executionDevice?.deviceId },
      };
    }),
  };
}
