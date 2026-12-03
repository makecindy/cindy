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

/**
 * 主窗口里已挂载的输入框 (草稿键 + 输入卡片元素)。
 *
 * 快捷键截图的「添加到输入框」要落到用户眼前那个输入框实际使用的草稿键:
 * 编辑排队消息时是 `queue-edit:*`, 伙伴任务页里是嵌入的任务会话, 都不能从路由推断。
 * 隐藏的保活页面也挂着输入框, 所以只认此刻可见的; 同时可见多个时取最近获得焦点的。
 */
interface ComposerTarget {
  draftKey: string;
  element: () => HTMLElement | null;
  activeAt: number;
}

const composerTargets = new Set<ComposerTarget>();
let activitySeq = 0;
let focusListenerInstalled = false;

function markFocusedComposer(event: FocusEvent): void {
  const node = event.target;
  if (!(node instanceof Node)) return;
  for (const target of composerTargets) {
    if (target.element()?.contains(node)) target.activeAt = ++activitySeq;
  }
}

/** ChatInput 挂载 / 换草稿键时登记; 返回注销函数。 */
export function registerComposerTarget(draftKey: string, element: () => HTMLElement | null): () => void {
  if (!focusListenerInstalled && typeof document !== 'undefined') {
    focusListenerInstalled = true;
    document.addEventListener('focusin', markFocusedComposer, true);
  }
  const target: ComposerTarget = { draftKey, element, activeAt: ++activitySeq };
  composerTargets.add(target);
  return () => {
    composerTargets.delete(target);
  };
}

function isComposerVisible(element: HTMLElement | null): element is HTMLElement {
  if (!element?.isConnected) return false;
  if (typeof element.checkVisibility === 'function') {
    return element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }
  return element.getClientRects().length > 0;
}

/** 当前可见输入框的草稿键; 没有可见的输入框时返回 null。 */
export function resolveVisibleComposerDraftKey(): string | null {
  let best: ComposerTarget | null = null;
  for (const target of composerTargets) {
    if (!isComposerVisible(target.element())) continue;
    if (!best || target.activeAt > best.activeAt) best = target;
  }
  return best?.draftKey ?? null;
}
