import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_BUSY_RETRY_MS,
  IDLE_SECONDS,
  IDLE_SECONDS_BEFORE_DOWNLOAD,
  RECONNECT_TIMEOUT_MS,
  REQUESTED_RETURN_MS,
  RETURN_TIMEOUT_MS,
  TARGET_WAIT_POLL_MS,
  WAIT_POLL_MS,
} from '../updateQueueRunner';
import {
  continueQueueWithoutLost,
  failQueueItem,
  isQueueHalted,
  retryQueueItems,
  skipQueueItems,
  startQueue,
  stopQueue,
  UPDATE_NOW_VALID_MS,
  updateQueueTargetNow,
  type UpdateQueueTarget,
} from '../updateQueueState';
import {
  computer,
  createFleet,
  FAKE_DOWNLOAD_MS,
  FAKE_RESTART_MS,
  LATEST,
  NEWER,
  OLD,
  type FakeComputer,
} from './fakeFleet';

const FULL_UPDATE_MS = FAKE_DOWNLOAD_MS + FAKE_RESTART_MS + 10_000;
const target = (id: string, extra: Partial<UpdateQueueTarget> = {}): UpdateQueueTarget => ({
  id, from: OLD, to: LATEST, ...extra,
});

describe('update queue runner', () => {
  let fleet: ReturnType<typeof createFleet>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-25T08:00:00Z'));
  });

  afterEach(() => {
    fleet.dispose();
    vi.useRealTimers();
  });

  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  function updateAll(computers: FakeComputer[], self: { from: string; to: string } | null = null) {
    fleet = createFleet(computers);
    fleet.apply((state) => startQueue(state, {
      targets: computers.map((item) => target(item.id, item.cloudId ? { cloudId: item.cloudId } : {})),
      self,
    }, Date.now()));
  }

  it('updates one computer first and the rest together once it is back', async () => {
    updateAll([computer('mini'), computer('studio'), computer('win')]);
    await pass(5_000);
    expect(fleet.installs()).toEqual(['when-idle mini']);
    expect(fleet.steps()).toMatchObject({ mini: 'downloading', studio: 'queued', win: 'queued' });

    await pass(FULL_UPDATE_MS);
    expect(fleet.item('mini')).toMatchObject({ step: 'done', from: OLD, to: LATEST });
    expect(fleet.state()?.proven).toEqual([LATEST]);
    expect(fleet.installs()).toEqual(['when-idle mini', 'when-idle studio', 'when-idle win']);

    await pass(FULL_UPDATE_MS);
    expect(fleet.steps()).toEqual({ mini: 'done', studio: 'done', win: 'done' });
  });

  it('keeps to the announced order even when a later computer answers first', async () => {
    updateAll([computer('mini', { silent: true }), computer('studio')]);
    await pass(1_000);
    expect(fleet.installs()).toEqual(['when-idle studio']);
    fleet.dispose();

    const slow = computer('mini');
    updateAll([slow, computer('studio')]);
    await pass(1_000);
    expect(fleet.installs()).toEqual(['when-idle mini']);
  });

  it('picks an idle computer for the first try and leaves the ones in use alone', async () => {
    updateAll([computer('studio', { blockedBy: 'tasks', tasks: 2 }), computer('mini')]);
    await pass(5_000);
    expect(fleet.installs()).toEqual(['when-idle mini']);
    expect(fleet.item('studio')).toMatchObject({ step: 'waiting', waitingFor: 'tasks', tasks: 2 });
    expect(fleet.item('studio')).not.toHaveProperty('onTarget');
  });

  it('lets a computer in use wait for itself once the first one is back', async () => {
    updateAll([computer('mini'), computer('studio', { blockedBy: 'person' })]);
    await pass(5_000 + FULL_UPDATE_MS);
    expect(fleet.item('studio')).toMatchObject({ step: 'waiting', waitingFor: 'person', onTarget: true });
    expect(fleet.find('studio').waiting).toBe(true);

    const asked = fleet.requests.length;
    await pass(TARGET_WAIT_POLL_MS - 1_000);
    expect(fleet.requests.length - asked).toBeLessThanOrEqual(1);

    fleet.becomeIdle('studio');
    await pass(FULL_UPDATE_MS);
    expect(fleet.steps()).toEqual({ mini: 'done', studio: 'done' });
    expect(fleet.installs().filter((entry) => entry.endsWith('studio'))).toEqual(['when-idle studio']);
  });

  it('hands the wait over again after the computer restarted on its own', async () => {
    updateAll([computer('mini'), computer('studio', { blockedBy: 'person' })]);
    await pass(5_000 + FULL_UPDATE_MS);
    fleet.find('studio').waiting = false;
    fleet.setOnline('studio', false);
    expect(fleet.item('studio')).toMatchObject({ step: 'reconnecting', onTarget: true });
    fleet.setOnline('studio', true);
    await pass(1_000);
    expect(fleet.find('studio').waiting).toBe(true);
    expect(fleet.item('studio')).toMatchObject({ step: 'waiting', onTarget: true });
  });

  it('expects a computer back that installs on its own between two looks at it', async () => {
    updateAll([computer('mini'), computer('studio', { blockedBy: 'person' })]);
    await pass(5_000 + FULL_UPDATE_MS);
    expect(fleet.item('studio')).toMatchObject({ step: 'waiting', onTarget: true });
    fleet.becomeIdle('studio');
    await pass(FAKE_DOWNLOAD_MS);
    expect(fleet.find('studio').online).toBe(false);
    expect(fleet.item('studio')).toMatchObject({ step: 'reconnecting', onTarget: true });
    expect(fleet.item('studio')).not.toHaveProperty('waitingFor');
    await pass(FAKE_RESTART_MS);
    expect(fleet.steps()).toEqual({ mini: 'done', studio: 'done' });
  });

  it('goes on without a sleeping computer and never calls it broken', async () => {
    updateAll([computer('mini'), computer('studio', { blockedBy: 'person' })]);
    await pass(5_000 + FULL_UPDATE_MS);
    fleet.setOnline('studio', false);
    await pass(REQUESTED_RETURN_MS - 1_000);
    expect(fleet.item('studio')?.step).toBe('reconnecting');
    await pass(2_000);
    expect(fleet.item('studio')).toMatchObject({ step: 'queued', onTarget: true });
    expect(isQueueHalted(fleet.state()!)).toBe(false);

    await pass(8 * 60 * 60_000);
    fleet.setOnline('studio', true);
    await pass(1_000);
    expect(fleet.item('studio')).toMatchObject({ step: 'waiting', waitingFor: 'person', onTarget: true });
  });

  it('watches older computers itself and never sends them the idle request', async () => {
    updateAll([
      computer('mini'),
      computer('old-busy', { waitsItself: false, tasks: 1 }),
      computer('old-used', { waitsItself: false, idleSeconds: 30 }),
      computer('old-blind', { waitsItself: false, idleSeconds: null }),
    ]);
    await pass(5_000 + FULL_UPDATE_MS);
    expect(fleet.steps()).toEqual({ mini: 'done', 'old-busy': 'tasks', 'old-used': 'person', 'old-blind': 'unknown' });

    fleet.find('old-busy').tasks = 0;
    fleet.find('old-used').idleSeconds = IDLE_SECONDS_BEFORE_DOWNLOAD;
    await pass(WAIT_POLL_MS + FULL_UPDATE_MS);
    expect(fleet.steps()).toEqual({ mini: 'done', 'old-busy': 'done', 'old-used': 'done', 'old-blind': 'unknown' });
    expect(fleet.requests.filter((entry) => entry.startsWith('when-idle old'))).toEqual([]);
  });

  it('leaves an older computer alone while someone looks at it from elsewhere', async () => {
    updateAll([computer('old', { waitsItself: false, viewed: true, downloads: 'done' })]);
    await pass(10 * 60_000);
    expect(fleet.item('old')).toMatchObject({ step: 'waiting', waitingFor: 'remote' });
    fleet.find('old').viewed = null;
    await pass(WAIT_POLL_MS);
    expect(fleet.item('old')).toMatchObject({ step: 'waiting', waitingFor: 'unknown' });
    expect(fleet.installs()).toEqual([]);
    fleet.find('old').viewed = false;
    await pass(WAIT_POLL_MS);
    expect(fleet.installs()).toEqual(['install old']);
  });

  it('wants an older computer idle for longer when it would first have to download', async () => {
    const seconds = IDLE_SECONDS;
    updateAll([
      computer('empty', { waitsItself: false, idleSeconds: seconds }),
      computer('loaded', { waitsItself: false, idleSeconds: seconds, downloads: 'done' }),
    ]);
    await pass(5_000);
    expect(fleet.installs()).toEqual(['install loaded']);
    expect(fleet.item('empty')).toMatchObject({ step: 'waiting', waitingFor: 'person' });
    fleet.find('empty').idleSeconds = IDLE_SECONDS_BEFORE_DOWNLOAD;
    await pass(WAIT_POLL_MS + FULL_UPDATE_MS);
    expect(fleet.installs()).toEqual(['install loaded', 'install empty']);
  });

  it('lets an older computer finish the download that it started itself', async () => {
    updateAll([computer('old', { waitsItself: false, downloads: 'on-its-own' }), computer('mini')]);
    await pass(5_000);
    expect(fleet.item('old')?.step).toBe('queued');
    expect(fleet.installs()).toEqual(['when-idle mini']);
    await pass(FULL_UPDATE_MS);
    fleet.find('old').downloads = 'done';
    await pass(WAIT_POLL_MS + FULL_UPDATE_MS);
    expect(fleet.steps()).toEqual({ old: 'done', mini: 'done' });
  });

  it('tries again when an older computer was only busy with a download of its own', async () => {
    updateAll([computer('old', { waitsItself: false, downloads: 'done' })]);
    vi.spyOn(fleet.ports, 'install').mockImplementationOnce(async () => {
      fleet.find('old').downloads = 'on-its-own';
      return { ok: false, code: 'PEER_APP_UPDATE_BUSY' };
    });
    await pass(5_000);
    expect(fleet.item('old')?.step).toBe('downloading');
    fleet.find('old').downloads = 'done';
    await pass(FULL_UPDATE_MS);
    expect(fleet.item('old')?.step).toBe('done');
    expect(fleet.installs()).toEqual(['install old']);
  });

  it('hands over to a computer that is already downloading on its own', async () => {
    updateAll([computer('mini', { downloads: 'on-its-own' }), computer('studio', { downloads: 'on-its-own', blockedBy: 'person' })]);
    await pass(5_000 + FULL_UPDATE_MS);
    expect(fleet.item('mini')?.step).toBe('done');
    expect(fleet.item('studio')).toMatchObject({ step: 'waiting', waitingFor: 'person', onTarget: true });
    fleet.find('studio').downloads = 'done';
    fleet.becomeIdle('studio');
    await pass(TARGET_WAIT_POLL_MS + FULL_UPDATE_MS);
    expect(fleet.steps()).toEqual({ mini: 'done', studio: 'done' });
  });

  it('keeps following an older computer through a short network gap', async () => {
    updateAll([computer('old', { waitsItself: false })]);
    await pass(5_000);
    expect(fleet.item('old')?.step).toBe('downloading');
    fleet.setOnline('old', false);
    expect(fleet.item('old')?.step).toBe('relaunching');
    fleet.setOnline('old', true);
    await pass(1_000);
    expect(fleet.item('old')?.step).toBe('downloading');
    await pass(FULL_UPDATE_MS);
    expect(fleet.item('old')?.step).toBe('done');
    expect(fleet.installs()).toEqual(['install old']);
  });

  it('takes the first request back when that computer gets busy, and tries another one', async () => {
    updateAll([computer('mini', { blockedByWhenAsked: 'person' }), computer('studio'), computer('win')]);
    await pass(5_000);
    expect(fleet.installs()).toEqual(['when-idle mini', 'when-idle studio']);
    expect(fleet.find('mini').waiting).toBe(false);
    expect(fleet.item('mini')).toMatchObject({ step: 'waiting', waitingFor: 'person' });
    expect(fleet.item('mini')).not.toHaveProperty('asked');
    await pass(FULL_UPDATE_MS);
    expect(fleet.item('mini')).toMatchObject({ step: 'waiting', onTarget: true, asked: true });
    expect(fleet.steps()).toMatchObject({ studio: 'done', win: 'downloading' });
  });

  it('holds everyone back until a request that could not be taken back is settled', async () => {
    updateAll([computer('mini', { blockedByWhenAsked: 'person', loses: 'answer' }), computer('studio')]);
    await pass(1_000);
    fleet.find('mini').loses = 'request';
    await pass(3_000);
    expect(fleet.requests).toContain('cancel mini');
    expect(fleet.find('mini').waiting).toBe(true);
    expect(fleet.item('mini')).toMatchObject({ step: 'waiting', onTarget: true, asked: true });
    expect(fleet.installs()).toEqual(['when-idle mini']);
    await pass(10_000);
    expect(fleet.find('mini').waiting).toBe(false);
    expect(fleet.installs()).toEqual(['when-idle mini', 'when-idle studio']);
  });

  it('follows the first computer when it is too late to take its request back', async () => {
    updateAll([computer('mini', { blockedByWhenAsked: 'person' }), computer('studio')]);
    vi.spyOn(fleet.ports, 'cancelIdleInstall').mockImplementationOnce((id) => {
      fleet.becomeIdle(id);
      return fleet.ports.status(id);
    });
    await pass(5_000);
    expect(fleet.item('mini')?.step).toBe('downloading');
    expect(fleet.installs()).toEqual(['when-idle mini']);
    await pass(FULL_UPDATE_MS);
    expect(fleet.state()?.proven).toEqual([LATEST]);
    expect(fleet.installs()).toEqual(['when-idle mini', 'when-idle studio']);
  });

  it('tries a version that comes out in the meantime on one computer first again', async () => {
    updateAll([
      computer('mini'),
      computer('studio', { latest: NEWER }),
      computer('win', { latest: NEWER, blockedBy: 'person' }),
      computer('air', { latest: NEWER }),
    ]);
    await pass(5_000 + FULL_UPDATE_MS);
    expect(fleet.item('mini')?.step).toBe('done');
    expect(fleet.installs()).toEqual(['when-idle mini', 'when-idle studio']);
    expect(fleet.item('win')).toMatchObject({ step: 'waiting', to: NEWER });
    expect(fleet.item('win')).not.toHaveProperty('onTarget');
    await pass(FULL_UPDATE_MS);
    expect(fleet.state()?.proven).toEqual([LATEST, NEWER]);
    expect(fleet.item('win')).toMatchObject({ onTarget: true });
    expect(fleet.installs().slice(2)).toEqual(['when-idle win', 'when-idle air']);
  });

  it('respects that someone called the update off at the computer', async () => {
    updateAll([computer('mini'), computer('studio', { blockedBy: 'person' })]);
    await pass(5_000 + FULL_UPDATE_MS);
    expect(fleet.find('studio').waiting).toBe(true);
    fleet.callOff('studio');
    await pass(TARGET_WAIT_POLL_MS);
    expect(fleet.item('studio')).toBeNull();
    expect(fleet.state()).toMatchObject({ skipped: ['studio'], cancels: {} });
    fleet.becomeIdle('studio');
    await pass(60 * 60_000);
    expect(fleet.installs()).toEqual(['when-idle mini', 'when-idle studio']);

    fleet.apply((state) => startQueue(state, { targets: [target('studio')], self: null }, Date.now()));
    await pass(5_000 + FULL_UPDATE_MS);
    expect(fleet.item('studio')?.step).toBe('done');
  });

  it('adds its own request to one from another computer only after the first try worked', async () => {
    updateAll([
      computer('studio', { blockedBy: 'person', askedByOthers: true }),
      computer('mini'),
    ]);
    await pass(5_000);
    expect(fleet.item('studio')).toMatchObject({ step: 'waiting', waitingFor: 'person', onTarget: true });
    expect(fleet.installs()).toEqual(['when-idle mini']);
    expect(fleet.requests).not.toContain('cancel studio');
    await pass(FULL_UPDATE_MS);
    expect(fleet.find('studio').waiting).toBe(true);
    expect(fleet.item('studio')).toMatchObject({ onTarget: true, asked: true });
  });

  it('takes back a request even when the computer never confirmed it', async () => {
    updateAll([computer('studio', { blockedByWhenAsked: 'person', loses: 'answer' })]);
    await pass(1_000);
    expect(fleet.find('studio').waiting).toBe(true);
    expect(fleet.item('studio')).not.toHaveProperty('onTarget');
    fleet.apply((state) => stopQueue(state!, Date.now()));
    await pass(5_000);
    expect(fleet.requests).toContain('cancel studio');
    expect(fleet.find('studio').waiting).toBe(false);
    expect(fleet.state()).toBeNull();
  });

  it('leaves a request in place that is wanted again before it could be taken back', async () => {
    fleet = createFleet([computer('studio', { blockedBy: 'person', waiting: true })]);
    fleet.apply((state) => ({
      ...startQueue(state, { targets: [target('studio')], self: null }, Date.now()),
      proven: [LATEST],
      cancels: { studio: Date.now() },
    }));
    await pass(60_000);
    expect(fleet.requests).not.toContain('cancel studio');
    expect(fleet.item('studio')).toMatchObject({ step: 'waiting', onTarget: true, asked: true });
    fleet.becomeIdle('studio');
    await pass(FULL_UPDATE_MS);
    expect(fleet.state()).toMatchObject({ items: [{ step: 'done' }], cancels: {} });
  });

  it('takes an earlier request back when its version has not worked anywhere yet', async () => {
    fleet = createFleet([computer('studio', { blockedBy: 'person', waiting: true })]);
    fleet.apply((state) => ({
      ...startQueue(state, { targets: [target('studio')], self: null }, Date.now()),
      cancels: { studio: Date.now() },
    }));
    await pass(5_000);
    expect(fleet.find('studio').waiting).toBe(false);
    expect(fleet.item('studio')).toMatchObject({ step: 'waiting', waitingFor: 'person' });
    expect(fleet.item('studio')).not.toHaveProperty('asked');
    expect(fleet.state()?.cancels).toEqual({});
  });

  it('finishes taking a request back before it asks the same computer again', async () => {
    fleet = createFleet([computer('studio', { blockedBy: 'person', waiting: true })]);
    vi.spyOn(fleet.ports, 'cancelIdleInstall').mockImplementationOnce(async (id) => {
      await new Promise((resolve) => { setTimeout(resolve, 10_000); });
      fleet.find(id).waiting = false;
      return fleet.ports.status(id);
    });
    fleet.apply((state) => ({
      ...startQueue(state, { targets: [], self: null }, Date.now()),
      on: false,
      cancels: { studio: Date.now() },
    }));
    await pass(1_000);
    fleet.apply((state) => ({
      ...startQueue(state, { targets: [target('studio')], self: null }, Date.now()),
      proven: [LATEST],
    }));
    await pass(5_000);
    expect(fleet.installs()).toEqual([]);
    await pass(10_000);
    expect(fleet.installs()).toEqual(['when-idle studio']);
    expect(fleet.find('studio').waiting).toBe(true);
    expect(fleet.item('studio')).toMatchObject({ step: 'waiting', onTarget: true, asked: true });
  });

  it('keeps trying to take a request back until the computer answers', async () => {
    updateAll([computer('mini'), computer('studio', { blockedBy: 'person' })]);
    await pass(5_000 + FULL_UPDATE_MS);
    fleet.find('studio').silent = true;
    fleet.apply((state) => skipQueueItems(state!, ['studio'], Date.now()));
    await pass(60_000);
    expect(fleet.find('studio').waiting).toBe(true);
    expect(fleet.state()?.cancels).toHaveProperty('studio');
    fleet.find('studio').silent = false;
    await pass(5 * 60_000);
    expect(fleet.find('studio').waiting).toBe(false);
    expect(fleet.state()?.cancels).toEqual({});
  });

  it('stops when the first computer does not come back and continues once it does', async () => {
    updateAll([computer('mini', { outcome: 'lost' }), computer('studio')]);
    await pass(5_000 + FULL_UPDATE_MS);
    expect(fleet.item('mini')?.step).toBe('relaunching');
    await pass(RETURN_TIMEOUT_MS);
    expect(fleet.item('mini')).toMatchObject({ step: 'failed', reason: 'lost' });
    expect(isQueueHalted(fleet.state()!)).toBe(true);
    await pass(10 * 60_000);
    expect(fleet.installs()).toEqual(['when-idle mini']);

    const mini = fleet.find('mini');
    Object.assign(mini, { version: LATEST, installing: null });
    fleet.setOnline('mini', true);
    await pass(1_000);
    expect(fleet.item('mini')?.step).toBe('done');
    expect(fleet.installs()).toEqual(['when-idle mini', 'when-idle studio']);
  });

  it('tries one more alone after skipping the computer that did not come back', async () => {
    updateAll([computer('mini', { outcome: 'lost' }), computer('studio'), computer('win')]);
    await pass(5_000 + FULL_UPDATE_MS + RETURN_TIMEOUT_MS);
    fleet.apply((state) => continueQueueWithoutLost(state!));
    await pass(5_000);
    expect(isQueueHalted(fleet.state()!)).toBe(false);
    expect(fleet.installs()).toEqual(['when-idle mini', 'when-idle studio']);
    await pass(FULL_UPDATE_MS);
    expect(fleet.installs()).toEqual(['when-idle mini', 'when-idle studio', 'when-idle win']);
  });

  it('looks for a lost computer again on request and says so when it is still gone', async () => {
    updateAll([computer('mini', { outcome: 'lost' })]);
    await pass(5_000 + FULL_UPDATE_MS + RETURN_TIMEOUT_MS);
    fleet.apply((state) => retryQueueItems(state!, ['mini'], Date.now()));
    await pass(1_000);
    expect(fleet.item('mini')?.step).toBe('reconnecting');
    await pass(RECONNECT_TIMEOUT_MS);
    expect(fleet.item('mini')).toMatchObject({ step: 'failed', reason: 'lost' });
  });

  it('reports an interrupted download and tries the next computer', async () => {
    updateAll([computer('mini', { outcome: 'download-failed' }), computer('studio')]);
    await pass(5_000 + FAKE_DOWNLOAD_MS + 5_000);
    expect(fleet.item('mini')).toMatchObject({ step: 'failed', reason: 'download' });
    expect(fleet.installs()).toEqual(['when-idle mini', 'when-idle studio']);

    fleet.find('mini').outcome = 'updated';
    await pass(FULL_UPDATE_MS);
    fleet.apply((state) => retryQueueItems(state!, ['mini'], Date.now()));
    await pass(FULL_UPDATE_MS);
    expect(fleet.steps()).toEqual({ mini: 'done', studio: 'done' });
  });

  it('notices a computer that restarted without the new version', async () => {
    updateAll([computer('mini', { outcome: 'same-version' })]);
    await pass(5_000 + FULL_UPDATE_MS);
    expect(fleet.item('mini')).toMatchObject({ step: 'failed', reason: 'same' });
  });

  it('does not take the next download of an older computer that kept its version for progress', async () => {
    updateAll([computer('old', { waitsItself: false, outcome: 'same-version' })]);
    await pass(5_000 + FAKE_DOWNLOAD_MS);
    fleet.find('old').downloads = 'on-its-own';
    await pass(FAKE_RESTART_MS + 10_000);
    fleet.find('old').downloads = 'done';
    await pass(60 * 60_000);
    expect(fleet.item('old')).toMatchObject({ step: 'failed', reason: 'same' });
    expect(fleet.installs()).toEqual(['install old']);
  });

  it('updates offline computers when they come back', async () => {
    updateAll([computer('mini'), computer('office', { online: false })]);
    await pass(5_000 + FULL_UPDATE_MS);
    expect(fleet.steps()).toEqual({ mini: 'done', office: 'queued' });
    await pass(3 * 24 * 60 * 60_000);
    fleet.setOnline('office', true);
    await pass(1_000);
    expect(fleet.installs()).toEqual(['when-idle mini', 'when-idle office']);
    await pass(FULL_UPDATE_MS);
    expect(fleet.item('office')?.step).toBe('done');
  });

  it('waits for permission before touching a computer that does not allow control', async () => {
    updateAll([computer('mini'), computer('thinkpad', { controllable: false })]);
    await pass(5_000 + FULL_UPDATE_MS);
    expect(fleet.requests.filter((entry) => entry.endsWith('thinkpad'))).toEqual([]);
    fleet.find('thinkpad').controllable = true;
    fleet.changed();
    await pass(FULL_UPDATE_MS);
    expect(fleet.item('thinkpad')?.step).toBe('done');
  });

  it('stops: keeps what is moving, takes the waits back and reaches offline computers later', async () => {
    updateAll([
      computer('mini'),
      computer('studio', { blockedBy: 'tasks', tasks: 1 }),
      computer('win', { blockedBy: 'person' }),
      computer('slow', { blockedBy: 'person' }),
    ]);
    await pass(5_000 + FULL_UPDATE_MS);
    expect(['studio', 'win', 'slow'].map((id) => fleet.find(id).waiting)).toEqual([true, true, true]);
    fleet.setOnline('win', false);
    fleet.apply((state) => updateQueueTargetNow(state, target('slow'), {}, Date.now()));
    await pass(1_000);
    fleet.apply((state) => stopQueue(state!, Date.now()));
    await pass(1_000);
    expect(fleet.requests.filter((entry) => entry.startsWith('cancel'))).toEqual(['cancel studio']);
    expect(fleet.find('studio').waiting).toBe(false);
    expect(fleet.steps()).toEqual({ slow: 'downloading' });

    fleet.setOnline('win', true);
    await pass(1_000);
    expect(fleet.find('win').waiting).toBe(false);
    await pass(FULL_UPDATE_MS);
    expect(fleet.state()).toBeNull();
    expect(fleet.updated).toHaveBeenLastCalledWith('slow', LATEST);
  });

  it('installs at once when asked to, without waiting for its turn or for the computer to be idle', async () => {
    updateAll([computer('mini'), computer('studio', { blockedBy: 'tasks', tasks: 2 })]);
    await pass(5_000);
    fleet.apply((state) => updateQueueTargetNow(state, target('studio'), { force: true }, Date.now()));
    await pass(1_000);
    expect(fleet.installs()).toEqual(['when-idle mini', 'install studio']);
  });

  it('reacts at once when someone asks during a look at the computer', async () => {
    updateAll([computer('old', { waitsItself: false, idleSeconds: 30, downloads: 'done' })]);
    fleet.watch(true);
    const look = vi.spyOn(fleet.ports, 'idleSeconds').mockImplementationOnce(async () => {
      fleet.apply((state) => updateQueueTargetNow(state, target('old'), {}, Date.now()));
      return 30;
    });
    await pass(1_000);
    expect(look).toHaveBeenCalled();
    expect(fleet.installs()).toEqual(['install old']);
  });

  it('restarts a computer right away that is still downloading what it would install once idle', async () => {
    fleet = createFleet([computer('mini', { installing: 'downloading' })]);
    fleet.apply((state) => updateQueueTargetNow(state, target('mini'), {}, Date.now()));
    await pass(1_000);
    expect(fleet.installs()).toEqual(['install mini']);
    expect(fleet.item('mini')?.step).toBe('downloading');
  });

  it('gives up on updating right away when the computer cannot be reached for a while', async () => {
    fleet = createFleet([computer('mini', { silent: true })]);
    fleet.apply((state) => updateQueueTargetNow(state, target('mini'), { force: true }, Date.now()));
    await pass(UPDATE_NOW_VALID_MS - 1_000);
    expect(fleet.item('mini')?.step).toBe('queued');
    await pass(2_000);
    expect(fleet.item('mini')).toMatchObject({ step: 'failed', reason: 'check' });
    fleet.find('mini').silent = false;
    await pass(60 * 60_000);
    expect(fleet.installs()).toEqual([]);
  });

  it('forgets consent that got old and waits for the computer to be idle instead', async () => {
    updateAll([computer('mini'), computer('studio', { silent: true, blockedBy: 'tasks', tasks: 2 })]);
    await pass(5_000 + FULL_UPDATE_MS);
    fleet.apply((state) => updateQueueTargetNow(state, target('studio'), { force: true }, Date.now()));
    await pass(UPDATE_NOW_VALID_MS + 1_000);
    expect(fleet.item('studio')).not.toHaveProperty('now');
    expect(fleet.item('studio')).not.toHaveProperty('force');
    fleet.find('studio').silent = false;
    await pass(TARGET_WAIT_POLL_MS + 60_000);
    expect(fleet.item('studio')).toMatchObject({ step: 'waiting', waitingFor: 'tasks', onTarget: true });
    expect(fleet.installs()).toEqual(['when-idle mini', 'when-idle studio']);
  });

  it('waits for the computer to be idle when a failed single update is tried again', async () => {
    fleet = createFleet([computer('mini', { outcome: 'download-failed' })]);
    fleet.apply((state) => updateQueueTargetNow(state, target('mini'), {}, Date.now()));
    await pass(FAKE_DOWNLOAD_MS + 5_000);
    expect(fleet.item('mini')).toMatchObject({ step: 'failed', reason: 'download' });
    Object.assign(fleet.find('mini'), { outcome: 'updated', blockedBy: 'tasks', tasks: 1 });
    fleet.apply((state) => retryQueueItems(state!, ['mini'], Date.now()));
    await pass(60_000);
    expect(fleet.item('mini')).toMatchObject({ step: 'waiting', waitingFor: 'tasks' });
    expect(fleet.installs()).toEqual(['install mini']);
    fleet.becomeIdle('mini');
    await pass(WAIT_POLL_MS + FULL_UPDATE_MS);
    expect(fleet.item('mini')?.step).toBe('done');
    expect(fleet.installs()).toEqual(['install mini', 'when-idle mini']);
  });

  it('starts over with a computer although it was called off there before the failure', async () => {
    updateAll([computer('mini'), computer('studio', { blockedBy: 'person' })]);
    await pass(5_000 + FULL_UPDATE_MS);
    fleet.callOff('studio');
    fleet.apply((state) => failQueueItem(state!, 'studio', 'check', Date.now()));
    fleet.apply((state) => retryQueueItems(state!, ['studio'], Date.now()));
    await pass(5_000);
    expect(fleet.find('studio').waiting).toBe(true);
    expect(fleet.item('studio')).toMatchObject({ step: 'waiting', onTarget: true, asked: true });
  });

  it('does not ask forever when a computer never takes the request', async () => {
    updateAll([computer('mini'), computer('studio', { blockedBy: 'person' })]);
    const ask = vi.spyOn(fleet.ports, 'installWhenIdle').mockImplementation((id) => fleet.ports.status(id));
    await pass(60 * 60_000);
    expect(fleet.item('mini')).toMatchObject({ step: 'failed', reason: 'check' });
    expect(ask).toHaveBeenCalledTimes(4);
    fleet.apply((state) => ({ ...state!, proven: [LATEST] }));
    await pass(60 * 60_000);
    expect(fleet.item('studio')).toMatchObject({ step: 'failed', reason: 'check' });
    expect(ask).toHaveBeenCalledTimes(8);
  });

  it('does not ask forever when a computer keeps refusing the version it offers', async () => {
    updateAll([computer('mini')]);
    const ask = vi.spyOn(fleet.ports, 'installWhenIdle')
      .mockResolvedValue({ ok: false, code: 'PEER_APP_UPDATE_VERSION_CHANGED' });
    await pass(60 * 60_000);
    expect(fleet.item('mini')).toMatchObject({ step: 'failed', reason: 'check' });
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it('says that a computer cannot check for updates and leaves its request there in place', async () => {
    updateAll([computer('mini'), computer('studio', { blockedBy: 'person' }), computer('win', { feedDown: true })]);
    await pass(5_000 + FULL_UPDATE_MS);
    expect(fleet.item('win')).toMatchObject({ step: 'failed', reason: 'check' });
    fleet.find('studio').feedDown = true;
    await pass(3 * TARGET_WAIT_POLL_MS);
    expect(fleet.item('studio')).toMatchObject({ step: 'waiting', onTarget: true, asked: true });
  });

  it('does nothing any more once it was stopped, even with an answer on the way', async () => {
    updateAll([computer('mini')]);
    let answer: (() => void) | null = null;
    const { status } = fleet.ports;
    vi.spyOn(fleet.ports, 'status').mockImplementation(async (id) => {
      await new Promise<void>((resolve) => { answer = resolve; });
      return status(id);
    });
    await pass(1_000);
    expect(answer).not.toBeNull();
    const before = fleet.state();
    fleet.dispose();
    answer!();
    await pass(10 * 60_000);
    expect(fleet.state()).toBe(before);
    expect(fleet.installs()).toEqual([]);
  });

  it('follows a single update without starting anything else', async () => {
    fleet = createFleet([computer('mini'), computer('studio')]);
    fleet.apply((state) => updateQueueTargetNow(state, target('mini'), {}, Date.now()));
    await pass(5_000);
    expect(fleet.state()).toMatchObject({ on: false, items: [{ id: 'mini', step: 'downloading' }] });
    await pass(FULL_UPDATE_MS);
    expect(fleet.state()).toBeNull();
    expect(fleet.updated).toHaveBeenCalledTimes(1);
    expect(fleet.updated).toHaveBeenCalledWith('mini', LATEST);
    expect(fleet.installs()).toEqual(['install mini']);
  });

  it('continues after Cindy itself restarted', async () => {
    updateAll([computer('mini'), computer('studio')], { from: OLD, to: LATEST });
    await pass(5_000);
    fleet.dispose();
    await pass(20 * 60_000);
    fleet.setSelfVersion(LATEST);
    fleet.restart();
    await pass(FULL_UPDATE_MS);
    expect(fleet.steps()).toEqual({ mini: 'done', studio: 'done' });
    expect(fleet.state()?.self).toMatchObject({ from: OLD, done: true });
  });

  it('asks again when Cindy closed before the computer took the request', async () => {
    updateAll([computer('mini')]);
    fleet.dispose();
    fleet.apply((state) => ({
      ...state!,
      items: [{ ...state!.items[0]!, step: 'downloading' as const }],
    }));
    fleet.restart();
    await pass(FULL_UPDATE_MS);
    expect(fleet.item('mini')?.step).toBe('done');
  });

  it('leaves computers that need a password alone', async () => {
    updateAll([computer('linux', { unattended: false }), computer('mini')]);
    await pass(5_000);
    expect(fleet.item('linux')).toMatchObject({ step: 'failed', reason: 'manual' });
    expect(fleet.installs()).toEqual(['when-idle mini']);
  });

  it('marks a computer that stops answering and forgets one that left the account', async () => {
    updateAll([computer('mini', { silent: true }), computer('gone')]);
    await pass(60_000);
    expect(fleet.item('mini')).toMatchObject({ step: 'queued', unreachable: true });
    fleet.find('mini').silent = false;
    await pass(TARGET_WAIT_POLL_MS + FULL_UPDATE_MS);
    expect(fleet.item('mini')?.step).toBe('done');
    fleet.remove('gone');
    expect(fleet.item('gone')).toBeNull();
  });

  it('skips a computer and takes its wait back', async () => {
    updateAll([computer('mini'), computer('studio', { blockedBy: 'person' })]);
    await pass(5_000 + FULL_UPDATE_MS);
    fleet.apply((state) => skipQueueItems(state!, ['studio'], Date.now()));
    await pass(1_000);
    expect(fleet.find('studio').waiting).toBe(false);
    expect(fleet.state()).toMatchObject({ skipped: ['studio'], cancels: {} });
  });

  describe('cloud computers', () => {
    it('go through their own update and do not prove the desktop version', async () => {
      updateAll([
        computer('studio', { blockedBy: 'tasks', tasks: 1 }),
        computer('hk', { cloudId: 'cloud-hk' }),
        computer('mini', { blockedBy: 'person' }),
      ]);
      await pass(5_000);
      expect(fleet.installs()).toEqual(['cloud-install hk']);
      await pass(FAKE_RESTART_MS + 5_000);
      expect(fleet.item('hk')?.step).toBe('done');
      expect(fleet.state()?.proven).toEqual([]);
    });

    it('are not asked forever when an accepted update never shows up', async () => {
      updateAll([computer('hk', { cloudId: 'cloud-hk' })]);
      const ask = vi.spyOn(fleet.ports, 'cloudInstall')
        .mockImplementation(async ({ operationId }) => ({ ok: true, operationId }));
      await pass(60 * 60_000);
      expect(fleet.item('hk')).toMatchObject({ step: 'failed', reason: 'unchanged' });
      expect(ask).toHaveBeenCalledTimes(4);
    });

    it('are not asked forever when they keep refusing', async () => {
      updateAll([computer('hk', { cloudId: 'cloud-hk' })]);
      const ask = vi.spyOn(fleet.ports, 'cloudInstall').mockResolvedValue({ ok: false, code: 'changed' });
      await pass(60 * 60_000);
      expect(fleet.item('hk')).toMatchObject({ step: 'failed', reason: 'check' });
      expect(ask).toHaveBeenCalledTimes(4);
    });

    it('wait for running tasks and report a version that was rolled back', async () => {
      updateAll([computer('hk', { cloudId: 'cloud-hk', cloudOutcome: 'busy' })]);
      await pass(5_000 + FAKE_RESTART_MS + 5_000);
      expect(fleet.item('hk')).toMatchObject({ step: 'waiting', waitingFor: 'tasks' });
      fleet.find('hk').cloudOutcome = 'rolled_back';
      await pass(CLOUD_BUSY_RETRY_MS + FAKE_RESTART_MS + 5_000);
      expect(fleet.installs()).toEqual(['cloud-install hk', 'cloud-install hk']);
      expect(fleet.item('hk')).toMatchObject({ step: 'failed', reason: 'rollback' });
    });
  });
});
