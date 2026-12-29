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

it.each(['win32', 'darwin', 'linux'])('explains standby before enabling remote desktop on %s', async (platform) => {
  vi.useFakeTimers();
  const state = vi.fn(async () => ({ enabled: false }));
  const enable = vi.fn();
  Object.assign(window, { electronAPI: { platform, remoteDesktop: { state, enable } } });
  render(<RemoteDesktopSetting />);
  await act(async () => {});
  const toggle = screen.getByRole('switch', { name: 'remoteDesktop.allow' });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  const hint = platform === 'win32' ? 'remoteDesktop.windowsStandbyHint' : 'remoteDesktop.standbyHint';
  expect(screen.getByText(hint)).toBeTruthy();
  expect(screen.queryByText('remoteDesktop.backgroundService')).toBeNull();
  expect(enable).not.toHaveBeenCalled();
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

it('keeps ordinary desktop access enabled after canceled Windows consent and verifies retry', async () => {
  vi.useFakeTimers();
  const state = vi.fn().mockResolvedValue({ enabled: true, windowsSupport: 'missing' });
  const windowsSupport = vi.fn().mockRejectedValueOnce(new Error('cancel')).mockResolvedValue(undefined);
  Object.assign(window, { electronAPI: { platform: 'win32', remoteDesktop: { state, windowsSupport } } });
  render(<RemoteDesktopSetting />);
  await act(async () => {});
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.windowsmissing');
  expect(windowsSupport).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.windowsEnable' }));
  await act(async () => {});
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  expect(screen.getByRole('alert').textContent).toBe('remoteDesktop.windowsError');
  state.mockResolvedValue({ enabled: true, windowsSupport: 'ready' });
  fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.windowsEnable' }));
  await act(async () => {});
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.windowsready');
});

it('rechecks an unavailable service without invoking Windows setup', async () => {
  vi.useFakeTimers();
  const state = vi.fn().mockResolvedValueOnce({ enabled: true, windowsSupport: 'unavailable' })
    .mockResolvedValue({ enabled: true, windowsSupport: 'missing' });
  const windowsSupport = vi.fn();
  Object.assign(window, { electronAPI: { platform: 'win32', remoteDesktop: { state, windowsSupport } } });
  render(<RemoteDesktopSetting />);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.recheckPermissions' }));
  await act(async () => {});
  expect(windowsSupport).not.toHaveBeenCalled();
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.windowsmissing');
});

it('removes stale ready status after a failed read and recovers without setup', async () => {
  vi.useFakeTimers();
  const state = vi.fn().mockResolvedValueOnce({ enabled: true, windowsSupport: 'ready' })
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ enabled: true, windowsSupport: 'missing' });
  Object.assign(window, { electronAPI: { platform: 'win32', remoteDesktop: { state } } });
  render(<RemoteDesktopSetting />);
  await act(async () => {});
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.windowsready');
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.windowsunavailable');
  expect(screen.queryByText('remoteDesktop.windowsready')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.windowsmissing');
});

it('keeps a failed removal visible until the service is confirmed missing', async () => {
  vi.useFakeTimers();
  const state = vi.fn().mockResolvedValue({ enabled: true, windowsSupport: 'ready' });
  const windowsSupport = vi.fn().mockResolvedValue(undefined);
  Object.assign(window, { electronAPI: { platform: 'win32', remoteDesktop: { state, windowsSupport } } });
  render(<RemoteDesktopSetting />);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.windowsDisable' }));
  await act(async () => {});
  expect(windowsSupport).toHaveBeenCalledExactlyOnceWith(false);
  expect(screen.getByRole('alert').textContent).toBe('remoteDesktop.windowsRemovalError');
  state.mockResolvedValue({ enabled: true, windowsSupport: 'missing' });
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
});

it.each([true, false])('shows a failed post-removal check until verified (enabled=%s)', async (enabled) => {
  vi.useFakeTimers();
  const status = (value: string) =>
    enabled ? { enabled, windowsSupport: value } : { enabled, windowsRegistration: value };
  const state = vi.fn().mockResolvedValueOnce(status('ready'))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(status('missing'));
  const windowsSupport = vi.fn().mockResolvedValue(undefined);
  Object.assign(window, { electronAPI: { platform: 'win32', remoteDesktop: { state, windowsSupport } } });
  render(<RemoteDesktopSetting />);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.windowsDisable' }));
  await act(async () => {});
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.windowsunavailable');
  expect(screen.getByRole('alert').textContent).toBe('remoteDesktop.windowsRemovalError');
  fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.recheckPermissions' }));
  await act(async () => {});
  expect(screen.queryByRole('alert')).toBeNull();
  expect(windowsSupport).toHaveBeenCalledExactlyOnceWith(false);
});

it('retries a failed Windows read without suggesting Mac permissions or changing the setting', async () => {
  vi.useFakeTimers();
  const state = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ enabled: false });
  const enable = vi.fn().mockRejectedValue(new Error('offline'));
  Object.assign(window, { electronAPI: { platform: 'win32', remoteDesktop: { state, enable } } });
  render(<RemoteDesktopSetting />);
  await act(async () => {});
  expect(screen.getByRole('alert').textContent).toBe('remoteDesktop.windowsSettingsError');
  expect(screen.queryByRole('switch')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.retry' }));
  await act(async () => {});
  expect(enable).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByRole('switch'));
  await act(async () => {});
  expect(screen.getByRole('alert').textContent).toBe('remoteDesktop.windowsSettingsError');
});

it('keeps a rejected deletion retryable even when the stopped service reports missing', async () => {
  vi.useFakeTimers();
  const state = vi.fn().mockResolvedValueOnce({ enabled: true, windowsSupport: 'ready' })
    .mockResolvedValue({ enabled: true, windowsSupport: 'missing' });
  const windowsSupport = vi.fn().mockRejectedValueOnce(new Error('delete failed')).mockResolvedValue(undefined);
  Object.assign(window, { electronAPI: { platform: 'win32', remoteDesktop: { state, windowsSupport } } });
  render(<RemoteDesktopSetting />);
  await act(async () => {});
  const remove = () => fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.windowsDisable' }));
  remove();
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(screen.getByRole('alert').textContent).toBe('remoteDesktop.windowsRemovalError');
  expect(screen.queryByText('remoteDesktop.windowsmissing')).toBeNull();
  remove();
  await act(async () => {});
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.windowsmissing');
  expect(windowsSupport.mock.calls).toEqual([[false], [false]]);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('button', { name: 'remoteDesktop.windowsEnable' })).toBeTruthy();
});

it('stops probing the service while the native window is hidden and refreshes on return', async () => {
  vi.useFakeTimers();
  const state = vi.fn(async () => ({ enabled: false }));
  Object.assign(window, { electronAPI: { platform: 'win32', remoteDesktop: { state } } });
  const root = document.documentElement;
  try {
    render(<RemoteDesktopSetting />);
    await act(async () => {});
    expect(state).toHaveBeenCalledTimes(1);
    await act(async () => { root.setAttribute('data-app-hidden', ''); });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(state).toHaveBeenCalledTimes(1);
    await act(async () => { root.removeAttribute('data-app-hidden'); });
    expect(state).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(state).toHaveBeenCalledTimes(3);
  } finally {
    root.removeAttribute('data-app-hidden');
  }
});

it.each(['stopped', 'mismatch', 'refused'])('allows removal before reauthorizing a %s service', async support => {
  vi.useFakeTimers();
  const state = vi.fn().mockResolvedValue({ enabled: true, windowsSupport: support });
  const windowsSupport = vi.fn().mockResolvedValue(undefined);
  Object.assign(window, { electronAPI: { platform: 'win32', remoteDesktop: { state, windowsSupport } } });
  render(<RemoteDesktopSetting />);
  await act(async () => {});
  expect(screen.getByRole('status').textContent).toBe(`remoteDesktop.windows${support}`);
  expect(screen.getByText('remoteDesktop.windowsSessionHint')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'remoteDesktop.windowsEnable' })).toBeTruthy();
  state.mockResolvedValue({ enabled: true, windowsSupport: 'missing' });
  fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.windowsDisable' }));
  await act(async () => {});
  expect(windowsSupport).toHaveBeenCalledExactlyOnceWith(false);
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.windowsmissing');
  state.mockResolvedValue({ enabled: true, windowsSupport: 'ready' });
  fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.windowsEnable' }));
  await act(async () => {});
  expect(windowsSupport.mock.calls).toEqual([[false], [true]]);
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.windowsready');
});

it.each(['stopped', 'mismatch', 'refused'])('allows reauthorization after cancelling removal of a %s service', async support => {
  vi.useFakeTimers();
  const state = vi.fn().mockResolvedValue({ enabled: true, windowsSupport: support });
  const windowsSupport = vi.fn().mockRejectedValueOnce(new Error('cancelled')).mockResolvedValue(undefined);
  Object.assign(window, { electronAPI: { platform: 'win32', remoteDesktop: { state, windowsSupport } } });
  render(<RemoteDesktopSetting />);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.windowsDisable' }));
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(screen.getByRole('alert').textContent).toBe('remoteDesktop.windowsRemovalError');
  expect(screen.getByRole('button', { name: 'remoteDesktop.windowsDisable' })).toBeTruthy();
  expect(screen.getByText('remoteDesktop.windowsSessionHint')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe(`remoteDesktop.windows${support}`);
  state.mockResolvedValue({ enabled: true, windowsSupport: 'ready' });
  fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.windowsEnable' }));
  await act(async () => {});
  expect(windowsSupport.mock.calls).toEqual([[false], [true]]);
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.windowsready');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('explains persistent consent before approval and offers removal on later launches', async () => {
  const state = vi.fn().mockResolvedValue({ enabled: true, windowsSupport: 'stopped', windowsPersistentApproval: true });
  const windowsSupport = vi.fn().mockResolvedValue(undefined);
  Object.assign(window, { electronAPI: { platform: 'win32', remoteDesktop: { state, windowsSupport } } });
  const first = render(<RemoteDesktopSetting />);
  await screen.findByText('remoteDesktop.windowsPersistentHint');
  expect(screen.queryByText('remoteDesktop.windowsSessionHint')).toBeNull();
  expect(windowsSupport).not.toHaveBeenCalled();
  state.mockResolvedValue({ enabled: true, windowsSupport: 'ready', windowsPersistentApproval: true });
  fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.windowsEnable' }));
  await screen.findByText('remoteDesktop.windowsPersistentReady');
  first.unmount();
  state.mockResolvedValue({ enabled: false, windowsRegistration: 'ready' });
  render(<RemoteDesktopSetting />);
  const remove = await screen.findByRole('button', { name: 'remoteDesktop.windowsDisable' });
  expect(screen.queryByRole('button', { name: 'remoteDesktop.windowsEnable' })).toBeNull();
  expect(screen.getByText('remoteDesktop.windowsRegistered')).toBeTruthy();
  expect(screen.queryByText('remoteDesktop.windowsPersistentReady')).toBeNull();
  expect(windowsSupport.mock.calls).toEqual([[true]]);
  state.mockResolvedValue({ enabled: false, windowsRegistration: 'missing' });
  fireEvent.click(remove);
  await act(async () => {});
  expect(windowsSupport.mock.calls).toEqual([[true], [false]]);
  expect(screen.queryByText('remoteDesktop.windowsPersistentReady')).toBeNull();
});
