import type { PeerUpdateEntry } from '@/features/remote-connection-v2/peerAppUpdate';
import type { Translate } from './statusModel';

export type RestartWork = 'none' | 'unspecified' | 'cloud' | { tasks: number; background: boolean };
export type RestartPresence = 'away' | 'recent' | 'unknown';

export interface RestartImpact {
  mine: boolean;
  others: readonly string[];
  work: RestartWork;
  presence: RestartPresence;
  password: boolean;
}

export const NO_RESTART_IMPACT: RestartImpact = {
  mine: false,
  others: [],
  work: 'none',
  presence: 'away',
  password: false,
};

export function runningWork(
  entry: Pick<Extract<PeerUpdateEntry, { kind: 'available' }>, 'busy' | 'activeTaskCount' | 'hasNonResumableBackgroundWork'>,
): RestartWork {
  const tasks = entry.activeTaskCount ?? 0;
  const background = entry.hasNonResumableBackgroundWork === true;
  if (tasks > 0 || background) return { tasks, background };
  return entry.busy ? 'unspecified' : 'none';
}

function workText(work: RestartWork, t: Translate): string | null {
  if (work === 'none') return null;
  if (work === 'cloud') return t('settings.devices.updateDialog.cloudHost.forceConfirmDescription');
  if (work === 'unspecified') return t('settings.devices.updateDialog.busyHint');
  if (work.tasks === 0) return t('settings.devices.updateDialog.activityBackgroundOnly');
  const key = work.background ? 'activityTasksAndBackground' : 'activityTasksOnly';
  return t(`settings.devices.updateDialog.${key}`, { count: work.tasks });
}

export function describeRestartImpact(impact: RestartImpact, t: Translate): string[] {
  const say = (key: string, values?: Record<string, unknown>) => t(`statusDevices.update.confirm.${key}`, values);
  const { mine, others } = impact;
  const presence = mine || others.length > 0 ? 'away' : impact.presence;
  return [
    mine ? say('you') : null,
    others.length === 1 ? say('peer', { name: others[0] }) : null,
    others.length > 1 ? say('peers', { count: others.length }) : null,
    workText(impact.work, t),
    presence === 'recent' ? say('recent') : null,
    presence === 'unknown' ? say('unknown') : null,
    impact.password ? say('password') : null,
  ].filter((line): line is string => line !== null);
}
