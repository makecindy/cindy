import { useEffect } from 'react';

import './sidebar-icon-motion.css';

/**
 * Trigger for the top-left chrome / sidebar top navigation icon motion
 * (sidebar-icon-motion.css).
 *
 * A pure `:hover` trigger removes the keyframes the moment the pointer leaves, so an
 * icon left mid-way snaps back to rest. Instead, entering a control marks it with
 * `data-icon-motion` and the mark stays until that control's `sb-*` animations have
 * finished (or were cancelled), so every hover plays once and settles on its own.
 * Re-entering while it is still playing does not restart it.
 *
 * Keyboard: menu items and the inline search row also play when they receive focus
 * (Radix moves focus to the highlighted menu item), matching the previous
 * `[data-highlighted]` / `:focus-within` triggers. Plain buttons only play on hover.
 */

const SCOPE = '[data-sidebar-icon-motion]';
const TRIGGER = "[data-sidebar-icon-motion='trigger'], button, [role='menuitem']";
const FOCUS_TRIGGER = "[data-sidebar-icon-motion='trigger'], [role='menuitem']";
const PLAY_ATTR = 'data-icon-motion';
const KEYFRAME_PREFIX = 'sb-';

function isMotionAnimation(animation: Animation): boolean {
  const name = (animation as Partial<CSSAnimation>).animationName;
  return typeof name === 'string' && name.startsWith(KEYFRAME_PREFIX);
}

/** Marks `el` as playing and clears the mark once its icon keyframes are done. */
export function playSidebarIconMotion(el: Element): void {
  if (el.hasAttribute(PLAY_ATTR)) return;
  if (el.matches(":disabled, [aria-disabled='true']")) return;
  el.setAttribute(PLAY_ATTR, 'play');
  // getAnimations() flushes style, so the keyframes started by the mark are already listed.
  const animations =
    typeof el.getAnimations === 'function'
      ? el.getAnimations({ subtree: true }).filter(isMotionAnimation)
      : [];
  if (animations.length === 0) {
    el.removeAttribute(PLAY_ATTR);
    return;
  }
  // A cancelled animation (control disabled, menu opened, node unmounted) rejects
  // `finished`; allSettled still clears the mark so the next hover can play again.
  void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
    el.removeAttribute(PLAY_ATTR);
  });
}

/** Every trigger control from `node` upwards that sits inside a motion scope. */
function triggersFrom(node: EventTarget | null, selector: string): Element[] {
  if (!(node instanceof Element) || !node.closest(SCOPE)) return [];
  const found: Element[] = [];
  let el = node.closest(selector);
  while (el) {
    if (el.closest(SCOPE)) found.push(el);
    el = el.parentElement?.closest(selector) ?? null;
  }
  return found;
}

function enters(el: Element, from: EventTarget | null): boolean {
  return !(from instanceof Node && el.contains(from));
}

function handlePointerOver(event: PointerEvent): void {
  for (const el of triggersFrom(event.target, TRIGGER)) {
    if (enters(el, event.relatedTarget)) playSidebarIconMotion(el);
  }
}

function handleFocusIn(event: FocusEvent): void {
  for (const el of triggersFrom(event.target, FOCUS_TRIGGER)) {
    if (enters(el, event.relatedTarget)) playSidebarIconMotion(el);
  }
}

let installs = 0;

/** Installs the document-level trigger while at least one motion surface is mounted. */
export function useSidebarIconMotion(): void {
  useEffect(() => {
    if (installs++ === 0) {
      document.addEventListener('pointerover', handlePointerOver, { passive: true });
      document.addEventListener('focusin', handleFocusIn);
    }
    return () => {
      if (--installs === 0) {
        document.removeEventListener('pointerover', handlePointerOver);
        document.removeEventListener('focusin', handleFocusIn);
      }
    };
  }, []);
}
