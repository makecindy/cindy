import { Notification } from 'electron';
import { createLogger } from '../logger.js';
import { t } from '../i18n.desktop.js';
import { showLocalDesktopNotification } from '../localDesktopNotification.js';

const log = createLogger('voice-input-global');

/** 系统通知不抢键盘焦点；停留过久会堆在通知中心，所以短暂显示后主动收起。 */
export const WAYLAND_COPY_HINT_CLOSE_MS = 4000;

let activeHint: { notification: Notification; closeTimer: ReturnType<typeof setTimeout> } | null = null;

function dismissActiveHint(): void {
  const current = activeHint;
  activeHint = null;
  if (!current) return;
  clearTimeout(current.closeTimer);
  try {
    current.notification.close();
  } catch {
    // 通知已被系统关闭时 close 可能抛错，无需处理。
  }
}

/**
 * Wayland 下识别结果确认写入剪贴板后，浮窗会隐藏以把焦点还给目标窗口，
 * 浮窗里的「请按 Ctrl+V」卡片因此无法显示。改用不抢焦点的系统通知提示一次。
 */
export function showWaylandCopiedToClipboardHint(): boolean {
  dismissActiveHint();
  try {
    if (typeof Notification?.isSupported !== 'function' || !Notification.isSupported()) return false;
    const notification = new Notification({
      title: t('voiceInputOverlay.status.copiedToClipboard'),
      body: t('voiceInputOverlay.pasteErrors.copiedToClipboard'),
      silent: true,
    });
    const closeTimer = setTimeout(() => {
      if (activeHint?.notification === notification) dismissActiveHint();
    }, WAYLAND_COPY_HINT_CLOSE_MS);
    activeHint = { notification, closeTimer };
    const shown = showLocalDesktopNotification(notification, () => {
      if (activeHint?.notification !== notification) return;
      clearTimeout(activeHint.closeTimer);
      activeHint = null;
    });
    if (!shown) dismissActiveHint();
    return shown;
  } catch (error) {
    dismissActiveHint();
    log.warn('could not show Wayland copied-to-clipboard hint', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
