import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const bus = vi.hoisted(() => ({ listener: null as ((label: string) => void) | null }));
vi.mock('../maker-host/override-settings-file.js', () => ({
  onSettingsFileRecovered: (listener: (label: string) => void) => {
    bus.listener = listener;
    return () => { bus.listener = null; };
  },
}));

import { refreshAfterSettingsRecovery } from '../settingsRecoveryCore.js';

const ports = { refreshOne: { sidebar: vi.fn(), menubar: vi.fn() }, providersChanged: vi.fn(), settingsPageChanged: vi.fn(), failed: vi.fn() };
let stop = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  stop = refreshAfterSettingsRecovery(ports);
});
afterEach(() => { stop(); vi.useRealTimers(); });

it('refreshes once for files that become readable together, and only the screens they belong to', () => {
  for (const label of ['sidebar', 'provider-order', 'sidebar']) bus.listener!(label);
  vi.runAllTimers();
  expect(ports.refreshOne.sidebar).toHaveBeenCalledOnce();
  expect(ports.refreshOne.menubar).not.toHaveBeenCalled();
  expect(ports.providersChanged).toHaveBeenCalledOnce();
  expect(ports.settingsPageChanged).toHaveBeenCalledOnce();
});

it('leaves an open settings page alone when only background records recovered', () => {
  for (const label of ['ghost-unread', 'usage-limit-recovery', 'provider-group-usage-seq']) bus.listener!(label);
  vi.runAllTimers();
  expect(ports.providersChanged).not.toHaveBeenCalled();
  expect(ports.settingsPageChanged).not.toHaveBeenCalled();
});

it('refreshes the other screens when one of them fails', () => {
  ports.refreshOne.sidebar.mockImplementation(() => { throw new Error('not ready'); });
  bus.listener!('sidebar');
  vi.runAllTimers();
  expect(ports.failed).toHaveBeenCalledExactlyOnceWith('sidebar', expect.any(Error));
  expect(ports.settingsPageChanged).toHaveBeenCalledOnce();
});

it('does nothing after it has been stopped', () => {
  bus.listener!('sidebar');
  stop();
  vi.runAllTimers();
  expect(bus.listener).toBeNull();
  expect(ports.settingsPageChanged).not.toHaveBeenCalled();
});
