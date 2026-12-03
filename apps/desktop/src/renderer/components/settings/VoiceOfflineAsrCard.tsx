import { voiceInputSettings } from './VoiceInputSection.settings-search';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { DownloadMeter } from '@/components/ui/download-meter';
import { SettingsBlock, SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  VOICE_LOCAL_ASR_MODEL_TOTAL_BYTES,
  type VoiceLocalAsrStatus,
} from '../../../shared/voiceLocalAsr';

const log = createLogger('VoiceOfflineAsrCard');

interface VoiceOfflineAsrCardProps {
  enabled: boolean;
  alwaysLocal: boolean;
  onEnabledChange: (enabled: boolean) => void;
  onAlwaysLocalChange: (alwaysLocal: boolean) => void;
}

/**
 * Offline voice input: one switch downloads Cindy's on-device model and lets
 * dictation fall back to it when the cloud is unreachable; a second switch
 * keeps all recognition on this computer. Users never pick model files.
 */
export function VoiceOfflineAsrCard({
  enabled,
  alwaysLocal,
  onEnabledChange,
  onAlwaysLocalChange,
}: VoiceOfflineAsrCardProps) {
  const { t } = useTranslation();
  const { status, setStatus } = useVoiceLocalAsrStatus();
  const supported = status?.supported !== false;

  const runStatusAction = useCallback((action: () => Promise<VoiceLocalAsrStatus>): void => {
    void action()
      .then(setStatus)
      .catch((error) => {
        log.warn('offline voice action failed:', error instanceof Error ? error.message : String(error));
        toast.error(t('settings.voiceInput.offlineAsr.actionFailed'));
      });
  }, [setStatus, t]);

  const downloadModel = useCallback(
    () => runStatusAction(() => window.electronAPI.voiceInput.localAsr.downloadModel()),
    [runStatusAction],
  );

  const toggle = (next: boolean): void => {
    onEnabledChange(next);
    // The model is fetched the first time the user turns offline input on.
    if (next && status && (status.modelState === 'missing' || status.modelState === 'failed')) {
      downloadModel();
    }
  };

  const modelReady = status?.modelState === 'ready';

  return (
    <SettingsSection
      headingLevel={3}
      title={t('settings.voiceInput.sections.offlineAsr')}
      caption={supported ? t('settings.voiceInput.offlineAsr.privacy') : undefined}
    >
      <SettingsCard>
        <SettingsRow
          title={<span id={voiceInputSettings.offlineAsrLabel.targetId}>{t(voiceInputSettings.offlineAsrLabel.titleKey)}</span>}
          hint={supported
            ? t(voiceInputSettings.offlineAsrLabel.descriptionKey)
            : t('settings.voiceInput.offlineAsr.unsupported')}
          trailing={
            <Switch data-setting-id={voiceInputSettings.offlineAsrLabel.id}
              checked={enabled && supported}
              disabled={!supported || status === null}
              onCheckedChange={toggle}
              aria-label={t('settings.voiceInput.offlineAsr.ariaLabel')}
            />
          }
        />

        {enabled && supported && status && !modelReady ? (
          <ModelRow status={status} onDownload={downloadModel} />
        ) : null}

        {enabled && supported && modelReady ? (
          <SettingsRow
            title={t('settings.voiceInput.offlineAsr.alwaysLocal.label')}
            hint={t('settings.voiceInput.offlineAsr.alwaysLocal.hint')}
            trailing={
              <Switch data-setting-id={voiceInputSettings.offlineAsrLabel.id}
                checked={alwaysLocal}
                onCheckedChange={onAlwaysLocalChange}
                aria-label={t('settings.voiceInput.offlineAsr.alwaysLocal.ariaLabel')}
              />
            }
          />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function ModelRow({ status, onDownload }: { status: VoiceLocalAsrStatus; onDownload: () => void }) {
  const { t } = useTranslation();
  const total = formatMegabytes(status.totalBytes || VOICE_LOCAL_ASR_MODEL_TOTAL_BYTES);

  if (status.modelState === 'downloading') {
    return (
      <SettingsBlock className="flex items-center justify-between gap-5">
        {status.download ? (
          <div className="min-w-0 flex-1">
            <DownloadMeter
              label={t('settings.voiceInput.offlineAsr.label')}
              progress={status.download}
            />
          </div>
        ) : (
          <p className="flex min-w-0 items-center gap-2 text-13 text-[var(--settings-section-title)]">
            <Spinner size={14} aria-hidden />
            {t('settings.voiceInput.offlineAsr.model.downloading', {
              done: formatMegabytes(status.downloadedBytes),
              total,
            })}
          </p>
        )}
        <Button data-settings-search-action="Cancel the offline voice model download"
          variant="secondary"
          size="md"
          compact
          type="button"
          onClick={() => {
            void window.electronAPI.voiceInput.localAsr.cancelDownload();
          }}
        >
          {t('settings.voiceInput.offlineAsr.model.cancel')}
        </Button>
      </SettingsBlock>
    );
  }

  const failed = status.modelState === 'failed';
  return (
    <SettingsBlock className="flex items-center justify-between gap-5">
      <p
        role={failed ? 'alert' : undefined}
        className={cn(
          'min-w-0 text-12 leading-[1.4]',
          failed ? 'text-[var(--error-fg)]' : 'text-[var(--settings-section-sublabel)]',
        )}
      >
        {failed
          ? t(`settings.voiceInput.offlineAsr.model.failed.${status.downloadError ?? 'network'}`)
          : t('settings.voiceInput.offlineAsr.model.needed', { size: total })}
      </p>
      <Button data-settings-search-action="Download the offline voice model" variant="secondary" size="md" compact type="button" onClick={onDownload}>
        {t(failed ? 'settings.voiceInput.offlineAsr.model.retry' : 'settings.voiceInput.offlineAsr.model.download')}
      </Button>
    </SettingsBlock>
  );
}

/** Main pushes every change (download progress, completion); this seeds the first value. */
function useVoiceLocalAsrStatus(): {
  status: VoiceLocalAsrStatus | null;
  setStatus: (status: VoiceLocalAsrStatus) => void;
} {
  const [status, setStatus] = useState<VoiceLocalAsrStatus | null>(null);
  useEffect(() => {
    let active = true;
    const api = window.electronAPI.voiceInput.localAsr;
    const unsubscribe = api.onStatusChanged((next) => {
      if (active) setStatus(next);
    });
    void api.getStatus()
      .then((next) => {
        if (active) setStatus(next);
      })
      .catch((error) => {
        log.warn('offline voice status failed:', error instanceof Error ? error.message : String(error));
      });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);
  return { status, setStatus };
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}
