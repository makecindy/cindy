import type { Session } from '@cindy/maker-core';
import { t } from '../i18n.desktop.js';
import { requestHostInteraction } from '../maker-ipc/interactionRouter.js';
import type { MediaDownloadContext } from './mediaDownloadCore.js';
import { createMediaDownloadContextWith } from './mediaDownloadApprovalCore.js';

export function createMediaDownloadContext(session: Session, isCurrent: () => boolean): MediaDownloadContext {
  return createMediaDownloadContextWith({ t, requestHostInteraction }, session, isCurrent);
}
