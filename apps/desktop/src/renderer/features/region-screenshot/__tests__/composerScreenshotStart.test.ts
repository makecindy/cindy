import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startComposerScreenshot } from '../composerScreenshot';

// 测试价值：输入框「+」截图要等建议面板收起再定格屏幕，但主窗被完全遮住时 rAF 会暂停，
// 等待不能因此挂住。覆盖缺口：screenshotTaskHandoff 只测投递，不测发起；
// 最小失败输入为 rAF 从不回调、推进 1000ms 后检查是否已向 main 发起截图。
// tier: unit，调用生产 startComposerScreenshot，只替换 rAF、DOM 查询与 preload 接口。
describe('composer screenshot start', () => {
  let frames: Array<() => void>;
  let panelOpen: boolean;
  let start: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    frames = [];
    panelOpen = true;
    start = vi.fn(async () => true);
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
      frames.push(callback);
      return frames.length;
    });
    vi.stubGlobal('document', { querySelector: () => (panelOpen ? {} : null) });
    vi.stubGlobal('window', { electronAPI: { regionScreenshotCompose: { start } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const runFrame = async () => {
    const pending = frames.splice(0);
    for (const callback of pending) callback();
    await vi.advanceTimersByTimeAsync(0);
  };

  it('starts at the limit while animation frames are paused', async () => {
    const started = startComposerScreenshot('draft-a');
    await vi.advanceTimersByTimeAsync(999);
    expect(start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(started).resolves.toBe(true);
    expect(start).toHaveBeenCalledWith({ draftKey: 'draft-a' });
  });

  it('does not hang on the trailing frames once the panel is gone', async () => {
    const started = startComposerScreenshot('draft-a');
    panelOpen = false;
    await runFrame();
    expect(start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(started).resolves.toBe(true);
  });

  it('starts after two frames without the panel when frames keep running', async () => {
    const started = startComposerScreenshot('draft-a');
    await runFrame();
    panelOpen = false;
    await runFrame();
    await runFrame();
    expect(start).not.toHaveBeenCalled();
    await runFrame();
    await expect(started).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
