import type { TFunction } from 'i18next';
import { isRemoteSubagentControlUpdateRequired, remoteSubagentStopFailureKind } from '@cindy/maker-shared/agent-task';

import { toast } from './toast';

export const isRemoteControlUpdateRequired = isRemoteSubagentControlUpdateRequired;

export function reportBackgroundTaskStopFailure(error: unknown, t: TFunction): void {
  const kind = remoteSubagentStopFailureKind(error);
  if (kind === 'unsupported') {
    toast.warning(t('chat.backgroundActivity.remoteStopUnsupported'));
    return;
  }
  if (kind === 'unreachable') {
    toast.warning(t('chat.backgroundActivity.remoteStopUnreachable'));
  }
}
