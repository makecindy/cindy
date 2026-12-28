import { describe, expect, it } from 'vitest';
import type { UpdatePhase, UpdatePlan, UpdateRow, UpdateRowState } from '@/features/remote-connection-v2/updateAll/updatePlan';
import { currentStepText, describeUpdateStatus, onlySelfIsDue, retryLabel, summarizeUpdate, type UpdateSummary } from '../updateSummary';
import { LATEST, t } from './statusFixtures';

const row = (id: string, state: UpdateRowState): UpdateRow => ({
  id, from: '0.1.186', to: LATEST, state, hasBackgroundWork: false,
});
const DONE = { kind: 'done' } as const;
const IDLE = { kind: 'idle' } as const;
const WAITING = { kind: 'waiting', waitingFor: 'tasks', tasks: 1 } as const;
const LOST = { kind: 'failed', reason: 'lost' } as const;
const DOWNLOAD_FAILED = { kind: 'failed', reason: 'download' } as const;

function plan(phase: UpdatePhase, rows: UpdateRow[] = [], overrides: Partial<UpdatePlan> = {}): UpdatePlan {
  return {
    phase,
    on: phase !== 'none' && phase !== 'ready',
    checking: false,
    rows,
    away: [],
    blocked: [],
    skipped: [],
    self: {
      from: LATEST, to: null, state: 'current', downloaded: false, tasks: 0, hasBackgroundWork: false, idleInstall: null,
    },
    done: rows.filter(({ state }) => state.kind === 'done').length,
    total: rows.length,
    target: LATEST,
    latest: LATEST,
    ...overrides,
  };
}
const selfDue = { ...plan('last').self, state: 'pending' as const, to: LATEST };
const nameOf = (id: string) => id.toUpperCase();
const strip = (value: UpdatePlan) => summarizeUpdate(value, nameOf, t);
const STRIP = 'statusDevices.update.strip';
const STATUS = 'statusDevices.update.status';

describe('the update row above the list', () => {
  it('stays away when there is nothing to update', () => {
    expect(strip(plan('none'))).toBeNull();
  });

  it.each([
    ['several computers can be updated', plan('ready', [row('mini', IDLE), row('win', IDLE)]), {
      name: `${STRIP}.ready(2)`, action: { kind: 'start', label: 'statusDevices.update.action.all' },
    }],
    ['one computer can be updated', plan('ready', [row('mini', IDLE)]), {
      action: { kind: 'start', label: 'statusDevices.update.action.update' },
    }],
    ['only this computer can be updated', plan('ready', [], { total: 1, self: selfDue }), {
      name: `${STRIP}.readySelf`, action: { kind: 'install-self', label: 'statusDevices.update.action.restart' },
    }],
    ['it is under way', plan('running', [row('mini', DONE), row('win', { kind: 'moving', step: 'relaunching' })]), {
      name: `${STRIP}.running(1,2)`, line: 'statusDevices.update.now.relaunching(WIN)', moving: true, progress: 0.5, action: null,
    }],
    ['one computer is under way', plan('running', [row('win', { kind: 'moving', step: 'downloading' })]), {
      name: `${STRIP}.runningOne`, progress: null,
    }],
    ['the rest is in use', plan('waiting', [row('mini', DONE), row('win', WAITING)]), {
      name: `${STRIP}.updated(1)`, line: `${STRIP}.busy(1)`, moving: false, progress: 0.5,
    }],
    ['the rest is in use and one failed', plan('waiting', [row('mini', DOWNLOAD_FAILED), row('win', WAITING)]), {
      name: `${STRIP}.waiting`, line: `${STRIP}.busyAndFailed(1,1)`,
    }],
    ['the first computer did not come back', plan('halted', [row('mini', LOST)]), {
      name: `${STRIP}.halted`, line: `${STRIP}.lost(MINI)`, tone: 'bad', action: null,
    }],
    ['some failed', plan('failed', [row('mini', DOWNLOAD_FAILED), row('win', LOST), row('pc', DONE)]), {
      name: `${STRIP}.failed(2)`, line: 'MINIcommonUi.listSeparatorWIN', tone: 'bad',
      action: { kind: 'retry', label: 'statusDevices.update.action.retryAll', ids: ['mini', 'win'] },
    }],
    ['only this computer is left', plan('last', [row('mini', DONE)], { total: 2, self: selfDue }), {
      name: `${STRIP}.last`, progress: 0.5, action: { kind: 'install-self', label: 'statusDevices.update.action.restartShort' },
    }],
    ['everything is done', plan('done', [row('mini', DONE)]), {
      name: `${STRIP}.done`, line: `${STRIP}.current(${LATEST})`, tone: 'good',
    }],
    ['everything within reach is done', plan('done', [row('mini', DONE)], { away: [row('win', { kind: 'queued' })] }), {
      name: `${STRIP}.doneSome(1)`, line: `${STRIP}.awayLater(1)`,
    }],
  ] as [string, UpdatePlan, Partial<UpdateSummary>][])('when %s', (_name, value, summary) => {
    expect(strip(value)).toMatchObject(summary);
  });

  it('names this computer while it installs, and says it is starting before anything moves', () => {
    const self = (state: 'downloading' | 'relaunching') => plan('running', [], { self: { ...selfDue, state } });
    expect(currentStepText(self('downloading'), nameOf, t)).toBe('statusDevices.update.now.self.downloading');
    expect(currentStepText(plan('running', [row('mini', { kind: 'queued' })]), nameOf, t)).toBe(`${STRIP}.starting`);
  });

  it('offers to look for a lost computer instead of trying again', () => {
    expect(retryLabel([row('mini', LOST)], t)).toBe('statusDevices.update.action.reconnect');
    expect(retryLabel([row('mini', DOWNLOAD_FAILED)], t)).toBe('commonUi.retry');
  });
});

describe('the status line of the update page', () => {
  it.each([
    ['ready', plan('ready', [row('mini', IDLE), row('win', IDLE)]), `readyTo(2,${LATEST})`],
    ['different versions', plan('ready', [row('mini', IDLE)], { target: null }), 'ready(1)'],
    ['only this computer', plan('ready', [], { total: 1, self: selfDue }), `readySelf(${LATEST})`],
    ['halted', plan('halted', [row('mini', LOST), row('win', { kind: 'queued' })], { away: [row('pc', { kind: 'queued' })] }), 'halted(2)'],
    ['failed after others were done', plan('failed', [row('mini', DONE), row('win', LOST)]), 'failedAfter(1,1)'],
    ['one computer done', plan('done', [row('mini', DONE)]), `doneOne(${LATEST})`],
    ['several done', plan('done', [row('mini', DONE), row('win', DONE)]), `doneTo(2,${LATEST})`],
    ['this computer updates itself later', plan('done', [row('mini', DONE)], { self: { ...selfDue, state: 'waiting' } }), 'selfLater'],
    ['still asking', plan('none', [], { checking: true }), 'checking'],
    ['all up to date', plan('none'), `latest(${LATEST})`],
    ['nothing known', plan('none', [], { latest: null }), 'unknown'],
    ['some cannot be updated from here', plan('none', [], { blocked: [{ id: 'nas', from: '0.1.150', block: 'service' }] }), 'rest'],
  ] as [string, UpdatePlan, string][])('%s', (_name, value, text) => {
    expect(describeUpdateStatus(value, t)).toBe(`${STATUS}.${text}`);
  });

  it('knows when only this computer is due', () => {
    expect(onlySelfIsDue(plan('ready', [], { total: 1, self: selfDue }))).toBe(true);
    expect(onlySelfIsDue(plan('ready', [row('mini', IDLE)], { total: 2, self: selfDue }))).toBe(false);
  });
});
