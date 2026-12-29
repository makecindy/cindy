import { useCallback, useEffect, useRef, useState } from 'react';
import { startVisibleInterval } from '@/hooks/useWindowVisible';
import { extractIpcError } from '@/utils/ipcError';
import type { DesktopLocalState, WindowsDesktopSupport } from '../../../shared/remoteDesktop';

const SETUP_DETAIL = /^[a-z-]+(?:\/[a-z-]+)? -?\d+$/;
const POLL_INTERVAL_MS = 2_000;

export function useRemoteDesktopSetting({
  active = true,
  intervalMs = POLL_INTERVAL_MS,
}: { active?: boolean; intervalMs?: number } = {}) {
  const [windowsSupport, setWindowsSupport] = useState<WindowsDesktopSupport>();
  const [persistentApproval, setPersistentApproval] = useState(false);
  const [serviceFailure, setServiceFailure] = useState<'enable' | 'remove' | 'verifyRemoval'>();
  const [checkFailed, setCheckFailed] = useState(false);
  const [serviceErrorDetail, setServiceErrorDetail] = useState<string>();
  const [enabled, setEnabled] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [background, setBackground] = useState(false);
  const [daemonSession, setDaemonSession] = useState<DesktopLocalState['daemonSession']>();
  const [disconnectFailed, setDisconnectFailed] = useState(false);
  const revision = useRef(0);
  const changing = useRef(false);
  const refreshStatus = useRef<() => void>(undefined);
  const isWindows = window.electronAPI?.platform === 'win32';

  useEffect(() => {
    const api = window.electronAPI?.remoteDesktop;
    if (!api || !active) return;
    let reading: number | undefined;
    const refresh = () => {
      const current = revision.current;
      if (reading === current || changing.current) return;
      reading = current;
      void api
        .state(true)
        .then((state) => {
          if (current === revision.current) {
            setLoaded(true);
            setCheckFailed(false);
            setEnabled(state.enabled);
            const support = state.windowsSupport ?? state.windowsRegistration;
            setServiceFailure((previous) => {
              if (!state.enabled && previous === 'enable') return undefined;
              if (previous === 'enable' && state.windowsSupport === 'ready') return undefined;
              if (previous === 'verifyRemoval' && support === 'missing') return undefined;
              return previous;
            });
            setWindowsSupport(support);
            setPersistentApproval(state.windowsPersistentApproval === true);
            setDaemonSession(state.daemonSession);
            setBackground(state.backgroundService === true);
            if (!state.daemonSession) setDisconnectFailed(false);
          }
        })
        .catch(() => {
          if (current !== revision.current) return;
          setCheckFailed(true);
          if (isWindows) setWindowsSupport('unavailable');
        })
        .finally(() => {
          if (reading === current) reading = undefined;
        });
    };
    refreshStatus.current = refresh;
    return () => {
      revision.current++;
      refreshStatus.current = undefined;
    };
  }, [active, isWindows]);

  useEffect(() => {
    if (!active || !window.electronAPI?.remoteDesktop) return;
    return startVisibleInterval(() => refreshStatus.current?.(), intervalMs, { immediate: true, triggerOnResume: true });
  }, [active, intervalMs]);

  const inactive = windowsSupport === 'stopped' || windowsSupport === 'mismatch' || windowsSupport === 'refused';
  const removeService = inactive || windowsSupport === 'ready' || serviceFailure === 'remove';
  const retryRemovalOnly = serviceFailure === 'remove' && !inactive;
  const canAuthorize = enabled && !retryRemovalOnly &&
    (inactive || windowsSupport === 'missing' || windowsSupport === 'installRequired');

  const refresh = useCallback(() => refreshStatus.current?.(), []);

  const configureService = useCallback((removing: boolean) => {
    if (changing.current) return;
    const current = ++revision.current;
    changing.current = true;
    setBusy(true);
    setServiceFailure(undefined);
    setServiceErrorDetail(undefined);
    void window.electronAPI.remoteDesktop
      .windowsSupport(!removing)
      .then(async () => {
        if (revision.current !== current) return;
        const state = await window.electronAPI.remoteDesktop.state(true).catch(() => undefined);
        if (revision.current !== current) return;
        const support = state?.windowsSupport ?? state?.windowsRegistration;
        setWindowsSupport(support ?? 'unavailable');
        if (state) setPersistentApproval(state.windowsPersistentApproval === true);
        if (support !== (removing ? 'missing' : 'ready'))
          setServiceFailure(removing ? 'verifyRemoval' : 'enable');
      })
      .catch((err: unknown) => {
        if (revision.current !== current) return;
        const message = extractIpcError(err)?.message;
        setServiceErrorDetail(message && SETUP_DETAIL.test(message) ? message : undefined);
        setServiceFailure(removing ? 'remove' : 'enable');
      })
      .finally(() => {
        changing.current = false;
        setBusy(false);
      });
  }, []);

  const changeEnabled = useCallback((next: boolean) => {
    const current = ++revision.current;
    changing.current = true;
    setBusy(true);
    setError(false);
    void window.electronAPI.remoteDesktop
      .enable(next)
      .finally(() => {
        changing.current = false;
        setBusy(false);
      })
      .then(() => {
        if (revision.current !== current) return;
        setEnabled(next);
        setServiceFailure(undefined);
        setCheckFailed(false);
        if (isWindows) {
          setWindowsSupport(undefined);
          refreshStatus.current?.();
        }
      })
      .catch(() => setError(true));
  }, [isWindows]);

  const endSession = useCallback(() => {
    if (changing.current) return;
    const current = ++revision.current;
    changing.current = true;
    setBusy(true);
    setDisconnectFailed(false);
    void window.electronAPI.remoteDesktop
      .stop()
      .catch(() => {
        if (revision.current === current) setDisconnectFailed(true);
      })
      .finally(() => {
        changing.current = false;
        setBusy(false);
        refreshStatus.current?.();
      });
  }, []);

  return {
    supported: Boolean(window.electronAPI?.remoteDesktop),
    isWindows,
    loaded,
    enabled,
    busy,
    error,
    checkFailed,
    background,
    standbyHintKey: enabled
      ? (background ? 'remoteDesktop.backgroundService' : null)
      : (isWindows ? 'remoteDesktop.windowsStandbyHint' : 'remoteDesktop.standbyHint'),
    daemonSession,
    disconnectFailed,
    windowsSupport,
    persistentApproval,
    serviceFailure,
    serviceErrorDetail,
    removeService,
    retryRemovalOnly,
    canAuthorize,
    refresh,
    changeEnabled,
    configureService,
    endSession,
  };
}

export type RemoteDesktopSettingController = ReturnType<typeof useRemoteDesktopSetting>;
