import { useCallback, useEffect, useRef, useState } from 'react';
import type { OrcaPeerCollabSettingsView } from '@cindy/maker-shared/orca-peer-board-sync';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

export interface OrcaPeerBoardSettingsState {
  settings: OrcaPeerCollabSettingsView | null;
  loading: boolean;
  refresh: () => Promise<OrcaPeerCollabSettingsView | null>;
}

export function useOrcaPeerBoardSettings(active = true): OrcaPeerBoardSettingsState {
  const [ownerVersion, setOwnerVersion] = useState(() => getDataOwnerGeneration());
  const [settings, setSettings] = useState<OrcaPeerCollabSettingsView | null>(null);
  const [loading, setLoading] = useState(active);
  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async (): Promise<OrcaPeerCollabSettingsView | null> => {
    const api = window.electronAPI?.orcaPeerCollab;
    if (!api?.getSettings) {
      if (mountedRef.current) {
        setSettings(null);
        setLoading(false);
      }
      return null;
    }
    const seq = ++refreshSeqRef.current;
    const owner = getDataOwnerGeneration();
    if (mountedRef.current) setLoading(true);
    try {
      const view = await api.getSettings();
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner) || seq !== refreshSeqRef.current) {
        return null;
      }
      setSettings(view);
      setLoading(false);
      return view;
    } catch {
      if (mountedRef.current && isDataOwnerGenerationCurrent(owner) && seq === refreshSeqRef.current) {
        setLoading(false);
      }
      return null;
    }
  }, []);

  useEffect(() => {
    if (!active) {
      setLoading(false);
      return;
    }
    void refresh();
  }, [active, ownerVersion, refresh]);

  const envEnabled = settings?.envMode === 'on';

  useEffect(() => {
    if (!active || !envEnabled) return undefined;
    const api = window.electronAPI?.orcaPeerCollab;
    if (!api?.onBoardChanged) return undefined;
    const owner = ownerVersion;
    return api.onBoardChanged((event, ownerStamp) => {
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner) || !isDataOwnerPushCurrent(ownerStamp)) return;
      if (event.kind === 'enabled' || event.kind === 'disabled') {
        void refresh();
      }
    });
  }, [active, envEnabled, ownerVersion, refresh]);

  useEffect(() => subscribeDataOwnerGeneration(() => {
    refreshSeqRef.current += 1;
    if (!mountedRef.current) return;
    setSettings(null);
    setLoading(active);
    setOwnerVersion(getDataOwnerGeneration());
  }), [active]);

  return {
    settings,
    loading,
    refresh,
  };
}
