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

export async function startComposerScreenshot(draftKey: string, hideCurrentWindow = false): Promise<boolean> {
  await waitForSuggestionPanelGone();
  const start = window.electronAPI?.regionScreenshotCompose?.start;
  if (!start) return false;
  return start(hideCurrentWindow ? { draftKey, hideCurrentWindow } : { draftKey }).catch(() => false);
}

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
  const current = element();
  const focused = typeof document !== 'undefined' ? document.activeElement : null;
  if (current && focused && current.contains(focused)) lastFocusedAt.set(current, ++seq);
  return () => {
    composerTargets.delete(target);
  };
}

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

export function isComposerDraftLocked(draftKey: string): boolean {
  for (const target of composerTargets) {
    if (target.draftKey === draftKey && target.isLocked()) return true;
  }
  return false;
}
