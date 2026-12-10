// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  resetSessionBackgroundActivityStoreForTests,
  useBackgroundActivitySessionIds,
  useBackgroundCommandWorkSessionIds,
} from '../sessionBackgroundActivityStore';

type Change = { sessionId: string; active: boolean };

function setup(onChanged: string, list: string) {
  const listeners = new Set<(change: Change) => void>();
  const requests: Array<(result: { sessionIds: string[] }) => void> = [];
  vi.stubGlobal('electronAPI', {
    maker: {
      [onChanged]: (listener: (change: Change) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      [list]: () => new Promise<{ sessionIds: string[] }>((resolve) => requests.push(resolve)),
    },
  });
  return {
    listeners,
    push(sessionId: string, active: boolean) {
      act(() => {
        for (const listener of listeners) listener({ sessionId, active });
      });
    },
    async reply(index: number, ...sessionIds: string[]) {
      await act(async () => { requests[index]({ sessionIds }); });
    },
  };
}

afterEach(() => {
  cleanup();
  resetSessionBackgroundActivityStoreForTests();
  setDataOwnerGeneration(null, 0);
  vi.unstubAllGlobals();
});

describe.each([
  ['model activity', useBackgroundActivitySessionIds, 'onSessionBackgroundActivityChanged', 'listSessionBackgroundActivity'],
  ['command work', useBackgroundCommandWorkSessionIds, 'onSessionBackgroundWorkChanged', 'listSessionBackgroundWork'],
] as const)('%s', (_name, useSessionIds, onChanged, list) => {
  it('keeps an ended session off when the initial list arrives late and still fills in other work', async () => {
    const host = setup(onChanged, list);
    const { result } = renderHook(useSessionIds);

    host.push('a', false);
    expect([...result.current]).toEqual([]);
    await host.reply(0, 'a', 'b');
    expect([...result.current]).toEqual(['b']);

    host.push('a', true);
    expect(result.current).toEqual(new Set(['a', 'b']));
  });

  it('removes a session when the list arrives before its end notification', async () => {
    const host = setup(onChanged, list);
    const { result } = renderHook(useSessionIds);

    await host.reply(0, 'a', 'b');
    expect(result.current).toEqual(new Set(['a', 'b']));
    host.push('a', false);
    expect([...result.current]).toEqual(['b']);
  });

  it('ignores the previous owner’s list response while loading the new owner', async () => {
    setDataOwnerGeneration('old-owner', 1);
    const host = setup(onChanged, list);
    const { result } = renderHook(useSessionIds);
    host.push('old-live', true);
    expect([...result.current]).toEqual(['old-live']);

    act(() => setDataOwnerGeneration('new-owner', 2));
    expect(host.listeners.size).toBe(1);
    expect([...result.current]).toEqual([]);
    host.push('a', false);
    await host.reply(1, 'a', 'new-live');
    await host.reply(0, 'a', 'old-stale');
    expect([...result.current]).toEqual(['new-live']);
  });
});
