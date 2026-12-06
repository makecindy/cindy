/**
 * 伙伴路由与设置抽屉的共享按需加载器。
 *
 * 与 GhostPluginRoute / lazyPreviewLightboxes 同款思路：
 * - router.tsx、CompanionSplitPane 与悬停／按下／空闲预取共用同一份 Promise 缓存；
 *   预渲染预取和 router.tsx 的路由懒加载在失败后会清缓存允许重试（已挂载的 React.lazy
 *   组件沿用标准 Suspense 行为）；
 * - 主窗口首屏不把伙伴路由静态打进首屏，首帧稳定后仅预热聊天视图分包
 *   （BotsFeatureLayout + BotSessionView + RemoteBotSessionView + BotGroupChatView），
 *   不包含重型设置抽屉与设置子页；
 * - 侧栏悬停／按下伙伴或群聊条目时按目标类型预取对应分包，进入设置时预取抽屉分包。
 */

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

/**
 * 主窗口可见且首帧稳定后，在空闲时预取伙伴布局与聊天视图分包（含本地伙伴、远程伙伴与群聊，
 * 不含重型设置抽屉与设置子页），让首次点入伙伴或群聊不必等待分包加载。
 */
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
