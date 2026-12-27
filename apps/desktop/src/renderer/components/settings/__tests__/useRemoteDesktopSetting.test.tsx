// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useRemoteDesktopSetting } from '../useRemoteDesktopSetting';

const ON_SELF_PAGE = { active: true, intervalMs: 2_000 };
const ON_OTHER_PAGE = { active: true, intervalMs: 20_000 };
const SIGNED_OUT = { active: false, intervalMs: 20_000 };

async function mount(remoteDesktop: Record<string, unknown>, platform = 'darwin') {
  Object.assign(window, { electronAPI: { platform, remoteDesktop } });
  const hook = renderHook((props: typeof ON_SELF_PAGE) => useRemoteDesktopSetting(props), { initialProps: ON_SELF_PAGE });
  await act(async () => {});
  return hook;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it.each([
  ['another page is opened', ON_OTHER_PAGE],
  ['the account signs out', SIGNED_OUT],
])('unlocks the controls after a disconnect during which %s', async (_label, next) => {
  const disconnect = Promise.withResolvers<void>();
  const state = vi.fn().mockResolvedValueOnce({ enabled: true, daemonSession: 'controlling' }).mockResolvedValue({ enabled: true });
  const { result, rerender } = await mount({ state, stop: () => disconnect.promise });
  act(() => result.current.endSession());
  expect(result.current.busy).toBe(true);

  rerender(next);
  await act(async () => disconnect.resolve());
  expect(result.current.busy).toBe(false);

  rerender(ON_SELF_PAGE);
  await act(async () => {});
  expect(result.current.daemonSession).toBeUndefined();
});

it('still reports a failed disconnect after another page is opened', async () => {
  const disconnect = Promise.withResolvers<void>();
  const state = vi.fn().mockResolvedValue({ enabled: true, daemonSession: 'controlling' });
  const { result, rerender } = await mount({ state, stop: () => disconnect.promise });
  act(() => result.current.endSession());
  rerender(ON_OTHER_PAGE);
  await act(async () => disconnect.reject(new Error('busy')));
  expect(result.current).toMatchObject({ busy: false, disconnectFailed: true });
});

it('keeps the outcome of a switch and of the Windows setup when another page is opened', async () => {
  const change = Promise.withResolvers<void>();
  const setup = Promise.withResolvers<void>();
  const state = vi.fn().mockResolvedValueOnce({ enabled: false }).mockResolvedValue({ enabled: true, windowsSupport: 'missing' });
  const { result, rerender } = await mount(
    { state, enable: () => change.promise, windowsSupport: () => setup.promise },
    'win32',
  );
  act(() => result.current.changeEnabled(true));
  rerender(ON_OTHER_PAGE);
  await act(async () => change.resolve());
  expect(result.current).toMatchObject({ busy: false, enabled: true, windowsSupport: 'missing' });

  act(() => result.current.configureService(false));
  rerender(ON_SELF_PAGE);
  await act(async () => setup.reject(new Error('canceled')));
  expect(result.current).toMatchObject({ busy: false, serviceFailure: 'enable' });
});

it('refreshes at the pace of the current page', async () => {
  const state = vi.fn().mockResolvedValue({ enabled: true });
  const { rerender } = await mount({ state });
  await act(() => vi.advanceTimersByTimeAsync(4_000));
  expect(state).toHaveBeenCalledTimes(3);

  rerender(ON_OTHER_PAGE);
  await act(() => vi.advanceTimersByTimeAsync(19_000));
  expect(state).toHaveBeenCalledTimes(4);

  rerender(SIGNED_OUT);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(state).toHaveBeenCalledTimes(4);
});
