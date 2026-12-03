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

/**
 * 上限由计时器兜底, 不靠动画帧检查: 主窗被别的应用完全遮住时 rAF 会暂停 (后台节流),
 * 只在帧回调里看时间会一直挂到用户切回 Cindy 才开始截图。
 */
function waitForSuggestionPanelGone(): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, PANEL_CLOSE_LIMIT_MS);
    void (async () => {
      while (!done && document.querySelector(PANEL_SELECTOR)) await nextFrame();
      if (!done) await nextFrame();
      if (!done) await nextFrame();
      finish();
    })();
  });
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
 * 隐藏的保活页面、被零宽布局容器裁掉的面板也挂着输入框, 所以只认此刻真正露出来的;
 * 同时露出多个时取用户最近真正聚焦过的那个 (按元素记, 换草稿键也不丢),
 * 都没聚焦过才按登记先后取最新的 —— 登记顺序不能盖过真实的聚焦顺序。登记前就已持有的
 * 焦点在登记时补记。输入框处在发送 / 交接锁定中时, 由投递方延后写入 (见 isComposerDraftLocked)。
 */
interface ComposerTarget {
  draftKey: string;
  element: () => HTMLElement | null;
  isLocked: () => boolean;
  registeredAt: number;
}

const composerTargets = new Set<ComposerTarget>();
const lastFocusedAt = new WeakMap<HTMLElement, number>();
let seq = 0;
let focusListenerInstalled = false;

function markFocusedComposer(event: FocusEvent): void {
  const node = event.target as Node | null;
  if (typeof node?.nodeType !== 'number') return;
  for (const target of composerTargets) {
    const element = target.element();
    if (element?.contains(node)) lastFocusedAt.set(element, ++seq);
  }
}

/** ChatInput 挂载 / 换草稿键时登记; 返回注销函数。 */
export function registerComposerTarget(
  draftKey: string,
  element: () => HTMLElement | null,
  isLocked: () => boolean = () => false,
): () => void {
  if (!focusListenerInstalled && typeof document !== 'undefined') {
    focusListenerInstalled = true;
    document.addEventListener('focusin', markFocusedComposer, true);
  }
  const target: ComposerTarget = { draftKey, element, isLocked, registeredAt: ++seq };
  composerTargets.add(target);
  // 运行时身份晚到时输入框登记得晚, 用户可能已经点进去了: 补记这次真实聚焦。
  const current = element();
  const focused = typeof document !== 'undefined' ? document.activeElement : null;
  if (current && focused && current.contains(focused)) lastFocusedAt.set(current, ++seq);
  return () => {
    composerTargets.delete(target);
  };
}

/** 元素与视口、以及所有裁切内容的祖先 (overflow 非 visible) 的交集是否还有面积。 */
function hasVisibleArea(element: HTMLElement): boolean {
  const rect = element.getBoundingClientRect();
  let { left, top, right, bottom } = rect;
  right = Math.min(right, window.innerWidth);
  bottom = Math.min(bottom, window.innerHeight);
  left = Math.max(left, 0);
  top = Math.max(top, 0);
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (right <= left || bottom <= top) return false;
    const style = getComputedStyle(parent);
    const clipX = style.overflowX !== 'visible';
    const clipY = style.overflowY !== 'visible';
    if (!clipX && !clipY) continue;
    const box = parent.getBoundingClientRect();
    if (clipX) {
      left = Math.max(left, box.left);
      right = Math.min(right, box.right);
    }
    if (clipY) {
      top = Math.max(top, box.top);
      bottom = Math.min(bottom, box.bottom);
    }
  }
  return right > left && bottom > top;
}

function isComposerVisible(element: HTMLElement | null): element is HTMLElement {
  if (!element?.isConnected) return false;
  if (typeof element.checkVisibility === 'function'
    && !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
  return hasVisibleArea(element);
}

/** 当前可见输入框的草稿键; 没有可见的输入框时返回 null。 */
export function resolveVisibleComposerDraftKey(): string | null {
  let best: { target: ComposerTarget; focusedAt: number } | null = null;
  for (const target of composerTargets) {
    const element = target.element();
    if (!isComposerVisible(element)) continue;
    const focusedAt = lastFocusedAt.get(element) ?? 0;
    if (!best || focusedAt > best.focusedAt
      || (focusedAt === best.focusedAt && target.registeredAt > best.target.registeredAt)) {
      best = { target, focusedAt };
    }
  }
  return best?.target.draftKey ?? null;
}

/** 该草稿键的输入框是否正处在发送 / 交接锁定中 (此时写入的附件会随草稿交接被清掉)。 */
export function isComposerDraftLocked(draftKey: string): boolean {
  for (const target of composerTargets) {
    if (target.draftKey === draftKey && target.isLocked()) return true;
  }
  return false;
}
