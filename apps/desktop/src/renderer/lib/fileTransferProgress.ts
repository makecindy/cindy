import { i18n } from '@/i18n';
import { formatBytes } from '@/features/cc-agent/workdir-browse/lib/fileMeta';
import { initialDownloadProgress, type DownloadProgress } from '../../shared/downloadProgress';
import { addFileTransferToast, removeFileTransferToast, updateFileTransferToast } from './fileTransferToasts';

export type FileTransferProgress = {
  received: number;
  total: number;
  phase?: 'pack' | 'upload' | 'download' | 'extract';
};

export function createFileTransferProgressValues() {
  let sample: { time: number; bytes: number; phase: string; speed: number | null } | undefined;
  let lastReceived = 0;
  return (e: FileTransferProgress) => {
    const phase = e.phase ?? 'download';
    const now = performance.now();
    const received = Math.max(0, e.received);
    if (!sample || sample.phase !== phase || received < lastReceived) {
      sample = { time: now, bytes: received, phase, speed: null };
    } else if (now - sample.time >= 800) {
      const speed = ((received - sample.bytes) * 1000) / (now - sample.time);
      sample = { time: now, bytes: received, phase, speed };
    }
    lastReceived = received;
    return {
      preparing: phase === 'download' && received === 0,
      percent: e.total > 0 ? Math.min(100, Math.floor((received / e.total) * 100)) : undefined,
      received: formatBytes(received),
      total: formatBytes(Math.max(0, e.total)),
      speed: sample.speed === null ? '—' : `${formatBytes(Math.round(sample.speed))}/s`,
    };
  };
}

export function createTransferPercent() {
  let uploaded = false;
  return ({ received, total, phase }: FileTransferProgress) => {
    if (!(total > 0)) return undefined;
    const percent = Math.min(100, (100 * Math.max(0, received)) / total);
    if (phase === 'upload') uploaded = true;
    return phase === 'upload' ? percent / 2 : uploaded ? 50 + percent / 2 : percent;
  };
}

const SPEED_SAMPLE_MS = 800;
const SPEED_SMOOTHING = 0.4;

export function createDownloadProgressTracker() {
  const percentOf = createTransferPercent();
  let sample: { time: number; bytes: number; phase: string } | undefined;
  let speedBps = 0;
  return (event: FileTransferProgress): DownloadProgress => {
    const now = performance.now();
    const phase = event.phase ?? 'download';
    const received = Math.max(0, event.received);
    const total = event.total > 0 ? event.total : null;
    const resumed = sample?.bytes === 0 && received > 0;
    if (!sample || resumed || sample.phase !== phase || received < sample.bytes) {
      sample = { time: now, bytes: received, phase };
    } else if (now - sample.time >= SPEED_SAMPLE_MS) {
      const measured = ((received - sample.bytes) * 1000) / (now - sample.time);
      speedBps = speedBps > 0 ? speedBps + SPEED_SMOOTHING * (measured - speedBps) : measured;
      sample = { time: now, bytes: received, phase };
    }
    const percent = percentOf(event);
    if (received === 0 && !percent) return initialDownloadProgress('preparing', total);
    const remaining = total === null ? null : total - received + (phase === 'upload' ? total : 0);
    return {
      phase: 'downloading',
      loaded: total === null || percent === undefined ? received : Math.round((total * percent) / 100),
      total,
      percent: percent ?? null,
      speedBps,
      etaSeconds: remaining === null || remaining <= 0 || speedBps < 1 ? null : remaining / speedBps,
    };
  };
}

export function createFileTransferProgressText(): (e: FileTransferProgress) => string {
  const sample = createFileTransferProgressValues();
  return (e) => {
    const values = sample(e);
    if (e.phase === 'pack')
      return i18n.t('chat.remoteFile.downloadPacking', { size: values.received });
    if (e.phase === 'extract') return i18n.t('chat.remoteFile.downloadExtracting');
    if (values.preparing) return i18n.t('chat.remoteFile.fetching');
    const key = e.phase === 'upload' ? 'uploadProgress' : 'downloadProgress';
    return i18n.t(`chat.remoteFile.${key}${e.total > 0 ? '' : 'Unknown'}`, values);
  };
}

export function observeFileTransferProgress(onProgress: (event: FileTransferProgress) => void) {
  const requestId = crypto.randomUUID();
  let disposed = false;
  const unsubscribe = window.electronAPI.fileBrowser.onTransferProgress((e) => {
    if (!disposed && e.requestId === requestId) onProgress(e);
  });
  return {
    requestId,
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
    },
  };
}

export interface FileTransferObserver {
  onStart(cancel: () => void): void;
  onProgress(event: FileTransferProgress): void;
}

export function createFileTransferToast(absPath: string, observer?: FileTransferObserver) {
  let cancelled = false;
  let disposed = false;
  let text = i18n.t('chat.remoteFile.fetching');
  const format = createFileTransferProgressText();
  const progress = observeFileTransferProgress((event) => {
    text = format(event);
    updateFileTransferToast(progress.requestId, text);
    observer?.onProgress(event);
  });
  const cancel = () => {
    if (cancelled || disposed) return;
    cancelled = true;
    progress.dispose();
    removeFileTransferToast(progress.requestId);
    void window.electronAPI.fileBrowser.chatCancel(progress.requestId).catch(() => {});
  };
  const delayed = setTimeout(() => {
    addFileTransferToast({
      id: progress.requestId,
      name: absPath.split(/[\\/]/).filter(Boolean).at(-1) ?? absPath,
      message: text,
      variant: 'loading',
      duration: 0,
      createdAt: Date.now(),
      exiting: false,
      action: {
        label: i18n.t('chat.remoteFile.cancelTransfer'),
        onClick: cancel,
      },
    });
  }, 600);
  observer?.onStart(() => {
    clearTimeout(delayed);
    cancel();
  });
  return {
    requestId: progress.requestId,
    get cancelled() {
      return cancelled;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(delayed);
      progress.dispose();
      removeFileTransferToast(progress.requestId);
    },
  };
}
