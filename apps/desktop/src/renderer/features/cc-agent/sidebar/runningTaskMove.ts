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
import { isOrcaLeadSession } from '@/lib/orcaSessionIdentity';
import { basename } from '@/lib/utils';
import {
  getWorkerProjectionSnapshot,
  retainWorkerProjection,
  revalidateWorkersProjection,
  subscribeWorkerProjection,
} from '../hooks/workerProjectionStore';
import {
  clearPendingLocalTaskMoveNotice,
  dispatchTaskMove,
  pendingTaskMoves,
  setPendingLocalTaskMoveNotice,
  taskMoveKey,
  type PendingLocalTaskMoveNotice,
} from './taskMoveDispatch';

export {
  getPendingLocalTaskMoveNotice,
  subscribePendingLocalTaskMoveNotice,
  type PendingLocalTaskMoveNotice,
} from './taskMoveDispatch';

export type RunningTaskMoveChoice = 'wait' | 'stop';

const SETTLE_MS = 500;
const RETRY_DELAYS_MS = [1000, 2000, 4000];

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

export function taskMoveTargetName(
  t: TFunction,
  workingDir: string | null | undefined,
  projects: readonly { path: string; name: string }[] = [],
): string {
  if (!workingDir) return t('taskMigration.dialogue');
  return projects.find((project) => project.path === workingDir)?.name || basename(workingDir);
}

export async function taskMoveMembers(
  session: Pick<Session, 'id' | 'orcaRole'>,
): Promise<string[]> {
  if (!isOrcaLeadSession(session)) return [session.id];
  const workers = await revalidateWorkersProjection(session.id)
    .then((result) => (result.status === 'applied' ? result.workers : []))
    .catch(() => []);
  return [session.id, ...workers.map((worker) => worker.sessionId)];
}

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
    maxWidth: 520,
    autoFocusConfirm: true,
  });
  return choice === 'confirm' ? 'wait' : choice === 'tertiary' ? 'stop' : null;
}

export function moveTaskAfterTurn({
  sessionId,
  deviceId,
  memberIds,
  localTask,
  choice,
  name,
  move,
  onFailed,
}: {
  sessionId: string;
  deviceId?: string | null;
  memberIds: readonly string[];
  localTask?: Pick<Session, 'id' | 'orcaRole'>;
  choice: RunningTaskMoveChoice;
  name: string;
  move(): Promise<void>;
  onFailed(error: unknown): void;
}): void {
  const key = taskMoveKey(sessionId, deviceId);
  pendingTaskMoves.get(key)?.();
  const owner = getDataOwnerGeneration();
  const leadSessionId = localTask && isOrcaLeadSession(localTask) ? localTask.id : undefined;
  let members = memberIds;
  const busy = () => isTaskTurnRunning(members, deviceId);
  let disposed = false;
  let moving = false;
  let stopping = false;
  const stopRequested = new Set<string>();
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let notice: PendingLocalTaskMoveNotice | undefined;
  const unsubscribe: Array<() => void> = [];
  const hideNotice = () => {
    const current = notice;
    notice = undefined;
    if (current) clearPendingLocalTaskMoveNotice(key, current);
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
    const entry: PendingLocalTaskMoveNotice = {
      name,
      cancel: () => {
        if (notice === entry) dispose();
      },
    };
    notice = entry;
    setPendingLocalTaskMoveNotice(key, entry);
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
        if (stopRequested.has(id) || !isTaskTurnRunning([id], deviceId)) continue;
        stopRequested.add(id);
        makerChatStore.stopSession(id, { keepQueue: true, pauseQueue: true, stopTrigger: 'move-task' });
        sent = true;
      }
    } finally {
      stopping = false;
    }
    return sent;
  }
  function check() {
    if (disposed || moving || stopping) return;
    const sentStop = stopRunningMembers();
    if (disposed) return;
    const stillBusy = busy();
    if (sentStop || stillBusy) {
      clearTimeout(timer);
      timer = undefined;
      retries = 0;
    }
    if (choice === 'wait' || stillBusy) showNotice();
    if (!stillBusy && timer === undefined) {
      schedule(SETTLE_MS);
    }
  }
  async function attempt() {
    timer = undefined;
    if (disposed) return;
    if (busy()) return check();
    moving = true;
    try {
      await dispatchTaskMove(key, async () => {
        if (disposed || busy()) return;
        if (leadSessionId) {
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
  if (deviceId) unsubscribe.push(subscribeRemoteSessionActivity(check));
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
