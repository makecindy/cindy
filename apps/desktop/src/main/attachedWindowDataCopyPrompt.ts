import type { Dialog } from 'electron';
import type { WindowDataFailureChoice } from './attachedWindowDataCopyCore.js';

export async function promptAttachedWindowDataCopyFailure(
  dialog: Pick<Dialog, 'showMessageBox'>,
  t: (key: string) => string,
): Promise<WindowDataFailureChoice> {
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    title: 'Cindy',
    message: t('profileHandover.WINDOW_DATA_COPY_FAILED'),
    buttons: [
      t('profileHandover.WINDOW_DATA_COPY_RETRY'),
      t('profileHandover.WINDOW_DATA_COPY_SKIP'),
      t('profileHandover.WINDOW_DATA_COPY_CANCEL'),
    ],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });
  if (response === 0) return 'retry';
  if (response === 1) return 'skip';
  return 'abort';
}
