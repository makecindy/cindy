// @vitest-environment jsdom
import { createContext, runInContext } from 'node:vm';
import { act, useImperativeHandle, type ReactNode, type Ref } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ModelDocumentPreview } from '@/session/ModelDocumentPreview';
import { PdfDocumentPreview } from '@/session/PdfDocumentPreview';
import { HtmlFileReader } from '@/session/HtmlFileReader';
import { MarkdownFileReader } from '@/session/MarkdownFileReader';
import { palettes, type ThemeMode } from '@/theme/tokens';

const state = vi.hoisted(() => ({
  web: {} as Record<string, (event?: unknown) => void>,
  platform: { OS: 'ios' },
  mode: 'light' as ThemeMode,
  colorOverrides: {},
  html: '',
  size: 4,
  read: vi.fn(),
  inject: vi.fn(),
  release: vi.fn(),
  load: vi.fn(async () => 'data'),
}));
vi.mock('react-native-webview', () => ({
  WebView: (props: typeof state.web & { source: { html: string }; ref: Ref<unknown> }) => {
    useImperativeHandle(props.ref, () => ({ injectJavaScript: state.inject }), []);
    state.html = props.source.html;
    state.web = props;
    return <div data-testid="web" />;
  },
}));
vi.mock('react-native', () => ({
  Platform: state.platform,
  ActivityIndicator: () => <span data-testid="loading" />,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, onPress }: { children: ReactNode; onPress(): void }) => <button onClick={onPress}>{children}</button>,
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('@/theme', () => ({
  useTheme: () => ({ mode: state.mode, colors: { ...palettes[state.mode], ...state.colorOverrides } }),
  useThemedStyles: () => ({}), textStyles: {}, lineHeight: {}, spacing: {}, typeScale: {},
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  TextInput: ({ value, onChangeText, onSubmitEditing }: {
    value: string; onChangeText(value: string): void; onSubmitEditing(): void;
  }) => <input value={value} onChange={event => onChangeText(event.target.value)}
    onKeyDown={event => { if (event.key === 'Enter') onSubmitEditing(); }} />,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, options?: { count?: number }) => options?.count === undefined ? key : `${key} ${options.count}`,
}) }));
vi.mock('lucide-react-native', () => ({ ChevronLeft: null, ChevronRight: null, Search: null, RotateCcw: null }));
vi.mock('@/session/PreviewChrome', () => ({
  PreviewToolbar: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PreviewIconButton: ({ label, onPress }: { label: string; onPress(): void }) => <button onClick={onPress}>{label}</button>,
  PreviewToolLabel: ({ text }: { text: string }) => <span>{text}</span>,
  PreviewGlassGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('expo-file-system', () => ({ File: class {
  constructor(readonly uri: string) {}
  size = state.size;
  base64 = state.load;
} }));
vi.mock('expo-file-system/legacy', () => ({ EncodingType: { Base64: 'base64' }, readAsStringAsync: state.read }));
vi.mock('@/session/pdfPreviewSource', () => ({ preparePdfPreviewSource: async (uri: string) => ({ uri, release: state.release }) }));
vi.mock('@/session/webviewRuntimeAssets', () => ({
  getCachedModelViewerRuntime: () => null, loadModelViewerRuntime: async () => '',
  getCachedPdfRuntime: () => null, loadPdfRuntime: async () => ({ js: '', css: '', binaryAssets: {} }),
}));
vi.mock('@/session/useHtmlBrowserViewport', () => ({ useHtmlBrowserViewport: () => ({}) }));
vi.mock('@/session/selectionQuote', () => ({ selectionQuoteMenuLabel: () => 'quote' }));
vi.mock('@/session/selectableMarkdownHtml', () => ({ buildSelectableMarkdownHtml: (value: string) => value }));

beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); });
afterEach(() => {
  cleanup();
  state.platform.OS = 'ios';
  state.mode = 'light';
  state.colorOverrides = {};
  state.size = 4;
  state.read.mockReset();
  state.inject.mockReset();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each(['pdf', 'model'] as const)('releases %s on crash and system reclaim, including during loading', async kind => {
  const show = (uri: string) => kind === 'pdf' ? <PdfDocumentPreview uri={uri} /> : <ModelDocumentPreview uri={uri} name="test.glb" />;
  const view = render(show('one'));
  await act(async () => {});
  const message = (web: typeof state.web, data: string) => web.onMessage({ nativeEvent: { data } });
  const ready = kind === 'pdf' ? '{"type":"status","page":1,"pages":1,"zoom":1}' : 'ready';
  const tool = kind === 'pdf' ? 'message.attachmentPreview.find' : 'message.attachmentPreview.reset';
  const first = state.web;
  const node = view.getByTestId('web');
  act(() => message(first, ready));
  expect(view.getByText(tool)).toBeTruthy();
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
  expect(view.queryByText(tool)).toBeNull();
  expect(view.getByTestId('web')).toBeTruthy();
  act(() => second.onRenderProcessGone({ nativeEvent: { didCrash: false } }));
  expect(view.queryByTestId('web')).toBeNull();
  expect(view.getByText('files.preview.readFailed')).toBeTruthy();
  await act(async () => view.rerender(show('two')));
  act(() => { second.onError(); message(state.web, ready); });
  expect(view.getByText(tool)).toBeTruthy();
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

it.each(['html', 'markdown'])('reports %s iOS content-process termination once and ignores events from replaced or closed readers', kind => {
  state.platform.OS = 'ios';
  const onFailure = vi.fn(), onPageSwipe = vi.fn();
  const show = (value: string) => kind === 'markdown'
    ? <MarkdownFileReader markdown={value} onPageSwipe={onPageSwipe} onFailure={onFailure} />
    : <HtmlFileReader html={value} javaScriptEnabled={false} onFailure={onFailure} />;
  const view = render(show('old'));
  const old = state.web;
  expect(typeof old.onContentProcessDidTerminate).toBe('function');
  view.rerender(show('new'));
  const current = state.web;
  act(() => old.onContentProcessDidTerminate());
  expect(onFailure).not.toHaveBeenCalled();

  act(() => {
    current.onContentProcessDidTerminate();
    current.onContentProcessDidTerminate();
    current.onRenderProcessGone({ nativeEvent: { didCrash: false } });
    current.onMessage?.({ nativeEvent: { data: 'markdown-page:next' } });
  });
  expect(onFailure).toHaveBeenCalledTimes(1);
  expect(onPageSwipe).not.toHaveBeenCalled();
  view.unmount();

  const reopened = render(show('new'));
  const next = state.web;
  act(() => {
    current.onContentProcessDidTerminate();
    old.onContentProcessDidTerminate();
  });
  expect(onFailure).toHaveBeenCalledTimes(1);
  reopened.unmount();

  const last = render(show('new'));
  const latest = state.web;
  act(() => next.onContentProcessDidTerminate());
  expect(onFailure).toHaveBeenCalledTimes(1);
  act(() => {
    latest.onRenderProcessGone({ nativeEvent: { didCrash: false } });
    latest.onContentProcessDidTerminate();
  });
  expect(onFailure).toHaveBeenCalledTimes(2);
  last.unmount();
});

it('treats only the document HTTP error as fatal for a large HTML preview URL', () => {
  const onFailure = vi.fn();
  render(<HtmlFileReader html="" previewUrl="http://127.0.0.1:1234/index.html" onFailure={onFailure} />);
  const web = state.web;
  act(() => web.onHttpError({ nativeEvent: { url: 'http://127.0.0.1:1234/favicon.ico', statusCode: 404 } }));
  expect(onFailure).not.toHaveBeenCalled();
  act(() => web.onHttpError({ nativeEvent: { url: 'http://127.0.0.1:1234/index.html', statusCode: 500 } }));
  expect(onFailure).toHaveBeenCalledTimes(1);
});

it.each(['pdf', 'glb', 'gltf'])('loads Android %s from bounded reads outside the HTML', async extension => {
  state.platform.OS = 'android';
  const chunk = 192 * 1024;
  const input = Buffer.alloc(chunk + 2, 0xff);
  input.set([0, 128], chunk);
  state.size = input.length;
  const uri = 'file:///cache/private.' + extension;
  const view = render(extension === 'pdf' ? <PdfDocumentPreview uri={uri} /> : <ModelDocumentPreview uri={uri} name={uri} />);
  await act(async () => {});
  expect(state.load).not.toHaveBeenCalled();
  expect(state.read).not.toHaveBeenCalled();
  expect(state.html).not.toContain(uri);
  expect(state.html).not.toContain(';base64,');
  const model = { src: '', addEventListener: vi.fn() };
  const createObjectURL = vi.fn((_blob: Blob) => 'blob:preview');
  const getDocument = vi.fn((_options: { data: Uint8Array }) => ({ promise: new Promise(() => {}) }));
  const context = createContext({
    atob, Blob, URL: { createObjectURL }, addEventListener: vi.fn(),
    window: { ReactNativeWebView: { postMessage: (data: string) => state.web.onMessage({ nativeEvent: { data } }) } },
    document: { getElementById: () => model },
    IntersectionObserver: class {},
    pdfjsLib: { getDocument },
  });
  state.read.mockImplementation(async (_uri, { position, length }) => input.subarray(position, position + length).toString('base64'));
  state.inject.mockImplementation(script => runInContext(script, context));
  await act(async () => {
    runInContext(state.html.slice(state.html.lastIndexOf('<script>') + 8, state.html.lastIndexOf('</script>')), context);
    await new Promise(resolve => setImmediate(resolve));
  });
  expect(state.read.mock.calls).toEqual([
    [uri, { encoding: 'base64', position: 0, length: chunk }],
    [uri, { encoding: 'base64', position: chunk, length: 2 }],
  ]);
  expect(state.inject).toHaveBeenCalledTimes(2);
  if (extension === 'pdf') {
    expect(getDocument).toHaveBeenCalledOnce();
    expect(Buffer.from(getDocument.mock.calls[0][0].data).equals(input)).toBe(true);
  } else {
    expect(model.src).toBe('blob:preview');
    const blob = createObjectURL.mock.calls[0][0];
    expect(blob.type).toBe(extension === 'glb' ? 'model/gltf-binary' : 'model/gltf+json');
    expect(blob.size).toBe(input.length);
  }
  expect(view.queryByText('files.preview.readFailed')).toBeNull();
});

it('ignores duplicate requests and stale Android reads, and retries a failed chunk', async () => {
  state.platform.OS = 'android';
  let finish!: (value: string) => void;
  state.read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const view = render(<PdfDocumentPreview uri="first" />);
  await act(async () => {});
  const request = () => state.web.onMessage({ nativeEvent: { data: 'document-chunk:0' } });
  await act(async () => { request(); request(); });
  expect(state.read).toHaveBeenCalledOnce();
  await act(async () => view.rerender(<PdfDocumentPreview uri="second" />));
  await act(async () => finish('AQIDBA=='));
  expect(state.inject).not.toHaveBeenCalled();
  state.read.mockRejectedValueOnce(new Error('read failed'));
  await act(async () => request());
  expect(view.getByText('files.preview.readFailed')).toBeTruthy();
  await act(async () => { fireEvent.click(view.getByRole('button')); });
  state.read.mockResolvedValueOnce('AQIDBA==');
  await act(async () => request());
  await act(async () => request());
  expect(state.inject).toHaveBeenCalledOnce();
  expect(state.read).toHaveBeenCalledTimes(3);
  expect(state.read).toHaveBeenLastCalledWith('second', { encoding: 'base64', position: 0, length: 4 });
});

it.each(['ios', 'android'].flatMap(os => ['pdf', 'glb'].map(extension => ({ os, extension }))))(
  'streams $extension past its old limit on $os and drops pending reads on close', async ({ os, extension }) => {
    state.platform.OS = os;
    state.size = (extension === 'pdf' ? 31 : 51) * 1024 * 1024;
    const uri = 'file:///private/document.' + extension;
    const view = render(extension === 'pdf'
      ? <PdfDocumentPreview uri={uri} />
      : <ModelDocumentPreview uri={uri} name="test.glb" />);
    await act(async () => {});
    expect(view.getByTestId('web')).toBeTruthy();
    expect(state.html.length).toBeLessThan(32 * 1024);
    expect(state.html).not.toContain(uri);
    expect(state.load).not.toHaveBeenCalled();
    let finish!: (value: string) => void;
    state.read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const send = (data: string) => state.web.onMessage({ nativeEvent: { data } });
    const length = 192 * 1024;
    const position = extension === 'pdf' ? state.size - length : 0;
    const request = extension === 'pdf' ? 'document-range:' + position + ':' + length : 'document-chunk:0';
    await act(async () => {
      send('document-range:-1:4');
      send('document-range:1:0');
      send('document-range:0:' + (length + 1));
      send('document-range:' + state.size + ':1');
      send('document-chunk:1');
      send(request);
      send(request);
    });
    expect(state.read).toHaveBeenCalledExactlyOnceWith(uri, { encoding: 'base64', position, length });
    view.unmount();
    await act(async () => finish('AQIDBA=='));
    expect(state.inject).not.toHaveBeenCalled();
  },
);

it('serializes nonsequential PDF ranges, splitting long spans and rejecting incomplete data', async () => {
  state.size = 48 * 1024 * 1024;
  const view = render(<PdfDocumentPreview uri="file:///report.pdf" />);
  await act(async () => {});
  const chunk = 192 * 1024;
  const first = state.size - chunk - 2;
  const delivered = vi.fn();
  const posts: string[] = [];
  class PDFDataRangeTransport {
    constructor(readonly length: number) {}
    onDataRange = delivered;
  }
  const getDocument = vi.fn((_options: { range: { requestDataRange(begin: number, end: number): void } }) =>
    ({ promise: new Promise(() => {}) }));
  const context = createContext({
    atob, addEventListener: vi.fn(), document: { getElementById: vi.fn() },
    IntersectionObserver: class {}, pdfjsLib: { getDocument, PDFDataRangeTransport },
    window: { ReactNativeWebView: { postMessage: (data: string) => {
      posts.push(data);
      state.web.onMessage({ nativeEvent: { data } });
    } } },
  });
  state.read.mockImplementation(async (_uri, { position, length }) => Buffer.alloc(length, position % 256).toString('base64'));
  state.inject.mockImplementation(script => runInContext(script, context));
  await act(async () => {
    runInContext(state.html.slice(state.html.lastIndexOf('<script>') + 8, state.html.lastIndexOf('</script>')), context);
    await new Promise(resolve => setImmediate(resolve));
  });
  expect(getDocument).toHaveBeenCalledWith(expect.objectContaining({
    length: state.size, disableStream: true, disableAutoFetch: true, rangeChunkSize: chunk,
  }));
  const { range } = getDocument.mock.calls[0]![0];
  expect(state.read).not.toHaveBeenCalled();
  await act(async () => {
    range.requestDataRange(first, state.size);
    range.requestDataRange(1, 5);
    await new Promise(resolve => setImmediate(resolve));
  });
  expect(posts).toEqual(['document-range:' + first + ':' + chunk, 'document-range:' + (first + chunk) + ':2', 'document-range:1:4']);
  expect(delivered).toHaveBeenCalledTimes(2);
  expect(delivered.mock.calls[0]![0]).toBe(first);
  expect(delivered.mock.calls[0]![1].length).toBe(chunk + 2);
  expect([...delivered.mock.calls[1]![1]]).toEqual([1, 1, 1, 1]);
  state.read.mockResolvedValueOnce('QQ==');
  await act(async () => {
    range.requestDataRange(0, 10);
    await new Promise(resolve => setImmediate(resolve));
  });
  expect(view.getByText('files.preview.readFailed')).toBeTruthy();
  expect(delivered).toHaveBeenCalledTimes(2);
});

it('only shows pages and search results reported by the current Android PDF viewer', async () => {
  state.platform.OS = 'android';
  const preview = () => <PdfDocumentPreview uri="report.pdf" />;
  const view = render(preview());
  await act(async () => {});
  const find = 'message.attachmentPreview.find';
  const status = { nativeEvent: { data: '{"type":"status","page":2,"pages":3,"zoom":1}' } };
  const result = { nativeEvent: { data: '{"type":"search","matches":2}' } };
  const search = () => {
    act(() => state.web.onMessage(status));
    expect(view.getByText('2 / 3')).toBeTruthy();
    fireEvent.click(view.getByText(find));
    expect(view.queryByText(/attachmentPreview.matches/)).toBeNull();
    const input = view.getByRole('textbox');
    expect(view.getByDisplayValue('')).toBe(input);
    fireEvent.change(input, { target: { value: 'hello' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(state.inject).toHaveBeenLastCalledWith(expect.stringContaining('{"type":"find","value":"hello"}'));
    act(() => state.web.onMessage(result));
    expect(view.getByText('message.attachmentPreview.matches 2')).toBeTruthy();
    view.rerender(preview());
    expect(view.getByDisplayValue('hello')).toBe(input);
  };
  search();
  for (const mode of ['dark', 'light'] as const) {
    const previous = state.web;
    state.mode = mode;
    view.rerender(preview());
    act(() => { previous.onMessage(status); previous.onMessage(result); });
    expect(view.queryByText('2 / 3')).toBeNull();
    expect(view.queryByText(/attachmentPreview.matches/)).toBeNull();
    expect(view.queryByText(find)).toBeNull();
    expect(view.queryByRole('textbox')).toBeNull();
    expect(state.release).not.toHaveBeenCalled();
    state.inject.mockClear();
    search();
  }
});

it('requires a fresh password request after replacing the Android PDF viewer', async () => {
  state.platform.OS = 'android';
  const view = render(<PdfDocumentPreview uri="protected.pdf" />);
  await act(async () => {});
  const previous = state.web;
  const prompt = { nativeEvent: { data: '{"type":"password"}' } };
  act(() => previous.onMessage(prompt));
  fireEvent.change(view.getByRole('textbox'), { target: { value: 'draft' } });
  state.colorOverrides = { textPrimary: '#222' };
  view.rerender(<PdfDocumentPreview uri="protected.pdf" />);
  act(() => previous.onMessage(prompt));
  expect(view.queryByRole('textbox')).toBeNull();
  act(() => state.web.onMessage(prompt));
  expect(view.getByDisplayValue('')).toBe(view.getByRole('textbox'));
  expect(state.inject).not.toHaveBeenCalled();
});

it('waits for the current Android model before enabling reset after theme changes and retry', async () => {
  state.platform.OS = 'android';
  const preview = () => <ModelDocumentPreview uri="cube.glb" name="cube.glb" />;
  const view = render(preview());
  await act(async () => {});
  const reset = 'message.attachmentPreview.reset';
  const ready = { nativeEvent: { data: 'ready' } };
  const load = () => {
    const canvas = state.mode === 'dark' ? palettes.dark.surfaceChip : palettes.light.overlay;
    expect(state.html).toContain(`background:${palettes[state.mode].surface}`);
    expect(state.html).toContain(`background:${canvas}`);
    expect(view.getByTestId('loading')).toBeTruthy();
    expect(view.queryByText(reset)).toBeNull();
    act(() => state.web.onMessage(ready));
    expect(view.queryByTestId('loading')).toBeNull();
    fireEvent.click(view.getByText(reset));
    expect(state.inject).toHaveBeenCalledExactlyOnceWith('window.__cindyModelReset?.();true;');
    state.inject.mockClear();
  };
  load();
  for (const mode of ['dark', 'light'] as const) {
    const previous = state.web;
    state.mode = mode;
    view.rerender(preview());
    act(() => previous.onMessage(ready));
    load();
  }
  act(() => state.web.onError());
  await act(async () => { fireEvent.click(view.getByText('message.attachmentPreview.retry')); });
  load();
});

it.each(['pdf', 'model'])('isolates queued Android %s chunk requests across a theme change', async kind => {
  state.platform.OS = 'android';
  const uri = 'file:///cache/document';
  const preview = () => kind === 'pdf'
    ? <PdfDocumentPreview uri={uri} />
    : <ModelDocumentPreview uri={uri} name="test.glb" />;
  const view = render(preview());
  await act(async () => {});
  const oldView = view.getByTestId('web');
  const oldMessage = state.web.onMessage;
  const oldHtml = state.html;

  state.mode = 'dark';
  view.rerender(preview());
  expect(state.html).not.toBe(oldHtml);
  expect(oldView.isConnected).toBe(false);

  const request = { nativeEvent: { data: 'document-chunk:0' } };
  await act(async () => oldMessage(request));
  expect(state.read).not.toHaveBeenCalled();

  state.read.mockResolvedValueOnce('AQIDBA==');
  await act(async () => state.web.onMessage(request));
  expect(state.read).toHaveBeenCalledExactlyOnceWith(uri, { encoding: 'base64', position: 0, length: 4 });
  expect(state.inject).toHaveBeenCalledExactlyOnceWith('window.__cindyDocumentChunk?.(0,"AQIDBA==");true;');
  expect(view.queryByText('files.preview.readFailed')).toBeNull();
});
