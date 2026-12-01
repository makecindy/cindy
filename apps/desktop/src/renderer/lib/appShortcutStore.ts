import {
  getEffectiveAppShortcuts,
  isAppShortcutId,
  normalizeAppShortcutOverrides,
  type AppShortcutCombo,
  type AppShortcutId,
  type AppShortcutOverrides,
  normalizeAppShortcutCombo,
  matchesKeyboardEvent,
  appShortcutCombosEqual,
  APP_SHORTCUT_IDS,
} from '../../shared/appShortcuts';
import {
  EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS,
  type WaylandGlobalShortcutsStatus,
  type WaylandPortalShortcutId,
} from '../../shared/waylandGlobalShortcuts';
import { voiceInputShortcutToAppShortcutCombo } from '../voice-input/appShortcutConflict';

/**
 * renderer 侧应用级快捷键状态单例。
 *
 * 启动时同步拉一次 main 的 overrides 与平台能力 (sendSync, 数据极小),
 * 用 shared/appShortcuts 的 getEffectiveAppShortcuts 在本端合并出生效表 ——
 * 与 main 消费端跑同一份 registry 代码, 判定不漂移。之后订阅
 * app-shortcuts:changed 广播热更新, 设置页改绑立即对所有监听生效。
 *
 * 语音输入的键盘快捷键是 registry 之外的用户键位: 历史设置可能占着
 * mod+1..9 等隐藏槽位默认组合, 这里把它作为 yieldToCombos 传入合并
 * (隐藏槽位让位, 语音快捷键获胜), 并订阅语音设置变更热更新。registry
 * 消费端全部走本 store, 让位对 useAppShortcut 监听与序号徽标同时生效。
 *
 * 非 Electron 环境 (单测 jsdom) 下退化为纯默认值。
 */

let platform = 'darwin';
let linuxX11 = false;
let effective = new Map<AppShortcutId, AppShortcutCombo[]>();
let overridesSnapshot: AppShortcutOverrides = {};
let voiceYieldCombos: AppShortcutCombo[] = [];
let globalFailures: AppShortcutId[] = [];
let waylandGlobalShortcuts: WaylandGlobalShortcutsStatus = {
  ...EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS,
  triggers: {},
};
const listeners = new Set<() => void>();
let initialized = false;

function readGlobalFailures(raw: unknown): AppShortcutId[] {
  return Array.isArray(raw) ? raw.filter(isAppShortcutId) : [];
}

function readWaylandGlobalShortcuts(raw: unknown): WaylandGlobalShortcutsStatus {
  if (!raw || typeof raw !== 'object') {
    return { ...EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS, triggers: {} };
  }
  const rec = raw as Record<string, unknown>;
  const triggers: Partial<Record<WaylandPortalShortcutId, string>> = {};
  if (rec.triggers && typeof rec.triggers === 'object') {
    const rawTriggers = rec.triggers as Record<string, unknown>;
    if (typeof rawTriggers['voice-input'] === 'string' && rawTriggers['voice-input'].trim()) {
      triggers['voice-input'] = rawTriggers['voice-input'].trim();
    }
  }
  return {
    isWayland: rec.isWayland === true,
    portalAvailable: rec.portalAvailable === true,
    triggers,
  };
}

function recomputeEffective(): void {
  effective = getEffectiveAppShortcuts(overridesSnapshot, platform, voiceYieldCombos, linuxX11);
}

function readVoiceYieldCombos(): AppShortcutCombo[] {
  try {
    const shortcut = window.electronAPI?.voiceInput?.getDataSnapshot()?.settings?.shortcut;
    if (!shortcut) return [];
    const combo = voiceInputShortcutToAppShortcutCombo(shortcut);
    return combo ? [combo] : [];
  } catch {
    return [];
  }
}

function ensureInitialized(): void {
  if (initialized) return;
  initialized = true;
  const electronAPI = window.electronAPI;
  platform = electronAPI?.platform ?? platform;
  const api = electronAPI?.appShortcuts;
  if (api) {
    try {
      const state = api.getState();
      platform = state.platform;
      linuxX11 = state.linuxX11 === true;
      overridesSnapshot = normalizeAppShortcutOverrides(state.overrides, platform);
      globalFailures = readGlobalFailures(state.globalFailures);
      waylandGlobalShortcuts = readWaylandGlobalShortcuts(state.waylandGlobalShortcuts);
    } catch {
      overridesSnapshot = {};
    }
    api.onChanged((payload) => {
      overridesSnapshot = normalizeAppShortcutOverrides(payload?.overrides, platform);
      globalFailures = readGlobalFailures(payload?.globalFailures);
      if (payload && 'waylandGlobalShortcuts' in payload) {
        waylandGlobalShortcuts = readWaylandGlobalShortcuts(payload.waylandGlobalShortcuts);
      }
      recomputeEffective();
      listeners.forEach((cb) => cb());
    });
    voiceYieldCombos = readVoiceYieldCombos();
    try {
      window.electronAPI?.voiceInput?.onDataChanged(() => {
        voiceYieldCombos = readVoiceYieldCombos();
        recomputeEffective();
        listeners.forEach((cb) => cb());
      });
    } catch {
      // 语音订阅不可用时保持启动快照, 不影响其余快捷键。
    }
  } else if (!electronAPI?.platform && typeof navigator !== 'undefined' && !/Mac|iPhone|iPad/.test(navigator.platform)) {
    platform = 'win32';
  }
  recomputeEffective();
}

/** 某 id 当前生效的组合列表; 平台不可用返回空数组 (消费端据此不挂监听)。 */
export function getAppShortcutCombos(id: AppShortcutId): AppShortcutCombo[] {
  ensureInitialized();
  return effective.get(id) ?? [];
}

export function getAppShortcutOverrides(): AppShortcutOverrides {
  ensureInitialized();
  return { ...overridesSnapshot };
}

/** 当前生效组合未能注册到系统 (多为被其它应用占用) 的全局快捷键。 */
export function getAppShortcutGlobalFailures(): AppShortcutId[] {
  ensureInitialized();
  return [...globalFailures];
}

export function getAppShortcutLinuxX11(): boolean {
  ensureInitialized();
  return linuxX11;
}

export function getAppShortcutPlatform(): string {
  ensureInitialized();
  return platform;
}

/** Linux Wayland GlobalShortcuts portal 状态快照 (非 Wayland 恒为 isWayland=false)。 */
export function getWaylandGlobalShortcutsStatus(): WaylandGlobalShortcutsStatus {
  ensureInitialized();
  return {
    isWayland: waylandGlobalShortcuts.isWayland,
    portalAvailable: waylandGlobalShortcuts.portalAvailable,
    triggers: { ...waylandGlobalShortcuts.triggers },
  };
}

/** 订阅生效表变化 (改绑 / reset 后触发); 返回取消订阅函数。 */
export function subscribeAppShortcuts(listener: () => void): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Plugin defaults participate in the existing effective map and yield to user/Core keys. */
export function matchesPluginAppShortcut(event: KeyboardEvent, shortcut: string): boolean {
  ensureInitialized();
  const parts = shortcut.split('+').map(part => part.trim());
  const key = parts.pop();
  if (!key || !parts.length || parts.some(part => !['Mod', 'Meta', 'Ctrl', 'Alt', 'Shift'].includes(part))) return false;
  const combo = normalizeAppShortcutCombo({
    code: /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : /^\d$/.test(key) ? `Digit${key}` : key,
    meta: parts.includes('Meta') || parts.includes('Mod') && platform === 'darwin',
    ctrl: parts.includes('Ctrl') || parts.includes('Mod') && platform !== 'darwin',
    alt: parts.includes('Alt'), shift: parts.includes('Shift'),
  });
  if (!combo || !(combo.meta || combo.ctrl || combo.alt) ||
      !combo.shift && !combo.alt && ['KeyA', 'KeyC', 'KeyV', 'KeyX', 'KeyY', 'KeyZ'].includes(combo.code)) return false;
  if (APP_SHORTCUT_IDS.some(id => getAppShortcutCombos(id).some(current => appShortcutCombosEqual(current, combo))) ||
      voiceYieldCombos.some(current => appShortcutCombosEqual(current, combo))) return false;
  return matchesKeyboardEvent(event, combo);
}
