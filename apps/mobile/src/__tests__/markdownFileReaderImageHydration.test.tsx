// @vitest-environment jsdom
import * as React from 'react';
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MarkdownFileReader } from '@/session/MarkdownFileReader';
import type { MarkdownImageResolution } from '@/session/markdownDocumentImages';

const web = vi.hoisted(() => ({
  injectJavaScript: vi.fn<(value: string) => void>(),
  finish: undefined as (() => void) | undefined,
}));

vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: object) => styles },
  Linking: { openURL: vi.fn() },
  View: ({ children }: React.PropsWithChildren) => children,
}));
vi.mock('react-native-webview', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    WebView: forwardRef(function TestWebView(
      props: { onLoadEnd?: () => void }, ref: React.ForwardedRef<{ injectJavaScript: typeof web.injectJavaScript }>,
    ) {
      useImperativeHandle(ref, () => ({ injectJavaScript: web.injectJavaScript }));
      web.finish = props.onLoadEnd;
      return null;
    }),
  };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', () => ({
  lineHeight: { bodyRelaxed: 24 },
  useTheme: () => ({ colors: {} }),
}));
vi.mock('@/theme/tokens', () => ({ spacing: { lg: 20 }, typeScale: { body: 16 } }));
vi.mock('@/session/useHtmlBrowserViewport', () => ({ useHtmlBrowserViewport: () => ({}) }));
vi.mock('@/session/selectionQuote', () => ({ selectionQuoteMenuLabel: () => 'Quote' }));
vi.mock('@/session/selectableMarkdownHtml', () => ({ buildSelectableMarkdownHtml: () => '<p>Image</p>' }));
vi.mock('@/session/markdownFilePager', () => ({
  MARKDOWN_FILE_PAGER_SCRIPT: '',
  parseMarkdownImageOpen: () => null,
  parseMarkdownPageSwipe: () => null,
}));

const red = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const blue = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg==';
const readyRed: MarkdownImageResolution = { status: 'ready', uri: red };
const readyBlue: MarkdownImageResolution = { status: 'ready', uri: blue };
const reader = (entry?: MarkdownImageResolution, extra?: MarkdownImageResolution) => {
  const images = new Map<string, MarkdownImageResolution>();
  if (entry) images.set('preview.png', entry);
  if (extra) images.set('other.png', extra);
  return <MarkdownFileReader markdown="![Preview](preview.png)" onImagePress={() => {}} resolvedImages={images} />;
};

describe('mobile Markdown document image hydration', () => {
  beforeEach(() => {
    web.injectJavaScript.mockClear();
    web.finish = undefined;
  });

  it('hydrates new bytes after returning to a retained preview even when the URI prefix and length match', () => {
    expect(red).not.toBe(blue);
    expect(red.length).toBe(blue.length);
    expect(red.slice(0, 32)).toBe(blue.slice(0, 32));
    const screen = render(reader(readyRed));
    expect(web.injectJavaScript).not.toHaveBeenCalled();
    act(() => web.finish?.());
    expect(web.injectJavaScript).toHaveBeenCalledTimes(1);
    expect(web.injectJavaScript.mock.calls[0][0]).toContain(red);
    screen.rerender(reader());
    screen.rerender(reader(readyBlue));
    expect(web.injectJavaScript).toHaveBeenCalledTimes(2);
    expect(web.injectJavaScript.mock.calls[1][0]).toContain(blue);
  });

  it('does not send an unchanged resolution again when a second image completes', () => {
    const screen = render(reader(readyRed));
    act(() => web.finish?.());
    screen.rerender(reader(readyRed, readyBlue));
    expect(web.injectJavaScript).toHaveBeenCalledTimes(2);
    expect(web.injectJavaScript.mock.calls[1][0]).toContain(blue);
    expect(web.injectJavaScript.mock.calls[1][0]).not.toContain(red);
  });

  it('can resend the current resolution after a WebView load finishes', () => {
    render(reader(readyRed));
    act(() => web.finish?.());
    act(() => web.finish?.());
    expect(web.injectJavaScript).toHaveBeenCalledTimes(2);
  });
});
