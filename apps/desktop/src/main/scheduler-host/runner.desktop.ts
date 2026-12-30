import { beginScheduledFeishuDelivery, scheduledFeishuTarget } from './feishuDelivery.js';
import { beginScheduledCindyGroupDelivery, scheduledCindyGroupTarget } from './cindyGroupDelivery.js';
import { terminalErrorText } from '../im/shared/turnRetryNotice.js';
import { t } from '../i18n.desktop.js';
import { withChannelTurnSource } from '../maker-ipc/channelTurnSignal';
import { shouldApplyExclusiveProviderRerouteLive } from '../maker-host/model-route-guard-live.js';
import { createMessage, rewindPersistedUserMessageAfterClear } from '../localDb/ipc/messages.js';
import { getSessionRowSnapshot, getSessionFsSnapshot, touchUserSendInDb } from '../localDb/ipc/sessions.js';
import { wireSessionToIpc, isSessionInTurn, noteSilentStopUserSend, onSilentStopSettled, tryGetBotGroupChatService } from '../maker-ipc/register.js';
import { agentHandoffPending } from '../maker-ipc/agentHandoffPendingSingleton.js';
import { getSessionRuntimeStartOverride } from '../maker-ipc/sessionRuntimeControl.js';
import { workingDirectoryRecovery } from '../maker-ipc/workingDirectoryRecovery.desktop.js';
import { resolveWorkingDir } from './workdir-resolver';
import { WorktreePool } from '../worktree';
import { isManagedScheduledTarget, restoreScheduledTarget } from './restore-target.desktop';
import { readTaskMoveStateSafely, taskMoveInputMessage } from '../task-migration/moveFence';
import { MakerScheduleRunner as SharedScheduleRunner, type MakerScheduleRunnerDeps } from './runner.js';
import { didSystemSuspendSince } from '../sleepAware.js';
import { deviceName } from '../device-link/deviceName.js';
import { readLastKnownDeviceNames } from '../device-link/settings-store.desktop.js';
export * from './runner.js';

export class MakerScheduleRunner extends SharedScheduleRunner {
  constructor(deps: MakerScheduleRunnerDeps) {
    super(deps, {
      scheduledFeishuTarget, feishuDeliveryUnavailable: () => t('scheduler.feishuDelivery.CONNECTION'),
      beginFeishuDelivery: (...args) => beginScheduledFeishuDelivery(...args),
      cindyGroupDeliveryUnavailable: () => t('scheduler.groupDelivery.CONNECTION'),
      scheduledCindyGroupTarget: async schedule => (await scheduledCindyGroupTarget(schedule, () => tryGetBotGroupChatService()?.agentTools)) !== null,
      beginCindyGroupDelivery: async (plan, runId, signal, reload) => {
        const delivery = await beginScheduledCindyGroupDelivery(
          plan,
          runId,
          signal,
          reload,
          () => tryGetBotGroupChatService()?.agentTools,
        );
        return {
          hasTarget: delivery.targetRoute !== null,
          finish: delivery.finish,
          advanceHostScheduleUpdate: delivery.advanceHostScheduleUpdate,
        };
      },
      didSystemSuspendSince: (sinceMs) => didSystemSuspendSince(sinceMs),
      terminalErrorText: data => terminalErrorText(data),
      billingWaitMessage: () => t('scheduler.billingWait'),
      remotePiNotFoundHint: () => t('scheduler.remotePiNotFoundHint'),
      describeAgentDevice: deviceId => deviceId ? readLastKnownDeviceNames()[deviceId] ?? null : deviceName(),
      withReplySource: (sessionId, request, send) => withChannelTurnSource(sessionId, 'scheduled-followup', send, request),
      shouldApplyExclusiveProviderRerouteLive: (...args) => shouldApplyExclusiveProviderRerouteLive(...args),
      createMessage: (...args) => createMessage(...args),
      rewindPersistedUserMessageAfterClear: (...args) => rewindPersistedUserMessageAfterClear(...args),
      getSessionRowSnapshot: (...args) => getSessionRowSnapshot(...args),
      getLocalCodexRuntime: sessionId => getSessionRuntimeStartOverride(sessionId, 'codex'),
      getSessionFsSnapshot: (...args) => getSessionFsSnapshot(...args),
      touchUserSendInDb: (...args) => touchUserSendInDb(...args),
      wireSessionToIpc: (...args) => wireSessionToIpc(...args),
      isSessionInTurn: (...args) => isSessionInTurn(...args),
      noteSilentStopUserSend: (...args) => noteSilentStopUserSend(...args),
      onSilentStopSettled: (...args) => onSilentStopSettled(...args),
      agentHandoffPending: { peek: (...args) => agentHandoffPending.peek(...args), consume: (...args) => agentHandoffPending.consume(...args) },
      resolveWorkingDir: (...args) => resolveWorkingDir(...args),
      releaseWorktree: (...args) => WorktreePool.releaseWorktree(...args),
      isManagedScheduledTarget: (...args) => isManagedScheduledTarget(...args),
      restoreScheduledTarget: (...args) => restoreScheduledTarget(...args),
      resolveRecoveredWorkingDir: (sessionId, workingDir) =>
        workingDirectoryRecovery.resolve(sessionId, workingDir),
      taskMoveBlock: (sessionId) => {
        const moved = readTaskMoveStateSafely(sessionId);
        return moved ? { state: moved.state, message: taskMoveInputMessage(moved) } : null;
      },
      peekWorkingDirectoryRecoveryNote: (sessionId, workingDir) =>
        workingDirectoryRecovery.peek(sessionId, workingDir),
      consumeWorkingDirectoryRecoveryNote: (sessionId, note) =>
        workingDirectoryRecovery.consume(sessionId, note),
    });
  }
}
