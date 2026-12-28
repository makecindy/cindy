import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import {
  SCHEDULE_WEBHOOK_LIMITS as LIMITS,
  ScheduleWebhookQueue,
  scheduleWebhookEventMatches,
  type ScheduleWebhookQueueDeps,
  type ScheduleWebhookQueueState,
} from '../webhook-queue.js';
import type { Schedule, ScheduleWebhookEvent } from '../types.js';

const event = (deliveryId: string, name = 'check_suite'): ScheduleWebhookEvent => ({ deliveryId, event: name, receivedAt: Date.now() });

function setup(initial?: ScheduleWebhookQueueState, skipBacklog?: ScheduleWebhookQueueDeps['skipBacklog'], runStarted?: ScheduleWebhookQueueDeps['runStarted']) {
  let saved: ScheduleWebhookQueueState = initial ?? { endpoints: {} };
  let schedule: Schedule | null = { id: 's1', status: 'active', webhookTrigger: { endpointId: 'e1' } } as Schedule;
  const fire = vi.fn<ScheduleWebhookQueueDeps['fire']>(async (_id, _batch, onRunCreated) => {
    await onRunCreated();
    return {};
  });
  const onMaxRunsReached = vi.fn<NonNullable<ScheduleWebhookQueueDeps['onMaxRunsReached']>>();
  const save = vi.fn<ScheduleWebhookQueueDeps['save']>(async (state) => { saved = state; });
  const isBusy = vi.fn(() => false);
  const queue = new ScheduleWebhookQueue({
    load: async () => structuredClone(saved),
    save,
    getSchedule: async () => schedule,
    isBusy,
    fire,
    onMaxRunsReached,
    ...(skipBacklog ? { skipBacklog } : {}),
    ...(runStarted ? { runStarted } : {}),
    now: () => Date.now(),
  });
  return {
    queue, fire, onMaxRunsReached, save, isBusy,
    saved: () => saved,
    setSchedule: (next: Schedule | null) => { schedule = next; },
  };
}

describe('ScheduleWebhookQueue', () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => vi.useRealTimers());

  it.each([0, 45_000])('uses the saved ordinary Webhook cooldown (%s ms) without skipping batching', async (cooldownMs) => {
    const h = setup();
    h.setSchedule({ id: 's1', status: 'active', webhookTrigger: { endpointId: 'e1', cooldownMs } } as Schedule);
    await h.queue.start();
    await h.queue.accept('s1', event('first'));
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).toHaveBeenCalledTimes(1);

    const second = event('second');
    await h.queue.accept('s1', second);
    const delay = Math.max(cooldownMs, LIMITS.debounceMs);
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(h.fire).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.fire).toHaveBeenCalledTimes(2);
    expect(h.fire.mock.calls[1]![1].events).toEqual([second]);
    h.queue.stop();
  });

  it.each([[undefined, 0], [0, 45_000]])('rearms a queued Webhook when cooldown changes from %s to %s', async (previous, cooldownMs) => {
    const h = setup();
    const schedule = { id: 's1', status: 'active', webhookTrigger: { endpointId: 'e1', cooldownMs: previous } } as Schedule;
    h.setSchedule(schedule);
    await h.queue.start();
    await h.queue.accept('s1', event('first'));
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);

    const second = event('second');
    await h.queue.accept('s1', second);
    const elapsed = previous === undefined ? LIMITS.debounceMs + 1 : 1;
    await vi.advanceTimersByTimeAsync(elapsed);
    h.setSchedule({ ...schedule, webhookTrigger: { ...schedule.webhookTrigger!, cooldownMs } });
    h.queue.rearm('s1');
    const remaining = Math.max(cooldownMs, LIMITS.debounceMs) - elapsed;
    if (remaining > 0) await vi.advanceTimersByTimeAsync(remaining - 1);
    expect(h.fire).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.fire).toHaveBeenCalledTimes(2);
    expect(h.fire.mock.calls[1]![1].events).toEqual([second]);
    h.queue.stop();
  });

  it('rechecks an increased cooldown before a prepared Webhook batch is dispatched', async () => {
    const h = setup();
    const schedule = { id: 's1', status: 'active', webhookTrigger: { endpointId: 'e1', cooldownMs: 0 } } as Schedule;
    h.setSchedule(schedule);
    await h.queue.start();
    await h.queue.accept('s1', event('first'));
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);

    h.fire.mockImplementationOnce(async (_id, _batch, onRunCreated) => {
      h.setSchedule({ ...schedule, webhookTrigger: { ...schedule.webhookTrigger!, cooldownMs: 45_000 } });
      h.queue.rearm('s1');
      await onRunCreated();
      return {};
    });
    const second = event('second');
    await h.queue.accept('s1', second);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(h.queue.snapshot('s1').dispatched).toBe(1);
    expect(h.saved().endpoints.s1?.pending).toEqual([second]);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.queue.snapshot('s1').dispatched).toBe(2);
    expect(h.fire.mock.lastCall?.[1].events).toEqual([second]);
    h.queue.stop();
  });

  it('admits selected GitHub App events once without authorizing unscoped omissions', async () => {
    const h = setup();
    const schedule = { id: 's1', status: 'active', webhookTrigger: { endpointId: 'e1', events: ['issue_comment.created'],
      source: { preset: 'github-app', repositories: ['example/project'] } } } as Schedule;
    h.setSchedule(schedule);
    await h.queue.start();
    const comment = { ...event('comment', 'issue_comment'), action: 'created', repository: 'example/project' };
    expect(await h.queue.acceptBatch('s1', [comment, { ...comment, deliveryId: 'wrong-repo', repository: 'private/other' },
      { ...comment, deliveryId: 'wrong-action', action: 'edited' }], 0, 'e1')).toEqual(['queued', 'filtered', 'filtered']);
    expect(await h.queue.accept('s1', comment)).toBe('duplicate');
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).toHaveBeenCalledTimes(1);
    expect(h.fire.mock.calls[0]![1].events).toEqual([comment]);
    const recovery = event('overflow', 'github.reconcile');
    expect(await h.queue.acceptBatch('s1', [recovery], 5, 'e1')).toEqual(['filtered']);
    await vi.advanceTimersByTimeAsync(LIMITS.minGapMs);
    expect(h.fire).toHaveBeenCalledTimes(1);
    h.setSchedule({ ...schedule, status: 'paused' });
    expect(await h.queue.acceptBatch('s1', [{ ...comment, deliveryId: 'paused' }], 1, 'e1')).toEqual(['ignored']);
    h.setSchedule({ ...schedule, webhookTrigger: { ...schedule.webhookTrigger!, endpointId: 'new-scope' } });
    expect(await h.queue.acceptBatch('s1', [comment], 0, 'e1')).toEqual(['ignored']);
    await vi.advanceTimersByTimeAsync(LIMITS.minGapMs);
    expect(h.fire).toHaveBeenCalledTimes(1);
    h.queue.stop();
  });

  it('admits plugin events only for the chosen plugin, events and field conditions', async () => {
    const h = setup();
    const schedule = { id: 's1', status: 'active', webhookTrigger: { endpointId: 'e1', source: { preset: 'plugin', sources: [
      { plugin: 'public/chat', events: ['message.received'], filters: [{ field: 'chatId', operator: 'equals', value: 'c1' }] },
    ] } } } as Schedule;
    h.setSchedule(schedule);
    await h.queue.start();
    const message = (deliveryId: string, overrides: Partial<ScheduleWebhookEvent> = {}): ScheduleWebhookEvent => ({
      ...event(deliveryId, 'message.received'), source: 'plugin:public/chat', fields: { chatId: 'c1', fromSelf: true }, ...overrides,
    });
    expect(await h.queue.acceptBatch('s1', [
      message('own-reply'),
      message('other-plugin', { source: 'plugin:public/mail' }),
      message('other-chat', { fields: { chatId: 'c2' } }),
      message('other-type', { event: 'message.recalled' }),
    ], 0, 'e1')).toEqual(['queued', 'filtered', 'filtered', 'filtered']);
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire.mock.calls[0]![1].events.map(item => [item.deliveryId, item.fields])).toEqual([['own-reply', { chatId: 'c1', fromSelf: true }]]);
    h.setSchedule({ id: 's1', status: 'active', webhookTrigger: { endpointId: 'e1' } } as Schedule);
    expect(await h.queue.accept('s1', message('to-webhook-task'))).toBe('filtered');
    h.queue.stop();
  });

  it('matches plugin events against untruncated fields before persisting bounded copies', async () => {
    const h = setup();
    const pad = 'x'.repeat(1_000);
    const tail = 'x'.repeat(990);
    const published = {
      id: 'burst-1',
      type: 'message.received',
      occurredAt: 10,
      data: { a: pad, b: pad, c: pad, d: tail, fromSelf: true, chatId: 'c1' },
    };
    h.setSchedule({ id: 's1', status: 'active', webhookTrigger: { endpointId: 'e1', source: { preset: 'plugin', sources: [
      { plugin: 'public/chat', events: ['message.received'], filters: [{ field: 'fromSelf', operator: 'not-equals', value: 'true' }] },
    ] } } } as Schedule);
    await h.queue.start();
    expect(await h.queue.acceptPlugin('s1', 'public/chat', published, 'e1')).toBe('filtered');
    h.setSchedule({ id: 's1', status: 'active', webhookTrigger: { endpointId: 'e2', source: { preset: 'plugin', sources: [
      { plugin: 'public/chat', events: ['message.received'], filters: [
        { field: 'chatId', operator: 'equals', value: 'c1' },
        { field: 'fromSelf', operator: 'equals', value: 'true' },
      ] },
    ] } } } as Schedule);
    expect(await h.queue.acceptPlugin('s1', 'public/chat', published, 'e2')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).toHaveBeenCalledTimes(1);
    expect(h.fire.mock.calls[0]![1].events[0]!.fields).toMatchObject({ chatId: 'c1', fromSelf: true });
    h.queue.stop();
  });

  it('admits GitHub App events only for the chosen item number', async () => {
    const h = setup();
    h.setSchedule({ id: 's1', status: 'active', webhookTrigger: { endpointId: 'e1', events: ['issues', 'issue_comment'],
      source: { preset: 'github-app', repositories: ['example/project'], number: 7 } } } as Schedule);
    await h.queue.start();
    const comment = (deliveryId: string, number?: number) => ({ ...event(deliveryId, 'issue_comment'), action: 'created',
      repository: 'example/project', ...(number === undefined ? {} : { number }) });
    expect(await h.queue.acceptBatch('s1', [comment('seven', 7), comment('eight', 8), comment('unnumbered')], 0, 'e1'))
      .toEqual(['queued', 'filtered', 'filtered']);
    h.queue.stop();
  });

  it('admits address-sender events only for the chosen project and number', async () => {
    const h = setup();
    h.setSchedule({ id: 's1', status: 'active', webhookTrigger: { endpointId: 'e1', events: ['issue'],
      source: { preset: 'gitlab', repository: 'group/app', number: 3 } } } as Schedule);
    await h.queue.start();
    const issue = (deliveryId: string, repository: string, number: number) => ({ ...event(deliveryId, 'issue'), action: 'close', repository, number });
    expect(await h.queue.acceptBatch('s1', [issue('mine', 'Group/App', 3), issue('other-number', 'group/app', 4),
      issue('other-project', 'group/other', 3)], 0, 'e1')).toEqual(['queued', 'filtered', 'filtered']);
    h.queue.stop();
  });

  it.each(['pending', 'preparing'] as const)('filters legacy unscoped recovery markers from restored %s', async where => {
    const marker = event('legacy', 'github.reconcile');
    const initial: ScheduleWebhookQueueState = { endpoints: { s1: {
      endpointId: 'e1', pending: where === 'pending' ? [marker] : [],
      ...(where === 'preparing' ? { preparing: { events: [marker], omitted: 4 } } : {}),
      omitted: where === 'pending' ? 4 : 0, received: 1, ignored: 0, receipts: {},
    } } };
    const h = setup(initial);
    h.setSchedule({ id: 's1', status: 'active', webhookTrigger: { endpointId: 'e1', events: ['release.published'],
      source: { preset: 'github-app', repositories: ['example/project'] } } } as Schedule);
    await h.queue.start();
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).not.toHaveBeenCalled();
    expect(h.saved().endpoints.s1?.pending).toEqual([]);
    h.queue.stop();
  });

  it('collapses a burst into one run, and later events wait for the minimum gap', async () => {
    const h = setup();
    await h.queue.start();
    await h.queue.accept('s1', event('a'));
    await h.queue.accept('s1', event('b'));
    expect(h.fire).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).toHaveBeenCalledTimes(1);
    expect(h.fire.mock.calls[0]![1].events.map((e) => e.deliveryId)).toEqual(['a', 'b']);

    await h.queue.accept('s1', event('c'));
    await vi.advanceTimersByTimeAsync(LIMITS.minGapMs - 1);
    expect(h.fire).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.fire).toHaveBeenCalledTimes(2);
  });

  it('merges events arriving during a run into exactly one following run', async () => {
    const h = setup();
    let finish!: () => void;
    h.fire.mockImplementationOnce(async (_id, _batch, onRunCreated) => {
      await onRunCreated();
      return new Promise((resolve) => { finish = () => resolve({}); });
    });
    await h.queue.start();
    await h.queue.accept('s1', event('a'));
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    await h.queue.accept('s1', event('b'));
    await h.queue.accept('s1', event('c'));
    await vi.advanceTimersByTimeAsync(LIMITS.minGapMs * 2);
    expect(h.fire).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(LIMITS.minGapMs);
    expect(h.fire).toHaveBeenCalledTimes(2);
    expect(h.fire.mock.calls[1]![1].events.map((e) => e.deliveryId)).toEqual(['b', 'c']);
  });

  it('keeps a deferred batch ahead of newer events and retries it', async () => {
    const h = setup();
    let defer!: () => void;
    h.fire.mockImplementationOnce(() => new Promise((resolve) => { defer = () => resolve({ deferred: true }); }));
    await h.queue.start();
    await h.queue.accept('s1', event('a'));
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    await h.queue.accept('s1', event('b'));
    defer();
    await vi.advanceTimersByTimeAsync(LIMITS.retryMs);
    expect(h.fire).toHaveBeenCalledTimes(2);
    expect(h.fire.mock.calls[1]![1].events.map((e) => e.deliveryId)).toEqual(['a', 'b']);
  });

  it('does not start a second run while a scheduled run is in flight', async () => {
    const h = setup();
    h.isBusy.mockReturnValueOnce(true);
    await h.queue.start();
    await h.queue.accept('s1', event('a'));
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(LIMITS.retryMs);
    expect(h.fire).toHaveBeenCalledTimes(1);
  });

  it('treats a redelivery as a duplicate, and evicts rather than rejects when receipts are full', async () => {
    const oldest = `old-${LIMITS.receiptsPerSchedule - 1}`;
    const receipts = Object.fromEntries(
      Array.from({ length: LIMITS.receiptsPerSchedule }, (_, i) => [`old-${i}`, Date.now() - i - 1]),
    );
    const pending = Array.from({ length: LIMITS.batchEvents }, (_, i) => event(`old-${i}`));
    const h = setup({ endpoints: { s1: { pending, omitted: 0, received: 0, ignored: 0, receipts } } });
    await h.queue.start();
    expect(await h.queue.accept('s1', event('a'))).toBe('queued');
    expect(await h.queue.accept('s1', event('a'))).toBe('duplicate');
    const saved = h.saved().endpoints.s1!;
    expect(Object.keys(saved.receipts)).toHaveLength(LIMITS.receiptsPerSchedule);
    expect(saved.receipts.a).toBeDefined();
    expect(saved.receipts[oldest]).toBeUndefined();
    expect(saved.pending.length).toBe(LIMITS.batchEvents);
    expect(saved.pending.at(-1)?.deliveryId).toBe('a');
    expect(saved.omitted).toBe(1);
  });

  it('allows a redelivery after a failed save, because the first delivery was not acknowledged', async () => {
    const h = setup();
    await h.queue.start();
    h.save.mockRejectedValueOnce(new Error('disk full'));
    await expect(h.queue.accept('s1', event('a'))).rejects.toThrow('disk full');
    expect(await h.queue.accept('s1', event('a'))).toBe('queued');
  });

  it('recovers an acknowledged batch when preparation never creates a run', async () => {
    const first = setup();
    first.fire.mockImplementationOnce(() => new Promise(() => {}));
    await first.queue.start();
    await first.queue.accept('s1', event('waiting'));
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    first.queue.stop();
    const second = setup(first.saved());
    await second.queue.start();
    await vi.advanceTimersByTimeAsync(LIMITS.minGapMs);
    expect(second.fire).toHaveBeenCalledTimes(1);
    expect(second.fire.mock.calls[0]![1].events.map(e => e.deliveryId)).toEqual(['waiting']);
    second.queue.stop();
  });

  it('keeps the original batch and timing after a pump save fails', async () => {
    const h = setup();
    await h.queue.start();
    await h.queue.accept('s1', event('a'));
    const firstPendingAt = h.saved().endpoints.s1!.firstPendingAt;
    h.save.mockRejectedValueOnce(new Error('disk full'));
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).not.toHaveBeenCalled();
    await h.queue.accept('s1', event('b'));
    expect(h.saved().endpoints.s1!.firstPendingAt).toBe(firstPendingAt);
    await vi.advanceTimersByTimeAsync(LIMITS.retryMs);
    expect(h.fire.mock.calls[0]![1].events.map(e => e.deliveryId)).toEqual(['a', 'b']);
    h.queue.stop();
  });

  it.each(['handoff', 'deferred restore'] as const)('retries after a failed %s write without losing newer events', async (phase) => {
    const h = setup();
    h.fire.mockImplementationOnce(async (_id, _batch, onRunCreated) => {
      if (phase === 'handoff') h.save.mockRejectedValueOnce(new Error('disk full'));
      await onRunCreated();
      h.save.mockRejectedValueOnce(new Error('disk full'));
      return { deferred: true };
    });
    await h.queue.start();
    await h.queue.accept('s1', event('a'));
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    await h.queue.accept('s1', event('b'));
    await vi.advanceTimersByTimeAsync(LIMITS.retryMs);
    expect(h.fire).toHaveBeenCalledTimes(2);
    expect(h.fire.mock.calls[1]![1].events.map(e => e.deliveryId)).toEqual(['a', 'b']);
    h.queue.stop();
  });

  it('ignores events for a paused or expired schedule, including ones already queued', async () => {
    const h = setup();
    await h.queue.start();
    await h.queue.accept('s1', event('a'));
    h.setSchedule({ id: 's1', status: 'paused', webhookTrigger: { endpointId: 'e1' } } as Schedule);
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).not.toHaveBeenCalled();
    expect(await h.queue.accept('s1', event('b'))).toBe('ignored');
    h.setSchedule({ id: 's1', status: 'active', expireAt: Date.now() - 1, webhookTrigger: { endpointId: 'e1' } } as Schedule);
    expect(await h.queue.accept('s1', event('c'))).toBe('ignored');
    expect(h.queue.snapshot('s1').ignored).toBe(3);
  });

  it.each(['paused', 'expired', 'disabled', 'deleted', 'replaced'] as const)(
    'rechecks %s state at handoff and never replays the discarded batch', async (state) => {
      const h = setup();
      const dispatch = vi.fn();
      let finishPreparation!: () => void;
      const preparation = new Promise<void>((resolve) => { finishPreparation = resolve; });
      h.fire.mockImplementationOnce(async (_id, _batch, onRunCreated) => {
        await preparation;
        await onRunCreated();
        dispatch();
        return {};
      });
      await h.queue.start();
      await h.queue.acceptBatch('s1', [event('old')], 2);
      await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
      expect(h.fire).toHaveBeenCalledOnce();
      const active = { id: 's1', status: 'active', webhookTrigger: { endpointId: 'e1' } } as Schedule;
      h.setSchedule(state === 'deleted' ? null : {
        ...active,
        ...(state === 'paused' ? { status: 'paused' } : {}),
        ...(state === 'expired' ? { expireAt: Date.now() } : {}),
        ...(state === 'disabled' ? { webhookTrigger: undefined } : {}),
        ...(state === 'replaced' ? { webhookTrigger: { endpointId: 'e2' } } : {}),
      });
      finishPreparation();
      await vi.advanceTimersByTimeAsync(0);
      expect(dispatch).not.toHaveBeenCalled();
      expect(h.saved().endpoints.s1).toMatchObject({ pending: [], ignored: 3 });
      expect(h.saved().endpoints.s1?.preparing).toBeUndefined();
      expect(h.saved().endpoints.s1?.lastStartedAt).toBeUndefined();
      h.setSchedule(active);
      await vi.advanceTimersByTimeAsync(LIMITS.minGapMs);
      expect(h.fire).toHaveBeenCalledOnce();
      await h.queue.accept('s1', event('new'));
      await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
      expect(h.fire).toHaveBeenCalledTimes(2);
      expect(h.fire.mock.calls[1][1].events.map(e => e.deliveryId)).toEqual(['new']);
      h.queue.stop();
    },
  );

  it.each(['pending', 'preparing'] as const)('discards %s events from a replaced route after restart', async (phase) => {
    const first = setup();
    first.fire.mockImplementationOnce(() => new Promise(() => {}));
    await first.queue.start();
    await first.queue.accept('s1', event('old'));
    if (phase === 'preparing') await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    first.queue.stop();
    const second = setup(first.saved());
    second.setSchedule({ id: 's1', status: 'active', webhookTrigger: { endpointId: 'e2' } } as Schedule);
    await second.queue.start();
    await vi.advanceTimersByTimeAsync(LIMITS.minGapMs);
    expect(second.fire).not.toHaveBeenCalled();
    expect(second.queue.snapshot('s1').ignored).toBe(1);
    await second.queue.accept('s1', event('new'));
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(second.fire.mock.calls[0][1].events.map(e => e.deliveryId)).toEqual(['new']);
    second.queue.stop();
  });

  it.each([
    ['handoff', 'forgotten'], ['deferred', 'forgotten'],
    ['handoff', 'replaced'], ['deferred', 'replaced'],
  ] as const)('does not restore a late %s batch after it was %s', async (phase, change) => {
    const h = setup();
    const dispatch = vi.fn();
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    h.fire.mockImplementationOnce(async (_id, _batch, onRunCreated) => {
      if (phase === 'deferred') await onRunCreated();
      await waiting;
      if (phase === 'handoff') {
        await onRunCreated();
        dispatch();
      }
      return { deferred: true };
    });
    await h.queue.start();
    await h.queue.accept('s1', event('old'));
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    if (change === 'forgotten') {
      await h.queue.forget('s1');
    } else {
      h.setSchedule({ id: 's1', status: 'active', webhookTrigger: { endpointId: 'e2' } } as Schedule);
    }
    await h.queue.accept('s1', event('new'));
    release();
    await vi.advanceTimersByTimeAsync(LIMITS.minGapMs);
    expect(dispatch).not.toHaveBeenCalled();
    expect(h.fire).toHaveBeenCalledTimes(2);
    expect(h.fire.mock.calls[1][1].events.map(e => e.deliveryId)).toEqual(['new']);
    h.queue.stop();
  });

  it('carries the count of events the server already dropped into the next batch, once', async () => {
    const { queue, fire } = setup();
    await queue.start();
    await queue.acceptBatch('s1', [event('a')], 3);
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(fire.mock.calls[0]?.[1].omitted).toBe(3);

    await vi.advanceTimersByTimeAsync(LIMITS.minGapMs);
    await queue.accept('s1', event('b'));
    await vi.advanceTimersByTimeAsync(LIMITS.minGapMs);
    expect(fire.mock.calls[1]?.[1].omitted).toBe(0);
    queue.stop();
  });

  it('resumes queued events after restart, but never replays a batch whose run already started', async () => {
    const first = setup();
    let finish!: () => void;
    first.fire.mockImplementationOnce(async (_id, _batch, onRunCreated) => {
      await onRunCreated();
      return new Promise((resolve) => { finish = () => resolve({}); });
    });
    await first.queue.start();
    await first.queue.accept('s1', event('started'));
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    await first.queue.accept('s1', event('waiting'));
    first.queue.stop();
    finish();

    const second = setup(first.saved());
    await second.queue.start();
    await vi.advanceTimersByTimeAsync(LIMITS.minGapMs);
    expect(second.fire).toHaveBeenCalledTimes(1);
    expect(second.fire.mock.calls[0]![1].events.map((e) => e.deliveryId)).toEqual(['waiting']);
  });

  it.each(['filter', 'route'] as const)('rechecks the %s after an earlier save completes', async (change) => {
    const h = setup();
    await h.queue.start();
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    const persist = h.save.getMockImplementation()!;
    h.save.mockImplementationOnce(async (state) => { entered(); await resume; await persist(state); });
    const first = h.queue.accept('s1', event('first'));
    await waiting;
    const next = h.queue.acceptBatch('s1', [event('later')], 4, 'e1');
    h.setSchedule({ id: 's1', status: 'active', webhookTrigger: change === 'filter'
      ? { endpointId: 'e1', events: ['issues'] } : { endpointId: 'e2' } } as Schedule);
    release();
    await first;
    expect(await next).toEqual([change === 'filter' ? 'filtered' : 'ignored']);
    expect(h.saved().endpoints.s1!.pending.map(e => e.deliveryId)).toEqual(['first']);
    expect(h.saved().endpoints.s1!.omitted).toBe(0);
    h.queue.stop();
  });

  it('keeps a remote batch count exactly once across restart and redelivery', async () => {
    const first = setup();
    await first.queue.start();
    const events = [event('a'), event('b')];
    await first.queue.acceptBatch('s1', events, 3, 'e1');
    expect(first.save).toHaveBeenCalledTimes(1);
    first.queue.stop();
    const second = setup(first.saved());
    await second.queue.start();
    expect(await second.queue.acceptBatch('s1', events, 3, 'e1')).toEqual(['duplicate', 'duplicate']);
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(second.fire).toHaveBeenCalledTimes(1);
    expect(second.fire.mock.calls[0]![1]).toEqual({ events, omitted: 3 });
    second.queue.stop();
  });

  it('applies 15s pluginMinGapMs to plugin events while keeping 5m minGapMs for ordinary webhooks', async () => {
    const h = setup();
    const pluginSchedule = {
      id: 's1',
      status: 'active',
      webhookTrigger: {
        endpointId: 'e1',
        source: { preset: 'plugin', sources: [{ plugin: 'xd/xd-feishu', events: ['message.received'] }] },
      },
    } as Schedule;
    h.setSchedule(pluginSchedule);
    await h.queue.start();

    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm1', type: 'message.received', occurredAt: 1, data: { chatId: 'c1' } }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).toHaveBeenCalledTimes(1);

    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm2', type: 'message.received', occurredAt: 2, data: { chatId: 'c1' } }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(h.fire).toHaveBeenCalledTimes(2);
    h.queue.stop();

    const ordinary = setup();
    await ordinary.queue.start();
    expect(await ordinary.queue.accept('s1', event('w1'))).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(ordinary.fire).toHaveBeenCalledTimes(1);
    expect(await ordinary.queue.accept('s1', event('w2'))).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(ordinary.fire).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(LIMITS.minGapMs - LIMITS.pluginMinGapMs);
    expect(ordinary.fire).toHaveBeenCalledTimes(2);
    ordinary.queue.stop();
  });

  it('enforces maxRuns circuit breaker, rolls back deferred runs, and resets on resume', async () => {
    const h = setup();
    h.setSchedule({
      id: 's1',
      status: 'active',
      webhookTrigger: {
        endpointId: 'e1',
        maxRuns: 2,
        source: { preset: 'plugin', sources: [{ plugin: 'xd/xd-feishu', events: ['message.received'] }] },
      },
    } as Schedule);
    await h.queue.start();

    h.fire.mockImplementationOnce(async (_id, _batch, onRunCreated) => {
      await onRunCreated();
      return { deferred: true };
    });
    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm1', type: 'message.received', occurredAt: 1, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).toHaveBeenCalledTimes(1);
    expect(h.onMaxRunsReached).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(LIMITS.retryMs);
    expect(h.fire).toHaveBeenCalledTimes(2);
    expect(h.queue.snapshot('s1').dispatched).toBe(1);
    expect(h.onMaxRunsReached).not.toHaveBeenCalled();

    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm2', type: 'message.received', occurredAt: 2, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(h.fire).toHaveBeenCalledTimes(3);
    expect(h.onMaxRunsReached).toHaveBeenCalledWith('s1', { maxRuns: 2, dispatched: 2 });
    expect(h.queue.snapshot('s1')).toMatchObject({ dispatched: 2, limitReachedAt: expect.any(Number) });

    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm3', type: 'message.received', occurredAt: 3, data: {} }, 'e1')).toBe('ignored');
    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(h.fire).toHaveBeenCalledTimes(3);

    await h.queue.resetDispatched('s1');
    expect(h.queue.snapshot('s1')).toMatchObject({ dispatched: 0 });
    expect(h.queue.snapshot('s1').limitReachedAt).toBeUndefined();
    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm4', type: 'message.received', occurredAt: 4, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(h.fire).toHaveBeenCalledTimes(4);
    h.queue.stop();
  });

  it('preserves pending events received during preparation when the final maxRuns run is deferred', async () => {
    const h = setup();
    h.setSchedule({
      id: 's1',
      status: 'active',
      webhookTrigger: {
        endpointId: 'e1',
        maxRuns: 1,
        source: { preset: 'plugin', sources: [{ plugin: 'xd/xd-feishu', events: ['message.received'] }] },
      },
    } as Schedule);
    await h.queue.start();

    let releasePrep!: () => void;
    const prep = new Promise<void>((resolve) => { releasePrep = resolve; });
    h.fire.mockImplementationOnce(async (_id, _batch, onRunCreated) => {
      await prep;
      await onRunCreated();
      return { deferred: true };
    });

    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm1', type: 'message.received', occurredAt: 1, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).toHaveBeenCalledTimes(1);

    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm2', type: 'message.received', occurredAt: 2, data: {} }, 'e1')).toBe('queued');
    releasePrep();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.onMaxRunsReached).not.toHaveBeenCalled();
    expect(h.queue.snapshot('s1')).toMatchObject({ dispatched: 0, ignored: 0 });
    expect(h.queue.snapshot('s1').limitReachedAt).toBeUndefined();

    await vi.advanceTimersByTimeAsync(LIMITS.retryMs);
    expect(h.fire).toHaveBeenCalledTimes(2);
    expect(h.fire.mock.calls[1]![1].events.map((e) => e.deliveryId)).toEqual([
      'plugin:xd/xd-feishu:m1',
      'plugin:xd/xd-feishu:m2',
    ]);
    expect(h.onMaxRunsReached).toHaveBeenCalledWith('s1', { maxRuns: 1, dispatched: 1 });
    expect(h.queue.snapshot('s1')).toMatchObject({ dispatched: 1, limitReachedAt: expect.any(Number) });
    h.queue.stop();
  });

  it.each(['raised', 'cleared'] as const)('does not trigger onMaxRunsReached when maxRuns is %s during the final run', async (change) => {
    const h = setup();
    const baseTrigger = {
      endpointId: 'e1',
      source: { preset: 'plugin' as const, sources: [{ plugin: 'xd/xd-feishu', events: ['message.received'] }] },
    };
    h.setSchedule({ id: 's1', status: 'active', webhookTrigger: { ...baseTrigger, maxRuns: 1 } } as Schedule);
    await h.queue.start();

    let finishRun!: () => void;
    const running = new Promise<void>((resolve) => { finishRun = resolve; });
    h.fire.mockImplementationOnce(async (_id, _batch, onRunCreated) => {
      await onRunCreated();
      await running;
      return {};
    });

    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm1', type: 'message.received', occurredAt: 1, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).toHaveBeenCalledTimes(1);

    h.setSchedule({
      id: 's1',
      status: 'active',
      webhookTrigger: change === 'raised' ? { ...baseTrigger, maxRuns: 3 } : { ...baseTrigger },
    } as Schedule);
    await h.queue.resetDispatched('s1');
    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm2', type: 'message.received', occurredAt: 2, data: {} }, 'e1')).toBe('queued');

    finishRun();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.onMaxRunsReached).not.toHaveBeenCalled();
    expect(h.queue.snapshot('s1').limitReachedAt).toBeUndefined();

    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(h.fire).toHaveBeenCalledTimes(2);
    expect(h.fire.mock.calls[1]![1].events.map((e) => e.deliveryId)).toEqual(['plugin:xd/xd-feishu:m2']);
    h.queue.stop();
  });
  it.each(['deferred', 'deferred-after-handoff'] as const)('keeps a reset budget when the run in flight is %s', async (outcome) => {
    const h = setup();
    await h.queue.start();
    await h.queue.accept('s1', event('a'));
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.queue.snapshot('s1').dispatched).toBe(1);
    let defer!: () => void;
    h.fire.mockImplementationOnce(async (_id, _batch, onRunCreated) => {
      await new Promise<void>((resolve) => { defer = resolve; });
      if (outcome === 'deferred-after-handoff') await onRunCreated();
      return { deferred: true };
    });
    await h.queue.accept('s1', event('b'));
    await vi.advanceTimersByTimeAsync(LIMITS.minGapMs);
    expect(h.fire).toHaveBeenCalledTimes(2);
    await h.queue.resetDispatched('s1');
    defer();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.queue.snapshot('s1').dispatched).toBe(0);
    await vi.advanceTimersByTimeAsync(LIMITS.retryMs);
    expect(h.fire).toHaveBeenCalledTimes(3);
    expect(h.fire.mock.calls[2]![1].events.map((e) => e.deliveryId)).toEqual(['b']);
    expect(h.queue.snapshot('s1').dispatched).toBe(1);
    h.queue.stop();
  });
});

describe('ScheduleWebhookQueue model', () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => vi.useRealTimers());

  type FireOutcome = 'ok' | 'deferred' | 'deferred-after-handoff' | 'throws';
  type Op =
    | { kind: 'accept'; duplicateOf?: number }
    | { kind: 'tick'; ms: number }
    | { kind: 'finish'; outcome: FireOutcome }
    | { kind: 'reset' }
    | { kind: 'maxRuns'; maxRuns: number | undefined }
    | { kind: 'pause' }
    | { kind: 'resume' };
  const opArb: fc.Arbitrary<Op> = fc.oneof(
    { weight: 3, arbitrary: fc.record({ kind: fc.constant('accept' as const), duplicateOf: fc.option(fc.nat(9), { nil: undefined, freq: 4 }) }) },
    { weight: 3, arbitrary: fc.record({ kind: fc.constant('tick' as const), ms: fc.constantFrom(LIMITS.debounceMs, LIMITS.retryMs, LIMITS.minGapMs) }) },
    { weight: 4, arbitrary: fc.record({ kind: fc.constant('finish' as const), outcome: fc.constantFrom<FireOutcome>('ok', 'ok', 'ok', 'deferred', 'deferred-after-handoff', 'throws') }) },
    { weight: 1, arbitrary: fc.constant({ kind: 'reset' as const }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('maxRuns' as const), maxRuns: fc.constantFrom(undefined, 1, 2, 3) }) },
    { weight: 1, arbitrary: fc.constant({ kind: 'pause' as const }) },
    { weight: 1, arbitrary: fc.constant({ kind: 'resume' as const }) },
  );

  async function runModel(ops: Op[]): Promise<void> {
    const h = setup();
    let maxRuns: number | undefined;
    let status: 'active' | 'paused' = 'active';
    const schedule = () => ({ id: 's1', status, webhookTrigger: { endpointId: 'e1', ...(maxRuns !== undefined ? { maxRuns } : {}) } } as Schedule);
    h.setSchedule(schedule());
    const inflight: Array<{ batch: { events: ScheduleWebhookEvent[]; omitted: number }; onRunCreated: () => Promise<void>; settle: (outcome: FireOutcome) => Promise<void> }> = [];
    h.fire.mockImplementation((_id, batch, onRunCreated) => new Promise((resolve, reject) => {
      inflight.push({
        batch,
        onRunCreated,
        settle: async (outcome) => {
          if (outcome === 'deferred') return resolve({ deferred: true });
          if (outcome === 'throws') return reject(new Error('preparation failed'));
          try {
            await onRunCreated();
          } catch (error) {
            return reject(error);
          }
          if (outcome === 'ok') {
            effective += 1;
            for (const e of batch.events) {
              expect(delivered.has(e.deliveryId), `delivery ${e.deliveryId} ran twice`).toBe(false);
              delivered.add(e.deliveryId);
            }
            deliveredCount += batch.events.length + batch.omitted;
            expect(status, 'a run was handed off while paused').toBe('active');
            resolve({});
          } else {
            resolve({ deferred: true });
          }
        },
      });
      expect(inflight.length, 'two runs in flight').toBe(1);
    }));
    let effective = 0;
    let deliveredCount = 0;
    let immediatelyIgnored = 0;
    const delivered = new Set<string>();
    const ids: string[] = [];
    await h.queue.start();
    for (const op of ops) {
      switch (op.kind) {
        case 'accept': {
          const id = op.duplicateOf !== undefined && ids.length ? ids[op.duplicateOf % ids.length]! : `d${ids.length}`;
          if (!ids.includes(id)) ids.push(id);
          const result = await h.queue.accept('s1', event(id));
          if (result === 'ignored') immediatelyIgnored += 1;
          break;
        }
        case 'tick':
          await vi.advanceTimersByTimeAsync(op.ms);
          break;
        case 'finish': {
          const run = inflight.shift();
          if (run) await run.settle(op.outcome);
          break;
        }
        case 'reset':
          await h.queue.resetDispatched('s1');
          effective = 0;
          break;
        case 'maxRuns':
          maxRuns = op.maxRuns;
          h.setSchedule(schedule());
          await h.queue.resetDispatched('s1');
          effective = 0;
          break;
        case 'pause':
          status = 'paused';
          h.setSchedule(schedule());
          await h.queue.discardQueued('s1');
          break;
        case 'resume':
          status = 'active';
          h.setSchedule(schedule());
          await h.queue.resetDispatched('s1');
          effective = 0;
          break;
      }
      await vi.advanceTimersByTimeAsync(0);
      const snap = h.queue.snapshot('s1');
      expect(snap.dispatched, 'dispatched counter').toBe(effective);
      if (maxRuns !== undefined) expect(effective, 'maxRuns exceeded').toBeLessThanOrEqual(maxRuns);
      const endpoint = h.saved().endpoints.s1;
      if (endpoint) {
        const queued = endpoint.pending.length + endpoint.omitted
          + (endpoint.preparing ? endpoint.preparing.events.length + endpoint.preparing.omitted : 0);
        expect(endpoint.received, 'event conservation').toBe(deliveredCount + (endpoint.ignored - immediatelyIgnored) + queued);
      }
    }
    h.queue.stop();
  }

  it('keeps counters, the maxRuns breaker and accepted events consistent under arbitrary interleavings', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { maxLength: 60, size: 'max' }), runModel),
      { seed: Number(process.env.INVARIANT_SEED ?? 0x4c30), numRuns: Number(process.env.INVARIANT_RUNS ?? 80) },
    );
  });

  it('prunes expired receipts on inactive endpoints when another endpoint persists state', async () => {
    const now = 10_000_000_000;
    vi.setSystemTime(now);
    const h = setup({
      endpoints: {
        pausedSchedule: {
          endpointId: 'ep-paused',
          pending: [],
          omitted: 0,
          received: 42,
          ignored: 3,
          dispatched: 7,
          lastReceivedAt: now - LIMITS.receiptTtlMs - 60_000,
          receipts: {
            expiredExact: now - LIMITS.receiptTtlMs,
            expiredOld: now - LIMITS.receiptTtlMs - 1_000,
            stillFresh: now - LIMITS.receiptTtlMs + 1_000,
          },
        },
      },
    });
    await h.queue.start();
    expect(await h.queue.accept('s1', event('active-1'))).toBe('queued');
    const savedPaused = h.saved().endpoints.pausedSchedule;
    expect(savedPaused).toMatchObject({
      endpointId: 'ep-paused',
      received: 42,
      ignored: 3,
      dispatched: 7,
      lastReceivedAt: now - LIMITS.receiptTtlMs - 60_000,
    });
    expect(savedPaused?.receipts).toEqual({
      stillFresh: now - LIMITS.receiptTtlMs + 1_000,
    });
    expect(h.saved().endpoints.s1?.receipts).toEqual({ 'active-1': now });
    h.queue.stop();
  });

  describe('events that arrived before this receiver first opened', () => {
    const waiting = (...ids: string[]): ScheduleWebhookQueueState => ({ endpoints: { s1: {
      endpointId: 'e1', pending: ids.map(id => event(id)), omitted: 2, firstPendingAt: Date.now(), received: ids.length, ignored: 0, receipts: {},
    } } });

    it('are recorded once as skipped, never run, and later events run normally across restarts', async () => {
      const skipBacklog = vi.fn(async () => {});
      const initial = waiting('old-1', 'old-2');
      vi.setSystemTime(Date.now() + 60_000);
      const h = setup(initial, skipBacklog);
      await h.queue.start();
      await vi.advanceTimersByTimeAsync(LIMITS.minGapMs);
      expect(skipBacklog.mock.calls).toEqual([['s1']]);
      expect(h.fire).not.toHaveBeenCalled();
      expect(h.saved().endpoints.s1).toMatchObject({ pending: [], omitted: 0, ignored: 2 });

      const late = { ...event('late'), receivedAt: h.saved().openedAt! - 1 };
      expect(await h.queue.acceptBatch('s1', [late, event('new')], 0, 'e1')).toEqual(['queued', 'queued']);
      h.queue.stop();
      const next = setup(h.saved(), skipBacklog);
      const openedAt = h.saved().openedAt;
      await next.queue.start();
      await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
      expect(next.fire.mock.calls.map(([, batch]) => batch.events.map(item => item.deliveryId))).toEqual([['new']]);
      expect(next.saved().openedAt).toBe(openedAt);
      expect(skipBacklog).toHaveBeenCalledTimes(2);
    });

    it('stay queued until the skip is recorded', async () => {
      const skipBacklog = vi.fn(async () => {}).mockRejectedValueOnce(new Error('disk full'));
      const initial = waiting('old');
      vi.setSystemTime(Date.now() + 60_000);
      const h = setup(initial, skipBacklog);
      await h.queue.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.saved().endpoints.s1!.pending).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(LIMITS.retryMs);
      expect(skipBacklog).toHaveBeenCalledTimes(2);
      expect(h.saved().endpoints.s1!.pending).toEqual([]);
      expect(h.fire).not.toHaveBeenCalled();
    });

    it('still run for plugin events and for a receiver that keeps its own backlog', async () => {
      const skipBacklog = vi.fn(async () => {});
      const initial = waiting();
      initial.endpoints.s1!.pending = [{ ...event('plugin'), source: 'plugin:public/tickets' }];
      const schedule = { id: 's1', status: 'active', webhookTrigger: { endpointId: 'e1',
        source: { preset: 'plugin', sources: [{ plugin: 'public/tickets', events: ['check_suite'] }] } } } as Schedule;
      vi.setSystemTime(Date.now() + 60_000);
      const plugins = setup(initial, skipBacklog);
      plugins.setSchedule(schedule);
      await plugins.queue.start();
      const desktop = setup({ ...waiting('kept'), openedAt: Date.now() + 1 });
      await desktop.queue.start();
      await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
      expect(skipBacklog).not.toHaveBeenCalled();
      expect(plugins.fire).toHaveBeenCalledTimes(1);
      expect(desktop.fire).toHaveBeenCalledTimes(1);
    });
  });

  describe('a run the receiver stopped before it could start', () => {
    const stoppedWhilePreparing = async (runStarted: ScheduleWebhookQueueDeps['runStarted']) => {
      const h = setup({ endpoints: { s1: { endpointId: 'e1', pending: [], omitted: 0, received: 0, ignored: 0, receipts: {}, dispatched: 4 } } }, undefined, runStarted);
      let settle!: (result: { deferred?: boolean }) => void;
      h.fire.mockImplementation(async (_id, _batch, onRunCreated) => {
        await onRunCreated('run-1');
        return new Promise(resolve => { settle = resolve; });
      });
      await h.queue.start();
      await h.queue.acceptBatch('s1', [event('d1')], 3, 'e1');
      await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
      expect(h.saved().endpoints.s1).toMatchObject({ pending: [], dispatched: 5, dispatching: { runId: 'run-1' } });
      h.queue.stop();
      settle({ deferred: true });
      await vi.advanceTimersByTimeAsync(0);
      return h.saved();
    };

    it.each([0, 45_000])('recovers a lone dispatch once after the configured cooldown (%s ms)', async cooldownMs => {
      const next = setup(await stoppedWhilePreparing(async () => false), undefined, async () => false);
      next.setSchedule({ id: 's1', status: 'active', webhookTrigger: { endpointId: 'e1', cooldownMs } } as Schedule);
      await next.queue.start();
      await vi.advanceTimersByTimeAsync(Math.max(LIMITS.debounceMs, cooldownMs) - 1);
      expect(next.fire).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(next.fire).toHaveBeenCalledTimes(1);
      expect(next.saved().endpoints.s1!.dispatching).toBeUndefined();
      await vi.advanceTimersByTimeAsync(LIMITS.minGapMs);
      expect(next.fire).toHaveBeenCalledTimes(1);
      next.queue.stop();
    });

    it('gives its events back to the next receiver, which runs them once', async () => {
      const runStarted = vi.fn(async () => false);
      const next = setup(await stoppedWhilePreparing(runStarted), undefined, runStarted);
      next.fire.mockImplementation(async (_id, _batch, onRunCreated) => { await onRunCreated('run-2'); return {}; });
      next.isBusy.mockReturnValueOnce(true);
      await next.queue.start();
      await vi.advanceTimersByTimeAsync(LIMITS.minGapMs);
      expect(runStarted).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(LIMITS.minGapMs);
      expect(runStarted.mock.calls).toEqual([['s1', 'run-1']]);
      expect(next.fire.mock.calls.map(([, batch]) => [batch.events.map(item => item.deliveryId), batch.omitted])).toEqual([[['d1'], 3]]);
      expect(next.saved().endpoints.s1!.dispatching).toBeUndefined();
      expect(next.saved().endpoints.s1!.dispatched).toBe(5);
      next.queue.stop();
    });

    it('keeps the events out when the run did start, the address changed or the automation is paused', async () => {
      const saved = await stoppedWhilePreparing(async () => false);
      const started = setup(structuredClone(saved), undefined, async () => true);
      const moved = setup(structuredClone(saved), undefined, async () => false);
      moved.setSchedule({ id: 's1', status: 'active', webhookTrigger: { endpointId: 'e2' } } as Schedule);
      const paused = setup(structuredClone(saved), undefined, async () => false);
      paused.setSchedule({ id: 's1', status: 'paused', webhookTrigger: { endpointId: 'e1' } } as Schedule);
      for (const h of [started, moved, paused]) await h.queue.start();
      await vi.advanceTimersByTimeAsync(LIMITS.minGapMs * 3);
      for (const h of [started, moved, paused]) {
        expect(h.fire).not.toHaveBeenCalled();
        expect(h.saved().endpoints.s1!.dispatching).toBeUndefined();
        expect(h.saved().endpoints.s1!.pending).toEqual([]);
        h.queue.stop();
      }
      expect(started.saved().endpoints.s1!.dispatched).toBe(5);
    });
  });
});

describe('scheduleWebhookEventMatches', () => {
  it.each([
    [undefined, true],
    [[], true],
    [['pull_request'], true],
    [['pull_request.closed'], true],
    [['pull_request.opened'], false],
    [['issues'], false],
  ])('filter %j -> %s for pull_request.closed', (allowed, expected) => {
    expect(scheduleWebhookEventMatches(allowed, { event: 'pull_request', action: 'closed' })).toBe(expected);
  });
});
