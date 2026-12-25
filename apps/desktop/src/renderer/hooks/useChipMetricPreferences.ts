import { useCallback, useEffect, useState } from 'react';

export const CHIP_METRIC_KEYS = ['daily', 'monthly', 'session'] as const;
export type ChipMetricKey = (typeof CHIP_METRIC_KEYS)[number];

const STORAGE_KEY = 'chip.metrics.selected';
const CHANGE_EVENT = 'chip-metrics-selected-changed';
const DEFAULT_SELECTED: ChipMetricKey[] = ['daily', 'session'];

function isValidKey(v: unknown): v is ChipMetricKey {
  return typeof v === 'string' && (CHIP_METRIC_KEYS as readonly string[]).includes(v);
}

export function getChipMetricsSelected(): ChipMetricKey[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw == null) return [...DEFAULT_SELECTED];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_SELECTED];
    const filtered = parsed.filter(isValidKey);
    return CHIP_METRIC_KEYS.filter((k) => filtered.includes(k));
  } catch {
    return [...DEFAULT_SELECTED];
  }
}

export function useChipMetricPreferences(): {
  selected: ChipMetricKey[];
  toggle: (key: ChipMetricKey) => void;
  isSelected: (key: ChipMetricKey) => boolean;
} {
  const [selected, setSelectedState] = useState<ChipMetricKey[]>(getChipMetricsSelected);

  const toggle = useCallback(
    (key: ChipMetricKey) => {
      setSelectedState((prev) => {
        const next = prev.includes(key)
          ? prev.filter((k) => k !== key)
          : CHIP_METRIC_KEYS.filter((k) => prev.includes(k) || k === key);
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        } catch {
        }
        window.dispatchEvent(new Event(CHANGE_EVENT));
        return next;
      });
    },
    [],
  );

  const isSelected = useCallback(
    (key: ChipMetricKey) => selected.includes(key),
    [selected],
  );

  useEffect(() => {
    const sync = () => setSelectedState(getChipMetricsSelected());
    const storageHandler = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY) return;
      sync();
    };
    window.addEventListener('storage', storageHandler);
    window.addEventListener(CHANGE_EVENT, sync);
    return () => {
      window.removeEventListener('storage', storageHandler);
      window.removeEventListener(CHANGE_EVENT, sync);
    };
  }, []);

  return { selected, toggle, isSelected };
}
