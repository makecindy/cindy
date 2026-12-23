import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Linking, StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { useWebViewLifetime } from '@/session/useWebViewLifetime';
import type { ShouldStartLoadRequest } from 'react-native-webview/lib/WebViewTypes';

import { buildSelectableMarkdownHtml } from '@/session/selectableMarkdownHtml';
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
import { spacing, typeScale } from '@/theme/tokens';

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
    fontSize: typeScale.body,
    horizontalPadding: spacing.lg,
    lineHeight: lineHeight.bodyRelaxed,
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
  }), [colors, imageSources, interactiveImages, markdown, targetLine]);

  const renderer = useWebViewLifetime(html);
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
  }, [html]);

  useEffect(() => {
    flushResolvedImages(false);
  }, [flushResolvedImages, resolvedImages]);

  const handleLoadEnd = useCallback(() => {
    if (!renderer.isCurrent()) return;
    loadedRef.current = true;
    appliedRef.current.clear();
    flushResolvedImages(true);
  }, [flushResolvedImages, renderer]);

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
      <WebView
        ref={webViewRef}
        automaticallyAdjustContentInsets={false}
        contentInsetAdjustmentBehavior="never"
        obscuredContentInsets={obscuredContentInsets}
        contentInset={obscuredContentInsets}
        injectedJavaScript={onPageSwipe ? MARKDOWN_FILE_PAGER_SCRIPT : undefined}
        onRenderProcessGone={() => { if (renderer.finish()) onFailure(); }}
        onLoadEnd={interactiveImages ? handleLoadEnd : undefined}
        onMessage={onPageSwipe || onImagePress ? handleMessage : undefined}
        menuItems={quoteEnabled ? quoteMenuItems : undefined}
        onCustomMenuSelection={quoteEnabled ? handleCustomMenuSelection : undefined}
        onShouldStartLoadWithRequest={request => renderer.isCurrent() && interceptNavigation(request)}
        originWhitelist={['about:blank']}
        scrollEnabled
        source={{ html }}
        style={[styles.fill, { backgroundColor: 'transparent' }]}
      />
    </View>
  );
}

function interceptNavigation(request: ShouldStartLoadRequest): boolean {
  const url = request.url ?? '';
  if (url === 'about:blank' || url.startsWith('about:')) return true;
  if (/^https?:\/\//i.test(url)) {
    void Linking.openURL(url).catch(() => undefined);
  }
  return false;
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
});
