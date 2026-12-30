// @vitest-environment jsdom
import { act, useImperativeHandle, type ReactNode, type Ref } from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_READER_DISPLAY, type ReaderDisplay } from '@cindy/maker-shared/reader-display';
import { MarkdownFileReader, buildMarkdownRestyleJs } from '@/session/MarkdownFileReader';
import { ReaderDisplayContext } from '@/session/readerMetrics';

const state = vi.hoisted(() => ({ html: [] as string[], loadEnd: () => {}, inject: vi.fn() }));
vi.mock('react-native-webview', () => ({
  WebView: (props: { source: { html: string }; onLoadEnd(): void; ref: Ref<unknown> }) => {
    useImperativeHandle(props.ref, () => ({ injectJavaScript: state.inject }), []);
    state.loadEnd = props.onLoadEnd;
    if (state.html.at(-1) !== props.source.html) state.html.push(props.source.html);
    return null;
  },
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }) };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/session/useHtmlBrowserViewport', () => ({ useHtmlBrowserViewport: () => ({}) }));
vi.mock('@/session/selectionQuote', () => ({ selectionQuoteMenuLabel: () => 'quote' }));

const page = (display: ReaderDisplay, markdown = '# Title') => (
  <ReaderDisplayContext.Provider value={display}>
    <MarkdownFileReader markdown={markdown} onFailure={() => {}} />
  </ReaderDisplayContext.Provider>
);
const large: ReaderDisplay = { ...DEFAULT_READER_DISPLAY, fontScale: 1.5 };

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.html = [];
  state.inject.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('restyles the open document in place instead of reloading it', () => {
  const view = render(page(DEFAULT_READER_DISPLAY));
  expect(state.html).toHaveLength(1);
  expect(state.html[0]).toContain('font-size: 16px');
  act(() => state.loadEnd());
  expect(state.inject).not.toHaveBeenCalled();
  view.rerender(page(large));
  expect(state.html).toHaveLength(1);
  expect(state.inject).toHaveBeenCalledTimes(1);
  expect(state.inject.mock.calls[0]![0]).toContain('font-size: 24px');
});

it('applies a change made while the document is still loading', () => {
  const view = render(page(DEFAULT_READER_DISPLAY));
  view.rerender(page(large));
  expect(state.inject).not.toHaveBeenCalled();
  act(() => state.loadEnd());
  expect(state.inject).toHaveBeenCalledTimes(1);
});

it('builds the next document with the current options', () => {
  const view = render(page(large, 'one'));
  act(() => state.loadEnd());
  view.rerender(page(large, 'two'));
  act(() => state.loadEnd());
  expect(state.html).toHaveLength(2);
  expect(state.html[1]).toContain('font-size: 24px');
  expect(state.inject).not.toHaveBeenCalled();
});

it('keeps the block being read in place', () => {
  document.head.innerHTML = '<style>p{}</style>';
  document.body.innerHTML = '<main id="xdt-content"><p>one</p><p>two</p></main>';
  const [one, two] = [...document.querySelectorAll('p')];
  const rect = (top: number, height: number) => ({ top, height, bottom: top + height }) as DOMRect;
  vi.spyOn(one!, 'getBoundingClientRect').mockReturnValue(rect(-120, 100));
  vi.spyOn(two!, 'getBoundingClientRect').mockReturnValueOnce(rect(-20, 100)).mockReturnValue(rect(30, 200));
  Object.defineProperty(window, 'scrollY', { value: 120, configurable: true });
  const scrollBy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
  window.eval(buildMarkdownRestyleJs('p{color:red}'));
  expect(document.querySelector('style')!.textContent).toBe('p{color:red}');
  expect(scrollBy).toHaveBeenCalledWith(0, 70);
});
