import type { Schedule } from '@cindy/maker-scheduler';
import { afterEach, expect, it, vi } from 'vitest';
import { warnMissingHookNode } from '../missing-hook-node.desktop.js';

const ports = vi.hoisted(() => ({
  node: vi.fn(), notify: vi.fn(), enabled: vi.fn(), confirmInWindow: vi.fn(async () => true), isHostReady: vi.fn(() => true),
}));
vi.mock('../pre-run-hook.js', async importOriginal => ({
  ...await importOriginal<typeof import('../pre-run-hook.js')>(), legacyNodeExecutable: ports.node,
}));
vi.mock('../../notificationService.js', () => ({ getDesktopNotificationsEnabled: ports.enabled }));
vi.mock('../../logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../../mainConfirmation.js', () => ({
  confirmInWindow: ports.confirmInWindow,
  isMainConfirmationHostReady: ports.isHostReady,
}));
vi.mock('electron', () => ({
  Notification: class {
    static isSupported() { return true; }
    constructor(readonly options: unknown) {}
    show() { ports.notify(this.options); }
  },
}));

const event = { name: 'local event', manual: true, preRunHook: { command: 'xdt-node check.cjs' } } as Schedule;
afterEach(() => { vi.resetAllMocks(); vi.useRealTimers(); });

it('shows local events, omits demoted buddies and respects notification preferences', async () => {
  const schedules = [event, { ...event, name: 'other computer', workingDir: '/profile/owners/test/bots/bot_mia/workspace' }];
  ports.enabled.mockReturnValue(false);
  await warnMissingHookNode(schedules, null, ['bot_mia']);
  expect(ports.notify).not.toHaveBeenCalled();
  ports.enabled.mockReturnValue(true);
  await warnMissingHookNode(schedules, null, ['bot_mia']);
  expect(ports.notify).toHaveBeenCalledWith(expect.objectContaining({
    body: 'local event\n\nschedulerNodeMissing.repair',
  }));
});

it('releases startup when a PATH lookup stalls without reporting Node as missing', async () => {
  vi.useFakeTimers();
  ports.node.mockReturnValue(new Promise(() => {}));
  ports.enabled.mockReturnValue(true);
  const startup = warnMissingHookNode([event], null, []);
  await vi.advanceTimersByTimeAsync(500);
  await startup;
  expect(ports.notify).not.toHaveBeenCalled();
});

it('falls back to desktop notification until MainConfirmationHost reports ready', async () => {
  const owner = { isDestroyed: () => false } as unknown as import('electron').BrowserWindow;
  ports.enabled.mockReturnValue(true);
  ports.isHostReady.mockReturnValueOnce(false);
  await warnMissingHookNode([event], owner, []);
  expect(ports.confirmInWindow).not.toHaveBeenCalled();
  expect(ports.notify).toHaveBeenCalledOnce();

  ports.notify.mockClear();
  ports.isHostReady.mockReturnValueOnce(true);
  ports.confirmInWindow.mockResolvedValueOnce(true);
  await warnMissingHookNode([event], owner, []);
  expect(ports.confirmInWindow).toHaveBeenCalledWith(owner, expect.objectContaining({
    title: 'schedulerNodeMissing.title',
    showCancel: false,
  }));
  expect(ports.notify).not.toHaveBeenCalled();
});
