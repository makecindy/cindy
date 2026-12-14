// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DiffView } from '@/components/chat/DiffView';
import { MarkdownDiffBlock } from '@/components/chat/MarkdownDiffBlock';
import { computeDiffDetails } from '@/lib/agent-actions/diffStats';

const globalsSrc = readFileSync(
  resolve(__dirname, '..', 'styles', 'globals.css'),
  'utf8',
);

const LONG = `const label = "${'x'.repeat(200)}";`;

afterEach(() => cleanup());

const cases: ReadonlyArray<[string, () => HTMLElement]> = [
  [
    'DiffView',
    () =>
      render(<DiffView oldString={`${LONG}\nkeep\n`} newString={`${LONG}!\nkeep\n`} />)
        .container,
  ],
  [
    'MarkdownDiffBlock',
    () => render(<MarkdownDiffBlock raw={`- ${LONG}\n+ ${LONG}!\n  keep`} />).container,
  ],
];

describe('滚动容器契约', () => {
  for (const [name, renderCase] of cases) {
    it(`${name} 的横滚容器同时带 diff-hscroll 与 overflow-x-auto`, () => {
      const container = renderCase();
      const scrollers = container.querySelectorAll('.diff-hscroll');
      expect(scrollers).toHaveLength(1);
      expect(scrollers[0].className).toContain('overflow-x-auto');
    });

    it(`${name} 的 pre 在该容器内,且取 w-max min-w-full`, () => {
      const container = renderCase();
      const scroller = container.querySelector('.diff-hscroll');
      expect(scroller).toBeTruthy();
      const pre = scroller?.querySelector('pre');
      expect(pre, 'pre 必须在滚动容器内(横滚才作用于内容)').toBeTruthy();
      expect(pre?.className).toContain('w-max');
      expect(pre?.className).toContain('min-w-full');
    });

    it(`${name} 的行仍带 --diff-*-bg 底色(整行填充没被改掉)`, () => {
      const container = renderCase();
      const html = container.innerHTML;
      expect(html).toContain('bg-[var(--diff-del-bg)]');
      expect(html).toContain('bg-[var(--diff-add-bg)]');
    });
  }
});

describe('globals.css 里的 .diff-hscroll 规则', () => {
  it('横向 thumb 用 --msg-scrollbar(不是透明)', () => {
    expect(globalsSrc).toMatch(
      /\.diff-hscroll::-webkit-scrollbar-thumb:horizontal\s*\{\s*background-color:\s*var\(--msg-scrollbar\);\s*\}/,
    );
  });

  it('横向槽厚 12px,与全局纵向槽宽对齐', () => {
    expect(globalsSrc).toMatch(
      /\.diff-hscroll::-webkit-scrollbar:horizontal\s*\{\s*height:\s*12px;\s*\}/,
    );
    expect(globalsSrc).toMatch(/::-webkit-scrollbar\s*\{\s*width:\s*12px;\s*\}/);
  });

  it('全局 auto-hide 体系没被改坏:默认 thumb 仍透明,.is-scrolling 才显形', () => {
    expect(globalsSrc).toMatch(
      /::-webkit-scrollbar-thumb\s*\{\s*background-color:\s*transparent;/,
    );
    expect(globalsSrc).toMatch(
      /\.is-scrolling::-webkit-scrollbar-thumb\s*\{\s*background-color:\s*var\(--msg-scrollbar\);\s*\}/,
    );
  });
});

describe('DiffView 虚拟化分支', () => {
  it('在大段差异中只挂载有限行，并随滚动更新可见索引', async () => {
    const oldString = Array.from({ length: 240 }, (_, index) => `old-${index}`).join('\n');
    const newString = Array.from({ length: 240 }, (_, index) => `new-${index}`).join('\n');
    const analysis = computeDiffDetails(oldString, newString);
    const clientHeightDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'clientHeight',
    );
    const offsetHeightDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'offsetHeight',
    );
    const rectDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'getBoundingClientRect',
    );
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 400,
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get: () => 400,
    });
    Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: function (this: HTMLElement) {
        const height = this.classList.contains('diff-hscroll') ? 400 : 20;
        return {
          bottom: height,
          height,
          left: 0,
          right: 800,
          top: 0,
          width: 800,
          x: 0,
          y: 0,
        };
      },
    });
    vi.useFakeTimers();
    try {
      const { container } = render(
        <DiffView oldString={oldString} newString={newString} analysis={analysis} />,
      );
      const scroller = container.querySelector<HTMLElement>('[data-diff-virtualized="true"]');
      expect(scroller).toBeTruthy();
      const pre = scroller?.querySelector('pre');
      expect(pre?.style.height).toBeTruthy();
      expect(Number.parseFloat(pre?.style.height ?? '0')).toBeGreaterThan(200 * 20);

      const initialIndexes = Array.from(
        scroller?.querySelectorAll<HTMLElement>('[data-index]') ?? [],
        (element) => element.dataset.index,
      );
      expect(initialIndexes.length).toBeGreaterThan(0);
      expect(initialIndexes.length).toBeLessThan(analysis.rows.length);

      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        value: 2_000,
        writable: true,
      });
      await act(async () => {
        fireEvent.scroll(scroller!);
        await vi.runOnlyPendingTimersAsync();
      });
      const afterScrollIndexes = Array.from(
        scroller?.querySelectorAll<HTMLElement>('[data-index]') ?? [],
        (element) => element.dataset.index,
      );
      expect(afterScrollIndexes.length).toBeGreaterThan(0);
      expect(afterScrollIndexes).not.toEqual(initialIndexes);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      cleanup();
      vi.useRealTimers();
      if (clientHeightDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', clientHeightDescriptor);
      }
      if (offsetHeightDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', offsetHeightDescriptor);
      }
      if (rectDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', rectDescriptor);
      }
    }
  });
});
