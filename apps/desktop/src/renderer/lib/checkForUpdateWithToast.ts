import { requestUpdateBannerReveal } from '@/hooks/useUpdateBannerDismiss';
import { requestUpdateStatusSync } from '@/hooks/updateStatusSync';
import { toast } from '@/lib/toast';

type Translate = (key: string, options?: { version?: string }) => string;

export interface CheckForUpdateWithToastOptions {
  version?: string;
  onDownloading?: (version?: string) => void;
}

const INFO_TOAST_DURATION_MS = 4500;
const LATEST_TOAST_DURATION_MS = 3000;

let inFlightManifestCheck: Promise<void> | null = null;

function formatDownloadingMessage(t: Translate, version?: string): string {
  return version
    ? t('titleBar.updateCheckToast.downloadingVersion', { version })
    : t('titleBar.updateCheckToast.downloading');
}

function formatReadyMessage(t: Translate, version?: string): string {
  return version
    ? t('titleBar.updateCheckToast.readyVersion', { version })
    : t('titleBar.updateCheckToast.ready');
}

export function checkForUpdateWithToast(
  t: Translate,
  options?: CheckForUpdateWithToastOptions,
): Promise<void> {
  if (inFlightManifestCheck) {
    return inFlightManifestCheck;
  }

  let latestVersion = options?.version;
  let announcedDownloading = false;
  let settled = false;

  const run = (async () => {
    const releaseManifestLock = () => {
      if (inFlightManifestCheck === run) {
        inFlightManifestCheck = null;
      }
    };

    const unsubscribe = window.electronAPI.onUpdateStatus?.((payload) => {
      if (
        (payload?.status === 'downloading' || payload?.status === 'ready') &&
        payload.version
      ) {
        latestVersion = payload.version;
      }
      if (
        !announcedDownloading &&
        (payload?.status === 'downloading' || payload?.status === 'superseding')
      ) {
        announcedDownloading = true;
        releaseManifestLock();
        requestUpdateBannerReveal();
        const downloadingVersion = payload.status === 'downloading' ? latestVersion : undefined;
        toast.info(formatDownloadingMessage(t, downloadingVersion), {
          duration: INFO_TOAST_DURATION_MS,
        });
        options?.onDownloading?.(downloadingVersion);
      }
    });

    try {
      const { result } = await window.electronAPI.checkForUpdate();
      switch (result) {
        case 'idle':
          toast.success(t('titleBar.updateCheckToast.alreadyLatest'), {
            duration: LATEST_TOAST_DURATION_MS,
          });
          break;
        case 'downloading':
          if (!announcedDownloading) {
            announcedDownloading = true;
            requestUpdateBannerReveal();
            toast.info(formatDownloadingMessage(t, latestVersion), {
              duration: INFO_TOAST_DURATION_MS,
            });
            options?.onDownloading?.(latestVersion);
          }
          break;
        case 'ready':
          requestUpdateBannerReveal();
          toast.success(formatReadyMessage(t, latestVersion), {
            duration: INFO_TOAST_DURATION_MS,
          });
          break;
        case 'manifest_failed':
          toast.error(t('titleBar.updateCheckToast.manifestFailed'));
          break;
        case 'download_failed':
          toast.error(t('titleBar.updateCheckToast.downloadFailed'));
          break;
        case 'manual_download':
          toast.warning(t('titleBar.updateCheckToast.manualDownload'));
          break;
      }
    } catch {
      toast.error(t('titleBar.updateCheckToast.manifestFailed'));
    } finally {
      settled = true;
      unsubscribe?.();
      releaseManifestLock();
      requestUpdateStatusSync();
    }
  })();

  if (!announcedDownloading && !settled) {
    inFlightManifestCheck = run;
  }
  return run;
}
