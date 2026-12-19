import { afterEach, expect, it, vi } from 'vitest';
import type { MacComputerPermissionGuideNativeHostOptions } from '../../computer-permission-guide/MacComputerPermissionGuideNativeHost.js';
import { StandbyPermissionGuide, standbyAppName } from '../standbyGuide';

const hosts = vi.hoisted(() => [] as {
  options: MacComputerPermissionGuideNativeHostOptions; show: ReturnType<typeof vi.fn>;
  dismiss: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>;
}[]);

vi.mock('../../computer-permission-guide/MacComputerPermissionGuideNativeHost.js', () => ({
  MacComputerPermissionGuideNativeHost: class {
    show = vi.fn().mockResolvedValue(true);
    dismiss = vi.fn();
    update = vi.fn();
    constructor(public options: MacComputerPermissionGuideNativeHostOptions) { hosts.push(this); }
  },
}));

const snapshot = {
  permissionAppName: 'Cindy 远程桌面', appBundlePath: '/state/CindyRemoteDaemon.app',
  screenRecording: 'missing', accessibility: 'missing',
} as const;

afterEach(() => {
  hosts.length = 0;
  vi.useRealTimers();
});

it('uses the localized service identity without depending on Cindy UI language', () => {
  expect(standbyAppName(['zh-Hans-CN'], ['tools'])).toBe('CindyRemoteDaemon');
  expect(standbyAppName(['zh-Hans-CN'], ['tools', 'RemoteDesktop.icns'])).toBe('Cindy 远程桌面');
  expect(standbyAppName(['zh-Hant-TW'])).toBe('Cindy 遠端桌面');
  expect(standbyAppName(['fr-FR', 'zh-Hans-CN', 'en-US'])).toBe('Cindy 远程桌面');
  expect(standbyAppName(['ja-JP', 'zh-Hant-TW', 'en'])).toBe('Cindy 遠端桌面');
  expect(standbyAppName(['de-DE'])).toBe('Cindy Remote Desktop');
  expect(standbyAppName(['en-US'])).toBe('Cindy Remote Desktop');
});

it('tracks only the requested missing permission and closes only on a real grant', async () => {
  vi.useFakeTimers();
  const guide = new StandbyPermissionGuide();
  const read = vi.fn().mockResolvedValue(snapshot);
  await guide.open('screenRecording', 'zh-CN', read, () => true);
  const host = hosts[0]!;
  expect(host.options.remoteDesktopName).toBe(snapshot.permissionAppName);
  expect(host.show).toHaveBeenCalledWith(snapshot.appBundlePath, {
    accessibilityGranted: true, screenRecordingGranted: false, draggedAccessibility: false, draggedScreenRecording: false,
  }, 'zh-CN');
  host.options.onDragEnded('screenRecording', 0);
  expect(host.update).toHaveBeenLastCalledWith(expect.objectContaining({ draggedScreenRecording: false }));
  await vi.advanceTimersByTimeAsync(1);
  host.options.onDragEnded('screenRecording', 1);
  expect(host.update).toHaveBeenLastCalledWith(expect.objectContaining({ draggedScreenRecording: true, screenRecordingGranted: false }));
  await vi.advanceTimersByTimeAsync(2200);
  expect(host.dismiss).not.toHaveBeenCalled();
  read.mockResolvedValue({ ...snapshot, screenRecording: 'granted' });
  await vi.advanceTimersByTimeAsync(2200);
  expect(host.dismiss).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('does not reopen a stale pane or let an old close event dismiss a replacement', async () => {
  vi.useFakeTimers();
  const guide = new StandbyPermissionGuide();
  const delayed = Promise.withResolvers<typeof snapshot>();
  const pending = guide.open('screenRecording', 'zh-CN', () => delayed.promise, () => true);
  const read = vi.fn().mockResolvedValue(snapshot);
  await guide.open('accessibility', 'zh-CN', read, () => true);
  delayed.resolve(snapshot);
  await pending;
  expect(hosts).toHaveLength(1);
  expect(hosts[0]!.show).toHaveBeenCalledWith(snapshot.appBundlePath, expect.objectContaining({
    screenRecordingGranted: true, accessibilityGranted: false,
  }), 'zh-CN');
  await guide.open('screenRecording', 'zh-CN', read, () => true);
  hosts[0]!.options.onExited?.();
  expect(hosts[0]!.dismiss).toHaveBeenCalledOnce();
  expect(hosts[1]!.dismiss).not.toHaveBeenCalled();
  hosts[1]!.options.onCloseRequested();
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps the native target bound to the original service and its live permissions', async () => {
  vi.useFakeTimers();
  const guide = new StandbyPermissionGuide();
  const read = vi.fn().mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce({ ...snapshot, screenRecording: 'granted' })
    .mockResolvedValueOnce({ ...snapshot, appBundlePath: undefined })
    .mockResolvedValue(snapshot);
  for (let i = 0; i < 3; i++) await guide.open('screenRecording', 'en', read, () => true);
  expect(hosts).toHaveLength(0);
  let current = true;
  await guide.open('screenRecording', 'en', read, () => current);
  current = false;
  await vi.advanceTimersByTimeAsync(2300);
  expect(hosts[0]!.dismiss).toHaveBeenCalledOnce();
  await guide.open('screenRecording', 'en', read, () => true);
  read.mockResolvedValue({ ...snapshot, appBundlePath: '/other/CindyRemoteDaemon.app' });
  await hosts[1]!.options.onAuthSheetDismissed?.();
  expect(hosts[1]!.dismiss).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
