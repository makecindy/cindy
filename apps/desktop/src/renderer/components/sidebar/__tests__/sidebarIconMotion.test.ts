// @vitest-environment jsdom

import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSidebarIconMotion } from '../sidebarIconMotion';

/** Minimal CSSAnimation stand-in whose `finished` the test settles by hand. */
function fakeAnimation(animationName: string) {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const finished = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { animation: { animationName, finished } as unknown as Animation, resolve, reject };
}

/** Lets the allSettled chain run; a zero-delay task drains all pending microtasks. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function pointerOver(target: Element, relatedTarget: Element | null) {
  target.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, relatedTarget }));
}

describe('useSidebarIconMotion', () => {
  let getAnimations: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    document.body.innerHTML = `
      <div id="outside"><button id="plain"><svg></svg></button></div>
      <div data-sidebar-icon-motion="">
        <button id="nav"><svg></svg><span id="label">Search</span></button>
        <button id="off" disabled><svg></svg></button>
      </div>
      <div data-sidebar-icon-motion="" role="menu">
        <div role="menuitem" id="item" tabindex="-1"><svg></svg></div>
      </div>`;
    getAnimations = vi.fn<() => Animation[]>(() => []);
    Object.defineProperty(Element.prototype, 'getAnimations', {
      configurable: true,
      value: getAnimations,
    });
  });

  afterEach(() => {
    delete (Element.prototype as Partial<Element>).getAnimations;
    document.body.innerHTML = '';
  });

  const el = (id: string) => document.getElementById(id)!;

  it('keeps playing after the pointer leaves and clears once the keyframes finish', async () => {
    const hop = fakeAnimation('sb-shift');
    getAnimations.mockReturnValue([hop.animation]);
    renderHook(() => useSidebarIconMotion());

    pointerOver(el('nav'), el('outside'));
    expect(el('nav').getAttribute('data-icon-motion')).toBe('play');

    // Leaving mid-way no longer removes the mark (the old :hover trigger snapped back here).
    pointerOver(el('outside'), el('nav'));
    await flush();
    expect(el('nav').hasAttribute('data-icon-motion')).toBe(true);

    hop.resolve();
    await flush();
    expect(el('nav').hasAttribute('data-icon-motion')).toBe(false);
  });

  it('does not restart while playing or when moving inside the same control', async () => {
    const hop = fakeAnimation('sb-shift');
    getAnimations.mockReturnValue([hop.animation]);
    renderHook(() => useSidebarIconMotion());

    pointerOver(el('nav'), el('outside'));
    pointerOver(el('outside'), el('nav'));
    pointerOver(el('nav'), el('outside'));
    expect(getAnimations).toHaveBeenCalledTimes(1);

    hop.resolve();
    await flush();
    pointerOver(el('label'), el('nav'));
    expect(el('nav').hasAttribute('data-icon-motion')).toBe(false);
    expect(getAnimations).toHaveBeenCalledTimes(1);
  });

  it('clears the mark when a keyframe is cancelled and ignores unrelated animations', async () => {
    const hop = fakeAnimation('sb-shift');
    const spinner = fakeAnimation('spin');
    getAnimations.mockReturnValue([hop.animation, spinner.animation]);
    renderHook(() => useSidebarIconMotion());

    pointerOver(el('nav'), el('outside'));
    hop.reject(new DOMException('cancelled', 'AbortError'));
    await flush();
    expect(el('nav').hasAttribute('data-icon-motion')).toBe(false);
  });

  it('skips disabled controls, controls outside a motion scope, and runs without keyframes', () => {
    renderHook(() => useSidebarIconMotion());

    pointerOver(el('off'), el('outside'));
    pointerOver(el('plain'), null);
    expect(el('off').hasAttribute('data-icon-motion')).toBe(false);
    expect(el('plain').hasAttribute('data-icon-motion')).toBe(false);

    // Reduced motion: nothing animates, so the mark is cleared at once.
    pointerOver(el('nav'), el('outside'));
    expect(getAnimations).toHaveBeenCalledTimes(1);
    expect(el('nav').hasAttribute('data-icon-motion')).toBe(false);
  });

  it('plays menu items on focus but not plain buttons', () => {
    const hop = fakeAnimation('sb-pulse');
    getAnimations.mockReturnValue([hop.animation]);
    renderHook(() => useSidebarIconMotion());

    el('nav').dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(el('nav').hasAttribute('data-icon-motion')).toBe(false);

    el('item').dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(el('item').getAttribute('data-icon-motion')).toBe('play');
  });

  it('removes the document listeners once the last surface unmounts', () => {
    getAnimations.mockReturnValue([fakeAnimation('sb-shift').animation]);
    const first = renderHook(() => useSidebarIconMotion());
    const second = renderHook(() => useSidebarIconMotion());

    first.unmount();
    pointerOver(el('nav'), el('outside'));
    expect(el('nav').hasAttribute('data-icon-motion')).toBe(true);

    el('nav').removeAttribute('data-icon-motion');
    second.unmount();
    pointerOver(el('nav'), el('outside'));
    expect(el('nav').hasAttribute('data-icon-motion')).toBe(false);
  });
});
