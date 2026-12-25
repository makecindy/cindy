// @vitest-environment jsdom
import { act, useImperativeHandle, type ReactNode, type Ref } from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PdfDocumentPreview } from '@/session/PdfDocumentPreview';
import { PdfPageMemoryContext, type PdfPageMemory } from '@/session/pdfPageRestore';

const state = vi.hoisted(() => ({
  web: {} as Record<string, (event?: unknown) => void>,
  platform: { OS: 'android' },
  colors: { surface: 'paper-a', textPrimary: 'ink-a' },
  size: 4,
  inject: vi.fn(),
}));
vi.mock('react-native-webview', () => ({
  WebView: (props: typeof state.web & { source: { html: string }; ref: Ref<unknown> }) => {
    useImperativeHandle(props.ref, () => ({ injectJavaScript: state.inject }), []);
    state.web = props;
    return <div data-testid="web" />;
  },
}));
vi.mock('react-native', () => ({
  Platform: state.platform,
  ActivityIndicator: () => <span data-testid="loading" />,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: state.colors }), useThemedStyles: () => ({}), textStyles: {}, lineHeight: {}, spacing: {}, typeScale: {},
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  TextInput: () => <input />,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('lucide-react-native', () => ({ ChevronLeft: null, ChevronRight: null, Search: null }));
vi.mock('@/session/PreviewChrome', () => ({
  PreviewIconButton: ({ label }: { label: string }) => <button>{label}</button>,
  PreviewToolLabel: ({ text }: { text: string }) => <span>{text}</span>,
  PreviewGlassGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('expo-file-system', () => ({ File: class {
  constructor(readonly uri: string) {}
  size = state.size;
  base64 = async () => 'data';
} }));
vi.mock('@/session/pdfPreviewSource', () => ({ preparePdfPreviewSource: async (uri: string) => ({ uri, release() {} }) }));
vi.mock('@/session/webviewRuntimeAssets', () => ({
  getCachedPdfRuntime: () => null, loadPdfRuntime: async () => ({ js: '', css: '', binaryAssets: {} }),
}));

const KEY = 'file:docs/report.pdf';
const pageCommand = (value: number) => `window.__cindyPdfCommand?.({"type":"page","value":${value}});true;`;
const status = (page: number, pages = 40) => ({
  nativeEvent: { data: JSON.stringify({ type: 'status', page, pages, zoom: 1 }) },
});
let pages: Map<string, number>;
let memory: PdfPageMemory;
const show = () => (
  <PdfPageMemoryContext.Provider value={memory}>
    <PdfDocumentPreview uri="report.pdf" />
  </PdfPageMemoryContext.Provider>
);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  pages = new Map();
  memory = {
    restorePage: () => pages.get(KEY),
    onPageChange: (page) => { pages.set(KEY, page); },
  };
});
afterEach(() => {
  cleanup();
  state.platform.OS = 'android';
  state.colors = { surface: 'paper-a', textPrimary: 'ink-a' };
  state.size = 4;
  state.inject.mockReset();
  vi.unstubAllGlobals();
});

it('restores the remembered page once and ignores later status echoes', async () => {
  pages.set(KEY, 12);
  const view = render(show());
  await act(async () => {});
  act(() => state.web.onMessage(status(1)));
  expect(state.inject).toHaveBeenCalledExactlyOnceWith(pageCommand(12));
  expect(pages.get(KEY)).toBe(12);
  act(() => state.web.onMessage(status(12)));
  expect(view.getByText('12 / 40')).toBeTruthy();
  act(() => state.web.onMessage(status(1)));
  expect(state.inject).toHaveBeenCalledOnce();
});

it('reports the reader page and restores it after the Android theme remount', async () => {
  const view = render(show());
  await act(async () => {});
  act(() => { state.web.onMessage(status(1)); state.web.onMessage(status(9)); });
  expect(state.inject).not.toHaveBeenCalled();
  expect(pages.get(KEY)).toBe(9);
  const previous = state.web;
  state.colors = { surface: 'paper-b', textPrimary: 'ink-b' };
  view.rerender(show());
  expect(view.getByTestId('web')).toBeTruthy();
  expect(state.web).not.toBe(previous);
  act(() => previous.onMessage(status(1)));
  expect(state.inject).not.toHaveBeenCalled();
  act(() => state.web.onMessage(status(1)));
  expect(state.inject).toHaveBeenCalledExactlyOnceWith(pageCommand(9));
  expect(pages.get(KEY)).toBe(9);
});

it('keeps the first page when the remembered page is beyond the document', async () => {
  pages.set(KEY, 41);
  render(show());
  await act(async () => {});
  act(() => { state.web.onMessage(status(1)); state.web.onMessage(status(3)); });
  expect(state.inject).not.toHaveBeenCalled();
  expect(pages.get(KEY)).toBe(3);
});

it('restores again after the iOS viewer reloads on a theme change', async () => {
  state.platform.OS = 'ios';
  pages.set(KEY, 12);
  const view = render(show());
  await act(async () => {});
  act(() => { state.web.onMessage(status(1)); state.web.onMessage(status(12)); state.web.onMessage(status(20)); });
  expect(state.inject).toHaveBeenCalledExactlyOnceWith(pageCommand(12));
  expect(pages.get(KEY)).toBe(20);
  const node = view.getByTestId('web');
  state.colors = { surface: 'paper-b', textPrimary: 'ink-b' };
  view.rerender(show());
  expect(view.getByTestId('web')).toBe(node);
  act(() => { state.web.onMessage(status(20)); state.web.onMessage(status(1)); });
  expect(state.inject).toHaveBeenCalledTimes(2);
  expect(state.inject).toHaveBeenLastCalledWith(pageCommand(20));
  expect(pages.get(KEY)).toBe(20);
});

it('does not jump back when a rerender hands the reader its own page', async () => {
  const view = render(show());
  await act(async () => {});
  act(() => { state.web.onMessage(status(1)); state.web.onMessage(status(9)); });
  expect(pages.get(KEY)).toBe(9);
  const node = view.getByTestId('web');
  const html = () => (state.web.source as unknown as { html: string }).html;
  const loaded = html();
  view.rerender(show());
  expect(view.getByTestId('web')).toBe(node);
  expect(html()).toBe(loaded);
  act(() => state.web.onMessage(status(10)));
  expect(state.inject).not.toHaveBeenCalled();
  expect(pages.get(KEY)).toBe(10);
});

it('ignores a status that arrives before the document is ready', async () => {
  pages.set(KEY, 12);
  const view = render(show());
  await act(async () => {});
  act(() => state.web.onMessage(status(1, 0)));
  expect(pages.get(KEY)).toBe(12);
  expect(state.inject).not.toHaveBeenCalled();
  view.unmount();
  render(show());
  await act(async () => {});
  act(() => state.web.onMessage(status(1)));
  expect(state.inject).toHaveBeenCalledExactlyOnceWith(pageCommand(12));
});

it('saves the first page of a loaded document', async () => {
  render(show());
  await act(async () => {});
  act(() => { state.web.onMessage(status(1)); state.web.onMessage(status(4)); state.web.onMessage(status(1)); });
  expect(pages.get(KEY)).toBe(1);
});

it('restores after an early status once the document is ready', async () => {
  pages.set(KEY, 12);
  render(show());
  await act(async () => {});
  act(() => { state.web.onMessage(status(1, 0)); state.web.onMessage(status(1)); state.web.onMessage(status(12)); });
  expect(state.inject).toHaveBeenCalledExactlyOnceWith(pageCommand(12));
  expect(pages.get(KEY)).toBe(12);
});

it('restores the page read before an iOS reload on a first visit', async () => {
  state.platform.OS = 'ios';
  const view = render(show());
  await act(async () => {});
  act(() => { state.web.onMessage(status(1)); state.web.onMessage(status(9)); });
  expect(state.inject).not.toHaveBeenCalled();
  const node = view.getByTestId('web');
  state.colors = { surface: 'paper-b', textPrimary: 'ink-b' };
  view.rerender(show());
  expect(view.getByTestId('web')).toBe(node);
  act(() => { state.web.onMessage(status(9)); state.web.onMessage(status(1)); });
  expect(state.inject).toHaveBeenCalledExactlyOnceWith(pageCommand(9));
  expect(pages.get(KEY)).toBe(9);
});
