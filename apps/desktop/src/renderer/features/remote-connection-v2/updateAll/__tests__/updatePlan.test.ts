import { describe, expect, it } from 'vitest';
import type { AutoUpdateWindow } from '@cindy/device-link';
import type { CloudHostUpdateOperation, CloudHostUpdateStatusResult } from '../../../../../shared/cloudComputer';
import type { PeerUpdateEntry } from '../../peerAppUpdate';
import {
  buildUpdatePlan,
  isLostRow,
  summarizeAutoUpdate,
  updateTargets,
  type UpdatePlanDevice,
  type UpdatePlanInput,
} from '../updatePlan';
import {
  continueQueueWithoutLost,
  failQueueItem,
  finishQueueItem,
  patchQueueItem,
  skipQueueItems,
  startQueue,
  updateQueueTargetNow,
  type UpdateQueueState,
  type UpdateQueueTarget,
} from '../updateQueueState';
import { LATEST, OLD } from './fakeFleet';

const NOW = Date.parse('2026-12-25T08:00:00Z');
const UP_TO_DATE: PeerUpdateEntry = { kind: 'up-to-date', currentVersion: LATEST };

const device = (id: string, extra: Partial<UpdatePlanDevice> = {}): UpdatePlanDevice => ({
  id, online: true, version: OLD, block: null, silent: false, direct: true, busy: false, ...extra,
});
const available = (extra: Partial<Extract<PeerUpdateEntry, { kind: 'available' }>> = {}): PeerUpdateEntry => ({
  kind: 'available', currentVersion: OLD, targetVersion: LATEST, busy: false, ready: false, ...extra,
});
const cloudStatus = (extra: Partial<CloudHostUpdateStatusResult> = {}): CloudHostUpdateStatusResult => ({
  supported: true,
  available: true,
  reason: null,
  latest: { version: LATEST },
  operation: null,
  ...extra,
});
const downloading = (extra: { installing?: true } = {}): PeerUpdateEntry => ({
  kind: 'updating', phase: 'downloading', currentVersion: OLD, targetVersion: LATEST, ...extra,
});
const runningOperation: CloudHostUpdateOperation = {
  id: 'op', status: 'running', fromVersion: OLD, toVersion: LATEST, message: null, requestedAt: null, finishedAt: null,
};

function plan(input: Partial<Omit<UpdatePlanInput, 'entries' | 'cloud'>> & {
  entries?: Record<string, PeerUpdateEntry>;
  cloud?: Record<string, CloudHostUpdateStatusResult | null>;
}) {
  return buildUpdatePlan({
    devices: input.devices ?? [],
    selfVersion: input.selfVersion ?? LATEST,
    selfEntry: 'selfEntry' in input ? input.selfEntry : UP_TO_DATE,
    entries: new Map(Object.entries(input.entries ?? {})),
    cloud: new Map(Object.entries(input.cloud ?? {})),
    queue: input.queue ?? null,
  });
}

const target = (id: string, extra: Partial<UpdateQueueTarget> = {}): UpdateQueueTarget => ({
  id, from: OLD, to: LATEST, ...extra,
});
const queueOf = (
  ids: readonly string[],
  self: { from: string; to: string } | null = null,
): UpdateQueueState => startQueue(null, { targets: ids.map((id) => target(id)), self }, NOW);
const patched = (queue: UpdateQueueState, id: string, patch: Parameters<typeof patchQueueItem>[2]) =>
  patchQueueItem(queue, id, patch);

describe('update plan before an update starts', () => {
  const place = (extra: Partial<UpdatePlanDevice>, entry?: PeerUpdateEntry) => {
    const result = plan({ devices: [device('mini', extra)], entries: entry ? { mini: entry } : {} });
    if (result.rows[0]) return result.rows[0].state;
    if (result.away[0]) return 'away';
    if (result.blocked[0]) return result.blocked[0].block;
    return result.checking ? 'checking' : 'nothing';
  };

  it.each([
    ['an update is offered', {}, available(), { kind: 'idle' }],
    ['tasks are running there', {}, available({ busy: true, activeTaskCount: 2 }), { kind: 'waiting', waitingFor: 'tasks', tasks: 2 }],
    ['someone is sitting there', {}, available({ idleBlockedBy: 'person' }), { kind: 'waiting', waitingFor: 'person', tasks: 0 }],
    ['nobody has asked it yet', {}, undefined, 'checking'],
    ['it already runs the latest version', { version: LATEST }, UP_TO_DATE, 'nothing'],
    ['it was told to update', {}, downloading({ installing: true }), { kind: 'moving', step: 'downloading' }],
    ['an older one is downloading, maybe on its own', {}, downloading(), { kind: 'idle' }],
    ['an older one is downloading while tasks run there', { busy: true }, downloading(), { kind: 'waiting', waitingFor: 'tasks', tasks: 0 }],
    ['it is off and behind', { online: false }, undefined, 'away'],
    ['it is off and current', { online: false, version: LATEST }, undefined, 'nothing'],
    ['it does not answer', { silent: true }, available(), 'away'],
    ['the question failed', {}, { kind: 'unavailable' }, 'away'],
    ['it does not allow remote control', { block: 'peer-off' }, undefined, 'peer-off'],
    ['it took access back', { block: 'peer-revoked' }, undefined, 'peer-revoked'],
    ['control was turned off here', { block: 'control-off' }, undefined, 'control-off'],
    ['its identity was refused', { block: 'identity' }, undefined, 'identity'],
    ['blocked computers that are current stay out', { block: 'peer-off', version: LATEST }, undefined, 'nothing'],
    ['its installer needs a password there', {}, available({ policy: { unattendedInstallSupported: false } }), 'password'],
    ['it runs the background service', {}, { kind: 'unsupported', policy: { runtimeKind: 'host' } }, 'service'],
    ['it is too old to be updated remotely', {}, { kind: 'unsupported' }, 'unsupported'],
    ['an unsupported computer is current', { version: LATEST }, { kind: 'unsupported' }, 'nothing'],
  ] as [string, Partial<UpdatePlanDevice>, PeerUpdateEntry | undefined, unknown][])(
    '%s',
    (_name, extra, entry, expected) => {
      expect(place(extra, entry)).toEqual(expected);
    },
  );

  it.each([
    ['an image is offered', {}, cloudStatus(), { kind: 'idle' }],
    ['the host is busy', { busy: true }, cloudStatus(), { kind: 'waiting', waitingFor: 'tasks', tasks: 0 }],
    ['an update is already running', {}, cloudStatus({ operation: runningOperation }), { kind: 'moving', step: 'updating' }],
    ['it is current', { version: LATEST }, cloudStatus(), 'nothing'],
    ['it is switched off', { online: false }, cloudStatus({ available: false, reason: 'not_running' }), 'away'],
    ['its service is too old', {}, cloudStatus({ available: false, reason: 'host_outdated' }), 'cloud-outdated'],
  ] as [string, Partial<UpdatePlanDevice>, CloudHostUpdateStatusResult, unknown][])(
    'cloud host: %s',
    (_name, extra, status, expected) => {
      const result = plan({ devices: [device('cloud', { cloudId: 'c1', ...extra })], cloud: { c1: status } });
      const row = result.rows[0];
      expect(row ? row.state : result.away[0] ? 'away' : result.blocked[0]?.block ?? 'nothing').toEqual(expected);
    },
  );

  it.each([
    ['is left for later when others have a newer version', { mini: available() }, ['cloud']],
    ['is left out when nothing newer is known', {}, []],
  ] as [string, Record<string, PeerUpdateEntry>, string[]][])(
    'a cloud host whose status could not be read %s',
    (_name, entries, away) => {
      const result = plan({
        devices: [device('mini'), device('cloud', { cloudId: 'c1' })],
        selfEntry: undefined,
        entries,
        cloud: { c1: null },
      });
      expect(result.away.map((row) => row.id)).toEqual(away);
      expect(result.rows.map((row) => row.id)).not.toContain('cloud');
    },
  );

  it('waits for a cloud host that has not answered yet', () => {
    const result = plan({ devices: [device('cloud', { cloudId: 'c1' })] });
    expect(result).toMatchObject({ checking: true, phase: 'none', rows: [], away: [] });
  });

  it('offers this computer last and counts it', () => {
    const result = plan({
      devices: [device('mini'), device('studio')],
      entries: { mini: available(), studio: available() },
      selfVersion: OLD,
      selfEntry: available({ ready: true }),
    });
    expect(result).toMatchObject({ phase: 'ready', total: 3, done: 0, target: LATEST });
    expect(result.self).toMatchObject({ state: 'pending', downloaded: true, from: OLD, to: LATEST });
  });

  it('puts idle, direct and own computers before busy, relayed and cloud ones', () => {
    const result = plan({
      devices: [
        device('busy'),
        device('cloud', { cloudId: 'c1' }),
        device('relayed', { direct: false }),
        device('direct'),
      ],
      entries: { busy: available({ busy: true }), relayed: available(), direct: available() },
      cloud: { c1: cloudStatus() },
    });
    expect(result.rows.map((row) => row.id)).toEqual(['direct', 'relayed', 'cloud', 'busy']);
  });

  it('never measures a stable computer against a preview version', () => {
    const result = plan({
      devices: [device('stable', { online: false, version: '0.1.193' }), device('preview', { version: '0.1.194-beta.1' })],
      entries: {
        preview: available({ currentVersion: '0.1.194-beta.1', targetVersion: '0.1.194-beta.2' }),
      },
    });
    expect(result.away).toEqual([]);
    expect(result.rows.map((row) => row.id)).toEqual(['preview']);
    expect(result.latest).toBe('0.1.193');
  });

  it('does not name one target version when computers go to different ones', () => {
    const result = plan({
      devices: [device('mini'), device('beta')],
      entries: { mini: available(), beta: available({ targetVersion: '0.1.194-beta.2' }) },
    });
    expect(result.target).toBeNull();
  });
});

describe('targets of one update for all', () => {
  it('covers unreachable computers and those that can be allowed again, not the ones needing hands', () => {
    const result = plan({
      devices: [
        device('mini'),
        device('off', { online: false }),
        device('control-off', { block: 'control-off' }),
        device('identity', { block: 'identity' }),
        device('service'),
        device('password'),
      ],
      entries: {
        mini: available(),
        service: { kind: 'unsupported', policy: { runtimeKind: 'host' } },
        password: available({ policy: { unattendedInstallSupported: false } }),
      },
    });
    expect(updateTargets(result)).toEqual([
      { id: 'mini', from: OLD, to: LATEST },
      { id: 'off', from: OLD, to: LATEST },
      { id: 'control-off', from: OLD, to: null },
    ]);
  });
});

describe('targets after single updates', () => {
  it('takes up what is moving and tries a failed computer again after the others', () => {
    const single = (id: string, state: UpdateQueueState | null) => updateQueueTargetNow(state, target(id), {}, NOW);
    const queue = failQueueItem(
      patched(single('win', single('mini', null)), 'win', { step: 'downloading' }),
      'mini',
      'download',
      NOW,
    );
    const result = plan({
      devices: [device('mini'), device('win'), device('studio')],
      entries: { mini: available(), win: downloading({ installing: true }), studio: available() },
      queue,
    });
    expect(result).toMatchObject({ phase: 'ready', on: false, total: 2 });
    expect(updateTargets(result).map(({ id }) => id)).toEqual(['win', 'studio', 'mini']);
  });

  it('keeps an update asked for right now visible when the computer takes access back', () => {
    const queue = updateQueueTargetNow(null, target('mini'), {}, NOW);
    const result = plan({ devices: [device('mini', { block: 'peer-revoked' })], entries: { mini: available() }, queue });
    expect(result.rows.map((row) => row.state)).toEqual([{ kind: 'queued' }]);
    expect(result.blocked).toEqual([]);
  });
});

describe('update plan while an update runs', () => {
  const devices = [device('mini'), device('studio'), device('win')];
  const entries = { mini: available(), studio: available(), win: available() };
  const phaseOf = (queue: UpdateQueueState | null, input: Parameters<typeof plan>[0] = {}) =>
    plan({ devices, entries, queue, ...input }).phase;
  const allDone = (queue: UpdateQueueState) =>
    ['mini', 'studio', 'win'].reduce((state, id) => finishQueueItem(state, id, LATEST, NOW)!, queue);
  const current = {
    devices: devices.map((item) => ({ ...item, version: LATEST })),
    entries: { mini: UP_TO_DATE, studio: UP_TO_DATE, win: UP_TO_DATE },
  };

  it('is running while something moves or is about to', () => {
    const queue = queueOf(['mini', 'studio', 'win']);
    expect(phaseOf(queue)).toBe('running');
    expect(phaseOf(patched(queue, 'mini', { step: 'downloading' }))).toBe('running');
  });

  it('is waiting once only busy computers are left', () => {
    const queue = ['mini', 'studio', 'win'].reduce(
      (state, id) => patched(state, id, { step: 'waiting', waitingFor: 'tasks', tasks: 1 }),
      queueOf(['mini', 'studio', 'win']),
    );
    expect(phaseOf(queue)).toBe('waiting');
  });

  it('stays in progress while a computer that took the request is gone for a moment', () => {
    const queue = ['studio', 'win'].reduce(
      (state, id) => finishQueueItem(state, id, LATEST, NOW)!,
      patched(queueOf(['mini', 'studio', 'win']), 'mini', { step: 'reconnecting', onTarget: true }),
    );
    const gone = devices.map((item) => (item.id === 'mini' ? { ...item, online: false } : { ...item, version: LATEST }));
    const result = plan({ devices: gone, entries: { studio: UP_TO_DATE, win: UP_TO_DATE }, queue });
    expect(result).toMatchObject({ phase: 'running', away: [], done: 2, total: 3 });
    expect(result.rows.find((row) => row.id === 'mini')?.state).toEqual({
      kind: 'moving', step: 'reconnecting', expected: true,
    });
  });

  it('halts when the first computer does not come back, and goes on when it is skipped', () => {
    const lost = patched(queueOf(['mini', 'studio']), 'mini', { step: 'failed', reason: 'lost' });
    const result = plan({ devices, entries, queue: lost });
    expect(result.phase).toBe('halted');
    expect(isLostRow(result.rows[0]!)).toBe(true);
    expect(phaseOf(continueQueueWithoutLost(lost))).toBe('running');
  });

  it('reports failures only after everything else has ended', () => {
    let queue = patched(queueOf(['mini', 'studio']), 'mini', { step: 'failed', reason: 'download' });
    expect(phaseOf(queue)).toBe('running');
    queue = finishQueueItem(queue, 'studio', LATEST, NOW)!;
    expect(plan({ devices: [device('mini'), device('studio', { version: LATEST })], entries: { mini: available(), studio: UP_TO_DATE }, queue }))
      .toMatchObject({ phase: 'failed', done: 1, total: 2 });
  });

  it('asks nothing about going on when the lost computer was the last one', () => {
    const queue = patched(queueOf(['mini']), 'mini', { step: 'failed', reason: 'lost' });
    expect(phaseOf(queue, { devices: devices.slice(0, 1) })).toBe('failed');
    const withSelf = patched(queueOf(['mini'], { from: OLD, to: LATEST }), 'mini', { step: 'failed', reason: 'lost' });
    expect(phaseOf(withSelf, { devices: devices.slice(0, 1), selfVersion: OLD, selfEntry: available() })).toBe('halted');
  });

  it('reports a failed single update although no update for all runs', () => {
    const queue = patched(updateQueueTargetNow(null, target('mini'), {}, NOW), 'mini', { step: 'failed', reason: 'download' });
    expect(plan({ devices: devices.slice(0, 1), entries, queue })).toMatchObject({ phase: 'failed', on: false });
    expect(phaseOf(queue)).toBe('ready');
  });

  it('ends with this computer, then with everything', () => {
    const queue = allDone(queueOf(['mini', 'studio', 'win'], { from: OLD, to: LATEST }));
    const pending = plan({ ...current, queue, selfVersion: OLD, selfEntry: available({ ready: true }) });
    expect(pending).toMatchObject({ phase: 'last', done: 3, total: 4 });
    const finished = plan({ ...current, queue: { ...queue, self: { ...queue.self!, done: true } } });
    expect(finished).toMatchObject({ phase: 'done', done: 4, total: 4 });
    expect(finished.self).toMatchObject({ state: 'done', from: OLD, to: LATEST });
  });

  it('keeps unreachable computers in the queue without holding the rest up', () => {
    const queue = finishQueueItem(queueOf(['mini', 'studio']), 'mini', LATEST, NOW)!;
    const result = plan({
      devices: [device('mini', { version: LATEST }), device('studio', { online: false })],
      entries: { mini: UP_TO_DATE },
      queue,
    });
    expect(result.phase).toBe('done');
    expect(result.away.map((row) => row.id)).toEqual(['studio']);
  });

  it('lists skipped computers apart and leaves them out of the count', () => {
    const queue = skipQueueItems(queueOf(['mini', 'studio']), ['studio'], NOW);
    const result = plan({ devices: devices.slice(0, 2), entries, queue });
    expect(result.rows.map((row) => row.id)).toEqual(['mini']);
    expect(result.skipped.map((row) => row.id)).toEqual(['studio']);
    expect(result.total).toBe(1);
  });

  it('moves a computer that takes access back to the ones needing hands', () => {
    const result = plan({
      devices: [device('mini', { block: 'peer-revoked' }), device('studio')],
      entries,
      queue: queueOf(['mini', 'studio']),
    });
    expect(result.blocked).toEqual([{ id: 'mini', from: OLD, block: 'peer-revoked' }]);
    expect(result.rows.map((row) => row.id)).toEqual(['studio']);
  });

  it('keeps showing one finished single update without turning the whole queue on', () => {
    const result = plan({ devices: [device('mini')], entries: { mini: available() }, queue: null });
    expect(result).toMatchObject({ phase: 'ready', on: false });
  });
});

describe('automatic updates of all computers', () => {
  const policy = (on: boolean, window: AutoUpdateWindow | null = null) => available({
    policy: { canManageAutoUpdate: true, autoRelaunchOnIdle: on, autoUpdateWindow: window },
  });

  it('counts only computers whose setting can be changed from here', () => {
    const entries = new Map<string, PeerUpdateEntry>([
      ['mini', policy(true)],
      ['studio', policy(false)],
      ['old', available()],
      ['locked', available({ policy: { canManageAutoUpdate: false, autoRelaunchOnIdle: true } })],
    ]);
    expect(summarizeAutoUpdate(entries, ['mini', 'studio', 'old', 'locked', 'gone'])).toEqual({
      ids: ['mini', 'studio'], on: 1, window: null,
    });
  });

  it('says when the time ranges differ', () => {
    const entries = new Map<string, PeerUpdateEntry>([
      ['mini', policy(true, { startHour: 1, durationHours: 4 })],
      ['studio', policy(true)],
    ]);
    expect(summarizeAutoUpdate(entries, ['mini', 'studio']).window).toBeUndefined();
    expect(summarizeAutoUpdate(entries, ['mini']).window).toEqual({ startHour: 1, durationHours: 4 });
  });
});
