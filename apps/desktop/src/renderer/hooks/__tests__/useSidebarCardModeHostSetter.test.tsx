// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';

import { useSidebarCardMode } from '../useSidebarCardMode';

it('switching to card mode against a Host without the summaries setter leaves no unhandled rejection', async () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on('unhandledRejection', onRejection);
  const calls: boolean[] = [];
  const setPinnedCardSummaries = (enabled: boolean) => {
    calls.push(enabled);
    return Promise.reject(Object.assign(new Error('Host does not offer this channel'), { code: 'UNSUPPORTED_CAPABILITY' }));
  };
  const host = window as unknown as { electronAPI?: unknown };
  host.electronAPI = { localDb: { sessions: { setPinnedCardSummaries } } };
  try {
    const { result } = renderHook(() => useSidebarCardMode());
    act(() => result.current.setMode('card'));
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    expect(calls.at(-1)).toBe(true);
    expect(result.current.mode).toBe('card');
    expect(rejections).toEqual([]);
  } finally {
    process.off('unhandledRejection', onRejection);
    delete host.electronAPI;
  }
});
