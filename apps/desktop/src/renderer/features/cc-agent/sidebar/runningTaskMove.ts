import type { TFunction } from 'i18next';
import type {
  ConfirmThreeOptions,
  ConfirmThreeResult,
} from '@/components/ui/confirm-dialog-provider';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import {
  getRemoteSessionActivity,
  isRemoteSessionActivityActive,
  subscribeRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore } from '@/lib/makerChatStore';
import { isOrcaLeadSession } from '@/lib/orcaSessionIdentity';
import { toast } from '@/lib/toast';
import { basename } from '@/lib/utils';
import { revalidateWorkersProjection } from '../hooks/workerProjectionStore';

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
/** Long enough to read the notice and cancel the move from it. */
const WAITING_NOTICE_MS = 8000;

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

const pendingMoves = new Map<string, () => void>();

/**
 * Runs `move` once none of `memberIds` (the task, and a lead's Workers) is mid-turn, stopping them
 * first when asked. A later request for the same task replaces this one. When the turn ends and a
 * queued message starts the next one, the move waits for that turn as well.
 */
export function moveTaskAfterTurn({
  sessionId,
  deviceId,
  memberIds,
  choice,
  name,
  t,
  move,
  onFailed,
}: {
  sessionId: string;
  deviceId?: string | null;
  memberIds: readonly string[];
  choice: RunningTaskMoveChoice;
  name: string;
  t: TFunction;
  /** Performs the move and its own success feedback; throws when the computer refuses it. */
  move(): Promise<void>;
  onFailed(error: unknown): void;
}): void {
  pendingMoves.get(sessionId)?.();
  const owner = getDataOwnerGeneration();
  const busy = () => isTaskTurnRunning(memberIds, deviceId);
  let disposed = false;
  let moving = false;
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let notice: string | undefined;
  let unsubscribe: Array<() => void> = [];
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    for (const off of unsubscribe) off();
    if (notice) toast.dismiss(notice);
    if (pendingMoves.get(sessionId) === dispose) pendingMoves.delete(sessionId);
  };
  const schedule = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void attempt(), ms);
  };
  function check() {
    if (disposed || moving) return;
    if (busy()) {
      clearTimeout(timer);
      timer = undefined;
      retries = 0;
    } else if (timer === undefined) {
      schedule(SETTLE_MS);
    }
  }
  async function attempt() {
    timer = undefined;
    if (disposed) return;
    if (!isDataOwnerGenerationCurrent(owner)) return dispose();
    if (busy()) return;
    moving = true;
    try {
      await move();
      dispose();
    } catch (error) {
      moving = false;
      if (disposed) return;
      if (!isDataOwnerGenerationCurrent(owner)) return dispose();
      // Another turn began (a queued message, say): the subscription moves it after that one.
      if (busy()) return;
      if (retries < RETRY_DELAYS_MS.length) return schedule(RETRY_DELAYS_MS[retries++]);
      dispose();
      onFailed(error);
    }
  }
  pendingMoves.set(sessionId, dispose);
  unsubscribe = [
    makerChatStore.subscribeAll(check),
    subscribeRemoteSessionActivity(() => check()),
  ];
  if (choice === 'stop') {
    // The same stop as the task's stop button: queued messages stay, paused.
    for (const id of memberIds)
      if (isTaskTurnRunning([id], deviceId))
        makerChatStore.stopSession(id, { keepQueue: true, pauseQueue: true });
  } else {
    notice = toast.info(t('taskMove.banner.waiting', { name }), {
      duration: WAITING_NOTICE_MS,
      action: { label: t('taskMove.banner.cancel'), onClick: dispose },
    });
  }
  check();
}
