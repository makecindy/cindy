import { Notification, type BrowserWindow } from 'electron';

import { t } from './i18n.desktop.js';
import { showLocalDesktopNotification } from './localDesktopNotification.js';
import { confirmThreeInWindow, isMainConfirmationHostReady } from './mainConfirmation.js';

export type ScheduledRelaunchPromptOutcome =
  | 'restart-now'
  | 'countdown-elapsed'
  | 'skip-today'
  | 'aborted';

export interface ScheduledRelaunchPromptOptions {
  window: BrowserWindow | null;
  countdownMs: number;
  signal: AbortSignal;
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
}

function notifyUnlessFocused(window: BrowserWindow | null): void {
  const focused = Boolean(window && !window.isDestroyed() && !window.isMinimized() && window.isFocused());
  if (focused) return;
  try {
    if (!Notification.isSupported()) return;
    showLocalDesktopNotification(new Notification({
      title: t('update.scheduledRelaunch.title'),
      body: t('update.scheduledRelaunch.message'),
    }));
  } catch {
    return;
  }
}

export async function promptScheduledRelaunch(
  options: ScheduledRelaunchPromptOptions,
): Promise<ScheduledRelaunchPromptOutcome> {
  const countdown = new AbortController();
  const timer = setTimeout(() => countdown.abort(), options.countdownMs);
  const stopCountdown = () => countdown.abort();
  options.signal.addEventListener('abort', stopCountdown, { once: true });
  try {
    if (options.signal.aborted) return 'aborted';
    notifyUnlessFocused(options.window);
    if (isMainConfirmationHostReady(options.window)) {
      const choice = await confirmThreeInWindow(
        options.window,
        {
          title: t('update.scheduledRelaunch.title'),
          message: t('update.scheduledRelaunch.message'),
          confirmText: t('update.scheduledRelaunch.restartNow'),
          tertiaryText: t('update.scheduledRelaunch.skipToday'),
          showCancel: false,
          bringToFront: true,
        },
        countdown.signal,
      );
      if (options.signal.aborted) return 'aborted';
      if (choice === 'tertiary') return 'skip-today';
      if (choice === 'confirm') return 'restart-now';
    }
    await waitForAbort(countdown.signal);
    return options.signal.aborted ? 'aborted' : 'countdown-elapsed';
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', stopCountdown);
  }
}
