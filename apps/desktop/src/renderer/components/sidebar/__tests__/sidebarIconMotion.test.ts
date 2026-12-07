// @vitest-environment jsdom

import { createElement } from 'react';
import { render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DatabaseStackIcon } from '../DatabaseStackIcon';
import { FolderOpenMotionIcon } from '../FolderOpenMotionIcon';
import { ImageSunriseIcon } from '../ImageSunriseIcon';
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

describe('custom motion icons resting parity with Lucide', () => {
  it('matches Lucide default size, strokeWidth, and 24x24 viewBox across all three icons', () => {
    for (const Icon of [DatabaseStackIcon, FolderOpenMotionIcon, ImageSunriseIcon]) {
      const { container, unmount } = render(createElement(Icon));
      const svg = container.querySelector('svg');
      expect(svg?.getAttribute('width')).toBe('24');
      expect(svg?.getAttribute('height')).toBe('24');
      expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24');
      expect(svg?.getAttribute('stroke-width')).toBe('2');
      unmount();
    }
  });

  it('keeps DatabaseStackIcon resting geometry and strokeWidth aligned with Lucide Database', () => {
    const { container } = render(createElement(DatabaseStackIcon, { size: 15, strokeWidth: 1.8 }));
    const svg = container.querySelector('svg');
    expect(svg?.getAttribute('width')).toBe('15');
    expect(svg?.getAttribute('height')).toBe('15');
    expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(svg?.getAttribute('stroke-width')).toBe('1.8');

    // Top ellipse and visible walls/arcs match Lucide Database (rx=9, ry=3, cy=5, mid y=12, bottom y=19).
    const topEllipse = container.querySelector('.db-tier-1 ellipse');
    expect(topEllipse?.getAttribute('cx')).toBe('12');
    expect(topEllipse?.getAttribute('cy')).toBe('5');
    expect(topEllipse?.getAttribute('rx')).toBe('9');
    expect(topEllipse?.getAttribute('ry')).toBe('3');
    expect(container.querySelector('.db-tier-1 path')?.getAttribute('d')).toBe('M3 5V12A9 3 0 0 0 21 12V5');
    expect(container.querySelector('.db-tier-2 path')?.getAttribute('d')).toBe('M3 12V19A9 3 0 0 0 21 19V12');

    // Inner rim stays hidden at rest via inline SVG opacity and no clip-path is attached outside motion.
    expect(container.querySelector('.db-inner-rim')?.getAttribute('opacity')).toBe('0');
    expect(container.querySelector('.db-tier-2-layer')?.getAttribute('clip-path')).toBeNull();
  });
});
