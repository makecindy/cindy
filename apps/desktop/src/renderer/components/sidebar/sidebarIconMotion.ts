import { useEffect } from 'react';

import './sidebar-icon-motion.css';

const SCOPE = '[data-sidebar-icon-motion]';
const TRIGGER = "[data-sidebar-icon-motion='trigger'], button, [role='menuitem']";
const FOCUS_TRIGGER = "[data-sidebar-icon-motion='trigger'], [role='menuitem']";
const PLAY_ATTR = 'data-icon-motion';
const KEYFRAME_PREFIX = 'sb-';

function isMotionAnimation(animation: Animation): boolean {
  const name = (animation as Partial<CSSAnimation>).animationName;
  return typeof name === 'string' && name.startsWith(KEYFRAME_PREFIX);
}

export function playSidebarIconMotion(el: Element): void {
  if (el.hasAttribute(PLAY_ATTR)) return;
  if (el.matches(":disabled, [aria-disabled='true']")) return;
  el.setAttribute(PLAY_ATTR, 'play');
  const animations =
    typeof el.getAnimations === 'function'
      ? el.getAnimations({ subtree: true }).filter(isMotionAnimation)
      : [];
  if (animations.length === 0) {
    el.removeAttribute(PLAY_ATTR);
    return;
  }
  void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
    el.removeAttribute(PLAY_ATTR);
  });
}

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
