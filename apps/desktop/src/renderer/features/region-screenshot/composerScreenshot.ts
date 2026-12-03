/**
 * 输入框「+」菜单的「截图」入口 (主窗口侧)。
 *
 * 截图会定格当前屏幕, 所以要等「+」菜单 / @ 面板真的从屏幕上消失再发起:
 * 面板收合有动画 (MorphPopover 约 240ms 后卸载, reduced-motion 时立即卸载),
 * 卸载后再等两帧让合成器把没有面板的画面画出来。超过上限仍未卸载就照常发起,
 * 不让入口无响应。
 *
 * 只在 macOS / Windows 的主窗口提供: 截图管线的窗口识别 helper 只有这两个平台,
 * 完成后的截图只交给主窗口 (见 main/region-screenshot/compose.ts)。
 */

import { isSecondaryWindow } from '@/lib/secondaryWindow';

const PANEL_SELECTOR = '[data-composer-suggestion-panel]';
const PANEL_CLOSE_LIMIT_MS = 1000;

export function canStartComposerScreenshot(): boolean {
  const api = window.electronAPI;
  return (
    (api?.platform === 'darwin' || api?.platform === 'win32') &&
    typeof api.regionScreenshotCompose?.start === 'function' &&
    !isSecondaryWindow()
  );
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

async function waitForSuggestionPanelGone(): Promise<void> {
  const startedAt = performance.now();
  while (
    document.querySelector(PANEL_SELECTOR) &&
    performance.now() - startedAt < PANEL_CLOSE_LIMIT_MS
  ) {
    await nextFrame();
  }
  await nextFrame();
  await nextFrame();
}

/** 从输入框发起截图; 完成 (✓) 时截图添加回 `draftKey` 对应的输入框。 */
export async function startComposerScreenshot(draftKey: string): Promise<boolean> {
  await waitForSuggestionPanelGone();
  const start = window.electronAPI?.regionScreenshotCompose?.start;
  if (!start) return false;
  return start({ draftKey }).catch(() => false);
}
