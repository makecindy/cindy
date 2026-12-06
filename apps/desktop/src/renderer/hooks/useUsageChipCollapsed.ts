import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'usageChip.collapsed';
const CHANGE_EVENT = 'usage-chip-collapsed-changed';
let memoryPreference: boolean | null = null;
let canPersistPreference = true;

/** Only the display preference is persisted; quota data and session identity are not stored. */
export function getUsageChipCollapsed(): boolean {
  // 写不进去时（配额满、隐私模式）以本次会话内的选择为准，不回落到默认值。
  if (!canPersistPreference) return memoryPreference ?? true;
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'false';
  } catch {
    return memoryPreference ?? true;
  }
}

/** Test-only: drop the in-memory preference so each case starts from storage again. */
export function __resetUsageChipCollapsedForTests(): void {
  memoryPreference = null;
  canPersistPreference = true;
}

/** Task and plugin-engine usage chips share one local collapse preference (#14690). */
export function useUsageChipCollapsed() {
  const [collapsed, setCollapsedState] = useState(getUsageChipCollapsed);

  const setCollapsed = useCallback((next: boolean) => {
    setCollapsedState(next);
    try {
      localStorage.setItem(STORAGE_KEY, String(next));
      canPersistPreference = true;
      memoryPreference = null;
    } catch {
      // Keep this session's choice even if the chip remounts without storage.
      canPersistPreference = false;
      memoryPreference = next;
    }
    window.dispatchEvent(new CustomEvent<boolean>(CHANGE_EVENT, { detail: next }));
  }, []);

  useEffect(() => {
    const sync = () => {
      setCollapsedState(getUsageChipCollapsed());
    };
    const onChange = (event: Event) => {
      if (event instanceof CustomEvent && typeof event.detail === 'boolean') {
        setCollapsedState(event.detail);
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY && event.key !== null) return;
      // Another window successfully persisted a value, so discard this renderer's
      // failed-write fallback before reading the shared preference again.
      memoryPreference = null;
      canPersistPreference = true;
      sync();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(CHANGE_EVENT, onChange);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(CHANGE_EVENT, onChange);
    };
  }, []);

  return { collapsed, setCollapsed };
}
