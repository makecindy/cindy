import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import type { ManualLogUploadOptions } from '../../../shared/logUpload';

export type ManualLogUploadOutcome = 'uploaded' | 'preview-expired' | 'failed';

/** Owned by the surface host so dismissing its dialog does not discard an upload or its code. */
export function useManualLogUpload() {
  const { t } = useTranslation();
  const [uploading, setUploading] = useState(false);
  const inFlight = useRef(false);
  const [uploadCode, setUploadCode] = useState<string | null>(null);

  const handleUpload = async (options?: ManualLogUploadOptions): Promise<ManualLogUploadOutcome> => {
    if (inFlight.current) return 'failed';
    inFlight.current = true;
    setUploadCode(null);
    setUploading(true);
    try {
      const result = options?.previewToken
        ? await window.electronAPI.uploadLogsNow({ previewToken: options.previewToken })
        : await window.electronAPI.uploadLogsNow();
      setUploadCode(result.uploadCode);
      toast.success(t('logSupport.uploaded', { code: result.uploadCode }));
      // 编号是这次上报唯一的可报凭据,顺手放进剪贴板,省得用户从 toast 里抄。
      try {
        await navigator.clipboard.writeText(result.uploadCode);
      } catch {
        // 剪贴板不可用不影响主流程 —— 编号保留在界面上，可手动选择复制。
      }
      return 'uploaded';
    } catch (err) {
      const code = extractIpcError(err)?.code;
      switch (code) {
        case 'LOG_UPLOAD_UNAVAILABLE':
          toast.error(t('settings.about.logUpload.errorUnavailable'));
          return 'failed';
        case 'PRIVACY_CONSENT_REQUIRED':
          toast.error(t('settings.about.logUpload.errorConsentRequired'));
          return 'failed';
        case 'LOG_UPLOAD_EMPTY':
          toast.error(t('settings.about.logUpload.errorEmpty'));
          return 'failed';
        case 'LOG_UPLOAD_BUSY':
          toast.error(t('settings.about.logUpload.errorBusy'));
          return 'failed';
        case 'LOG_UPLOAD_PREVIEW_EXPIRED':
          toast.error(t('settings.about.logUpload.errorPreviewExpired'));
          return 'preview-expired';
        default:
          toast.error(t('settings.about.logUpload.errorFailed'));
          return 'failed';
      }
    } finally {
      inFlight.current = false;
      setUploading(false);
    }
  };

  return { uploading, uploadCode, handleUpload };
}
