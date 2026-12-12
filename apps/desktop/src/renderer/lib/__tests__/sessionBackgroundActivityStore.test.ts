// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '../../contexts/dataOwnerGeneration';
import {
  resetSessionBackgroundActivityStoreForTests,
  useBackgroundActivitySessionIds,
  useBackgroundCommandWorkSessionIds,
} from '../sessionBackgroundActivityStore';

function pendingList() {
  let resolve!: (value: { sessionIds: string[] }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ sessionIds: string[] }>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  cleanup();
  resetSessionBackgroundActivityStoreForTests();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
});

describe.each([
  ['model activity', 'listSessionBackgroundActivity', 'onSessionBackgroundActivityChanged', useBackgroundActivitySessionIds],
  ['command work', 'listSessionBackgroundWork', 'onSessionBackgroundWorkChanged', useBackgroundCommandWorkSessionIds],
] as const)('%s initial list', (_label, listKey, changeKey, useIds) => {
  function mount() {
    const first = pendingList();
    const second = pendingList();
    const list = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const subscribe = vi.fn<(cb: (event: { sessionId: string; active: boolean }) => void) => () => void>()
      .mockImplementation(() => () => {});
    vi.stubGlobal('electronAPI', { maker: { [listKey]: list, [changeKey]: subscribe } });
    const view = renderHook(useIds);
    const push = (sessionId: string, active: boolean) =>
      act(() => subscribe.mock.calls.at(-1)![0]({ sessionId, active }));
    return { first, second, view, push };
  }

  it.each([true, false])('preserves the last push with list arriving first = %s', async (listFirst) => {
    const { first, push, view } = mount();
    if (!listFirst) push('A', false);
    await act(async () => first.resolve({ sessionIds: ['A', 'B'] }));
    if (listFirst) {
      expect(view.result.current).toEqual(new Set(['A', 'B']));
      push('A', false);
    }
    expect(view.result.current).toEqual(new Set(['B']));
    push('A', true);
    expect(view.result.current).toEqual(new Set(['A', 'B']));
  });

  it('discards an old owner list while initializing the next owner', async () => {
    setDataOwnerGeneration('owner-a');
    const { first, second, push, view } = mount();
    push('old', true);
    act(() => setDataOwnerGeneration('owner-b'));
    expect(view.result.current.size).toBe(0);
    push('A', false);
    await act(async () => first.resolve({ sessionIds: ['old'] }));
    await act(async () => second.resolve({ sessionIds: ['A', 'B'] }));
    expect(view.result.current).toEqual(new Set(['B']));
  });

  it('continues to apply pushes after a list failure', async () => {
    const { first, push, view } = mount();
    push('B', true);
    await act(async () => first.reject(new Error('list unavailable')));
    push('A', true);
    push('B', false);
    expect(view.result.current).toEqual(new Set(['A']));
  });

  it('ignores an outstanding list after reset and remount', async () => {
    const old = mount();
    old.view.unmount();
    resetSessionBackgroundActivityStoreForTests();
    const current = mount();
    await act(async () => current.first.resolve({ sessionIds: ['B'] }));
    await act(async () => old.first.resolve({ sessionIds: ['A'] }));
    expect(current.view.result.current).toEqual(new Set(['B']));
  });
});
