import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import type { ManualLogUploadOptions } from '../../../shared/logUpload';

export type ManualLogUploadOutcome = 'uploaded' | 'preview-expired' | 'failed';

export function useManualLogUpload() {
  const { t } = useTranslation();
  const [uploading, setUploading] = useState(false);
  const inFlight = useRef(false);
  const [uploadCode, setUploadCode] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleUpload = async (options?: ManualLogUploadOptions): Promise<ManualLogUploadOutcome> => {
    if (inFlight.current) return 'failed';
    inFlight.current = true;
    setUploadCode(null);
    setErrorMessage(null);
    setUploading(true);
    try {
      const result = options?.previewToken
        ? await window.electronAPI.uploadLogsNow({ previewToken: options.previewToken })
        : await window.electronAPI.uploadLogsNow();
      setUploadCode(result.uploadCode);
      toast.success(t('logSupport.uploaded', { code: result.uploadCode }));
      try {
        await navigator.clipboard.writeText(result.uploadCode);
      } catch {
      }
      return 'uploaded';
    } catch (err) {
      const code = extractIpcError(err)?.code;
      const reportFailure = (message: string, outcome: ManualLogUploadOutcome = 'failed') => {
        setErrorMessage(message);
        toast.error(message);
        return outcome;
      };
      switch (code) {
        case 'LOG_UPLOAD_UNAVAILABLE':
          return reportFailure(t('settings.about.logUpload.errorUnavailable'));
        case 'PRIVACY_CONSENT_REQUIRED':
          return reportFailure(t('settings.about.logUpload.errorConsentRequired'));
        case 'LOG_UPLOAD_EMPTY':
          return reportFailure(t('settings.about.logUpload.errorEmpty'));
        case 'LOG_UPLOAD_BUSY':
          return reportFailure(t('settings.about.logUpload.errorBusy'));
        case 'LOG_UPLOAD_PREVIEW_EXPIRED':
          return reportFailure(
            t('settings.about.logUpload.errorPreviewExpired'),
            'preview-expired',
          );
        default:
          return reportFailure(t('settings.about.logUpload.errorFailed'));
      }
    } finally {
      inFlight.current = false;
      setUploading(false);
    }
  };

  return { uploading, uploadCode, errorMessage, handleUpload };
}
