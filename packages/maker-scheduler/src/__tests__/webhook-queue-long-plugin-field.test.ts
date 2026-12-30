import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLUGIN_EVENT_LIMITS } from '../plugin-events.js';
import { SCHEDULE_WEBHOOK_LIMITS, ScheduleWebhookQueue, type ScheduleWebhookQueueDeps } from '../webhook-queue.js';
import type { Schedule } from '../types.js';

describe('plugin events with fields longer than the persisted limit', () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
  afterEach(() => vi.useRealTimers());

  it('runs the automation when the contains keyword sits past the persisted prefix', async () => {
    const schedule = {
      id: 's1',
      status: 'active',
      webhookTrigger: {
        endpointId: 'e1',
        source: {
          preset: 'plugin',
          sources: [{ plugin: 'public/chat', filters: [{ field: 'body', operator: 'contains', value: 'urgent' }] }],
        },
      },
    } as Schedule;
    const fire = vi.fn<ScheduleWebhookQueueDeps['fire']>(async (_id, _batch, onRunCreated) => {
      await onRunCreated();
      return {};
    });
    const queue = new ScheduleWebhookQueue({
      load: async () => ({ endpoints: {} }),
      save: async () => undefined,
      getSchedule: async () => schedule,
      isBusy: () => false,
      fire,
      now: () => Date.now(),
    });
    const message = (id: string, body: string) => ({ id, type: 'message.received', occurredAt: 1, data: { body } });
    const padding = 'x'.repeat(PLUGIN_EVENT_LIMITS.persistedFieldValueChars);
    await queue.start();

    expect(await queue.acceptPlugin('s1', 'public/chat', message('m1', `${padding} other`), 'e1')).toBe('filtered');
    expect(await queue.acceptPlugin('s1', 'public/chat', message('m2', `${padding} URGENT`), 'e1')).toBe('queued');
    await vi.advanceTimersByTimeAsync(SCHEDULE_WEBHOOK_LIMITS.debounceMs);

    expect(fire).toHaveBeenCalledTimes(1);
    expect(fire.mock.calls[0]![1].events.map((event) => event.deliveryId)).toEqual(['plugin:public/chat:m2']);
    expect(queue.snapshot('s1')).toMatchObject({ received: 1, ignored: 0, dispatched: 1 });
    queue.stop();
  });
});
