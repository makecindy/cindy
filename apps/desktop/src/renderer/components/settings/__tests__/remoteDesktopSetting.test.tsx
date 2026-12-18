// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { RemoteDesktopSetting } from '../RemoteDesktopSetting';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../RemoteDesktopPermissions', () => ({ RemoteDesktopPermissions: () => null }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('offers a local disconnect for a daemon session without changing the remote desktop setting (#15119)', async () => {
  vi.useFakeTimers();
  const disconnect = Promise.withResolvers<void>();
  const state = vi.fn()
    .mockResolvedValueOnce({ enabled: true, daemonSession: 'controlling' })
    .mockResolvedValue({ enabled: true });
  const stop = vi.fn(() => disconnect.promise);
  const enable = vi.fn();
  Object.assign(window, { electronAPI: { platform: 'darwin', remoteDesktop: { state, stop, enable } } });
  render(<RemoteDesktopSetting />);
  await act(async () => {});
  expect(screen.getByText('remoteDesktop.beingControlled')).toBeTruthy();
  const button = screen.getByRole('button', { name: 'remoteDesktop.disconnect' });
  fireEvent.click(button);
  expect((button as HTMLButtonElement).disabled).toBe(true);
  await act(async () => disconnect.resolve());
  expect(stop).toHaveBeenCalledTimes(1);
  expect(enable).not.toHaveBeenCalled();
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  expect(screen.queryByRole('button', { name: 'remoteDesktop.disconnect' })).toBeNull();
});

it('probes service status only while settings are mounted and after setup', async () => {
  vi.useFakeTimers();
  let support = 'missing';
  const state = vi.fn(async (probe?: boolean) => ({
    enabled: true,
    active: null,
    ...(probe ? { windowsSupport: support } : {}),
  }));
  const windowsSupport = vi.fn(async () => {
    support = 'ready';
  });
  Object.assign(window, { electronAPI: { remoteDesktop: { state, windowsSupport } } });
  const view = render(<RemoteDesktopSetting />);
  await act(async () => {});
  expect(state).toHaveBeenCalledExactlyOnceWith(true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6000);
  });
  expect(state.mock.calls.slice(1)).toEqual([[true], [true], [true]]);
  fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.windowsEnable' }));
  await act(async () => {});
  expect(windowsSupport).toHaveBeenCalledExactlyOnceWith(true);
  expect(state).toHaveBeenLastCalledWith(true);
  expect(screen.getByRole('button', { name: 'remoteDesktop.windowsDisable' })).toBeTruthy();
  view.unmount();
  const calls = state.mock.calls.length;
  await vi.advanceTimersByTimeAsync(4000);
  expect(state).toHaveBeenCalledTimes(calls);
});

it('shows the Windows service on enable and discards the older settings read', async () => {
  vi.useFakeTimers();
  let complete!: (value: { enabled: boolean; active: null }) => void;
  const state = vi
    .fn<() => Promise<{ enabled: boolean; active: null; windowsSupport?: string }>>()
    .mockResolvedValue({ enabled: true, active: null, windowsSupport: 'missing' })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
  const enable = vi.fn(async () => {});
  Object.assign(window, { electronAPI: { platform: 'win32', remoteDesktop: { state, enable } } });
  render(<RemoteDesktopSetting />);
  fireEvent.click(screen.getByRole('switch'));
  await act(async () => {});
  expect(screen.getByRole('button', { name: 'remoteDesktop.windowsEnable' })).toBeTruthy();
  await act(async () => {
    complete({ enabled: false, active: null });
  });
  expect(state).toHaveBeenLastCalledWith(true);
  expect(screen.getByRole('button', { name: 'remoteDesktop.windowsEnable' })).toBeTruthy();
});

it('keeps the switch off when the preceding enable-time probe finishes late', async () => {
  vi.useFakeTimers();
  const probe = Promise.withResolvers<{ enabled: boolean; windowsSupport: string }>();
  const state = vi.fn().mockResolvedValueOnce({ enabled: false }).mockReturnValueOnce(probe.promise);
  const enable = vi.fn(async () => {});
  Object.assign(window, { electronAPI: { platform: 'win32', remoteDesktop: { state, enable } } });
  render(<RemoteDesktopSetting />);
  await act(async () => {});
  const toggle = screen.getByRole('switch');
  fireEvent.click(toggle);
  await act(async () => {});
  fireEvent.click(toggle);
  await act(async () => probe.resolve({ enabled: true, windowsSupport: 'ready' }));
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  expect(screen.queryByRole('button', { name: 'remoteDesktop.windowsDisable' })).toBeNull();
});

it('skips the service refresh if setup finishes after unmount', async () => {
  vi.useFakeTimers();
  const setup = Promise.withResolvers<void>();
  const state = vi.fn(async () => ({ enabled: true, windowsSupport: 'missing' }));
  const windowsSupport = vi.fn(() => setup.promise);
  Object.assign(window, { electronAPI: { platform: 'win32', remoteDesktop: { state, windowsSupport } } });
  const view = render(<RemoteDesktopSetting />);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.windowsEnable' }));
  view.unmount();
  await act(async () => setup.resolve());
  expect(windowsSupport).toHaveBeenCalledExactlyOnceWith(true);
  expect(state).toHaveBeenCalledExactlyOnceWith(true);
});

it('shows the independent service only while enabled and lets the same switch stop it', async () => {
  vi.useFakeTimers();
  const state = vi.fn().mockResolvedValueOnce({ enabled: true })
    .mockResolvedValue({ enabled: true, backgroundService: true });
  const enable = vi.fn(async () => {});
  Object.assign(window, { electronAPI: { platform: 'darwin', remoteDesktop: { state, enable } } });
  render(<RemoteDesktopSetting />);
  await act(async () => {});
  expect(screen.queryByText('remoteDesktop.backgroundService')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(screen.getByText('remoteDesktop.backgroundService')).toBeTruthy();
  fireEvent.click(screen.getByRole('switch'));
  await act(async () => {});
  expect(enable).toHaveBeenCalledExactlyOnceWith(false);
  expect(screen.queryByText('remoteDesktop.backgroundService')).toBeNull();
});
