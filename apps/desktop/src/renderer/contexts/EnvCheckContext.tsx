import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import type { DownloadProgress } from '../../shared/downloadProgress';

function isDerivedWindow(): boolean {
  return isSecondaryWindow() || isSidebarWindow();
}

export type EnvCheckStatus =
  | 'idle'
  | 'checking_update'
  | 'updating'
  | 'update_done'
  | 'manifest_failed'
  | 'download_failed'
  | 'checking'
  | 'downloading'
  | 'passed'
  | 'failed';

export interface DownloadInfo {
  progress: number;
  speed?: string;
  downloaded?: string;
  total?: string;
  download?: DownloadProgress;
}

export interface EnvCheckContextValue {
  status: EnvCheckStatus;
  result: EnvCheckResult | null;
  downloadProgress: number;
  downloadInfo: DownloadInfo;
  updateVersion?: string;
  step?: 1 | 2 | 3;
  totalSteps?: 2 | 3;
  resetSignal: number;
  checkEnvironment: () => Promise<void>;
}

const EnvCheckContext = createContext<EnvCheckContextValue | null>(null);

function formatBytes(b: number): string {
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  return (b / (1024 * 1024)).toFixed(1) + ' MB';
}

export function EnvCheckProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<EnvCheckStatus>(
    isDerivedWindow() ? 'passed' : 'idle',
  );
  const [result, setResult] = useState<EnvCheckResult | null>(null);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [downloadInfo, setDownloadInfo] = useState<DownloadInfo>({ progress: 0 });
  const [updateVersion, setUpdateVersion] = useState<string | undefined>();
  const [step, setStep] = useState<1 | 2 | 3 | undefined>(undefined);
  const [totalSteps, setTotalSteps] = useState<2 | 3 | undefined>(undefined);
  const [resetSignal, setResetSignal] = useState(0);

  const phase2InFlightRef = useRef(false);
  const lastProgressSourceRef = useRef<'update' | 'binary' | null>(null);
  const callIdRef = useRef(0);
  useEffect(() => {
    const unsubCCD = window.electronAPI.onBinaryDownloadProgress((payload) => {
      if (!payload) return;
      if (!phase2InFlightRef.current) return;
      if (payload.failed === true) {
        setStatus('failed');
        return;
      }
      setStep(payload.step);
      setTotalSteps(payload.totalSteps);
      if (payload.reset === true) {
        setResetSignal((n) => n + 1);
      }
      if (typeof payload.progress === 'number') {
        if (lastProgressSourceRef.current === 'update' && payload.reset !== true) {
          setResetSignal((n) => n + 1);
        }
        lastProgressSourceRef.current = 'binary';
        setDownloadProgress(payload.progress);
        setDownloadInfo({
          progress: payload.progress,
          speed: payload.speed,
          downloaded: payload.downloaded,
          total: payload.total,
          download: payload.download,
        });
        setStatus('downloading');
      }
    });

    const unsubUpdate = window.electronAPI.onAppUpdateProgress?.((payload) => {
      setStatus((prev) => {
        if (prev === 'passed') return prev;
        if (!payload) return prev;
        if (
          prev === 'update_done' ||
          prev === 'download_failed' ||
          prev === 'manifest_failed' ||
          prev === 'failed'
        ) {
          return prev;
        }
        if (phase2InFlightRef.current && lastProgressSourceRef.current === 'binary') {
          return prev;
        }
        if (payload.failed === true) return prev;
        if (typeof payload.progress === 'number') {
          if (lastProgressSourceRef.current === 'binary') {
            setResetSignal((n) => n + 1);
          }
          lastProgressSourceRef.current = 'update';
          setDownloadProgress(payload.progress);
          setDownloadInfo({
            progress: payload.progress,
            speed: payload.speed,
            downloaded: formatBytes(payload.received),
            total: formatBytes(payload.total),
            download: payload.download,
          });
          return 'updating';
        }
        return prev;
      });
    });

    return () => {
      unsubCCD();
      unsubUpdate?.();
    };
  }, []);

  const checkEnvironment = useCallback(async () => {
    const thisCallId = ++callIdRef.current;
    setDownloadProgress(0);
    setDownloadInfo({ progress: 0 });
    lastProgressSourceRef.current = null;

    const updatePromise = (async () => {
      try {
        return await window.electronAPI.checkAppUpdate();
      } catch {
        return null;
      }
    })();

    phase2InFlightRef.current = true;
    setStatus('checking');

    let phase2Passed = false;
    try {
      const res = await window.electronAPI.checkEnvironment();
      setResult(res);
      phase2Passed = res.allPassed;
    } catch {
      if (thisCallId === callIdRef.current) phase2InFlightRef.current = false;
      setStatus('failed');
      return;
    }

    if (thisCallId === callIdRef.current) phase2InFlightRef.current = false;

    if (!phase2Passed) {
      setStatus('failed');
      return;
    }

    if (thisCallId !== callIdRef.current) return;

    const UPDATE_GRACE_MS = 3_000;
    type UpdateResult = Awaited<typeof updatePromise>;
    const updateResult = await new Promise<UpdateResult>((resolve) => {
      const timer = setTimeout(() => resolve(null), UPDATE_GRACE_MS);
      void updatePromise.then((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });

    if (thisCallId !== callIdRef.current) return;

    if (updateResult?.hasUpdate && updateResult?.action === 'relaunch') {
      setStatus('update_done');
      setUpdateVersion(updateResult.version);
      return;
    }

    setStatus('passed');
  }, []);

  useEffect(() => {
    if (isDerivedWindow()) return;
    const isDev = import.meta.env.DEV;
    if (isDev) {
      (async () => {
        setStatus('checking');
        try {
          const res = await window.electronAPI.checkEnvironment();
          setResult(res);
          setStatus(res.ripgrep?.status === 'failed' ? 'failed' : 'passed');
        } catch {
          setStatus('passed');
        }
      })();
      return;
    }
    checkEnvironment();
  }, [checkEnvironment]);

  const value = useMemo(
    () => ({ status, result, downloadProgress, downloadInfo, updateVersion, step, totalSteps, resetSignal, checkEnvironment }),
    [status, result, downloadProgress, downloadInfo, updateVersion, step, totalSteps, resetSignal, checkEnvironment],
  );

  return <EnvCheckContext.Provider value={value}>{children}</EnvCheckContext.Provider>;
}

export function EnvCheckGuard({ children }: { children: ReactNode }) {
  const { status } = useEnvCheck();
  if (status !== 'passed') return null;
  return <>{children}</>;
}

export function useEnvCheck(): EnvCheckContextValue {
  const context = useContext(EnvCheckContext);
  if (!context) {
    throw new Error('useEnvCheck must be used within EnvCheckProvider');
  }
  return context;
}
