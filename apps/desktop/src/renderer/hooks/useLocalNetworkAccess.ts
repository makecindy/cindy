import { useCallback, useEffect, useRef, useState } from 'react';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import type { LocalNetworkState } from '../../shared/localNetwork';

export function useLocalNetworkAccess({
  poll = false,
  probe = true,
  probeOnFocus,
}: { poll?: boolean; probe?: boolean; probeOnFocus?: () => boolean } = {}) {
  const [state, setState] = useState<LocalNetworkState | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [prompted, setPrompted] = useState(false);
  const [openedSettingsLocal, setOpenedSettingsLocal] = useState(false);
  const [failed, setFailed] = useState(false);
  const mounted = useRef(false);
  const supported = window.electronAPI?.platform === 'darwin' && !!window.electronAPI.localNetwork;

  const focusProbe = useRef(probeOnFocus);
  focusProbe.current = probeOnFocus;

  const applyState = useCallback((next: LocalNetworkState) => {
    setState(next);
    if (next.access !== 'denied') {
      setPrompted(false);
      setOpenedSettingsLocal(false);
      setFailed(false);
    }
  }, []);

  const refresh = useCallback(async (fresh = probe) => {
    if (!supported) return;
    try {
      const next = await window.electronAPI.localNetwork.status({ probe: fresh });
      if (mounted.current) applyState(next);
    } catch {
    }
  }, [applyState, probe, supported]);

  useEffect(() => {
    mounted.current = true;
    if (!supported) return () => {
      mounted.current = false;
    };
    void refresh();
    const off = window.electronAPI.localNetwork.onChanged((next) => {
      if (mounted.current) applyState(next);
    });
    const onFocus = () => void refresh(focusProbe.current ? focusProbe.current() : probe);
    window.addEventListener('focus', onFocus);
    const timer = poll
      ? setInterval(() => {
          if (!document.hidden && !isWindowHidden()) void refresh();
        }, 1500)
      : null;
    return () => {
      mounted.current = false;
      off();
      window.removeEventListener('focus', onFocus);
      if (timer) clearInterval(timer);
    };
  }, [applyState, poll, probe, refresh, supported]);

  const request = useCallback(async () => {
    if (!supported || requesting) return;
    setRequesting(true);
    setFailed(false);
    try {
      const next = await window.electronAPI.localNetwork.request();
      if (!mounted.current) return;
      applyState(next);
      if (next.access === 'denied') setPrompted(true);
    } catch {
      if (mounted.current) setFailed(true);
    } finally {
      if (mounted.current) setRequesting(false);
    }
  }, [applyState, requesting, supported]);

  const openSettings = useCallback(async () => {
    if (!supported || requesting) return;
    setRequesting(true);
    setFailed(false);
    const separateWindow = state?.settingsOpenStage === 'standard';
    try {
      const next = await window.electronAPI.localNetwork.request({
        openSettings: true,
        ...(separateWindow ? { separateWindow: true } : {}),
      });
      if (!mounted.current) return;
      applyState(next);
      if (next.access === 'denied') setOpenedSettingsLocal(true);
    } catch {
      if (mounted.current) setFailed(true);
    } finally {
      if (mounted.current) setRequesting(false);
    }
  }, [applyState, requesting, state?.settingsOpenStage, supported]);

  const appBundlePath = state?.appBundlePath;
  const revealApp = useCallback(async () => {
    if (!appBundlePath || !window.electronAPI?.showItemInFolder) return;
    setFailed(false);
    try {
      const result = await window.electronAPI.showItemInFolder({ filePath: appBundlePath });
      if (mounted.current && !result.success) setFailed(true);
    } catch {
      if (mounted.current) setFailed(true);
    }
  }, [appBundlePath]);

  const settingsStage = state?.settingsOpenStage;
  const openedSettings =
    state?.access === 'denied' && (openedSettingsLocal || (settingsStage !== undefined && settingsStage !== 'none'));
  const separateWindowRetry = state?.access === 'denied' && settingsStage === 'standard';

  return {
    state,
    requesting,
    prompted: state?.access === 'denied' && prompted,
    openedSettings,
    separateWindowRetry,
    appBundlePath,
    failed,
    request,
    openSettings,
    revealApp,
  };
}
