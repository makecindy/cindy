import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { beforeEach, expect, it, vi } from 'vitest';
import { hasWorkerAttention, markWorkerAttention, __resetWorkerAttentionStoreForTest } from '../workerAttentionStore';
import { switchOrcaWorkerFocus } from '../workerSelectionActions';

const { switchFocus, toastError } = vi.hoisted(() => ({
  switchFocus: vi.fn<(input: { leadSessionId: string; workerIdOrLabel: string }) => Promise<void>>(),
  toastError: vi.fn(),
}));
vi.mock('@/lib/makerTransport', () => ({ orcaWorkflowsFor: () => ({ switchFocus }) }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({ getSessionDeviceId: () => 'device-a' }));
vi.mock('@/lib/toast', () => ({ toast: { error: toastError } }));

function options() {
  return { isDone: true, acknowledgeDone: vi.fn(async () => true), refresh: vi.fn(async () => undefined) };
}

beforeEach(() => {
  switchFocus.mockReset().mockResolvedValue(undefined);
  toastError.mockClear();
  __resetWorkerAttentionStoreForTest();
  setDataOwnerGeneration('owner-a');
});

it('keeps one RPC in flight, drops the middle click and skips all work after a stale failure', async () => {
  const firstRpc = Promise.withResolvers<void>();
  const lastRpc = Promise.withResolvers<void>();
  switchFocus.mockReturnValueOnce(firstRpc.promise).mockReturnValueOnce(lastRpc.promise);
  const firstOptions = options();
  const middleOptions = options();
  const lastOptions = options();
  markWorkerAttention('one');
  markWorkerAttention('two');
  markWorkerAttention('three');
  const first = switchOrcaWorkerFocus('lead', 'one', firstOptions);
  const middle = switchOrcaWorkerFocus('lead', 'two', middleOptions);
  const last = switchOrcaWorkerFocus('lead', 'three', lastOptions);
  expect(switchFocus.mock.calls.map(([input]) => input.workerIdOrLabel)).toEqual(['one']);
  await expect(middle).resolves.toBe('superseded');
  firstRpc.reject(new Error('late failure'));
  await expect(first).resolves.toBe('superseded');
  expect(switchFocus.mock.calls.map(([input]) => input.workerIdOrLabel)).toEqual(['one', 'three']);
  expect(firstOptions.acknowledgeDone).not.toHaveBeenCalled();
  expect(firstOptions.refresh).not.toHaveBeenCalled();
  expect(middleOptions.acknowledgeDone).not.toHaveBeenCalled();
  expect(middleOptions.refresh).not.toHaveBeenCalled();
  expect(toastError).not.toHaveBeenCalled();
  expect(['one', 'two', 'three'].map(hasWorkerAttention)).toEqual([true, true, true]);
  lastRpc.resolve();
  await expect(last).resolves.toBe('applied');
  expect(lastOptions.acknowledgeDone).toHaveBeenCalledExactlyOnceWith('three');
  expect(lastOptions.refresh).toHaveBeenCalledTimes(1);
  expect(hasWorkerAttention('three')).toBe(false);
  const next = switchOrcaWorkerFocus('lead', 'four', options());
  expect(switchFocus.mock.calls.at(-1)?.[0].workerIdOrLabel).toBe('four');
  await expect(next).resolves.toBe('applied');
});

it('lets a different Lead and a new account proceed while the old scope is in flight', async () => {
  const oldRpc = Promise.withResolvers<void>();
  switchFocus.mockReturnValueOnce(oldRpc.promise);
  const oldOptions = options();
  const old = switchOrcaWorkerFocus('lead-a', 'one', oldOptions);
  const pending = switchOrcaWorkerFocus('lead-a', 'two', options());
  await expect(switchOrcaWorkerFocus('lead-b', 'three', options())).resolves.toBe('applied');
  setDataOwnerGeneration('owner-b');
  await expect(switchOrcaWorkerFocus('lead-a', 'four', options())).resolves.toBe('applied');
  oldRpc.resolve();
  await expect(old).resolves.toBe('superseded');
  await expect(pending).resolves.toBe('superseded');
  expect(oldOptions.acknowledgeDone).not.toHaveBeenCalled();
  expect(oldOptions.refresh).not.toHaveBeenCalled();
  expect(switchFocus.mock.calls.map(([input]) => input.workerIdOrLabel)).toEqual(['one', 'three', 'four']);
});

it('holds a completion mark until acknowledgement and ignores it if selection moves meanwhile', async () => {
  const ack = Promise.withResolvers<boolean>();
  const first = options();
  first.acknowledgeDone.mockReturnValue(ack.promise);
  markWorkerAttention('one');
  const old = switchOrcaWorkerFocus('lead', 'one', first);
  await Promise.resolve();
  expect(first.acknowledgeDone).toHaveBeenCalledExactlyOnceWith('one');
  expect(hasWorkerAttention('one')).toBe(true);
  const secondRpc = Promise.withResolvers<void>();
  switchFocus.mockReturnValueOnce(secondRpc.promise);
  const next = switchOrcaWorkerFocus('lead', 'two', options());
  expect(switchFocus.mock.calls.map(([input]) => input.workerIdOrLabel)).toEqual(['one', 'two']);
  ack.resolve(true);
  secondRpc.resolve();
  await expect(old).resolves.toBe('superseded');
  await expect(next).resolves.toBe('applied');
  expect(first.refresh).not.toHaveBeenCalled();
  expect(hasWorkerAttention('one')).toBe(true);
});
