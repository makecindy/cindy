import fs from 'node:fs';

export function readPersistedWindowMaximized(
  filePath: string,
  readFileSync: (path: string, encoding: 'utf8') => string = fs.readFileSync,
): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as { isMaximized?: unknown }).isMaximized === true
    );
  } catch {
    return false;
  }
}

export type DisplayChangeEvent = 'display-added' | 'display-removed' | 'display-metrics-changed';

const DISPLAY_CHANGE_EVENTS: readonly DisplayChangeEvent[] = [
  'display-added',
  'display-removed',
  'display-metrics-changed',
];

type WindowStateEvent =
  | 'maximize'
  | 'unmaximize'
  | 'closed'
  | 'show'
  | 'restore'
  | 'leave-full-screen'
  | 'will-move'
  | 'will-resize';

export interface MaximizeRecoveryWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMaximized(): boolean;
  isMinimized(): boolean;
  isFullScreen(): boolean;
  maximize(): void;
  on(event: WindowStateEvent, listener: () => void): unknown;
  removeListener(event: WindowStateEvent, listener: () => void): unknown;
}

export interface MaximizeRecoveryScreen {
  on(event: DisplayChangeEvent, listener: () => void): unknown;
  removeListener(event: DisplayChangeEvent, listener: () => void): unknown;
}

interface MaximizeRecoveryInput {
  type: string;
  key: string;
  meta: boolean;
  isAutoRepeat: boolean;
  modifiers?: string[];
}

interface MaximizeRecoveryMouseInput {
  type: string;
  button?: string;
  clickCount?: number;
  y: number;
}

type MaximizeRecoveryUserIntentSource = 'before-unmaximize' | 'after-unmaximize';

export interface MaximizeRecoveryNativeWindow extends MaximizeRecoveryWindow {
  webContents: {
    on(
      event: 'before-input-event',
      listener: (event: unknown, input: MaximizeRecoveryInput) => void,
    ): unknown;
    removeListener(
      event: 'before-input-event',
      listener: (event: unknown, input: MaximizeRecoveryInput) => void,
    ): unknown;
    on(
      event: 'before-mouse-event',
      listener: (event: unknown, mouse: MaximizeRecoveryMouseInput) => void,
    ): unknown;
    removeListener(
      event: 'before-mouse-event',
      listener: (event: unknown, mouse: MaximizeRecoveryMouseInput) => void,
    ): unknown;
  };
}

export function installMainWindowNativeRestoreIntent(
  win: MaximizeRecoveryNativeWindow,
  notifyUserUnmaximizeIntent: (source?: MaximizeRecoveryUserIntentSource) => void,
  platform: NodeJS.Platform = process.platform,
): () => void {
  if (platform !== 'win32') return () => {};

  const onWillMove = (): void =>
    notifyUserUnmaximizeIntent(win.isMaximized() ? 'before-unmaximize' : 'after-unmaximize');
  const onWillResize = (): void =>
    notifyUserUnmaximizeIntent(win.isMaximized() ? 'before-unmaximize' : 'after-unmaximize');
  const onBeforeMouseEvent = (_event: unknown, mouse: MaximizeRecoveryMouseInput): void => {
    if (
      mouse.type === 'mouseDown' &&
      mouse.button === 'left' &&
      mouse.clickCount === 2 &&
      mouse.y >= 0 &&
      mouse.y <= 46
    ) {
      notifyUserUnmaximizeIntent('before-unmaximize');
    }
  };
  const onBeforeInputEvent = (_event: unknown, input: MaximizeRecoveryInput): void => {
    const hasWindowsModifier =
      input.meta ||
      input.modifiers?.includes('meta') === true ||
      input.modifiers?.includes('command') === true;
    if (
      input.type === 'keyDown' &&
      !input.isAutoRepeat &&
      input.key === 'ArrowDown' &&
      hasWindowsModifier
    ) {
      notifyUserUnmaximizeIntent('before-unmaximize');
    }
  };

  win.on('will-move', onWillMove);
  win.on('will-resize', onWillResize);
  win.webContents.on('before-mouse-event', onBeforeMouseEvent);
  win.webContents.on('before-input-event', onBeforeInputEvent);

  return (): void => {
    if (win.isDestroyed()) return;
    win.removeListener('will-move', onWillMove);
    win.removeListener('will-resize', onWillResize);
    win.webContents.removeListener('before-mouse-event', onBeforeMouseEvent);
    win.webContents.removeListener('before-input-event', onBeforeInputEvent);
  };
}

export interface MaximizeRecoveryOptions {
  armed: boolean;
  log?: { info: (...args: unknown[]) => void };
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  settleMs?: number;
  graceMs?: number;
  userIntentMs?: number;
}

export interface MainWindowMaximizeRecoveryController {
  dispose(): void;
  notifyUserUnmaximizeIntent(source?: MaximizeRecoveryUserIntentSource): void;
}

export function installMainWindowMaximizeRecovery(
  win: MaximizeRecoveryWindow,
  screen: MaximizeRecoveryScreen,
  options: MaximizeRecoveryOptions,
): MainWindowMaximizeRecoveryController {
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  const settleMs = options.settleMs ?? 300;
  const graceMs = options.graceMs ?? 2_000;
  const userIntentMs = options.userIntentMs ?? 500;

  let armed = options.armed;
  let disposed = false;
  let pendingRecovery = false;
  let pendingUserUnmaximizeAtMs: number | null = null;
  let lastUnmaximizeAtMs: number | null = null;
  let lastDisplayChangeAtMs: number | null = null;
  let reapplyTimer: unknown = null;
  let disarmTimer: unknown = null;

  const clearReapply = (): void => {
    if (reapplyTimer !== null) clearTimer(reapplyTimer);
    reapplyTimer = null;
  };
  const clearDisarm = (): void => {
    if (disarmTimer !== null) clearTimer(disarmTimer);
    disarmTimer = null;
  };

  const disarmForConfirmedUserUnmaximize = (): void => {
    armed = false;
    pendingRecovery = false;
    pendingUserUnmaximizeAtMs = null;
    lastUnmaximizeAtMs = null;
    lastDisplayChangeAtMs = null;
    clearReapply();
    clearDisarm();
  };

  const notifyUserUnmaximizeIntent = (
    source: MaximizeRecoveryUserIntentSource = 'before-unmaximize',
  ): void => {
    if (disposed) return;
    const at = now();
    if (source === 'after-unmaximize') {
      if (
        lastUnmaximizeAtMs !== null &&
        at - lastUnmaximizeAtMs >= 0 &&
        at - lastUnmaximizeAtMs <= userIntentMs &&
        !win.isMaximized()
      ) {
        disarmForConfirmedUserUnmaximize();
      }
      return;
    }
    if (!win.isMaximized()) return;
    if (
      lastUnmaximizeAtMs !== null &&
      at - lastUnmaximizeAtMs >= 0 &&
      at - lastUnmaximizeAtMs <= userIntentMs
    ) {
      return;
    }
    pendingUserUnmaximizeAtMs = at;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearReapply();
    clearDisarm();
    for (const event of DISPLAY_CHANGE_EVENTS) screen.removeListener(event, onDisplayChange);
    win.removeListener('maximize', onMaximize);
    win.removeListener('unmaximize', onUnmaximize);
    win.removeListener('show', onWindowAvailable);
    win.removeListener('restore', onWindowAvailable);
    win.removeListener('leave-full-screen', onWindowAvailable);
    win.removeListener('closed', dispose);
  };

  const reapply = (): void => {
    reapplyTimer = null;
    if (disposed || !armed || win.isDestroyed()) return;
    if (!win.isVisible() || win.isMinimized() || win.isFullScreen()) return;
    if (win.isMaximized()) {
      pendingRecovery = false;
      return;
    }
    pendingRecovery = false;
    options.log?.info('re-applying maximized state after display change');
    win.maximize();
  };

  const scheduleReapply = (): void => {
    if (disposed || !armed) return;
    clearReapply();
    reapplyTimer = setTimer(reapply, settleMs);
  };

  const onDisplayChange = (): void => {
    if (disposed) return;
    const at = now();
    clearDisarm();
    if (
      pendingUserUnmaximizeAtMs !== null &&
      (lastDisplayChangeAtMs === null ||
        pendingUserUnmaximizeAtMs < lastDisplayChangeAtMs ||
        at - lastDisplayChangeAtMs > graceMs)
    ) {
      pendingUserUnmaximizeAtMs = null;
    }
    lastDisplayChangeAtMs = at;
    if (!armed) return;
    pendingRecovery = true;
    scheduleReapply();
  };

  const onWindowAvailable = (): void => {
    if (disposed || !armed || !pendingRecovery) return;
    scheduleReapply();
  };

  const onMaximize = (): void => {
    if (disposed) return;
    clearDisarm();
    armed = true;
    pendingRecovery = false;
    pendingUserUnmaximizeAtMs = null;
    lastUnmaximizeAtMs = null;
  };

  const onUnmaximize = (): void => {
    if (disposed || !armed) return;
    const at = now();
    lastUnmaximizeAtMs = at;
    if (
      pendingUserUnmaximizeAtMs !== null &&
      at - pendingUserUnmaximizeAtMs >= 0 &&
      at - pendingUserUnmaximizeAtMs <= userIntentMs
    ) {
      disarmForConfirmedUserUnmaximize();
      return;
    }
    pendingUserUnmaximizeAtMs = null;
    if (lastDisplayChangeAtMs !== null && at - lastDisplayChangeAtMs <= graceMs) {
      pendingRecovery = true;
      scheduleReapply();
      return;
    }
    clearDisarm();
    disarmTimer = setTimer(() => {
      disarmTimer = null;
      if (disposed) return;
      if (lastDisplayChangeAtMs !== null && lastDisplayChangeAtMs >= at) return;
      armed = false;
    }, graceMs);
  };

  for (const event of DISPLAY_CHANGE_EVENTS) screen.on(event, onDisplayChange);
  win.on('maximize', onMaximize);
  win.on('unmaximize', onUnmaximize);
  win.on('show', onWindowAvailable);
  win.on('restore', onWindowAvailable);
  win.on('leave-full-screen', onWindowAvailable);
  win.on('closed', dispose);
  return { dispose, notifyUserUnmaximizeIntent };
}
