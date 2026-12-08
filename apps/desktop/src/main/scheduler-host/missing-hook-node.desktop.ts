import type { Schedule } from '@cindy/maker-scheduler';
import { Notification, type BrowserWindow } from 'electron';
import { t } from '../i18n.desktop.js';
import { createLogger } from '../logger';
import { confirmInWindow, isMainConfirmationHostWindow } from '../mainConfirmation.js';
import { legacyNodeExecutable, usesLegacyNode } from './pre-run-hook.js';

import { isTeammateProjectElsewhere } from './teammateHomeGuard.js';
import { getDesktopNotificationsEnabled } from '../notificationService.js';

const log = createLogger('scheduler-host');

export async function warnMissingHookNode(active: Iterable<Schedule>, owner: BrowserWindow | null, demotedBotIds: readonly string[]): Promise<void> {
  const affected = Array.from(active).filter(schedule =>
    usesLegacyNode(schedule.preRunHook?.command ?? '') && !isTeammateProjectElsewhere(schedule.workingDir, demotedBotIds));
  if (!affected.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const found = await Promise.race([
      legacyNodeExecutable(process.env),
      new Promise<true>(resolve => { timer = setTimeout(() => resolve(true), 500); }),
    ]);
    if (found) return;
  } finally {
    clearTimeout(timer);
  }
  const message = t('schedulerNodeMissing.title');
  const detail = affected.map(schedule => schedule.name).join('\n') + '\n\n' + t('schedulerNodeMissing.repair');
  if (owner && !owner.isDestroyed() && isMainConfirmationHostWindow(owner)) {
    void confirmInWindow(owner, {
      title: message,
      message,
      detail,
      confirmText: t('commonUi.confirmDialog.confirm'),
      showCancel: false,
    }).catch(error => log.warn('Could not display pre-run hook dependency notice', { error: String(error) }));
  } else if (getDesktopNotificationsEnabled() && Notification.isSupported()) {
    new Notification({ title: message, body: detail }).show();
  }
}
