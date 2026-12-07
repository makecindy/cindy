import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ImagePickerAsset } from 'expo-image-picker';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AppWallpaperContext,
  CompanionWallpaperActionsContext,
  CompanionWallpaperStateContext,
  MAX_COMPANION_WALLPAPER_ENTRIES,
  WallpaperContext,
  defaultCompanionWallpaperEntry,
  defaultWallpaperAppearance,
  type WallpaperAppearance,
  defaultWallpaper,
  isValidCompanionWallpaperKey,
  resolveEffectiveWallpaperChoice,
  wallpaperSources,
  type CompanionWallpaperEntry,
  type CompanionWallpaperMap,
  type CustomWallpaperFile,
  type WallpaperChoice,
  type WallpaperId,
} from './wallpaper';

const key = 'cindy.mobile.wallpaper.v1';
const companionsKey = 'cindy.mobile.companion-wallpapers.v1';
const motionPrefix = 'dynamic:';

function selection(id: unknown, dynamic: boolean, custom: WallpaperChoice['custom']): WallpaperChoice {
  if (id === 'custom' && custom) return { selected: id, dynamic: !!custom.video && dynamic, custom };
  if (typeof id === 'string' && Object.hasOwn(wallpaperSources, id)) {
    return { selected: id as WallpaperId, dynamic, custom };
  }
  return { ...defaultWallpaper, custom };
}

function companionSelection(
  id: unknown,
  dynamic: boolean,
  custom: CompanionWallpaperEntry['custom'],
): CompanionWallpaperEntry | null {
  if (id === 'custom' && custom) {
    return { selected: 'custom', dynamic: !!custom.video && dynamic, custom };
  }
  if (typeof id === 'string' && Object.hasOwn(wallpaperSources, id)) {
    return { selected: id as WallpaperId, dynamic, custom };
  }
  if (id === 'none') {
    return { selected: 'none', dynamic: false, custom };
  }
  // Follow app: drop the entry completely when no imported media remains.
  return custom ? { selected: null, dynamic: false, custom } : null;
}

function serializeCustom(custom: WallpaperChoice['custom']): CustomWallpaperFile | null {
  if (!custom) return null;
  const { id, width, height, video } = custom;
  return { id, width, height, video };
}

async function readChoice(): Promise<WallpaperChoice> {
  const stored = await AsyncStorage.getItem(key);
  if (!stored) return defaultWallpaper;
  if (stored.startsWith('{')) {
    let data;
    try { data = JSON.parse(stored); } catch { return defaultWallpaper; }
    const custom = data.custom ? await (await import('./customWallpaper')).restoreCustomWallpaper(data.custom) : null;
    const choice = selection(data.selected, data.dynamic === true, custom);
    if (data.appearance) {
      const { visibility, blur } = data.appearance;
      choice.appearance = {
        visibility: Number.isInteger(visibility) && visibility >= 0 && visibility <= 100 ? visibility : null,
        blur: Number.isInteger(blur) && blur >= 0 && blur <= 20 ? blur : 0,
      };
    }
    return choice;
  }
  const dynamic = stored.startsWith(motionPrefix);
  return selection(dynamic ? stored.slice(motionPrefix.length) : stored, dynamic, null);
}

async function readCompanions(): Promise<CompanionWallpaperMap> {
  const stored = await AsyncStorage.getItem(companionsKey);
  if (!stored || !stored.startsWith('{')) return {};
  let raw: unknown;
  try { raw = JSON.parse(stored); } catch { return {}; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries: CompanionWallpaperMap = {};
  let restoreFn: (typeof import('./customWallpaper'))['restoreCustomWallpaper'] | null = null;
  for (const [buddyKey, item] of Object.entries(raw as Record<string, unknown>)) {
    if (!isValidCompanionWallpaperKey(buddyKey)) continue;
    if (Object.keys(entries).length >= MAX_COMPANION_WALLPAPER_ENTRIES) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as { selected?: unknown; dynamic?: unknown; custom?: unknown };
    let custom: CompanionWallpaperEntry['custom'] = null;
    if (record.custom && typeof record.custom === 'object') {
      restoreFn ??= (await import('./customWallpaper')).restoreCustomWallpaper;
      custom = await restoreFn(record.custom as Partial<CustomWallpaperFile>);
    }
    const normalized = companionSelection(record.selected, record.dynamic === true, custom);
    if (normalized) entries[buddyKey] = normalized;
  }
  return entries;
}

function writeChoice({ selected, dynamic, custom, appearance }: WallpaperChoice) {
  if (custom || (appearance && (appearance.visibility !== null || appearance.blur !== 0))) {
    return AsyncStorage.setItem(
      key,
      JSON.stringify({ selected, dynamic, custom: serializeCustom(custom), appearance }),
    );
  }
  // Keep the original built-in preference format when there's no imported media.
  return selected === 'none'
    ? AsyncStorage.removeItem(key)
    : AsyncStorage.setItem(key, dynamic ? motionPrefix + selected : selected);
}

function writeCompanions(map: CompanionWallpaperMap) {
  const keys = Object.keys(map);
  if (keys.length === 0) return AsyncStorage.removeItem(companionsKey);
  const serialized: Record<string, { selected: WallpaperId | null; dynamic: boolean; custom: CustomWallpaperFile | null }> = {};
  for (const buddyKey of keys) {
    const entry = map[buddyKey];
    if (!entry) continue;
    serialized[buddyKey] = {
      selected: entry.selected,
      dynamic: entry.dynamic,
      custom: serializeCustom(entry.custom),
    };
  }
  return AsyncStorage.setItem(companionsKey, JSON.stringify(serialized));
}

function collectReferencedCustomIds(
  appChoice: WallpaperChoice,
  companions: CompanionWallpaperMap,
): Set<string> {
  const ids = new Set<string>();
  if (appChoice.custom?.id) ids.add(appChoice.custom.id);
  for (const entry of Object.values(companions)) {
    if (entry.custom?.id) ids.add(entry.custom.id);
  }
  return ids;
}

export function WallpaperProvider({ children }: { children: ReactNode }) {
  const [appChoice, setAppChoice] = useState(defaultWallpaper);
  const [companions, setCompanions] = useState<CompanionWallpaperMap>({});
  const [activeStack, setActiveStack] = useState<Array<{ token: symbol; key: string }>>([]);

  const currentApp = useRef(defaultWallpaper);
  const currentCompanions = useRef<CompanionWallpaperMap>({});
  const hydration = useRef<Promise<void> | null>(null);
  const writes = useRef(Promise.resolve());

  const hydrate = useCallback(() => {
    hydration.current ??= (async () => {
      // Read the global wallpaper key first so existing startup/unit expectations stay deterministic.
      const savedApp = await readChoice();
      const savedCompanions = await readCompanions();
      currentApp.current = savedApp;
      currentCompanions.current = savedCompanions;
      setAppChoice(savedApp);
      setCompanions(savedCompanions);
    })().catch((error) => {
      hydration.current = null;
      throw error;
    });
    return hydration.current;
  }, []);
  useEffect(() => { void hydrate().catch(() => undefined); }, [hydrate]);

  const pushActiveCompanion = useCallback((token: symbol, buddyKey: string) => {
    if (!isValidCompanionWallpaperKey(buddyKey)) return;
    setActiveStack((previous) => {
      const filtered = previous.filter((item) => item.token !== token);
      return [...filtered, { token, key: buddyKey }];
    });
  }, []);

  const removeActiveCompanion = useCallback((token: symbol) => {
    setActiveStack((previous) => {
      const next = previous.filter((item) => item.token !== token);
      return next.length === previous.length ? previous : next;
    });
  }, []);

  // Commit the app choice and its file reference together. Retire the old copy only
  // after the new preference is durable, even when two operations overlap.
  const changeApp = useCallback(
    (update: (previous: WallpaperChoice) => WallpaperChoice | Promise<WallpaperChoice>) => {
      const result = writes.current.then(async () => {
        await hydrate();
        const previous = currentApp.current;
        const updated = await update(previous);
        if (updated === previous) return;
        const next = { ...updated, appearance: updated.appearance ?? previous.appearance };
        try {
          await writeChoice(next);
        } catch (error) {
          if (next.custom && next.custom.id !== previous.custom?.id) {
            const { discardCustomWallpaper } = await import('./customWallpaper');
            await discardCustomWallpaper(next.custom.id).catch(() => undefined);
          }
          throw error;
        }
        currentApp.current = next;
        setAppChoice(next);
        if (
          previous.custom &&
          previous.custom.id !== next.custom?.id &&
          !collectReferencedCustomIds(next, currentCompanions.current).has(previous.custom.id)
        ) {
          const { discardCustomWallpaper } = await import('./customWallpaper');
          await discardCustomWallpaper(previous.custom.id).catch(() => undefined);
        }
      });
      writes.current = result.catch(() => undefined);
      return result;
    },
    [hydrate],
  );

  // Serialize per-buddy mutations through the same write queue as app wallpaper
  // so media cleanup never deletes an in-flight or newly committed wallpaper.
  const changeCompanion = useCallback(
    (
      buddyKey: string,
      update: (
        previous: CompanionWallpaperEntry,
      ) => CompanionWallpaperEntry | null | Promise<CompanionWallpaperEntry | null>,
    ) => {
      if (!isValidCompanionWallpaperKey(buddyKey)) return Promise.resolve();
      const result = writes.current.then(async () => {
        await hydrate();
        const previousMap = currentCompanions.current;
        const previous = previousMap[buddyKey] ?? defaultCompanionWallpaperEntry;
        if (!Object.hasOwn(previousMap, buddyKey) && Object.keys(previousMap).length >= MAX_COMPANION_WALLPAPER_ENTRIES) {
          throw new Error('TOO_MANY_COMPANION_WALLPAPERS');
        }
        const nextEntry = await update(previous);
        if (nextEntry === previous) return;
        const nextMap: CompanionWallpaperMap = { ...previousMap };
        if (nextEntry) nextMap[buddyKey] = nextEntry;
        else delete nextMap[buddyKey];
        try {
          await writeCompanions(nextMap);
        } catch (error) {
          if (nextEntry?.custom && nextEntry.custom.id !== previous.custom?.id) {
            const { discardCustomWallpaper } = await import('./customWallpaper');
            await discardCustomWallpaper(nextEntry.custom.id).catch(() => undefined);
          }
          throw error;
        }
        currentCompanions.current = nextMap;
        setCompanions(nextMap);
        if (
          previous.custom &&
          previous.custom.id !== nextEntry?.custom?.id &&
          !collectReferencedCustomIds(currentApp.current, nextMap).has(previous.custom.id)
        ) {
          const { discardCustomWallpaper } = await import('./customWallpaper');
          await discardCustomWallpaper(previous.custom.id).catch(() => undefined);
        }
      });
      writes.current = result.catch(() => undefined);
      return result;
    },
    [hydrate],
  );

  const setAppearance = useCallback(
    (change: Partial<WallpaperAppearance>) => changeApp(previous => ({
      ...previous,
      appearance: { ...(previous.appearance ?? defaultWallpaperAppearance), ...change },
    })),
    [changeApp],
  );
  const select = useCallback(
    (id: WallpaperId, motion?: boolean) =>
      changeApp((previous) => selection(id, motion ?? previous.dynamic, previous.custom)),
    [changeApp],
  );
  const importCustom = useCallback(
    (asset: ImagePickerAsset) =>
      changeApp(async (previous) => {
        const { cleanUnusedCustomWallpapers, prepareCustomWallpaper } = await import('./customWallpaper');
        await cleanUnusedCustomWallpapers(
          collectReferencedCustomIds(previous, currentCompanions.current),
        ).catch(() => undefined);
        const custom = await prepareCustomWallpaper(asset);
        return selection('custom', !!custom.video, custom);
      }),
    [changeApp],
  );
  const removeCustom = useCallback(
    () =>
      changeApp((previous) =>
        previous.custom ? selection(previous.selected, previous.dynamic, null) : previous,
      ),
    [changeApp],
  );

  const selectCompanion = useCallback(
    (buddyKey: string, id: WallpaperId, motion?: boolean) =>
      changeCompanion(buddyKey, (previous) =>
        companionSelection(id, motion ?? previous.dynamic, previous.custom),
      ),
    [changeCompanion],
  );
  const followAppCompanion = useCallback(
    (buddyKey: string) =>
      changeCompanion(buddyKey, (previous) =>
        previous.selected === null ? previous : companionSelection(null, false, previous.custom),
      ),
    [changeCompanion],
  );
  const importCompanionCustom = useCallback(
    (buddyKey: string, asset: ImagePickerAsset) =>
      changeCompanion(buddyKey, async () => {
        const { cleanUnusedCustomWallpapers, prepareCustomWallpaper } = await import('./customWallpaper');
        await cleanUnusedCustomWallpapers(
          collectReferencedCustomIds(currentApp.current, currentCompanions.current),
        ).catch(() => undefined);
        const custom = await prepareCustomWallpaper(asset);
        return companionSelection('custom', !!custom.video, custom);
      }),
    [changeCompanion],
  );
  const removeCompanionCustom = useCallback(
    (buddyKey: string) =>
      changeCompanion(buddyKey, (previous) => {
        if (!previous.custom) return previous;
        // Removing custom media while custom is active returns this buddy to follow the app wallpaper.
        const nextId = previous.selected === 'custom' ? null : previous.selected;
        return companionSelection(nextId, previous.dynamic, null);
      }),
    [changeCompanion],
  );
  const clearCompanion = useCallback(
    (buddyKey: string) =>
      changeCompanion(buddyKey, (previous) =>
        previous.selected === null && previous.custom === null ? previous : null,
      ),
    [changeCompanion],
  );

  const activeCompanionKey = activeStack.length > 0 ? activeStack[activeStack.length - 1]!.key : null;
  const activeCompanionEntry = activeCompanionKey ? companions[activeCompanionKey] : undefined;
  const effectiveChoice = useMemo(
    () => resolveEffectiveWallpaperChoice(appChoice, activeCompanionEntry),
    [appChoice, activeCompanionEntry],
  );

  const appValue = useMemo(
    () => ({ ...appChoice, setAppearance, select, importCustom, removeCustom }),
    [appChoice, setAppearance, select, importCustom, removeCustom],
  );
  const effectiveValue = useMemo(
    () => ({ ...effectiveChoice, setAppearance, select, importCustom, removeCustom }),
    [effectiveChoice, setAppearance, select, importCustom, removeCustom],
  );
  const companionState = useMemo(
    () => ({ appChoice, companions, activeCompanionKey }),
    [appChoice, companions, activeCompanionKey],
  );
  const companionActions = useMemo(
    () => ({
      pushActiveCompanion,
      removeActiveCompanion,
      selectCompanion,
      followAppCompanion,
      importCompanionCustom,
      removeCompanionCustom,
      clearCompanion,
    }),
    [
      pushActiveCompanion,
      removeActiveCompanion,
      selectCompanion,
      followAppCompanion,
      importCompanionCustom,
      removeCompanionCustom,
      clearCompanion,
    ],
  );

  return (
    <CompanionWallpaperActionsContext.Provider value={companionActions}>
      <CompanionWallpaperStateContext.Provider value={companionState}>
        <AppWallpaperContext.Provider value={appValue}>
          <WallpaperContext.Provider value={effectiveValue}>{children}</WallpaperContext.Provider>
        </AppWallpaperContext.Provider>
      </CompanionWallpaperStateContext.Provider>
    </CompanionWallpaperActionsContext.Provider>
  );
}
