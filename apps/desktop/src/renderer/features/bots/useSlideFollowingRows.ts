import { useLayoutEffect, useRef, type RefObject } from 'react';
import { useReducedMotion } from '@/hooks/useReducedMotion';

function slideTiming(node: HTMLElement): KeyframeAnimationOptions {
  const style = getComputedStyle(node);
  const token = style.getPropertyValue('--motion-fast').trim();
  const duration = parseFloat(token) * (token.endsWith('ms') ? 1 : 1000);
  return {
    duration: Number.isFinite(duration) ? duration : 0,
    easing: style.getPropertyValue('--motion-ease-move').trim() || 'linear',
    composite: 'add',
  };
}

export function followingRows(node: HTMLElement): HTMLElement[] {
  const rows: HTMLElement[] = [];
  let current: HTMLElement | null = node;
  while (current && !/auto|scroll/.test(getComputedStyle(current).overflowY)) {
    let next = current.nextElementSibling;
    while (next) {
      if (next instanceof HTMLElement) rows.push(next);
      next = next.nextElementSibling;
    }
    current = current.parentElement;
  }
  return rows;
}

export function useSlideFollowingRows(slot: RefObject<HTMLElement | null>, visible: boolean): void {
  const reducedMotion = useReducedMotion();
  const previous = useRef({ visible, height: 0 });
  useLayoutEffect(() => {
    const node = slot.current;
    if (!node) return;
    const before = previous.current;
    const height = visible ? node.offsetHeight : before.height;
    previous.current = { visible, height };
    if (before.visible === visible || reducedMotion || height === 0) return;
    const from = `translateY(${visible ? -height : height}px)`;
    const timing = slideTiming(node);
    for (const row of followingRows(node)) row.animate?.([{ transform: from }, { transform: 'translateY(0px)' }], timing);
  }, [slot, visible, reducedMotion]);
}
