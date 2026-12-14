// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasMixedSelectionContext, selectionStrokes, watchSelectionWave } from '../selectionWave';

describe('selection strokes', () => {
  it('joins nested inline code fragments but preserves rows, columns and viewport clipping', () => {
    const box = (left: number, right: number, top: number, bottom: number) => ({ left, right, top, bottom });
    expect(selectionStrokes([
      box(-10, 20, 3, 18), box(36, 90, 3, 18), box(20, 38, 1, 21), box(21, 37, 4, 18),
      box(110, 140, 3, 18), box(0, 30, 23, 38), box(0, 30, 83, 98),
    ], box(0, 120, 0, 60))).toEqual([
      { left: 0, right: 90, y: 19 }, { left: 110, right: 120, y: 16 }, { left: 0, right: 30, y: 36 },
    ]);
  });
});

it('keeps native decoration when a selected subtree clips its own text', () => {
  const root = document.createElement('p');
  const code = document.createElement('code');
  code.style.overflowX = 'auto';
  code.textContent = 'clipped code';
  const label = document.createTextNode('surrounding text');
  root.append(label, code);
  document.body.append(root);
  const range = document.createRange();
  range.selectNodeContents(root);
  expect(hasMixedSelectionContext(range, root)).toBe(true);
  range.selectNodeContents(label);
  expect(hasMixedSelectionContext(range, root)).toBe(false);
  root.remove();
});

describe('selection overlay', () => {
  const selection = document.getSelection()!;
  let stop: () => void;
  let root: HTMLElement;
  let resize: () => void;
  let paint: FrameRequestCallback;
  const disconnect = vi.fn();

  function mount() {
    root = document.createElement('p');
    root.textContent = 'selection';
    document.body.append(root);
    const range = document.createRange();
    range.selectNodeContents(root);
    const rects = vi.fn(() => [new DOMRect(4, 6, 96, 14)]);
    Object.defineProperty(range, 'getClientRects', { value: rects });
    selection.addRange(range);
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { resize = cb; }
      observe() {}
      disconnect = disconnect;
    });
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => { paint = cb; return 1; }));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const bounds = vi.spyOn(SVGElement.prototype, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 200, 100));
    stop = watchSelectionWave({ style: 'wavy-underline' }, 'currentColor');
    return { rects, bounds };
  }

  afterEach(() => {
    stop();
    selection.removeAllRanges();
    root.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('coalesces panel resizes and releases the token-layered overlay when disabled', () => {
    const { rects } = mount();
    paint(0);
    const overlay = document.querySelector<SVGSVGElement>('svg.z-raised')!;
    expect(overlay.style.zIndex).toBe('');
    expect(overlay.style.pointerEvents).toBe('none');
    const path = overlay.querySelector('path')!;
    const before = path.getAttribute('d');
    rects.mockReturnValue([new DOMRect(12, 6, 36, 14)]);
    resize();
    resize();
    expect(requestAnimationFrame).toHaveBeenCalledTimes(2);
    paint(16);
    expect(path.getAttribute('d')).not.toBe(before);
    expect(rects).toHaveBeenCalledTimes(2);
    stop();
    expect(disconnect).toHaveBeenCalled();
    expect(overlay.isConnected).toBe(false);
    expect(document.documentElement.dataset.themeSelectionWave).toBeUndefined();
  });

  it('stays in the app stacking context beneath in-app popovers and body portals', () => {
    mount();
    const host = document.createElement('div');
    host.id = 'root';
    document.body.append(host);
    host.append(root);
    const range = selection.getRangeAt(0);
    range.selectNodeContents(root);
    try {
      paint(0);
      expect(host.querySelector(':scope > svg.z-raised')).not.toBeNull();
      expect(document.querySelector('body > svg.z-raised')).toBeNull();
    } finally {
      host.remove();
    }
  });

  it('clips the entire stroke and pressure tip to the scaled client area, excluding borders and scrollbars', () => {
    mount();
    root.style.overflowX = root.style.overflowY = 'auto';
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 2, 100, 40));
    for (const [key, value] of Object.entries({
      offsetWidth: 50, offsetHeight: 20, clientLeft: 2, clientTop: 4, clientWidth: 30, clientHeight: 5,
    })) Object.defineProperty(root, key, { value });
    paint(0);
    const overlay = document.querySelector<SVGSVGElement>('svg.z-raised')!;
    expect(overlay.style.clipPath).toBe('inset(10% 60% 80% 10%)');
    expect(overlay.querySelector('path')!.getAttribute('d')).toMatch(/^M20\.0 .*L80\.0 /);
  });

  it('maps viewport coordinates to the zoomed overlay and repaints on ancestor style changes', async () => {
    const { bounds } = mount();
    paint(0);
    const overlay = document.querySelector('svg.z-raised')!;
    expect(overlay.getAttribute('viewBox')).toBe('0 0 200 100');
    bounds.mockReturnValue(new DOMRect(10, 5, 250, 125));
    root.style.transform = 'scale(1.25)';
    await Promise.resolve();
    expect(requestAnimationFrame).toHaveBeenCalledTimes(2);
    paint(16);
    expect(overlay.getAttribute('viewBox')).toBe('10 5 250 125');
    expect(overlay.getAttribute('preserveAspectRatio')).toBe('none');
  });

  it.each(['menu', 'dialog'])('retains native selection inside a %s', role => {
    mount();
    root.setAttribute('role', role);
    paint(0);
    expect(document.querySelector('svg.z-raised')).toBeNull();
    expect(document.documentElement.dataset.themeSelectionWave).toBeUndefined();
  });
});
