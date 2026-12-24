import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView, type WebViewProps } from 'react-native-webview';
import { useWebViewLifetime } from '@/session/useWebViewLifetime';
import type { ShouldStartLoadRequest, WebViewNavigation } from 'react-native-webview/lib/WebViewTypes';

import { sanitizeDiagnosticText } from '@/debug/fileDiagnostics';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import {
  interceptHtmlNavigation,
  interceptSnapshotNavigation,
} from '@/session/htmlNavigationPolicy';
import { HTML_PREVIEW_CSP, withHtmlPreviewCsp } from '@/session/htmlPreviewCsp';
import { useAndroidLargeHtmlSource } from '@/session/androidLargeHtmlSource';
import type { MobileHtmlPreview } from '@/session/mobileHtmlPreview';
import { useHtmlBrowserViewport } from '@/session/useHtmlBrowserViewport';
import { browserViewportScrollScript } from '@/session/htmlBrowserViewport';
import { useTheme } from '@/theme';

export function HtmlSnapshotReader({ preview, onError, webViewRef, viewportInsets, onNavigationStateChange, loading, onReady }: {
  preview?: MobileHtmlPreview;
  onError(): void;
  loading?: ReactNode;
  onReady?(): void;
  webViewRef?: RefObject<WebView | null>;
  viewportInsets?: WebViewProps['contentInset'];
  onNavigationStateChange?(preview: MobileHtmlPreview, state: WebViewNavigation): void;
}) {
  const { colors } = useTheme();
  const url = preview?.url;
  const source = useMemo(() => url ? { uri: url } : undefined, [url]);
  const localRef = useRef<WebView>(null);
  const readerRef = webViewRef ?? localRef;
  const { viewRef, measure, script, viewportStyle, obscuredContentInsets } = useHtmlBrowserViewport({
    top: viewportInsets?.top ?? 0, bottom: viewportInsets?.bottom ?? 0,
    left: viewportInsets?.left ?? 0, right: viewportInsets?.right ?? 0,
  });
  useEffect(() => { if (script) readerRef.current?.injectJavaScript(script); }, [script, readerRef, preview]);
  const [paintedPreview, setPaintedPreview] = useState<MobileHtmlPreview | null>(null);
  const currentPreview = useRef<MobileHtmlPreview | null | undefined>(preview);
  useEffect(() => {
    currentPreview.current = preview;
    return () => { currentPreview.current = null; };
  }, [preview]);
  const mountedAt = useMemo(() => Date.now(), [preview]);
  const failed = (event: string, detail: Record<string, unknown>) => {
    if (currentPreview.current !== preview) return;
    mobileDebugLog('warn', 'files', event, { ms: Date.now() - mountedAt, ...detail });
    onError();
  };
  return <View ref={viewRef} onLayout={measure} collapsable={false} style={[styles.fill, viewportStyle]}><View style={styles.viewport}>{preview ? <WebView
    key={preview.url}
    ref={readerRef}
    testID="filePreview.htmlRendered"
    source={source}
    automaticallyAdjustContentInsets={false}
    contentInsetAdjustmentBehavior="never"
    obscuredContentInsets={obscuredContentInsets}
    contentInset={obscuredContentInsets}
    injectedJavaScriptBeforeContentLoaded={script}
    injectedJavaScript={script}
    onLoadEnd={(event) => {
      if (currentPreview.current !== preview) return;
      setPaintedPreview(preview);
      onReady?.();
      mobileDebugLog('debug', 'files', 'html page load end', { ms: Date.now() - mountedAt, loading: event?.nativeEvent?.loading });
      if (script) readerRef.current?.injectJavaScript(script);
    }}
    onScroll={({ nativeEvent: { contentOffset } }: { nativeEvent: { contentOffset: { x: number; y: number } } }) => {
      if (currentPreview.current === preview) readerRef.current?.injectJavaScript(browserViewportScrollScript(contentOffset.x, contentOffset.y));
    }}
    onNavigationStateChange={(state) => {
      if (currentPreview.current === preview) onNavigationStateChange?.(preview, state);
    }}
    originWhitelist={['*']}
    onShouldStartLoadWithRequest={(request) => interceptSnapshotNavigation(request.url, preview.url, preview.documents, preview.onDemand)}
    setSupportMultipleWindows={false}
    allowFileAccess={false}
    mediaCapturePermissionGrantType="deny"
    onError={(event) => failed('html page load error', {
      code: event?.nativeEvent?.code, domain: event?.nativeEvent?.domain,
      description: sanitizeDiagnosticText(String(event?.nativeEvent?.description ?? '')),
    })}
    onContentProcessDidTerminate={() => failed('html page process terminated', {})}
    onRenderProcessGone={(event) => failed('html page process gone', { didCrash: event?.nativeEvent?.didCrash })}
    onHttpError={(event) => {
      const document = interceptSnapshotNavigation(event.nativeEvent.url, preview.url, preview.documents, preview.onDemand);
      if (document) failed('html page http error', { status: event.nativeEvent.statusCode });
      else mobileDebugLog('debug', 'files', 'html subresource http error', { status: event.nativeEvent.statusCode });
    }}
    incognito
    style={[styles.fill, { backgroundColor: colors.surfaceElevated }, paintedPreview !== preview && styles.unpainted]}
  /> : null}{(!preview || paintedPreview !== preview) && loading ? <View key="loading" style={StyleSheet.absoluteFill} pointerEvents="none">{loading}</View> : null}</View></View>;
}

export function HtmlFileReader({ html, previewUrl, testID, javaScriptEnabled = true, onFailure }: { html: string; previewUrl?: string; onFailure(): void; testID?: string; javaScriptEnabled?: boolean }) {
  const guardedHtml = useMemo(() => withHtmlPreviewCsp(html), [html]);
  const renderer = useWebViewLifetime(previewUrl ?? guardedHtml);
  const handleFailure = useCallback(() => {
    if (renderer.finish()) onFailure();
  }, [onFailure, renderer]);
  const largeHtml = useAndroidLargeHtmlSource(previewUrl ? '' : guardedHtml, {
    csp: HTML_PREVIEW_CSP,
    baseUrl: 'about:blank',
    isCurrent: renderer.isCurrent,
    onFailure: handleFailure,
  });
  const documentSettledRef = useRef(false);
  const bootstrapUrlRef = useRef<string | undefined>(largeHtml.bootstrapUrl);
  const lastSourceKeyRef = useRef<{ html: string; bootstrapUrl: string | undefined }>({
    html: guardedHtml,
    bootstrapUrl: largeHtml.bootstrapUrl,
  });
  if (
    lastSourceKeyRef.current.html !== guardedHtml
    || lastSourceKeyRef.current.bootstrapUrl !== largeHtml.bootstrapUrl
  ) {
    lastSourceKeyRef.current = { html: guardedHtml, bootstrapUrl: largeHtml.bootstrapUrl };
    documentSettledRef.current = false;
  }
  bootstrapUrlRef.current = largeHtml.bootstrapUrl;
  const interceptNavigation = useCallback(
    (request: ShouldStartLoadRequest) => previewUrl
      ? interceptSnapshotNavigation(request.url, previewUrl, ['/index.html'])
      : interceptHtmlNavigation(request, documentSettledRef.current, bootstrapUrlRef.current),
    [previewUrl],
  );
  const source = previewUrl ? { uri: previewUrl } : largeHtml.source;
  const unservedFailure = largeHtml.bootstrapUrl ? undefined : handleFailure;
  return (
    <View style={styles.fill} testID={testID}>
      {source ? (
        <WebView
          javaScriptEnabled={!previewUrl && javaScriptEnabled}
          onShouldStartLoadWithRequest={interceptNavigation}
          onLoadEnd={(event) => {
            if (!renderer.isCurrent()) return;
            if (previewUrl) {
              documentSettledRef.current = true;
              return;
            }
            largeHtml.handleLoadEnd(event, () => {
              documentSettledRef.current = true;
            });
          }}
          onError={(event) => {
            if (previewUrl) handleFailure();
            else largeHtml.handleError(event, unservedFailure);
          }}
          onHttpError={(event) => {
            if (!previewUrl) largeHtml.handleHttpError(event, unservedFailure);
            else if (interceptSnapshotNavigation(event.nativeEvent.url, previewUrl, ['/index.html'])) handleFailure();
          }}
          onRenderProcessGone={handleFailure}
          onContentProcessDidTerminate={handleFailure}
          incognito
          allowUniversalAccessFromFileURLs={false}
          javaScriptCanOpenWindowsAutomatically={false}
          originWhitelist={['*']}
          scrollEnabled
          setSupportMultipleWindows={false}
          allowFileAccess={false}
          mediaCapturePermissionGrantType="deny"
          source={source}
          style={styles.fill}
        />
      ) : null}
    </View>
  );
}


const styles = StyleSheet.create({
  fill: { flex: 1 },
  viewport: { flex: 1, minHeight: 0, overflow: 'hidden' },
  unpainted: { opacity: 0 },
});
