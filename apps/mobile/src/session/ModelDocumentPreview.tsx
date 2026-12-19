import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { File } from "expo-file-system";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { WebView } from "react-native-webview";
import { RotateCcw } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Text } from "@/components/AppText";
import { spacing, textStyles, useTheme } from "@/theme";
import { PreviewIconButton, PreviewToolbar } from "./PreviewChrome";
import {
  getCachedModelViewerRuntime,
  loadModelViewerRuntime,
} from "./webviewRuntimeAssets";

export function ModelDocumentPreview({
  uri,
  name,
}: {
  uri: string;
  name: string;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const web = useRef<WebView>(null);
  const [data, setData] = useState<string | null>(null);
  const [modelJs, setModelJs] = useState<string | null>(() =>
    getCachedModelViewerRuntime(),
  );
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let canceled = false;
    setData(null);
    setFailed(false);
    setReady(false);
    void Promise.all([
      Promise.resolve().then(() => {
        const file = new File(uri);
        if (file.size > 50 * 1024 * 1024) throw new Error("PREVIEW_TOO_LARGE");
        return file.base64();
      }),
      loadModelViewerRuntime(),
    ])
      .then(([value, runtimeJs]) => {
        if (!canceled) {
          setModelJs(runtimeJs);
          setData(value);
        }
      })
      .catch(() => {
        if (!canceled) setFailed(true);
      });
    return () => {
      canceled = true;
    };
  }, [uri, retry]);
  const html = useMemo(
    () =>
      data && modelJs !== null
        ? `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline';style-src 'unsafe-inline';img-src data: blob:;connect-src data: blob:;worker-src blob:"><style>html,body{height:100%;margin:0;background:${colors.surface}}model-viewer{width:100%;height:100%}</style></head><body><script>${modelJs.replace(/<\/script/gi, "<\\/script")}</script><model-viewer id="model" camera-controls autoplay interaction-prompt="none" shadow-intensity="0.8" src="data:${name.toLowerCase().endsWith(".gltf") ? "model/gltf+json" : "model/gltf-binary"};base64,${data}"></model-viewer><script>const model=document.getElementById('model');model.addEventListener('load',()=>window.ReactNativeWebView.postMessage('ready'));model.addEventListener('error',()=>window.ReactNativeWebView.postMessage('error'));window.__cindyModelReset=()=>{model.cameraOrbit='0deg 75deg auto';model.cameraTarget='auto auto auto';model.fieldOfView='auto';};</script></body></html>`
        : null,
    [data, modelJs, name, colors.surface],
  );
  const renderer = useMemo(() => ({}), [html, retry]);
  const activeRenderer = useRef<typeof renderer | null>(null);
  useLayoutEffect(() => {
    if (!html || failed) return;
    activeRenderer.current = renderer;
    return () => {
      if (activeRenderer.current === renderer) activeRenderer.current = null;
    };
  }, [html, failed, renderer]);
  const failRenderer = () => {
    if (activeRenderer.current === renderer) setFailed(true);
  };
  return (
    <View style={{ flex: 1, backgroundColor: colors.surface }}>
      {html && !failed ? (
        <WebView
          ref={web}
          source={{ html }}
          originWhitelist={["about:*"]}
          onShouldStartLoadWithRequest={(request) =>
            request.url === "about:blank"
          }
          onMessage={(event) => {
            if (activeRenderer.current !== renderer) return;
            if (event.nativeEvent.data === "ready") setReady(true);
            if (event.nativeEvent.data === "error") setFailed(true);
          }}
          onError={failRenderer}
          onRenderProcessGone={failRenderer}
          onContentProcessDidTerminate={failRenderer}
          allowFileAccess={false}
          allowUniversalAccessFromFileURLs={false}
          javaScriptCanOpenWindowsAutomatically={false}
          setSupportMultipleWindows={false}
          style={{ flex: 1, backgroundColor: colors.surface }}
        />
      ) : null}
      {!ready || failed ? (
        <View
          pointerEvents={failed ? "auto" : "none"}
          style={[
            StyleSheet.absoluteFill,
            {
              alignItems: "center",
              justifyContent: "center",
              padding: spacing.lg,
            },
          ]}
        >
          {failed ? (
            <>
              <Text
                style={[textStyles.footnote, { color: colors.textSecondary }]}
              >
                {t("files.preview.readFailed")}
              </Text>
              <Pressable
                style={{ minHeight: 48, justifyContent: "center" }}
                onPress={() => setRetry((value) => value + 1)}
              >
                <Text style={[textStyles.body, { color: colors.textPrimary }]}>
                  {t("message.attachmentPreview.retry")}
                </Text>
              </Pressable>
            </>
          ) : (
            <ActivityIndicator color={colors.textSecondary} />
          )}
        </View>
      ) : null}
      {ready && !failed ? (
        <PreviewToolbar>
          <PreviewIconButton
            icon={RotateCcw}
            systemImage="arrow.counterclockwise"
            label={t("message.attachmentPreview.reset")}
            onPress={() =>
              web.current?.injectJavaScript("window.__cindyModelReset?.();true;")
            }
          />
        </PreviewToolbar>
      ) : null}
    </View>
  );
}
