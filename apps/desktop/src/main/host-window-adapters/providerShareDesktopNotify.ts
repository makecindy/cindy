import { BrowserWindow, Notification } from 'electron';
import { focusMainWindow } from '../deepLink.js';
import { showLocalDesktopNotification } from '../localDesktopNotification.js';
import { createLogger } from '../logger.js';
import { getDesktopNotificationsEnabled } from '../desktopNotificationPreference.js';
import { isLocalPrivacyScreenActive } from '../remote-desktop/privacyScreenPresence.js';
import { isFocusedAppContentWindow } from '../windowFocusClassifier.js';
import { createProviderShareDesktopNotifier } from './providerShareDesktopNotifyCore.js';

const log = createLogger('provider-share');

export function isProviderShareAppInForeground(): boolean {
  return BrowserWindow.getAllWindows().some(
    (win) => isFocusedAppContentWindow(win) && win.isVisible() && !win.isMinimized(),
  );
}

const sharedNotify = createProviderShareDesktopNotifier({
  appInForeground: isProviderShareAppInForeground,
  isSupported: () => Notification.isSupported(),
  isNotificationsEnabled: () => getDesktopNotificationsEnabled(),
  isPrivacyScreenActive: () => isLocalPrivacyScreenActive(),
  createNotification: (title, body) => new Notification({ title, body }),
  focusMainWindow: () => { focusMainWindow(); },
  showNotification: (notification) => { showLocalDesktopNotification(notification as Notification); },
  logPhase: (sequence, phase) => { log.info('share notification lifecycle', { sequence, phase }); },
});

export function providerShareDesktopNotify(title: string, body: string, onClick: () => void): Promise<void> {
  return sharedNotify(title, body, onClick);
}
