import type { TFunction } from 'i18next';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { moveTaskAfterTurn } from '../runningTaskMove';

// Unit, fake clock: the production scheduler against a controllable running-state store. Covers the
// move-after-turn contract added with running-task moves (no earlier coverage): it never moves while
// any member runs, survives the stop's wind-down, waits through a queued turn and reports only a
// refusal that outlasts its retries.
const store = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let running = new Map<string, { isRunning: boolean }>();
  return {
    stop: vi.fn(),
    getRunningSnapshot: () => running,
    subscribeAll: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setRunning(ids: string[]) {
      running = new Map(ids.map((id) => [id, { isRunning: true }]));
      for (const listener of listeners) listener();
    },
  };
});
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getRunningSnapshot: store.getRunningSnapshot,
    subscribeAll: store.subscribeAll,
    stopSession: (id: string, options: unknown) => {
      store.stop(id, options);
      // The stop button shows the task idle at once; the computer may still be winding down.
      store.setRunning([]);
    },
  },
}));
vi.mock('@/lib/orcaSessionIdentity', () => ({ isOrcaLeadSession: () => false }));
vi.mock('../../hooks/workerProjectionStore', () => ({ revalidateWorkersProjection: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { info: vi.fn(() => 'notice'), dismiss: vi.fn() } }));

const t = ((key: string) => key) as unknown as TFunction;
const request = (overrides: Partial<Parameters<typeof moveTaskAfterTurn>[0]> = {}) => {
  const move = vi.fn(async () => {});
  const onFailed = vi.fn();
  moveTaskAfterTurn({
    sessionId: 'lead',
    memberIds: ['lead', 'worker'],
    choice: 'wait',
    name: 'project',
    t,
    move,
    onFailed,
    ...overrides,
  });
  return { move: (overrides.move ?? move) as typeof move, onFailed: (overrides.onFailed ?? onFailed) as typeof onFailed };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  setDataOwnerGeneration('owner');
  store.setRunning(['worker']);
});
afterEach(() => {
  vi.useRealTimers();
});

it('waits for every member to finish its turn, then moves once and clears the notice', async () => {
  const { move, onFailed } = request();
  expect(toast.info).toHaveBeenCalledWith('taskMove.banner.waiting', expect.objectContaining({
    action: expect.objectContaining({ label: 'taskMove.banner.cancel' }),
  }));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(move).not.toHaveBeenCalled();
  store.setRunning([]);
  await vi.advanceTimersByTimeAsync(500);
  expect(move).toHaveBeenCalledOnce();
  expect(toast.dismiss).toHaveBeenCalledWith('notice');
  store.setRunning(['lead']);
  store.setRunning([]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(move).toHaveBeenCalledOnce();
  expect(onFailed).not.toHaveBeenCalled();
});

it('stops the running members like the stop button and retries while the computer winds down', async () => {
  const move = vi.fn().mockRejectedValueOnce(new Error('running')).mockResolvedValue(undefined);
  const { onFailed } = request({ choice: 'stop', move });
  expect(store.stop).toHaveBeenCalledExactlyOnceWith('worker', { keepQueue: true, pauseQueue: true });
  expect(toast.info).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(500);
  expect(move).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1000);
  expect(move).toHaveBeenCalledTimes(2);
  expect(onFailed).not.toHaveBeenCalled();
});

it('waits through a turn a queued message starts, and reports a refusal that outlasts the retries', async () => {
  const refused = new Error('refused');
  const move = vi.fn(async () => {
    // The first attempt meets the queued message's turn; later ones are refused for good.
    if (move.mock.calls.length === 1) store.setRunning(['lead']);
    throw refused;
  });
  const { onFailed } = request({ move });
  store.setRunning([]);
  await vi.advanceTimersByTimeAsync(500);
  expect(move).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(move).toHaveBeenCalledOnce();
  expect(onFailed).not.toHaveBeenCalled();
  store.setRunning([]);
  await vi.advanceTimersByTimeAsync(500 + 1000 + 2000 + 4000);
  expect(move).toHaveBeenCalledTimes(5);
  expect(onFailed).toHaveBeenCalledExactlyOnceWith(refused);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(move).toHaveBeenCalledTimes(5);
});

it('drops a move cancelled from its notice or replaced by a later choice', async () => {
  const cancelled = request();
  const action = vi.mocked(toast.info).mock.calls[0]?.[1]?.action;
  action?.onClick();
  const replaced = request({ sessionId: 'other', memberIds: ['worker'] });
  const latest = request({ sessionId: 'other', memberIds: ['worker'] });
  store.setRunning([]);
  await vi.advanceTimersByTimeAsync(500);
  expect(cancelled.move).not.toHaveBeenCalled();
  expect(replaced.move).not.toHaveBeenCalled();
  expect(latest.move).toHaveBeenCalledOnce();
});
