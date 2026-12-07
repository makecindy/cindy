import type { TFunction } from 'i18next';
import type { NavigateFunction } from 'react-router-dom';
import type {
  TaskMigrationRequest,
  TaskMigrationView,
  TaskMoveBinding,
} from '@cindy/device-link';
import type { Session } from '@/lib/ccAgent.types';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';

/** Last choice of "continue automatically when it arrives"; on unless the user turned it off. */
const AUTO_CONTINUE_KEY = 'cindy.taskMove.autoContinue';
/** Failed or kept-here moves the user dismissed, by the move's target task id. */
const DISMISSED_KEY = 'cindy.taskMove.dismissed';
const MAX_DISMISSED = 50;

export function readTaskMoveAutoContinue(): boolean {
  try {
    return window.localStorage.getItem(AUTO_CONTINUE_KEY) !== 'false';
  } catch {
    return true;
  }
}
export function writeTaskMoveAutoContinue(value: boolean): void {
  try {
    window.localStorage.setItem(AUTO_CONTINUE_KEY, String(value));
  } catch {
    /* A preference only; the dialog still uses the current choice. */
  }
}

function readDismissed(): string[] {
  try {
    const value = JSON.parse(window.localStorage.getItem(DISMISSED_KEY) ?? '[]') as unknown;
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}
export function isTaskMoveDismissed(targetSessionId: string): boolean {
  return readDismissed().includes(targetSessionId);
}
export function dismissTaskMove(targetSessionId: string): void {
  try {
    const next = [...readDismissed().filter((id) => id !== targetSessionId), targetSessionId];
    window.localStorage.setItem(DISMISSED_KEY, JSON.stringify(next.slice(-MAX_DISMISSED)));
  } catch {
    /* Shown again next time; nothing else depends on it. */
  }
}

export const formatTaskMoveBytes = (value: number) => {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(Math.max(0, value) / 1024).toFixed(1)} KB`;
};

/** An automation by its name, the goal, a link…; with why it stays, when it usually goes along. */
export function taskMoveBindingLabel(t: TFunction, binding: TaskMoveBinding): string {
  const label =
    binding.kind === 'schedule' && binding.name
      ? t('taskMove.bindings.scheduleNamed', { name: binding.name })
      : t(`taskMove.bindings.${binding.kind}`);
  return binding.reason
    ? t('taskMove.bindings.withReason', {
        label,
        reason: t(`taskMove.bindingReasons.${binding.reason}`),
      })
    : label;
}

export const taskMoveErrorCode = (error: unknown): string =>
  /\bMIGRATION_[A-Z_]+\b/.exec(error instanceof Error ? error.message : String(error))?.[0] ??
  'MIGRATION_FAILED';

/** A move was started, retried or cancelled here; `detail` is the task id. */
export const TASK_MOVE_CHANGED_EVENT = 'cindy:task-move-changed';

/** Every move request goes to the computer the task is on. */
export async function requestTaskMove(
  session: Pick<Session, 'deviceLinkDeviceId'>,
  command: TaskMigrationRequest,
): Promise<TaskMigrationView> {
  const view = await window.electronAPI.deviceLink.taskMigration(
    session.deviceLinkDeviceId ?? null,
    command,
  );
  // A move waiting for the running turn has no pushed state yet; let a shown banner read it now.
  if (command.action === 'start' || command.action === 'retry' || command.action === 'cancel')
    window.dispatchEvent(new CustomEvent(TASK_MOVE_CHANGED_EVENT, { detail: command.sessionId }));
  return view;
}

/** Opens the task where it continues now: this computer, or another one through remote control. */
export async function openMovedTask(
  navigate: NavigateFunction,
  deviceId: string,
  sessionId: string,
): Promise<void> {
  const { devices } = await window.electronAPI.deviceLink.listDevices();
  const device = devices.find((entry) => entry.deviceId === deviceId);
  if (!device?.isSelf) {
    await window.electronAPI.deviceLink.openLink(deviceId);
    const valid = remoteProjectsStore.captureSessionRead(deviceId, sessionId);
    const row = (await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:sessions:get', [
      sessionId,
    ])) as Session;
    if (!valid() || row?.id !== sessionId) throw new Error('MIGRATION_TARGET_NOT_READY');
    remoteProjectsStore.mergeDeviceSessions(deviceId, device?.name ?? deviceId, [
      valid.mergeActivity(row),
    ]);
  }
  navigate('/cc-agent/' + encodeURIComponent(sessionId));
}

/** Tasks that can continue on another computer, as far as the row tells (the host decides). */
export function canContinueElsewhere(session: Session): boolean {
  return (
    ['desktop', 'shared'].includes(session.source ?? 'desktop') &&
    session.status === 'active' &&
    session.orcaRole !== 'worker' &&
    !session.agentDeviceId &&
    !session.orcaRemoteLead &&
    !session.remoteHostId &&
    !session.taskMove
  );
}
