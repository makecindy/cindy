import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  app: { isPackaged: true, hasSingleInstanceLock: () => true, quit: vi.fn() },
  retire: vi.fn(() => true),
  check: vi.fn(async () => ({ ok: true }) as import('../../managedProfileCheckCore.js').ProfileCheck),
  postpone: vi.fn(),
  postponedReason: vi.fn((): import('../../../shared/windowSlashCommands.js').HostSwitchPostponeReason | undefined => undefined),
  notice: vi.fn(() => true),
  withdrawn: vi.fn(() => false),
  outsideApplications: vi.fn(() => false),
  managed: vi.fn(() => true),
  unsent: vi.fn(async () => [] as string[]),
  sharing: vi.fn(async () => 'none' as import('../../device-link/providerShareActivityCore.js').ProviderShareActivity),
  opened: vi.fn(() => false),
  selfHostedRelay: vi.fn(() => 'none' as import('../../device-link/selfHostedRelayActivityCore.js').SelfHostedRelayActivity),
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
  hasManagedRetirement: mocks.managed, requestManagedRetirement: mocks.retire,
  checkManagedRetirement: mocks.check, postponeManagedSwitch: mocks.postpone,
  managedSwitchPostponedReason: mocks.postponedReason,
}));
vi.mock('../../hostHandoverSwitchCore.js', () => ({
  installedHandoverSwitch: () => ({ withdrawn: mocks.withdrawn, outsideApplications: mocks.outsideApplications }),
}));
vi.mock('../../device-link/providerShareActivity.js', () => ({
  readProviderShareActivity: mocks.sharing, providerShareOpenedSinceCheck: mocks.opened,
}));
vi.mock('../../device-link/selfHostedRelayActivityCore.js', () => ({ readSelfHostedRelayActivity: mocks.selfHostedRelay }));
vi.mock('../../userDataPath.js', () => ({ getUserDataDir: () => '/user-data' }));
vi.mock('../../unsentWorkQuery.js', () => ({ readUnsentWork: mocks.unsent }));
vi.mock('../localBuddies.js', () => ({ localBuddies: mocks.buddies }));

import { HOST_SWITCH_POSTPONED_TEXT } from '../../../shared/windowSlashCommands.js';
import type { RelaunchBusyActivitySources } from '../../relaunchBusyActivity.js';
import { duringPluginSignIn } from '../../pluginSignInActivity.js';
import { createDesktopRoutineHandover } from '../v1RoutineHandover.js';

const idle: RelaunchBusyActivitySources = {
  anySessionInTurn: () => false, listClaudeBackgroundSessions: () => [], anyGhostSessionBusy: () => false, anyBackgroundBashRunning: () => false,
  anyCindySlotJobRunning: () => false, anyPiSubagentRunning: () => false, anySchedulerRunRunning: async () => false,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.withdrawn.mockReturnValue(false);
  mocks.outsideApplications.mockReturnValue(false);
  mocks.postponedReason.mockReturnValue(undefined);
  mocks.managed.mockReturnValue(true);
  mocks.unsent.mockResolvedValue([]);
  mocks.sharing.mockResolvedValue('none');
  mocks.opened.mockReturnValue(false);
  mocks.selfHostedRelay.mockReturnValue('none');
});

it.each(['signedIn', 'upgraded'] as const)('a switch turned off while Cindy is open no longer begins after %s', async event => {
  const gate = createDesktopRoutineHandover(() => null, () => idle, () => false);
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
  await createDesktopRoutineHandover(() => null, () => idle, () => false).signedIn();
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
  await createDesktopRoutineHandover(() => null, () => ({ ...idle, ...activity }), () => false).signedIn();
  expect(mocks.check).toHaveBeenCalledOnce();
  expect(mocks.postpone).toHaveBeenCalledExactlyOnceWith('busy');
  expect(mocks.notice).toHaveBeenCalledExactlyOnceWith(null, 'profileHandover.SWITCH_POSTPONED_BUSY');
  expect(mocks.retire).not.toHaveBeenCalled();
  expect(mocks.app.quit).not.toHaveBeenCalled();
});

it('postpones with the busy hint when a task is already running after upgrade', async () => {
  await createDesktopRoutineHandover(() => null, () => ({ ...idle, anySessionInTurn: () => true }), () => false).upgraded();
  expect(mocks.postpone).toHaveBeenCalledExactlyOnceWith('busy');
  expect(mocks.notice).toHaveBeenCalledExactlyOnceWith(null, 'profileHandover.SWITCH_POSTPONED_BUSY');
  expect(mocks.retire).not.toHaveBeenCalled();
  expect(mocks.app.quit).not.toHaveBeenCalled();
});

async function expectPostponed(
  gate: ReturnType<typeof createDesktopRoutineHandover>,
  reason: keyof typeof HOST_SWITCH_POSTPONED_TEXT = 'check',
) {
  await gate.signedIn();
  expect(mocks.postpone).toHaveBeenCalledExactlyOnceWith(reason);
  expect(mocks.notice).toHaveBeenCalledExactlyOnceWith(
    null,
    HOST_SWITCH_POSTPONED_TEXT[reason],
  );
  expect(mocks.retire).not.toHaveBeenCalled();
  expect(mocks.app.quit).not.toHaveBeenCalled();
}

it.each(['draft', 'message-edit', 'question', 'attachment', 'file-edit', 'dictation'])('stays open and explains why when a window reports %s', async kind => {
  mocks.unsent.mockResolvedValue([kind]);
  await expectPostponed(createDesktopRoutineHandover(() => null, () => idle, () => false), 'unsent');
});

it('stays open with the generic postpone notice when a window does not respond', async () => {
  mocks.unsent.mockResolvedValue(['window-not-responding']);
  await expectPostponed(createDesktopRoutineHandover(() => null, () => idle, () => false), 'check');
});

it('stays open during a voice call that began while windows were answering', async () => {
  let calling = false;
  mocks.unsent.mockImplementation(async () => { calling = true; return []; });
  await expectPostponed(createDesktopRoutineHandover(() => null, () => idle, () => calling), 'check');
});

it('stays open during a plugin sign-in and switches once it has ended', async () => {
  const signIn = Promise.withResolvers<void>();
  const signingIn = duringPluginSignIn(() => signIn.promise);
  await expectPostponed(createDesktopRoutineHandover(() => null, () => idle, () => false), 'check');
  signIn.resolve();
  await signingIn;
  await createDesktopRoutineHandover(() => null, () => idle, () => false).signedIn();
  expect(mocks.app.quit).toHaveBeenCalledOnce();
});

it.each([['sharing', 'sharing'], ['unknown', 'check']] as const)('stays open and explains why when sharing is %s', async (sharing, reason) => {
  mocks.sharing.mockResolvedValue(sharing);
  await expectPostponed(createDesktopRoutineHandover(() => null, () => idle, () => false), reason);
});

it('stays open when sharing starts while the windows are answering', async () => {
  mocks.unsent.mockImplementation(async () => { mocks.opened.mockReturnValue(true); return []; });
  await expectPostponed(createDesktopRoutineHandover(() => null, () => idle, () => false), 'sharing');
});

it.each([['active', 'self-hosted-relay'], ['unknown', 'check']] as const)('stays open and explains why when self-hosted relay is %s', async (relay, reason) => {
  mocks.selfHostedRelay.mockReturnValue(relay);
  await expectPostponed(createDesktopRoutineHandover(() => null, () => idle, () => false), reason);
});

it('stays open via stayNow when self-hosted relay enables while the windows are answering, after sharing', async () => {
  mocks.unsent.mockImplementation(async () => { mocks.selfHostedRelay.mockReturnValue('active'); return []; });
  await expectPostponed(createDesktopRoutineHandover(() => null, () => idle, () => false), 'self-hosted-relay');
  vi.clearAllMocks();
  mocks.selfHostedRelay.mockReturnValue('none');
  mocks.unsent.mockImplementation(async () => {
    mocks.opened.mockReturnValue(true);
    mocks.selfHostedRelay.mockReturnValue('active');
    return [];
  });
  await expectPostponed(createDesktopRoutineHandover(() => null, () => idle, () => false), 'sharing');
  vi.clearAllMocks();
  mocks.opened.mockReturnValue(false);
  mocks.selfHostedRelay.mockReturnValue('none');
  mocks.unsent.mockImplementation(async () => {
    mocks.selfHostedRelay.mockImplementation(() => { throw new Error('disk unreadable'); });
    return [];
  });
  await expectPostponed(createDesktopRoutineHandover(() => null, () => idle, () => false), 'check');
});

it('says nothing about sharing once the switch was turned off meanwhile', async () => {
  mocks.sharing.mockImplementation(async () => { mocks.withdrawn.mockReturnValue(true); return 'sharing'; });
  await createDesktopRoutineHandover(() => null, () => idle, () => false).signedIn();
  expect(mocks.postpone).not.toHaveBeenCalled();
  expect(mocks.app.quit).not.toHaveBeenCalled();
});

it('leaves windows alone when no switch is about to happen', async () => {
  mocks.managed.mockReturnValue(false);
  mocks.check.mockResolvedValueOnce(undefined as never);
  mocks.retire.mockReturnValueOnce(false);
  await createDesktopRoutineHandover(() => null, () => idle, () => true).signedIn();
  expect(mocks.unsent).not.toHaveBeenCalled();
  expect(mocks.sharing).not.toHaveBeenCalled();
  expect(mocks.selfHostedRelay).not.toHaveBeenCalled();
  expect(mocks.postpone).not.toHaveBeenCalled();
  expect(mocks.notice).not.toHaveBeenCalled();
  expect(mocks.app.quit).not.toHaveBeenCalled();
});

it('prefers the busy notice over unsent when a task is running alongside unsent content', async () => {
  mocks.unsent.mockResolvedValue(['draft']);
  await expectPostponed(createDesktopRoutineHandover(() => null, () => ({ ...idle, anySessionInTurn: () => true }), () => false), 'busy');

  vi.clearAllMocks();
  let busy = false;
  mocks.unsent.mockImplementation(async () => { busy = true; return ['draft']; });
  await expectPostponed(createDesktopRoutineHandover(() => null, () => ({ ...idle, anySessionInTurn: () => busy }), () => false), 'busy');
});

it('does not postpone or show a busy notice after requestManagedRetirement succeeds, but still does when it fails', async () => {
  let busy = false;
  const accepted = createDesktopRoutineHandover(() => null, () => ({ ...idle, anySessionInTurn: () => busy }), () => false);
  await accepted.signedIn();
  expect(mocks.retire).toHaveBeenCalledOnce();
  expect(mocks.app.quit).toHaveBeenCalledOnce();
  busy = true;
  await accepted.upgraded();
  expect(mocks.retire).toHaveBeenCalledOnce();
  expect(mocks.app.quit).toHaveBeenCalledOnce();
  expect(mocks.postpone).not.toHaveBeenCalled();
  expect(mocks.notice).not.toHaveBeenCalled();

  vi.clearAllMocks();
  busy = false;
  mocks.retire.mockReturnValueOnce(false);
  const notLocked = createDesktopRoutineHandover(() => null, () => ({ ...idle, anySessionInTurn: () => busy }), () => false);
  await notLocked.signedIn();
  expect(mocks.retire).toHaveBeenCalledOnce();
  expect(mocks.app.quit).not.toHaveBeenCalled();
  busy = true;
  await notLocked.upgraded();
  expect(mocks.postpone).toHaveBeenCalledExactlyOnceWith('busy');
  expect(mocks.notice).toHaveBeenCalledExactlyOnceWith(null, 'profileHandover.SWITCH_POSTPONED_BUSY');
});

it('shows the move-to-Applications notice first when postponed at startup or during retirement, and stays quiet if withdrawn', async () => {
  mocks.managed.mockReturnValue(false);
  mocks.postponedReason.mockReturnValue('not-in-applications');
  mocks.outsideApplications.mockReturnValue(true);
  mocks.sharing.mockResolvedValue('sharing');
  mocks.selfHostedRelay.mockReturnValue('active');
  mocks.unsent.mockResolvedValue(['draft']);
  await expectPostponed(createDesktopRoutineHandover(() => null, () => ({ ...idle, anySessionInTurn: () => true }), () => false), 'not-in-applications');
  expect(mocks.sharing).not.toHaveBeenCalled();
  expect(mocks.selfHostedRelay).not.toHaveBeenCalled();
  expect(mocks.check).not.toHaveBeenCalled();

  vi.clearAllMocks();
  mocks.managed.mockReturnValue(false);
  mocks.postponedReason.mockReturnValue('not-in-applications');
  mocks.outsideApplications.mockReturnValue(true);
  mocks.withdrawn.mockReturnValue(true);
  await createDesktopRoutineHandover(() => null, () => idle, () => false).signedIn();
  expect(mocks.postpone).not.toHaveBeenCalled();
  expect(mocks.notice).not.toHaveBeenCalled();
});

it('shows the move-to-Applications notice only once across repeated signedIn and upgraded calls', async () => {
  mocks.managed.mockReturnValue(false);
  mocks.postponedReason.mockReturnValue('not-in-applications');
  mocks.outsideApplications.mockReturnValue(true);
  mocks.sharing.mockResolvedValue('sharing');
  mocks.selfHostedRelay.mockReturnValue('active');
  mocks.unsent.mockResolvedValue(['draft']);
  const gate = createDesktopRoutineHandover(() => null, () => ({ ...idle, anySessionInTurn: () => true }), () => false);
  await gate.signedIn();
  await gate.signedIn();
  await gate.upgraded();
  expect(mocks.postpone).toHaveBeenCalledExactlyOnceWith('not-in-applications');
  expect(mocks.notice).toHaveBeenCalledExactlyOnceWith(null, 'profileHandover.SWITCH_POSTPONED_NOT_IN_APPLICATIONS');
  expect(mocks.sharing).not.toHaveBeenCalled();
  expect(mocks.selfHostedRelay).not.toHaveBeenCalled();
  expect(mocks.unsent).not.toHaveBeenCalled();
  expect(mocks.check).not.toHaveBeenCalled();
  expect(mocks.retire).not.toHaveBeenCalled();
  expect(mocks.app.quit).not.toHaveBeenCalled();
});
