import type { Schedule } from '@cindy/maker-scheduler';
import { dialog, Notification, type BrowserWindow } from 'electron';
import { t } from '../i18n.desktop.js';
import { createLogger } from '../logger';
import { legacyNodeExecutable, usesLegacyNode } from './pre-run-hook.js';

const log = createLogger('scheduler-host');

export async function warnMissingHookNode(active: Iterable<Schedule>, owner: BrowserWindow | null): Promise<void> {
  const affected = Array.from(active).filter(schedule =>
    !schedule.manual && usesLegacyNode(schedule.preRunHook?.command ?? ''));
  if (!affected.length || await legacyNodeExecutable(process.env)) return;
  const message = t('schedulerNodeMissing.title');
  const detail = affected.map(schedule => schedule.name).join('\n') + '\n\n' + t('schedulerNodeMissing.repair');
  if (owner && !owner.isDestroyed()) {
    void dialog.showMessageBox(owner, { type: 'warning', message, detail })
      .catch(error => log.warn('Could not display pre-run hook dependency notice', { error: String(error) }));
  } else if (Notification.isSupported()) {
    new Notification({ title: message, body: detail }).show();
  }
}
