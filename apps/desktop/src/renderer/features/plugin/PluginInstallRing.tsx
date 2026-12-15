import { useTranslation } from 'react-i18next';

import { DownloadRing } from '@/components/ui/download-meter';
import type { PluginInstallProgressState } from './lib/pluginInstallProgress';

export function PluginInstallRing({
  label,
  progress,
  size,
  explainRetry,
  failure,
  className,
}: {
  label: string;
  progress: PluginInstallProgressState;
  size?: 16 | 20 | 24;
  explainRetry?: boolean;
  failure?: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const phase = progress.download.phase;
  const install = progress.intent === 'install';
  const reason = failure ?? progress.failure;
  const showReason = Boolean(failure) || Boolean(explainRetry);
  const failedWord = t(
    install ? 'settings.ghosts.installProgress.installFailed' : 'settings.ghosts.updateAll.statusFailed',
  );
  const status = progress.awaitingConsent
    ? t('settings.ghosts.installProgress.awaitingConsent')
    : phase === 'completed'
      ? t(install ? 'settings.ghosts.market.installed' : 'settings.ghosts.updateAll.statusDone')
      : phase === 'failed'
        ? (showReason && reason ? reason : failedWord)
        : undefined;
  return (
    <DownloadRing
      label={label}
      progress={progress.download}
      size={size}
      status={status}
      explainRetry={explainRetry}
      note={phase === 'failed' && !showReason ? reason : undefined}
      className={className}
    />
  );
}
