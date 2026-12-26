import { useEffect, useState } from 'react';
import type { DownloadProgress } from '../../shared/downloadProgress';
import { invalidateUpdateBanner } from './useUpdateBannerDismiss';
import { subscribeUpdateStatusSync } from './updateStatusSync';

const CHECKING_SYNC_INTERVAL_MS = 1000;

export function useUpdateStatus() {
  const [status, setStatus] = useState<UpdateStatusPayload['status']>('idle');
  const [version, setVersion] = useState<string | undefined>();
  const [errorCode, setErrorCode] = useState<string | undefined>();
  const [progress, setProgress] = useState<number | undefined>();
  const [download, setDownload] = useState<DownloadProgress | undefined>();
  const [downloadingVersion, setDownloadingVersion] = useState<string | undefined>();
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    const api = window.electronAPI;
    if (!api?.getUpdateStatus || !api.onUpdateStatus) return undefined;
    let cancelled = false;
    let liveEventSeq = 0;
    let progressEventSeq = 0;
    let syncGen = 0;
    let checkingPollTimer: ReturnType<typeof setInterval> | null = null;

    const stopCheckingPoll = () => {
      if (checkingPollTimer !== null) {
        clearInterval(checkingPollTimer);
        checkingPollTimer = null;
      }
    };

    const ensureCheckingPoll = () => {
      if (cancelled || checkingPollTimer !== null) return;
      checkingPollTimer = setInterval(syncStatus, CHECKING_SYNC_INTERVAL_MS);
    };

    const syncStatus = () => {
      const seqAtStart = liveEventSeq;
      const progressSeqAtStart = progressEventSeq;
      const gen = ++syncGen;
      api.getUpdateStatus().then((snapshot) => {
        if (cancelled || liveEventSeq !== seqAtStart || gen !== syncGen) return;
        if (snapshot && typeof snapshot.status === 'string') {
          const nextStatus = snapshot.status as UpdateStatusPayload['status'];
          if (nextStatus === 'checking') {
            ensureCheckingPoll();
          } else {
            stopCheckingPoll();
          }
          setStatus(nextStatus);
          setHydrated(true);
          if (snapshot.version) {
            setVersion(snapshot.version);
          } else if (nextStatus === 'idle' || nextStatus === 'checking' || nextStatus === 'error') {
            setVersion(undefined);
          }
          setErrorCode(snapshot.errorCode);
          if (nextStatus === 'downloading' || nextStatus === 'superseding') {
            if (snapshot.download && progressEventSeq === progressSeqAtStart) {
              setDownload(snapshot.download);
            }
            if (snapshot.downloadingVersion) setDownloadingVersion(snapshot.downloadingVersion);
          } else {
            setProgress(undefined);
            setDownload(undefined);
            setDownloadingVersion(undefined);
          }
        }
      }).catch(() => {});
    };

    syncStatus();
    const unsubscribeSync = subscribeUpdateStatusSync(syncStatus);

    const unsubscribe = api.onUpdateStatus((payload) => {
      if (cancelled) return;
      if (payload && typeof payload.status === 'string') {
        liveEventSeq += 1;
        // React may batch a terminal status with the next check.
        invalidateUpdateBanner(payload.status, payload.downloadingVersion ?? payload.version);
        if (payload.status === 'checking') {
          ensureCheckingPoll();
        } else {
          stopCheckingPoll();
        }
        setStatus(payload.status);
        setHydrated(true);
        if (payload.version) {
          setVersion(payload.version);
        } else if (payload.status === 'idle' || payload.status === 'error') {
          setVersion(undefined);
        }
        setErrorCode(payload.errorCode);
        setProgress(typeof payload.progress === 'number' ? payload.progress : undefined);
        if (payload.status === 'downloading' || payload.status === 'superseding') {
          if (payload.downloadingVersion) setDownloadingVersion(payload.downloadingVersion);
          else if (payload.status === 'downloading' && payload.version) setDownloadingVersion(payload.version);
        } else {
          setDownload(undefined);
          setDownloadingVersion(undefined);
        }
      }
    });
    const unsubscribeProgress = api.onAppUpdateProgress?.((payload) => {
      if (cancelled) return;
      const failed = Boolean(payload?.failed) || payload?.download?.phase === 'failed';
      if (payload?.download && !failed) {
        progressEventSeq += 1;
        setDownload(payload.download);
      }
      if (failed) {
        invalidateUpdateBanner('failed');
        progressEventSeq += 1;
        setDownload(undefined);
        syncStatus();
      }
    });

    return () => {
      cancelled = true;
      stopCheckingPoll();
      unsubscribeSync();
      unsubscribe();
      unsubscribeProgress?.();
    };
  }, []);

  return { status, version, errorCode, progress, download, downloadingVersion, hydrated };
}
