import type { TFunction } from 'i18next';
import { collapseWorktreeDirForGrouping, groupingWorktreeBaseRepo } from '@cindy/maker-shared/worktree-paths';
import type { Session } from '@/lib/ccAgent.types';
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
  localDeviceId?: string | null,
): WorkerTeamAppend {
  const activeWorkers = workers.filter(worker => isActiveWorkerStatus(worker.status));
  const remoteSessions = leadDeviceId || activeWorkers.some(worker => worker.executionDevice)
    ? remoteProjectsStore.getVisibleMergedRemoteSessions() : [];
  const expectedLeadDeviceId = leadDeviceId ?? localDeviceId;
  const findLeadDeviceSession = (id: string) => !leadDeviceId || leadDeviceId === localDeviceId
    ? sessionsStore.findById(id)
    : remoteSessions.find(session => session.id === id && session.deviceLinkDeviceId === leadDeviceId);
  return {
    id,
    occupiedLabels: workers.flatMap(({ label }) => label ? [label] : []),
    existingMembers: activeWorkers.map(worker => {
      const execution = worker.executionDevice;
      const physicalDeviceId = execution?.deviceId ?? leadDeviceId;
      const isLocalExecution = !physicalDeviceId || (localDeviceId != null && physicalDeviceId === localDeviceId);
      const matchesLead = (session: Session | null) => expectedLeadDeviceId != null && !!session?.orcaRemoteLead
        && session.orcaRemoteLead.leadSessionId === worker.leadSessionId
        && session.orcaRemoteLead.leadDeviceId === expectedLeadDeviceId;
      const localExecutionSession = execution && isLocalExecution ? sessionsStore.findById(execution.remoteSessionId) : null;
      const executionSession = !execution ? undefined : isLocalExecution
        ? (matchesLead(localExecutionSession) ? localExecutionSession : undefined)
        : remoteSessions.find(session => session.id === execution.remoteSessionId
          && session.deviceLinkDeviceId === execution.deviceId && matchesLead(session));
      const session = execution ? undefined : findLeadDeviceSession(worker.sessionId);
      const resolvedSession = executionSession ?? session;
      const permissionMode = resolvedSession?.permissionMode ?? (execution ? undefined : worker.permissionMode);
      const lead = !execution && worker.leadSessionId
        ? findLeadDeviceSession(worker.leadSessionId) : undefined;
      const workingDir = session?.workingDir || (execution ? undefined : worker.workingDir);
      const leadDir = workingDirComparisonKey(lead?.workingDir, { windows: true });
      const normalizedDir = workingDirComparisonKey(workingDir, { windows: true });
      const leadPrefix = leadDir?.endsWith('/') ? leadDir : leadDir ? leadDir + '/' : null;
      const followsLeadTaskDirectory = lead?.workspaceKind === 'dialogue' && leadDir && normalizedDir === leadDir;
      const usesTaskDirectory = executionSession?.workspaceKind === 'dialogue' || (
        session?.workspaceKind === 'dialogue' && (!leadPrefix || !normalizedDir
          || (normalizedDir !== leadDir && !normalizedDir.startsWith(leadPrefix)))
      );
      const directoryLabelKey = followsLeadTaskDirectory ? 'orca.teamView.followLeadProject'
        : usesTaskDirectory ? 'newChat.folderPicker.dialogue' : undefined;
      const rawDir = execution?.workingDir ?? executionSession?.workingDir ?? workingDir;
      const localSessionId = isLocalExecution ? (execution ? executionSession?.id : worker.sessionId) : undefined;
      const localWorktree = !directoryLabelKey && localSessionId ? worktrees?.[localSessionId] : undefined;
      const projectDir = resolvedSession?.projectDir || rawDir;
      const projectPath = directoryLabelKey ? rawDir
        : localWorktree?.baseRepo ?? (projectDir ? collapseWorktreeDirForGrouping(projectDir) : undefined);
      const worktreeBase = !directoryLabelKey && rawDir ? groupingWorktreeBaseRepo(rawDir) : null;
      const worktreeParts = worktreeBase && rawDir
        ? [...rawDir.slice(worktreeBase.length).matchAll(/^[A-Za-z]:[\\/]|^\\\\/.test(rawDir) ? /[^\\/]+/g : /[^/]+/g)]
        : [];
      const checkout = worktreeParts[worktreeParts[0]?.[0].toLowerCase() === '.claude' ? 2 : 1];
      const checkoutPath = worktreeBase && checkout
        ? rawDir?.slice(0, worktreeBase.length + checkout.index + checkout[0].length) : undefined;
      const worktreeBranch = localWorktree ? localWorktree.branch : worker.worktreeBranch || checkout?.[0];
      return {
        id: worker.workerId,
        sessionId: worker.sessionId,
        name: formatWorkerTeamName(worker, t),
        identity: { workerId: worker.workerId, role: worker.role, label: worker.label, bot: worker.bot },
        agent: worker.agent,
        agentDeviceId: worker.agentDeviceId,
        providerId: worker.providerId,
        modelId: worker.model,
        status: worker.status,
        worktreeBranch: directoryLabelKey ? undefined : worktreeBranch || undefined,
        worktreePath: localWorktree?.path ?? checkoutPath,
        modelGroupRouteName: worker.modelGroupRouteName,
        effort: worker.effort,
        executionDeviceId: worker.executionDevice?.deviceId ?? null,
        isRemoteExecution: Boolean(worker.executionDevice),
        ...(isOrcaWorkerPermissionMode(permissionMode) ? { permissionMode } : {}),
        projectLabel: directoryLabelKey ? t(directoryLabelKey) : projectPath ? pathBasename(projectPath) : undefined,
        projectPath,
        avatar: worker.bot && { ...worker.bot, deviceId: worker.executionDevice?.deviceId },
      };
    }),
  };
}
