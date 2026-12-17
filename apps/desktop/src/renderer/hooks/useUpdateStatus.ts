import { useEffect, useState } from 'react';
import type { DownloadProgress } from '../../shared/downloadProgress';

export function useUpdateStatus() {
  const [status, setStatus] = useState<UpdateStatusPayload['status']>('idle');
  const [version, setVersion] = useState<string | undefined>();
  const [errorCode, setErrorCode] = useState<string | undefined>();
  const [progress, setProgress] = useState<number | undefined>();
  const [download, setDownload] = useState<DownloadProgress | undefined>();

  useEffect(() => {
    const api = window.electronAPI;
    if (!api?.getUpdateStatus || !api.onUpdateStatus) return undefined;
    api.getUpdateStatus().then((initial) => {
      if (initial && typeof initial.status === 'string') {
        setStatus(initial.status as UpdateStatusPayload['status']);
        if (initial.version) setVersion(initial.version);
        setErrorCode(initial.errorCode);
      }
    }).catch(() => {});

    const unsubscribe = api.onUpdateStatus((payload) => {
      if (payload && typeof payload.status === 'string') {
        setStatus(payload.status);
        if (payload.version) {
          setVersion(payload.version);
        }
        setErrorCode(payload.errorCode);
        setProgress(typeof payload.progress === 'number' ? payload.progress : undefined);
        if (payload.status !== 'downloading' && payload.status !== 'superseding')
          setDownload(undefined);
      }
    });
    const unsubscribeProgress = api.onAppUpdateProgress?.((payload) => {
      if (payload?.download) setDownload(payload.download);
    });

    return () => {
      unsubscribe();
      unsubscribeProgress?.();
    };
  }, []);

  return { status, version, errorCode, progress, download };
}
