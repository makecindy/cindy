import { Notification } from 'electron';
import { createLogger } from '../logger.js';
import { t } from '../i18n.desktop.js';
import { showLocalDesktopNotification } from '../localDesktopNotification.js';

const log = createLogger('voice-input-global');

export const WAYLAND_COPY_HINT_CLOSE_MS = 4000;

let activeHint: { notification: Notification; closeTimer: ReturnType<typeof setTimeout> } | null = null;

export function dismissWaylandCopiedToClipboardHint(): void {
  const current = activeHint;
  activeHint = null;
  if (!current) return;
  clearTimeout(current.closeTimer);
  try {
    current.notification.close();
  } catch (error) {
    log.debug('Wayland copied-to-clipboard hint was already closed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function showWaylandCopiedToClipboardHint(): boolean {
  dismissWaylandCopiedToClipboardHint();
  try {
    if (typeof Notification?.isSupported !== 'function' || !Notification.isSupported()) return false;
    const notification = new Notification({
      title: t('voiceInputOverlay.status.copiedToClipboard'),
      body: t('voiceInputOverlay.pasteErrors.copiedToClipboard'),
      silent: true,
    });
    const closeTimer = setTimeout(() => {
      if (activeHint?.notification === notification) dismissWaylandCopiedToClipboardHint();
    }, WAYLAND_COPY_HINT_CLOSE_MS);
    activeHint = { notification, closeTimer };
    const shown = showLocalDesktopNotification(notification, () => {
      if (activeHint?.notification !== notification) return;
      clearTimeout(activeHint.closeTimer);
      activeHint = null;
    });
    if (!shown) dismissWaylandCopiedToClipboardHint();
    return shown;
  } catch (error) {
    dismissWaylandCopiedToClipboardHint();
    log.warn('could not show Wayland copied-to-clipboard hint', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
