import { Notification, dialog, type BrowserWindow } from 'electron';

import { t } from '../i18n.desktop.js';
import { showLocalDesktopNotification } from '../localDesktopNotification.js';
import { confirmInWindow, isMainConfirmationHostWindow } from '../mainConfirmation.js';
import { isLocalPrivacyScreenActive } from '../remote-desktop/privacyScreenPresence.js';
import type { SetupTransferPrompt } from './transfer.js';

const MAX_LINES = 12;

function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => values[name] ?? match);
}

function bulletList(items: readonly string[]): string {
  const shown = items.slice(0, MAX_LINES).map((item) => `• ${item}`);
  if (items.length > MAX_LINES) {
    shown.push(fill(t('setupMigration.transfer.prompt.more'), { count: String(items.length - MAX_LINES) }));
  }
  return shown.join('\n');
}

export function setupTransferPromptText(prompt: SetupTransferPrompt): { message: string; detail: string } {
  const sections: string[] = [];
  if (prompt.secrets.length > 0) {
    sections.push(`${t('setupMigration.transfer.prompt.secrets')}\n${bulletList(prompt.secrets)}`);
  }
  if (prompt.ssh) {
    const fingerprint = prompt.ssh.fingerprint
      ? `\n${fill(t('setupMigration.transfer.prompt.sshKey'), { fingerprint: prompt.ssh.fingerprint })}`
      : '';
    sections.push(`${t('setupMigration.transfer.prompt.ssh')}\n${bulletList(prompt.ssh.hosts)}${fingerprint}`);
  }
  if (prompt.skills && prompt.skills.length > 0) {
    sections.push(`${t('setupMigration.transfer.prompt.skills')}\n${bulletList(prompt.skills)}`);
  }
  sections.push(fill(t('setupMigration.transfer.prompt.code'), { code: prompt.code }));
  sections.push(t('setupMigration.transfer.prompt.notice'));
  return {
    message: fill(t('setupMigration.transfer.prompt.message'), { name: prompt.requester }),
    detail: sections.join('\n\n'),
  };
}

export async function confirmSetupTransfer(
  prompt: SetupTransferPrompt,
  timeoutMs: number,
  parent: BrowserWindow | null,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const { message, detail } = setupTransferPromptText(prompt);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const window = parent && !parent.isDestroyed() ? parent : null;
    if (window && !isMainConfirmationHostWindow(window)) {
      return false;
    }
    const wasFocused = Boolean(window && !window.isMinimized() && window.isFocused());
    try {
      if (!wasFocused && !isLocalPrivacyScreenActive() && Notification.isSupported()) {
        const notice = new Notification({
          title: t('setupMigration.transfer.prompt.title'),
          body: `${message} (${prompt.code})`,
        });
        showLocalDesktopNotification(notice);
      }
    } catch {
    }
    if (window) {
      const approved = await confirmInWindow(
        window,
        {
          title: t('setupMigration.transfer.prompt.title'),
          message,
          detail,
          confirmText: t('setupMigration.transfer.prompt.allow'),
          cancelText: t('setupMigration.transfer.prompt.deny'),
          confirmVariant: 'destructive',
          bringToFront: true,
          timeoutMs,
        },
        controller.signal,
      );
      return !controller.signal.aborted && approved;
    }
    const result = await dialog.showMessageBox({
      type: 'warning',
      title: t('setupMigration.transfer.prompt.title'),
      message,
      detail,
      buttons: [t('setupMigration.transfer.prompt.deny'), t('setupMigration.transfer.prompt.allow')],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal: controller.signal,
    });
    return !controller.signal.aborted && result.response === 1;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
