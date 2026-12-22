import type { Notification } from 'electron';
import { isLocalPrivacyScreenActive, onLocalPrivacyScreenChange } from './remote-desktop/privacyScreenPresence.js';

const liveNotifications = new Map<Notification, () => void>();

onLocalPrivacyScreenChange((active) => {
  if (!active) return;
  for (const notification of [...liveNotifications.keys()]) {
    try {
      dismissLocalDesktopNotification(notification);
    } catch {
      continue;
    }
  }
});

export function dismissLocalDesktopNotification(notification: Notification): void {
  liveNotifications.get(notification)?.();
  notification.close();
}

export function showLocalDesktopNotification(notification: Notification, onRelease?: () => void): boolean {
  if (isLocalPrivacyScreenActive()) {
    onRelease?.();
    return false;
  }
  const release = () => {
    if (!liveNotifications.delete(notification)) return;
    notification.removeListener('click', release);
    notification.removeListener('close', release);
    notification.removeListener('failed', release);
    onRelease?.();
  };
  liveNotifications.set(notification, release);
  notification.prependListener('click', release);
  notification.on('close', release);
  notification.on('failed', release);
  try {
    notification.show();
  } catch (error) {
    release();
    throw error;
  }
  return true;
}
