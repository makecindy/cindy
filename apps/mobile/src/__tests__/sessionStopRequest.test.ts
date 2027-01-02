import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createArrivingSessionStops } from '@/session/arrivingSessionStops';
import type { DurableOutboxRecord } from '@/session/durableOutbox';
import { isOutboxMessageLeaving, unacknowledgedOutboxClientIds } from '@/session/sessionOutbox';
import { createSessionStopRequests, STOP_SETTLE_MS } from '@/session/sessionStopRequest';

const target = { deviceId: 'mac', sessionId: 'task' };
const online = { relayOnline: true, targetAvailable: true, deviceUnresponsive: false, autoRecoveringError: false, syncInProgress: false };
const record = (clientId: string, patch: Partial<DurableOutboxRecord> = {}) => ({
  version: 1, accountId: 'account', deviceId: target.deviceId, createdAt: 1, uploads: [],
  item: { clientId, sessionId: target.sessionId }, state: 'queued', ...patch,
}) as unknown as DurableOutboxRecord;
const handedOff = { state: 'host-owned', retrySafe: true } as const;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function arrivals(paused = false) {
  const requests = createSessionStopRequests();
  let records: DurableOutboxRecord[] = [];
  const stop = vi.fn(async () => undefined);
  const check = createArrivingSessionStops({
    requests, records: () => records, alreadyPaused: () => paused, stop: () => stop,
  });
  return { requests, stop, show(next: DurableOutboxRecord[]) { records = next; check(); } };
}

it('stops a message only once it reaches the computer, and leaves a newer message alone', async () => {
  const { requests, stop, show } = arrivals();
  requests.begin(target, ['first']);
  show([record('first', { state: 'sending', enqueueStarted: true })]);
  expect(stop).not.toHaveBeenCalled();
  expect(requests.phase(target)).toBe('requested');
  show([record('first', handedOff), record('newer', { state: 'sending', enqueueStarted: true })]);
  expect(stop).toHaveBeenCalledOnce();
  show([record('first', handedOff), record('newer', handedOff)]);
  expect(stop).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(0);
  expect(requests.phase(target)).toBe('delivered');
});

it('waits for a message that is still being saved and covers one that left the outbox straight away', () => {
  const { requests, stop, show } = arrivals();
  requests.begin(target, ['saving']);
  show([]);
  expect(stop).not.toHaveBeenCalled();
  show([record('saving', { state: 'sending', enqueueStarted: true })]);
  show([]);
  expect(stop).toHaveBeenCalledOnce();
});

it.each([
  ['deleted', record('gone', { state: 'confirming', cancelRequested: true })],
  ['failed before leaving the phone', record('gone', { state: 'failed', enqueueStarted: false })],
])('drops the pending stop when the message was %s', (_label, gone) => {
  const { requests, stop, show } = arrivals();
  requests.begin(target, ['gone']);
  show([gone]);
  show([]);
  expect(stop).not.toHaveBeenCalled();
  expect(requests.phase(target)).toBeNull();
});

it('lets a message through when the queue is resumed before it arrives', () => {
  const { requests, stop, show } = arrivals();
  requests.begin(target, ['resumed']);
  show([record('resumed', { state: 'sending', enqueueStarted: true })]);
  requests.cancel(target);
  show([record('resumed', handedOff)]);
  expect(stop).not.toHaveBeenCalled();
});

it('does not send a second stop when the computer already holds the message in a paused queue', () => {
  const { requests, stop, show } = arrivals(true);
  requests.begin(target, ['held']);
  show([record('held', handedOff)]);
  expect(stop).not.toHaveBeenCalled();
  expect(requests.phase(target)).toBe('delivered');
});

it('brings Stop back when the run outlives a delivered stop, and when a new message is sent', async () => {
  const requests = createSessionStopRequests();
  await requests.deliver(target, async () => undefined);
  expect(requests.phase(target)).toBe('delivered');
  await vi.advanceTimersByTimeAsync(STOP_SETTLE_MS);
  expect(requests.phase(target)).toBeNull();
  requests.begin(target, ['waiting']);
  requests.yieldToNewSend(target);
  expect(requests.phase(target)).toBeNull();
  expect(requests.takeArrival(target, 'waiting')).toBe(true);
  requests.reset();
});

it('offers Stop while a reachable computer is receiving a message, not while it is offline or the send failed', () => {
  expect(isOutboxMessageLeaving([record('a')], target, online)).toBe(true);
  expect(isOutboxMessageLeaving([record('a')], target, { ...online, targetAvailable: false })).toBe(false);
  expect(isOutboxMessageLeaving([record('a', { state: 'failed' })], target, online)).toBe(false);
  expect(isOutboxMessageLeaving([record('a', handedOff)], target, online)).toBe(false);
  expect(unacknowledgedOutboxClientIds([
    record('sent', handedOff), record('moving', { state: 'confirming', enqueueStarted: true }),
    record('failed', { state: 'failed' }), record('deleted', { cancelRequested: true }), record('next'),
  ], target)).toEqual(['moving', 'next']);
});

it('sends Stop again once a Resume or Retry pressed before it is accepted, and not when it is refused', async () => {
  const requests = createSessionStopRequests();
  const stop = vi.fn(async () => undefined);
  await requests.deliver(target, stop);
  expect(stop).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(STOP_SETTLE_MS);

  const accepted = Promise.withResolvers<string>();
  const resuming = requests.track(target, () => accepted.promise);
  requests.begin(target);
  await requests.deliver(target, stop);
  expect(stop).toHaveBeenCalledTimes(2);
  accepted.resolve('ok');
  await expect(resuming).resolves.toBe('ok');
  await vi.advanceTimersByTimeAsync(0);
  expect(stop).toHaveBeenCalledTimes(3);

  const untouched = await requests.track(target, async () => 'fine');
  expect(untouched).toBe('fine');
  expect(stop).toHaveBeenCalledTimes(3);

  const refused = Promise.withResolvers<string>();
  const failing = requests.track(target, () => refused.promise);
  requests.begin(target);
  refused.reject(new Error('offline'));
  await expect(failing).rejects.toThrow('offline');
  await vi.advanceTimersByTimeAsync(0);
  expect(stop).toHaveBeenCalledTimes(3);
  requests.reset();
});
