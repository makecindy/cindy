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
} from '../../shared/appShortcuts';
import {
  EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS,
  isWaylandPortalUnavailableReason,
  type WaylandGlobalShortcutsStatus,
  type WaylandPortalShortcutId,
  type WaylandPortalUnavailableReason,
} from '../../shared/waylandGlobalShortcuts';
import { voiceInputShortcutToAppShortcutCombo } from '../voice-input/appShortcutConflict';

let platform = 'darwin';
let linuxX11 = false;
let effective = new Map<AppShortcutId, AppShortcutCombo[]>();
let overridesSnapshot: AppShortcutOverrides = {};
let voiceYieldCombos: AppShortcutCombo[] = [];
let globalFailures: AppShortcutId[] = [];
let waylandGlobalShortcuts: WaylandGlobalShortcutsStatus = {
  ...EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS,
  triggers: {},
  boundShortcuts: {},
};
const listeners = new Set<() => void>();
let initialized = false;

function readGlobalFailures(raw: unknown): AppShortcutId[] {
  return Array.isArray(raw) ? raw.filter(isAppShortcutId) : [];
}

function readWaylandGlobalShortcuts(raw: unknown): WaylandGlobalShortcutsStatus {
  if (!raw || typeof raw !== 'object') {
    return { ...EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS, triggers: {}, boundShortcuts: {} };
  }
  const rec = raw as Record<string, unknown>;
  const triggers: Partial<Record<WaylandPortalShortcutId, string>> = {};
  if (rec.triggers && typeof rec.triggers === 'object') {
    const rawTriggers = rec.triggers as Record<string, unknown>;
    if (typeof rawTriggers['voice-input'] === 'string' && rawTriggers['voice-input'].trim()) {
      triggers['voice-input'] = rawTriggers['voice-input'].trim();
    }
  }
  const boundShortcuts: Partial<Record<WaylandPortalShortcutId, boolean>> = {};
  if (rec.boundShortcuts && typeof rec.boundShortcuts === 'object') {
    const rawBound = rec.boundShortcuts as Record<string, unknown>;
    if (rawBound['voice-input'] === true) {
      boundShortcuts['voice-input'] = true;
    }
  }
  if (triggers['voice-input']) {
    boundShortcuts['voice-input'] = true;
  }
  const unavailableReason: WaylandPortalUnavailableReason | undefined =
    isWaylandPortalUnavailableReason(rec.unavailableReason)
      ? rec.unavailableReason
      : undefined;
  const isHyprland = typeof rec.isHyprland === 'boolean' ? rec.isHyprland : undefined;
  const appId = typeof rec.appId === 'string' && rec.appId.trim() ? rec.appId.trim() : undefined;
  return {
    isWayland: rec.isWayland === true,
    portalAvailable: rec.portalAvailable === true,
    triggers,
    boundShortcuts,
    ...(unavailableReason ? { unavailableReason } : {}),
    ...(isHyprland !== undefined ? { isHyprland } : {}),
    ...(appId ? { appId } : {}),
  };
}

function recomputeEffective(): void {
  effective = getEffectiveAppShortcuts(overridesSnapshot, platform, voiceYieldCombos, linuxX11, window.electronAPI?.osRelease);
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
    const refreshVoiceYieldCombos = () => {
      voiceYieldCombos = readVoiceYieldCombos();
      recomputeEffective();
      listeners.forEach((cb) => cb());
    };
    window.electronAPI?.onAuthStateChange?.(refreshVoiceYieldCombos);
    try {
      window.electronAPI?.voiceInput?.onDataChanged(refreshVoiceYieldCombos);
    } catch {
    }
  } else if (!electronAPI?.platform && typeof navigator !== 'undefined' && !/Mac|iPhone|iPad/.test(navigator.platform)) {
    platform = 'win32';
  }
  recomputeEffective();
}

export function getAppShortcutCombos(id: AppShortcutId): AppShortcutCombo[] {
  ensureInitialized();
  return effective.get(id) ?? [];
}

export function getAppShortcutOverrides(): AppShortcutOverrides {
  ensureInitialized();
  return { ...overridesSnapshot };
}

export function getVoiceShortcutCombos(): readonly AppShortcutCombo[] {
  ensureInitialized();
  return voiceYieldCombos;
}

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

export function getWaylandGlobalShortcutsStatus(): WaylandGlobalShortcutsStatus {
  ensureInitialized();
  return {
    isWayland: waylandGlobalShortcuts.isWayland,
    portalAvailable: waylandGlobalShortcuts.portalAvailable,
    triggers: { ...waylandGlobalShortcuts.triggers },
    boundShortcuts: { ...(waylandGlobalShortcuts.boundShortcuts ?? {}) },
    ...(waylandGlobalShortcuts.unavailableReason
      ? { unavailableReason: waylandGlobalShortcuts.unavailableReason }
      : {}),
    ...(waylandGlobalShortcuts.isHyprland !== undefined
      ? { isHyprland: waylandGlobalShortcuts.isHyprland }
      : {}),
    ...(waylandGlobalShortcuts.appId ? { appId: waylandGlobalShortcuts.appId } : {}),
  };
}

export function subscribeAppShortcuts(listener: () => void): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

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
  for (const combos of effective.values()) {
    if (combos.some(current => appShortcutCombosEqual(current, combo))) return false;
  }
  if (voiceYieldCombos.some(current => appShortcutCombosEqual(current, combo))) return false;
  return matchesKeyboardEvent(event, combo);
}
