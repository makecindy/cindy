import { app, Notification, type BrowserWindow } from 'electron';

import { getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { t } from '../i18n.desktop.js';
import { installedHandoverSwitch } from '../hostHandoverSwitchCore.js';
import { createLogger } from '../logger.js';
import {
  confirmInWindow, isMainConfirmationHostReady, onMainConfirmationHostReady, showNoticeInWindow,
} from '../mainConfirmation.js';
import { getDesktopNotificationsEnabled } from '../notificationService.js';
import {
  checkManagedRetirement, hasManagedRetirement, postponeManagedSwitch, requestManagedRetirement,
} from '../profileHandoverLauncher.js';
import { evaluateRelaunchBusyActivity, type RelaunchBusyActivitySources } from '../relaunchBusyActivity.js';
import { localBuddies } from './localBuddies.js';
import { buddiesWithUnconvertedRoutines, createRoutineHandoverGate } from './v1RoutineHandoverCore.js';

const log = createLogger('maker-ipc:v1-routine-handover');
const NOTICE_TIMEOUT_MS = 24 * 60 * 60_000;

export function createDesktopRoutineHandover(getMainWindow: () => BrowserWindow | null, activity: () => RelaunchBusyActivitySources) {
  const withdrawn = () => installedHandoverSwitch()?.withdrawn() === true;
  return createRoutineHandoverGate({
    handingOver: () => (hasManagedRetirement() && !withdrawn()) || (app.isPackaged && process.argv.includes('--handover-to-host')),
    working: async () => (await evaluateRelaunchBusyActivity(activity())).reasons,
    ownerRoot: () => ownerScopedUserDataPath(),
    waiting: async () => buddiesWithUnconvertedRoutines(ownerScopedUserDataPath(), await localBuddies()),
    check: async () => withdrawn() ? undefined : checkManagedRetirement(),
    postpone: postponeManagedSwitch,
    hint: (refusal) => {
      if (withdrawn()) return true;
      const message = refusal?.path && refusal.kind !== 'missing'
        ? `${t('profileHandover.SWITCH_POSTPONED')} (${refusal.path})`
        : t('profileHandover.SWITCH_POSTPONED');
      return showNoticeInWindow(getMainWindow(), message);
    },
    retire() {
      if (!withdrawn() && app.hasSingleInstanceLock() && !isAppSessionBoundaryPending() && requestManagedRetirement(getActiveAppSession(),
        check => log.warn('handover postponed to the next start: the sign-in key could not be read', { check }))) app.quit();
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
