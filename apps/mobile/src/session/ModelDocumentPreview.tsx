import { useEffect, useMemo, useRef, useState } from "react";
import { File } from "expo-file-system";
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from "react-native";
import { WebView } from "react-native-webview";
import {
  documentBlobScript,
  readDocumentPreview,
  useDocumentPreviewTransfer,
  type DocumentPreviewData,
} from "./documentPreviewTransfer";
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
  const { colors, mode } = useTheme();
  const canvasBackground = mode === "dark" ? colors.surfaceChip : colors.overlay;
  const [data, setData] = useState<DocumentPreviewData | null>(null);
  const [modelJs, setModelJs] = useState<string | null>(() =>
    getCachedModelViewerRuntime(),
  );
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let canceled = false;
    setData(null);
    setFailed(false);
    void Promise.all([
      Promise.resolve().then(() => {
        return readDocumentPreview(new File(uri), Platform.OS);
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
  const html = useMemo(() => {
    if (!data || modelJs === null) return null;
    const mime = name.toLowerCase().endsWith(".gltf") ? "model/gltf+json" : "model/gltf-binary";
    const source = typeof data === "string" ? ` src="data:${mime};base64,${data}"` : "";
    const load = typeof data === "string" ? "" : `${documentBlobScript(data.size, mime)}.then(blob=>{
      const url=URL.createObjectURL(blob);
      addEventListener('pagehide',()=>URL.revokeObjectURL(url),{once:true});
      model.src=url;
    }).catch(modelError);`;
    return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline';style-src 'unsafe-inline';img-src data: blob:;connect-src data: blob:;worker-src blob:"><style>html,body{height:100%;margin:0;background:${colors.surface}}model-viewer{width:100%;height:100%;background:${canvasBackground}}</style></head><body><script>${modelJs.replace(/<\/script/gi, "<\\/script")}</script><model-viewer id="model" camera-controls autoplay interaction-prompt="none" shadow-intensity="0.8" exposure="0.8"${source}></model-viewer><script>
const model=document.getElementById('model');
const modelError=()=>window.ReactNativeWebView.postMessage('error');
model.addEventListener('load',()=>window.ReactNativeWebView.postMessage('ready'));
model.addEventListener('error',modelError);
window.__cindyModelReset=()=>{model.cameraOrbit='0deg 75deg auto';model.cameraTarget='auto auto auto';model.fieldOfView='auto';};
${load}
</script></body></html>`;
  }, [data, modelJs, name, colors.surface, canvasBackground]);
  const webViewKey = JSON.stringify([uri, retry, name, colors.surface, canvasBackground]);
  return (
    <ModelRenderer
      key={webViewKey}
      data={data}
      html={html}
      failed={failed}
      onFailure={() => {
        setFailed(true);
        setData(null);
      }}
      onRetry={() => setRetry((value) => value + 1)}
    />
  );
}

function ModelRenderer({ data, html, failed, onFailure, onRetry }: {
  data: DocumentPreviewData | null;
  html: string | null;
  failed: boolean;
  onFailure(): void;
  onRetry(): void;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const web = useRef<WebView>(null);
  const [ready, setReady] = useState(false);
  const renderer = useDocumentPreviewTransfer(data, html, web);
  const fail = () => {
    if (renderer.finish()) onFailure();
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
            if (!renderer.isCurrent() || renderer.handleChunk(event.nativeEvent.data, fail)) return;
            if (event.nativeEvent.data === "ready") setReady(true);
            if (event.nativeEvent.data === "error") fail();
          }}
          onError={fail}
          onRenderProcessGone={fail}
          onContentProcessDidTerminate={fail}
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
                onPress={onRetry}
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
