import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Linking, StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { useWebViewLifetime } from '@/session/useWebViewLifetime';
import type { ShouldStartLoadRequest } from 'react-native-webview/lib/WebViewTypes';

import { buildSelectableMarkdownHtml } from '@/session/selectableMarkdownHtml';
import {
  isAndroidLargeHtmlAllowedUrl,
  isAndroidLargeHtmlOriginUrl,
} from '@/session/htmlNavigationPolicy';
import {
  useAndroidLargeHtmlSource,
  type AndroidLargeHtmlWebViewLoadEndEvent,
} from '@/session/androidLargeHtmlSource';
import {
  MARKDOWN_FILE_PAGER_SCRIPT,
  parseMarkdownImageOpen,
  parseMarkdownPageSwipe,
} from '@/session/markdownFilePager';
import type { MarkdownImageResolution } from '@/session/markdownDocumentImages';
import { selectionQuoteMenuLabel } from '@/session/selectionQuote';
import { useHtmlBrowserViewport } from '@/session/useHtmlBrowserViewport';
import type { BrowserInsets } from '@/session/htmlBrowserViewport';
import { lineHeight, useTheme } from '@/theme';
import { useReadingMultiplier } from '@/theme/ReadingScaleContext';
import { readingLayout } from '@/theme/readingLayout';
import { spacing, typeScale } from '@/theme/tokens';

const MARKDOWN_READER_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: https: http:; font-src data:; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'";

function buildImageHydrateJs(rawUrl: string, resolution: MarkdownImageResolution): string {
  const uri = resolution.status === 'ready' ? resolution.uri : '';
  return `window.__cindyUpdateMarkdownImage&&window.__cindyUpdateMarkdownImage(${JSON.stringify(rawUrl)},${JSON.stringify(uri)},${JSON.stringify(resolution.status)});true;`;
}

export function MarkdownFileReader({
  markdown,
  onFailure,
  onPageSwipe,
  onImagePress,
  onQuoteSelection,
  resolvedImages,
  targetLine,
  testID,
  viewportInsets,
  imageSources,
}: {
  markdown: string;
  onFailure(): void;
  onPageSwipe?: (direction: 'previous' | 'next') => void;
  onImagePress?: (imageIndex: number) => void;
  onQuoteSelection?: (text: string) => void;
  resolvedImages?: ReadonlyMap<string, MarkdownImageResolution>;
  targetLine?: number | null;
  testID?: string;
  viewportInsets?: BrowserInsets;
  imageSources?: ReadonlyMap<string, { uri: string }>;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const readingMultiplier = useReadingMultiplier();
  const reading = useMemo(() => readingLayout(readingMultiplier), [readingMultiplier]);
  const { viewRef, measure, viewportStyle, obscuredContentInsets } = useHtmlBrowserViewport(
    viewportInsets ?? { top: 0, bottom: 0, left: 0, right: 0 },
  );
  const webViewRef = useRef<WebView>(null);
  const loadedRef = useRef(false);
  const appliedRef = useRef<Map<string, string>>(new Map());
  const resolvedImagesRef = useRef(resolvedImages);
  resolvedImagesRef.current = resolvedImages;
  const quoteEnabled = !!onQuoteSelection;
  const interactiveImages = Boolean(onImagePress && !imageSources);
  const quoteMenuItems = useMemo(
    () => [{ key: 'xdtQuote', label: selectionQuoteMenuLabel() }],
    [t],
  );
  const html = useMemo(() => buildSelectableMarkdownHtml(markdown, {
    ...(imageSources ? { imageSources } : {}),
    ...(interactiveImages ? { interactiveImages: true } : {}),
    borderColor: colors.border,
    chipColor: colors.surfaceChip,
    inlineCodeColor: colors.chatInlineCodeText,
    codeFontSize: typeScale.bodySmall * readingMultiplier,
    codeLineHeight: reading.scale(21),
    fontSize: typeScale.body * readingMultiplier,
    headingLargeFontSize: typeScale.title * readingMultiplier,
    headingLineHeight: lineHeight.listTitle * readingMultiplier,
    headingMediumFontSize: typeScale.subtitle * readingMultiplier,
    horizontalPadding: spacing.lg,
    lineHeight: lineHeight.bodyRelaxed * readingMultiplier,
    mutedColor: colors.textSecondary,
    syntaxColors: {
      comment: colors.syntaxComment,
      function: colors.syntaxFunction,
      keyword: colors.syntaxKeyword,
      number: colors.syntaxNumber,
      property: colors.syntaxProperty,
      string: colors.syntaxString,
    },
    textColor: colors.textPrimary,
    ...(targetLine ? { targetLine } : {}),
  }), [colors, imageSources, interactiveImages, markdown, reading, readingMultiplier, targetLine]);

  const renderer = useWebViewLifetime(html);
  const handleFailure = useCallback(() => {
    if (renderer.finish()) onFailure();
  }, [onFailure, renderer]);
  const largeHtml = useAndroidLargeHtmlSource(html, {
    csp: MARKDOWN_READER_CSP,
    isCurrent: renderer.isCurrent,
    onFailure: handleFailure,
  });
  const bootstrapUrlRef = useRef<string | undefined>(largeHtml.bootstrapUrl);
  const lastSourceKeyRef = useRef<{ html: string; bootstrapUrl: string | undefined }>({
    html,
    bootstrapUrl: largeHtml.bootstrapUrl,
  });
  if (
    lastSourceKeyRef.current.html !== html
    || lastSourceKeyRef.current.bootstrapUrl !== largeHtml.bootstrapUrl
  ) {
    lastSourceKeyRef.current = { html, bootstrapUrl: largeHtml.bootstrapUrl };
    loadedRef.current = false;
  }
  bootstrapUrlRef.current = largeHtml.bootstrapUrl;
  const originWhitelist = useMemo(
    () => (largeHtml.origin ? ['about:blank', largeHtml.origin] : ['about:blank']),
    [largeHtml.origin],
  );
  const flushResolvedImages = useCallback((forceAll: boolean) => {
    const map = resolvedImagesRef.current;
    const webView = webViewRef.current;
    if (!map || !webView || !loadedRef.current) return;
    const chunks: string[] = [];
    for (const [rawUrl, resolution] of map.entries()) {
      const signature =
        resolution.status === 'ready'
          ? `ready:${resolution.uri.length}:${resolution.uri.slice(0, 32)}`
          : resolution.status;
      if (!forceAll && appliedRef.current.get(rawUrl) === signature) continue;
      appliedRef.current.set(rawUrl, signature);
      chunks.push(buildImageHydrateJs(rawUrl, resolution));
    }
    if (chunks.length > 0) {
      webView.injectJavaScript(chunks.join('\n'));
    }
  }, []);

  useEffect(() => {
    loadedRef.current = false;
    appliedRef.current.clear();
  }, [html, largeHtml.bootstrapUrl]);

  useEffect(() => {
    flushResolvedImages(false);
  }, [flushResolvedImages, resolvedImages]);

  const handleLoadEnd = useCallback((event?: AndroidLargeHtmlWebViewLoadEndEvent) => {
    largeHtml.handleLoadEnd(event, () => {
      loadedRef.current = true;
      if (interactiveImages) {
        appliedRef.current.clear();
        flushResolvedImages(true);
      }
    });
  }, [flushResolvedImages, interactiveImages, largeHtml.handleLoadEnd]);

  const onQuoteSelectionRef = useRef(onQuoteSelection);
  onQuoteSelectionRef.current = onQuoteSelection;
  const handleCustomMenuSelection = useCallback((event: {
    nativeEvent: { label: string; key: string; selectedText: string };
  }) => {
    if (!renderer.isCurrent()) return;
    if (event.nativeEvent.key !== 'xdtQuote') return;
    const text = event.nativeEvent.selectedText;
    if (text && text.trim().length > 0) onQuoteSelectionRef.current?.(text);
  }, [renderer]);

  const onImagePressRef = useRef(onImagePress);
  onImagePressRef.current = onImagePress;
  const handleMessage = useCallback((event: { nativeEvent: { data: string } }) => {
    if (!renderer.isCurrent()) return;
    const direction = parseMarkdownPageSwipe(event.nativeEvent.data);
    if (direction) {
      onPageSwipe?.(direction);
      return;
    }
    const imageIndex = parseMarkdownImageOpen(event.nativeEvent.data);
    if (imageIndex !== null) {
      onImagePressRef.current?.(imageIndex);
    }
  }, [onPageSwipe, renderer]);

  return (
    <View ref={viewRef} onLayout={measure} collapsable={false} style={[styles.fill, viewportStyle]} testID={testID}>
      {largeHtml.source ? (
        <WebView
          ref={webViewRef}
          automaticallyAdjustContentInsets={false}
          contentInsetAdjustmentBehavior="never"
          obscuredContentInsets={obscuredContentInsets}
          contentInset={obscuredContentInsets}
          injectedJavaScript={onPageSwipe ? MARKDOWN_FILE_PAGER_SCRIPT : undefined}
          onRenderProcessGone={handleFailure}
          onContentProcessDidTerminate={handleFailure}
          onLoadEnd={interactiveImages || largeHtml.bootstrapUrl ? handleLoadEnd : undefined}
          onError={largeHtml.bootstrapUrl ? largeHtml.handleError : undefined}
          onHttpError={largeHtml.bootstrapUrl ? largeHtml.handleHttpError : undefined}
          onMessage={onPageSwipe || onImagePress ? handleMessage : undefined}
          menuItems={quoteEnabled ? quoteMenuItems : undefined}
          onCustomMenuSelection={quoteEnabled ? handleCustomMenuSelection : undefined}
          onShouldStartLoadWithRequest={request =>
            renderer.isCurrent() && interceptNavigation(request, bootstrapUrlRef.current, loadedRef.current)
          }
          originWhitelist={originWhitelist}
          allowFileAccess={false}
          scrollEnabled
          source={largeHtml.source}
          style={[styles.fill, { backgroundColor: 'transparent' }]}
        />
      ) : null}
    </View>
  );
}

function interceptNavigation(
  request: ShouldStartLoadRequest,
  bootstrapUrl: string | undefined,
  documentSettled: boolean,
): boolean {
  const url = request.url ?? '';
  if (url === 'about:blank' || url.startsWith('about:')) return true;
  if (bootstrapUrl && isAndroidLargeHtmlAllowedUrl(url, bootstrapUrl, documentSettled)) return true;
  if (bootstrapUrl && isAndroidLargeHtmlOriginUrl(url, bootstrapUrl)) return false;
  if (/^https?:\/\//i.test(url)) {
    void Linking.openURL(url).catch(() => undefined);
  }
  return false;
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
});
