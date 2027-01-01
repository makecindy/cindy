import {
  PROJECT_ARCHIVE_CHANNEL,
  type ProjectArchiveOperation,
  type ProjectArchiveReceipt,
  type ProjectArchiveRequest,
} from '../../../../shared/projectArchive';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import { invalidateLocalSessionReadFlight } from '@/lib/localSessionReadFlight';
import { makerChatStore } from '@/lib/makerChatStore';
import { invalidateSessionScrollBookmark } from '@/lib/sessionScrollStore';
import { readBindingActionState, type BindingActionTarget } from './sessionBindingAction';

export interface ProjectArchiveTarget {
  directory: string;
  remoteHostId: string | null | undefined;
  deviceId: string | null | undefined;
  action: ProjectArchiveRequest['action'];
}

export async function archiveBlockReason(session: BindingActionTarget & { id: string }): Promise<'attached' | 'unavailable' | 'running' | null> {
  const binding = await readBindingActionState(session.id, session);
  if (binding !== 'unbound') return binding;
  return makerChatStore.getRunningSnapshot().get(session.id)?.isRunning ? 'running' : null;
}

export async function requestProjectArchive(target: ProjectArchiveTarget, operation: ProjectArchiveOperation): Promise<unknown> {
  const request = {
    ...operation,
    directory: target.directory,
    action: target.action,
    remoteHostId: target.remoteHostId,
  };
  if (target.deviceId) {
    return window.electronAPI.deviceLink.invoke(target.deviceId, PROJECT_ARCHIVE_CHANNEL, [request]);
  }
  if (operation.operation !== 'preview') invalidateLocalSessionReadFlight();
  try {
    return await window.electronAPI.localDb.sessions.projectArchive(request);
  } finally {
    if (operation.operation !== 'preview') invalidateLocalSessionReadFlight();
  }
}

export async function applyProjectArchive(
  target: ProjectArchiveTarget,
  sessionId: string,
  owner: ReturnType<typeof getDataOwnerGeneration>,
  patchLocal: (id: string, patch: Partial<Session>) => void,
): Promise<ProjectArchiveReceipt> {
  const receipt = await requestProjectArchive(target, { operation: 'apply', sessionId });
  if (receipt === 'updated' && isDataOwnerGenerationCurrent(owner)) {
    const status = target.action === 'unarchive' ? 'active' : 'archived';
    if (target.deviceId) {
      remoteProjectsStore.applyPatch(target.deviceId, sessionId, { status });
    } else {
      patchLocal(sessionId, { status });
      if (status === 'archived') {
        makerChatStore.closeSessionQuery(sessionId, undefined, { onlyIfIdle: true });
        makerChatStore.purgeSession(sessionId);
      }
    }
    if (status === 'archived') invalidateSessionScrollBookmark(sessionId, target.deviceId);
  }
  return receipt as ProjectArchiveReceipt;
}
