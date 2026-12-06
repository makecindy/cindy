import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'usageChip.collapsed';
// 成功写入后追加的一次必然变化的 revision 写：同值写入按 WebStorage 规范不会
// 跨窗口触发 storage 事件（配额恢复后的恢复写入正是这种），revision 是唯一
// 跨窗口可见的公告信号，其它窗口经既有 storage 事件路径采纳共享值。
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

if (typeof window !== 'undefined') {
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
        // revision 只是公告信道；它失败不影响本窗口已经落盘的偏好。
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
