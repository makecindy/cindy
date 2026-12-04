/**
 * 测试价值
 * - 生产入口与可观察结果：`createStartupReveal`（bootstrap-electron 冷启动呈现主窗口
 *   的唯一决策点）；可观察结果是主窗口被显示给用户这件事只发生一次，且在
 *   `ready-to-show` 不来时也会发生。
 * - Bug／规则依据：#13996。Ubuntu GNOME Wayland 下首次点图标后主窗口一直不出现，
 *   必须再点一次（第二个实例的 `show()` 才把窗口映射上）。冷启动只有 `ready-to-show`
 *   一个触发点，而它是渲染首帧的回声 —— 窗口从没显示过时可能永远没有首帧。
 * - 现有覆盖缺口：之前没有测试覆盖「冷启动主窗口何时被显示」这条路径，
 *   `mainWindowFullscreenStartup.test.ts` 只覆盖显示之后的全屏恢复。
 * - 最小失败输入：`ready-to-show` 永不到达（窗口从没显示 → 没有首帧），修复前主窗口
 *   永远不显示；修复后文档加载完 + 兜底延迟到达时窗口照样显示一次。
 * - tier：unit（进程内依赖注入 + 假定时器，不需要真实桌面）。
 * - 实测耗时：本机单独运行约 1 秒（`pnpm --dir apps/desktop exec vitest run <本文件>`）。
 */
import { describe, expect, it, vi } from 'vitest';

import {
  createStartupReveal,
  type StartupRevealTrigger,
} from '../mainWindowStartupReveal';

interface FakeTimer {
  callback: () => void;
  delayMs: number;
  cancelled: boolean;
}

function createHarness(options: { destroyed?: boolean } = {}) {
  const timers: FakeTimer[] = [];
  const revealed: StartupRevealTrigger[] = [];
  const window = { isDestroyed: vi.fn(() => options.destroyed === true) };
  const cancel = vi.fn((handle: unknown) => {
    const timer = handle as FakeTimer;
    timer.cancelled = true;
  });

  const reveal = createStartupReveal({
    window,
    reveal: (trigger) => {
      revealed.push(trigger);
    },
    schedule: (callback, delayMs) => {
      const timer: FakeTimer = { callback, delayMs, cancelled: false };
      timers.push(timer);
      return timer;
    },
    cancel,
    fallbackDelayMs: 5_000,
  });

  return {
    revealed,
    timers,
    cancel,
    reveal,
    /** Run every fallback timer that was not cancelled. */
    runFallbacks: () => {
      for (const timer of timers) {
        if (!timer.cancelled) timer.callback();
      }
    },
  };
}

describe('createStartupReveal', () => {
  it('reveals the window once when ready-to-show arrives', () => {
    const harness = createHarness();

    harness.reveal.onReadyToShow();

    expect(harness.revealed).toEqual(['ready-to-show']);
  });

  it('cancels the pending fallback when ready-to-show arrives first', () => {
    const harness = createHarness();

    harness.reveal.onDidFinishLoad();
    harness.reveal.onReadyToShow();
    harness.runFallbacks();

    expect(harness.revealed).toEqual(['ready-to-show']);
    expect(harness.cancel).toHaveBeenCalledOnce();
  });

  it('reveals the window anyway when ready-to-show never arrives', () => {
    const harness = createHarness();

    harness.reveal.onDidFinishLoad();

    expect(harness.timers).toHaveLength(1);
    expect(harness.timers[0]?.delayMs).toBe(5_000);
    expect(harness.revealed).toEqual([]);

    harness.runFallbacks();

    expect(harness.revealed).toEqual(['load-timeout']);
  });

  it('does not reveal twice when ready-to-show arrives after the fallback', () => {
    const harness = createHarness();

    harness.reveal.onDidFinishLoad();
    harness.runFallbacks();
    harness.reveal.onReadyToShow();

    expect(harness.revealed).toEqual(['load-timeout']);
  });

  it('does not reveal a window that was destroyed before the fallback', () => {
    const harness = createHarness({ destroyed: true });

    harness.reveal.onDidFinishLoad();
    harness.runFallbacks();

    expect(harness.revealed).toEqual([]);
  });
});
