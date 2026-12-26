import { Button } from '@/components/ui/button';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Flame, Check, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';
import {
  DownloadMeter,
  DownloadRing,
  downloadPercentLabel,
  formatDownloadBytes,
} from '@/components/ui/download-meter';
import { useUpdateStatus } from '@/hooks/useUpdateStatus';
import { initialDownloadProgress } from '../../../shared/downloadProgress';
import { useUpdateBannerDismiss } from '@/hooks/useUpdateBannerDismiss';
import { useDeferUpdateBannerWhileBusy } from '@/hooks/useDeferUpdateBannerWhileBusy';
import { regionalWebsiteUrl } from '@/lib/regionalWebsiteUrl';
import { isSameVersionAppUpdate } from '@/lib/checkForUpdateWithToast';
import { useLocale } from '@/hooks/useLocale';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Tip } from '@/components/ui/tooltip';
import { fetchReleaseNotes } from '@/release-notes';
import {
  formatRelaunchActivityHint,
  hasNonResumableRelaunchActivity,
  normalizeRelaunchActivitySummary,
  type RelaunchActivitySummary,
} from '../../../shared/relaunchActivitySummary';

const websiteUrl = () => window.electronAPI.clientEndpoints.websiteUrl;
const WINDOWS_VC_RUNTIME_DOWNLOAD_URL = 'https://aka.ms/vs/17/release/vc_redist.x64.exe';

interface UpdateBannerProps {
  isCollapsed: boolean;
  onOpenVersionNotice?: (version: string) => void;
  autoOpenPrerequisiteDialogs?: boolean;
}

export const UPDATE_BUTTON_TREATMENT =
  '[--button-face-bg:var(--update-btn-bg)] [--button-face-border:var(--update-btn-border)] text-[var(--update-btn-text)] enabled:[&:not([aria-disabled=true])]:hover:[--button-face-bg:var(--update-btn-hover)] enabled:[&:not([aria-disabled=true])]:hover:[--button-face-border:var(--update-btn-border)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-bg:var(--update-btn-pressed)] enabled:[&:not([aria-disabled=true])]:active:[--button-face-border:var(--update-btn-border)]';

export function UpdateBanner({
  isCollapsed,
  onOpenVersionNotice,
  autoOpenPrerequisiteDialogs = true,
}: UpdateBannerProps) {
  const { status, version, downloadingVersion, errorCode, download, hydrated } = useUpdateStatus();
  const { effectiveLocale } = useLocale();
  const { dismissed, dismiss, reason, isPinnedFor } = useUpdateBannerDismiss();
  const isDownloading = status === 'downloading';
  const downloadingTarget = isDownloading ? (downloadingVersion ?? version) : undefined;
  const statusVersion = isDownloading ? downloadingTarget : version;
  const hideUntilBusyDecision = useDeferUpdateBannerWhileBusy(status, statusVersion, hydrated);
  const [confirming, setConfirming] = useState(false);
  const [activitySummary, setActivitySummary] = useState<RelaunchActivitySummary | null>(null);
  const relaunchProbeRef = useRef(false);
  const relaunchEpochRef = useRef(0);
  const statusRef = useRef(status);
  statusRef.current = status;
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const relaunchTriggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);
  const [showTranslocatedDialog, setShowTranslocatedDialog] = useState(false);
  const [showWindowsRuntimeDialog, setShowWindowsRuntimeDialog] = useState(false);
  const [showLinuxInstallationDialog, setShowLinuxInstallationDialog] = useState(false);
  const { t } = useTranslation();

  const [showSpawnFailedDialog, setShowSpawnFailedDialog] = useState(false);
  const [hasNotes, setHasNotes] = useState(false);

  const isTranslocated = status === 'error' && errorCode === 'translocated';
  const isSpawnFailed = status === 'error' && errorCode === 'updater_spawn_failed';
  const isWindowsRuntimeMissing =
    status === 'ready' && errorCode === 'windows_vc_runtime_missing';
  const isLinuxInstallationUnsupported =
    status === 'ready' && errorCode === 'linux_installation_unsupported';
  const isPreparing = status === 'superseding';
  const isDownloadingRevealed =
    isDownloading && !dismissed && isPinnedFor(downloadingTarget ?? null);
  const trustedDownload = download
    ? typeof download.total === 'number' && download.total > 0
      ? download
      : { ...download, percent: null }
    : undefined;
  const downloadPercent = trustedDownload ? downloadPercentLabel(trustedDownload.percent) : null;
  const meterProgress = trustedDownload ?? initialDownloadProgress('downloading', null);
  const isNativeBuildDownload = isSameVersionAppUpdate(downloadingTarget);
  const downloadingLabel = downloadingTarget && !isNativeBuildDownload
    ? t('update.banner.downloadingTooltipVersion', { version: downloadingTarget })
    : t('update.banner.downloadingTooltip');
  const downloadingBytesNote =
    meterProgress.phase === 'downloading'
      ? typeof meterProgress.total === 'number' && meterProgress.total > 0
        ? t('downloadProgress.bytes', {
            done: formatDownloadBytes(meterProgress.loaded) || '0 KB',
            total: formatDownloadBytes(meterProgress.total),
          })
        : formatDownloadBytes(meterProgress.loaded) || undefined
      : undefined;

  useEffect(() => {
    if (autoOpenPrerequisiteDialogs && isLinuxInstallationUnsupported) setShowLinuxInstallationDialog(true);
  }, [autoOpenPrerequisiteDialogs, isLinuxInstallationUnsupported]);

  useEffect(() => {
    if (autoOpenPrerequisiteDialogs && isWindowsRuntimeMissing) setShowWindowsRuntimeDialog(true);
  }, [autoOpenPrerequisiteDialogs, isWindowsRuntimeMissing]);

  useEffect(() => {
    if (autoOpenPrerequisiteDialogs && isSpawnFailed) setShowSpawnFailedDialog(true);
  }, [autoOpenPrerequisiteDialogs, isSpawnFailed]);

  useEffect(() => {
    if (autoOpenPrerequisiteDialogs && isTranslocated) setShowTranslocatedDialog(true);
  }, [autoOpenPrerequisiteDialogs, isTranslocated]);

  useEffect(() => {
    if (status !== 'ready' || isWindowsRuntimeMissing || isLinuxInstallationUnsupported) {
      relaunchEpochRef.current += 1;
      setActivitySummary(null);
      setConfirming(false);
    }
  }, [status, isWindowsRuntimeMissing, isLinuxInstallationUnsupported]);

  useEffect(() => () => { relaunchEpochRef.current += 1; }, []);

  useEffect(() => {
    if (confirming) {
      cancelBtnRef.current?.focus();
    } else if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      relaunchTriggerRef.current?.focus();
    }
  }, [confirming]);

  const canOpenNotice = Boolean(onOpenVersionNotice);
  useEffect(() => {
    const nativeBuildSwitch = version === window.electronAPI?.appVersion;
    if (status !== 'ready' || !version || !canOpenNotice || isCollapsed || nativeBuildSwitch) {
      setHasNotes(false);
      return;
    }
    if (dismissed) return;
    let cancelled = false;
    fetchReleaseNotes(version, effectiveLocale)
      .then((notes) => { if (!cancelled) setHasNotes(notes !== null); })
      .catch(() => { if (!cancelled) setHasNotes(false); });
    return () => { cancelled = true; };
  }, [status, version, canOpenNotice, isCollapsed, effectiveLocale, dismissed]);

  const handleCancelConfirm = () => {
    restoreFocusRef.current = true;
    setActivitySummary(null);
    setConfirming(false);
  };

  const handleDismiss = () => {
    relaunchEpochRef.current += 1;
    setActivitySummary(null);
    setConfirming(false);
    dismiss(status, statusVersion ?? null);
  };

  const hideExpandedBanner =
    hideUntilBusyDecision
    || (dismissed && (status === 'ready' || isPreparing || isDownloading));

  const handleRelaunch = () => {
    if (isLinuxInstallationUnsupported) {
      setActivitySummary(null);
      setConfirming(false);
      setShowLinuxInstallationDialog(true);
    }
    if (isWindowsRuntimeMissing) {
      setActivitySummary(null);
      setConfirming(false);
      setShowWindowsRuntimeDialog(true);
    }
    const theme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
    window.electronAPI.relaunchToUpdate(theme);
  };

  const handleRelaunchClick = async (): Promise<void> => {
    if (isLinuxInstallationUnsupported) {
      setShowLinuxInstallationDialog(true);
      return;
    }
    if (isWindowsRuntimeMissing) {
      setShowWindowsRuntimeDialog(true);
      return;
    }
    await probeBeforeRelaunch();
  };

  const probeBeforeRelaunch = async (): Promise<void> => {
    if (relaunchProbeRef.current) return;
    relaunchProbeRef.current = true;
    const epoch = relaunchEpochRef.current;
    let hasInFlight = true;
    let summary: RelaunchActivitySummary | null = null;
    try {
      const describe = window.electronAPI.describeRelaunchBlockingActivity;
      if (describe) {
        const normalized = normalizeRelaunchActivitySummary(await describe());
        if (!normalized) {
          hasInFlight = true;
        } else {
          hasInFlight = normalized.busy;
          summary = normalized.busy && normalized.categories.length > 0
            ? { categories: normalized.categories, companionNames: normalized.companionNames }
            : null;
        }
      } else {
        const busy = await window.electronAPI.anyActivityBlockingRelaunch();
        hasInFlight = busy === true ? true : busy === false ? false : true;
      }
    } catch {
      hasInFlight = true;
      summary = null;
    } finally {
      relaunchProbeRef.current = false;
    }
    if (epoch !== relaunchEpochRef.current) return;
    if (statusRef.current !== 'ready') return;
    if (hasInFlight) {
      setShowLinuxInstallationDialog(false);
      setShowWindowsRuntimeDialog(false);
      setActivitySummary(summary);
      setConfirming(true);
    } else handleRelaunch();
  };

  const handleMoveToApplications = () => {
    setShowTranslocatedDialog(false);
    window.electronAPI.moveToApplicationsFolder();
  };

  const handleManualDownload = () => {
    setShowTranslocatedDialog(false);
    window.open(websiteUrl(), '_blank');
  };

  const handleSpawnFailedDownload = () => {
    setShowSpawnFailedDialog(false);
    window.open(websiteUrl(), '_blank');
  };

  const handleWindowsRuntimeDownload = () => {
    handleWindowsRuntimeDialogOpenChange(false);
    void window.electronAPI.openExternal(WINDOWS_VC_RUNTIME_DOWNLOAD_URL);
  };

  const handleLinuxDialogOpenChange = (open: boolean) => {
    if (!open) relaunchEpochRef.current += 1;
    setShowLinuxInstallationDialog(open);
  };

  const handleWindowsRuntimeDialogOpenChange = (open: boolean) => {
    if (!open) relaunchEpochRef.current += 1;
    setShowWindowsRuntimeDialog(open);
  };

  const isNativeBuildSwitch = status === 'ready' && !!version
    && version === window.electronAPI?.appVersion;
  const notesVersion =
    status === 'ready' && !confirming && hasNotes && version && !isNativeBuildSwitch
      ? version
      : undefined;

  const versionSuffix = version ? ` (v${version})` : '';
  const versionForAria = version ?? 'latest';

  const isErrorOnly = isTranslocated || isSpawnFailed;

  const withPrerequisiteDialogs = (content: ReactNode) => (
    <>
      {isLinuxInstallationUnsupported && (
        <ConfirmDialog
          open={showLinuxInstallationDialog}
          onOpenChange={handleLinuxDialogOpenChange}
          title={t('update.linuxInstallation.title')}
          description={t('update.linuxInstallation.description')}
          confirmText={t('update.linuxInstallation.guide')}
          tertiaryText={t('update.linuxInstallation.retry')}
          cancelText={t('update.linuxInstallation.later')}
          autoFocusConfirm
          onConfirm={() => {
            handleLinuxDialogOpenChange(false);
            const site = regionalWebsiteUrl(websiteUrl()) ?? new URL(
              import.meta.env.VITE_CINDY_AUTH_REGION === 'cn' ? 'https://cindy.cn' : 'https://cindy.app',
            );
            const locale = site.hostname === 'cindy.cn' || effectiveLocale.startsWith('zh') ? 'zh-cn' : 'en';
            void window.electronAPI.openExternal(new URL(`/docs/${locale}/start/linux/`, site).href);
          }}
          onCancel={() => handleLinuxDialogOpenChange(false)}
          onTertiary={() => {
            void probeBeforeRelaunch();
          }}
        />
      )}
      {isWindowsRuntimeMissing && (
        <ConfirmDialog
          open={showWindowsRuntimeDialog}
          onOpenChange={handleWindowsRuntimeDialogOpenChange}
          title={t('update.windowsRuntimeMissing.title')}
          description={t('update.windowsRuntimeMissing.description')}
          confirmText={t('update.windowsRuntimeMissing.download')}
          tertiaryText={t('update.windowsRuntimeMissing.retry')}
          cancelText={t('update.windowsRuntimeMissing.later')}
          autoFocusConfirm
          onConfirm={handleWindowsRuntimeDownload}
          onTertiary={() => { void probeBeforeRelaunch(); }}
          onCancel={() => handleWindowsRuntimeDialogOpenChange(false)}
        />
      )}
      {content}
    </>
  );

  if (status !== 'ready' && !isPreparing && !isDownloadingRevealed && !isTranslocated && !isSpawnFailed) return null;

  if (isErrorOnly) {
    return (
      <>
        <ConfirmDialog
          open={showTranslocatedDialog}
          onOpenChange={() => {}}
          title={t('update.translocated.title')}
          description={t('update.translocated.description')}
          confirmText={t('update.translocated.move')}
          tertiaryText={t('update.translocated.download')}
          showCancel={false}
          autoFocusConfirm
          onConfirm={handleMoveToApplications}
          onTertiary={handleManualDownload}
        />
        <ConfirmDialog
          open={showSpawnFailedDialog}
          onOpenChange={() => {}}
          title={t('splash.spawnFailed.title')}
          description={t('splash.spawnFailed.description')}
          confirmText={t('splash.spawnFailed.confirm')}
          showCancel={false}
          onConfirm={handleSpawnFailedDownload}
        />
      </>
    );
  }

  if (!isCollapsed && hideExpandedBanner && !confirming) return withPrerequisiteDialogs(null);
  if (isCollapsed && dismissed && reason === 'user' && !confirming && (status === 'ready' || isPreparing)) {
    return withPrerequisiteDialogs(null);
  }

  if (isCollapsed) {
    if (isDownloadingRevealed) {
      return withPrerequisiteDialogs(
        <div className="flex flex-col items-center border-t border-sidebar-border">
          <Tip text={downloadingLabel} side="right">
            <div className="flex w-full items-center justify-center py-2">
              <DownloadRing
                label={downloadingLabel}
                progress={meterProgress}
                size={20}
                explainRetry
                note={downloadingBytesNote}
                status={
                  meterProgress.phase === 'downloading' && downloadPercent !== null
                    ? `${downloadPercent}%`
                    : undefined
                }
                className="flex flex-col gap-0.5 text-11"
              />
            </div>
          </Tip>
        </div>,
      );
    }
    if (confirming && !isPreparing) {
      return withPrerequisiteDialogs(
        <div className="flex flex-col items-center gap-0.5 border-t border-sidebar-border py-1.5">
          <Tip text={formatRelaunchActivityHint((key, vars) => t(key, vars), activitySummary) ?? t('update.banner.confirmTooltip')} side="right">
            <button
              onClick={handleRelaunch}
              aria-label={t('update.banner.confirmAria')}
              className={cn(
                'flex w-full items-center justify-center py-2 transition-colors',
                'text-foreground hover:bg-sidebar-item-hover',
              )}
            >
              <Check className="h-5 w-5" strokeWidth={2.25} />
            </button>
          </Tip>
          <Tip text={t('update.banner.cancelTooltip')} side="right">
            <button
              ref={cancelBtnRef}
              onClick={handleCancelConfirm}
              aria-label={t('update.banner.cancelAria')}
              className={cn(
                'flex w-full items-center justify-center py-2 transition-colors',
                'text-sidebar-muted hover:bg-sidebar-item-hover',
              )}
            >
              <X className="h-5 w-5" strokeWidth={2} />
            </button>
          </Tip>
        </div>,
      );
    }

    return withPrerequisiteDialogs(
      <div className="flex flex-col items-center border-t border-sidebar-border">
        <Tip
          text={isPreparing
            ? t('update.banner.preparingTooltip')
            : t('update.banner.tooltipReady', { versionSuffix })}
          side="right"
        >
          <button
            ref={relaunchTriggerRef}
            onClick={() => { if (!isPreparing) void handleRelaunchClick(); }}
            disabled={isPreparing}
            aria-label={isPreparing
              ? t('update.banner.preparingAria')
              : t('update.banner.ariaCollapsed', { version: versionForAria })}
            className={cn(
              'flex w-full items-center justify-center py-2',
              'transition-colors',
              isPreparing
                ? 'cursor-default'
                : 'hover:bg-sidebar-item-hover',
            )}
          >
            <div className="flex items-center justify-center py-1">
              {isPreparing
                ? <Spinner size={20} className="text-sidebar-muted" />
                : <Flame className="h-5 w-5 text-sidebar-muted" />
              }
            </div>
          </button>
        </Tip>
      </div>,
    );
  }

  if (isDownloadingRevealed) {
    return withPrerequisiteDialogs(
      <div className="flex select-none flex-col border-t border-sidebar-border">
        <div className="relative flex flex-col items-center gap-2.5 px-4 py-3">
          <Tip text={t('update.banner.dismiss')} side="left">
            <button
              onClick={handleDismiss}
              aria-label={t('update.banner.dismissAria')}
              className={cn(
                'absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full',
                'text-sidebar-muted transition-colors hover:bg-sidebar-item-hover hover:text-foreground',
              )}
            >
              <X className="h-3.5 w-3.5" strokeWidth={2} />
            </button>
          </Tip>

          <Spinner size={36} className="text-sidebar-muted" strokeWidth={1.5} />

          <p className="text-sm font-medium text-foreground">
            {isNativeBuildDownload
              ? downloadingLabel
              : downloadingTarget
                ? t('update.banner.downloadingTitle', { version: downloadingTarget })
                : t('update.banner.downloadingTitleNoVersion')}
          </p>

          <p className="text-center text-xs text-sidebar-muted">
            {t('update.banner.downloadingSubtitle')}
          </p>

          <div className="w-full">
            <DownloadMeter label={t('update.banner.downloadingLabel')} progress={meterProgress} />
          </div>
        </div>
      </div>,
    );
  }

  return withPrerequisiteDialogs(
    <div className="flex select-none flex-col border-t border-sidebar-border">
      <div className="relative flex flex-col items-center gap-2.5 px-4 py-3">
        <Tip text={t('update.banner.dismiss')} side="left">
          <button
            onClick={handleDismiss}
            aria-label={t('update.banner.dismissAria')}
            className={cn(
              'absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full',
              'text-sidebar-muted transition-colors hover:bg-sidebar-item-hover hover:text-foreground',
            )}
          >
            <X className="h-3.5 w-3.5" strokeWidth={2} />
          </button>
        </Tip>

        {isPreparing
          ? <Spinner size={36} className="text-sidebar-muted" strokeWidth={1.5} />
          : <Flame className="h-9 w-9 text-sidebar-muted" strokeWidth={1.5} />
        }

        <p className="text-sm font-medium text-foreground">
          {isPreparing
            ? t('update.banner.preparingTitle')
            : confirming
              ? t('update.banner.confirmTitle')
              : isNativeBuildSwitch
                ? t('update.banner.nativeBuildTitle')
                : t('update.banner.title', { version: version ?? '…' })}
        </p>

        <div className="flex flex-col items-center gap-1">
          <p
            className={cn(
              'text-center text-xs',
              !isPreparing && confirming && hasNonResumableRelaunchActivity(activitySummary)
                ? 'text-[var(--warning-fg)]'
                : 'text-sidebar-muted',
            )}
          >
            {isPreparing
              ? t('update.banner.preparingSubtitle')
              : confirming
                ? (formatRelaunchActivityHint((key, vars) => t(key, vars), activitySummary) ?? t('update.banner.confirmBusyHint'))
                : isNativeBuildSwitch
                  ? t('update.banner.nativeBuildSubtitle')
                  : t('update.banner.subtitle')}
          </p>
          {notesVersion && (
            <button
              onClick={() => onOpenVersionNotice?.(notesVersion)}
              aria-label={t('update.banner.viewNotesAria', { version: notesVersion })}
              className={cn(
                'rounded-full text-xs underline underline-offset-2',
                'text-sidebar-muted transition-colors hover:text-foreground',
              )}
            >
              {t('update.banner.viewNotes')}
            </button>
          )}
        </div>

        {isPreparing ? (
          <Button
            variant="cta"
            size="md"
            compact
            loading={true}
            disabled
            aria-label={t('update.banner.preparingAria')}
            className={cn('w-full', UPDATE_BUTTON_TREATMENT)}
          >
            {t('update.banner.preparingButton')}
          </Button>
        ) : confirming ? (
          <div className="flex w-full flex-col gap-2">
            <Button
              variant="cta"
              size="md"
              compact
              onClick={handleRelaunch}
              aria-label={t('update.banner.confirmAria')}
              title={t('update.banner.confirmButton')}
              className={cn('w-full min-w-0', UPDATE_BUTTON_TREATMENT)}
            >
              <span className="min-w-0 truncate">{t('update.banner.confirmButton')}</span>
            </Button>
            <Button
              variant="secondary"
              size="sm"
              tone="quiet"
              compact
              ref={cancelBtnRef}
              onClick={handleCancelConfirm}
              aria-label={t('update.banner.cancelAria')}
              className="w-full"
            >
              {t('update.banner.cancel')}
            </Button>
          </div>
        ) : (
          <Button
            variant="cta"
            size="md"
            compact
            ref={relaunchTriggerRef}
            onClick={() => { void handleRelaunchClick(); }}
            aria-label={t('update.banner.ariaExpanded', { version: version ?? '' })}
            title={t('update.banner.button')}
            className={cn('w-full min-w-0', UPDATE_BUTTON_TREATMENT)}
          >
            <span className="min-w-0 truncate">{t('update.banner.button')}</span>
          </Button>
        )}
      </div>
    </div>,
  );
}

export function FloatingUpdateBanner({
  enabled,
  ownsPrerequisiteDialogs = false,
  onOpenVersionNotice,
}: {
  enabled: boolean;
  ownsPrerequisiteDialogs?: boolean;
} & Pick<UpdateBannerProps, 'onOpenVersionNotice'>) {
  const { status, version, downloadingVersion, errorCode, hydrated } = useUpdateStatus();
  const { revealRequested, dismissed, isPinnedFor, clearReveal } = useUpdateBannerDismiss();
  useEffect(() => {
    if (hydrated !== false && (status === 'idle' || status === 'error')) {
      clearReveal?.();
    }
  }, [hydrated, status, clearReveal]);
  const currentVersion =
    status === 'downloading' ? (downloadingVersion ?? version ?? null) : (version ?? null);
  const visible = revealRequested || (isPinnedFor(currentVersion) && !dismissed);
  // Relaunch errors drop the version and clear the pin. Keep the settings dialog owner mounted.
  const [wasReadyInSettings, setWasReadyInSettings] = useState(false);
  const settingsReady = enabled && ownsPrerequisiteDialogs && visible && status === 'ready';
  const keepDialog = enabled && ownsPrerequisiteDialogs && wasReadyInSettings && status === 'error'
    && (errorCode === 'updater_spawn_failed' || errorCode === 'translocated');
  useEffect(() => {
    if (!keepDialog) setWasReadyInSettings(settingsReady);
  }, [keepDialog, settingsReady]);
  if (!enabled || (!visible && !keepDialog)) return null;
  return (
    <div className="fixed bottom-4 left-4 z-float w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-sidebar-border bg-sidebar empty:hidden">
      <UpdateBanner
        isCollapsed={false}
        onOpenVersionNotice={onOpenVersionNotice}
        autoOpenPrerequisiteDialogs={ownsPrerequisiteDialogs}
      />
    </div>
  );
}
