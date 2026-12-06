// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：useDraftHeaderWrapMotion（新建页品牌行的折行 FLIP）；观察
 *   折行时按钮排与输入区各自被要求从哪一帧开始动。
 * - 规则依据：docs/design-rules/DESIGN.md §15.7（折行后按钮排与 logo 对齐、动效不压品牌区）
 *   与 #10102 的实机反馈（同步内折行时输入区压到高出来的按钮排下面）。
 * - 现有覆盖缺口：该 hook 之前没有单测挂具，折行几何只能实机看；这里用假元素直接喂几何。
 * - 最小失败输入：一次宽度跳变同时跨过品牌行折行点与按钮排自身的内折行点——按钮排从
 *   30px 变 68px，输入区若仍从旧位置起动画，前一段就会重叠。
 * - tier：unit，假几何与假 ResizeObserver，无真实布局。
 */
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

/** A plain element whose layout numbers the test owns. */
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

  // A width jump that crosses both wrap points: the row stacks (top 20 → 60) and the
  // button block grows from one line to two (30 → 68). A reachable final layout keeps the
  // same 15px gap under the taller row: content top = 60 + 68 + 15 = 143.
  geometry = { chipsLeft: 0, chipsTop: 60, chipsHeight: 68, contentTop: 143 };
  triggers.at(-1)?.();

  // The button row slides from where it was drawn.
  expect(chipsAnimate).toHaveBeenCalledOnce();
  expect(framesOf(chipsAnimate)[0].transform).toBe('translate(400px, -40px)');
  // The input enters below the taller row (old top + the 38px it grew), never under it,
  // then slides down the remaining 40px together with the row.
  expect(contentAnimate).toHaveBeenCalledOnce();
  expect(framesOf(contentAnimate)[0].marginTop).toBe('-40px');
});

it('refreshes the FLIP baseline when the row wraps internally mid-animation', () => {
  // Keep the first animation running so the hook still thinks it owns the frame.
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

  // The row stacks at its original one-line height.
  geometry = { chipsLeft: 0, chipsTop: 60, chipsHeight: 30, contentTop: 95 };
  triggers.at(-1)?.();
  expect(chipsAnimate).toHaveBeenCalledOnce();

  // Still stacked, but the narrower width wraps the buttons inside the row (30 → 68).
  // The baseline must follow the live layout, not the geometry the animation began with.
  // A real in-flight frame measures the animated margin in `content.offsetTop`, so the
  // fixture reports the 40px the input is currently lifted and the baseline has to
  // normalize it away; without that the next reversal would animate from 183px.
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

  // Reverse: back beside the logo at the already-grown height.
  geometry = { chipsLeft: 400, chipsTop: 20, chipsHeight: 68, contentTop: 103 };
  triggers.at(-1)?.();
  expect(chipsAnimate).toHaveBeenCalledTimes(2);
  expect(framesOf(chipsAnimate, 1)[0].transform).toBe('translate(-400px, 40px)');
  // Height is already 68, so there is no growth to absorb; the input starts where it was
  // drawn (40px below its new slot) instead of the 30px a stale baseline would produce.
  expect(contentAnimate).toHaveBeenCalledTimes(2);
  expect(framesOf(contentAnimate, 1)[0].marginTop).toBe('40px');
  finishFirst();
});

it('still slides the input when only the wrap position changes', () => {
  const { chipsAnimate, contentAnimate } = mount();

  // Same one-line button block, but the wrap pushes the input down by 30px: the existing
  // two-leg slide must stay.
  geometry = { chipsLeft: 0, chipsTop: 60, chipsHeight: 30, contentTop: 95 };
  triggers.at(-1)?.();

  expect(chipsAnimate).toHaveBeenCalledOnce();
  expect(contentAnimate).toHaveBeenCalledOnce();
  expect(framesOf(contentAnimate)[0].marginTop).toBe('-30px');
});
