// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useDraftHeaderWrapMotion } from '../useDraftHeaderWrapMotion';

interface Geometry {
  chipsLeft: number;
  chipsTop: number;
  chipsHeight: number;
  contentTop: number;
}

const LOGO_HEIGHT = 30;

function element(geometry: () => Geometry, key: 'chips' | 'content') {
  const node = document.createElement('div');
  Object.defineProperty(node, 'offsetLeft', { get: () => (key === 'chips' ? geometry().chipsLeft : 0) });
  Object.defineProperty(node, 'offsetTop', { get: () => (key === 'chips' ? geometry().chipsTop : geometry().contentTop) });
  Object.defineProperty(node, 'offsetHeight', { get: () => (key === 'chips' ? geometry().chipsHeight : 0) });
  return node;
}

let geometry: Geometry;
let triggers: Array<() => void>;
const framesOf = (animate: ReturnType<typeof vi.fn>, call = 0) =>
  (animate.mock.calls as unknown as Array<Array<Array<Record<string, string>>>>)[call][0];

beforeEach(() => {
  geometry = { chipsLeft: 400, chipsTop: 20, chipsHeight: 30, contentTop: 65 };
  triggers = [];
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { triggers.push(callback); }
    observe() {}
    disconnect() {}
    unobserve() {}
    takeRecords() { return []; }
  });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(window, 'getComputedStyle').mockImplementation(() => ({
    marginTop: '0px',
    transform: 'none',
    getPropertyValue: (property: string) => {
      if (property === '--motion-base') return '200ms';
      if (property === '--motion-ease-move') return 'ease';
      return '';
    },
  }) as unknown as CSSStyleDeclaration);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount() {
  const chips = element(() => geometry, 'chips');
  const content = element(() => geometry, 'content');
  const animation = () => ({ finished: Promise.resolve(), cancel() {} }) as unknown as Animation;
  const chipsAnimate = vi.fn(() => animation());
  const contentAnimate = vi.fn(() => animation());
  chips.animate = chipsAnimate as unknown as Element['animate'];
  content.animate = contentAnimate as unknown as Element['animate'];
  renderHook(() => useDraftHeaderWrapMotion(
    { current: document.createElement('div') }, { current: chips }, { current: content }, LOGO_HEIGHT));
  return { chipsAnimate, contentAnimate };
}

it('lands the input on the new layout when the button row grows taller as it wraps', () => {
  const { chipsAnimate, contentAnimate } = mount();

  geometry = { chipsLeft: 0, chipsTop: 60, chipsHeight: 68, contentTop: 143 };
  triggers.at(-1)?.();

  expect(chipsAnimate).toHaveBeenCalledOnce();
  expect(framesOf(chipsAnimate)[0].transform).toBe('translate(400px, -40px)');
  expect(contentAnimate).toHaveBeenCalledOnce();
  expect(framesOf(contentAnimate)[0].marginTop).toBe('-40px');
});

it('refreshes the FLIP baseline when the row wraps internally mid-animation', () => {
  let finishFirst!: () => void;
  const firstFinished = new Promise<void>((resolve) => { finishFirst = resolve; });
  const chips = element(() => geometry, 'chips');
  const content = element(() => geometry, 'content');
  const chipsAnimate = vi.fn(() => ({
    finished: firstFinished,
    cancel() {},
  }) as unknown as Animation);
  const contentAnimate = vi.fn(() => ({
    finished: firstFinished,
    cancel() {},
  }) as unknown as Animation);
  chips.animate = chipsAnimate as unknown as Element['animate'];
  content.animate = contentAnimate as unknown as Element['animate'];
  renderHook(() => useDraftHeaderWrapMotion(
    { current: document.createElement('div') }, { current: chips }, { current: content }, LOGO_HEIGHT));

  geometry = { chipsLeft: 0, chipsTop: 60, chipsHeight: 30, contentTop: 95 };
  triggers.at(-1)?.();
  expect(chipsAnimate).toHaveBeenCalledOnce();

  geometry = { chipsLeft: 0, chipsTop: 60, chipsHeight: 68, contentTop: 183 };
  vi.mocked(window.getComputedStyle).mockImplementation(() => ({
    marginTop: '40px',
    transform: 'matrix(1, 0, 0, 1, 0, 40)',
    getPropertyValue: (property: string) => {
      if (property === '--motion-base') return '200ms';
      if (property === '--motion-ease-move') return 'ease';
      return '';
    },
  }) as unknown as CSSStyleDeclaration);
  triggers.at(-1)?.();
  expect(chipsAnimate).toHaveBeenCalledOnce();
  vi.mocked(window.getComputedStyle).mockImplementation(() => ({
    marginTop: '0px',
    transform: 'none',
    getPropertyValue: (property: string) => {
      if (property === '--motion-base') return '200ms';
      if (property === '--motion-ease-move') return 'ease';
      return '';
    },
  }) as unknown as CSSStyleDeclaration);

  geometry = { chipsLeft: 400, chipsTop: 20, chipsHeight: 68, contentTop: 103 };
  triggers.at(-1)?.();
  expect(chipsAnimate).toHaveBeenCalledTimes(2);
  expect(framesOf(chipsAnimate, 1)[0].transform).toBe('translate(-400px, 40px)');
  expect(contentAnimate).toHaveBeenCalledTimes(2);
  expect(framesOf(contentAnimate, 1)[0].marginTop).toBe('40px');
  finishFirst();
});

it('still slides the input when only the wrap position changes', () => {
  const { chipsAnimate, contentAnimate } = mount();

  geometry = { chipsLeft: 0, chipsTop: 60, chipsHeight: 30, contentTop: 95 };
  triggers.at(-1)?.();

  expect(chipsAnimate).toHaveBeenCalledOnce();
  expect(contentAnimate).toHaveBeenCalledOnce();
  expect(framesOf(contentAnimate)[0].marginTop).toBe('-30px');
});

it('rebuilds the baseline after the draft page is hidden instead of animating from zero geometry', () => {
  const { chipsAnimate, contentAnimate } = mount();

  geometry = { chipsLeft: 0, chipsTop: 60, chipsHeight: 68, contentTop: 143 };
  triggers.at(-1)?.();
  expect(chipsAnimate).toHaveBeenCalledOnce();
  expect(contentAnimate).toHaveBeenCalledOnce();

  geometry = { chipsLeft: 0, chipsTop: 0, chipsHeight: 0, contentTop: 0 };
  triggers.at(-1)?.();
  expect(chipsAnimate).toHaveBeenCalledOnce();

  geometry = { chipsLeft: 0, chipsTop: 60, chipsHeight: 68, contentTop: 143 };
  triggers.at(-1)?.();
  expect(chipsAnimate).toHaveBeenCalledOnce();
  expect(contentAnimate).toHaveBeenCalledOnce();

  geometry = { chipsLeft: 400, chipsTop: 20, chipsHeight: 30, contentTop: 65 };
  triggers.at(-1)?.();
  expect(chipsAnimate).toHaveBeenCalledTimes(2);
  expect(framesOf(chipsAnimate, 1)[0].transform).toBe('translate(-400px, 40px)');
  expect(contentAnimate).toHaveBeenCalledTimes(2);
  expect(framesOf(contentAnimate, 1)[0].marginTop).toBe('78px');
});
