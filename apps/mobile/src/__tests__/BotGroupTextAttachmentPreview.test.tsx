vi.mock("@/session/usePreviewChromeFrame", () => ({ usePreviewChromeFrame: () => ({ documentContentTop: 64, documentHeaderHeight: 64, top: 0, bottom: 0, left: 12, right: 12, sharedStatusRow: false }) }));
// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import type { BotGroupAttachment } from '@cindy/maker-shared/botGroupChat';
import { openBrowserAsync } from 'expo-web-browser';
import { Alert } from 'react-native';
import { writeClipboardText } from '@/session/messageActions';
import { downloadRemoteMediaShareTemp, withDownloadedRemoteMediaFile } from '@/session/remoteMediaDiskCacheExpo';
import { NativePreviewModal } from '@/session/NativePreviewModal';
import { hasActiveNativeModal } from '@/session/nativeModalPresentation';
import {
  BotGroupTextAttachmentPreview,
  botGroupTextAttachmentPreviewKind,
} from '@/session/BotGroupTextAttachmentPreview';

const downloadState = vi.hoisted(() => ({ text: '', diskFullCount: 0, failedCount: 0 }));
const saveState = vi.hoisted(() => ({
  saveFileAs: undefined as undefined | ((...args: unknown[]) => Promise<string>),
  deleted: [] as string[],
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name?: string) => name === 'CindyIncomingShare' && saveState.saveFileAs
    ? { saveFileAs: saveState.saveFileAs }
    : null,
}));
const large = vi.hoisted(() => ({
  enabled: false, whole: vi.fn(), close: vi.fn(), read: vi.fn(), html: vi.fn(),
}));
vi.mock('@/session/staticHtmlPreview', () => ({ startStaticHtmlPreview: large.html }));
const nativeList = vi.hoisted(() => ({ scrollToIndex: vi.fn() }));

vi.mock('expo-glass-effect', () => ({ GlassView: ({ children }: any) => children }));
vi.mock('@/session/useLiquidGlassAvailable', () => ({ useLiquidGlassAvailable: () => false }));
vi.mock('@/platform/chrome', () => ({
  NativePullDownMenu: ({ children, actions, onAction }: { children: React.ReactNode; actions: { id: string; title: string; disabled?: boolean }[]; onAction(id: string): void }) =>
    createElement('div', null, children, ...actions.map(({ id, title, disabled }) =>
      createElement('button', { key: id, 'aria-label': title, disabled, onClick: () => onAction(id) }))),
  usesNativePullDownMenu: () => true,
}));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ withDownloadedRemoteMediaFile: vi.fn(), downloadRemoteMediaShareTemp: vi.fn() }));
vi.mock('expo-web-browser', () => ({ openBrowserAsync: vi.fn(async () => ({})) }));
vi.mock('lucide-react-native', () => Object.fromEntries(['ExternalLink','X','Copy','Search','WrapText','ListOrdered','ChevronLeft','ChevronRight','Ellipsis','Minus','Plus'].map(key => [key, () => null])));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, monoFont: 'monospace', useTheme: () => ({ colors: tokens.lightColors }), ThemeOverrideProvider: ({ children }: any) => children, useThemedStyles: (make: any) => make(tokens.lightColors) };
});
vi.mock('@legendapp/list/react-native', async () => ({ LegendList: (await import('react-native')).FlatList }));
vi.mock('@/session/messageActions', () => ({ writeClipboardText: vi.fn().mockResolvedValue(undefined) }));
vi.mock('expo-file-system', () => ({
  File: class {
    uri: string;
    parentDirectory: { name: string; exists: boolean; list(): unknown[]; delete(): void };
    constructor(uri: string) {
      this.uri = uri;
      const slash = uri.lastIndexOf('/');
      const parentUri = slash >= 0 ? uri.slice(0, slash) : '';
      this.parentDirectory = {
        name: parentUri.split('/').pop() ?? '',
        exists: true,
        list: () => [],
        delete: () => { saveState.deleted.push(parentUri); },
      };
    }
    get exists() { return !saveState.deleted.includes(this.uri); }
    delete() { saveState.deleted.push(this.uri); }
  },
  FileMode: { ReadOnly: 'read' },
}));
vi.mock('expo-sharing', () => ({ shareAsync: vi.fn() }));
vi.mock('@/session/FileBrowserSegmentedControl', () => ({ FileBrowserSegmentedControl: () => null }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => undefined), removeItem: vi.fn(async () => undefined) },
}));
vi.mock('@/session/DiagramDocumentPreview', () => ({ DiagramDocumentPreview: () => null }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ visible, children }: any) => visible ? children : null }));
vi.mock('@/components/AppText', async () => {
  const React = await import('react');
  return {
    Text: ({ children, testID }: any) => React.createElement('span', { 'data-testid': testID }, children),
    TextInput: (await import('react-native')).TextInput,
  };
});
vi.mock('@/session/HtmlFileReader', async () => {
  const React = await import('react');
  return {
    HtmlFileReader: ({ html, javaScriptEnabled, testID, onFailure, previewUrl }: any) => React.createElement('div', {
      onClick: () => onFailure(),
      'data-testid': testID,
      'data-javascript-enabled': String(javaScriptEnabled),
      'data-url': previewUrl,
    }, html),
  };
});
vi.mock('@/session/MarkdownFileReader', async () => {
  const React = await import('react');
  return {
    MarkdownFileReader: ({ markdown, imageSources, testID, onFailure }: any) => React.createElement('div', {
      onClick: () => onFailure(),
      'data-testid': testID,
      'data-image-source-count': String(imageSources?.size ?? 'missing'),
    }, markdown),
  };
});
vi.mock('react-native-safe-area-context', async () => {
  const React = await import('react');
  return {
    useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
    SafeAreaProvider: ({ children }: any) => React.createElement('div', null, children),
    SafeAreaView: ({ children }: any) => React.createElement('div', null, children),
  };
});
vi.mock('react-native', async () => {
  const React = await import('react');
  const render = (tag: string) => ({ children, testID, accessibilityLabel, onPress, onChangeText, value }: any) => React.createElement(tag, {
    'data-testid': testID,
    'aria-label': accessibilityLabel,
    value,
    onChange: onChangeText ? (event: any) => onChangeText(event.target.value) : undefined,
    onClick: onPress,
  }, children);
  return {
    Alert: { alert: vi.fn() },
    BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
    StatusBar: render('i'),
    Platform: { OS: 'android' },
    ScrollView: ({ children, testID, horizontal, contentContainerStyle }: any) => React.createElement('div', {
      'data-testid': testID,
      'data-scroll-axis': horizontal ? 'horizontal' : 'vertical',
      'data-content-flex-grow': contentContainerStyle?.flexGrow,
      'data-content-flex': contentContainerStyle?.flex,
    }, children),
    TextInput: render('input'),
    ActivityIndicator: render('span'),
    FlatList: React.forwardRef((props: any, ref) => {
      React.useImperativeHandle(ref, () => ({ scrollToIndex: nativeList.scrollToIndex }));
      const { data, renderItem, testID } = props;
      return React.createElement('div', {
      'data-testid': testID,
      'data-row-count': String(data.length),
    }, ...data.slice(0, 5).map((item: string, index: number) => React.createElement(React.Fragment, { key: String(index) }, renderItem({ item, index }))));
    }),
    Modal: ({ children, visible, onRequestClose }: any) => visible ? React.createElement('div', { 'data-testid': 'modal', onKeyDown: () => onRequestClose() }, children) : null,
    Pressable: render('button'),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    View: render('div'),
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
});

beforeEach(() => {
  large.enabled = false;
  large.whole.mockReset();
  large.read.mockReset();
  large.close.mockClear();
  large.html.mockReset();
  downloadState.text = '';
  downloadState.diskFullCount = 0;
  downloadState.failedCount = 0;
  vi.mocked(Alert.alert).mockClear();
  vi.mocked(downloadRemoteMediaShareTemp).mockReset();
  saveState.saveFileAs = undefined;
  saveState.deleted = [];
  vi.mocked(openBrowserAsync).mockClear();
  vi.mocked(withDownloadedRemoteMediaFile).mockReset().mockImplementation(async (
    _url,
    _mimeType,
    _maxBytes,
    read,
    _signal,
    onDiskFull,
  ) => {
    if (downloadState.diskFullCount > 0) {
      downloadState.diskFullCount -= 1;
      onDiskFull?.();
      return null;
    }
    if (downloadState.failedCount > 0) {
      downloadState.failedCount -= 1;
      return null;
    }
    if (large.enabled) {
      const data = new TextEncoder().encode(downloadState.text);
      return read({
        uri: 'file:///attachment', size: 11 * 1024 * 1024, text: large.whole,
        open: () => ({
          offset: 0, close: large.close,
          async readBytes(length: number) {
            large.read(this.offset, length);
            return data.slice(this.offset, this.offset + length);
          },
        }),
      } as never);
    }
    return read({ text: async () => downloadState.text } as never);
  });
});

function makeAttachment(id: string, name: string, url: string): BotGroupAttachment {
  return { id, name, category: 'file', mimeType: 'application/octet-stream', size: 32, path: null, url };
}

async function renderPreview(kind: 'html' | 'markdown' | 'json', fileName: string, text: string, urls: string | readonly string[] = 'https://files.example.test/' + fileName, embedded = false) {
  downloadState.text = text;
  const resolvedUrls = typeof urls === 'string' ? [urls] : [...urls];
  let resolveIndex = 0;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const resolve = vi.fn(async (id: string, _signal?: AbortSignal) => {
    const url = resolvedUrls[Math.min(resolveIndex, resolvedUrls.length - 1)]!;
    resolveIndex += 1;
    return makeAttachment(id, fileName, url);
  });
  const onClose = vi.fn();
  await act(async () => {
    const preview = createElement(BotGroupTextAttachmentPreview, {
      attachmentId: 'attachment-id', fileName, kind, resolve, onClose, embedded,
    });
    root!.render(embedded ? createElement(NativePreviewModal, { onRequestClose: onClose }, preview) : preview);
    await new Promise(done => setTimeout(done, 0));
  });
  return { container: host, resolve, onClose, url: resolvedUrls[0]! };
}

it('reports copy failure without re-reading the open JSON and retries only on another tap', async () => {
  const text = '{"fixture":"kept in the preview"}';
  const { container, resolve } = await renderPreview('json', 'test.json', text);
  const preview = container.querySelector('[data-testid="groupChat.server.attachmentJsonPreview"]');
  expect(preview?.textContent).toContain('kept in the preview');
  const copy = container.querySelector<HTMLButtonElement>('[aria-label="message.renderer.copyDetailContent"]')!;
  const clipboard = vi.mocked(writeClipboardText).mockClear()
    .mockRejectedValueOnce(new Error('clipboard unavailable')).mockResolvedValueOnce(undefined);
  await act(async () => copy.click());
  expect(clipboard).toHaveBeenCalledExactlyOnceWith(text);
  expect(Alert.alert).toHaveBeenCalledExactlyOnceWith('message.renderer.copyStateFailed');
  expect(preview?.textContent).toContain('kept in the preview');
  await act(async () => copy.click());
  expect(clipboard).toHaveBeenCalledTimes(2);
  expect(clipboard).toHaveBeenLastCalledWith(text);
  expect(Alert.alert).toHaveBeenCalledOnce();
  expect(resolve).toHaveBeenCalledOnce();
});

it('does not present a late clipboard error after the caller has closed the attachment', async () => {
  const { container } = await renderPreview('json', 'notes.json', '{"ready":true}');
  let reject!: (error: Error) => void;
  vi.mocked(writeClipboardText).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  const copy = container.querySelector<HTMLButtonElement>('[aria-label="message.renderer.copyDetailContent"]')!;
  await act(async () => copy.click());
  act(() => root!.render(null));
  await act(async () => reject(new Error('clipboard unavailable')));
  expect(Alert.alert).not.toHaveBeenCalled();
});

describe('bot-group text attachment preview kinds', () => {
  it.each([
    ['report.html', 'html'],
    ['report.htm', 'html'],
    ['notes.md', 'markdown'],
    ['notes.markdown', 'markdown'],
    ['summary.json', 'json'],
    ['page.xhtml', 'text'],
    ['source.ts', 'text'],
    ['archive.zip', null],
  ] as const)('classifies %s as %s', (name, expected) => {
    expect(botGroupTextAttachmentPreviewKind(name)).toBe(expected);
  });
});

describe('BotGroupTextAttachmentPreview', () => {
  it('adjusts reading options over the open text and closes them again', async () => {
    const { container } = await renderPreview('json', 'summary.json', '{}');
    const press = (selector: string) => act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
    const shown = (id: string) => container.querySelector(`[data-testid="readerDisplay.${id}"]`);
    await press('[aria-label="message.readerDisplay.title"]');
    expect(shown('reset')).toBeNull();
    await press('[data-testid="readerDisplay.larger"]');
    expect(shown('percent')?.textContent).toContain('115');
    await press('[data-testid="readerDisplay.reset"]');
    expect(shown('percent')?.textContent).toContain('100');
    await press('[data-testid="readerDisplay.close"]');
    expect(shown('panel')).toBeNull();
    expect(container.textContent).toContain('{}');
  });

  it.each([false, true])('closes only the reading options on system back, then the document (inside a gallery: %s)', async (embedded) => {
    const { container, onClose } = await renderPreview('json', 'summary.json', '{}', undefined, embedded);
    const back = () => act(async () => {
      container.querySelector('[data-testid="modal"]')!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }));
    });
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="message.readerDisplay.title"]')!.click());
    await back();
    expect(container.querySelector('[data-testid="readerDisplay.panel"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await back();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('offers no reading options while a page or diagram is rendered', async () => {
    const { container } = await renderPreview('html', 'report.html', '<p>Report</p>');
    expect(container.querySelector('[aria-label="message.readerDisplay.title"]')).toBeNull();
  });

  it.each([
    ['html', 'report.html', 'Html'],
    ['markdown', 'notes.md', 'Markdown'],
  ] as const)('reopens a fresh %s reader only after manual retry', async (kind, fileName, reader) => {
    const { container, resolve } = await renderPreview(kind, fileName, 'Report');
    const selector = `[data-testid="groupChat.server.attachment${reader}Preview"]`;
    const first = container.querySelector<HTMLElement>(selector)!;
    act(() => first.click());
    expect(container.querySelector(selector)).toBeNull();
    expect(resolve).toHaveBeenCalledTimes(1);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="groupChat.server.attachmentPreviewRetry"]')!.click());
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(container.querySelector(selector)?.textContent).toBe('Report');
    expect(container.querySelector(selector)).not.toBe(first);
  });

  it('keeps the timeline covered during a failed text preview and until the last preview closes', async () => {
    downloadState.failedCount = 1;
    expect(hasActiveNativeModal()).toBe(false);
    const { container, onClose } = await renderPreview('markdown', 'notes.md', '');
    expect(container.querySelector('[data-testid="groupChat.server.attachmentPreview.failed"]')).not.toBeNull();
    expect(hasActiveNativeModal()).toBe(true);
    const other = createRoot(document.createElement('div'));
    try {
      act(() => other.render(<NativePreviewModal visible />));
      act(() => root!.render(null));
      expect(hasActiveNativeModal()).toBe(true);
      act(() => other.render(<NativePreviewModal visible={false} />));
      expect(hasActiveNativeModal()).toBe(false);
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      act(() => other.unmount());
    }
  });

  it.each(['resolve', 'reject', 'abort'] as const)('unlocks sharing when a retried preview cancels pending share preparation (%s)', async outcome => {
    const { shareAsync } = await import('expo-sharing');
    const nativeShare = vi.mocked(shareAsync).mockReset().mockResolvedValue(undefined);
    let finish!: () => void;
    vi.mocked(downloadRemoteMediaShareTemp)
      .mockImplementationOnce(() => new Promise<string | null>((resolve, reject) => {
        finish = () => outcome === 'reject' ? reject(new Error('cancelled')) : resolve(outcome === 'abort' ? null : 'file:///cache/stale.md');
      }))
      .mockResolvedValueOnce('file:///cache/new.md');
    downloadState.failedCount = 1;
    const { container } = await renderPreview('markdown', 'notes.md', '# Notes');
    const share = () => container.querySelector<HTMLButtonElement>('[aria-label="message.attachmentPreview.share"]')!;
    await act(async () => share().click());
    expect(share().disabled).toBe(true);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="groupChat.server.attachmentPreviewRetry"]')!.click());
    expect(container.querySelector('[data-testid="groupChat.server.attachmentMarkdownPreview"]')?.textContent).toBe('# Notes');
    expect(vi.mocked(downloadRemoteMediaShareTemp).mock.calls[0]![3]?.aborted).toBe(true);
    expect(share().disabled).toBe(true);
    await act(async () => finish());
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(nativeShare).not.toHaveBeenCalled();
    expect(share().disabled).toBe(false);
    await act(async () => share().click());
    expect(nativeShare).toHaveBeenCalledExactlyOnceWith('file:///cache/new.md', { mimeType: 'application/octet-stream' });
  });

  it('starts just one share for two presses before the disabled state commits', async () => {
    const { shareAsync } = await import('expo-sharing');
    const nativeShare = vi.mocked(shareAsync).mockReset().mockResolvedValue(undefined);
    vi.mocked(downloadRemoteMediaShareTemp).mockResolvedValue('file:///cache/notes.md');
    const { container } = await renderPreview('markdown', 'notes.md', '# Notes');
    const share = container.querySelector<HTMLButtonElement>('[aria-label="message.attachmentPreview.share"]')!;
    await act(async () => { share.click(); share.click(); });
    expect(downloadRemoteMediaShareTemp).toHaveBeenCalledTimes(1);
    expect(nativeShare).toHaveBeenCalledTimes(1);
  });

  it('keeps the timeline covered by a share error even if the preview closes first', async () => {
    vi.mocked(downloadRemoteMediaShareTemp).mockRejectedValueOnce(new Error('download unavailable'));
    const { container } = await renderPreview('markdown', 'notes.md', '# Notes');
    const share = container.querySelector<HTMLButtonElement>('[aria-label="message.attachmentPreview.share"]')!;
    expect(share).not.toBeNull();
    await act(async () => share.click());

    const [title, , buttons] = vi.mocked(Alert.alert).mock.calls[0]!;
    expect(title).toBe('groupChat.server.attachmentFailed');
    act(() => root!.render(null));
    expect(hasActiveNativeModal()).toBe(true);
    buttons?.[0]?.onPress?.();
    expect(hasActiveNativeModal()).toBe(false);
  });

  it('renders HTML with JavaScript disabled after resolving a fresh HTTPS attachment', async () => {
    const { container, resolve } = await renderPreview('html', 'report.html', '<script>steal()</script><p>Report</p>');
    const reader = container.querySelector('[data-testid="groupChat.server.attachmentHtmlPreview"]');
    expect(resolve).toHaveBeenCalledWith('attachment-id', expect.any(AbortSignal));
    expect(reader?.getAttribute('data-javascript-enabled')).toBe('false');
    expect(reader?.textContent).toContain('Report');
    expect(openBrowserAsync).not.toHaveBeenCalled();
  });

  it('keeps valid HTML form-feed whitespace readable', async () => {
    const { container } = await renderPreview('html', 'report.html', '<div\fclass="report">Form feed</div>');
    const reader = container.querySelector('[data-testid="groupChat.server.attachmentHtmlPreview"]');
    expect(reader).not.toBeNull();
    expect(reader?.textContent).toContain('Form feed');
  });

  it('sends Markdown through the existing reader without allowing remote image sources', async () => {
    const body = '![tracking pixel](https://tracker.example.test/pixel.png)';
    const { container } = await renderPreview('markdown', 'notes.md', body);
    const reader = container.querySelector('[data-testid="groupChat.server.attachmentMarkdownPreview"]');
    expect(reader?.getAttribute('data-image-source-count')).toBe('0');
    expect(reader?.textContent).toBe(body);
  });

  it('pages large attachments without a whole-file read and cancels when closed', async () => {
    large.enabled = true;
    const body = 'alpha' + 'a'.repeat(65531) + '\nbeta' + 'b'.repeat(70000);
    const { container } = await renderPreview('json', 'report.json', body);
    expect(large.read).toHaveBeenCalledExactlyOnceWith(0, 65536 + 2048);
    expect(container.textContent).toContain('alpha');
    expect(container.textContent).not.toContain('beta');
    const next = container.querySelector('[aria-label="message.attachmentPreview.nextPage"]') as HTMLButtonElement;
    await act(async () => next.click());
    expect(container.textContent).toContain('beta');
    expect(container.textContent).not.toContain('alpha');
    expect(large.close).toHaveBeenCalledTimes(2);
    const previous = container.querySelector('[aria-label="message.attachmentPreview.previousPage"]') as HTMLButtonElement;
    await act(async () => previous.click());
    expect(container.textContent).toContain('alpha');
    expect(large.read).toHaveBeenCalledTimes(2);
    expect(large.whole).not.toHaveBeenCalled();
    const call = vi.mocked(withDownloadedRemoteMediaFile).mock.calls[0]!;
    expect(call[2]).toBeUndefined();
    expect(call[4]?.aborted).toBe(false);
    act(() => root!.unmount());
    root = undefined;
    expect(call[4]?.aborted).toBe(true);
  });

  it('opens a large HTML attachment without scripts, falling back to paged source if the renderer dies', async () => {
    large.enabled = true;
    large.html.mockResolvedValue('http://127.0.0.1/preview/index.html');
    const { container } = await renderPreview('html', 'page.html', '<h1>Report</h1>' + ' '.repeat(70000));
    const html = container.querySelector('[data-url]') as HTMLElement;
    expect(html.getAttribute('data-javascript-enabled')).toBe('false');
    expect(html.getAttribute('data-url')).toBe('http://127.0.0.1/preview/index.html');
    const signal = large.html.mock.calls[0]![1];
    await act(async () => html.click());
    expect(signal.aborted).toBe(true);
    expect(container.textContent).toContain('<h1>Report</h1>');
    expect(large.whole).not.toHaveBeenCalled();
  });

  it('stops on binary data in a large document before starting a rich renderer', async () => {
    large.enabled = true;
    const { container } = await renderPreview('html', 'page.html', 'abc\x00' + ' '.repeat(70000));
    expect(container.querySelector('[data-testid="groupChat.server.attachmentPreview.binary"]')).not.toBeNull();
    expect(large.html).not.toHaveBeenCalled();
    expect(large.whole).not.toHaveBeenCalled();
  });

  it('shows a disk space error, retries with fresh authorization, then displays numbered JSON lines', async () => {
    downloadState.diskFullCount = 1;
    const { container, resolve } = await renderPreview('json', 'summary.json', '{"first":1}\n{"second":2}');
    expect(container.querySelector('[data-testid="groupChat.server.attachmentPreview.no-space"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="groupChat.server.attachmentPreviewOpenOutside"]')).not.toBeNull();
    const retry = container.querySelector('[data-testid="groupChat.server.attachmentPreviewRetry"]') as HTMLButtonElement;
    await act(async () => {
      retry.click();
      await new Promise(done => setTimeout(done, 0));
    });
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="groupChat.server.attachmentJsonPreview"]')?.textContent).toBe('1{"first":1}2{"second":2}');
  });

  it('caps excessive JSON line lists and tells the user when the preview is truncated', async () => {
    const body = Array.from({ length: 10_001 }, (_, index) => String(index)).join('\n');
    const { container } = await renderPreview('json', 'large.json', body);
    expect(container.querySelector('[data-testid="groupChat.server.attachmentJsonPreview"]')?.getAttribute('data-row-count')).toBe('10000');
    expect(container.textContent).toContain('groupChat.server.attachmentPreviewTruncated');
  });

  it('caps the rendered length of a single-line JSON file', async () => {
    const { container } = await renderPreview('json', 'compact.json', '{"value":"' + 'x'.repeat(256_000) + '"}');
    const list = container.querySelector('[data-testid="groupChat.server.attachmentJsonPreview"]');
    expect(list?.textContent?.length).toBeLessThanOrEqual(4_097);
    await act(async () => (container.querySelector('[aria-label="message.renderer.copyDetailContent"]') as HTMLButtonElement).click());
    expect(writeClipboardText).toHaveBeenLastCalledWith('{"value":"' + 'x'.repeat(256_000) + '"}');
    expect(container.textContent).toContain('groupChat.server.attachmentPreviewTruncated');
  });

  it('caps the total character budget across JSON lines', async () => {
    const body = Array.from({ length: 32 }, () => 'x'.repeat(4_096)).join('\n');
    const { container } = await renderPreview('json', 'many-lines.json', body);
    const list = container.querySelector('[data-testid="groupChat.server.attachmentJsonPreview"]');
    expect(list?.getAttribute('data-row-count')).toBe('25');
    expect(container.textContent).toContain('groupChat.server.attachmentPreviewTruncated');
  });

  it('finds the distant visible line and asks the virtual list to position it', async () => {
    const body = Array.from({ length: 10_001 }, (_, index) => String(index)).join('\n');
    const { container } = await renderPreview('json', 'large.json', body);
    await act(async () => (container.querySelector('[aria-label="message.attachmentPreview.find"]') as HTMLButtonElement).click());
    const field = container.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '9999');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => (container.querySelector('[aria-label="message.attachmentPreview.next"]') as HTMLButtonElement).click());
    expect(nativeList.scrollToIndex).toHaveBeenLastCalledWith({ index: 9999, viewPosition: 0.3, animated: false });
  });

  it('shows an explicit empty state for an empty text attachment', async () => {
    const { container } = await renderPreview('json', 'empty.json', '');
    expect(container.querySelector('[data-testid="groupChat.server.attachmentPreview.empty"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="groupChat.server.attachmentPreview.failed"]')).toBeNull();
  });

  it('keeps the retry and browser fallback reachable together in a scrollable error view', async () => {
    downloadState.diskFullCount = 1;
    const { container } = await renderPreview('markdown', 'notes.md', 'body');
    const retry = container.querySelector<HTMLButtonElement>('[data-testid="groupChat.server.attachmentPreviewRetry"]')!;
    const outside = container.querySelector<HTMLButtonElement>('[data-testid="groupChat.server.attachmentPreviewOpenOutside"]')!;
    const scroller = retry.closest('[data-scroll-axis="vertical"]');
    expect(scroller).not.toBeNull();
    expect(scroller?.contains(outside)).toBe(true);
    expect(scroller?.textContent).toContain('groupChat.server.attachmentPreviewNoSpace');
    expect(scroller?.getAttribute('data-content-flex-grow')).toBe('1');
    expect(scroller?.hasAttribute('data-content-flex')).toBe(false);
    await act(async () => retry.click());
    expect(container.querySelector('[data-testid="groupChat.server.attachmentMarkdownPreview"]')).not.toBeNull();
  });

  it('renews the attachment URL before opening the browser fallback', async () => {
    downloadState.diskFullCount = 1;
    const expiredUrl = 'https://files.example.test/expired.md';
    const renewedUrl = 'https://files.example.test/renewed.md';
    const { container, resolve, onClose } = await renderPreview('markdown', 'notes.md', 'body', [expiredUrl, renewedUrl]);
    const openOutside = container.querySelector('[data-testid="groupChat.server.attachmentPreviewOpenOutside"]') as HTMLButtonElement;
    await act(async () => {
      openOutside.click();
      await new Promise(done => setTimeout(done, 0));
    });
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(openBrowserAsync).toHaveBeenCalledWith(renewedUrl);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('rejects local file URLs and offers browser fallback only for a user-selected binary Markdown file', async () => {
    const local = await renderPreview('html', 'report.html', '<p>private</p>', 'file:///private/secret.html');
    expect(local.container.querySelector('[data-testid="groupChat.server.attachmentPreview.failed"]')).not.toBeNull();
    expect(withDownloadedRemoteMediaFile).not.toHaveBeenCalled();
    act(() => root?.unmount());
    root = undefined;
    local.container.remove();
    host = undefined;

    const binary = await renderPreview('markdown', 'notes.md', String.fromCharCode(0) + 'binary');
    expect(binary.container.querySelector('[data-testid="groupChat.server.attachmentPreview.binary"]')).not.toBeNull();
    const openOutside = binary.container.querySelector('[data-testid="groupChat.server.attachmentPreviewOpenOutside"]') as HTMLButtonElement;
    await act(async () => openOutside.click());
    expect(openBrowserAsync).toHaveBeenCalledWith(binary.url);
    expect(binary.onClose).toHaveBeenCalledOnce();
  });
});


describe('Android text attachment save to phone', () => {
  it('saves the text attachment original through Save As after loading its authorized source', async () => {
    const save = vi.fn().mockResolvedValue('saved');
    saveState.saveFileAs = save;
    const { container, url } = await renderPreview('markdown', 'notes.md', '# Notes');
    vi.mocked(downloadRemoteMediaShareTemp).mockResolvedValueOnce('file:///cache/share/notes.md');
    const saveButton = container.querySelector<HTMLButtonElement>('[aria-label="files.preview.saveToPhone"]');
    expect(saveButton).not.toBeNull();
    await act(async () => saveButton!.click());
    expect(downloadRemoteMediaShareTemp).toHaveBeenCalledExactlyOnceWith(
      url, 'application/octet-stream', 'notes.md', expect.any(AbortSignal),
    );
    expect(save).toHaveBeenCalledExactlyOnceWith('file:///cache/share/notes.md', 'notes.md', 'application/octet-stream');
    expect(saveState.deleted).toContain('file:///cache/share/notes.md');
    expect(saveState.deleted).toContain('file:///cache/share');
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(container.querySelector('[aria-label="message.attachmentPreview.share"]')).not.toBeNull();
  });

  it('treats cancelling the Save As picker as a no-op', async () => {
    saveState.saveFileAs = vi.fn().mockResolvedValue('cancelled');
    const { container } = await renderPreview('markdown', 'notes.md', '# Notes');
    vi.mocked(downloadRemoteMediaShareTemp).mockResolvedValueOnce('file:///cache/share/notes.md');
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="files.preview.saveToPhone"]')!.click());
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it('alerts a real save failure', async () => {
    saveState.saveFileAs = vi.fn().mockRejectedValue(new Error('disk full'));
    const { container } = await renderPreview('markdown', 'notes.md', '# Notes');
    vi.mocked(downloadRemoteMediaShareTemp).mockResolvedValueOnce('file:///cache/share/notes.md');
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="files.preview.saveToPhone"]')!.click());
    expect(Alert.alert).toHaveBeenCalledOnce();
    expect(vi.mocked(Alert.alert).mock.calls[0]?.[0]).toBe('files.preview.saveFailed');
  });

  it('hides the save action on native packages without the bridge while keeping sharing', async () => {
    const { container } = await renderPreview('markdown', 'notes.md', '# Notes');
    expect(container.querySelector('[aria-label="files.preview.saveToPhone"]')).toBeNull();
    expect(container.querySelector('[aria-label="message.attachmentPreview.share"]')).not.toBeNull();
  });
});
