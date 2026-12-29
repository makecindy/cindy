// @vitest-environment jsdom
import { act, createElement, useLayoutEffect, useRef, type ReactNode, type Ref } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type NativeEvents = Partial<Record<'onTouchStart' | 'onTouchEnd' | 'onTouchCancel' | 'onFocusCapture' | 'onFocus' | 'onBlur',
  (event: { nativeEvent: { touches: readonly unknown[] } }) => void>>;
const native = vi.hoisted(() => ({ events: new Map<string, unknown>() }));

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  Dimensions: { get: () => ({ fontScale: 1 }), addEventListener: () => ({ remove() {} }) },
  StyleSheet: { flatten: (style: unknown) => style },
  findNodeHandle: () => null,
}));
vi.mock('react-native-uitextview', () => ({ UITextView: () => null }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/session/ShareMessageCheckbox', () => ({ useCancelShareSelectionRowTap: () => null }));
vi.mock('@/session/useMarkdownBlockViewport', () => ({
  useMarkdownBlockViewport: () => ({ visible: true, onLayout: undefined }),
}));
vi.mock('@/components/AppText', () => ({
  MAX_FONT_SIZE_MULTIPLIER: 1.5,
  Text: function NativeText({ children, selectable, style: _style, onLayout: _onLayout, ref: _ref, ...events }: {
    children?: ReactNode; selectable?: boolean; style?: unknown; onLayout?: unknown; ref?: Ref<HTMLPreElement>;
  }) {
    const own = useRef<HTMLPreElement>(null);
    useLayoutEffect(() => {
      const text = own.current!.textContent!;
      native.events.set(text, events);
      return () => { native.events.delete(text); };
    });
    return createElement('pre', { ref: own, 'data-selectable': String(selectable) }, children);
  },
}));

import { CODE_HIGHLIGHT_LIMITS, tokenizeCode } from '@/session/codeHighlight';
import { HighlightedCodeText } from '@/session/HighlightedCodeText';
import { MessageHistoryActive } from '@/session/messageHistoryActivity';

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

const blocks = (texts: readonly string[], selectable = true) => texts.map((text, index) => createElement(HighlightedCodeText, {
  key: index, SpanComponent: 'span' as never, allowIosUITextView: false,
  language: 'ts', selectable, styles, text,
}));
const render = (texts: readonly string[]) => act(async () => root.render(
  createElement(MessageHistoryActive, { value: true }, blocks(texts)),
));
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

  it('shares one budget between messages that appear in the same time slot', async () => {
    const [long, short] = [longCode(1), 'const a = load("b");'];
    await render([long]);
    await render([long, short]);
    expect(spanCounts()).toEqual([spansFor(long), 0]);
    await releaseThread();
    expect(spanCounts()).toEqual([long, short].map(spansFor));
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

describe('Android text selection while blocks wait for colour', () => {
  const texts = [1, 2, 3, 4].map(longCode);
  const full = texts.map(spansFor);
  const withoutPressed = [full[0], full[1], full[2], 0];
  const fire = (name: keyof NativeEvents, touches = 0) => act(async () => {
    const events = native.events.get(texts[3]!) as NativeEvents | undefined;
    events?.[name]?.({ nativeEvent: { touches: Array.from({ length: touches }) } });
  });
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 10) await act(async () => { vi.advanceTimersByTime(Math.min(left, 10)); });
  };
  const tap = async () => {
    await fire('onTouchStart', 1);
    await pass(60);
    await fire('onTouchEnd');
  };
  const tapToFocus = async (focusDelay = 0) => {
    await tap();
    await pass(focusDelay);
    await fire('onFocus');
  };
  const longPress = async () => {
    await fire('onTouchStart', 1);
    await pass(400);
    await fire('onFocus');
    await pass(200);
    await fire('onTouchEnd');
  };
  const scrollPast = async () => {
    await fire('onTouchStart', 1);
    await pass(120);
    await fire('onTouchCancel');
  };
  const show = (active: boolean, selectable: boolean) => act(async () => root.render(
    createElement(MessageHistoryActive, { value: active }, blocks(texts, selectable)),
  ));

  beforeEach(async () => {
    await render(texts);
    expect(spanCounts()).toEqual([full[0], 0, 0, 0]);
  });

  it('leaves a pressed block alone across batches while the other blocks get their colours', async () => {
    await fire('onTouchStart', 1);
    await pass(1_000);
    expect(spanCounts()).toEqual(withoutPressed);
  });

  it.each([60, 120, 200, 290])('leaves the block alone through a double tap with %i ms between taps', async (gap) => {
    await tapToFocus();
    await pass(gap);
    expect(spanCounts()[3]).toBe(0);
    await tap();
    await pass(1_000);
    expect(spanCounts()).toEqual(withoutPressed);
    await fire('onBlur');
    await colourAll();
    expect(spanCounts()).toEqual(full);
  });

  it('waits for the focus that follows a tap instead of colouring first', async () => {
    await tapToFocus(120);
    await pass(1_000);
    expect(spanCounts()).toEqual(withoutPressed);
  });

  it.each([['a tap', () => tapToFocus()], ['a long press', longPress]])(
    'holds the block after %s and colours it once focus is lost', async (_name, touch) => {
      await touch();
      await pass(1_000);
      expect(spanCounts()).toEqual(withoutPressed);
      await fire('onBlur');
      await colourAll();
      expect(spanCounts()).toEqual(full);
    },
  );

  it('keeps holding a focused block when the list is scrolled', async () => {
    await longPress();
    await scrollPast();
    await pass(1_000);
    expect(spanCounts()).toEqual(withoutPressed);
  });

  it('holds a block that takes focus without a touch', async () => {
    await fire('onFocus');
    await pass(1_000);
    expect(spanCounts()).toEqual(withoutPressed);
  });

  it('keeps holding while one finger stays down and colours the block after the last one is lifted', async () => {
    await fire('onTouchStart', 1);
    await fire('onTouchStart', 2);
    await fire('onTouchEnd', 1);
    await pass(1_000);
    expect(spanCounts()).toEqual(withoutPressed);
    await fire('onTouchEnd');
    await colourAll();
    expect(spanCounts()).toEqual(full);
  });

  it('keeps holding a finger that stays down when the block loses focus', async () => {
    await tapToFocus();
    await fire('onTouchStart', 1);
    await fire('onBlur');
    await pass(1_000);
    expect(spanCounts()).toEqual(withoutPressed);
  });

  it('colours the block in the next batch after a scroll that starts on it', async () => {
    await scrollPast();
    await pass(50);
    expect(spanCounts()[3]).toBe(full[3]);
  });

  it('colours the block shortly after a tap that never takes focus', async () => {
    await tap();
    await pass(290);
    expect(spanCounts()[3]).toBe(0);
    await pass(60);
    expect(spanCounts()[3]).toBe(full[3]);
  });

  it('starts over when the block is pressed again while waiting for focus', async () => {
    await tap();
    await pass(200);
    await fire('onTouchStart', 1);
    await pass(1_000);
    expect(spanCounts()).toEqual(withoutPressed);
    await fire('onTouchEnd');
    await pass(290);
    expect(spanCounts()[3]).toBe(0);
    await colourAll();
    expect(spanCounts()).toEqual(full);
  });

  it.each([
    ['its page is left', false, true],
    ['its text stops being selectable', true, false],
  ])('stops holding once %s, because the native text is replaced there', async (_name, active, selectable) => {
    await longPress();
    await show(active, selectable);
    await colourAll();
    expect(spanCounts()).toEqual(full);
  });

  it.each([
    ['its page is left', () => show(false, true)],
    ['its text stops being selectable', () => show(true, false)],
    ['it unmounts', () => act(async () => root.render(null))],
  ])('leaves no timer behind when %s right after a tap', async (_name, leave) => {
    await fire('onTouchStart', 1);
    await pass(1_000);
    await fire('onTouchEnd');
    expect(vi.getTimerCount()).toBe(1);
    await leave();
    await pass(120);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops watching touches once a block has its colours', async () => {
    await colourAll();
    for (const text of texts) {
      expect(native.events.get(text)).toEqual({ onFocusCapture: expect.any(Function) });
    }
    const before = [...container.querySelectorAll('pre')];
    await fire('onFocusCapture');
    await show(false, true);
    const after = [...container.querySelectorAll('pre')];
    for (const index of [0, 1, 2]) expect(after[index]).toBe(before[index]);
    expect(after[3]).not.toBe(before[3]);
    expect(spanCounts()).toEqual(full);
    for (const text of texts) expect(native.events.get(text)).toEqual({});
  });
});
