import { useCallback, useEffect, useRef, useState } from 'react';
import type { OrcaPeerCollabSettingsView } from '@cindy/maker-shared/orca-peer-board-sync';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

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
  const refreshSeqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const inFlightSaveCountRef = useRef(0);
  const mutationVersionRef = useRef(0);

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
    const startedDuringSave = inFlightSaveCountRef.current > 0;
    const seq = ++refreshSeqRef.current;
    const startedMutationVersion = mutationVersionRef.current;
    const owner = getDataOwnerGeneration();
    if (mountedRef.current) setLoading(true);
    try {
      const view = await api.getSettings();
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner) || seq !== refreshSeqRef.current) {
        return null;
      }
      if (
        startedDuringSave
        || inFlightSaveCountRef.current > 0
        || mutationVersionRef.current !== startedMutationVersion
      ) {
        setLoading(false);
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
    if (!active) return;
    void refresh();
  }, [active, refresh]);

  useEffect(() => subscribeDataOwnerGeneration(() => {
    refreshSeqRef.current += 1;
    saveSeqRef.current += 1;
    mutationVersionRef.current += 1;
    inFlightSaveCountRef.current = 0;
    if (!mountedRef.current) return;
    setSaving(false);
    setLoading(false);
    setSettings(null);
    if (active) {
      void refresh();
    }
  }), [active, refresh]);

  const setEnabled = useCallback(
    async (enabled: boolean): Promise<{ ok: true; view: OrcaPeerCollabSettingsView } | { ok: false }> => {
      const api = window.electronAPI?.orcaPeerCollab;
      if (!api?.setSettings) return { ok: false };
      const seq = ++saveSeqRef.current;
      mutationVersionRef.current += 1;
      const owner = getDataOwnerGeneration();
      inFlightSaveCountRef.current += 1;
      if (mountedRef.current) setSaving(true);
      try {
        const view = await api.setSettings({ enabled });
        if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner) || seq !== saveSeqRef.current) {
          return { ok: false };
        }
        mutationVersionRef.current += 1;
        setSettings(view);
        return { ok: true, view };
      } catch {
        return { ok: false };
      } finally {
        if (isDataOwnerGenerationCurrent(owner)) {
          inFlightSaveCountRef.current = Math.max(0, inFlightSaveCountRef.current - 1);
          if (mountedRef.current && inFlightSaveCountRef.current === 0) {
            setSaving(false);
          }
        }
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
