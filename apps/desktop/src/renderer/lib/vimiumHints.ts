import { isEditableKeyboardTarget } from '@/lib/editableKeyboardTarget';
import {
  VIM_MODE_DOM_ATTR,
  getVimModeEnabled,
  isVimHintsActive,
} from '@/lib/vimModePreference';

export const DEFAULT_VIMIUM_HINT_ALPHABET = 'sadfjklewcmpgh';

export const VIMIUM_OVERLAY_ATTR = 'data-vim-hints-overlay';

const COMPOSER_COMMAND_MODE_SELECTOR = `[${VIM_MODE_DOM_ATTR}="normal"], [${VIM_MODE_DOM_ATTR}="visual"]`;

export interface VimiumHintTarget {
  element: HTMLElement;
  label: string;
  rect: { left: number; top: number; width: number; height: number };
}

const VIMIUM_CLICKABLE_SELECTOR = [
  'a[href]',
  'button',
  'summary',
  'input:not([type="hidden"])',
  'textarea',
  'select',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="treeitem"]',
  '[role="combobox"]',
  '[contenteditable="true"]',
  '[data-vim-clickable]',
].join(',');

const TOP_MODAL_SELECTOR = '[role="dialog"], [role="alertdialog"]';
const FLOATING_POPPER_SELECTOR = '[data-radix-popper-content-wrapper], [data-morph-side]';

export function generateHintLabels(
  count: number,
  alphabet: string = DEFAULT_VIMIUM_HINT_ALPHABET,
): string[] {
  if (count <= 0) return [];
  const chars = Array.from(new Set(alphabet.toLowerCase().split('')));
  if (chars.length === 0) return [];
  if (chars.length === 1) {
    return Array.from({ length: count }, (_, idx) => chars[0].repeat(idx + 1));
  }

  const pool: string[] = [...chars];
  while (pool.length < count) {
    let minLen = Infinity;
    for (const item of pool) {
      if (item.length < minLen) minLen = item.length;
    }
    let expandIndex = -1;
    for (let i = pool.length - 1; i >= 0; i--) {
      if (pool[i].length === minLen) {
        expandIndex = i;
        break;
      }
    }
    const [prefix] = pool.splice(expandIndex, 1);
    for (const ch of chars) {
      pool.push(prefix + ch);
    }
  }

  return pool.slice(0, count);
}

function isTargetInTerminal(target: EventTarget | null): boolean {
  if (target instanceof Element && target.closest('.xterm')) return true;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  return Boolean(active instanceof Element && active.closest('.xterm'));
}

function isTargetInCodeMirror(target: EventTarget | null): boolean {
  if (target instanceof Element && target.closest('.cm-editor')) return true;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  return Boolean(active instanceof Element && active.closest('.cm-editor'));
}

function isContentEditableOrEditor(el: HTMLElement): boolean {
  if (el.isContentEditable) return true;
  const ce = el.closest('[contenteditable]');
  if (ce) {
    const val = ce.getAttribute('contenteditable');
    if (val === '' || val === 'true' || val === 'plaintext-only') return true;
  }
  return false;
}

export function canTriggerVimiumHintsFromTarget(target: EventTarget | null): boolean {
  if (isTargetInTerminal(target) || isTargetInCodeMirror(target)) return false;
  const effectiveTarget =
    target instanceof HTMLElement
      ? target
      : typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  if (!effectiveTarget) return true;
  if (!isEditableKeyboardTarget(effectiveTarget) && !isContentEditableOrEditor(effectiveTarget)) {
    return true;
  }
  return effectiveTarget.closest(COMPOSER_COMMAND_MODE_SELECTOR) !== null;
}

function isElementVisible(el: HTMLElement, win: Window): boolean {
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return false;
  if (el.closest(`[${VIMIUM_OVERLAY_ATTR}], [data-vim-hint-ignore], [inert], [aria-hidden="true"]`)) {
    return false;
  }
  const style = win.getComputedStyle(el);
  if (
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    style.visibility === 'collapse' ||
    style.pointerEvents === 'none' ||
    Number.parseFloat(style.opacity || '1') <= 0.01
  ) {
    return false;
  }
  return true;
}

function findScanRoots(doc: Document, win: Window): HTMLElement[] {
  const dialogs = Array.from(doc.querySelectorAll<HTMLElement>(TOP_MODAL_SELECTOR)).filter((el) => {
    if (!isElementVisible(el, win)) return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= 4 && rect.height >= 4;
  });

  if (dialogs.length === 0) {
    return doc.body ? [doc.body] : [];
  }

  const topDialog = dialogs[dialogs.length - 1];
  const roots: HTMLElement[] = [topDialog];
  const poppers = Array.from(doc.querySelectorAll<HTMLElement>(FLOATING_POPPER_SELECTOR)).filter(
    (el) => !topDialog.contains(el) && isElementVisible(el, win),
  );
  roots.push(...poppers);
  return roots;
}

function isOccludedByForeignElement(
  el: HTMLElement,
  rect: DOMRect,
  doc: Document,
  win: Window,
): boolean {
  if (typeof doc.elementFromPoint !== 'function') return false;
  const cx = Math.max(1, Math.min(win.innerWidth - 1, rect.left + rect.width / 2));
  const cy = Math.max(1, Math.min(win.innerHeight - 1, rect.top + rect.height / 2));
  const hit = doc.elementFromPoint(cx, cy);
  if (!hit) return false;
  if (hit === doc.body || hit === doc.documentElement) return false;
  return !el.contains(hit) && !hit.contains(el);
}

export function collectClickableHintTargets(
  doc: Document = document,
  win: Window = window,
  alphabet: string = DEFAULT_VIMIUM_HINT_ALPHABET,
): VimiumHintTarget[] {
  const roots = findScanRoots(doc, win);
  if (roots.length === 0) return [];

  const viewportW = win.innerWidth || 1280;
  const viewportH = win.innerHeight || 800;
  const seen = new Set<HTMLElement>();
  const candidates: Array<{
    element: HTMLElement;
    rect: { left: number; top: number; width: number; height: number };
  }> = [];

  for (const root of roots) {
    const nodes = root.querySelectorAll<HTMLElement>(VIMIUM_CLICKABLE_SELECTOR);
    for (const el of nodes) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (!isElementVisible(el, win)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) continue;
      if (
        rect.right <= 0 ||
        rect.bottom <= 0 ||
        rect.left >= viewportW ||
        rect.top >= viewportH
      ) {
        continue;
      }
      if (isOccludedByForeignElement(el, rect, doc, win)) continue;

      const duplicateIdx = candidates.findIndex(
        (existing) =>
          Math.abs(existing.rect.left - rect.left) <= 3 &&
          Math.abs(existing.rect.top - rect.top) <= 3 &&
          Math.abs(existing.rect.width - rect.width) <= 6 &&
          Math.abs(existing.rect.height - rect.height) <= 6 &&
          (existing.element.contains(el) || el.contains(existing.element)),
      );
      if (duplicateIdx >= 0) {
        if (candidates[duplicateIdx].element.contains(el)) {
          candidates[duplicateIdx] = {
            element: el,
            rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
          };
        }
        continue;
      }

      candidates.push({
        element: el,
        rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      });
    }
  }

  candidates.sort((a, b) => {
    const rowDiff = Math.round(a.rect.top / 12) - Math.round(b.rect.top / 12);
    if (rowDiff !== 0) return rowDiff;
    return a.rect.left - b.rect.left;
  });

  const labels = generateHintLabels(candidates.length, alphabet);
  return candidates.map((candidate, index) => ({
    element: candidate.element,
    rect: candidate.rect,
    label: labels[index],
  }));
}

function isTextInputLike(el: HTMLElement): boolean {
  if (el.isContentEditable) return true;
  if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  if (el instanceof HTMLInputElement) {
    const nonTextTypes = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image']);
    return !nonTextTypes.has((el.type || 'text').toLowerCase());
  }
  return false;
}

export function activateHintTarget(element: HTMLElement): void {
  if (!element.isConnected) return;
  if (isTextInputLike(element)) {
    element.focus();
    return;
  }

  const hadPopupClosed =
    element.hasAttribute('aria-haspopup') && element.getAttribute('aria-expanded') === 'false';

  if (typeof element.focus === 'function') {
    element.focus({ preventScroll: true });
  }
  element.click();

  if (hadPopupClosed && element.getAttribute('aria-expanded') === 'false') {
    try {
      element.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerType: 'mouse',
        }),
      );
      element.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
          button: 0,
        }),
      );
    } catch {
    }
  }
}

export const VIM_STEP_SCROLL_PX = 96;

export function isTargetInComposerCommandMode(target: EventTarget | null): boolean {
  const effectiveTarget =
    target instanceof HTMLElement
      ? target
      : typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  if (!effectiveTarget) return false;
  return effectiveTarget.closest(COMPOSER_COMMAND_MODE_SELECTOR) !== null;
}

function isVerticallyScrollableElement(el: HTMLElement, win: Window): boolean {
  if (!isElementVisible(el, win)) return false;
  if (el.scrollHeight <= el.clientHeight + 2) return false;
  const style = win.getComputedStyle(el);
  const overflowY = style.overflowY;
  return overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
}

function findLargestScrollableDescendant(
  root: HTMLElement | null,
  win: Window,
  excludeSelector?: string,
): HTMLElement | null {
  if (!root) return null;
  let best: HTMLElement | null = null;
  let bestArea = -1;

  const check = (el: HTMLElement) => {
    if (excludeSelector && el.closest(excludeSelector)) return;
    if (!isVerticallyScrollableElement(el, win)) return;
    const rect = el.getBoundingClientRect();
    const area = Math.max(rect.width, el.clientWidth) * Math.max(rect.height, el.clientHeight);
    if (area <= 0) return;
    if (area > bestArea) {
      bestArea = area;
      best = el;
    }
  };

  check(root);
  const descendants = root.querySelectorAll<HTMLElement>('*');
  for (const el of descendants) {
    check(el);
  }
  return best;
}

function applyVerticalScroll(target: HTMLElement, deltaY: number): boolean {
  if (deltaY === 0) return false;
  const maxScrollTop = Math.max(0, target.scrollHeight - target.clientHeight);
  const prevTop = target.scrollTop;
  if (typeof target.scrollBy === 'function') {
    target.scrollBy({ top: deltaY, behavior: 'auto' });
    if (target.scrollTop === prevTop) {
      target.scrollTop = Math.max(0, Math.min(maxScrollTop, prevTop + deltaY));
    }
  } else {
    target.scrollTop = Math.max(0, Math.min(maxScrollTop, prevTop + deltaY));
  }
  return true;
}

export function findMainScrollContainer(
  doc: Document = document,
  win: Window = window,
): HTMLElement | null {
  const dialogs = Array.from(doc.querySelectorAll<HTMLElement>(TOP_MODAL_SELECTOR)).filter((el) => {
    if (!isElementVisible(el, win)) return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= 4 && rect.height >= 4;
  });
  if (dialogs.length > 0) {
    const topDialog = dialogs[dialogs.length - 1];
    const dialogScroller = findLargestScrollableDescendant(topDialog, win, '[data-chat-input-root]');
    if (dialogScroller) return dialogScroller;
  }

  const main = doc.querySelector<HTMLElement>('main[data-panel-drag-root="chat-main"], main');
  if (main) {
    const mainScroller = findLargestScrollableDescendant(main, win, '[data-chat-input-root]');
    if (mainScroller) return mainScroller;
  }

  const fallback = findLargestScrollableDescendant(
    doc.body,
    win,
    'aside, [data-chat-input-root], [data-vim-hints-overlay]',
  );
  if (fallback) return fallback;

  if (doc.scrollingElement instanceof HTMLElement) {
    return doc.scrollingElement;
  }
  return null;
}

export function findLeftSidebarScrollContainer(
  doc: Document = document,
  win: Window = window,
): HTMLElement | null {
  const asides = Array.from(doc.querySelectorAll<HTMLElement>('aside')).filter(
    (el) => el.getAttribute('data-panel-drag-root') !== 'right-tabs' && isElementVisible(el, win),
  );
  for (const aside of asides) {
    const scroller = findLargestScrollableDescendant(aside, win);
    if (scroller) return scroller;
  }
  return null;
}

export function scrollMainPane(
  direction: 'up' | 'down',
  mode: 'step' | 'halfPage',
  doc: Document = document,
  win: Window = window,
): boolean {
  const container = findMainScrollContainer(doc, win);
  if (!container) return false;
  const baseHeight = container.clientHeight || win.innerHeight || 600;
  const amount =
    mode === 'halfPage' ? Math.max(120, Math.round(baseHeight * 0.5)) : VIM_STEP_SCROLL_PX;
  return applyVerticalScroll(container, direction === 'down' ? amount : -amount);
}

export function scrollLeftSidebar(
  direction: 'up' | 'down',
  doc: Document = document,
  win: Window = window,
): boolean {
  const container = findLeftSidebarScrollContainer(doc, win);
  if (!container) return false;
  return applyVerticalScroll(container, direction === 'down' ? VIM_STEP_SCROLL_PX : -VIM_STEP_SCROLL_PX);
}

export function shouldYieldAppShortcutToVim(event: KeyboardEvent): boolean {
  if (!getVimModeEnabled()) return false;
  if (isVimHintsActive()) {
    if (!event.ctrlKey && !event.metaKey && !event.altKey) {
      return true;
    }
  }
  if (!canTriggerVimiumHintsFromTarget(event.target)) return false;

  const lowerKey = event.key.toLowerCase();
  if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    if (lowerKey === 'd' || lowerKey === 'u') return true;
    if (lowerKey === 'r' && isTargetInComposerCommandMode(event.target)) return true;
  }
  if (
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    (event.code === 'KeyJ' || event.code === 'KeyK' || lowerKey === 'j' || lowerKey === 'k')
  ) {
    return true;
  }
  return false;
}
