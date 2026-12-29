import { useCallback, useEffect, useRef, useState } from 'react';
import type { OrcaPeerCollabSettingsView } from '@cindy/maker-shared/orca-peer-board-sync';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

export interface OrcaPeerCollabSettingsState {
  settings: OrcaPeerCollabSettingsView | null;
  loading: boolean;
  saving: boolean;
  refresh: () => Promise<OrcaPeerCollabSettingsView | null>;
  setEnabled: (enabled: boolean) => Promise<{ ok: true; view: OrcaPeerCollabSettingsView } | { ok: false }>;
}

export function useOrcaPeerCollabSettings(active = true): OrcaPeerCollabSettingsState {
  const [settings, setSettings] = useState<OrcaPeerCollabSettingsView | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);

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
    const seq = ++requestSeqRef.current;
    const owner = getDataOwnerGeneration();
    if (mountedRef.current) setLoading(true);
    try {
      const view = await api.getSettings();
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner) || seq !== requestSeqRef.current) {
        return null;
      }
      setSettings(view);
      setLoading(false);
      return view;
    } catch {
      if (mountedRef.current && isDataOwnerGenerationCurrent(owner) && seq === requestSeqRef.current) {
        setLoading(false);
      }
      return null;
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void refresh();
  }, [active, refresh]);

  const setEnabled = useCallback(
    async (enabled: boolean): Promise<{ ok: true; view: OrcaPeerCollabSettingsView } | { ok: false }> => {
      const api = window.electronAPI?.orcaPeerCollab;
      if (!api?.setSettings) return { ok: false };
      const seq = ++requestSeqRef.current;
      const owner = getDataOwnerGeneration();
      if (mountedRef.current) setSaving(true);
      try {
        const view = await api.setSettings({ enabled });
        if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner) || seq !== requestSeqRef.current) {
          return { ok: false };
        }
        setSettings(view);
        setSaving(false);
        return { ok: true, view };
      } catch {
        if (mountedRef.current && isDataOwnerGenerationCurrent(owner) && seq === requestSeqRef.current) {
          setSaving(false);
        }
        return { ok: false };
      }
    },
    [],
  );

  return {
    settings,
    loading,
    saving,
    refresh,
    setEnabled,
  };
}
