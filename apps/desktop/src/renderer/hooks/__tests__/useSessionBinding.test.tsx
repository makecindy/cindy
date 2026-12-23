// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useSessionBinding } from '../useSessionBinding';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Reply = Awaited<ReturnType<Window['electronAPI']['binding']['resolveSession']>>;

function fixture(hostClientMode: boolean) {
  const resolveSession = vi.fn<(session: string) => Promise<Reply>>();
  type OnChanged = Parameters<Window['electronAPI']['binding']['onChanged']>[0];
  let invalidate: OnChanged | undefined;
  const unsubscribe = vi.fn(() => { invalidate = undefined; });
  vi.stubGlobal('electronAPI', {
    hostClientMode,
    binding: {
      resolveSession,
      onChanged(callback: OnChanged) { invalidate = callback; return unsubscribe; },
    },
  });
  return { resolveSession, unsubscribe, invalidate: (...args: Parameters<OnChanged>) => invalidate!(...args) };
}

it.each([false, true])('keeps missing or attached thread state unavailable without the binding bridge (client=%s)', hostClientMode => {
  vi.stubGlobal('electronAPI', { hostClientMode });
  const view = renderHook((attached: boolean | undefined) => useSessionBinding('thread', attached));
  expect(view.result.current.unavailable).toBe(true);
  view.rerender(false);
  expect(Boolean(view.result.current.unavailable)).toBe(hostClientMode);
  view.rerender(true);
  expect(view.result.current.unavailable).toBe(true);
});

it('refreshes once per binding invalidation, keeping the newer state and treating errors as unavailable', async () => {
  const f = fixture(true);
  const older = Promise.withResolvers<Reply>();
  const newer = Promise.withResolvers<Reply>();
  f.resolveSession.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const view = renderHook(() => useSessionBinding('task'));
  expect(view.result.current.unavailable).toBe(true);
  act(f.invalidate);
  await act(async () => newer.resolve({ attached: true, identity: { channel: 'telegram', botContextId: 'bot', userId: 'user' } }));
  expect(view.result.current.attached).toBe(true);
  await act(async () => older.resolve({ attached: false }));
  expect(view.result.current.attached).toBe(true);
  f.resolveSession.mockRejectedValueOnce(new Error('Unsupported'));
  await act(async () => f.invalidate());
  expect(view.result.current.unavailable).toBe(true);
  expect(f.resolveSession.mock.calls).toEqual([['task'], ['task'], ['task']]);
  view.unmount();
  expect(f.unsubscribe).toHaveBeenCalledTimes(1);
});

it('distinguishes an authoritative absence in client mode from a rejected read', async () => {
  const f = fixture(true);
  f.resolveSession.mockResolvedValueOnce({ attached: false });
  const view = renderHook(() => useSessionBinding('task'));
  await act(async () => undefined);
  expect(view.result.current).toEqual({ attached: false, identity: null, displayName: null, refresh: expect.any(Function) });
});

it('invalidates an editable local task until its replacement binding result arrives', async () => {
  const f = fixture(true);
  const pending = Promise.withResolvers<Reply>();
  f.resolveSession.mockResolvedValueOnce({ attached: false }).mockReturnValueOnce(pending.promise);
  const view = renderHook(() => useSessionBinding('task'));
  await act(async () => undefined);
  expect(view.result.current.unavailable).toBeUndefined();
  act(() => f.invalidate());
  expect(view.result.current.unavailable).toBe(true);
  await act(async () => pending.resolve({ attached: false }));
  expect(view.result.current.unavailable).toBeUndefined();
});

it('retires the pending result on disconnect and only reads again on reconnect', async () => {
  const f = fixture(true);
  const pending = Promise.withResolvers<Reply>();
  f.resolveSession.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ attached: false });
  const view = renderHook(() => useSessionBinding('task'));
  act(() => f.invalidate({ unavailable: true }));
  await act(async () => pending.resolve({ attached: false }));
  expect(f.resolveSession).toHaveBeenCalledTimes(1);
  expect(view.result.current.unavailable).toBe(true);
  await act(async () => f.invalidate());
  expect(f.resolveSession).toHaveBeenCalledTimes(2);
  expect(view.result.current.unavailable).toBeUndefined();
});
