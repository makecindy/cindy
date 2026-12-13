import type { TFunction } from 'i18next';
import { sessionsStore } from '@/lib/sessionsStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { isActiveWorkerStatus } from '../../../shared/orca-worker-status';
import { isOrcaWorkerPermissionMode } from '../../../shared/orca-worker-permission-mode';
import { workingDirComparisonKey } from '../../../shared/workingDir';
import type { WorkerInfo } from './hooks/workerProjectionStore';
import type { WorkerTeamAppend } from './workerTeamDraft';
import { pathBasename } from './sidebar/sessionWorktreeInfo';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';
import { createWorkerLabel } from './workerLabel';

export function snapshotWorkerTeamAppend(
  id: string,
  workers: readonly WorkerInfo[],
  leadDeviceId: string | null,
  t: TFunction,
): WorkerTeamAppend {
  const activeWorkers = workers.filter(worker => isActiveWorkerStatus(worker.status));
  const remoteSessions = leadDeviceId || activeWorkers.some(worker => worker.executionDevice)
    ? remoteProjectsStore.getVisibleMergedRemoteSessions() : [];
  const findLeadDeviceSession = (id: string) => leadDeviceId
    ? remoteSessions.find(session => session.id === id && session.deviceLinkDeviceId === leadDeviceId)
    : sessionsStore.findById(id);
  return {
    id,
    existingMembers: activeWorkers.map(worker => {
      const role = BUILTIN_WORKER_ROLES.includes(worker.role) ? t(`orca.createWorker.templates.${worker.role}.name`) : worker.role;
      const baseLabel = createWorkerLabel(worker.role, []);
      const serial = worker.label?.startsWith(`${baseLabel}-`) ? worker.label.slice(baseLabel.length + 1) : null;
      const execution = worker.executionDevice;
      const remoteSession = execution && remoteSessions.find(session => session.id === execution.remoteSessionId
        && session.deviceLinkDeviceId === execution.deviceId && session.orcaRemoteLead
        && session.orcaRemoteLead.leadSessionId === worker.leadSessionId);
      const session = execution ? undefined : findLeadDeviceSession(worker.sessionId);
      const permissionMode = (remoteSession ?? session)?.permissionMode ?? (execution ? undefined : worker.permissionMode);
      const lead = session?.workspaceKind === 'dialogue' && worker.leadSessionId
        ? findLeadDeviceSession(worker.leadSessionId) : undefined;
      const workingDir = session?.workingDir || (execution ? undefined : worker.workingDir);
      const leadDir = workingDirComparisonKey(lead?.workingDir, { windows: true });
      const normalizedDir = workingDirComparisonKey(workingDir, { windows: true });
      const leadPrefix = leadDir?.endsWith('/') ? leadDir : leadDir && leadDir + '/';
      const usesTaskDirectory = remoteSession?.workspaceKind === 'dialogue' || Boolean(
        leadDir && leadPrefix && normalizedDir && normalizedDir !== leadDir && !normalizedDir.startsWith(leadPrefix),
      );
      const projectPath = execution?.workingDir ?? remoteSession?.workingDir
        ?? (usesTaskDirectory ? workingDir : session?.projectDir ?? workingDir) ?? undefined;
      return {
        id: worker.workerId,
        name: worker.bot?.name || (serial && /^\d+$/.test(serial) ? `${role} ${serial}` : role),
        agent: worker.agent,
        agentDeviceId: worker.agentDeviceId,
        providerId: worker.providerId,
        modelId: worker.model,
        modelLabel: worker.modelGroupRouteName,
        effort: worker.effort,
        executionDeviceId: worker.executionDevice?.deviceId ?? null,
        ...(isOrcaWorkerPermissionMode(permissionMode) ? { permissionMode } : {}),
        projectLabel: usesTaskDirectory ? t('orca.teamView.taskDirectory') : projectPath ? pathBasename(projectPath) : undefined,
        projectPath,
        avatar: worker.bot && { ...worker.bot, deviceId: worker.executionDevice?.deviceId },
      };
    }),
  };
}
