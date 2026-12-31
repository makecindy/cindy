import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useState } from 'react';
import { createElement, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

import {
  DEFAULT_FAMILY_ID,
  findFamilyByThemeId,
  resolveFamilyVariant,
  tryGetFamily,
} from '../themes/families';
import { onLocalThemesChange } from '../themes/local-themes';
import { prepareThemeSelection, presentTheme } from '../appearance/AppearancePresenter';
import { AppearanceMotionContext } from '../appearance/AppearanceMotionContext';
import {
  mountDesktopUserBubbleAppearance,
  syncDesktopUserBubblePreferenceFromStorage,
  USER_BUBBLE_STORAGE_KEY,
} from '../appearance/userBubblePreference';
import type { ThemeType } from '../themes/types';

export type Theme = 'system' | 'light' | 'dark';
type ThemeChoice = { theme?: Theme; familyId?: string };

interface ThemeContextValue {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  familyId: string;
  setFamily: (familyId: string) => void;
  setSelection: (choice: ThemeChoice, current?: () => boolean) => void | Promise<boolean>;
  fallbackFromType: ThemeType | null;
}

const STORAGE_KEY = 'theme';
const FAMILY_KEY = 'theme.familyId';
const LOGIN_FIRST_LAUNCH_KEY = 'login.firstLaunchLightShown';
const LEGACY_LIGHT_ID_KEY = 'theme.lightId';
const LEGACY_DARK_ID_KEY = 'theme.darkId';
const PREFERS_DARK_QUERY = '(prefers-color-scheme: dark)';

export function resolveIsDark(theme: Theme): boolean {
  if (theme === 'dark') return true;
  if (theme === 'light') return false;
  if (typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(PREFERS_DARK_QUERY).matches;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

export function getStoredTheme(): Theme {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'system') {
      return stored;
    }
  } catch {
  }
  return 'system';
}

export function needsSavedLocalThemes(): boolean {
  try {
    const family = localStorage.getItem(FAMILY_KEY);
    if (family) return !tryGetFamily(family);
    const legacy = localStorage.getItem(LEGACY_DARK_ID_KEY) || localStorage.getItem(LEGACY_LIGHT_ID_KEY);
    return Boolean(legacy && !findFamilyByThemeId(legacy));
  } catch {
    return false;
  }
}

function migrateLegacyThemeIds(): string | null {
  try {
    const darkLegacy = localStorage.getItem(LEGACY_DARK_ID_KEY);
    const darkFamily = findFamilyByThemeId(darkLegacy);
    if (darkFamily) return darkFamily.id;
    const lightLegacy = localStorage.getItem(LEGACY_LIGHT_ID_KEY);
    const lightFamily = findFamilyByThemeId(lightLegacy);
    if (lightFamily) return lightFamily.id;
  } catch {
  }
  return null;
}

export function getStoredFamilyId(): string {
  try {
    const stored = localStorage.getItem(FAMILY_KEY);
    if (stored) {
      if (tryGetFamily(stored)) return stored;
      return migrateLegacyThemeIds() ?? DEFAULT_FAMILY_ID;
    }
  } catch {
  }
  const migrated = migrateLegacyThemeIds();
  if (migrated) {
    try {
      localStorage.setItem(FAMILY_KEY, migrated);
    } catch {
    }
    return migrated;
  }
  return DEFAULT_FAMILY_ID;
}

function resolveActiveTheme(mode: Theme) {
  const isDark = resolveIsDark(mode);
  return resolveFamilyVariant(getStoredFamilyId(), isDark ? 'dark' : 'light');
}

function resolveSessionActiveTheme(mode: Theme) {
  return resolveActiveTheme(firstLaunchLightSession === true ? 'light' : mode);
}

function resolveSessionIsDark(mode: Theme): boolean {
  return resolveSessionActiveTheme(mode).theme.type === 'dark';
}

function systemModeFollowsSystem(familyId: string): boolean {
  const family = tryGetFamily(familyId);
  return Boolean(family?.light && family?.dark);
}

function disableTransitionsTemporarily(): void {
  const style = document.createElement('style');
  style.appendChild(document.createTextNode('*,*::before,*::after{transition:none !important}'));
  document.head.appendChild(style);
  // eslint-disable-next-line @typescript-eslint/no-unused-expressions
  window.getComputedStyle(document.body).opacity;
  requestAnimationFrame(() => {
    style.remove();
  });
}

export function applyThemeClass(theme: Theme, force = false, prepare = true): void {
  const root = document.documentElement;
  const wasDark = root.classList.contains('dark');
  const { theme: nextTheme } = resolveSessionActiveTheme(theme);
  const nextDark = nextTheme.type === 'dark';

  if (!force && nextDark === wasDark && root.dataset.theme === nextTheme.id) {
    return;
  }

  if (nextDark !== wasDark) {
    disableTransitionsTemporarily();
  }

  presentTheme(nextTheme, true, prepare);
}

export function followLocalThemeChanges(): () => void {
  return onLocalThemesChange(() => applyThemeClass(getStoredTheme(), true));
}

export function followSystemThemeChanges(): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const mediaQuery = window.matchMedia(PREFERS_DARK_QUERY);
  const onChange = () => {
    if (getStoredTheme() === 'system' && !loginFirstLaunchLightActive()) {
      applyThemeClass('system');
    }
  };
  mediaQuery.addEventListener('change', onChange);
  return () => mediaQuery.removeEventListener('change', onChange);
}

export function followThemeSelectionChanges(onChange?: (choice: ThemeChoice) => void): () => void {
  const disposeUserBubble = mountDesktopUserBubbleAppearance({ listenStorage: false });
  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_KEY) {
      const next = e.newValue;
      if (next === 'light' || next === 'dark' || next === 'system') {
        onChange?.({ theme: next });
        applyThemeClass(next);
      }
    } else if (e.key === FAMILY_KEY) {
      const next = e.newValue;
      if (next && tryGetFamily(next)) {
        onChange?.({ familyId: next });
        applyThemeClass(getStoredTheme());
      }
    } else if (e.key === USER_BUBBLE_STORAGE_KEY || e.key === null) {
      syncDesktopUserBubblePreferenceFromStorage();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener('storage', onStorage);
    disposeUserBubble();
  };
}

export function getInitialThemeVariant() {
  return resolveActiveTheme(initLoginFirstLaunchLightGate() ? 'light' : getStoredTheme());
}

let firstLaunchLightSession: boolean | null = null;

export function decideLoginFirstLaunchLight(input: {
  hasShownMarker: boolean;
  rendererStorageEmpty: boolean;
  mainHasPersistedSession: boolean;
}): boolean {
  if (input.hasShownMarker) return false;
  return input.rendererStorageEmpty && !input.mainHasPersistedSession;
}

function mainProcessHasPersistedSession(): boolean {
  try {
    return window.electronAPI?.authHasPersistedSessionHintSync?.() === true;
  } catch {
    return false;
  }
}

function initLoginFirstLaunchLightGate(): boolean {
  if (firstLaunchLightSession !== null) return firstLaunchLightSession;
  try {
    const attachedMode = window.electronAPI?.theme?.attachedMode;
    if (attachedMode && localStorage.getItem(STORAGE_KEY) === null) {
      localStorage.setItem(STORAGE_KEY, attachedMode);
    }
    const hasShownMarker = localStorage.getItem(LOGIN_FIRST_LAUNCH_KEY) !== null;
    firstLaunchLightSession = decideLoginFirstLaunchLight({
      hasShownMarker,
      rendererStorageEmpty: localStorage.length === 0,
      mainHasPersistedSession: mainProcessHasPersistedSession(),
    });
    if (!hasShownMarker) {
      localStorage.setItem(LOGIN_FIRST_LAUNCH_KEY, String(Date.now()));
    }
  } catch {
    firstLaunchLightSession = false;
  }
  return firstLaunchLightSession;
}

export function loginFirstLaunchLightActive(): boolean {
  return firstLaunchLightSession === true;
}

export function endLoginFirstLaunchLightGate(): void {
  if (firstLaunchLightSession !== true) return;
  firstLaunchLightSession = false;
  const mode = getStoredTheme();
  const familyId = getStoredFamilyId();
  applyThemeClass(mode, true);
  window.electronAPI?.theme?.applyVibrancy?.(
    familyId,
    resolveSessionIsDark(mode),
    mode,
    systemModeFollowsSystem(familyId),
    document.documentElement.dataset.wallpaperActive === 'true',
    document.documentElement.dataset.desktopBackground === 'true'
      ? Number(document.documentElement.dataset.desktopBlur ?? 0) : null,
  );
}

export function __resetLoginFirstLaunchLightGateForTest(): void {
  firstLaunchLightSession = null;
}

export function ThemeProvider({
  children,
  syncWindowVibrancy = true,
}: {
  children: ReactNode;
  syncWindowVibrancy?: boolean;
}) {
  const [theme, setThemeState] = useState<Theme>(getStoredTheme);
  const [familyId, setFamilyIdState] = useState<string>(getStoredFamilyId);
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(() =>
    typeof window === 'undefined' || typeof window.matchMedia !== 'function'
      ? false
      : window.matchMedia(PREFERS_DARK_QUERY).matches,
  );
  const [localThemeRev, bumpLocalThemeRev] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onLocalThemesChange(() => {
    let rawFamily: string | null = null;
    try { rawFamily = localStorage.getItem(FAMILY_KEY); } catch { }
    if (rawFamily && !tryGetFamily(rawFamily)) {
      const fallback = DEFAULT_FAMILY_ID;
      setFamilyIdState(fallback);
      try { localStorage.setItem(FAMILY_KEY, fallback); } catch { }
    } else if (rawFamily) {
      setFamilyIdState(rawFamily);
    }
    bumpLocalThemeRev();
    applyThemeClass(getStoredTheme(), true);
  }), []);

  const setSelection = useCallback((choice: ThemeChoice, current?: () => boolean) => {
    if (choice.familyId !== undefined && !tryGetFamily(choice.familyId)) return;
    const commit = (prepare = true) => {
      if (choice.theme !== undefined) {
        setThemeState(choice.theme);
        try { localStorage.setItem(STORAGE_KEY, choice.theme); } catch { }
        applyThemeClass(choice.theme, false, prepare);
      }
      if (choice.familyId !== undefined) {
        setFamilyIdState(choice.familyId);
        try { localStorage.setItem(FAMILY_KEY, choice.familyId); } catch { }
        applyThemeClass(choice.theme ?? theme, true, prepare);
      }
    };
    const mode = firstLaunchLightSession === true ? 'light' : choice.theme ?? theme;
    const variant = resolveFamilyVariant(choice.familyId ?? getStoredFamilyId(), resolveIsDark(mode) ? 'dark' : 'light').theme;
    const pending = prepareThemeSelection(variant, () => flushSync(() => commit(false)), current);
    if (pending) return pending;
    commit();
  }, [theme]);
  const setTheme = useCallback((next: Theme) => setSelection({ theme: next }), [setSelection]);
  const setFamily = useCallback((next: string) => setSelection({ familyId: next }), [setSelection]);

  useEffect(() => {
    applyThemeClass(theme);
  }, [theme]);

  useEffect(() => {
    window.electronAPI?.setUpdateRelaunchTheme?.(
      document.documentElement.classList.contains('dark') ? 'dark' : 'light',
    );
  }, [familyId, systemPrefersDark, theme]);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mediaQuery = window.matchMedia(PREFERS_DARK_QUERY);
    const handleChange = () => {
      setSystemPrefersDark(mediaQuery.matches);
      if (theme === 'system') {
        applyThemeClass('system');
      }
    };
    mediaQuery.addEventListener('change', handleChange);
    return () => {
      mediaQuery.removeEventListener('change', handleChange);
    };
  }, [theme]);

  useEffect(() => followThemeSelectionChanges(choice => {
    if (choice.theme !== undefined) setThemeState(choice.theme);
    if (choice.familyId !== undefined) setFamilyIdState(choice.familyId);
  }), []);

  useEffect(() => {
    if (!syncWindowVibrancy) return;
    const root = document.documentElement;
    let lastState: string | undefined;
    const sync = () => {
      const covered = root.dataset.wallpaperActive === 'true';
      const desktopBlur = root.dataset.desktopBackground === 'true'
        ? Number(root.dataset.desktopBlur ?? 0) : null;
      const state = `${covered}:${desktopBlur}`;
      if (state === lastState) return;
      lastState = state;
      window.electronAPI?.theme?.applyVibrancy?.(
        familyId,
        resolveSessionIsDark(theme),
        theme,
        systemModeFollowsSystem(familyId),
        covered,
        desktopBlur,
      );
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['data-wallpaper-active', 'data-desktop-background', 'data-desktop-blur'] });
    return () => observer.disconnect();
  }, [familyId, localThemeRev, syncWindowVibrancy, theme, systemPrefersDark]);

  const fallbackFromType = useMemo<ThemeType | null>(() => {
    void localThemeRev;
    const family = tryGetFamily(familyId);
    if (!family) return null;
    const isDarkRequested = theme === 'dark' || (theme === 'system' && systemPrefersDark);
    const requestedType: ThemeType = isDarkRequested ? 'dark' : 'light';
    return family[requestedType] === null ? requestedType : null;
  }, [familyId, theme, systemPrefersDark, localThemeRev]);

  const packageActive = useMemo(() => {
    void localThemeRev;
    const active = resolveSessionActiveTheme(theme).theme;
    return !!(active.packageSha256 && active.appearance);
  }, [familyId, theme, systemPrefersDark, localThemeRev]);
  const [appearanceReduced, setAppearanceReduced] = useState(false);
  useEffect(() => {
    if (!packageActive) { setAppearanceReduced(false); return; }
    const bridge = window.electronAPI?.appearanceSettings;
    setAppearanceReduced(bridge?.getSync?.()?.motion === 0);
    return bridge?.onChanged?.(settings => setAppearanceReduced(settings.motion === 0));
  }, [packageActive]);

  return createElement(
    AppearanceMotionContext.Provider,
    { value: appearanceReduced },
    createElement(
      ThemeContext.Provider,
      {
        value: {
          theme,
          setTheme,
          familyId,
          setFamily,
          setSelection,
          fallbackFromType,
        },
      },
      children,
    ),
  );
}

export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  if (context === undefined) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return context;
}
