// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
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

it('redraws after the text panel resizes and releases its observers when disabled', () => {
  const root = document.createElement('p');
  root.textContent = 'selection';
  document.body.append(root);
  const range = document.createRange();
  range.selectNodeContents(root);
  let right = 80;
  Object.defineProperty(range, 'getClientRects', {
    value: () => [{ left: 4, top: 6, bottom: 20, right }],
  });
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  let onResize: (() => void) | undefined;
  let pending: FrameRequestCallback | undefined;
  const disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: () => void) { onResize = cb; }
    observe() {}
    disconnect = disconnect;
  });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { pending = cb; return 1; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const stop = watchSelectionWave({ style: 'wavy-underline' }, 'currentColor');
  try {
    root.style.overflow = 'visible';
    // jsdom has no layout. Give the ancestor clip the dimensions of the panel.
    for (const el of [root, document.body]) {
      el.style.overflowX = el.style.overflowY = 'visible';
      el.style.writingMode = 'horizontal-tb';
    }
    pending!(0);
    const overlay = document.querySelector('svg.z-raised');
    expect(overlay).not.toBeNull();
    const path = overlay!.querySelector('path')!;
    const before = path.getAttribute('d');
    right = 48;
    onResize!();
    pending!(16);
    expect(path.getAttribute('d')).not.toBe(before);
    stop();
    expect(disconnect).toHaveBeenCalled();
    expect(overlay!.isConnected).toBe(false);
  } finally {
    stop();
    selection.removeAllRanges();
    document.body.style.removeProperty('overflow-x');
    document.body.style.removeProperty('overflow-y');
    document.body.style.removeProperty('writing-mode');
    root.remove();
    vi.unstubAllGlobals();
  }
});
