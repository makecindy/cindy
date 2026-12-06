import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'usageChip.collapsed';
// 同值写入不会触发 storage 事件；revision 是支持存储事件的备用公告信号。
// 配额满时 revision 可能无法写入，下面的 BroadcastChannel 不依赖存储分配。
const STORAGE_REV_KEY = 'usageChip.collapsed.rev';
const CHANGE_EVENT = 'usage-chip-collapsed-changed';
let memoryPreference: boolean | null = null;
let canPersistPreference = true;
let revCounter = 0;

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

/**
 * Another window persisted a value, so this renderer's failed-write fallback is
 * obsolete and the shared storage wins again. Registered once at module load —
 * the hook's own storage listener dies with its effect, and an event landing
 * while every chip is unmounted must still lift the fallback before a remounting
 * initializer reads the preference.
 */
function adoptExternalPreferenceWrite(): void {
  memoryPreference = null;
  canPersistPreference = true;
}

// BroadcastChannel does not consume storage quota, so it can announce even a
// same-value write when the revision key cannot be allocated. Keep it alive
// while chips are unmounted so a failed-write fallback can still be cleared.
let preferenceChannel: BroadcastChannel | null = null;
if (typeof window !== 'undefined') {
  try {
    if (typeof window.BroadcastChannel === 'function') {
      preferenceChannel = new window.BroadcastChannel('usage-chip-collapsed');
      preferenceChannel.addEventListener('message', (event: MessageEvent) => {
        if (event.data === 'persisted') {
          adoptExternalPreferenceWrite();
          window.dispatchEvent(new Event(CHANGE_EVENT));
          return;
        }
        if (
          typeof event.data === 'object'
          && event.data !== null
          && event.data.type === 'memory'
          && typeof event.data.value === 'boolean'
        ) {
          canPersistPreference = false;
          memoryPreference = event.data.value;
          window.dispatchEvent(new CustomEvent<boolean>(CHANGE_EVENT, { detail: event.data.value }));
        }
      });
    }
  } catch {
    // Storage events remain available if the channel cannot be opened.
  }
  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY && event.key !== STORAGE_REV_KEY && event.key !== null) return;
    adoptExternalPreferenceWrite();
  });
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
    if (canPersistPreference) {
      try {
        revCounter += 1;
        localStorage.setItem(STORAGE_REV_KEY, `${Date.now()}-${revCounter}`);
      } catch {
        // BroadcastChannel below does not require storage allocation.
      }
      try {
        preferenceChannel?.postMessage('persisted');
      } catch {
        // A successful preference write still applies in this window.
      }
    } else {
      try {
        preferenceChannel?.postMessage({ type: 'memory', value: next });
      } catch {
        // Keep this window's fallback even when cross-window messaging is unavailable.
      }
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
      } else {
        sync();
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY && event.key !== STORAGE_REV_KEY && event.key !== null) return;
      // The module-level listener already lifted the fallback (it registers
      // before any effect); this duplicate is order-safe and idempotent.
      adoptExternalPreferenceWrite();
      sync();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(CHANGE_EVENT, onChange);
    // 初始化器读数与监听器挂上之间，其它窗口的写入事件没人接（模块级监听只清
    // fallback 全局量，不动本实例 state）。挂完立即对账一次；多数时候读到同一
    // 个值，是幂等的。
    sync();
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(CHANGE_EVENT, onChange);
    };
  }, []);

  return { collapsed, setCollapsed };
}
