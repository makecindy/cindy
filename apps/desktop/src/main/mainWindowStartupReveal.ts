/**
 * 冷启动主窗口的呈现时机 —— 决定「什么时候把窗口显示给用户」。
 *
 * 主窗口以 `show: false` 创建，等 Electron 的 `ready-to-show` 再 `show()`，这样用户
 * 不会看到没画完的一帧。但 `ready-to-show` 是**渲染首帧**的回声：窗口从没被显示过
 * 时可能永远没有首帧 —— GNOME Wayland 下合成器不给隐藏窗口发帧，首帧不来，
 * `ready-to-show` 就不来，窗口永远不显示，用户只能再点一次图标（第二个实例的
 * `show()` 才会把窗口映射上）。见 #13996。
 *
 * 所以呈现不能只押一个事件：`ready-to-show` 优先，文档加载完后再兜一个定时器。
 * 兜底只在 `ready-to-show` 没来过时才会跑，正常路径的无闪屏行为不变。
 */

/** 呈现的触发来源。`load-timeout` 表示 `ready-to-show` 没来，走了兜底。 */
export type StartupRevealTrigger = 'ready-to-show' | 'load-timeout';

export interface StartupRevealWindow {
  isDestroyed(): boolean;
}

export interface StartupRevealOptions {
  /** 要呈现的窗口。 */
  window: StartupRevealWindow;
  /** 显示窗口并跑显示后的启动工作。最多执行一次。 */
  reveal: (trigger: StartupRevealTrigger) => void;
  /** 安排兜底定时器。 */
  schedule: (callback: () => void, delayMs: number) => unknown;
  /** 取消还没触发的兜底定时器。 */
  cancel: (handle: unknown) => void;
  /** 文档加载完多久之后还没等到 `ready-to-show` 就兜底呈现。 */
  fallbackDelayMs: number;
}

export interface StartupReveal {
  /** Electron `ready-to-show`。 */
  onReadyToShow(): void;
  /** Electron `did-finish-load`。 */
  onDidFinishLoad(): void;
}

/** 呈现只做一次：`ready-to-show` 与兜底定时器谁先到算谁。 */
export function createStartupReveal(options: StartupRevealOptions): StartupReveal {
  let revealed = false;
  let fallbackHandle: unknown;

  const reveal = (trigger: StartupRevealTrigger): void => {
    if (revealed) return;
    revealed = true;
    if (fallbackHandle !== undefined) {
      options.cancel(fallbackHandle);
      fallbackHandle = undefined;
    }
    if (options.window.isDestroyed()) return;
    options.reveal(trigger);
  };

  return {
    onReadyToShow: () => reveal('ready-to-show'),
    onDidFinishLoad: () => {
      if (revealed || fallbackHandle !== undefined) return;
      fallbackHandle = options.schedule(() => {
        fallbackHandle = undefined;
        reveal('load-timeout');
      }, options.fallbackDelayMs);
    },
  };
}
