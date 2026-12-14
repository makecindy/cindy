import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { createLogger } from '@/lib/logger';
import { makerChatStore } from '@/lib/makerChatStore';
import { deleteMessageFor } from '@/lib/makerTransport';
import { emitRefresh as emitSessionsRefresh } from '@/lib/sessionsBus';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';

const log = createLogger('useDeleteMessage');

interface UseDeleteMessageOptions {
  sessionId?: string;
  messageClientId?: string;
  blocked?: boolean;
}

export function useDeleteMessage({
  sessionId,
  messageClientId,
  blocked = false,
}: UseDeleteMessageOptions): () => Promise<void> {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();

  return useCallback(async () => {
    if (!sessionId || !messageClientId) return;
    if (blocked) {
      toast.warning(t('chat.messageActionBar.deleteBusy'));
      return;
    }

    const ok = await confirm({
      title: t('chat.messageActionBar.deleteConfirmTitle'),
      description: t('chat.messageActionBar.deleteConfirmDescription'),
      confirmText: t('chat.messageActionBar.deleteConfirm'),
      cancelText: t('chat.messageActionBar.deleteCancel'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;

    try {
      const result = await deleteMessageFor(sessionId, messageClientId);
      const returnedClientIds = Array.isArray(result.clientIds)
        ? result.clientIds.filter((clientId): clientId is string =>
            typeof clientId === 'string' && clientId.length > 0,
          )
        : [];
      makerChatStore.removeMessagesByClientIds(
        sessionId,
        returnedClientIds.length > 0 ? returnedClientIds : [messageClientId],
      );
      emitSessionsRefresh();
      const deviceId = getSessionDeviceId(sessionId);
      if (deviceId) void refreshRemoteDeviceSessions(deviceId);
    } catch (err) {
      log.warn('message delete failed', {
        sessionId,
        messageClientId,
        error: err instanceof Error ? err.message : String(err),
      });
      toast.error(t(extractIpcError(err)?.code === 'SESSION_RUNNING'
        ? 'ipcError.SESSION_RUNNING'
        : 'chat.messageActionBar.deleteFailed'));
    }
  }, [blocked, confirm, messageClientId, sessionId, t]);
}
