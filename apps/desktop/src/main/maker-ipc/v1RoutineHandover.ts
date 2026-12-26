import { app, Notification, type BrowserWindow } from 'electron';

import { getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { t } from '../i18n.desktop.js';
import { createLogger } from '../logger.js';
import { confirmInWindow, isMainConfirmationHostReady } from '../mainConfirmation.js';
import { getDesktopNotificationsEnabled } from '../notificationService.js';
import { hasManagedRetirement, requestManagedRetirement } from '../profileHandoverLauncher.js';
import { localBuddies } from './localBuddies.js';
import { buddiesWithUnconvertedRoutines, createRoutineHandoverGate } from './v1RoutineHandoverCore.js';

const log = createLogger('maker-ipc:v1-routine-handover');
const NOTICE_TIMEOUT_MS = 24 * 60 * 60_000;

export function createDesktopRoutineHandover(getMainWindow: () => BrowserWindow | null, busy: () => boolean) {
  return createRoutineHandoverGate({
    handingOver: () => hasManagedRetirement() || (app.isPackaged && process.argv.includes('--handover-to-host')),
    busy,
    ownerRoot: () => ownerScopedUserDataPath(),
    waiting: async () => buddiesWithUnconvertedRoutines(ownerScopedUserDataPath(), await localBuddies()),
    retire() {
      if (app.hasSingleInstanceLock() && !isAppSessionBoundaryPending() && requestManagedRetirement(getActiveAppSession())) app.quit();
    },
    tell(names) {
      const message = t('profileHandover.ROUTINES_WAITING');
      const detail = names.join('\n');
      const window = getMainWindow();
      if (isMainConfirmationHostReady(window)) {
        void confirmInWindow(window, {
          message, detail, confirmText: t('commonUi.confirmDialog.confirm'), showCancel: false, timeoutMs: NOTICE_TIMEOUT_MS,
        }).catch(error => log.warn('handover notice could not be shown', { error: String(error) }));
      } else if (getDesktopNotificationsEnabled() && Notification.isSupported()) {
        new Notification({ title: 'Cindy', body: detail ? `${message}\n${detail}` : message }).show();
      }
    },
  });
}
