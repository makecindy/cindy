// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __testing as ownerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  getSessionUnmergedMarker,
  refreshSessionUnmerged,
  resetSessionUnmergedStoreForTests,
  subscribeSessionUnmerged,
  UNMERGED_BATCH_DELAY_MS,
  UNMERGED_RECHECK_MS,
  watchSessionUnmerged,
} from '../sessionUnmergedStore';

type Request = { sessionIds: string[]; refresh?: boolean };
const read = vi.fn<(request: Request) => Promise<{ items: Array<{ sessionId: string; state: string }> }>>();
let hiddenListener: ((hidden: boolean) => void) | undefined;
let changedListener: ((payload: { sessionId: string }) => void) | undefined;
let observers: FakeObserver[] = [];

class FakeObserver {
  readonly targets = new Set<Element>();
  constructor(private readonly callback: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {
    observers.push(this);
  }
  observe(element: Element) { this.targets.add(element); }
  unobserve(element: Element) { this.targets.delete(element); }
  disconnect() { this.targets.clear(); }
  show(element: Element, isIntersecting = true) { this.callback([{ target: element, isIntersecting }]); }
}

const gate = window as Window & { __xdtHiddenAnimationGateLastHidden?: boolean };

function answer(state: string) {
  read.mockImplementation(async ({ sessionIds }) => ({ items: sessionIds.map(sessionId => ({ sessionId, state })) }));
}

function watch(sessionId: string, visible = true) {
  const element = document.createElement('div');
  const stop = watchSessionUnmerged(sessionId, element);
  const observer = observers.find(candidate => candidate.targets.has(element))!;
  if (visible) observer.show(element);
  return { stop, show: (next: boolean) => observer.show(element, next) };
}

beforeEach(() => {
  vi.useFakeTimers();
  observers = [];
  vi.stubGlobal('IntersectionObserver', FakeObserver);
  gate.__xdtHiddenAnimationGateLastHidden = false;
  setDataOwnerGeneration('owner-a', 1);
  Object.assign(window, { electronAPI: {
    worktreeUnmergedStatus: read,
    onWindowHiddenChange: (listener: (hidden: boolean) => void) => { hiddenListener = listener; return () => { hiddenListener = undefined; }; },
    onWorktreeChanged: (listener: (payload: { sessionId: string }) => void) => { changedListener = listener; return () => { changedListener = undefined; }; },
  } });
  answer('unmerged');
});

afterEach(() => {
  resetSessionUnmergedStoreForTests();
  ownerTesting.reset();
  read.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const settle = () => vi.advanceTimersByTimeAsync(UNMERGED_BATCH_DELAY_MS);

describe('session unmerged store', () => {
  it('reads only rows on screen, in bounded batches, one request at a time', async () => {
    for (let index = 0; index < 300; index += 1) watch(`task-${index}`, index < 20);
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    await settle();
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read.mock.calls.map(([request]) => request.sessionIds.length)).toEqual([8, 8, 4]);
    expect(getSessionUnmergedMarker('task-0')).toBe('unmerged');
    expect(getSessionUnmergedMarker('task-200')).toBeNull();
  });

  it('does not overlap a slow request', async () => {
    let finish: (() => void) | undefined;
    read.mockImplementationOnce(({ sessionIds }) => new Promise(resolve => {
      finish = () => resolve({ items: sessionIds.map(sessionId => ({ sessionId, state: 'none' })) });
    }));
    watch('slow');
    await settle();
    watch('next');
    refreshSessionUnmerged('slow');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(1);
    finish?.();
    await settle();
    await settle();
    expect(read.mock.calls.slice(1).map(([request]) => request)).toEqual(
      expect.arrayContaining([{ sessionIds: ['next'] }, { sessionIds: ['slow'], refresh: true }]),
    );
  });

  it('rechecks slowly and scrolling back does not read again', async () => {
    const row = watch('task');
    await settle();
    for (let index = 0; index < 10; index += 1) {
      row.show(false);
      row.show(true);
      await settle();
    }
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(UNMERGED_RECHECK_MS);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('stops while the window is hidden and catches up when it returns', async () => {
    watch('task');
    await settle();
    gate.__xdtHiddenAnimationGateLastHidden = true;
    hiddenListener?.(true);
    changedListener?.({ sessionId: 'task' });
    await vi.advanceTimersByTimeAsync(UNMERGED_RECHECK_MS * 4);
    expect(read).toHaveBeenCalledTimes(1);
    gate.__xdtHiddenAnimationGateLastHidden = false;
    hiddenListener?.(false);
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenLastCalledWith({ sessionIds: ['task'], refresh: true });
  });

  it('keeps the last answer when a check is inconclusive and clears it once merged', async () => {
    const changed = vi.fn();
    subscribeSessionUnmerged('task', changed);
    watch('task');
    await settle();
    expect(changed).toHaveBeenCalledTimes(1);
    answer('unknown');
    changedListener?.({ sessionId: 'task' });
    await settle();
    expect(getSessionUnmergedMarker('task')).toBe('unmerged');
    read.mockRejectedValueOnce(new Error('unavailable'));
    changedListener?.({ sessionId: 'task' });
    await settle();
    expect(getSessionUnmergedMarker('task')).toBe('unmerged');
    answer('none');
    changedListener?.({ sessionId: 'task' });
    await settle();
    expect(getSessionUnmergedMarker('task')).toBeNull();
  });

  it('drops answers that arrive after the account changed', async () => {
    let finish: (() => void) | undefined;
    read.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ items: [{ sessionId: 'task', state: 'uncommitted' }] });
    }));
    watch('task');
    await settle();
    answer('none');
    setDataOwnerGeneration('owner-b', 2);
    finish?.();
    await settle();
    expect(getSessionUnmergedMarker('task')).toBeNull();
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('releases every listener and timer when no row is left', async () => {
    const row = watch('task');
    await settle();
    row.stop();
    expect(hiddenListener).toBeUndefined();
    expect(changedListener).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});
