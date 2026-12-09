import { Upload } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useLogUploadSettings } from '@/hooks/useLogUploadSettings';
import { useManualLogUpload } from './useManualLogUpload';

function hasLogUploadApi(): boolean {
  const api = window.electronAPI;
  return (
    typeof api?.getLogUploadSettings === 'function' &&
    typeof api?.onLogUploadSettingsChange === 'function' &&
    typeof api?.uploadLogsNow === 'function'
  );
}

function DiagnosticUploadButtonInner({
  compact = false,
  palette = 'default',
  noDrag = false,
}: {
  compact?: boolean;
  palette?: 'default' | 'confirmation';
  noDrag?: boolean;
}) {
  const { t } = useTranslation();
  const { state } = useLogUploadSettings();
  const { uploading, uploadCode, errorMessage, handleUpload } = useManualLogUpload();

  if (state.loading || !state.manualUploadAvailable) return null;

  return (
    <div
      className="inline-flex flex-wrap items-center gap-2"
      style={noDrag ? ({ WebkitAppRegion: 'no-drag' } as React.CSSProperties) : undefined}
    >
      <Button
        variant="secondary"
        size="sm"
        compact={compact}
        palette={palette}
        type="button"
        loading={uploading}
        disabled={uploading}
        title={t('settings.about.logUpload.uploadTooltip')}
        onClick={() => void handleUpload()}
      >
        <Upload size={13} />
        {t('settings.about.logUpload.uploadButton')}
      </Button>
      {uploadCode && (
        <span
          role="status"
          className="select-text font-mono text-12 text-[var(--text-primary)]"
        >
          {t('logSupport.uploaded', { code: uploadCode })}
        </span>
      )}
      {errorMessage && (
        <span
          role="alert"
          className="text-12 text-[var(--status-error,var(--text-secondary))]"
        >
          {errorMessage}
        </span>
      )}
    </div>
  );
}

export function DiagnosticUploadButton(props: {
  compact?: boolean;
  palette?: 'default' | 'confirmation';
  noDrag?: boolean;
}) {
  if (!hasLogUploadApi()) return null;
  return <DiagnosticUploadButtonInner {...props} />;
}
