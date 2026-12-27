import { useCallback, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { readOutboxUpload, subscribeOutboxUpload } from './outboxUploadProgress';
import { formatTransferSize } from './transferProgress';

export function OutboxUploadStatus({ uploadKey }: { uploadKey?: string }) {
  const { t } = useTranslation();
  const progress = useSyncExternalStore(
    useCallback((listener) => uploadKey ? subscribeOutboxUpload(uploadKey, listener) : () => {}, [uploadKey]),
    () => uploadKey ? readOutboxUpload(uploadKey) : undefined,
  );
  if (!progress) return t('message.queue.awaitingUpload');
  const { bytes, stalled } = progress;
  const label = stalled ? t('message.queue.awaitingProgress')
    : bytes && bytes.loaded === bytes.total ? t('composer.attachments.processing')
    : bytes ? t('message.queue.uploadingFile') : t('composer.attachments.preparing');
  return bytes ? `${label} · ${formatTransferSize(bytes)}` : label;
}
