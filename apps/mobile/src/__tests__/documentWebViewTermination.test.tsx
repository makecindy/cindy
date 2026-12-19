// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ModelDocumentPreview } from '@/session/ModelDocumentPreview';
import { PdfDocumentPreview } from '@/session/PdfDocumentPreview';
import { HtmlFileReader } from '@/session/HtmlFileReader';
import { MarkdownFileReader } from '@/session/MarkdownFileReader';

const state = vi.hoisted(() => ({
  web: {} as Record<string, (event?: unknown) => void>,
  release: vi.fn(),
  load: vi.fn(async () => 'data'),
}));
vi.mock('react-native-webview', () => ({
  WebView: (props: typeof state.web) => {
    state.web = props;
    return <div data-testid="web" />;
  },
}));
vi.mock('react-native', () => ({
  ActivityIndicator: () => <span data-testid="loading" />,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, onPress }: { children: ReactNode; onPress(): void }) => <button onClick={onPress}>{children}</button>,
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}), textStyles: {}, lineHeight: {}, spacing: {}, typeScale: {},
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>, TextInput: () => <input />,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('lucide-react-native', () => ({ ChevronLeft: null, ChevronRight: null, Search: null, RotateCcw: null }));
vi.mock('@/session/PreviewChrome', () => ({
  PreviewToolbar: () => <span>ready</span>, PreviewIconButton: () => null, PreviewToolLabel: () => null,
  PreviewGlassGroup: () => <span>ready</span>,
}));
vi.mock('expo-file-system', () => ({ File: class { size = 4; base64 = state.load; } }));
vi.mock('@/session/pdfPreviewSource', () => ({ preparePdfPreviewSource: async (uri: string) => ({ uri, release: state.release }) }));
vi.mock('@/session/pdfWebViewHtml', () => ({ buildPdfWebViewHtml: () => '<html/>' }));
vi.mock('@/session/webviewRuntimeAssets', () => ({
  getCachedModelViewerRuntime: () => null, loadModelViewerRuntime: async () => '',
  getCachedPdfRuntime: () => null, loadPdfRuntime: async () => ({}),
}));
vi.mock('@/session/useHtmlBrowserViewport', () => ({ useHtmlBrowserViewport: () => ({}) }));
vi.mock('@/session/selectionQuote', () => ({ selectionQuoteMenuLabel: () => 'quote' }));
vi.mock('@/session/selectableMarkdownHtml', () => ({ buildSelectableMarkdownHtml: (value: string) => value }));

beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); });
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

it.each(['pdf', 'model'] as const)('releases %s on crash and system reclaim, including during loading', async kind => {
  const show = (uri: string) => kind === 'pdf' ? <PdfDocumentPreview uri={uri} /> : <ModelDocumentPreview uri={uri} name="test.glb" />;
  const view = render(show('one'));
  await act(async () => {});
  const message = (web: typeof state.web, data: string) => web.onMessage({ nativeEvent: { data } });
  const ready = kind === 'pdf' ? '{"type":"status","page":1,"pages":1,"zoom":1}' : 'ready';
  const first = state.web;
  const node = view.getByTestId('web');
  act(() => message(first, ready));
  expect(view.getByText('ready')).toBeTruthy();
  expect(view.getByTestId('web')).toBe(node);
  if (kind === 'pdf') act(() => message(first, '{"type":"password"}'));
  act(() => {
    first.onRenderProcessGone({ nativeEvent: { didCrash: true } });
    first.onError();
    message(first, '{"type":"password"}');
  });
  expect(view.queryByTestId('web')).toBeNull();
  expect(view.queryByRole('textbox')).toBeNull();
  expect(state.load).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.click(view.getByRole('button')); });
  const second = state.web;
  expect(view.getByTestId('web')).not.toBe(node);
  expect(state.load).toHaveBeenCalledTimes(2);
  act(() => { first.onRenderProcessGone(); message(first, ready); first.onError(); });
  expect(view.queryByText('ready')).toBeNull();
  expect(view.getByTestId('web')).toBeTruthy();
  act(() => second.onRenderProcessGone({ nativeEvent: { didCrash: false } }));
  expect(view.queryByTestId('web')).toBeNull();
  expect(view.getByText('files.preview.readFailed')).toBeTruthy();
  await act(async () => view.rerender(show('two')));
  act(() => { second.onError(); message(state.web, ready); });
  expect(view.getByText('ready')).toBeTruthy();
  view.unmount();
  if (kind === 'pdf') expect(state.release).toHaveBeenCalledTimes(3);
});

it.each(['html', 'markdown'])('reports %s renderer loss once to its retry owner and ignores old callbacks', kind => {
  const onFailure = vi.fn(), onPageSwipe = vi.fn();
  const show = (value: string) => kind === 'markdown'
    ? <MarkdownFileReader markdown={value} onPageSwipe={onPageSwipe} onFailure={onFailure} />
    : <HtmlFileReader html={value} javaScriptEnabled={false} onFailure={onFailure} />;
  const view = render(show('old'));
  const old = state.web;
  view.rerender(show('new'));
  const current = state.web;
  act(() => old.onRenderProcessGone({ nativeEvent: { didCrash: false } }));
  expect(onFailure).not.toHaveBeenCalled();
  act(() => {
    current.onRenderProcessGone({ nativeEvent: { didCrash: true } });
    current.onRenderProcessGone({ nativeEvent: { didCrash: true } });
    current.onMessage?.({ nativeEvent: { data: 'markdown-page:next' } });
  });
  expect(onFailure).toHaveBeenCalledTimes(1);
  expect(onPageSwipe).not.toHaveBeenCalled();
});
