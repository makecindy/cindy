import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { WebView } from "react-native-webview";
import type { File } from "expo-file-system";
import { documentBlobScript, useDocumentPreviewTransfer } from "./documentPreviewTransfer";
import { useTranslation } from "react-i18next";
import { Text } from "@/components/AppText";
import { spacing, textStyles, useTheme } from "@/theme";
import { MermaidDiagramWebView } from "./mermaidWebView";
import {
  getCachedDrawioRuntime,
  loadDrawioRuntime,
  loadMermaidRuntime,
} from "./webviewRuntimeAssets";

export function DiagramDocumentPreview({
  source,
  name,
  file,
  onFailure,
}: {
  file?: File;
  onFailure?: () => void;
  source: string;
  name: string;
}) {
  const { colors, mode } = useTheme();
  const { t } = useTranslation();
  const web = useRef<WebView>(null);
  const data = useMemo(() => file ? { uri: file.uri, size: file.size } : null, [file]);
  const [mermaidJs, setMermaidJs] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const drawio = /\.(drawio(?:\.svg)?|dio)$/i.test(name);
  const [loadedDrawio, setLoadedDrawio] = useState<string | null>(() => (drawio ? getCachedDrawioRuntime() : null));
  const cachedDrawio = drawio && loadedDrawio === null ? getCachedDrawioRuntime() : null;
  const drawioJs = loadedDrawio ?? cachedDrawio;
  useEffect(() => {
    setFailed(false);
  }, [name, source, file]);
  useEffect(() => {
    if (drawio || !file) return;
    let cancelled = false;
    void loadMermaidRuntime().then(
      js => { if (!cancelled) setMermaidJs(js); },
      () => { if (!cancelled) setFailed(true); },
    );
    return () => { cancelled = true; };
  }, [drawio, file, retry]);
  useEffect(() => { if (failed && file) onFailure?.(); }, [failed, file, onFailure]);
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
    if (!drawio) {
      if (!data || mermaidJs === null) return "";
      const theme = mode === "dark" ? "dark" : "default";
      return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline';style-src 'unsafe-inline';img-src data: blob:;font-src data:"><style>body{background:${colors.surface}}</style></head><body><div id="diagram"></div><script>${mermaidJs.replace(/<\/script/gi, "<\\/script")}</script><script>
${documentBlobScript(data.size, "text/plain")}.then(blob=>blob.text()).then(async source=>{
  mermaid.initialize({startOnLoad:false,securityLevel:'strict',theme:'${theme}',maxTextSize:source.length+1});
  const {svg}=await mermaid.render('drawing',source);
  document.getElementById('diagram').innerHTML=svg;
}).catch(()=>window.ReactNativeWebView.postMessage('error'));
</script></body></html>`;
    }
    if (drawioJs === null) return "";
    const options = JSON.stringify({
      xml: source,
      nav: true,
      resize: true,
      toolbar: "zoom layers pages",
      "dark-mode": mode === "dark" ? "1" : "0",
      "check-visible-state": false,
    }).replace(/</g, "\\u003c");
    const start = data
      ? `${documentBlobScript(data.size, "text/xml")}.then(blob=>blob.text()).then(xml=>show({...options,xml})).catch(fail);`
      : "try{show(options);}catch{fail();}";
    return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline';style-src 'unsafe-inline';img-src data: blob:;font-src data:"><style>html,body{margin:0;min-height:100%;background:${colors.surface}}#diagram{width:100%;min-height:100vh}</style><script>var mxLoadResources=false;var mxLoadStylesheets=false;</script><script>${drawioJs.replace(/<\/script/gi, "<\\/script")}</script></head><body><div id="diagram" class="mxgraph"></div><script>(function(){const options=${options};const fail=()=>window.ReactNativeWebView.postMessage('error');function show(value){const el=document.getElementById('diagram');el.setAttribute('data-mxgraph',JSON.stringify(value));GraphViewer.createViewerForElement(el);}${start}})();</script></body></html>`;
  }, [drawio, drawioJs, mermaidJs, data, source, colors.surface, mode]);
  const renderer = useDocumentPreviewTransfer(data, html, web, false, retry);
  const fail = () => {
    if (renderer.finish()) setFailed(true);
  };
  if (!drawio && !file)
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
  if (!html)
    return (
      <View style={[styles.center, { backgroundColor: colors.surface }]}>
        <ActivityIndicator color={colors.textSecondary} />
      </View>
    );
  return (
    <WebView
      ref={web}
      key={`${name}:${mode}:${retry}:${colors.surface}`}
      source={{ html }}
      originWhitelist={["about:*"]}
      onShouldStartLoadWithRequest={(request) => request.url === "about:blank"}
      onMessage={(event) => {
        if (!renderer.handleChunk(event.nativeEvent.data, fail) && event.nativeEvent.data === "error") fail();
      }}
      onError={fail}
      onRenderProcessGone={fail}
      onContentProcessDidTerminate={fail}
      allowFileAccess={false}
      allowUniversalAccessFromFileURLs={false}
      javaScriptCanOpenWindowsAutomatically={false}
      setSupportMultipleWindows={false}
      style={styles.fill}
    />
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
});
