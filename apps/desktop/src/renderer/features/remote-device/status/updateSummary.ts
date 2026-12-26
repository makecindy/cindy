import { isLostRow, type UpdatePlan, type UpdateRow } from '@/features/remote-connection-v2/updateAll/updatePlan';
import type { Translate } from './statusModel';

export type UpdateSummaryAction =
  | { kind: 'start'; label: string }
  | { kind: 'install-self'; label: string }
  | { kind: 'retry'; label: string; ids: string[] };

export interface UpdateSummary {
  name: string;
  line: string | null;
  tone: 'good' | 'bad' | null;
  moving: boolean;
  progress: number | null;
  action: UpdateSummaryAction | null;
}

export const failedRows = (plan: UpdatePlan): UpdateRow[] => plan.rows.filter((row) => row.state.kind === 'failed');
export const waitingRows = (plan: UpdatePlan): UpdateRow[] => plan.rows.filter((row) => row.state.kind === 'waiting');

export function onlySelfIsDue(plan: UpdatePlan): boolean {
  return plan.phase === 'ready' && plan.total === 1 && plan.self.state === 'pending';
}

export function retryLabel(rows: readonly UpdateRow[], t: Translate): string {
  if (rows.length > 1) return t('statusDevices.update.action.retryAll');
  return rows[0] && isLostRow(rows[0]) ? t('statusDevices.update.action.reconnect') : t('commonUi.retry');
}

export function describeUpdateStatus(plan: UpdatePlan, t: Translate): string {
  const say = (key: string, values?: Record<string, unknown>) => t(`statusDevices.update.status.${key}`, values);
  const { done, total, target, latest, self } = plan;
  const failed = failedRows(plan).length;
  switch (plan.phase) {
    case 'ready':
      if (onlySelfIsDue(plan)) return say('readySelf', { version: self.to ?? '' });
      return target ? say('readyTo', { count: total, version: target }) : say('ready', { count: total });
    case 'running':
      return total > 1 ? say('running', { done, total }) : say('runningOne');
    case 'waiting': {
      const count = waitingRows(plan).length;
      if (failed > 0) return say('waitingAndFailed', { count, failed });
      return done > 0 ? say('waitingAfter', { count, done }) : say('waiting', { count });
    }
    case 'halted':
      return say('halted', { count: total - done - failed + plan.away.length });
    case 'failed':
      return done > 0 ? say('failedAfter', { count: failed, done }) : say('failed', { count: failed });
    case 'last':
      return say('last');
    case 'done':
      if (self.state === 'waiting') return say('selfLater');
      if (total === 1 && target) return say('doneOne', { version: target });
      return target ? say('doneTo', { count: total, version: target }) : say('done', { count: total });
    default:
      if (self.state === 'waiting') return say('selfLater');
      if (plan.checking) return say('checking');
      if (plan.away.length + plan.blocked.length + plan.skipped.length > 0) return say('rest');
      return latest ? say('latest', { version: latest }) : say('unknown');
  }
}

export function currentStepText(plan: UpdatePlan, nameOf: (id: string) => string, t: Translate): string {
  const row = plan.rows.find((candidate) => candidate.state.kind === 'moving');
  if (row?.state.kind === 'moving') return t(`statusDevices.update.now.${row.state.step}`, { name: nameOf(row.id) });
  const { state } = plan.self;
  if (state === 'downloading' || state === 'relaunching') {
    return t(`statusDevices.update.now.self.${state}`);
  }
  return t('statusDevices.update.strip.starting');
}

export function summarizeUpdate(
  plan: UpdatePlan,
  nameOf: (id: string) => string,
  t: Translate,
): UpdateSummary | null {
  const say = (key: string, values?: Record<string, unknown>) => t(`statusDevices.update.strip.${key}`, values);
  const act = (key: string) => t(`statusDevices.update.action.${key}`);
  const base = { line: null, tone: null, moving: false, progress: null, action: null } as const;
  const progress = plan.total > 0 ? plan.done / plan.total : 0;
  const failed = failedRows(plan);
  switch (plan.phase) {
    case 'ready':
      if (onlySelfIsDue(plan)) {
        return { ...base, name: say('readySelf'), action: { kind: 'install-self', label: act('restart') } };
      }
      return {
        ...base,
        name: say('ready', { count: plan.total }),
        action: { kind: 'start', label: act(plan.total === 1 ? 'update' : 'all') },
      };
    case 'running':
      return {
        ...base,
        name: plan.total > 1 ? say('running', { done: plan.done, total: plan.total }) : say('runningOne'),
        line: currentStepText(plan, nameOf, t),
        moving: true,
        progress: plan.total > 1 ? progress : null,
      };
    case 'waiting': {
      const busy = waitingRows(plan).length;
      return {
        ...base,
        name: plan.done > 0 ? say('updated', { count: plan.done }) : say('waiting'),
        line: failed.length > 0 ? say('busyAndFailed', { busy, failed: failed.length }) : say('busy', { count: busy }),
        progress,
      };
    }
    case 'halted': {
      const lost = failed.filter(isLostRow);
      return {
        ...base,
        name: say('halted'),
        line: lost.length === 1 ? say('lost', { name: nameOf(lost[0]!.id) }) : say('lostSeveral', { count: lost.length }),
        tone: 'bad',
      };
    }
    case 'failed':
      return {
        ...base,
        name: say('failed', { count: failed.length }),
        line: failed.map((row) => nameOf(row.id)).join(t('commonUi.listSeparator')),
        tone: 'bad',
        action: { kind: 'retry', label: retryLabel(failed, t), ids: failed.map((row) => row.id) },
      };
    case 'last':
      return {
        ...base,
        name: say('last'),
        line: say('lastLine'),
        progress,
        action: { kind: 'install-self', label: act('restartShort') },
      };
    case 'done':
      return {
        ...base,
        name: plan.away.length > 0 ? say('doneSome', { count: plan.total }) : say('done'),
        line: plan.away.length > 0
          ? say('awayLater', { count: plan.away.length })
          : plan.target ? say('current', { version: plan.target }) : null,
        tone: 'good',
      };
    default:
      return null;
  }
}
