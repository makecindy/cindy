import type { LinuxCloseBehavior } from '../shared/windowBehavior.js';
import type { WindowsTrayWindow } from './windowsTrayLifecycle.js';

const pendingHides = new WeakMap<object, () => void>();

export function cancelPendingWindowHide(window: object): void {
  pendingHides.get(window)?.();
}

export interface HideableFullscreenWindow extends WindowsTrayWindow {
  once(event: 'leave-full-screen' | 'show' | 'focus' | 'closed', listener: () => void): unknown;
  removeListener(
    event: 'leave-full-screen' | 'show' | 'focus' | 'closed',
    listener: () => void,
  ): unknown;
}

interface MinimizableWindow extends LinuxCloseBehaviorWindow, HideableFullscreenWindow {}

export function hideWindowAfterLeavingFullscreen(window: HideableFullscreenWindow): void {
  cancelPendingWindowHide(window);
  if (!window.isFullScreen()) {
    window.hide();
    return;
  }
  const cancel = (): void => {
    if (pendingHides.get(window) === cancel) pendingHides.delete(window);
    window.removeListener('leave-full-screen', hide);
    for (const event of ['show', 'focus', 'closed'] as const) window.removeListener(event, cancel);
  };
  const hide = (): void => {
    if (pendingHides.get(window) !== cancel) return;
    cancel();
    if (!window.isDestroyed()) window.hide();
  };
  pendingHides.set(window, cancel);
  window.once('leave-full-screen', hide);
  for (const event of ['show', 'focus', 'closed'] as const) window.once(event, cancel);
  try {
    window.setFullScreen(false);
  } catch (error) {
    cancel();
    throw error;
  }
}

export function isHyprlandDesktop(env: NodeJS.ProcessEnv): boolean {
  const desktop =
    env.XDG_CURRENT_DESKTOP?.trim() ||
    env.XDG_SESSION_DESKTOP?.trim() ||
    env.DESKTOP_SESSION?.trim();
  if (desktop) {
    return desktop.split(':').some((name) => name.trim().toLowerCase() === 'hyprland');
  }
  return Boolean(env.HYPRLAND_INSTANCE_SIGNATURE?.trim());
}

export function minimizeDesktopWindow(
  window: MinimizableWindow,
  options: {
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    isMainWindow: boolean;
    ensureTray(): boolean;
    onTrayError(): void;
  },
): void {
  cancelPendingWindowHide(window);
  if (options.platform !== 'linux' || !options.isMainWindow || !isHyprlandDesktop(options.env)) {
    window.minimize();
    return;
  }
  if (!options.ensureTray()) {
    options.onTrayError();
    return;
  }
  hideWindowAfterLeavingFullscreen(window);
}

export interface LinuxCloseBehaviorWindow {
  minimize(): void;
}

export function applyLinuxMainWindowCloseBehavior(
  window: LinuxCloseBehaviorWindow,
  behavior: LinuxCloseBehavior,
  quit: () => void,
  keepRunning: () => void = () => window.minimize(),
): void {
  if (behavior === 'minimize') {
    keepRunning();
  } else {
    quit();
  }
}

export interface MainWindowClosePromptWindow {
  focus(): void;
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isVisible(): boolean;
  restore(): void;
  show(): void;
  webContents: {
    isDestroyed(): boolean;
    send(channel: string): void;
  };
}

export function requestMainWindowCloseBehavior(
  window: MainWindowClosePromptWindow,
  channel: string,
): void {
  if (window.isDestroyed() || window.webContents.isDestroyed()) return;
  cancelPendingWindowHide(window);
  if (window.isMinimized()) window.restore();
  if (!window.isVisible()) window.show();
  window.focus();
  window.webContents.send(channel);
}

export interface CloseBehaviorPromptFallbackDependencies<TBehavior> {
  readBehavior(): TBehavior | null;
  showRendererPrompt(): void;
  showNativePrompt(): TBehavior;
  persistBehavior(behavior: TBehavior): void;
  onPersistFailure?(error: unknown): void;
  applyBehavior(behavior: TBehavior): void;
  schedule(callback: () => void, delayMs: number): unknown;
  cancel(handle: unknown): void;
}

export interface CloseBehaviorPromptFallbackController {
  request(): void;
  acknowledge(): void;
  dispose(): void;
}

export function createCloseBehaviorPromptFallbackController<TBehavior>(
  deps: CloseBehaviorPromptFallbackDependencies<TBehavior>,
  fallbackDelayMs: number,
): CloseBehaviorPromptFallbackController {
  let fallbackHandle: unknown;

  const cancelFallback = (): void => {
    if (fallbackHandle === undefined) return;
    deps.cancel(fallbackHandle);
    fallbackHandle = undefined;
  };

  const runFallback = (): void => {
    fallbackHandle = undefined;
    if (deps.readBehavior()) return;

    const behavior = deps.showNativePrompt();
    if (deps.readBehavior()) return;
    try {
      deps.persistBehavior(behavior);
    } catch (error) {
      deps.onPersistFailure?.(error);
    }
    deps.applyBehavior(behavior);
  };

  return {
    request() {
      if (deps.readBehavior()) return;
      deps.showRendererPrompt();
      if (fallbackHandle !== undefined) return;
      fallbackHandle = deps.schedule(runFallback, fallbackDelayMs);
    },
    acknowledge() {
      cancelFallback();
    },
    dispose() {
      cancelFallback();
    },
  };
}

export interface CloseOnceDependencies<TWindow> {
  readonly platform: NodeJS.Platform;
  readonly isMainWindow: (window: TWindow) => boolean;
  readonly isTrustedSender: () => boolean;
  readonly isWindowsBehavior: (value: unknown) => boolean;
  readonly isLinuxBehavior: (value: unknown) => boolean;
  readonly applyWindows: (window: TWindow, behavior: never) => void;
  readonly applyLinux: (window: TWindow, behavior: never) => void;
}

export function applyCloseOnce<TWindow>(window: TWindow | null, once: unknown, deps: CloseOnceDependencies<TWindow>): void {
  if (!window || !deps.isMainWindow(window) || !deps.isTrustedSender()) return;
  if (deps.platform === 'win32' && deps.isWindowsBehavior(once)) deps.applyWindows(window, once as never);
  else if (deps.platform === 'linux' && deps.isLinuxBehavior(once)) deps.applyLinux(window, once as never);
}
