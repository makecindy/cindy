import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SCHEDULE_WEBHOOK_LIMITS as LIMITS,
  ScheduleWebhookQueue,
  scheduleWebhookEventMatches,
  type ScheduleWebhookQueueDeps,
  type ScheduleWebhookQueueState,
} from '../webhook-queue.js';
import type { Schedule, ScheduleWebhookEvent } from '../types.js';

// 测试价值
// - 生产入口与可观察结果：ScheduleWebhookQueue 公开方法；断言任务何时运行、拿到哪些事件、落盘内容。
// - 规则依据：docs/product-rules/schedule-webhook-trigger.md 的门铃、合并和重启语义。
// - 现有覆盖缺口：新模块。
// - 最小失败输入：一批连续事件、任务忙时顺延、落盘失败、重启。
// - tier：unit，假时钟与内存存储。

const event = (deliveryId: string, name = 'check_suite'): ScheduleWebhookEvent => ({ deliveryId, event: name, receivedAt: Date.now() });

function setup(initial?: ScheduleWebhookQueueState) {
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

  // Rule: docs/product-rules/plugin-event-triggers.md. A plugin event wakes only automations that
  // chose that plugin (and event/conditions); it never wakes ordinary Webhook or GitHub App tasks,
  // and messages the automation sent itself are not dropped by the host.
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
    // An ordinary Webhook task never accepts a plugin-sourced doorbell.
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

  // 2026-11-24, docs/product-rules/schedule-webhook-trigger.md: a specific Issue is the App source
  // narrowed to one number; other items in the same repository must not wake the automation.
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

  // 2026-11-24: an address sender narrowed to one GitLab issue ignores other items and other projects
  // that may reuse the same receiver address.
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

  // PR #9378 / security review: old on-disk recovery markers carry no scope.
  // Exercise restart through the real queue, including interrupted preparation.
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
    // The deferral resolves only after 'b' arrived, which replaces the endpoint record.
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

  // PR #8470: preparation can hang/throw before insertRun. Existing restart coverage
  // only stopped an already-started run. Unit: restart from the last durable snapshot.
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

  // PR #8470: a failed pump write must not let a later accept persist an empty
  // batch. Unit: one failed save followed by a new event and a successful retry.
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

  // Unit: handoff and deferred restoration are two distinct durability boundaries;
  // failure at either must retain the batch, including an event arriving meanwhile.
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

  // PR #8470, unit: the existing pause test stops before preparation begins.
  // A delayed remote refresh / run insertion can outlive that first state check.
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

  // PR #8470, unit: a revoked route must not own a batch after a restart or
  // delayed reconciliation. Existing restart cases keep the same route.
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

  // The old attempt may reject its handoff or return a no-effects deferral
  // after forget() and a new arrival. Neither may restore its batch over the new queue.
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
      // Account release/restore can retain the local route id.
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

  // PR #8470 / discussion_r4488736908, unit: cached filters and reads performed
  // before queued saves finish miss edits. Admit against the current trigger
  // after earlier writes, and do not move a batch into a replacement route.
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

  // PR #8470 / discussion_r4488736912, unit: the former count test did not
  // replay a committed server batch after restart. Receipts must cover its count.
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

  // Rule: docs/product-rules/plugin-event-triggers.md (2026-11-30). Plugin events use the shorter
  // 15s cooldown (pluginMinGapMs) so chat follow-ups do not stall for 5 minutes, while ordinary
  // webhooks retain the 5-minute minGapMs.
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

  // Rule: docs/product-rules/plugin-event-triggers.md (2026-11-30). maxRuns bounds event-triggered
  // runs, invokes onMaxRunsReached once the Nth run hands off, ignores further events until
  // resetDispatched, and does not count deferred retries.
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

    // Deferred first attempt must not burn a run slot.
    h.fire.mockImplementationOnce(async (_id, _batch, onRunCreated) => {
      await onRunCreated();
      return { deferred: true };
    });
    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm1', type: 'message.received', occurredAt: 1, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).toHaveBeenCalledTimes(1);
    expect(h.onMaxRunsReached).not.toHaveBeenCalled();

    // Retry succeeds -> dispatched = 1.
    await vi.advanceTimersByTimeAsync(LIMITS.retryMs);
    expect(h.fire).toHaveBeenCalledTimes(2);
    expect(h.queue.snapshot('s1').dispatched).toBe(1);
    expect(h.onMaxRunsReached).not.toHaveBeenCalled();

    // Second run succeeds -> dispatched = 2 == maxRuns -> circuit breaker triggers.
    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm2', type: 'message.received', occurredAt: 2, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(h.fire).toHaveBeenCalledTimes(3);
    expect(h.onMaxRunsReached).toHaveBeenCalledWith('s1', { maxRuns: 2, dispatched: 2 });
    expect(h.queue.snapshot('s1')).toMatchObject({ dispatched: 2, limitReachedAt: expect.any(Number) });

    // Further events are ignored even before pause finishes persisting.
    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm3', type: 'message.received', occurredAt: 3, data: {} }, 'e1')).toBe('ignored');
    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(h.fire).toHaveBeenCalledTimes(3);

    // After resetDispatched (resume), a fresh budget is available.
    await h.queue.resetDispatched('s1');
    expect(h.queue.snapshot('s1')).toMatchObject({ dispatched: 0 });
    expect(h.queue.snapshot('s1').limitReachedAt).toBeUndefined();
    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm4', type: 'message.received', occurredAt: 4, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(h.fire).toHaveBeenCalledTimes(4);
    h.queue.stop();
  });

  // PR #14096 review r4736488955 (unit): previous maxRuns test deferred with an empty
  // pending queue. A second event arriving before onRunCreated must survive when the
  // final-budget run defers, instead of being discarded inside onRunCreated.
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

    // Arrives into pending while the first batch is preparing its final maxRuns attempt.
    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm2', type: 'message.received', occurredAt: 2, data: {} }, 'e1')).toBe('queued');
    releasePrep();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.onMaxRunsReached).not.toHaveBeenCalled();
    expect(h.queue.snapshot('s1')).toMatchObject({ dispatched: 0, ignored: 0 });
    expect(h.queue.snapshot('s1').limitReachedAt).toBeUndefined();

    // Retry must include both m1 and m2, then finalize maxRuns once the run actually completes.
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

  // PR #14096 review r4736488945 (unit): previous maxRuns test resolved fire synchronously.
  // Raising or clearing maxRuns while the Nth run is executing must not let the stale
  // closure pause the updated schedule or discard events queued under the new budget.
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

    // User raises or clears maxRuns while the run is still in progress.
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

    // The newly accepted m2 must not have been discarded and runs after the 15s plugin cooldown.
    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(h.fire).toHaveBeenCalledTimes(2);
    expect(h.fire.mock.calls[1]![1].events.map((e) => e.deliveryId)).toEqual(['plugin:xd/xd-feishu:m2']);
    h.queue.stop();
  });

  // Concurrent event-triggered dispatch (PR #14678 review): a schedule with maxConcurrency > 1
  // releases the pump lock after durable handoff so subsequent batches (past minGapMs) run concurrently
  // up to maxConcurrency, holds at the cap, and still enforces maxRuns.
  it('dispatches concurrent batches up to maxConcurrency without waiting for earlier fire() calls to settle', async () => {
    const h = setup();
    const finishRuns: Array<() => void> = [];
    let inflight = 0;
    h.isBusy.mockImplementation((_id, maxConcurrency = 1) => inflight >= maxConcurrency);
    h.fire.mockImplementation(async (_id, _batch, onRunCreated) => {
      inflight += 1;
      await onRunCreated();
      try {
        await new Promise<void>((resolve) => {
          finishRuns.push(resolve);
        });
      } finally {
        inflight -= 1;
      }
      return {};
    });
    h.setSchedule({
      id: 's1',
      status: 'active',
      maxConcurrency: 2,
      webhookTrigger: {
        endpointId: 'e1',
        source: { preset: 'plugin', sources: [{ plugin: 'xd/xd-feishu' }] },
        maxRuns: 3,
      },
    } as Schedule);
    await h.queue.start();

    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm1', type: 'message.received', occurredAt: 1, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).toHaveBeenCalledTimes(1);
    expect(inflight).toBe(1);

    // Event #2 arrives while run #1 is still in flight; after plugin cooldown it starts concurrently (2/2).
    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm2', type: 'message.received', occurredAt: 2, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(h.fire).toHaveBeenCalledTimes(2);
    expect(inflight).toBe(2);

    // Event #3 arrives while 2/2 are active; held at maxConcurrency cap until one finishes.
    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm3', type: 'message.received', occurredAt: 3, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(h.fire).toHaveBeenCalledTimes(2);

    // Finish run #1 -> slot opens and run #3 launches immediately; reaching maxRuns=3 pauses on completion.
    finishRuns[0]!();
    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(h.fire).toHaveBeenCalledTimes(3);

    finishRuns[1]!();
    finishRuns[2]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.onMaxRunsReached).toHaveBeenCalledWith('s1', { maxRuns: 3, dispatched: 3 });
    h.queue.stop();
  });

  // PR #14678 Greptile P1 #1: when maxConcurrency=2 and maxRuns=2, finishing run #1 while run #2
  // is still in flight must NOT trigger onMaxRunsReached/pause until run #2 finishes as well.
  it('waits for all concurrently budgeted runs to finish before firing onMaxRunsReached', async () => {
    const h = setup();
    const finishRuns: Array<() => void> = [];
    let inflight = 0;
    h.isBusy.mockImplementation((_id, maxConcurrency = 1) => inflight >= maxConcurrency);
    h.fire.mockImplementation(async (_id, _batch, onRunCreated) => {
      inflight += 1;
      await onRunCreated();
      try {
        await new Promise<void>((resolve) => {
          finishRuns.push(resolve);
        });
      } finally {
        inflight -= 1;
      }
      return {};
    });
    h.setSchedule({
      id: 's1',
      status: 'active',
      maxConcurrency: 2,
      webhookTrigger: {
        endpointId: 'e1',
        source: { preset: 'plugin', sources: [{ plugin: 'xd/xd-feishu' }] },
        maxRuns: 2,
      },
    } as Schedule);
    await h.queue.start();

    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm1', type: 'message.received', occurredAt: 1, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).toHaveBeenCalledTimes(1);

    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm2', type: 'message.received', occurredAt: 2, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(h.fire).toHaveBeenCalledTimes(2);

    // Budget is exhausted; a 3rd event is ignored instead of starting another run.
    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm3', type: 'message.received', occurredAt: 3, data: {} }, 'e1')).toBe('ignored');

    // Run #1 completes while run #2 is still running -> must NOT pause yet.
    finishRuns[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.onMaxRunsReached).not.toHaveBeenCalled();
    expect(h.queue.snapshot('s1').limitReachedAt).toBeUndefined();

    // Run #2 completes -> all budgeted runs settled, now onMaxRunsReached fires.
    finishRuns[1]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.onMaxRunsReached).toHaveBeenCalledTimes(1);
    expect(h.onMaxRunsReached).toHaveBeenCalledWith('s1', { maxRuns: 2, dispatched: 2 });
    expect(h.queue.snapshot('s1').limitReachedAt).toBeDefined();
    h.queue.stop();
  });

  // PR #14678 Greptile P1 #2: when a concurrent run returns deferred after handoff and the restore
  // save fails, keep the batch in memory without clobbering sibling runs and replay once saving recovers.
  it('retains a post-handoff deferred concurrent batch across a failed save and replays it on recovery', async () => {
    const h = setup();
    let finishFirst!: () => void;
    let failNextSave = false;
    const realSave = h.save.getMockImplementation()!;
    h.save.mockImplementation(async (state) => {
      if (failNextSave) {
        failNextSave = false;
        throw new Error('disk full');
      }
      return realSave(state);
    });
    let inflight = 0;
    let callCount = 0;
    h.isBusy.mockImplementation((_id, maxConcurrency = 1) => inflight >= maxConcurrency);
    h.fire.mockImplementation(async (_id, _batch, onRunCreated) => {
      callCount += 1;
      const current = callCount;
      inflight += 1;
      await onRunCreated();
      try {
        if (current === 1) {
          await new Promise<void>((resolve) => {
            finishFirst = resolve;
          });
          return {};
        }
        if (current === 2) {
          failNextSave = true;
          return { deferred: true };
        }
        return {};
      } finally {
        inflight -= 1;
      }
    });
    h.setSchedule({
      id: 's1',
      status: 'active',
      maxConcurrency: 2,
      webhookTrigger: {
        endpointId: 'e1',
        source: { preset: 'plugin', sources: [{ plugin: 'xd/xd-feishu' }] },
        maxRuns: 3,
      },
    } as Schedule);
    await h.queue.start();

    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm1', type: 'message.received', occurredAt: 1, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).toHaveBeenCalledTimes(1);

    // Run #2 hands off concurrently, returns deferred, and its restore save throws.
    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm2', type: 'message.received', occurredAt: 2, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(h.fire).toHaveBeenCalledTimes(2);

    // Once saving recovers, the scheduled retry restores m2, refunds its budget slot, and replays it.
    await vi.advanceTimersByTimeAsync(LIMITS.retryMs);
    expect(h.fire).toHaveBeenCalledTimes(3);
    expect(h.fire.mock.calls[2]![1].events.map((e) => e.deliveryId)).toEqual(['plugin:xd/xd-feishu:m2']);

    finishFirst();
    await vi.advanceTimersByTimeAsync(0);
    // Two runs actually executed (m1 and replayed m2); sibling m1's count was preserved and m2's deferred slot refunded.
    expect(h.queue.snapshot('s1').dispatched).toBe(2);
    expect(h.onMaxRunsReached).not.toHaveBeenCalled();
    h.queue.stop();
  });

  // PR #14678 Codex P2: pre-handoff failure on concurrent batch B must not overwrite live
  // dispatched=0 refunded by sibling batch A's deferral with B's stale previousDispatched=1.
  it('preserves live dispatched count when a concurrent batch fails before handoff after a sibling deferred', async () => {
    const h = setup();
    let deferA!: () => void;
    let failB!: () => void;
    let inflight = 0;
    let callCount = 0;
    h.isBusy.mockImplementation((_id, maxConcurrency = 1) => inflight >= maxConcurrency);
    h.fire.mockImplementation(async (_id, _batch, onRunCreated) => {
      callCount += 1;
      const current = callCount;
      inflight += 1;
      try {
        if (current === 1) {
          await onRunCreated();
          await new Promise<void>((resolve) => {
            deferA = resolve;
          });
          return { deferred: true };
        }
        if (current === 2) {
          // Wait before calling onRunCreated, then fail pre-handoff.
          await new Promise<void>((resolve) => {
            failB = resolve;
          });
          throw new Error('pre-handoff error');
        }
        await onRunCreated();
        return {};
      } finally {
        inflight -= 1;
      }
    });
    h.setSchedule({
      id: 's1',
      status: 'active',
      maxConcurrency: 2,
      webhookTrigger: {
        endpointId: 'e1',
        source: { preset: 'plugin', sources: [{ plugin: 'xd/xd-feishu' }] },
        maxRuns: 2,
      },
    } as Schedule);
    await h.queue.start();

    // Batch A hands off -> dispatched = 1.
    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm1', type: 'message.received', occurredAt: 1, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.debounceMs);
    expect(h.fire).toHaveBeenCalledTimes(1);
    expect(h.queue.snapshot('s1').dispatched).toBe(1);

    // Batch B enters fire() before onRunCreated (captures previousDispatched = 1).
    expect(await h.queue.acceptPlugin('s1', 'xd/xd-feishu', { id: 'm2', type: 'message.received', occurredAt: 2, data: {} }, 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(LIMITS.pluginMinGapMs);
    expect(h.fire).toHaveBeenCalledTimes(2);

    // Batch A returns deferred -> refunds dispatched from 1 back to 0.
    deferA();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.queue.snapshot('s1').dispatched).toBe(0);

    // Batch B fails pre-handoff -> must NOT restore stale previousDispatched=1.
    failB();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.queue.snapshot('s1').dispatched).toBe(0);

    // Next retry executes the restored events as the first real run (dispatched = 1 < maxRuns = 2), no premature pause.
    await vi.advanceTimersByTimeAsync(LIMITS.retryMs);
    expect(h.fire).toHaveBeenCalledTimes(3);
    expect(h.queue.snapshot('s1').dispatched).toBe(1);
    expect(h.onMaxRunsReached).not.toHaveBeenCalled();
    h.queue.stop();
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
