import type { TFunction } from 'i18next';
import type {
  ConfirmThreeOptions,
  ConfirmThreeResult,
} from '@/components/ui/confirm-dialog-provider';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  getRemoteSessionActivity,
  isRemoteSessionActivityActive,
  subscribeRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore } from '@/lib/makerChatStore';
import { orcaWorkflowsForDevice, subscribeOrcaWorkerChanged } from '@/lib/makerTransport';
import { isOrcaLeadSession } from '@/lib/orcaSessionIdentity';
import { createRemoteSessionSubscription } from '@/lib/remoteSessionSubscription';
import { toast } from '@/lib/toast';
import { basename } from '@/lib/utils';
import {
  getWorkerProjectionSnapshot,
  retainWorkerProjection,
  revalidateWorkersProjection,
  subscribeWorkerProjection,
} from '../hooks/workerProjectionStore';
import { dispatchTaskMove, pendingTaskMoves, taskMoveKey } from './taskMoveDispatch';

/**
 * Moving a task within the computer it runs on (to another project, to a chat, to a new project)
 * restarts its agent in the new place, so the computer refuses it mid-turn. As when moving to another
 * computer, a running task waits for the current turn or stops it now, then moves.
 */
export type RunningTaskMoveChoice = 'wait' | 'stop';

/** Once a turn has ended here, give the computer running it a moment to settle before moving. */
const SETTLE_MS = 500;
/** Stop shows at once but the agent can take a few seconds to wind down; then report the failure. */
const RETRY_DELAYS_MS = [1000, 2000, 4000];

/** Whether any of these tasks is mid-turn, read from the stores at the moment of the action. */
export function isTaskTurnRunning(
  sessionIds: readonly string[],
  deviceId?: string | null,
): boolean {
  const running = makerChatStore.getRunningSnapshot();
  return sessionIds.some(
    (id) =>
      running.get(id)?.isRunning === true ||
      (!!deviceId && isRemoteSessionActivityActive(getRemoteSessionActivity(id, deviceId))),
  );
}

type RemoteMoveWorker = Pick<OrcaWorkerRecord, 'sessionId' | 'status'>;

export async function remoteTaskMoveWorkers(
  task: Pick<Session, 'id' | 'orcaRole'>,
  deviceId: string,
): Promise<readonly RemoteMoveWorker[] | undefined> {
  if (!isOrcaLeadSession(task)) return undefined;
  return orcaWorkflowsForDevice(deviceId).listWorkersByLead(task.id);
}

export function isRemoteTaskMoveRunning(
  sessionId: string,
  deviceId: string,
  workers: readonly RemoteMoveWorker[] | undefined,
): boolean {
  return isTaskTurnRunning([sessionId], deviceId) || !!workers?.some(
    (worker) => isTaskTurnRunning([worker.sessionId], deviceId) ||
      (worker.status === 'running' && !getRemoteSessionActivity(worker.sessionId, deviceId)),
  );
}

/** What the question and the waiting notice call the destination; no folder means a chat. */
export function taskMoveTargetName(
  t: TFunction,
  workingDir: string | null | undefined,
  projects: readonly { path: string; name: string }[] = [],
): string {
  if (!workingDir) return t('taskMigration.dialogue');
  return projects.find((project) => project.path === workingDir)?.name || basename(workingDir);
}

/**
 * The task and, for an Orca lead, its Workers: the computer moves a lead only when its whole team
 * is idle. The Worker list is read when the user acts; a failed read leaves just the lead.
 */
export async function taskMoveMembers(
  session: Pick<Session, 'id' | 'orcaRole'>,
): Promise<string[]> {
  if (!isOrcaLeadSession(session)) return [session.id];
  const workers = await revalidateWorkersProjection(session.id)
    .then((result) => (result.status === 'applied' ? result.workers : []))
    .catch(() => []);
  return [session.id, ...workers.map((worker) => worker.sessionId)];
}

/** The same two choices as moving a running task to another computer; null when cancelled. */
export async function askRunningTaskMove(
  confirmThree: (options: ConfirmThreeOptions) => Promise<ConfirmThreeResult>,
  t: TFunction,
  name: string,
): Promise<RunningTaskMoveChoice | null> {
  const choice = await confirmThree({
    title: t('taskMove.dialog.running'),
    description: t('taskMove.running.description', { name }),
    confirmText: t('taskMove.running.wait'),
    tertiaryText: t('taskMove.dialog.whenRunning.stop'),
    // Both choices are long in several languages; the default width wraps them word by word.
    maxWidth: 520,
    autoFocusConfirm: true,
  });
  return choice === 'confirm' ? 'wait' : choice === 'tertiary' ? 'stop' : null;
}

/**
 * Runs `move` once none of `memberIds` (the task, and a lead's Workers) is mid-turn, stopping them
 * first when asked. A later request for the same task replaces this one. When the turn ends and a
 * queued message starts the next one, the move waits for that turn as well.
 */
export function moveTaskAfterTurn({
  sessionId,
  deviceId,
  memberIds,
  localTask,
  remoteWorkers,
  choice,
  name,
  t,
  move,
  onFailed,
}: {
  sessionId: string;
  deviceId?: string | null;
  memberIds: readonly string[];
  localTask?: Pick<Session, 'id' | 'orcaRole'>;
  remoteWorkers?: readonly RemoteMoveWorker[];
  choice: RunningTaskMoveChoice;
  name: string;
  t: TFunction;
  /** Performs the move and its own success feedback; throws when the computer refuses it. */
  move(): Promise<void>;
  onFailed(error: unknown): void;
}): void {
  const key = taskMoveKey(sessionId, deviceId);
  pendingTaskMoves.get(key)?.();
  const owner = getDataOwnerGeneration();
  const leadSessionId = localTask && isOrcaLeadSession(localTask) ? localTask.id : undefined;
  let members = remoteWorkers ? [sessionId, ...remoteWorkers.map((worker) => worker.sessionId)] : memberIds;
  let remoteRunningWorkers = new Set(remoteWorkers?.filter((worker) => worker.status === 'running').map((worker) => worker.sessionId));
  const observedRemoteWorkers = new Set(remoteWorkers?.filter((worker) =>
    getRemoteSessionActivity(worker.sessionId, deviceId),
  ).map((worker) => worker.sessionId));
  let remoteWorkersChanged = false;
  const remoteTeamDevice = remoteWorkers ? deviceId : undefined;
  let remoteTeamReady = !remoteTeamDevice;
  const memberBusy = (id: string) => isTaskTurnRunning([id], deviceId) ||
    (remoteRunningWorkers.has(id) && !observedRemoteWorkers.has(id));
  const busy = () => members.some(memberBusy);
  let disposed = false;
  let moving = false;
  let stopping = false;
  const stopRequested = new Set<string>();
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let notice: string | undefined;
  const unsubscribe: Array<() => void> = [];
  const hideNotice = () => {
    const id = notice;
    notice = undefined;
    if (id) toast.dismiss(id);
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    for (const off of unsubscribe) off();
    hideNotice();
    if (pendingTaskMoves.get(key) === dispose) pendingTaskMoves.delete(key);
  };
  const showNotice = () => {
    if (notice) return;
    const id = toast.info(t('taskMove.banner.waiting', { name }), {
      duration: 0,
      action: { label: t('taskMove.banner.cancel'), onClick: () => { if (notice === id) dispose(); } },
      onClose: () => { if (notice === id) dispose(); },
    });
    notice = id;
  };
  const schedule = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void attempt(), ms);
  };
  function stopRunningMembers(): boolean {
    if (choice !== 'stop') return false;
    let sent = false;
    stopping = true;
    try {
      for (const id of members) {
        if (disposed) break;
        if (stopRequested.has(id) || !memberBusy(id)) continue;
        stopRequested.add(id);
        const options = { keepQueue: true, pauseQueue: true };
        if (deviceId) makerChatStore.stopSession(id, options, deviceId);
        else makerChatStore.stopSession(id, options);
        sent = true;
      }
    } finally {
      stopping = false;
    }
    return sent;
  }
  function check() {
    if (disposed || moving || stopping) return;
    if (!remoteTeamReady) {
      showNotice();
      return;
    }
    const sentStop = !remoteWorkersChanged && stopRunningMembers();
    if (disposed) return;
    const stillBusy = busy();
    if (sentStop || (stillBusy && !remoteWorkersChanged)) {
      clearTimeout(timer);
      timer = undefined;
      retries = 0;
    }
    if (choice === 'wait' || stillBusy || remoteWorkersChanged) showNotice();
    if ((!stillBusy || remoteWorkersChanged) && timer === undefined) {
      schedule(SETTLE_MS);
    }
  }
  async function attempt() {
    timer = undefined;
    if (disposed) return;
    if (busy() && !remoteWorkersChanged) return check();
    moving = true;
    try {
      await dispatchTaskMove(key, async () => {
        if (disposed) return;
        if (remoteTeamDevice) {
          remoteWorkersChanged = false;
          const workers = await orcaWorkflowsForDevice(remoteTeamDevice).listWorkersByLead(sessionId).catch((error) => {
            if (!disposed) {
              dispose();
              onFailed(error);
            }
            return undefined;
          });
          if (!workers || disposed || remoteWorkersChanged) return;
          members = [sessionId, ...workers.map((worker) => worker.sessionId)];
          remoteRunningWorkers = new Set(workers.filter((worker) => worker.status === 'running').map((worker) => worker.sessionId));
          for (const worker of workers) {
            if (getRemoteSessionActivity(worker.sessionId, remoteTeamDevice)) observedRemoteWorkers.add(worker.sessionId);
          }
        } else if (busy()) {
          return;
        } else if (leadSessionId) {
          const result = await revalidateWorkersProjection(leadSessionId).catch(() => null);
          if (result?.status === 'applied') {
            members = [sessionId, ...result.workers.map((worker) => worker.sessionId)];
          }
        }
        if (disposed) return;
        if (stopRunningMembers()) {
          retries = 0;
          return;
        }
        if (busy()) return;
        hideNotice();
        await move();
        dispose();
      });
      if (busy()) retries = 0;
    } catch (error) {
      if (disposed) return;
      if (busy()) {
        retries = 0;
        return;
      }
      if (retries < RETRY_DELAYS_MS.length) return schedule(RETRY_DELAYS_MS[retries++]);
      dispose();
      onFailed(error);
    } finally {
      moving = false;
      check();
    }
  }
  pendingTaskMoves.set(key, dispose);
  unsubscribe.push(
    makerChatStore.subscribeAll(check),
    subscribeDataOwnerGeneration(() => {
      if (!isDataOwnerGenerationCurrent(owner)) dispose();
    }),
  );
  if (deviceId) unsubscribe.push(subscribeRemoteSessionActivity((changedDevice, changedSession) => {
    if (changedDevice && changedDevice !== deviceId) return;
    if (changedSession && !members.includes(changedSession)) return;
    if (remoteTeamDevice && changedDevice === deviceId && changedSession && changedSession !== sessionId) {
      observedRemoteWorkers.add(changedSession);
    }
    check();
  }));
  if (remoteTeamDevice) {
    const subscription = createRemoteSessionSubscription(remoteTeamDevice, sessionId);
    const refreshTeam = () => {
      remoteWorkersChanged = true;
      check();
    };
    unsubscribe.push(subscription.release, subscribeOrcaWorkerChanged(sessionId, refreshTeam, undefined, remoteTeamDevice));
    void subscription.subscribe({ reuse: true }).then(() => {
      if (disposed) return;
      remoteTeamReady = true;
      refreshTeam();
    }).catch((error) => {
      if (disposed) return;
      dispose();
      onFailed(error);
    });
  }
  if (leadSessionId) {
    const updateMembers = () => {
      const snapshot = getWorkerProjectionSnapshot(leadSessionId);
      if (snapshot.workerStatus === 'applied') {
        members = [sessionId, ...snapshot.workers.map((worker) => worker.sessionId)];
        check();
      }
    };
    unsubscribe.push(subscribeWorkerProjection(leadSessionId, updateMembers));
    unsubscribe.push(retainWorkerProjection(leadSessionId));
    updateMembers();
  }
  check();
}
