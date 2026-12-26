// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UsageWidgetBridge } from '@/widgets/UsageWidgetBridge';
import { automaticUsageState, clearUsageWidgetState, readUsageWidgetStore } from '@/widgets/usageWidgetSync';

const app = vi.hoisted(() => ({
  currentState: 'active', status: 'online',
  listeners: new Set<() => void>(),
  addEventListener(_type: string, fn: () => void) {
    app.listeners.add(fn);
    return { remove: () => app.listeners.delete(fn) };
  },
}));
const link = vi.hoisted(() => ({ readDeviceList: vi.fn(), invoke: vi.fn() }));
const widget = vi.hoisted(() => ({
  readSnapshot: () => null, clearSnapshot: () => {}, readPinnedDeviceIds: () => [], writeSnapshot: vi.fn(() => true),
}));
vi.mock('react-native', () => ({ AppState: app, Platform: { OS: 'android' } }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: (name: string) => name === 'CindyUsageWidgets' ? widget : null }));
vi.mock('@/device-link/deviceLinkStateStore', () => ({ useDeviceLinkStatus: () => app.status }));
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => link }));
vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({ initialized: true, isAuthenticated: true, user: { id: 'owner' }, accountGeneration: 4 }),
}));

const roster = { devices: [
  { deviceId: 'pc', name: 'Computer', online: true, remoteControlEnabled: true, platform: 'darwin' },
] };
const current = { ok: true, snapshot: { version: 1, sources: [], usage: { days: [], daily: [] }, generatedAtMs: 42 } };
function change(state: string) {
  app.currentState = state;
  for (const run of app.listeners) run();
}

beforeEach(() => {
  vi.useFakeTimers();
  clearUsageWidgetState();
  app.currentState = 'active';
  app.status = 'online';
  link.readDeviceList.mockResolvedValue(roster);
  link.invoke.mockResolvedValue(current);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it.each(['roster', 'snapshot'])('replays a foreground refresh after a pending %s read fails', async stage => {
  const old = Promise.withResolvers<unknown>();
  (stage === 'roster' ? link.readDeviceList : link.invoke).mockReturnValueOnce(old.promise);
  render(<UsageWidgetBridge />);
  await act(async () => {});
  change('background');
  change('active');
  change('background');
  change('active');
  expect(link.readDeviceList).toHaveBeenCalledOnce();
  await act(async () => old.reject(new Error('offline')));
  expect(automaticUsageState(readUsageWidgetStore(), 'owner')).toMatchObject({ kind: 'snapshot', snapshot: current.snapshot });
  expect(link.readDeviceList).toHaveBeenCalledTimes(2);
  expect(link.invoke).toHaveBeenCalledTimes(stage === 'roster' ? 1 : 2);
  await act(async () => { vi.advanceTimersByTime(299_999); });
  expect(link.readDeviceList).toHaveBeenCalledTimes(2);
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(link.readDeviceList).toHaveBeenCalledTimes(3);
});

it('does not convert active duplicates or a slow interval into additional reads', async () => {
  const old = Promise.withResolvers<unknown>();
  link.readDeviceList.mockReturnValueOnce(old.promise);
  render(<UsageWidgetBridge />);
  change('active');
  await act(async () => { vi.advanceTimersByTime(300_000); });
  await act(async () => old.resolve(roster));
  expect(link.readDeviceList).toHaveBeenCalledOnce();
  expect(link.invoke).toHaveBeenCalledOnce();
});

it('returns to the regular interval if the resumed read also fails', async () => {
  const old = Promise.withResolvers<unknown>();
  link.readDeviceList.mockReturnValueOnce(old.promise).mockRejectedValueOnce(new Error('still offline'));
  render(<UsageWidgetBridge />);
  change('background');
  change('active');
  await act(async () => old.reject(new Error('offline')));
  await act(async () => { vi.advanceTimersByTime(299_999); });
  expect(link.readDeviceList).toHaveBeenCalledTimes(2);
  expect(link.invoke).not.toHaveBeenCalled();
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(link.invoke).toHaveBeenCalledOnce();
});

it.each(['background', 'offline', 'unmounted'])('does not replay the refresh while %s', async state => {
  const old = Promise.withResolvers<unknown>();
  link.readDeviceList.mockReturnValueOnce(old.promise);
  const view = render(<UsageWidgetBridge />);
  change('background');
  change('active');
  if (state === 'background') change('background');
  if (state === 'offline') { app.status = 'offline'; view.rerender(<UsageWidgetBridge />); }
  if (state === 'unmounted') view.unmount();
  await act(async () => old.reject(new Error('offline')));
  expect(link.readDeviceList).toHaveBeenCalledOnce();
  expect(link.invoke).not.toHaveBeenCalled();
});
