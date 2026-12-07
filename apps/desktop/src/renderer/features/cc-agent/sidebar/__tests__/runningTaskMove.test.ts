import type { TFunction } from 'i18next';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { moveTaskAfterTurn } from '../runningTaskMove';
import { moveTaskNow } from '../taskMoveDispatch';
import { retainWorkerProjection, revalidateWorkersProjection } from '../../hooks/workerProjectionStore';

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
      if (store.stop(id, options) === false) return;
      // The stop button shows the task idle at once; the computer may still be winding down.
      store.setRunning([...store.getRunningSnapshot().keys()].filter((runningId) => runningId !== id));
    },
  },
}));
vi.mock('@/lib/orcaSessionIdentity', () => ({ isOrcaLeadSession: () => true }));
vi.mock('../../hooks/workerProjectionStore', () => ({
  getWorkerProjectionSnapshot: () => ({ workerStatus: 'idle' }),
  retainWorkerProjection: vi.fn(() => () => {}),
  revalidateWorkersProjection: vi.fn(),
  subscribeWorkerProjection: () => () => {},
}));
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
    duration: 0,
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
  await vi.advanceTimersByTimeAsync(30_000);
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

it('checks for Workers added after the user requests a move and waits for them', async () => {
  const releaseProjection = vi.fn();
  vi.mocked(retainWorkerProjection).mockReturnValueOnce(releaseProjection);
  vi.mocked(revalidateWorkersProjection).mockResolvedValue({
    status: 'applied', leadSessionId: 'lead', requestId: 1,
    workers: [{ sessionId: 'new-worker' } as Awaited<ReturnType<typeof revalidateWorkersProjection>>['workers'][number]],
  });
  const { move } = request({ localTask: { id: 'lead' } });
  store.setRunning(['new-worker']);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(move).not.toHaveBeenCalled();
  expect(releaseProjection).not.toHaveBeenCalled();
  store.setRunning([]);
  await vi.advanceTimersByTimeAsync(500);
  expect(move).toHaveBeenCalledOnce();
  expect(releaseProjection).toHaveBeenCalledOnce();
});

it('stops a Worker found by the pre-move refresh and gives the computer time to settle again', async () => {
  vi.mocked(revalidateWorkersProjection).mockResolvedValue({
    status: 'applied', leadSessionId: 'lead', requestId: 1,
    workers: [{ sessionId: 'new-worker' } as Awaited<ReturnType<typeof revalidateWorkersProjection>>['workers'][number]],
  });
  const { move } = request({ choice: 'stop', localTask: { id: 'lead' } });
  store.setRunning(['new-worker']);
  await vi.advanceTimersByTimeAsync(500);
  expect(store.stop.mock.calls.map(([id]) => id)).toEqual(['worker', 'new-worker']);
  expect(move).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(500);
  expect(move).toHaveBeenCalledOnce();
});

it('shows persistent cancellation if a stopped member remains busy without repeating the stop', async () => {
  store.stop.mockReturnValueOnce(false);
  const { move } = request({ choice: 'stop' });
  store.setRunning(['worker']);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(store.stop).toHaveBeenCalledOnce();
  expect(move).not.toHaveBeenCalled();
  const options = vi.mocked(toast.info).mock.calls[0]?.[1];
  expect(options).toMatchObject({ duration: 0, action: { label: 'taskMove.banner.cancel' } });
  options?.action?.onClick();
  store.setRunning([]);
  await vi.advanceTimersByTimeAsync(500);
  expect(move).not.toHaveBeenCalled();
  expect(toast.dismiss).toHaveBeenCalledWith('notice');
});

it('replaces a waiting move when the user accepts an immediate move during settling', async () => {
  const waiting = request();
  store.setRunning([]);
  const immediate = vi.fn(async () => {});
  await moveTaskNow('lead', null, immediate);
  await vi.advanceTimersByTimeAsync(500);
  expect(immediate).toHaveBeenCalledOnce();
  expect(waiting.move).not.toHaveBeenCalled();
});

it('closes cancellation at dispatch and sends the replacement only after the first write settles', async () => {
  let finishFirst!: () => void;
  const first = request({ move: vi.fn(() => new Promise<void>((resolve) => { finishFirst = resolve; })) });
  const cancel = vi.mocked(toast.info).mock.calls[0]?.[1]?.action;
  store.setRunning([]);
  await vi.advanceTimersByTimeAsync(500);
  expect(first.move).toHaveBeenCalledOnce();
  expect(toast.dismiss).toHaveBeenCalledWith('notice');
  cancel?.onClick();
  const superseded = vi.fn(async () => {});
  const drop = moveTaskNow('lead', null, superseded);
  const replacement = vi.fn(async () => {});
  const done = moveTaskNow('lead', null, replacement);
  await vi.advanceTimersByTimeAsync(500);
  expect(replacement).not.toHaveBeenCalled();
  finishFirst();
  await Promise.all([drop, done]);
  expect(superseded).not.toHaveBeenCalled();
  expect(replacement).toHaveBeenCalledOnce();
});

it('drops the notice and move immediately when the data owner changes mid-turn', async () => {
  const { move } = request();
  setDataOwnerGeneration('different-owner');
  expect(toast.dismiss).toHaveBeenCalledWith('notice');
  store.setRunning([]);
  await vi.advanceTimersByTimeAsync(500);
  expect(move).not.toHaveBeenCalled();
});
