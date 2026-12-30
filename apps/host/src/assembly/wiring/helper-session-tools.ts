import type { HostHelperSessionToolsPorts } from '../../agent/hostHelperSessionToolsCore.js';
import { completeHostInboxSessions } from '../../agent/inbox-completion.js';
import { withScheduleTemplate } from '../maintenance-schedule-mount.js';
import type { HostWorktreeLifecycle } from '../../agent/worktree-lifecycle.js';

export interface WireHelperSessionToolsInput {
  isSharedGuestTurnActive(id: string): boolean;
  isSessionSharedTaskActive(id: string): boolean;
  activeInputClientIds(id: string): readonly string[];
  isActiveInputAccountScoped(id: string): boolean;
  updateSession: HostHelperSessionToolsPorts['updateSession'];
  whenTurnErrorPersisted(sessionId: string, clientId: string): Promise<void>;
  isBusyForArchive(id: string): boolean;
  readArchiveProtection: NonNullable<HostHelperSessionToolsPorts['readArchiveProtection']>;
  acknowledgeSessionRead(taskId: string): Promise<void>;
  publish(event: Record<string, unknown>): void;
  schedules: NonNullable<Parameters<typeof completeHostInboxSessions>[1]['schedules']>;
  captureMaintenance: Parameters<typeof withScheduleTemplate>[1];
  isWaitingOrPending: NonNullable<HostHelperSessionToolsPorts['isWaitingOrPending']>;
  isSessionRunning(id: string): boolean;
  onManualTitleWrite(id: string): void;
  executeTaskTags: HostHelperSessionToolsPorts['executeTaskTags'];
  worktree: {
    lifecycle(): HostWorktreeLifecycle;
    onChanged(sessionId: string): void;
  };
}

export function wireHelperSessionTools(
  input: WireHelperSessionToolsInput,
): Omit<HostHelperSessionToolsPorts, 'current' | 'owner' | 'profileHold' | 'withAccountDataAccess'> {
  return {
    isCallerBlocked: id =>
      input.isSharedGuestTurnActive(id)
      || input.isSessionSharedTaskActive(id)
      || (input.activeInputClientIds(id).length > 0 && !input.isActiveInputAccountScoped(id)),
    updateSession: (sessionId, patch, options, assertWriteAllowed, onWriteDispatched) =>
      input.updateSession(sessionId, patch, options, assertWriteAllowed, onWriteDispatched),
    completeSessions: (sessionIds, assertAccess, callerSessionId) => completeHostInboxSessions(sessionIds, {
      patch: (id, patch, assertCommit, onWriteDispatched, options) =>
        input.updateSession(id, patch, options, assertCommit, onWriteDispatched),
      waitForError: (sid, cid) => input.whenTurnErrorPersisted(sid, cid),
      assertAccess,
      isBusyForArchive: input.isBusyForArchive,
      acknowledgeAttention: input.acknowledgeSessionRead,
      publish: input.publish,
      schedules: withScheduleTemplate(input.schedules, input.captureMaintenance),
      callerSessionId,
    }),
    isBusyForArchive: input.isBusyForArchive,
    readArchiveProtection: input.readArchiveProtection,
    isWaitingOrPending: input.isWaitingOrPending,
    isSessionRunning: input.isSessionRunning,
    onManualTitleWrite: input.onManualTitleWrite,
    publish: input.publish,
    executeTaskTags: input.executeTaskTags,
    worktree: input.worktree,
  };
}
