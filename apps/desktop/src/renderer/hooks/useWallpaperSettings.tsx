import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import {
  DEFAULT_APPEARANCE_SETTINGS,
  clampAppearanceWallpaperVisibility,
  clampAppearanceWallpaperBlur,
  clampAppearanceWallpaperParallaxIntensity,
  normalizeAppearanceSettings,
  type AppearanceSettings,
  type WallpaperId,
  type WallpaperMotion,
  normalizeCustomWallpaperUrl,
  isCustomWallpaperAnimated,
  isCustomWallpaperParallax,
  getBackgroundVisibility,
} from '@/../shared/appearanceSettings';
import {
  applyCompanionWallpaperPatch,
  hasCompanionWallpaperOverride,
  normalizeCompanionWallpapers,
  resolveEffectiveWallpaper,
  type CompanionWallpaperMap,
  type CompanionWallpaperPatch,
  type CompanionWallpaperSettings,
} from '@/../shared/companionWallpapers';

import {
  getBuiltinWallpaperBackground,
  hasBuiltinParallaxWallpaper,
  isSceneWallpaper,
} from '@/lib/wallpaper';
import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';
import { WallpaperVideo } from '@/components/layout/WallpaperVideo';
import { WallpaperParallax } from '@/components/layout/WallpaperParallax';
import { useWallpaperAsset } from './useWallpaperAsset';
import { useWallpaperBackground } from './useWallpaperBackground';
import { useReducedMotion } from './useReducedMotion';
import { AppearanceMotionContext } from '../appearance/AppearanceMotionContext';
import type { DownloadRetryReason } from '@/../shared/downloadProgress';

export interface WallpaperSettings {
  singleWallpaperUrlDuringPlaylist?: string;
  customizedKeys?: readonly string[];
  motion?: number;
  wallpaperId: WallpaperId;
  wallpaperOverlay: number;
  wallpaperVisibility?: number | null;
  desktopVisibility?: number | null;
  wallpaperBlur?: number | null;
  wallpaperMotion: WallpaperMotion;
  wallpaperParallaxIntensity?: number | null;
  customWallpaperUrl?: string;
  customWallpaperFallbackUrl?: string;
}

export interface WallpaperSettingsContextValue extends WallpaperSettings {
  playbackFailed: boolean;
  downloadPending: boolean;
  downloadFailed: boolean;
  downloadProgress: number;
  downloadRetryReason?: DownloadRetryReason;
  retryDownload: () => void;
  visibility: number;
  lastBlur: number;
  parallaxIntensity: number;
  setWallpaper: (id: WallpaperId) => void;
  setVisibility: (value: number) => void;
  previewVisibility: (value: number | null) => void;
  setBlur: (value: number) => void;
  previewBlur: (value: number | null) => void;
  setParallaxIntensity: (value: number) => void;
  previewParallaxIntensity: (value: number | null) => void;
  setMotion: (value: WallpaperMotion) => void;
  resetWallpaper: () => void;
}

export interface CompanionWallpaperControllerValue extends WallpaperSettingsContextValue {
  isFollowingApp: boolean;
  appWallpaperId: WallpaperId;
  appCustomWallpaperUrl?: string;
  followApp: () => void;
  importWallpaper: () => Promise<boolean>;
  removeWallpaper: () => Promise<void>;
}

interface CompanionWallpaperActionsContextValue {
  setRouteCompanionKey: (key: string | null) => void;
  setPreviewCompanionKey: (key: string | null) => void;
  patchCompanion: (key: string, patch: CompanionWallpaperPatch, reset?: boolean) => void;
  previewCompanionVisibility: (key: string, value: number | null) => void;
  previewCompanionBlur: (key: string, value: number | null) => void;
  previewCompanionParallaxIntensity: (key: string, value: number | null) => void;
  importCompanionWallpaper: (key: string) => Promise<boolean>;
  removeCompanionWallpaper: (key: string) => Promise<void>;
}

interface CompanionWallpaperRuntimeContextValue {
  appSettings: WallpaperSettings;
  companionWallpapers: CompanionWallpaperMap;
  activeCompanionKey: string | null;
  isDark: boolean;
  blurPreview: number | null;
  visibilityPreview: number | null;
  parallaxIntensityPreview: number | null;
  lastBlur: number;
  playbackFailed: boolean;
  downloadPending: boolean;
  downloadFailed: boolean;
  downloadProgress: number;
  downloadRetryReason?: DownloadRetryReason;
  retryDownload: () => void;
}

const WallpaperSettingsContext = createContext<WallpaperSettingsContextValue | undefined>(
  undefined,
);

const CompanionWallpaperActionsContext =
  createContext<CompanionWallpaperActionsContextValue | undefined>(undefined);

const CompanionWallpaperRuntimeContext =
  createContext<CompanionWallpaperRuntimeContextValue | undefined>(undefined);

function getBridge(): typeof window.electronAPI.appearanceSettings | null {
  return window.electronAPI?.appearanceSettings ?? null;
}

function getCompanionBridge(): NonNullable<typeof window.electronAPI.companionWallpapers> | null {
  return window.electronAPI?.companionWallpapers ?? null;
}

function getInitialWallpaperSettings(): WallpaperSettings {
  const settings = normalizeAppearanceSettings(
    getBridge()?.getSync?.() ?? DEFAULT_APPEARANCE_SETTINGS,
  );
  return pickWallpaperSettings(settings);
}

function getInitialCompanionWallpapers(): CompanionWallpaperMap {
  return normalizeCompanionWallpapers(getCompanionBridge()?.getSync?.());
}

function pickWallpaperSettings(settings: AppearanceSettings): WallpaperSettings {
  return {
    ...(settings.singleWallpaperUrlDuringPlaylist !== undefined ? { singleWallpaperUrlDuringPlaylist: settings.singleWallpaperUrlDuringPlaylist } : {}),
    ...(settings.customizedKeys ? { customizedKeys: settings.customizedKeys } : {}),
    ...(settings.motion !== 1 ? { motion: settings.motion } : {}),
    wallpaperId: settings.wallpaperId,
    wallpaperOverlay: settings.wallpaperOverlay,
    wallpaperVisibility: settings.wallpaperVisibility,
    desktopVisibility: settings.desktopVisibility,
    wallpaperBlur: settings.wallpaperBlur,
    wallpaperMotion: settings.wallpaperMotion,
    wallpaperParallaxIntensity: settings.wallpaperParallaxIntensity,
    customWallpaperUrl: settings.customWallpaperUrl,
    customWallpaperFallbackUrl: settings.customWallpaperFallbackUrl,
  };
}

function applyPendingCompanionPatches(
  base: CompanionWallpaperMap,
  pending: ReadonlyArray<{ key: string; patch: CompanionWallpaperPatch }>,
): CompanionWallpaperMap {
  if (!pending.length) return base;
  const next: CompanionWallpaperMap = { ...base };
  for (const item of pending) {
    const updated = applyCompanionWallpaperPatch(next[item.key], item.patch);
    if (updated) next[item.key] = updated;
    else delete next[item.key];
  }
  return next;
}

function companionEntryToWallpaperSettings(
  entry?: CompanionWallpaperSettings | null,
): WallpaperSettings {
  return {
    wallpaperId: entry?.wallpaperId ?? 'none',
    wallpaperOverlay: entry?.wallpaperOverlay ?? DEFAULT_APPEARANCE_SETTINGS.wallpaperOverlay,
    wallpaperVisibility: entry?.wallpaperVisibility ?? null,
    desktopVisibility: entry?.desktopVisibility ?? null,
    wallpaperBlur: entry?.wallpaperBlur ?? null,
    wallpaperMotion: entry?.wallpaperMotion ?? DEFAULT_APPEARANCE_SETTINGS.wallpaperMotion,
    wallpaperParallaxIntensity: entry?.wallpaperParallaxIntensity ?? null,
    customWallpaperUrl: entry?.customWallpaperUrl ?? '',
  };
}

export function WallpaperSettingsProvider({
  children,
  desktopBackground = true,
  onAppearanceChange,
}: {
  children: ReactNode;
  desktopBackground?: boolean;
  onAppearanceChange?: (settings: AppearanceSettings) => void;
}) {
  const [settings, setSettings] = useState<WallpaperSettings>(getInitialWallpaperSettings);
  const [companionWallpapers, setCompanionWallpapers] = useState<CompanionWallpaperMap>(
    getInitialCompanionWallpapers,
  );
  const [routeCompanionKey, setRouteCompanionKey] = useState<string | null>(null);
  const [previewCompanionKey, setPreviewCompanionKey] = useState<string | null>(null);
  const activeCompanionKey = previewCompanionKey ?? routeCompanionKey;

  const [blurPreview, setBlurPreview] = useState<number | null>(null);
  const [visibilityPreview, setVisibilityPreview] = useState<number | null>(null);
  const [parallaxIntensityPreview, setParallaxIntensityPreview] = useState<number | null>(null);
  const [failedUrl, setFailedUrl] = useState('');

  useEffect(() => {
    setBlurPreview(null);
    setVisibilityPreview(null);
    setParallaxIntensityPreview(null);
  }, [activeCompanionKey]);

  const activeCompanionEntry = activeCompanionKey
    ? companionWallpapers[activeCompanionKey]
    : undefined;
  const effectiveSettings = useMemo(
    () => resolveEffectiveWallpaper(settings, activeCompanionEntry),
    [settings, activeCompanionEntry],
  );
  const effectiveSettingsRef = useRef(effectiveSettings);
  effectiveSettingsRef.current = effectiveSettings;

  const lastBlurRef = useRef(10);
  if (effectiveSettings.wallpaperBlur) lastBlurRef.current = effectiveSettings.wallpaperBlur;
  const onPlaybackFailure = useCallback(
    () => setFailedUrl(effectiveSettingsRef.current.customWallpaperUrl ?? ''),
    [],
  );
  const onPlaybackReady = useCallback(() => setFailedUrl(''), []);
  const isDark = useIsDarkMode();
  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;
  const effectiveVisibility = visibilityPreview ?? getBackgroundVisibility(effectiveSettings, isDark);
  const reducedMotion = useReducedMotion() || effectiveSettings.motion === 0;
  const imageAsset = useWallpaperAsset(
    effectiveSettings.wallpaperId,
    'image',
    effectiveVisibility > 0,
  );
  const videoAsset = useWallpaperAsset(
    effectiveSettings.wallpaperId,
    'video',
    effectiveVisibility > 0 &&
      effectiveSettings.wallpaperMotion === 'dynamic' &&
      isSceneWallpaper(effectiveSettings.wallpaperId) &&
      !reducedMotion,
  );
  const builtinParallaxActive =
    effectiveVisibility > 0 &&
    effectiveSettings.wallpaperId !== 'none' &&
    effectiveSettings.wallpaperId !== 'custom' &&
    hasBuiltinParallaxWallpaper(effectiveSettings.wallpaperId) &&
    (effectiveSettings.wallpaperMotion === 'parallax' ||
      (effectiveSettings.wallpaperMotion === 'dynamic' &&
        !isSceneWallpaper(effectiveSettings.wallpaperId)));
  const parallaxAsset = useWallpaperAsset(
    effectiveSettings.wallpaperId,
    'parallax',
    builtinParallaxActive && !reducedMotion,
  );
  const downloadPending = imageAsset.loading || videoAsset.loading || parallaxAsset.loading;
  const downloadFailed = imageAsset.failed || videoAsset.failed || parallaxAsset.failed;
  const downloadBytes = imageAsset.total + videoAsset.total + parallaxAsset.total;
  const downloadProgress =
    downloadBytes > 0
      ? (imageAsset.loaded + videoAsset.loaded + parallaxAsset.loaded) / downloadBytes
      : 0;
  const downloadRetryReason =
    imageAsset.retryReason ?? videoAsset.retryReason ?? parallaxAsset.retryReason;
  const retryDownload = useCallback(() => {
    imageAsset.retry();
    videoAsset.retry();
    parallaxAsset.retry();
  }, [imageAsset.retry, videoAsset.retry, parallaxAsset.retry]);
  const customUrl = normalizeCustomWallpaperUrl(effectiveSettings.customWallpaperUrl);
  const customAnimated = isCustomWallpaperAnimated(customUrl);
  const customParallax = isCustomWallpaperParallax(customUrl);
  const background =
    effectiveSettings.wallpaperId === 'custom'
      ? customUrl
        ? customAnimated
          ? effectiveSettings.customWallpaperFallbackUrl
            ? `url("${normalizeCustomWallpaperUrl(effectiveSettings.customWallpaperFallbackUrl)}")`
            : 'none'
          : `url("${customUrl}")`
        : undefined
      : imageAsset.url
        ? `url("${imageAsset.url}")`
        : getBuiltinWallpaperBackground(effectiveSettings.wallpaperId);
  useWallpaperBackground({
    background,
    desktopBackground:
      desktopBackground && effectiveSettings.wallpaperId === 'none' && effectiveVisibility > 0,
    visibility: effectiveVisibility,
    blur: blurPreview ?? effectiveSettings.wallpaperBlur ?? 0,
    reducedMotion,
    decodeUrl:
      effectiveSettings.wallpaperId === 'custom' && !customAnimated
        ? customUrl || undefined
        : undefined,
  });

  const settingsRef = useRef(settings);
  const confirmedRef = useRef(settings);
  const pendingRef = useRef<Array<{ id: number; patch: Partial<WallpaperSettings> }>>([]);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const requestIdRef = useRef(0);

  useEffect(() => {
    const bridge = getBridge();
    if (!bridge?.onChanged) return;
    let disposed = false;
    let revision = 0;
    const apply = (next: AppearanceSettings) => {
      const normalized = normalizeAppearanceSettings(next);
      onAppearanceChange?.(normalized);
      const confirmed = pickWallpaperSettings(normalized);
      confirmedRef.current = confirmed;
      const optimistic = pendingRef.current.reduce(
        (current, pending) => ({ ...current, ...pending.patch }),
        confirmed,
      );
      settingsRef.current = optimistic;
      setSettings(optimistic);
    };
    const unsubscribe = bridge.onChanged((next) => {
      revision++;
      apply(next);
    });
    const refresh = () => {
      const request = ++revision;
      void bridge
        .get?.()
        .then((state) => {
          if (
            !disposed &&
            revision === request &&
            state &&
            typeof state === 'object' &&
            'value' in state
          ) {
            apply(normalizeAppearanceSettings(state.value));
          }
        })
        .catch(() => undefined);
    };
    refresh();
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [onAppearanceChange]);

  const companionMapRef = useRef(companionWallpapers);
  const confirmedCompanionRef = useRef(companionWallpapers);
  const pendingCompanionRef = useRef<
    Array<{ id: number; key: string; patch: CompanionWallpaperPatch }>
  >([]);
  const companionQueueRef = useRef<Promise<void>>(Promise.resolve());
  const companionRequestIdRef = useRef(0);
  const activeCompanionKeyRef = useRef(activeCompanionKey);
  activeCompanionKeyRef.current = activeCompanionKey;

  useEffect(() => {
    const bridge = getCompanionBridge();
    if (!bridge?.onChanged) return;
    let disposed = false;
    let revision = 0;
    const apply = (next: CompanionWallpaperMap) => {
      const confirmed = normalizeCompanionWallpapers(next);
      confirmedCompanionRef.current = confirmed;
      const optimistic = applyPendingCompanionPatches(confirmed, pendingCompanionRef.current);
      companionMapRef.current = optimistic;
      setCompanionWallpapers(optimistic);
    };
    const unsubscribe = bridge.onChanged((next) => {
      revision++;
      apply(next);
    });
    const request = ++revision;
    void bridge
      .get?.()
      .then((map) => {
        if (!disposed && revision === request && map && typeof map === 'object') {
          apply(map);
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  const patch = useCallback((next: Partial<WallpaperSettings>, resetFields?: string[]) => {
    const merged = { ...settingsRef.current, ...next };
    settingsRef.current = merged;
    setSettings(merged);
    const bridge = getBridge();
    if (!bridge) return;

    const id = ++requestIdRef.current;
    pendingRef.current.push({ id, patch: next });
    queueRef.current = queueRef.current
      .catch(() => undefined)
      .then(async () => {
        try {
          const result = resetFields
            ? await bridge.resetFields!(resetFields)
            : await bridge.setPatch(next);
          pendingRef.current = pendingRef.current.filter((pending) => pending.id !== id);
          if (resetFields && result) {
            confirmedRef.current = pickWallpaperSettings(normalizeAppearanceSettings(result));
            const optimistic = pendingRef.current.reduce(
              (current, pending) => ({ ...current, ...pending.patch }),
              confirmedRef.current,
            );
            settingsRef.current = optimistic;
            setSettings(optimistic);
          }
        } catch {
          pendingRef.current = pendingRef.current.filter((pending) => pending.id !== id);
          const optimistic = pendingRef.current.reduce(
            (current, pending) => ({ ...current, ...pending.patch }),
            confirmedRef.current,
          );
          settingsRef.current = optimistic;
          setSettings(optimistic);
        }
      });
  }, []);

  const patchCompanion = useCallback(
    (key: string, nextPatch: CompanionWallpaperPatch, reset = false) => {
      const optimisticMap = applyPendingCompanionPatches(companionMapRef.current, [
        { key, patch: nextPatch },
      ]);
      companionMapRef.current = optimisticMap;
      setCompanionWallpapers(optimisticMap);
      const bridge = getCompanionBridge();
      if (!bridge) {
        confirmedCompanionRef.current = optimisticMap;
        return;
      }

      const id = ++companionRequestIdRef.current;
      pendingCompanionRef.current.push({ id, key, patch: nextPatch });
      companionQueueRef.current = companionQueueRef.current
        .catch(() => undefined)
        .then(async () => {
          try {
            const result = reset
              ? await bridge.reset(key)
              : await bridge.setPatch(key, nextPatch);
            pendingCompanionRef.current = pendingCompanionRef.current.filter(
              (pending) => pending.id !== id,
            );
            if (result && typeof result === 'object') {
              confirmedCompanionRef.current = normalizeCompanionWallpapers(result);
              const merged = applyPendingCompanionPatches(
                confirmedCompanionRef.current,
                pendingCompanionRef.current,
              );
              companionMapRef.current = merged;
              setCompanionWallpapers(merged);
            }
          } catch {
            pendingCompanionRef.current = pendingCompanionRef.current.filter(
              (pending) => pending.id !== id,
            );
            const rolledBack = applyPendingCompanionPatches(
              confirmedCompanionRef.current,
              pendingCompanionRef.current,
            );
            companionMapRef.current = rolledBack;
            setCompanionWallpapers(rolledBack);
          }
        });
    },
    [],
  );

  const importCompanionWallpaper = useCallback(async (key: string): Promise<boolean> => {
    const bridge = getCompanionBridge();
    if (!bridge?.importWallpaper) return false;
    const result = await bridge.importWallpaper(key);
    if (!result) return false;
    confirmedCompanionRef.current = normalizeCompanionWallpapers(result);
    const merged = applyPendingCompanionPatches(
      confirmedCompanionRef.current,
      pendingCompanionRef.current,
    );
    companionMapRef.current = merged;
    setCompanionWallpapers(merged);
    return true;
  }, []);

  const removeCompanionWallpaper = useCallback(async (key: string): Promise<void> => {
    const bridge = getCompanionBridge();
    if (!bridge?.removeWallpaper) {
      const existing = companionMapRef.current[key];
      if (!existing) return;
      const { customWallpaperUrl: _removed, ...rest } = existing;
      void _removed;
      const nextMap: CompanionWallpaperMap = { ...companionMapRef.current };
      if (rest.wallpaperId && rest.wallpaperId !== 'custom') nextMap[key] = rest;
      else delete nextMap[key];
      confirmedCompanionRef.current = nextMap;
      companionMapRef.current = nextMap;
      setCompanionWallpapers(nextMap);
      return;
    }
    const result = await bridge.removeWallpaper(key);
    if (result && typeof result === 'object') {
      confirmedCompanionRef.current = normalizeCompanionWallpapers(result);
      const merged = applyPendingCompanionPatches(
        confirmedCompanionRef.current,
        pendingCompanionRef.current,
      );
      companionMapRef.current = merged;
      setCompanionWallpapers(merged);
    }
  }, []);

  const setWallpaper = useCallback(
    (wallpaperId: WallpaperId) => {
      setVisibilityPreview(null);
      patch({ wallpaperId });
    },
    [patch],
  );
  const setVisibility = useCallback(
    (value: number) => {
      setVisibilityPreview(null);
      const key =
        settingsRef.current.wallpaperId === 'none' ? 'desktopVisibility' : 'wallpaperVisibility';
      patch({ [key]: clampAppearanceWallpaperVisibility(value) });
    },
    [patch],
  );
  const previewVisibility = useCallback((value: number | null) => {
    const next = value === null ? null : clampAppearanceWallpaperVisibility(value);
    setVisibilityPreview(
      next === getBackgroundVisibility(settingsRef.current, isDarkRef.current) ? null : next,
    );
  }, []);
  const setMotion = useCallback(
    (value: WallpaperMotion) => patch({ wallpaperMotion: value }),
    [patch],
  );
  const setBlur = useCallback(
    (value: number) => {
      setBlurPreview(null);
      patch({ wallpaperBlur: clampAppearanceWallpaperBlur(value) });
    },
    [patch],
  );
  const previewBlur = useCallback((value: number | null) => {
    const blur = value === null ? null : clampAppearanceWallpaperBlur(value);
    setBlurPreview(blur === (settingsRef.current.wallpaperBlur ?? 0) ? null : blur);
  }, []);
  const setParallaxIntensity = useCallback(
    (value: number) => {
      setParallaxIntensityPreview(null);
      patch({ wallpaperParallaxIntensity: clampAppearanceWallpaperParallaxIntensity(value) });
    },
    [patch],
  );
  const previewParallaxIntensity = useCallback((value: number | null) => {
    const next = value === null ? null : clampAppearanceWallpaperParallaxIntensity(value);
    setParallaxIntensityPreview(
      next === (settingsRef.current.wallpaperParallaxIntensity ?? 1) ? null : next,
    );
  }, []);
  const resetWallpaper = useCallback(() => {
    setBlurPreview(null);
    setVisibilityPreview(null);
    setParallaxIntensityPreview(null);
    const preview: Partial<WallpaperSettings> = {
      wallpaperId: DEFAULT_APPEARANCE_SETTINGS.wallpaperId,
      wallpaperOverlay: DEFAULT_APPEARANCE_SETTINGS.wallpaperOverlay,
      wallpaperVisibility: null,
      desktopVisibility: null,
      wallpaperBlur: null,
      wallpaperMotion: DEFAULT_APPEARANCE_SETTINGS.wallpaperMotion,
      wallpaperParallaxIntensity: null,
    };
    if (getBridge() && settingsRef.current.customizedKeys)
      patch({}, ['wallpaper', 'desktopVisibility']);
    else patch(preview);
  }, [patch]);

  const previewCompanionVisibility = useCallback((key: string, value: number | null) => {
    if (activeCompanionKeyRef.current !== key) return;
    const next = value === null ? null : clampAppearanceWallpaperVisibility(value);
    const entry = companionEntryToWallpaperSettings(companionMapRef.current[key]);
    setVisibilityPreview(
      next === getBackgroundVisibility(entry, isDarkRef.current) ? null : next,
    );
  }, []);

  const previewCompanionBlur = useCallback((key: string, value: number | null) => {
    if (activeCompanionKeyRef.current !== key) return;
    const blur = value === null ? null : clampAppearanceWallpaperBlur(value);
    const currentBlur = companionMapRef.current[key]?.wallpaperBlur ?? 0;
    setBlurPreview(blur === currentBlur ? null : blur);
  }, []);

  const previewCompanionParallaxIntensity = useCallback((key: string, value: number | null) => {
    if (activeCompanionKeyRef.current !== key) return;
    const next = value === null ? null : clampAppearanceWallpaperParallaxIntensity(value);
    const currentIntensity = companionMapRef.current[key]?.wallpaperParallaxIntensity ?? 1;
    setParallaxIntensityPreview(next === currentIntensity ? null : next);
  }, []);

  const companionOverrideActive = hasCompanionWallpaperOverride(activeCompanionEntry);
  const appVisibility = companionOverrideActive
    ? getBackgroundVisibility(settings, isDark)
    : effectiveVisibility;
  const appParallaxIntensity = companionOverrideActive
    ? clampAppearanceWallpaperParallaxIntensity(settings.wallpaperParallaxIntensity ?? 1)
    : (parallaxIntensityPreview ??
      clampAppearanceWallpaperParallaxIntensity(settings.wallpaperParallaxIntensity ?? 1));
  const effectiveParallaxIntensity =
    parallaxIntensityPreview ??
    clampAppearanceWallpaperParallaxIntensity(effectiveSettings.wallpaperParallaxIntensity ?? 1);

  const value = useMemo<WallpaperSettingsContextValue>(
    () => ({
      ...settings,
      wallpaperBlur: companionOverrideActive
        ? settings.wallpaperBlur
        : (blurPreview ?? settings.wallpaperBlur),
      visibility: appVisibility,
      lastBlur: lastBlurRef.current,
      parallaxIntensity: appParallaxIntensity,
      playbackFailed:
        !companionOverrideActive && !!failedUrl && failedUrl === settings.customWallpaperUrl,
      downloadPending: companionOverrideActive ? false : downloadPending,
      downloadFailed: companionOverrideActive ? false : downloadFailed,
      downloadProgress: companionOverrideActive ? 0 : downloadProgress,
      downloadRetryReason: companionOverrideActive ? undefined : downloadRetryReason,
      retryDownload,
      setWallpaper,
      setVisibility,
      previewVisibility,
      setBlur,
      previewBlur,
      setParallaxIntensity,
      previewParallaxIntensity,
      setMotion,
      resetWallpaper,
    }),
    [
      resetWallpaper,
      setMotion,
      setVisibility,
      previewVisibility,
      setBlur,
      previewBlur,
      setParallaxIntensity,
      previewParallaxIntensity,
      blurPreview,
      appParallaxIntensity,
      setWallpaper,
      settings,
      companionOverrideActive,
      failedUrl,
      appVisibility,
      downloadPending,
      downloadFailed,
      downloadProgress,
      downloadRetryReason,
      retryDownload,
    ],
  );

  const companionActions = useMemo<CompanionWallpaperActionsContextValue>(
    () => ({
      setRouteCompanionKey,
      setPreviewCompanionKey,
      patchCompanion,
      previewCompanionVisibility,
      previewCompanionBlur,
      previewCompanionParallaxIntensity,
      importCompanionWallpaper,
      removeCompanionWallpaper,
    }),
    [
      patchCompanion,
      previewCompanionVisibility,
      previewCompanionBlur,
      previewCompanionParallaxIntensity,
      importCompanionWallpaper,
      removeCompanionWallpaper,
    ],
  );

  const companionRuntime = useMemo<CompanionWallpaperRuntimeContextValue>(
    () => ({
      appSettings: settings,
      companionWallpapers,
      activeCompanionKey,
      isDark,
      blurPreview,
      visibilityPreview,
      parallaxIntensityPreview,
      lastBlur: lastBlurRef.current,
      playbackFailed: !!failedUrl && failedUrl === effectiveSettings.customWallpaperUrl,
      downloadPending,
      downloadFailed,
      downloadProgress,
      downloadRetryReason,
      retryDownload,
    }),
    [
      settings,
      companionWallpapers,
      activeCompanionKey,
      isDark,
      blurPreview,
      visibilityPreview,
      parallaxIntensityPreview,
      failedUrl,
      effectiveSettings.customWallpaperUrl,
      downloadPending,
      downloadFailed,
      downloadProgress,
      downloadRetryReason,
      retryDownload,
    ],
  );

  const activeBuiltinParallaxUrl = builtinParallaxActive ? parallaxAsset.url : null;

  return (
    <AppearanceMotionContext.Provider value={reducedMotion}>
      <CompanionWallpaperActionsContext.Provider value={companionActions}>
        <CompanionWallpaperRuntimeContext.Provider value={companionRuntime}>
          <WallpaperSettingsContext.Provider value={value}>
            {effectiveVisibility > 0 &&
              (effectiveSettings.wallpaperId === 'custom' && customParallax ? (
                <WallpaperParallax
                  sceneUrl={customUrl}
                  motion={effectiveSettings.wallpaperMotion}
                  intensity={effectiveParallaxIntensity}
                  onFailure={onPlaybackFailure}
                  onReady={onPlaybackReady}
                />
              ) : activeBuiltinParallaxUrl ? (
                <WallpaperParallax
                  sceneUrl={activeBuiltinParallaxUrl}
                  motion="parallax"
                  intensity={effectiveParallaxIntensity}
                  onReady={onPlaybackReady}
                />
              ) : (
                <WallpaperVideo
                  wallpaperId={effectiveSettings.wallpaperId}
                  motion={effectiveSettings.wallpaperMotion}
                  customWallpaperUrl={effectiveSettings.customWallpaperUrl}
                  officialVideoUrl={videoAsset.url}
                  onFailure={onPlaybackFailure}
                  onReady={onPlaybackReady}
                />
              ))}
            {children}
          </WallpaperSettingsContext.Provider>
        </CompanionWallpaperRuntimeContext.Provider>
      </CompanionWallpaperActionsContext.Provider>
    </AppearanceMotionContext.Provider>
  );
}

export function useWallpaperSettings(): WallpaperSettingsContextValue {
  const context = useContext(WallpaperSettingsContext);
  if (!context)
    throw new Error('useWallpaperSettings must be used within WallpaperSettingsProvider');
  return context;
}

export function useSetRouteCompanionWallpaper(key: string | null): void {
  const actions = useContext(CompanionWallpaperActionsContext);
  useLayoutEffect(() => {
    if (!actions) return;
    actions.setRouteCompanionKey(key);
    return () => {
      actions.setRouteCompanionKey(null);
    };
  }, [actions, key]);
}

export function usePreviewCompanionWallpaper(key: string | null): void {
  const actions = useContext(CompanionWallpaperActionsContext);
  useLayoutEffect(() => {
    if (!actions || !key) return;
    actions.setPreviewCompanionKey(key);
    return () => {
      actions.setPreviewCompanionKey(null);
    };
  }, [actions, key]);
}

export function useCompanionWallpaperSummary(
  companionKey: string | null,
): { customized: boolean; wallpaperId?: WallpaperId } {
  const runtime = useContext(CompanionWallpaperRuntimeContext);
  const entry = companionKey && runtime ? runtime.companionWallpapers[companionKey] : undefined;
  const customized = hasCompanionWallpaperOverride(entry);
  return {
    customized,
    wallpaperId: customized ? entry?.wallpaperId : undefined,
  };
}

export function useCompanionWallpaperSettings(
  companionKey: string,
): CompanionWallpaperControllerValue {
  const runtime = useContext(CompanionWallpaperRuntimeContext);
  const actions = useContext(CompanionWallpaperActionsContext);
  if (!runtime || !actions) {
    throw new Error('useCompanionWallpaperSettings must be used within WallpaperSettingsProvider');
  }
  const entry = runtime.companionWallpapers[companionKey];
  const isFollowingApp = !hasCompanionWallpaperOverride(entry);
  const normalized = useMemo(() => companionEntryToWallpaperSettings(entry), [entry]);
  const isActive = runtime.activeCompanionKey === companionKey && !isFollowingApp;
  const normalizedRef = useRef(normalized);
  normalizedRef.current = normalized;

  const setWallpaper = useCallback(
    (wallpaperId: WallpaperId) => {
      actions.previewCompanionVisibility(companionKey, null);
      actions.patchCompanion(companionKey, { wallpaperId });
    },
    [actions, companionKey],
  );
  const followApp = useCallback(() => {
    actions.previewCompanionBlur(companionKey, null);
    actions.previewCompanionVisibility(companionKey, null);
    actions.previewCompanionParallaxIntensity(companionKey, null);
    actions.patchCompanion(companionKey, { wallpaperId: null }, true);
  }, [actions, companionKey]);
  const setVisibility = useCallback(
    (value: number) => {
      actions.previewCompanionVisibility(companionKey, null);
      const field =
        normalizedRef.current.wallpaperId === 'none' ? 'desktopVisibility' : 'wallpaperVisibility';
      actions.patchCompanion(companionKey, {
        [field]: clampAppearanceWallpaperVisibility(value),
      });
    },
    [actions, companionKey],
  );
  const previewVisibility = useCallback(
    (value: number | null) => actions.previewCompanionVisibility(companionKey, value),
    [actions, companionKey],
  );
  const setBlur = useCallback(
    (value: number) => {
      actions.previewCompanionBlur(companionKey, null);
      actions.patchCompanion(companionKey, { wallpaperBlur: clampAppearanceWallpaperBlur(value) });
    },
    [actions, companionKey],
  );
  const previewBlur = useCallback(
    (value: number | null) => actions.previewCompanionBlur(companionKey, value),
    [actions, companionKey],
  );
  const setParallaxIntensity = useCallback(
    (value: number) => {
      actions.previewCompanionParallaxIntensity(companionKey, null);
      actions.patchCompanion(companionKey, {
        wallpaperParallaxIntensity: clampAppearanceWallpaperParallaxIntensity(value),
      });
    },
    [actions, companionKey],
  );
  const previewParallaxIntensity = useCallback(
    (value: number | null) => actions.previewCompanionParallaxIntensity(companionKey, value),
    [actions, companionKey],
  );
  const setMotion = useCallback(
    (value: WallpaperMotion) => actions.patchCompanion(companionKey, { wallpaperMotion: value }),
    [actions, companionKey],
  );
  const importWallpaper = useCallback(
    () => actions.importCompanionWallpaper(companionKey),
    [actions, companionKey],
  );
  const removeWallpaper = useCallback(
    () => actions.removeCompanionWallpaper(companionKey),
    [actions, companionKey],
  );

  const visibility = isActive
    ? (runtime.visibilityPreview ?? getBackgroundVisibility(normalized, runtime.isDark))
    : getBackgroundVisibility(normalized, runtime.isDark);
  const wallpaperBlur = isActive
    ? (runtime.blurPreview ?? normalized.wallpaperBlur)
    : normalized.wallpaperBlur;
  const parallaxIntensity = isActive
    ? (runtime.parallaxIntensityPreview ??
      clampAppearanceWallpaperParallaxIntensity(normalized.wallpaperParallaxIntensity ?? 1))
    : clampAppearanceWallpaperParallaxIntensity(normalized.wallpaperParallaxIntensity ?? 1);

  return useMemo<CompanionWallpaperControllerValue>(
    () => ({
      ...normalized,
      wallpaperBlur,
      visibility,
      lastBlur: runtime.lastBlur,
      parallaxIntensity,
      playbackFailed: isActive && runtime.playbackFailed,
      downloadPending: isActive && runtime.downloadPending,
      downloadFailed: isActive && runtime.downloadFailed,
      downloadProgress: isActive ? runtime.downloadProgress : 0,
      downloadRetryReason: isActive ? runtime.downloadRetryReason : undefined,
      retryDownload: runtime.retryDownload,
      setWallpaper,
      setVisibility,
      previewVisibility,
      setBlur,
      previewBlur,
      setParallaxIntensity,
      previewParallaxIntensity,
      setMotion,
      resetWallpaper: followApp,
      isFollowingApp,
      appWallpaperId: runtime.appSettings.wallpaperId,
      appCustomWallpaperUrl: runtime.appSettings.customWallpaperUrl,
      followApp,
      importWallpaper,
      removeWallpaper,
    }),
    [
      normalized,
      wallpaperBlur,
      visibility,
      parallaxIntensity,
      runtime.lastBlur,
      isActive,
      runtime.playbackFailed,
      runtime.downloadPending,
      runtime.downloadFailed,
      runtime.downloadProgress,
      runtime.downloadRetryReason,
      runtime.retryDownload,
      setWallpaper,
      setVisibility,
      previewVisibility,
      setBlur,
      previewBlur,
      setParallaxIntensity,
      previewParallaxIntensity,
      setMotion,
      followApp,
      isFollowingApp,
      runtime.appSettings.wallpaperId,
      runtime.appSettings.customWallpaperUrl,
      importWallpaper,
      removeWallpaper,
    ],
  );
}
