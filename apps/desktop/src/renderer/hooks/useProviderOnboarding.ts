import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { sortPresetsForRegion } from '@cindy/model-providers';
import type { ProviderPreset, ProviderView } from '@cindy/model-providers';

import { useAuth } from '@/contexts/AuthContext';
import { useProviders } from '@/hooks/useProviders';
import { subscribeProvidersSnapshot } from '@/lib/providersSnapshotStore';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion';
import type { LocalCliDetection } from '../../shared/localCliDetect';
import {
  dismissProviderOnboarding,
  isProviderOnboardingDismissed,
  resetProviderOnboardingDismissal,
  subscribeProviderOnboardingDismissal,
} from '@/state/providerOnboardingDismissal';

const unsubscribeAutoReset = subscribeProvidersSnapshot((snapshot) => {
  if (snapshot?.providers.some((p) => p.connected)) resetProviderOnboardingDismissal();
});
if (import.meta.hot) {
  import.meta.hot.dispose(() => unsubscribeAutoReset());
}

export type ProviderOnboardingRow =
  { kind: 'builtin'; provider: ProviderView } | { kind: 'preset'; preset: ProviderPreset };

export interface DetectedProviderRow {
  provider: ProviderView;
  detection: LocalCliDetection;
}

export interface UseProviderOnboardingReturn {
  visible: boolean;
  loading: boolean;
  authMode: 'signed-out' | 'local' | 'cloud';
  xdProvider: ProviderView | undefined;
  detectedRows: DetectedProviderRow[];
  primaryRows: ProviderOnboardingRow[];
  moreRows: ProviderOnboardingRow[];
  dismiss: () => void;
}

interface UseProviderOnboardingOptions {
  remote?: boolean;
  dismissible?: boolean;
  loadPresets?: boolean;
  always?: boolean;
}

export function useProviderOnboarding(
  options?: UseProviderOnboardingOptions,
): UseProviderOnboardingReturn {
  const { mode } = useAuth();
  const { providers, loading } = useProviders();

  const dismissed = useSyncExternalStore(
    subscribeProviderOnboardingDismissal,
    isProviderOnboardingDismissed,
  );

  const hasAnyConnected = useMemo(() => providers.some((p) => p.connected), [providers]);

  useEffect(() => {
    if (!loading && hasAnyConnected) resetProviderOnboardingDismissal();
  }, [loading, hasAnyConnected]);

  const visible = !options?.remote && !loading && !hasAnyConnected && (options?.dismissible === false || !dismissed);

  const xdProvider = useMemo(() => providers.find((p) => p.id === 'xd'), [providers]);

  const oauthProviders = useMemo(
    () =>
      providers.filter((p) => p.source === 'builtin' && p.id !== 'xd' && p.auth.method === 'oauth'),
    [providers],
  );

  const wantPresets = Boolean(options?.loadPresets) && (visible || (Boolean(options?.always) && !options?.remote && !loading));
  const [rawPresets, setRawPresets] = useState<ProviderPreset[] | null>(null);
  useEffect(() => {
    if (!wantPresets || rawPresets != null) return;
    let cancelled = false;
    void window.electronAPI.maker
      .listProviderPresets()
      .then((r) => {
        if (!cancelled) setRawPresets(r.presets);
      })
      .catch(() => {
        if (!cancelled) setRawPresets([]);
      });
    return () => {
      cancelled = true;
    };
  }, [wantPresets, rawPresets]);

  const [detections, setDetections] = useState<LocalCliDetection[] | null>(null);
  useEffect(() => {
    if (!wantPresets || detections != null) return;
    let cancelled = false;
    void window.electronAPI.maker
      .scanLocalCli()
      .then((r) => {
        if (!cancelled) setDetections(r.detections);
      })
      .catch(() => {
        if (!cancelled) setDetections([]);
      });
    return () => {
      cancelled = true;
    };
  }, [wantPresets, detections]);

  const detectedRows = useMemo<DetectedProviderRow[]>(() => {
    if (!detections) return [];
    return detections
      .filter((d) => d.installed && d.loggedIn)
      .map((detection) => ({
        detection,
        provider: providers.find((p) => p.id === detection.providerId),
      }))
      .filter((r): r is DetectedProviderRow => !!r.provider && !r.provider.connected);
  }, [detections, providers]);

  const presets = useMemo(
    () => (rawPresets ? sortPresetsForRegion(rawPresets, CURRENT_CINDY_REGION) : []),
    [rawPresets],
  );

  const { primaryRows, moreRows } = useMemo(() => {
    const detectedIds = new Set(detectedRows.map((r) => r.provider.id));
    const oauthRows: ProviderOnboardingRow[] = oauthProviders
      .filter((p) => !detectedIds.has(p.id))
      .map((provider) => ({
        kind: 'builtin' as const,
        provider,
      }));
    const presetRows: ProviderOnboardingRow[] = presets.map((preset) => ({
      kind: 'preset',
      preset,
    }));
    if (CURRENT_CINDY_REGION === 'cn') {
      if (rawPresets == null) return { primaryRows: [], moreRows: [] };
      const cnPresets = presetRows.filter(
        (r) => r.kind === 'preset' && r.preset.regionHint === 'cn',
      );
      const primary = cnPresets.slice(0, 4);
      if (primary.length === 0) {
        return { primaryRows: oauthRows, moreRows: presetRows };
      }
      const inPrimary = new Set(primary.map((r) => (r.kind === 'preset' ? r.preset.id : '')));
      return {
        primaryRows: primary,
        moreRows: [
          ...oauthRows,
          ...presetRows.filter((r) => r.kind === 'preset' && !inPrimary.has(r.preset.id)),
        ],
      };
    }
    return { primaryRows: oauthRows, moreRows: presetRows };
  }, [oauthProviders, presets, rawPresets, detectedRows]);

  return {
    visible,
    loading,
    authMode: mode,
    xdProvider,
    detectedRows,
    primaryRows,
    moreRows,
    dismiss: dismissProviderOnboarding,
  };
}
