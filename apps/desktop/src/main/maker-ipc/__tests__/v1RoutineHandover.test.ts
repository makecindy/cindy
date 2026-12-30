import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  app: { isPackaged: true, hasSingleInstanceLock: () => true, quit: vi.fn() },
  retire: vi.fn(() => true),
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
  confirmInWindow: vi.fn(), isMainConfirmationHostReady: () => false, onMainConfirmationHostReady: () => () => {},
}));
vi.mock('../../notificationService.js', () => ({ getDesktopNotificationsEnabled: () => false }));
vi.mock('../../profileHandoverLauncher.js', () => ({ hasManagedRetirement: () => true, requestManagedRetirement: mocks.retire }));
vi.mock('../../hostHandoverSwitchCore.js', () => ({ installedHandoverSwitch: () => ({ withdrawn: mocks.withdrawn }) }));
vi.mock('../localBuddies.js', () => ({ localBuddies: mocks.buddies }));

import { createDesktopRoutineHandover } from '../v1RoutineHandover.js';

beforeEach(() => { vi.clearAllMocks(); });

it.each(['signedIn', 'upgraded'] as const)('a switch turned off while Cindy is open no longer begins after %s', async event => {
  const gate = createDesktopRoutineHandover(() => null, () => false);
  mocks.withdrawn.mockReturnValue(true);
  await gate[event]();
  expect(mocks.buddies).not.toHaveBeenCalled();
  expect(mocks.retire).not.toHaveBeenCalled();
  expect(mocks.app.quit).not.toHaveBeenCalled();
  mocks.withdrawn.mockReturnValue(false);
  await gate[event]();
  expect(mocks.retire).toHaveBeenCalledOnce();
  expect(mocks.app.quit).toHaveBeenCalledOnce();
});
