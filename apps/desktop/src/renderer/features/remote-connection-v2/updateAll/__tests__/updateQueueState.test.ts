import { describe, expect, it } from 'vitest';
import {
  continueQueueWithoutLost,
  declineQueueItem,
  deferQueueSelf,
  dismissFinishedQueueItems,
  expireQueue,
  failQueueItem,
  finishQueueItem,
  isProvenItem,
  isQueueHalted,
  isTrialRunning,
  parseUpdateQueue,
  patchQueueItem,
  queueNews,
  retryQueueItems,
  skipQueueItems,
  startQueue,
  stopQueue,
  UPDATE_NOW_VALID_MS,
  UPDATE_QUEUE_CANCEL_TTL_MS,
  UPDATE_QUEUE_DONE_TTL_MS,
  UPDATE_QUEUE_FAILED_TTL_MS,
  UPDATE_QUEUE_MAX_AGE_MS,
  updateQueueTargetNow,
  wantsUpdateNow,
  type UpdateQueueState,
  type UpdateQueueTarget,
} from '../updateQueueState';
import { LATEST, NEWER, OLD } from './fakeFleet';

const NOW = Date.parse('2026-12-25T08:00:00Z');
const target = (id: string): UpdateQueueTarget => ({ id, from: OLD, to: LATEST });
const start = (ids: readonly string[], self: { from: string; to: string } | null = null) =>
  startQueue(null, { targets: ids.map(target), self }, NOW);
const patch = (state: UpdateQueueState, id: string, change: Parameters<typeof patchQueueItem>[2]) =>
  patchQueueItem(state, id, change);
const roundTrip = (state: UpdateQueueState | null) => parseUpdateQueue(JSON.stringify(state));

describe('stored update queue', () => {
  it('comes back as it was saved', () => {
    const state = patch(
      patch(start(['mini', 'studio', 'win'], { from: OLD, to: LATEST }), 'mini', { step: 'failed', reason: 'lost', passed: true }),
      'studio',
      { step: 'waiting', waitingFor: 'tasks', tasks: 2, onTarget: true, asked: true },
    );
    const urgent = updateQueueTargetNow({ ...state, proven: [OLD, LATEST] }, target('win'), { force: true }, NOW);
    expect(roundTrip(urgent)).toEqual(urgent);
  });

  it.each([
    ['nothing', null],
    ['broken text', '{'],
    ['another format', JSON.stringify({ version: 2, startedAt: NOW, items: [] })],
    ['a list instead of a queue', '[]'],
    ['a queue without anything in it', JSON.stringify({ version: 1, startedAt: NOW, on: true, items: [] })],
  ])('ignores %s', (_name, raw) => {
    expect(parseUpdateQueue(raw)).toBeNull();
  });

  it('drops entries it cannot trust and keeps the rest', () => {
    const state = start(['mini', 'studio']);
    const raw = JSON.stringify({
      ...state,
      items: [
        ...state.items,
        { ...state.items[0], to: 'duplicate' },
        { id: 'no-step', from: OLD, to: LATEST, since: NOW },
        { id: 'failed-without-reason', from: OLD, to: LATEST, step: 'failed', since: NOW },
        { id: 'bad-time', from: OLD, to: LATEST, step: 'queued', since: -1 },
        { id: 'always-now', from: OLD, to: LATEST, step: 'queued', since: NOW, now: true },
        null,
      ],
      cancels: { kept: NOW, broken: 'yesterday' },
      skipped: ['win', 7],
      proven: [LATEST, 7, ''],
    });
    expect(parseUpdateQueue(raw)).toEqual({
      ...state,
      items: [...state.items, { id: 'always-now', from: OLD, to: LATEST, step: 'queued', since: NOW }],
      cancels: { kept: NOW },
      skipped: ['win'],
      proven: [LATEST],
    });
    expect(parseUpdateQueue(JSON.stringify({ ...state, proven: true }))).toEqual(state);
  });
});

describe('ageing of an update queue', () => {
  it('forgets results after a while but keeps waiting computers', () => {
    const state = patch(finishQueueItem(start(['mini', 'studio', 'win']), 'mini', LATEST, NOW)!, 'studio', {
      step: 'failed', reason: 'download',
    });
    const ids = (at: number) => expireQueue(state, at)?.items.map((item) => item.id);
    expect(expireQueue(state, NOW + UPDATE_QUEUE_DONE_TTL_MS)).toBe(state);
    expect(ids(NOW + UPDATE_QUEUE_DONE_TTL_MS + 1)).toEqual(['studio', 'win']);
    expect(ids(NOW + UPDATE_QUEUE_FAILED_TTL_MS + 1)).toEqual(['win']);
    expect(expireQueue(state, NOW + UPDATE_QUEUE_MAX_AGE_MS + 1)).toBeNull();
  });

  it('stops trying to withdraw a request after a week', () => {
    const stopped = stopQueue(patch(start(['mini']), 'mini', { step: 'waiting', asked: true }), NOW)!;
    expect(stopped.cancels).toEqual({ mini: NOW });
    expect(expireQueue(stopped, NOW + UPDATE_QUEUE_CANCEL_TTL_MS + 1)).toBeNull();
  });
});

describe('commands on an update queue', () => {
  it('withdraws what a computer was told when it is skipped, stopped or left out', () => {
    const waiting = patch(start(['mini', 'studio']), 'mini', { step: 'waiting', onTarget: true, asked: true });
    expect(skipQueueItems(waiting, ['mini'], NOW)).toMatchObject({ skipped: ['mini'], cancels: { mini: NOW } });
    expect(stopQueue(waiting, NOW)).toMatchObject({ on: false, items: [], cancels: { mini: NOW } });
    const away = patch(waiting, 'mini', { step: 'reconnecting' });
    expect(stopQueue(away, NOW)).toMatchObject({ on: false, items: [], cancels: { mini: NOW } });
    const failed = failQueueItem(waiting, 'mini', 'check', NOW);
    expect(skipQueueItems(failed, ['mini'], NOW)?.cancels).toEqual({ mini: NOW });
  });

  it('leaves the request of another computer alone', () => {
    const waiting = patch(start(['mini', 'studio']), 'mini', { step: 'waiting', onTarget: true });
    expect(skipQueueItems(waiting, ['mini'], NOW)?.cancels).toEqual({});
    expect(stopQueue(waiting, NOW)).toBeNull();
  });

  it('still withdraws earlier requests when everything starts over', () => {
    const waiting = patch(start(['mini', 'studio', 'win']), 'mini', { step: 'waiting', asked: true });
    const skipped = skipQueueItems(patch(waiting, 'studio', { step: 'waiting', asked: true }), ['studio'], NOW)!;
    const again = startQueue(skipped, { targets: [target('win'), target('mini')], self: null }, NOW + 5);
    expect(again).toMatchObject({ on: true, proven: [], skipped: [], cancels: { studio: NOW, mini: NOW + 5 } });
    expect(again.items.map((item) => item.asked)).toEqual([undefined, undefined]);
    expect(finishQueueItem(again, 'mini', LATEST, NOW)?.cancels).toEqual({ studio: NOW });
  });

  it('drops a computer whose user called the update off and has nothing left to withdraw there', () => {
    const waiting = patch(start(['mini', 'studio']), 'mini', { step: 'waiting', onTarget: true, asked: true });
    expect(declineQueueItem({ ...waiting, cancels: { mini: NOW } }, 'mini')).toMatchObject({
      items: [{ id: 'studio' }], skipped: ['mini'], cancels: {},
    });
    expect(declineQueueItem(waiting, 'gone')).toBe(waiting);
  });

  it('lets a computer that is already restarting finish after a stop', () => {
    const state = patch(start(['mini', 'studio']), 'mini', { step: 'relaunching' });
    expect(stopQueue(state, NOW)?.items.map((item) => item.id)).toEqual(['mini']);
    expect(skipQueueItems(state, ['mini'], NOW)).toBe(state);
  });

  it('updates one computer without starting the others', () => {
    const state = updateQueueTargetNow(null, target('mini'), { force: true }, NOW);
    expect(state).toMatchObject({ on: false, items: [{ id: 'mini', now: NOW, force: true, step: 'queued' }] });
    expect(finishQueueItem(patch(state, 'mini', { step: 'relaunching' }), 'mini', LATEST, NOW)).toBeNull();
  });

  it.each([
    ['download', 'queued'],
    ['lost', 'reconnecting'],
  ] as const)('tries again after a failure (%s)', (reason, step) => {
    const failed = patch(start(['mini']), 'mini', { step: 'failed', reason, passed: true, operationId: 'op' });
    const [item] = retryQueueItems(failed, ['mini'], NOW + 1).items;
    expect(item).toEqual({ id: 'mini', from: OLD, to: LATEST, step, since: NOW + 1 });
  });

  it('takes consent to interrupt a computer for a moment only', () => {
    const [item] = updateQueueTargetNow(null, target('mini'), { force: true }, NOW).items;
    expect(wantsUpdateNow(item!, NOW)).toBe(true);
    expect(wantsUpdateNow(item!, NOW + UPDATE_NOW_VALID_MS - 1)).toBe(true);
    expect(wantsUpdateNow(item!, NOW + UPDATE_NOW_VALID_MS)).toBe(false);
    expect(wantsUpdateNow(item!, NOW - UPDATE_NOW_VALID_MS)).toBe(false);
    expect(wantsUpdateNow(start(['mini']).items[0]!, NOW)).toBe(false);
  });

  it('waits for the computer to be idle when a single update is tried again', () => {
    const failed = failQueueItem(updateQueueTargetNow(null, target('mini'), { force: true }, NOW), 'mini', 'download', NOW);
    expect(failed.items).toEqual([{ id: 'mini', from: OLD, to: LATEST, step: 'failed', reason: 'download', since: NOW }]);
    const again = retryQueueItems(failed, ['mini'], NOW + 5);
    expect(again).toMatchObject({ on: true, startedAt: NOW + 5 });
    expect(again.items).toEqual([{ id: 'mini', from: OLD, to: LATEST, step: 'queued', since: NOW + 5 }]);
    expect(retryQueueItems(failed, ['gone'], NOW)).toBe(failed);
  });

  it('asks a computer afresh when it is tried again, and still withdraws what it was told before', () => {
    const waiting = patch(start(['mini', 'studio']), 'mini', { step: 'waiting', asked: true });
    const again = retryQueueItems(failQueueItem(waiting, 'mini', 'check', NOW), ['mini'], NOW + 5);
    expect(again.items[0]).not.toHaveProperty('asked');
    expect(skipQueueItems(again, ['mini'], NOW + 9)?.cancels).toEqual({ mini: NOW + 5 });
  });

  it('looks for a lost computer without starting anything', () => {
    const lost = failQueueItem(updateQueueTargetNow(null, target('mini'), {}, NOW), 'mini', 'lost', NOW);
    expect(retryQueueItems(lost, ['mini'], NOW)).toMatchObject({ on: false, items: [{ step: 'reconnecting' }] });
  });

  it('hides finished computers and keeps going for the unreachable ones', () => {
    const state = finishQueueItem(start(['mini', 'off']), 'mini', LATEST, NOW)!;
    expect(dismissFinishedQueueItems(state)?.items.map((item) => item.id)).toEqual(['off']);
    expect(dismissFinishedQueueItems(finishQueueItem(state, 'off', LATEST, NOW)!)).toBeNull();
  });

  it('is over once this computer will install the update on its own', () => {
    expect(deferQueueSelf({ ...start([], { from: OLD, to: LATEST }) })).toBeNull();
    expect(deferQueueSelf(start(['off'], { from: OLD, to: LATEST }))?.self).toMatchObject({ idle: true });
  });
});

describe('trying a version on one computer first', () => {
  const back = (state: UpdateQueueState, id: string, version: string) =>
    finishQueueItem(patch(state, id, { step: 'relaunching' }), id, version, NOW)!;

  it('counts only computers that came back with exactly that version', () => {
    const state = start(['mini', 'studio', 'cloud']);
    const newer = { to: NEWER };
    const same = { to: LATEST };
    expect(isProvenItem(state, same)).toBe(false);
    const proven = back(state, 'mini', LATEST);
    expect([isProvenItem(proven, same), isProvenItem(proven, newer)]).toEqual([true, false]);
    expect(isProvenItem(proven, { to: null })).toBe(false);
    expect(isProvenItem(proven, { cloudId: 'c1', to: NEWER })).toBe(true);
    expect(isProvenItem(finishQueueItem(state, 'mini', LATEST, NOW)!, same)).toBe(false);
  });

  it('lets cloud computers vouch only for each other', () => {
    const cloud = (id: string) => ({ ...target(id), cloudId: id });
    const only = startQueue(null, { targets: [cloud('hk'), cloud('sg')], self: null }, NOW);
    const mixed = startQueue(null, { targets: [cloud('hk'), target('mini')], self: null }, NOW);
    expect(back(only, 'hk', LATEST).proven).toEqual([LATEST]);
    expect(back(mixed, 'hk', LATEST).proven).toEqual([]);
  });

  it('knows when a try is under way', () => {
    const state = start(['mini', 'studio']);
    expect(isTrialRunning(state)).toBe(false);
    expect(isTrialRunning(patch(state, 'mini', { step: 'downloading' }))).toBe(true);
    expect(isTrialRunning(patch(state, 'mini', { step: 'waiting', onTarget: true, asked: true }))).toBe(true);
    expect(isTrialRunning(patch(state, 'mini', { step: 'waiting', onTarget: true }))).toBe(false);
    expect(isTrialRunning(patch({ ...state, proven: [LATEST] }, 'mini', { step: 'downloading' }))).toBe(false);
  });

  it('pauses for a computer lost with a version that has not worked anywhere yet', () => {
    const lost = failQueueItem(start(['mini', 'studio']), 'mini', 'lost', NOW);
    expect(isQueueHalted(lost)).toBe(true);
    expect(isQueueHalted({ ...lost, proven: [NEWER] })).toBe(true);
    expect(isQueueHalted({ ...lost, proven: [LATEST] })).toBe(false);
  });
});

describe('news about an update queue', () => {
  const everywhere = () => true;
  const nowhere = () => false;
  const done = (state: UpdateQueueState, id: string) => finishQueueItem(state, id, LATEST, NOW)!;
  const lost = patch(start(['mini', 'studio']), 'mini', { step: 'failed', reason: 'lost' });

  it.each([
    ['no queue', null, everywhere, 'none'],
    ['a single update', updateQueueTargetNow(null, target('mini'), {}, NOW), everywhere, 'none'],
    ['waiting computers within reach', start(['mini']), everywhere, 'busy'],
    ['only unreachable computers', start(['mini']), nowhere, 'none'],
    ['a first computer that did not come back', lost, everywhere, 'halted'],
    ['the rest going on without it', continueQueueWithoutLost(lost), everywhere, 'busy'],
    ['a failure at the end', done(patch(start(['mini', 'studio']), 'mini', { step: 'failed', reason: 'download' }), 'studio'), everywhere, 'failed'],
    ['only this computer left', done(start(['mini'], { from: OLD, to: LATEST }), 'mini'), everywhere, 'last'],
    ['everything updated', done(start(['mini', 'off']), 'mini'), (id: string) => id !== 'off', 'done'],
    ['computers that need hands', patch(start(['mini']), 'mini', { step: 'failed', reason: 'manual' }), everywhere, 'none'],
  ] as [string, UpdateQueueState | null, (id: string) => boolean, string][])('%s', (_name, state, reach, news) => {
    expect(queueNews(state, reach)).toBe(news);
  });
});
