import { app, Notification, type BrowserWindow } from 'electron';

import { HOST_SWITCH_POSTPONED_TEXT } from '../../shared/windowSlashCommands.js';
import { getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { providerShareOpenedSinceCheck, readProviderShareActivity } from '../device-link/providerShareActivity.js';
import { readSelfHostedRelayActivity } from '../device-link/selfHostedRelayActivityCore.js';
import { getUserDataDir } from '../userDataPath.js';
import { t } from '../i18n.desktop.js';
import { installedHandoverSwitch } from '../hostHandoverSwitchCore.js';
import { createLogger } from '../logger.js';
import {
  confirmInWindow, isMainConfirmationHostReady, onMainConfirmationHostReady, showNoticeInWindow,
} from '../mainConfirmation.js';
import { getDesktopNotificationsEnabled } from '../notificationService.js';
import {
  checkManagedRetirement, hasManagedRetirement, managedSwitchPostponedReason, postponeManagedSwitch, requestManagedRetirement,
} from '../profileHandoverLauncher.js';
import { pluginSignInActive } from '../pluginSignInActivity.js';
import { evaluateRelaunchBusyActivity, type RelaunchBusyActivitySources } from '../relaunchBusyActivity.js';
import { readUnsentWork } from '../unsentWorkQuery.js';
import { localBuddies } from './localBuddies.js';
import { buddiesWithUnconvertedRoutines, createRoutineHandoverGate } from './v1RoutineHandoverCore.js';

const log = createLogger('maker-ipc:v1-routine-handover');
const NOTICE_TIMEOUT_MS = 24 * 60 * 60_000;

export function createDesktopRoutineHandover(
  getMainWindow: () => BrowserWindow | null,
  activity: () => RelaunchBusyActivitySources,
  inVoiceCall: () => boolean,
) {
  const withdrawn = () => installedHandoverSwitch()?.withdrawn() === true;
  const postponedNotInApplications = () => !withdrawn() && managedSwitchPostponedReason() === 'not-in-applications';
  const switching = () => hasManagedRetirement() && !withdrawn();
  const cliHandover = () => app.isPackaged && process.argv.includes('--handover-to-host');
  const notInApplications = () =>
    (switching() || postponedNotInApplications() || cliHandover())
    && installedHandoverSwitch()?.started?.() !== true
    && installedHandoverSwitch()?.outsideApplications() === true;
  const selfHostedRelay = () => {
    if (!switching()) return 'none' as const;
    try { return readSelfHostedRelayActivity(getUserDataDir()); }
    catch { return 'unknown' as const; }
  };
  const stayForRelayNow = () => {
    const relay = selfHostedRelay();
    return relay === 'none' ? null : relay === 'active' ? 'self-hosted-relay' as const : 'check' as const;
  };
  return createRoutineHandoverGate({
    handingOver: () => switching() || postponedNotInApplications() || cliHandover(),
    working: async () => (await evaluateRelaunchBusyActivity(activity())).reasons,
    unsent: async () => {
      if (!hasManagedRetirement() || withdrawn()) return [];
      const inWindows = await readUnsentWork();
      return [
        ...inWindows,
        ...(inVoiceCall() ? ['voice-call'] : []),
        ...(pluginSignInActive() ? ['plugin-sign-in'] : []),
      ];
    },
    notInApplications,
    sharing: async () => {
      if (!switching()) return 'none';
      const sharing = await readProviderShareActivity();
      return switching() ? sharing : 'none';
    },
    selfHostedRelay,
    stayNow: () => notInApplications() ? 'not-in-applications' : !switching() ? null : providerShareOpenedSinceCheck() ? 'sharing' : stayForRelayNow(),
    ownerRoot: () => ownerScopedUserDataPath(),
    waiting: async () => buddiesWithUnconvertedRoutines(ownerScopedUserDataPath(), await localBuddies()),
    check: async () => withdrawn() ? undefined : checkManagedRetirement(),
    postpone: postponeManagedSwitch,
    hint: (reason) => withdrawn() || showNoticeInWindow(
      getMainWindow(),
      t(HOST_SWITCH_POSTPONED_TEXT[reason]),
    ),
    retire() {
      if (withdrawn() || !app.hasSingleInstanceLock() || isAppSessionBoundaryPending()) return false;
      if (!requestManagedRetirement(getActiveAppSession(),
        check => log.warn('handover postponed to the next start: the sign-in key could not be read', { check }))) return false;
      app.quit();
      return true;
    },
    show(names) {
      const window = getMainWindow();
      if (!isMainConfirmationHostReady(window)) return false;
      void confirmInWindow(window, {
        message: t('profileHandover.ROUTINES_WAITING'), detail: names.join('\n'),
        confirmText: t('commonUi.confirmDialog.confirm'), showCancel: false, timeoutMs: NOTICE_TIMEOUT_MS,
      }).catch(error => log.warn('handover notice could not be shown', { error: String(error) }));
      return true;
    },
    notify(names) {
      if (!getDesktopNotificationsEnabled() || !Notification.isSupported()) return false;
      new Notification({ title: 'Cindy', body: [t('profileHandover.ROUTINES_WAITING'), ...names].join('\n') }).show();
      return true;
    },
    onShowable: onMainConfirmationHostReady,
  });
}
