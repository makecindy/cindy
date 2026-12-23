import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { WebView } from "react-native-webview";
import { useWebViewLifetime } from "@/session/useWebViewLifetime";
import {
  isAndroidLargeHtmlAllowedUrl,
  isAndroidLargeHtmlDocumentUrl,
} from "@/session/htmlNavigationPolicy";
import {
  isAndroidLargeHtmlErrorEvent,
  useAndroidLargeHtmlSource,
} from "@/session/androidLargeHtmlSource";
import { useTranslation } from "react-i18next";
import { Text } from "@/components/AppText";
import { spacing, textStyles, useTheme } from "@/theme";
import { MermaidDiagramWebView } from "./mermaidWebView";
import {
  getCachedDrawioRuntime,
  loadDrawioRuntime,
} from "./webviewRuntimeAssets";

export function DiagramDocumentPreview({
  source,
  name,
}: {
  source: string;
  name: string;
}) {
  const { colors, mode } = useTheme();
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const drawio = /\.(drawio(?:\.svg)?|dio)$/i.test(name);
  const [loadedDrawio, setLoadedDrawio] = useState<string | null>(() => (drawio ? getCachedDrawioRuntime() : null));
  const cachedDrawio = drawio && loadedDrawio === null ? getCachedDrawioRuntime() : null;
  const drawioJs = loadedDrawio ?? cachedDrawio;
  useEffect(() => {
    setFailed(false);
  }, [name, source]);
  useEffect(() => {
    if (!drawio || loadedDrawio !== null) return;
    if (cachedDrawio !== null) {
      setLoadedDrawio(cachedDrawio);
      return;
    }
    let cancelled = false;
    void loadDrawioRuntime()
      .then((runtimeJs) => {
        if (!cancelled) {
          setFailed(false);
          setLoadedDrawio(runtimeJs);
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [drawio, loadedDrawio, cachedDrawio, name, source, retry]);
  const html = useMemo(() => {
    if (!drawio || drawioJs === null) return "";
    const options = JSON.stringify({
      xml: source,
      nav: true,
      resize: true,
      toolbar: "zoom layers pages",
      "dark-mode": mode === "dark" ? "1" : "0",
      "check-visible-state": false,
    }).replace(/</g, "\\u003c");
    return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline';style-src 'unsafe-inline';img-src data: blob:;font-src data:"><style>html,body{margin:0;min-height:100%;background:${colors.surface}}#diagram{width:100%;min-height:100vh}</style><script>var mxLoadResources=false;var mxLoadStylesheets=false;</script><script>${drawioJs.replace(/<\/script/gi, "<\\/script")}</script></head><body><div id="diagram" class="mxgraph"></div><script>try{const el=document.getElementById('diagram');el.setAttribute('data-mxgraph',JSON.stringify(${options}));GraphViewer.createViewerForElement(el);}catch{window.ReactNativeWebView.postMessage('error');}</script></body></html>`;
  }, [drawio, drawioJs, source, colors.surface, mode]);
  const largeHtml = useAndroidLargeHtmlSource(failed ? "" : html, {
    csp: DRAWIO_PREVIEW_CSP,
    reloadKey: `${name}:${mode}:${retry}`,
  });
  const documentSettledRef = useRef(false);
  const lastSourceKeyRef = useRef<{ html: string; bootstrapUrl: string | undefined }>({
    html,
    bootstrapUrl: largeHtml.bootstrapUrl,
  });
  if (
    lastSourceKeyRef.current.html !== html
    || lastSourceKeyRef.current.bootstrapUrl !== largeHtml.bootstrapUrl
  ) {
    lastSourceKeyRef.current = { html, bootstrapUrl: largeHtml.bootstrapUrl };
    documentSettledRef.current = false;
  }
  const originWhitelist = useMemo(
    () => (largeHtml.origin ? ["about:*", largeHtml.origin] : ["about:*"]),
    [largeHtml.origin],
  );
  const renderer = useWebViewLifetime(html, retry);
  const fail = () => {
    if (renderer.finish()) setFailed(true);
  };
  if (!drawio)
    return (
      <View style={styles.fill}>
        <MermaidDiagramWebView
          source={source}
          fill
          bare
          zoomable
          deferSource
        />
      </View>
    );
  if (failed)
    return (
      <View style={{ flex: 1, justifyContent: "center", padding: spacing.lg }}>
        <Text style={[textStyles.body, { color: colors.textSecondary }]}>
          {t("files.preview.readFailed")}
        </Text>
        <Pressable
          onPress={() => {
            setFailed(false);
            setRetry((value) => value + 1);
          }}
          style={{ minHeight: 48, justifyContent: "center" }}
        >
          <Text style={[textStyles.body, { color: colors.textPrimary }]}>
            {t("message.attachmentPreview.retry")}
          </Text>
        </Pressable>
      </View>
    );
  if (!html || !largeHtml.source)
    return (
      <View style={[styles.center, { backgroundColor: colors.surface }]}>
        <ActivityIndicator color={colors.textSecondary} />
      </View>
    );
  return (
    <WebView
      key={`${name}:${mode}`}
      source={largeHtml.source}
      originWhitelist={originWhitelist}
      onShouldStartLoadWithRequest={(request) =>
        request.url === "about:blank"
        || (Boolean(largeHtml.bootstrapUrl)
          && isAndroidLargeHtmlAllowedUrl(request.url ?? "", largeHtml.bootstrapUrl!, documentSettledRef.current))
      }
      onLoadEnd={(event) => {
        if (!renderer.isCurrent() || isAndroidLargeHtmlErrorEvent(event)) return;
        const loadedUrl = event?.nativeEvent?.url;
        if (largeHtml.bootstrapUrl && loadedUrl && !isAndroidLargeHtmlDocumentUrl(loadedUrl, largeHtml.bootstrapUrl)) return;
        documentSettledRef.current = true;
        largeHtml.markLoaded(loadedUrl);
      }}
      onMessage={(event) => {
        if (event.nativeEvent.data === "error") fail();
      }}
      onError={(event) => {
        if (!renderer.isCurrent()) return;
        if (largeHtml.markLoadError({
          url: event?.nativeEvent?.url,
          code: event?.nativeEvent?.code,
          description: event?.nativeEvent?.description,
        })) {
          return;
        }
        fail();
      }}
      onHttpError={(event) => {
        if (!renderer.isCurrent()) return;
        largeHtml.markLoadError({
          url: event?.nativeEvent?.url,
          statusCode: event?.nativeEvent?.statusCode,
          description: event?.nativeEvent?.description,
        });
      }}
      onRenderProcessGone={fail}
      allowFileAccess={false}
      allowUniversalAccessFromFileURLs={false}
      javaScriptCanOpenWindowsAutomatically={false}
      setSupportMultipleWindows={false}
      style={styles.fill}
    />
  );
}

const DRAWIO_PREVIEW_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:";

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
});
