// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/components/AppText', () => ({
  Text: ({ children }: any) => createElement('span', null, children),
}));
vi.mock('@/session/MarkdownSelectableText', () => ({
  MarkdownSelectableText: ({ children }: any) => createElement('pre', null, children),
}));

import { HighlightedCodeText } from '@/session/HighlightedCodeText';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const Span = ({ children }: { children?: React.ReactNode }) => createElement('span', null, children);
const styles = {
  markdownCodeText: {},
  syntaxKeyword: {},
  syntaxString: {},
  syntaxComment: {},
  syntaxNumber: {},
  syntaxFunction: {},
  syntaxProperty: {},
};

let root: Root;
let container: HTMLDivElement;

async function renderHighlighted(text: string, defer?: boolean) {
  await act(async () => root.render(createElement(HighlightedCodeText, {
    SpanComponent: Span as never,
    allowIosUITextView: false,
    defer,
    language: 'ts',
    selectable: true,
    styles,
    text,
  })));
}

function spans(): HTMLElement[] {
  return Array.from(container.querySelectorAll('pre span'));
}

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it('keeps a streaming fence as plain text while deltas keep arriving under defer', async () => {
  await renderHighlighted('const a = 1;', true);
  expect(container.querySelector('pre')?.textContent).toBe('const a = 1;');
  expect(spans()).toHaveLength(0);

  await act(async () => { vi.advanceTimersByTime(200); });
  await renderHighlighted('const a = 12;', true);
  await act(async () => { vi.advanceTimersByTime(200); });
  await renderHighlighted('const answer = 42;', true);
  expect(spans()).toHaveLength(0);
  expect(container.querySelector('pre')?.textContent).toBe('const answer = 42;');
});

it('highlights once the text settles for 240ms under defer', async () => {
  await renderHighlighted('const answer = 42;', true);
  expect(spans()).toHaveLength(0);

  await act(async () => { vi.advanceTimersByTime(240); });
  expect(spans().map((span) => span.textContent)).toEqual(['const', '42']);
});

it('re-defers when the text churns again after settling under defer', async () => {
  await renderHighlighted('const a = 1;', true);
  await act(async () => { vi.advanceTimersByTime(240); });
  expect(spans().map((span) => span.textContent)).toEqual(['const', '1']);

  await renderHighlighted('const a = 12;', true);
  expect(spans()).toHaveLength(0);

  await act(async () => { vi.advanceTimersByTime(240); });
  expect(spans().map((span) => span.textContent)).toEqual(['const', '12']);
});

it('without defer, highlighted spans render immediately', async () => {
  await renderHighlighted('const a = 1; // hi', undefined);
  expect(container.querySelector('pre')?.textContent).toBe('const a = 1; // hi');
  expect(spans().map((span) => span.textContent)).toEqual(['const', '1', '// hi']);
});
