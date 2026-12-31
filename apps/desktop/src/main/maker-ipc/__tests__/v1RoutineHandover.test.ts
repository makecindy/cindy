import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  app: { isPackaged: true, hasSingleInstanceLock: () => true, quit: vi.fn() },
  retire: vi.fn(() => true),
  check: vi.fn(async () => ({ ok: true }) as import('../../managedProfileCheckCore.js').ProfileCheck),
  postpone: vi.fn(),
  notice: vi.fn(() => true),
  withdrawn: vi.fn(() => false),
  buddies: vi.fn(async () => [] as Array<{ id: string; name: string }>),
}));
vi.mock('electron', () => ({ app: mocks.app, Notification: { isSupported: () => false } }));
vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ dataOwnerId: 'local', generation: 1 }), isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: () => '/owner-without-routines',
}));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));
vi.mock('../../mainConfirmation.js', () => ({
  confirmInWindow: vi.fn(), showNoticeInWindow: mocks.notice, isMainConfirmationHostReady: () => false, onMainConfirmationHostReady: () => () => {},
}));
vi.mock('../../notificationService.js', () => ({ getDesktopNotificationsEnabled: () => false }));
vi.mock('../../profileHandoverLauncher.js', () => ({
  hasManagedRetirement: () => true, requestManagedRetirement: mocks.retire,
  checkManagedRetirement: mocks.check, postponeManagedSwitch: mocks.postpone,
}));
vi.mock('../../hostHandoverSwitchCore.js', () => ({ installedHandoverSwitch: () => ({ withdrawn: mocks.withdrawn }) }));
vi.mock('../localBuddies.js', () => ({ localBuddies: mocks.buddies }));

import type { RelaunchBusyActivitySources } from '../../relaunchBusyActivity.js';
import { createDesktopRoutineHandover } from '../v1RoutineHandover.js';

const idle: RelaunchBusyActivitySources = {
  anySessionInTurn: () => false, listClaudeBackgroundSessions: () => [], anyGhostSessionBusy: () => false, anyBackgroundBashRunning: () => false,
  anyCindySlotJobRunning: () => false, anyPiSubagentRunning: () => false, anySchedulerRunRunning: async () => false,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.withdrawn.mockReturnValue(false);
});

it.each(['signedIn', 'upgraded'] as const)('a switch turned off while Cindy is open no longer begins after %s', async event => {
  const gate = createDesktopRoutineHandover(() => null, () => idle);
  mocks.withdrawn.mockReturnValue(true);
  await gate[event]();
  expect(mocks.buddies).not.toHaveBeenCalled();
  expect(mocks.check).not.toHaveBeenCalled();
  expect(mocks.retire).not.toHaveBeenCalled();
  expect(mocks.app.quit).not.toHaveBeenCalled();
  mocks.withdrawn.mockReturnValue(false);
  await gate[event]();
  expect(mocks.retire).toHaveBeenCalledOnce();
  expect(mocks.app.quit).toHaveBeenCalledOnce();
});

it.each([[false, 1], [true, 0]] as const)('a check that did not pass is told only while the switch is still wanted (turned off: %s)', async (turnedOff, notices) => {
  mocks.check.mockImplementationOnce(async () => {
    mocks.withdrawn.mockReturnValue(turnedOff);
    return { ok: false, operation: 'scan-profile', stage: 'entry', code: 'UNKNOWN', kind: 'unknown' };
  });
  await createDesktopRoutineHandover(() => null, () => idle).signedIn();
  expect(mocks.postpone).toHaveBeenCalledExactlyOnceWith('check');
  expect(mocks.notice).toHaveBeenCalledTimes(notices);
  if (notices) expect(mocks.notice).toHaveBeenCalledWith(null, 'profileHandover.SWITCH_POSTPONED');
  expect(mocks.retire).not.toHaveBeenCalled();
});

it.each<[string, Partial<RelaunchBusyActivitySources>]>([
  ['a task', { anySessionInTurn: () => true }],
  ['background work of a task', { listClaudeBackgroundSessions: () => ['task'] }],
  ['a background command', { anyBackgroundBashRunning: () => true }],
  ['a scheduled task', { anySchedulerRunRunning: async () => true }],
  ['an image being made', { anyCindySlotJobRunning: () => true }],
  ['a plugin', { anyGhostSessionBusy: () => true }],
  ['a subtask', { anyPiSubagentRunning: () => true }],
])('stays open for the rest of this run while %s is running', async (_, activity) => {
  await createDesktopRoutineHandover(() => null, () => ({ ...idle, ...activity })).signedIn();
  expect(mocks.check).toHaveBeenCalledOnce();
  expect(mocks.postpone).toHaveBeenCalledExactlyOnceWith('busy');
  expect(mocks.notice).toHaveBeenCalledExactlyOnceWith(null, 'profileHandover.SWITCH_POSTPONED_BUSY');
  expect(mocks.retire).not.toHaveBeenCalled();
  expect(mocks.app.quit).not.toHaveBeenCalled();
});

it('postpones with the busy hint when a task is already running after upgrade', async () => {
  await createDesktopRoutineHandover(() => null, () => ({ ...idle, anySessionInTurn: () => true })).upgraded();
  expect(mocks.postpone).toHaveBeenCalledExactlyOnceWith('busy');
  expect(mocks.notice).toHaveBeenCalledExactlyOnceWith(null, 'profileHandover.SWITCH_POSTPONED_BUSY');
  expect(mocks.retire).not.toHaveBeenCalled();
  expect(mocks.app.quit).not.toHaveBeenCalled();
});
