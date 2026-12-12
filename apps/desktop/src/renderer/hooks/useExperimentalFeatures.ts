import { useCallback, useEffect, useState } from 'react';

export interface ExperimentalFeatureMeta {
  key: string;
  title: string;
  description: string;
  openAction?: {
    label: string;
    routePath: string;
  };
}

export const EXPERIMENTAL_FEATURES: ReadonlyArray<ExperimentalFeatureMeta> = [];

const KEY_PREFIX = 'experimental.';

function storageKey(featureKey: string): string {
  return `${KEY_PREFIX}${featureKey}`;
}

export function getExperimentalFlag(featureKey: string): boolean {
  try {
    const raw = localStorage.getItem(storageKey(featureKey));
    return raw === 'true';
  } catch {
    return false;
  }
}

export function useExperimentalFlag(featureKey: string): {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
} {
  const [enabled, setEnabledState] = useState<boolean>(() => getExperimentalFlag(featureKey));

  const setEnabled = useCallback((next: boolean) => {
    setEnabledState(next);
    try {
      localStorage.setItem(storageKey(featureKey), String(next));
    } catch {
    }
  }, [featureKey]);

  useEffect(() => {
    const handler = (e: StorageEvent) => {
      if (e.key !== storageKey(featureKey)) return;
      setEnabledState(getExperimentalFlag(featureKey));
    };
    window.addEventListener('storage', handler);
    return () => window.removeEventListener('storage', handler);
  }, [featureKey]);

  return { enabled, setEnabled };
}
