import { useCallback, useSyncExternalStore } from 'react';

import { getRemoteSessionActivity, subscribeRemoteSessionActivity, type RemoteSessionActivityPhase } from '@/features/device-link/remoteSessionActivityStore';
import { makerChatStore } from '@/lib/makerChatStore';
import { sessionsStore } from '@/lib/sessionsStore';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import type { OrcaWorkerStatus } from '../../../shared/orca-worker-status';
import { getWorkerProjectionSnapshot, subscribeWorkerProjection, type WorkerInfo } from './hooks/workerProjectionStore';
import { hasWorkerAttention, subscribe as subscribeWorkerAttention } from './lib/workerAttentionStore';
import { isLocalOrcaWorkerTask, useOrcaWorkerTaskAttentionKinds } from './lib/orcaWorkerTaskAttention';
import { resolveWorkerListAttention } from './RolePillDropdown';
import { isSessionAutoContinueWaiting, type SidebarRightStatusKind } from './sidebar/sidebarRightStatus';

export type TeamMemberLiveKind = Exclude<SidebarRightStatusKind, 'time'>;

export interface TeamMemberLiveStatus {
  status: OrcaWorkerStatus;
  running: boolean;
  kind: TeamMemberLiveKind | null;
}

export function resolveTeamMemberLiveStatus({ worker, leadSessionId, remotePhase, taskAttention, unread, queued, autoContinue }: {
  worker: Pick<WorkerInfo, 'status' | 'sessionId' | 'executionDevice' | 'focused'>;
  leadSessionId?: string;
  remotePhase?: RemoteSessionActivityPhase;
  taskAttention?: AttentionKind;
  unread: boolean;
  queued: boolean;
  autoContinue: boolean;
}): TeamMemberLiveStatus {
  const local = isLocalOrcaWorkerTask(worker, leadSessionId);
  const reachable = worker.executionDevice?.reachable !== false;
  const status = !local && remotePhase === 'running' && reachable ? 'running' : worker.status;
  const baseAttention = resolveWorkerListAttention(
    status === worker.status ? worker : { ...worker, status },
    taskAttention, worker.focused, unread, leadSessionId,
  );
  const attention = baseAttention === 'error' ? 'error'
    : !local && remotePhase === 'needs-interaction' ? 'awaiting'
      : baseAttention;
  const running = status === 'running' && reachable && attention !== 'error';
  const kind: TeamMemberLiveKind | null = attention === 'error' ? 'error'
    : attention === 'awaiting' ? 'awaiting'
      : running ? 'running'
        : attention === 'done' ? 'done'
          : local && autoContinue ? 'auto-continue'
            : local && queued ? 'queued' : null;
  return { status, running, kind };
}

function useLeadWorker(leadSessionId: string | undefined, workerId: string): WorkerInfo | undefined {
  const subscribe = useCallback((listener: () => void) => subscribeWorkerProjection(leadSessionId, listener), [leadSessionId]);
  const read = () => getWorkerProjectionSnapshot(leadSessionId).workers.find(worker => worker.workerId === workerId);
  return useSyncExternalStore(subscribe, read, read);
}

function subscribeSessionRecords(listener: () => void): () => void {
  const offRows = sessionsStore.subscribe(listener);
  const offPatches = sessionsStore.subscribePatches(listener);
  return () => {
    offRows();
    offPatches();
  };
}

export function useTeamMemberLiveStatus(
  leadSessionId: string | undefined,
  workerId: string,
  leadDeviceId?: string,
): TeamMemberLiveStatus | null {
  const worker = useLeadWorker(leadSessionId, workerId);
  const local = worker ? isLocalOrcaWorkerTask(worker, leadSessionId) : false;
  const localSessionId = local && worker ? worker.sessionId : '';
  const remoteSessionId = worker && !local ? worker.executionDevice?.remoteSessionId ?? worker.sessionId : '';
  const remoteDeviceId = worker?.executionDevice?.deviceId ?? leadDeviceId;
  const readRemotePhase = () => remoteSessionId && remoteDeviceId
    ? getRemoteSessionActivity(remoteSessionId, remoteDeviceId)?.phase : undefined;
  const remotePhase = useSyncExternalStore(subscribeRemoteSessionActivity, readRemotePhase, readRemotePhase);
  const taskAttention = useOrcaWorkerTaskAttentionKinds(localSessionId ? [localSessionId] : []).get(localSessionId);
  const readUnread = () => hasWorkerAttention(workerId);
  const unread = useSyncExternalStore(subscribeWorkerAttention, readUnread, readUnread);
  const readQueued = () => Boolean(localSessionId) && makerChatStore.hasQueuedInput(localSessionId);
  const queued = useSyncExternalStore(makerChatStore.subscribeAll, readQueued, readQueued);
  const readAutoContinue = () => {
    const session = localSessionId ? sessionsStore.findById(localSessionId) : null;
    return session ? isSessionAutoContinueWaiting(session) : false;
  };
  const autoContinue = useSyncExternalStore(subscribeSessionRecords, readAutoContinue, readAutoContinue);
  if (!worker) return null;
  return resolveTeamMemberLiveStatus({ worker, leadSessionId, remotePhase, taskAttention, unread, queued, autoContinue });
}
