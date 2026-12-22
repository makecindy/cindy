export interface WorkAreaRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const WORK_AREA_FILL_TOLERANCE_PX = 2;

const RESTORE_INSET = 64;
const MIN_RESTORE_WIDTH = 800;
const MIN_RESTORE_HEIGHT = 600;

export function boundsFillWorkArea(
  bounds: WorkAreaRect,
  workArea: WorkAreaRect,
  tolerancePx = WORK_AREA_FILL_TOLERANCE_PX,
): boolean {
  return (
    Math.abs(bounds.x - workArea.x) <= tolerancePx &&
    Math.abs(bounds.y - workArea.y) <= tolerancePx &&
    Math.abs(bounds.width - workArea.width) <= tolerancePx &&
    Math.abs(bounds.height - workArea.height) <= tolerancePx
  );
}

export interface PersistedWindowGeometry extends WorkAreaRect {
  isMaximized?: boolean;
  isFullScreen?: boolean;
}

export interface WorkAreaDisplay {
  bounds: WorkAreaRect;
  workArea: WorkAreaRect;
}

export interface WorkAreaScreen {
  getPrimaryDisplay(): WorkAreaDisplay;
  getDisplayMatching(rect: WorkAreaRect): WorkAreaDisplay;
}

export function shouldTreatPersistedBoundsAsMaximized(
  state: PersistedWindowGeometry,
  screenApi: WorkAreaScreen,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32' || state.isMaximized === true || state.isFullScreen === true) {
    return false;
  }
  if (![state.x, state.y, state.width, state.height].every(Number.isFinite)) return false;
  const display =
    state.width > 0 && state.height > 0
      ? screenApi.getDisplayMatching(state)
      : screenApi.getPrimaryDisplay();
  return boundsFillWorkArea(state, display.workArea);
}

export interface WindowRestorePlan {
  restoreMaximized: boolean;
  replaceWithDefaultSize: boolean;
}

export function planWindowRestore(
  state: PersistedWindowGeometry,
  screenApi: WorkAreaScreen,
  options: { restoringMacFullscreen?: boolean; platform?: NodeJS.Platform } = {},
): WindowRestorePlan {
  if (options.restoringMacFullscreen) {
    return { restoreMaximized: false, replaceWithDefaultSize: false };
  }
  const alreadyMaximized = state.isMaximized === true;
  const snapFilledWorkArea =
    !alreadyMaximized &&
    shouldTreatPersistedBoundsAsMaximized(
      { ...state, isMaximized: false },
      screenApi,
      options.platform,
    );
  return {
    restoreMaximized: alreadyMaximized || snapFilledWorkArea,
    replaceWithDefaultSize: snapFilledWorkArea,
  };
}

export interface PersistableWindow {
  isMaximized(): boolean;
  isMinimized(): boolean;
  isFullScreen(): boolean;
  getBounds(): WorkAreaRect;
  getLiveBounds?(): WorkAreaRect;
  isSnapped?: () => boolean;
  on?(event: string, listener: () => void): unknown;
  removeListener?(event: string, listener: () => void): unknown;
  maximize?(): void;
  setFullScreen?(flag: boolean): void;
}

export interface PersistedBoundsDecision {
  bounds: WorkAreaRect | null;
  reportMaximized: boolean;
}

export function persistedBoundsDecision(
  win: PersistableWindow,
  previousNormalBounds: WorkAreaRect | null,
  screenApi: Pick<WorkAreaScreen, 'getDisplayMatching'>,
  platform: NodeJS.Platform = process.platform,
): PersistedBoundsDecision {
  if (platform !== 'win32' || win.isMaximized() || win.isFullScreen()) {
    return { bounds: null, reportMaximized: false };
  }
  if (win.isMinimized()) {
    return { bounds: null, reportMaximized: false };
  }
  const bounds = win.getBounds();
  const fillsWorkArea = boundsFillWorkArea(bounds, screenApi.getDisplayMatching(bounds).workArea);
  if (!fillsWorkArea) return { bounds: null, reportMaximized: false };
  return { bounds: previousNormalBounds ?? bounds, reportMaximized: true };
}

export function rectInsideWorkArea(rect: WorkAreaRect, workArea: WorkAreaRect): boolean {
  return (
    rect.x >= workArea.x &&
    rect.y >= workArea.y &&
    rect.x + rect.width <= workArea.x + workArea.width &&
    rect.y + rect.height <= workArea.y + workArea.height
  );
}

function fitRestoreSize(size: number, workAreaSize: number, minimum: number): number {
  if (size < workAreaSize) return size;
  if (workAreaSize >= minimum) {
    const capped = Math.min(Math.max(minimum, Math.min(size, workAreaSize)), workAreaSize);
    return capped === workAreaSize && minimum < workAreaSize ? capped - 1 : capped;
  }
  return Math.min(size, Math.max(0, workAreaSize - RESTORE_INSET));
}

function nearWorkAreaSize(size: number, workAreaSize: number): boolean {
  return size >= workAreaSize - WORK_AREA_FILL_TOLERANCE_PX;
}

export function placeOntoLiveDisplay(
  bounds: WorkAreaRect,
  live: WorkAreaRect,
  screenApi: Pick<WorkAreaScreen, 'getDisplayMatching'>,
): WorkAreaRect {
  const from = screenApi.getDisplayMatching(bounds).workArea;
  const to = screenApi.getDisplayMatching(live).workArea;
  const inside = rectInsideWorkArea(bounds, from) && rectInsideWorkArea(bounds, to);
  const closeEnoughToFill =
    nearWorkAreaSize(bounds.width, to.width) && nearWorkAreaSize(bounds.height, to.height);
  if (inside && !closeEnoughToFill) return bounds;
  const width = fitRestoreSize(bounds.width, to.width, MIN_RESTORE_WIDTH);
  const height = fitRestoreSize(bounds.height, to.height, MIN_RESTORE_HEIGHT);
  const maxX = to.x + Math.max(0, to.width - width);
  const maxY = to.y + Math.max(0, to.height - height);
  return {
    x: clampToWorkArea(to.x + (bounds.x - from.x), to.x, maxX),
    y: clampToWorkArea(to.y + (bounds.y - from.y), to.y, maxY),
    width,
    height,
  };
}

function clampToWorkArea(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function fitReplacementStartupBounds(
  saved: Pick<WorkAreaRect, 'x' | 'y'>,
  size: Pick<WorkAreaRect, 'width' | 'height'>,
  workArea: WorkAreaRect,
  minimum: { width: number; height: number } = {
    width: MIN_RESTORE_WIDTH,
    height: MIN_RESTORE_HEIGHT,
  },
): WorkAreaRect {
  const width = fitRestoreSize(size.width, workArea.width, minimum.width);
  const height = fitRestoreSize(size.height, workArea.height, minimum.height);
  return {
    x: clampToWorkArea(saved.x, workArea.x, workArea.x + Math.max(0, workArea.width - width)),
    y: clampToWorkArea(saved.y, workArea.y, workArea.y + Math.max(0, workArea.height - height)),
    width,
    height,
  };
}

export function normalBoundsForPersistence(
  win: PersistableWindow,
  previousNormalBounds: WorkAreaRect | null,
  screenApi: Pick<WorkAreaScreen, 'getDisplayMatching'>,
  platform: NodeJS.Platform = process.platform,
): WorkAreaRect | null {
  return persistedBoundsDecision(win, previousNormalBounds, screenApi, platform).bounds;
}

export function commitReplacedNormalBounds<T extends PersistableWindow>(
  windowState: { saveState(win: T): void },
  win: T,
): void {
  if (win.isMaximized() || win.isMinimized() || win.isFullScreen()) return;
  windowState.saveState(win);
}

export interface ManagedWindowState {
  manage(win: PersistableWindow): void;
}

export function windowStateView(
  win: PersistableWindow,
  getBounds: () => WorkAreaRect,
  reportMaximized: () => boolean = () => false,
): PersistableWindow {
  return {
    isMaximized: () => reportMaximized() || win.isMaximized(),
    isMinimized: () => win.isMinimized(),
    isFullScreen: () => win.isFullScreen(),
    isSnapped: () => win.isSnapped?.() === true,
    getBounds,
    on: win.on ? (event, listener) => win.on?.(event, listener) : undefined,
    removeListener: win.removeListener
      ? (event, listener) => win.removeListener?.(event, listener)
      : undefined,
    maximize: win.maximize ? () => win.maximize?.() : undefined,
    setFullScreen: win.setFullScreen ? (flag) => win.setFullScreen?.(flag) : undefined,
  };
}

export function manageWindowStatePreservingNormalBounds(
  windowState: ManagedWindowState,
  win: PersistableWindow,
  screenApi: Pick<WorkAreaScreen, 'getDisplayMatching'>,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'win32') {
    windowState.manage(windowStateView(win, () => win.getBounds()));
    return;
  }
  const liveRect = () => (win.getLiveBounds ? win.getLiveBounds() : win.getBounds());
  let previousNormalBounds: WorkAreaRect | null = persistedBoundsDecision(
    windowStateView(win, liveRect),
    null,
    screenApi,
    platform,
  ).reportMaximized
    ? null
    : { ...win.getBounds() };
  let syntheticMaximized = persistedBoundsDecision(
    windowStateView(win, liveRect),
    null,
    screenApi,
    platform,
  ).reportMaximized;
  const originalGetBounds = liveRect;
  let copyBoundsReads = 0;
  const boundsForKeeper = () => {
    const live = originalGetBounds();
    if (win.isMinimized()) return previousNormalBounds ?? win.getBounds();
    const decision = persistedBoundsDecision(
      windowStateView(win, () => live),
      previousNormalBounds,
      screenApi,
      platform,
    );
    if (!decision.bounds) return win.getBounds();
    const relocated = placeOntoLiveDisplay(decision.bounds, live, screenApi);
    if (relocated !== decision.bounds) {
      previousNormalBounds = relocated;
      copyBoundsReads = 2;
    }
    return relocated;
  };
  const remember = () => {
    if (win.isMaximized() || win.isMinimized() || win.isFullScreen()) return;
    const live = originalGetBounds();
    const filling = persistedBoundsDecision(
      windowStateView(win, () => live),
      null,
      screenApi,
      platform,
    ).reportMaximized;
    if (filling && previousNormalBounds) {
      const relocated = placeOntoLiveDisplay(previousNormalBounds, live, screenApi);
      if (relocated !== previousNormalBounds) {
        previousNormalBounds = relocated;
        copyBoundsReads = 2;
      }
    }
    syntheticMaximized = filling;
    if (filling) return;
    previousNormalBounds = { ...win.getBounds() };
  };
  const liveFillsWorkArea = () =>
    persistedBoundsDecision(
      windowStateView(win, originalGetBounds),
      previousNormalBounds,
      screenApi,
      platform,
    ).reportMaximized;
  const reportMaximized = () => {
    if (win.isMinimized()) return syntheticMaximized;
    if (copyBoundsReads > 0) {
      copyBoundsReads -= 1;
      if (copyBoundsReads === 1) return false;
    }
    return liveFillsWorkArea();
  };
  const view = windowStateView(win, boundsForKeeper, reportMaximized);
  windowState.manage(view);
  view.on?.('resize', remember);
  view.on?.('move', remember);
}
