/**
 * navigationGestures —— 跨平台前进/后退手势与侧键导航的共享协议与纯状态机。
 *
 * 供主窗 Renderer（任务浏览栈）与右侧栏内置浏览器 Guest Preload（网页历史）共用：
 *  - 零 Electron / React 依赖，可同时在主进程、Preload、Renderer 与单测中直接复用。
 *  - 统一处理双指水平滑动（macOS / Windows Precision Touchpad / Linux Wayland，
 *    以及 X11 静默超时兜底）、横向滚动容器避让、惯性尾滑去重与离散鼠标滚轮过滤。
 */

/** 主进程 → 宿主窗口 Renderer：系统级前进/后退手势与触摸滚动生命周期信号。
 *  使用 `window-` 前缀，遵循本地窗口 UI 事件约定（不进 device-link allowlist）。 */
export const WINDOW_NAVIGATION_GESTURE_CHANNEL = 'window-navigation-gesture';

/** 主进程 → 内置浏览器 Guest Preload：guest webContents 的滚动手势边界信号。 */
export const GUEST_SCROLL_LIFECYCLE_CHANNEL = 'rsb:browser-scroll-lifecycle';
export const RSB_POPUP_SWIPE_ENABLE_CHANNEL = 'rsb:popup-swipe-enable';

/** 内置浏览器 Guest Preload → 宿主 `<webview>` `ipc-message`：手势进度与触发信号。 */
export const RSB_BROWSER_SWIPE_HOST_CHANNEL = 'rsb:browser-swipe';

export type NavigationGestureDirection = 'back' | 'forward';

export type ScrollEndReason = 'end' | 'fling' | 'cancel';

export type WindowNavigationGestureEvent =
  | {
      type: 'navigate';
      direction: NavigationGestureDirection;
      source: 'swipe' | 'app-command';
    }
  | { type: 'scroll-begin'; exact?: boolean }
  | { type: 'scroll-end'; reason: ScrollEndReason; exact?: boolean }
  | { type: 'momentum-end' };

export type GuestScrollLifecycleEvent =
  | { type: 'scroll-begin'; exact?: boolean }
  | { type: 'scroll-end'; reason: ScrollEndReason; exact?: boolean }
  | { type: 'momentum-end' };

export type GuestBrowserSwipeMessage =
  | {
      type: 'progress';
      direction: NavigationGestureDirection;
      /** 0..1 归一化进度，1 表示已达松手触发阈值。 */
      progress: number;
      ready: boolean;
    }
  | { type: 'end' }
  | {
      type: 'navigate';
      direction: NavigationGestureDirection;
      source: 'wheel' | 'mouse' | 'keyboard';
    };

export interface SwipeIndicatorState {
  direction: NavigationGestureDirection;
  /** 0..1 归一化进度。 */
  progress: number;
  /** 达到阈值，松手即触发导航。 */
  ready: boolean;
}

export function isNavigationGestureDirection(
  value: unknown,
): value is NavigationGestureDirection {
  return value === 'back' || value === 'forward';
}

export function parseWindowNavigationGestureEvent(
  raw: unknown,
): WindowNavigationGestureEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (record.type === 'scroll-begin') {
    return record.exact === true ? { type: 'scroll-begin', exact: true } : { type: 'scroll-begin' };
  }
  if (
    record.type === 'scroll-end' &&
    (record.reason === 'end' || record.reason === 'fling' || record.reason === 'cancel')
  ) {
    return record.exact === true
      ? { type: 'scroll-end', reason: record.reason, exact: true }
      : { type: 'scroll-end', reason: record.reason };
  }
  if (record.type === 'momentum-end') {
    return { type: 'momentum-end' };
  }
  if (
    record.type === 'navigate' &&
    isNavigationGestureDirection(record.direction) &&
    (record.source === 'swipe' || record.source === 'app-command')
  ) {
    return {
      type: 'navigate',
      direction: record.direction,
      source: record.source,
    };
  }
  return null;
}

export function parseGuestScrollLifecycleEvent(
  raw: unknown,
): GuestScrollLifecycleEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (record.type === 'scroll-begin') {
    return record.exact === true ? { type: 'scroll-begin', exact: true } : { type: 'scroll-begin' };
  }
  if (
    record.type === 'scroll-end' &&
    (record.reason === 'end' || record.reason === 'fling' || record.reason === 'cancel')
  ) {
    return record.exact === true
      ? { type: 'scroll-end', reason: record.reason, exact: true }
      : { type: 'scroll-end', reason: record.reason };
  }
  if (record.type === 'momentum-end') {
    return { type: 'momentum-end' };
  }
  return null;
}

export function parseGuestBrowserSwipeMessage(
  raw: unknown,
): GuestBrowserSwipeMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (record.type === 'end') return { type: 'end' };
  if (
    record.type === 'progress' &&
    isNavigationGestureDirection(record.direction) &&
    typeof record.progress === 'number' &&
    Number.isFinite(record.progress) &&
    typeof record.ready === 'boolean'
  ) {
    return {
      type: 'progress',
      direction: record.direction,
      progress: Math.max(0, Math.min(1, record.progress)),
      ready: record.ready,
    };
  }
  if (
    record.type === 'navigate' &&
    isNavigationGestureDirection(record.direction) &&
    (record.source === 'wheel' || record.source === 'mouse' || record.source === 'keyboard')
  ) {
    return {
      type: 'navigate',
      direction: record.direction,
      source: record.source,
    };
  }
  return null;
}

/** 鼠标侧键（XButton1 / XButton2）到导航方向的映射。 */
export function mouseButtonToNavigationDirection(
  button: number,
): NavigationGestureDirection | null {
  if (button === 3) return 'back';
  if (button === 4) return 'forward';
  return null;
}

/** 多媒体键盘硬件键（BrowserBack / BrowserForward）到导航方向的映射。 */
export function hardwareKeyToNavigationDirection(
  key: string,
): NavigationGestureDirection | null {
  if (key === 'BrowserBack') return 'back';
  if (key === 'BrowserForward') return 'forward';
  return null;
}

/**
 * 沿事件目标向上检查：手势起手时是否存在应优先接管横向滑动的容器或排除区域。
 *
 * 规则与 Safari / Chrome 一致：
 *  1) 命中排除控件（终端、弹窗/灯箱、滑杆、原生触控板画布、显式 opt-out）→ 锁定不翻页。
 *  2) 命中横向溢出且带有 `overscroll-behavior-x: contain|none` 的容器（如横向标签栏）→ 锁定不翻页。
 *  3) 命中当前仍能沿手势方向继续横向滚动的容器（代码块、表格、Diff、CodeMirror 等）→ 锁定不翻页。
 *     已经在滚动边界时（如 `scrollLeft === 0` 且向右滑后退），允许进入手势跟踪。
 */
export function isHorizontalSwipeBlockedByTarget(
  target: HorizontalSwipeTarget,
  direction: NavigationGestureDirection,
  options?: { excludeDialogs?: boolean },
): boolean {
  if (typeof Element === 'undefined') return false;
  const excludeDialogs = options?.excludeDialogs ?? true;
  const getStyle =
    typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle.bind(window)
      : null;

  const path: readonly EventTarget[] = Array.isArray(target) ? target : [];
  const blocks = (current: Element): boolean => {
    if (
      current.hasAttribute('data-swipe-nav-ignore') ||
      current.hasAttribute('data-cindy-trackpad') ||
      current.classList.contains('xterm') ||
      current.tagName === 'WEBVIEW'
    ) {
      return true;
    }
    if (
      current.tagName === 'INPUT' &&
      (current as HTMLInputElement).type === 'range'
    ) {
      return true;
    }
    const role = current.getAttribute('role');
    if (role === 'slider') return true;
    if (
      excludeDialogs &&
      (role === 'dialog' ||
        role === 'alertdialog' ||
        current.getAttribute('aria-modal') === 'true' ||
        current.classList.contains('modal-panel'))
    ) {
      return true;
    }

    if (current instanceof HTMLElement) {
      const maxScrollLeft = current.scrollWidth - current.clientWidth;
      if (maxScrollLeft > 1) {
        const style = getStyle ? getStyle(current) : null;
        const overflowX = style?.overflowX ?? '';
        const isScrollable =
          overflowX === 'auto' ||
          overflowX === 'scroll' ||
          overflowX === 'overlay' ||
          current === document.documentElement ||
          current === document.body;
        if (isScrollable) {
          const overscrollX = style?.overscrollBehaviorX ?? '';
          if (overscrollX === 'none' || overscrollX === 'contain') {
            return true;
          }
          const offsetFromLeft = current.scrollLeft + (style?.direction === 'rtl' ? maxScrollLeft : 0);
          if (direction === 'back' && offsetFromLeft > 1) {
            return true;
          }
          if (direction === 'forward' && offsetFromLeft < maxScrollLeft - 1) {
            return true;
          }
        }
      }
    }
    return false;
  };
  if (path.length) return path.some((entry) => entry instanceof Element && blocks(entry));
  let current = target instanceof Element ? target : null;
  while (current) {
    if (blocks(current)) return true;
    current = current.parentElement;
  }
  return false;
}

type HorizontalSwipeTarget = EventTarget | readonly EventTarget[] | null;

export interface HorizontalSwipeWheelInput {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  buttons?: number;
  defaultPrevented?: boolean;
  target: HorizontalSwipeTarget;
}

export interface HorizontalSwipeGestureOptions {
  /** 达到高亮就绪（松手即切）所需的有效水平累积位移（px），默认 84。 */
  commitThresholdPx?: number;
  /** 起手方向判定死区（px），默认 8。 */
  activationThresholdPx?: number;
  /** 水平位移相对垂直位移的最小倍数，默认 1.4。 */
  axisRatio?: number;
  /** 触发导航所需的最少连续 wheel 采样帧数（过滤离散鼠标左右拨轮单格跳变），默认 2。 */
  minSamples?: number;
  /** 未收到 scroll-begin 时的结算静默超时（ms），默认 90。 */
  idleEndMs?: number;
  /** 触发后忽略惯性尾滑的静默解锁毫秒数，默认 150。 */
  momentumSilenceMs?: number;
  /** 触发后最短冷却时间（ms），防止一次快滑或回弹连跳两格，默认 220。 */
  postTriggerCooldownMs?: number;
  /** 返回当前方向是否允许导航（到栈边界返回 false，此时不弹指示器也不触发）。 */
  canNavigate: (direction: NavigationGestureDirection) => boolean;
  /** 返回光标下目标是否应优先消费横向滚动或禁止手势。 */
  isBlockedTarget: (
    target: HorizontalSwipeTarget,
    direction: NavigationGestureDirection,
  ) => boolean;
  /** 可选全局拦截条件（如交互锁定 / 评论模式开启）。 */
  isDisabled?: () => boolean;
  onProgress: (state: SwipeIndicatorState) => void;
  onEnd: () => void;
  onTrigger: (direction: NavigationGestureDirection) => void;
  now?: () => number;
}

export interface HorizontalSwipeGestureController {
  onWheel: (input: HorizontalSwipeWheelInput) => void;
  onScrollBegin: (exact?: boolean) => void;
  onScrollEnd: (reason: ScrollEndReason, exact?: boolean) => void;
  onMomentumEnd: () => void;
  cancel: () => void;
  dispose: () => void;
}

type GesturePhase = 'idle' | 'evaluating' | 'tracking' | 'locked-scroll' | 'cooldown';

/**
 * 水平双指滑动手势状态机（对齐浏览器松手结算体验）。
 *
 * 状态转移：
 *   idle → evaluating（起手采样）
 *     ├─ 垂直主导 / 修饰键 / 非像素滚轮 / 命中横向可滚容器 / 方向不可导航 → locked-scroll（整次手势放行）
 *     └─ 水平主导且可导航 → tracking（1:1 实时上报 progress；跨过 commitThresholdPx 后高亮 ready，支持回推取消）
 *   tracking（ready=true）结算时机（满足任一即切换，不等漫长惯性尾滑）：
 *     1) 收到原生 `scroll-end`（end / fling）；
 *     2) 仅在未收到 scroll-begin 时，检测惯性衰减或静默 90ms。
 *   触发后立即进入 cooldown 吞掉剩余惯性尾滑；冷却期结束后若检测到新一轮明显加速（新落指快滑）
 *   立即解锁，保证连续多次后退/前进同样顺畅。
 */
export function createHorizontalSwipeGesture(
  options: HorizontalSwipeGestureOptions,
): HorizontalSwipeGestureController {
  const commitThresholdPx = options.commitThresholdPx ?? 84;
  const maxTrackedSignedPx = commitThresholdPx * 1.35;
  const activationThresholdPx = options.activationThresholdPx ?? 8;
  const axisRatio = options.axisRatio ?? 1.4;
  const minSamples = options.minSamples ?? 2;
  const idleEndMs = options.idleEndMs ?? 90;
  const momentumSilenceMs = options.momentumSilenceMs ?? 150;
  const postTriggerCooldownMs = options.postTriggerCooldownMs ?? 220;
  const now = options.now ?? (() => Date.now());

  let phase: GesturePhase = 'idle';
  let evalDx = 0;
  let evalDy = 0;
  let sampleCount = 0;
  let direction: NavigationGestureDirection = 'back';
  let signedProgressPx = 0;
  let ready = false;
  let readySince = 0;
  let peakDeltaAlong = 0;
  let lastDeltaAlong = 0;
  let decayStreak = 0;
  let indicatorVisible = false;
  let scrollInProgress = false;
  let momentumActive = false;
  let cooldownUntil = 0;
  let lastCooldownAbsDx = Infinity;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const hideIndicator = () => {
    if (!indicatorVisible) return;
    indicatorVisible = false;
    options.onEnd();
  };

  const resetTrackingMetrics = () => {
    evalDx = 0;
    evalDy = 0;
    sampleCount = 0;
    signedProgressPx = 0;
    ready = false;
    readySince = 0;
    peakDeltaAlong = 0;
    lastDeltaAlong = 0;
    decayStreak = 0;
  };

  const resetToIdle = () => {
    clearTimer();
    phase = 'idle';
    resetTrackingMetrics();
    hideIndicator();
  };

  const scheduleTimer = (ms: number, fn: () => void) => {
    clearTimer();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      fn();
    }, ms);
  };

  const enterCooldown = () => {
    phase = 'cooldown';
    resetTrackingMetrics();
    cooldownUntil = now() + postTriggerCooldownMs;
    lastCooldownAbsDx = Infinity;
    hideIndicator();
    scheduleTimer(momentumSilenceMs, () => {
      if (phase === 'cooldown') phase = 'idle';
    });
  };

  const settleGesture = (allowCommit: boolean) => {
    clearTimer();
    if (
      allowCommit &&
      phase === 'tracking' &&
      ready &&
      sampleCount >= minSamples &&
      options.canNavigate(direction) &&
      !options.isDisabled?.()
    ) {
      const committedDirection = direction;
      enterCooldown();
      options.onTrigger(committedDirection);
      return;
    }
    if (phase === 'cooldown') {
      scheduleTimer(momentumSilenceMs, () => {
        if (phase === 'cooldown') phase = 'idle';
      });
      return;
    }
    resetToIdle();
  };

  const emitProgress = () => {
    const progress = Math.max(0, Math.min(1, signedProgressPx / commitThresholdPx));
    const nextReady = signedProgressPx >= commitThresholdPx && sampleCount >= minSamples;
    if (nextReady && !ready) {
      readySince = now();
      decayStreak = 0;
    } else if (!nextReady) {
      readySince = 0;
      decayStreak = 0;
    }
    ready = nextReady;
    indicatorVisible = true;
    options.onProgress({
      direction,
      progress,
      ready: nextReady,
    });
  };

  const detectFlickRelease = (deltaAlongDirection: number): boolean => {
    if (!ready) return false;
    if (deltaAlongDirection <= 0) {
      decayStreak = 0;
      lastDeltaAlong = 0;
      return false;
    }
    if (deltaAlongDirection > peakDeltaAlong) {
      peakDeltaAlong = deltaAlongDirection;
    }
    if (lastDeltaAlong > 0 && deltaAlongDirection < lastDeltaAlong) {
      decayStreak += 1;
    } else if (deltaAlongDirection > lastDeltaAlong) {
      decayStreak = 0;
    }
    lastDeltaAlong = deltaAlongDirection;

    // 手指抬起进入 macOS 惯性滑行时，帧位移呈单调递减；
    // 连续 3 帧递减且已回落到峰值 60% 以下（或 ≤ 12px），或就绪后落入极小尾帧（≤ 4px）即判定划完松手。
    const slowedEnough = deltaAlongDirection <= Math.max(12, peakDeltaAlong * 0.6);
    if (decayStreak >= 3 && slowedEnough) {
      return true;
    }
    if (deltaAlongDirection <= 4 && now() - readySince >= 35) {
      return true;
    }
    return false;
  };

  return {
    onScrollBegin(exact = false) {
      if (!exact && phase === 'cooldown' && now() < cooldownUntil) return;
      resetToIdle();
      scrollInProgress = true;
      momentumActive = false;
    },

    onScrollEnd(reason, exact = false) {
      scrollInProgress = false;
      if (exact) {
        if (reason === 'cancel') {
          momentumActive = false;
          resetToIdle();
          return;
        }
        if (reason === 'fling') {
          momentumActive = true;
          if (phase === 'tracking') {
            settleGesture(true);
          } else if (phase === 'evaluating' || phase === 'locked-scroll') {
            resetToIdle();
          }
          return;
        }
        // reason === 'end'：AppKit NSEventPhaseEnded，手指真正离开触控板的精确时刻。
        if (phase === 'tracking') {
          settleGesture(true);
        } else if (phase === 'evaluating' || phase === 'locked-scroll') {
          resetToIdle();
        }
        return;
      }

      if (reason === 'cancel') {
        if (phase === 'cooldown') {
          if (now() >= cooldownUntil) {
            clearTimer();
            phase = 'idle';
          }
          return;
        }
        resetToIdle();
        return;
      }
      if (phase === 'cooldown') {
        scheduleTimer(momentumSilenceMs, () => {
          if (phase === 'cooldown') phase = 'idle';
        });
        return;
      }
      if (phase === 'tracking') {
        settleGesture(true);
      } else if (phase === 'evaluating' || phase === 'locked-scroll') {
        resetToIdle();
      }
    },

    onMomentumEnd() {
      momentumActive = false;
      if (phase === 'cooldown') {
        clearTimer();
        phase = 'idle';
      }
    },

    onWheel(input) {
      if (options.isDisabled?.()) {
        if (phase !== 'idle') resetToIdle();
        return;
      }

      // 原生 AppKit 明确处于抬手惯性阶段：完全忽略，绝不误开新一轮手势。
      if (momentumActive && !scrollInProgress) {
        return;
      }

      if (phase === 'cooldown') {
        const absDx = Math.abs(input.deltaX);
        // 冷却期结束后若位移突然明显加速（新落指发起二次滑动），立刻解锁，不卡连滑。
        if (
          now() >= cooldownUntil &&
          Number.isFinite(absDx) &&
          absDx >= 12 &&
          absDx > lastCooldownAbsDx * 1.8
        ) {
          clearTimer();
          phase = 'idle';
        } else {
          if (Number.isFinite(absDx)) {
            lastCooldownAbsDx = Math.min(lastCooldownAbsDx, absDx);
          }
          scheduleTimer(momentumSilenceMs, () => {
            if (phase === 'cooldown') phase = 'idle';
          });
          return;
        }
      }

      // 修饰键（Shift 横滚、Ctrl 捏合缩放等）、按键拖拽、非像素模式一律放行给页面。
      if (
        input.defaultPrevented ||
        input.deltaMode !== 0 ||
        input.ctrlKey ||
        input.metaKey ||
        input.altKey ||
        input.shiftKey ||
        (input.buttons !== undefined && input.buttons !== 0)
      ) {
        if (phase === 'tracking') {
          resetToIdle();
        }
        phase = 'locked-scroll';
        if (!scrollInProgress) scheduleTimer(idleEndMs, resetToIdle);
        return;
      }

      const { deltaX, deltaY } = input;
      if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) return;
      if (deltaX === 0 && deltaY === 0) return;

      if (phase === 'locked-scroll') {
        if (!scrollInProgress) scheduleTimer(idleEndMs, resetToIdle);
        return;
      }

      if (phase === 'idle') {
        phase = 'evaluating';
        resetTrackingMetrics();
      }

      if (phase === 'evaluating') {
        evalDx += deltaX;
        evalDy += deltaY;
        sampleCount += 1;

        const absX = Math.abs(evalDx);
        const absY = Math.abs(evalDy);

        // 只要垂直位移先到阈值或明显占优，立刻锁定普通纵向滚动，整次手势绝不误翻页。
        if (absY >= activationThresholdPx && absX < absY * axisRatio) {
          phase = 'locked-scroll';
          if (!scrollInProgress) scheduleTimer(idleEndMs, resetToIdle);
          return;
        }

        if (absX >= activationThresholdPx) {
          if (absX < absY * axisRatio) {
            phase = 'locked-scroll';
            if (!scrollInProgress) scheduleTimer(idleEndMs, resetToIdle);
            return;
          }
          const candidate: NavigationGestureDirection = evalDx < 0 ? 'back' : 'forward';
          if (
            !options.canNavigate(candidate) ||
            options.isBlockedTarget(input.target, candidate)
          ) {
            phase = 'locked-scroll';
            if (!scrollInProgress) scheduleTimer(idleEndMs, resetToIdle);
            return;
          }
          phase = 'tracking';
          direction = candidate;
          signedProgressPx = Math.min(maxTrackedSignedPx, absX);
          const along = candidate === 'back' ? -deltaX : deltaX;
          peakDeltaAlong = Math.max(0, along);
          lastDeltaAlong = Math.max(0, along);
          emitProgress();
          if (!scrollInProgress) scheduleTimer(idleEndMs, () => settleGesture(true));
          return;
        }

        if (!scrollInProgress) scheduleTimer(idleEndMs, resetToIdle);
        return;
      }

      // phase === 'tracking'
      sampleCount += 1;
      // 方向归一化：back 对应 deltaX < 0，forward 对应 deltaX > 0。
      const deltaAlongDirection = direction === 'back' ? -deltaX : deltaX;
      signedProgressPx = Math.max(
        0,
        Math.min(maxTrackedSignedPx, signedProgressPx + deltaAlongDirection),
      );
      emitProgress();
      if (!scrollInProgress) {
        if (detectFlickRelease(deltaAlongDirection)) {
          settleGesture(true);
          return;
        }
        scheduleTimer(idleEndMs, () => settleGesture(true));
      }
    },

    cancel() {
      scrollInProgress = false;
      momentumActive = false;
      resetToIdle();
    },

    dispose() {
      clearTimer();
      scrollInProgress = false;
      momentumActive = false;
      indicatorVisible = false;
      phase = 'idle';
    },
  };
}
