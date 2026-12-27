// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/AppText', () => ({ Text: 'span' }));
vi.mock('@/session/MarkdownSelectableText', () => ({
  MarkdownSelectableText: ({ children }: { children?: ReactNode }) => createElement('pre', null, children),
}));

import { CODE_HIGHLIGHT_LIMITS, tokenizeCode } from '@/session/codeHighlight';
import { HighlightedCodeText } from '@/session/HighlightedCodeText';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const styles = {
  markdownCodeText: null, syntaxKeyword: null, syntaxString: null, syntaxComment: null,
  syntaxNumber: null, syntaxFunction: null, syntaxProperty: null,
};
const longCode = (seed: number) => Array.from({ length: 200 }, (_, line) =>
  `const value${line} = load("item-${seed}-${line}", { limit: ${line} });`).join('\n');
const spansFor = (text: string) => tokenizeCode(text, 'ts').filter((token) => token.kind !== 'plain').length;

let root: Root;
let container: HTMLDivElement;

const render = (texts: readonly string[]) => act(async () => root.render(texts.map((text, index) =>
  createElement(HighlightedCodeText, {
    key: index, SpanComponent: 'span' as never, allowIosUITextView: false,
    language: 'ts', selectable: true, styles, text,
  }))));
const spanCounts = () => [...container.querySelectorAll('pre')].map((pre) => pre.querySelectorAll('span').length);
const total = (counts: readonly number[]) => counts.reduce((sum, count) => sum + count, 0);
const releaseThread = () => act(async () => { vi.advanceTimersToNextTimer(); });
const colourAll = async () => { while (vi.getTimerCount() > 0) await releaseThread(); };

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  await colourAll();
  vi.useRealTimers();
});

describe('code highlighting across blocks mounted together', () => {
  it('colours at most one full block per commit and finishes the newest blocks first', async () => {
    const texts = [1, 2, 3, 4].map(longCode);
    const full = texts.map(spansFor);
    await render(texts);

    expect([...container.querySelectorAll('pre')].map((pre) => pre.textContent)).toEqual(texts);
    expect(spanCounts()).toEqual([full[0], 0, 0, 0]);

    await releaseThread();
    expect(spanCounts()).toEqual([full[0], 0, 0, full[3]]);
    await releaseThread();
    expect(spanCounts()).toEqual([full[0], 0, full[2], full[3]]);
    await releaseThread();
    expect(spanCounts()).toEqual(full);
  });

  it('keeps many medium blocks within one block budget per commit', async () => {
    const texts = Array.from({ length: 12 }, (_, seed) => longCode(seed).split('\n').slice(0, 40).join('\n'));
    await render(texts);
    const first = texts.filter((_, index) => spanCounts()[index]! > 0);
    expect(total(first.map((text) => tokenizeCode(text, 'ts').length))).toBeLessThanOrEqual(CODE_HIGHLIGHT_LIMITS.maxTokens);
    expect(first.length).toBeLessThan(texts.length);
    await releaseThread();
    expect(spanCounts().filter((count) => count > 0).length).toBeGreaterThan(first.length + 1);
    await colourAll();
    expect(spanCounts()).toEqual(texts.map(spansFor));
  });

  it('colours several short blocks immediately', async () => {
    const texts = ['const a = 1;', 'return load("b");', 'if (ready) run();'];
    await render(texts);
    expect(spanCounts()).toEqual(texts.map(spansFor));
    await releaseThread();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lets blocks without colours through without spending the budget', async () => {
    const oversized = 'x'.repeat(CODE_HIGHLIGHT_LIMITS.maxSource + 1);
    const coloured = longCode(1);
    await render([oversized, 'plain words', coloured]);
    expect(spanCounts()).toEqual([0, 0, spansFor(coloured)]);
  });

  it('gives later messages a fresh budget once the thread has been released', async () => {
    const [first, second] = [longCode(1), longCode(2)];
    await render([first]);
    await releaseThread();
    await render([first, second]);
    expect(spanCounts()).toEqual([first, second].map(spansFor));
  });

  it('skips blocks that unmount before their turn', async () => {
    const texts = [1, 2, 3].map(longCode);
    await render(texts);
    await render(texts.slice(0, 2));
    await releaseThread();
    expect(spanCounts()).toEqual(texts.slice(0, 2).map(spansFor));
  });

  it('keeps a coloured block coloured while its text grows', async () => {
    const [first, second] = [longCode(1), longCode(2)];
    await render([first, second]);
    await colourAll();
    const grown = `${second}\nreturn 1;`;
    await render([first, grown]);
    expect(spanCounts()).toEqual([first, grown].map(spansFor));
  });
});
