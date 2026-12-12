export function createCachedModuleLoader<T>(importModule: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  const load = (): Promise<T> =>
    (pending ??= importModule().catch((error: unknown) => {
      pending = undefined;
      throw error;
    }));
  const preload = (): void => {
    if (!pending) void load().catch(() => undefined);
  };
  return { load, preload };
}

const layoutLoader = createCachedModuleLoader(() => import('./BotsFeatureLayout'));
const sessionLoader = createCachedModuleLoader(() => import('./BotSessionView'));
const remoteSessionLoader = createCachedModuleLoader(() => import('./RemoteBotSessionView'));
const groupChatLoader = createCachedModuleLoader(() => import('./BotGroupChatView'));
const homeLoader = createCachedModuleLoader(() => import('./BotsHomeView'));
const settingsDrawerLoader = createCachedModuleLoader(() => import('./BotSettingsDrawer'));
const groupSettingsDrawerLoader = createCachedModuleLoader(() => import('./BotGroupSettingsDrawer'));
const wallpaperSettingsLoader = createCachedModuleLoader(() =>
  import('./BotWallpaperSettings').then(({ BotWallpaperSettings }) => ({
    default: BotWallpaperSettings,
  })),
);

export const loadBotsFeatureLayout = layoutLoader.load;
export const loadBotSessionView = sessionLoader.load;
export const loadRemoteBotSessionView = remoteSessionLoader.load;
export const loadBotGroupChatView = groupChatLoader.load;
export const loadBotsHomeView = homeLoader.load;
export const loadBotSettingsDrawer = settingsDrawerLoader.load;
export const loadBotGroupSettingsDrawer = groupSettingsDrawerLoader.load;
export const loadBotWallpaperSettings = wallpaperSettingsLoader.load;

export type BotRoutePreloadKind = 'local' | 'remote' | 'group' | 'home';

export function preloadBotChatRoute(kind: BotRoutePreloadKind): void {
  layoutLoader.preload();
  if (kind === 'local') {
    sessionLoader.preload();
    return;
  }
  if (kind === 'remote') {
    remoteSessionLoader.preload();
    return;
  }
  if (kind === 'group') {
    groupChatLoader.preload();
    return;
  }
  homeLoader.preload();
}

export function preloadBotSettingsDrawer(): void {
  settingsDrawerLoader.preload();
}

export function preloadBotGroupSettingsDrawer(): void {
  groupSettingsDrawerLoader.preload();
}

export function preloadBotWallpaperSettings(): void {
  wallpaperSettingsLoader.preload();
}

const PRELOAD_DELAY_MS = 2_500;
const PRELOAD_IDLE_TIMEOUT_MS = 5_000;

export function scheduleBotRoutePreload(): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let idleId: number | null = null;
  const preload = () => {
    idleId = null;
    layoutLoader.preload();
    sessionLoader.preload();
    remoteSessionLoader.preload();
    groupChatLoader.preload();
  };
  const start = () => {
    if (document.visibilityState !== 'visible') return;
    document.removeEventListener('visibilitychange', start);
    timer = setTimeout(() => {
      timer = null;
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(preload, { timeout: PRELOAD_IDLE_TIMEOUT_MS });
      } else {
        preload();
      }
    }, PRELOAD_DELAY_MS);
  };
  document.addEventListener('visibilitychange', start);
  start();
  return () => {
    document.removeEventListener('visibilitychange', start);
    if (timer !== null) clearTimeout(timer);
    if (idleId !== null) window.cancelIdleCallback?.(idleId);
  };
}
