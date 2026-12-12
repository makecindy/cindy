import { useEffect } from 'react';

import './sidebar-icon-motion.css';

const SCOPE = '[data-sidebar-icon-motion]';
const TRIGGER = "[data-sidebar-icon-motion='trigger'], button, [role='menuitem']";
const FOCUS_TRIGGER = "[data-sidebar-icon-motion='trigger'], [role='menuitem']";
const PLAY_ATTR = 'data-icon-motion';
const KEYFRAME_PREFIX = 'sb-';

export type SidebarIconMotionInput = 'pointer' | 'focus';
type IconMotionListener = (input: SidebarIconMotionInput) => void;
const imageListeners = new WeakMap<Element, Set<IconMotionListener>>();

function isMotionAnimation(animation: Animation): boolean {
  const name = (animation as Partial<CSSAnimation>).animationName;
  return typeof name === 'string' && name.startsWith(KEYFRAME_PREFIX);
}

function playSidebarIconMotion(el: Element, input: SidebarIconMotionInput): void {
  if (el.matches(":disabled, [aria-disabled='true']")) return;
  for (const listener of imageListeners.get(el) ?? []) listener(input);
  if (el.hasAttribute(PLAY_ATTR)) return;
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

export function subscribeSidebarIconImageMotion(image: Element, start: IconMotionListener, stop: IconMotionListener): (() => void) | undefined {
  const trigger = image.closest(TRIGGER);
  if (!trigger?.closest(SCOPE)) return;
  const listeners = imageListeners.get(trigger) ?? new Set<IconMotionListener>();
  listeners.add(start);
  imageListeners.set(trigger, listeners);
  const pointerLeave = () => stop('pointer');
  const focusOut = (event: Event) => {
    if (enters(trigger, (event as FocusEvent).relatedTarget)) stop('focus');
  };
  trigger.addEventListener('pointerleave', pointerLeave);
  trigger.addEventListener('focusout', focusOut);
  return () => {
    listeners.delete(start);
    if (!listeners.size) imageListeners.delete(trigger);
    trigger.removeEventListener('pointerleave', pointerLeave);
    trigger.removeEventListener('focusout', focusOut);
  };
}

function handlePointerOver(event: PointerEvent): void {
  for (const el of triggersFrom(event.target, TRIGGER)) {
    if (enters(el, event.relatedTarget)) playSidebarIconMotion(el, 'pointer');
  }
}

function handleFocusIn(event: FocusEvent): void {
  for (const el of triggersFrom(event.target, FOCUS_TRIGGER)) {
    if (enters(el, event.relatedTarget)) playSidebarIconMotion(el, 'focus');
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
