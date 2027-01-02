import { afterEach, expect, it, vi } from 'vitest';
import { observeCrashWork, observeDiskWrite, observeHistoryPending, observeRelayEvent, sampleCrashWork } from './androidCrashWork';
import { createCrashSceneSampler } from './androidCrashScene';

afterEach(() => {
  observeCrashWork();
  vi.useRealTimers();
});

it('measures completed file writes and explicit timeouts independently of queue depth and relay callbacks', () => {
  vi.useFakeTimers();
  const notify = vi.fn();
  observeCrashWork(notify);
  const finish = observeHistoryPending()!;
  const second = observeHistoryPending()!;
  const write = observeDiskWrite()!;
  observeRelayEvent('retry');
  observeRelayEvent('reconnected');
  vi.advanceTimersByTime(190);
  write({ code: 'ETIMEDOUT', message: 'private' });
  finish();
  expect(sampleCrashWork('online')).toBe('23121131');
  vi.advanceTimersByTime(1000);
  expect(sampleCrashWork('connecting')).toBe('141100uu');
  observeCrashWork();
  second();
  expect(observeHistoryPending()).toBeUndefined();
  expect(sampleCrashWork('online')).toBe('3uuuuuuu');
});

it('coalesces background work and does not poll idle background processes', () => {
  vi.useFakeTimers();
  const write = vi.fn();
  const sampler = createCrashSceneSampler(write);
  sampler.observe('background', '/plugins');
  observeCrashWork(sampler.work);
  for (let i = 0; i < 500; i++) observeRelayEvent('retry');
  expect(write).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(120_000);
  expect(write).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
  sampler.reset();
});
