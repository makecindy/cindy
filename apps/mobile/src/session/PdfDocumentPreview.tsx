import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import {
  readDocumentPreview,
  useDocumentPreviewTransfer,
  type DocumentPreviewData,
} from "./documentPreviewTransfer";
import { File } from "expo-file-system";
import {
  ChevronLeft,
  ChevronRight,
  Search,
} from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Text, TextInput } from "@/components/AppText";
import {
  lineHeight,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import { PreviewGlassGroup, PreviewIconButton, PreviewToolLabel } from "./PreviewChrome";
import { MARKDOWN_FILE_PAGER_SCRIPT, parseMarkdownPageSwipe } from "./markdownFilePager";
import { PreviewNavigationContext } from "./PreviewNavigation";
import { preparePdfPreviewSource } from "./pdfPreviewSource";
import { buildPdfWebViewHtml } from "./pdfWebViewHtml";
import { PdfPageMemoryContext, shouldRestorePdfPage } from "./pdfPageRestore";
import {
  getCachedPdfRuntime,
  loadPdfRuntime,
  type MobilePdfRuntime,
} from "./webviewRuntimeAssets";

export function PdfDocumentPreview({ uri }: { uri: string }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const pageMemory = useContext(PdfPageMemoryContext);
  const [previewData, setPreviewData] = useState<DocumentPreviewData | null>(null);
  const [pdfRuntime, setPdfRuntime] = useState<MobilePdfRuntime | null>(() =>
    getCachedPdfRuntime(),
  );
  const [failure, setFailure] = useState(false);
  const [oversize, setOversize] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const abort = new AbortController();
    let release: (() => void) | undefined;
    setPreviewData(null);
    setFailure(false);
    setOversize(false);
    const releaseRetained = () => {
      const fn = release;
      release = undefined;
      fn?.();
    };
    const sourcePromise = preparePdfPreviewSource(uri, abort.signal).then(
      (source) => {
        if (cancelled || abort.signal.aborted) {
          source.release();
          throw new Error("ABORTED");
        }
        release = source.release;
        return source;
      },
    );
    void Promise.all([sourcePromise, loadPdfRuntime()])
      .then(async ([source, runtime]) => {
        if (cancelled) {
          releaseRetained();
          return;
        }
        const data = await readDocumentPreview(new File(source.uri), Platform.OS, 30 * 1024 * 1024);
        if (!cancelled) {
          setPdfRuntime(runtime);
          setPreviewData(data);
        }
      })
      .catch((error) => {
        abort.abort();
        releaseRetained();
        if (!cancelled) {
          if (error instanceof Error && (error.message === "PDF_TOO_LARGE" || error.message === "PREVIEW_TOO_LARGE"))
            setOversize(true);
          else setFailure(true);
        }
      });
    return () => {
      cancelled = true;
      abort.abort();
      releaseRetained();
    };
  }, [uri, retry]);
  const webViewKey = Platform.OS === "android"
    ? JSON.stringify([uri, retry, colors.surface, colors.textPrimary])
    : `${uri}:${retry}`;
  return (
    <View style={styles.root} testID="preview.pdf">
      {failure || oversize ? (
        <View style={styles.center}>
          <Text style={styles.text}>
            {oversize
              ? t("files.preview.oversize", { size: "30 MB" })
              : t("files.preview.readFailed")}
          </Text>
          {!oversize ? (
            <Pressable onPress={() => setRetry((value) => value + 1)}>
              <Text style={styles.text}>
                {t("message.attachmentPreview.retry")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : previewData && pdfRuntime ? (
        <PdfRenderer
          key={webViewKey}
          previewData={previewData}
          pdfRuntime={pdfRuntime}
          restorePage={pageMemory?.restorePage()}
          onPageChange={pageMemory?.onPageChange}
          onFailure={() => {
            setFailure(true);
            setPreviewData(null);
          }}
        />
      ) : (
        <View style={styles.center}>
          <ActivityIndicator color={colors.textSecondary} />
          <Text style={styles.text}>{t("files.preview.fetchingPdf")}</Text>
        </View>
      )}
    </View>
  );
}

function PdfRenderer({ previewData, pdfRuntime, onFailure, onPageChange, restorePage }: {
  previewData: DocumentPreviewData;
  pdfRuntime: MobilePdfRuntime;
  onFailure(): void;
  onPageChange?(page: number): void;
  restorePage?: number;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const navigation = useContext(PreviewNavigationContext);
  const web = useRef<WebView>(null);
  const restoredForRef = useRef<string | undefined>(undefined);
  const decisionRef = useRef<{ html: string; saved: number | undefined } | undefined>(undefined);
  const [status, setStatus] = useState({ page: 1, pages: 0, zoom: 1 });
  const [passwordNeeded, setPasswordNeeded] = useState(false);
  const [password, setPassword] = useState("");
  const [query, setQuery] = useState("");
  const [find, setFind] = useState(false);
  const [matches, setMatches] = useState<number | null>(null);
  const html = useMemo(
    () => buildPdfWebViewHtml(previewData, colors, pdfRuntime),
    [previewData, pdfRuntime, colors.surface, colors.textPrimary],
  );
  const renderer = useDocumentPreviewTransfer(previewData, html, web);
  const fail = () => {
    if (renderer.finish()) onFailure();
  };
  const command = (value: Record<string, unknown>) =>
    web.current?.injectJavaScript(
      `window.__cindyPdfCommand?.(${JSON.stringify(value).replace(/</g, "\\u003c")});true;`,
    );
  const onMessage = (event: WebViewMessageEvent) => {
    if (!renderer.isCurrent() || renderer.handleChunk(event.nativeEvent.data, fail)) return;
    const direction = parseMarkdownPageSwipe(event.nativeEvent.data);
    if (direction) {
      if (navigation && status.zoom <= 1 && !passwordNeeded) {
        const next = navigation.index + (direction === "next" ? 1 : -1);
        if (next >= 0 && next < navigation.count) navigation.select(next);
      }
      return;
    }
    try {
      const data = JSON.parse(event.nativeEvent.data);
      if (
        data.type === "status" &&
        Number.isFinite(data.pages) &&
        Number.isFinite(data.page) &&
        Number.isFinite(data.zoom)
      ) {
        setStatus({ page: data.page, pages: data.pages, zoom: data.zoom });
        if (data.pages < 1 || data.page < 1 || data.page > data.pages) return;
        let decision = decisionRef.current;
        if (decision?.html !== html) {
          decision = { html, saved: restorePage };
          decisionRef.current = decision;
        }
        if (restoredForRef.current !== html && shouldRestorePdfPage(decision.saved, data)) {
          restoredForRef.current = html;
          command({ type: "page", value: decision.saved });
        } else onPageChange?.(data.page);
      } else if (data.type === "error") fail();
      else if (data.type === "password") setPasswordNeeded(true);
      else if (data.type === "search" && Number.isFinite(data.matches))
        setMatches(data.matches);
    } catch {
    }
  };
  return (
    <>
      <WebView
        injectedJavaScript={MARKDOWN_FILE_PAGER_SCRIPT}
        ref={web}
        source={{ html }}
        originWhitelist={["about:*"]}
        onShouldStartLoadWithRequest={(request) =>
          request.url === "about:blank"
        }
        onMessage={onMessage}
        onError={fail}
        onRenderProcessGone={fail}
        onContentProcessDidTerminate={fail}
        allowFileAccess={false}
        allowUniversalAccessFromFileURLs={false}
        javaScriptCanOpenWindowsAutomatically={false}
        setSupportMultipleWindows={false}
        style={styles.root}
      />
      {passwordNeeded ? (
        <View style={styles.prompt}>
          <Text style={styles.text}>
            {t("message.attachmentPreview.password")}
          </Text>
          <TextInput
            accessibilityLabel={t("message.attachmentPreview.password")}
            secureTextEntry
            value={password}
            onChangeText={setPassword}
            style={[styles.input, { flex: 0, width: "100%" }]}
            onSubmitEditing={() => {
              command({ type: "password", value: password });
              setPassword("");
              setPasswordNeeded(false);
            }}
          />
          <Pressable
            onPress={() => {
              command({ type: "password", value: password });
              setPassword("");
              setPasswordNeeded(false);
            }}
          >
            <Text style={styles.text}>
              {t("message.attachmentPreview.open")}
            </Text>
          </Pressable>
        </View>
      ) : null}
      {find ? (
        <View style={styles.search}>
          <TextInput
            accessibilityLabel={t("message.attachmentPreview.find")}
            placeholder={t("message.attachmentPreview.find")}
            value={query}
            onChangeText={setQuery}
            onSubmitEditing={() => command({ type: "find", value: query })}
            style={styles.input}
            returnKeyType="search"
          />
          <PreviewIconButton
            icon={Search}
            systemImage="magnifyingglass"
            label={t("message.attachmentPreview.find")}
            onPress={() => command({ type: "find", value: query })}
          />
          {matches !== null ? (
            <Text style={styles.meta}>
              {t("message.attachmentPreview.matches", { count: matches })}
            </Text>
          ) : null}
        </View>
      ) : null}
      {status.pages > 0 ? (
        <View style={styles.toolRow}>
          {status.pages > 1 ? (
          <PreviewGlassGroup>
            <PreviewIconButton
              icon={ChevronLeft}
              systemImage="chevron.left"
              label={t("message.attachmentPreview.previousPage")}
              disabled={status.page <= 1}
              onPress={() => command({ type: "page", value: status.page - 1 })}
            />
            <PreviewToolLabel text={`${status.page} / ${status.pages}`} />
            <PreviewIconButton
              icon={ChevronRight}
              systemImage="chevron.right"
              label={t("message.attachmentPreview.nextPage")}
              disabled={status.page >= status.pages}
              onPress={() => command({ type: "page", value: status.page + 1 })}
            />
          </PreviewGlassGroup>
          ) : null}
          <PreviewGlassGroup>
            <PreviewIconButton
              icon={Search}
              systemImage="magnifyingglass"
              label={t("message.attachmentPreview.find")}
              onPress={() => setFind((value) => !value)}
            />
          </PreviewGlassGroup>
        </View>
      ) : null}
    </>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.surface },
    center: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      gap: spacing.md,
      padding: spacing.lg,
    },
    text: {
      color: colors.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
    },
    meta: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    toolRow: {
      flexDirection: "row",
      flexWrap: "wrap",
      justifyContent: "center",
      alignItems: "center",
      gap: spacing.sm,
      minHeight: 56,
      paddingVertical: spacing.xs,
      paddingHorizontal: spacing.sm,
    },
    search: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: spacing.sm,
    },
    input: {
      flex: 1,
      minHeight: 48,
      color: colors.textPrimary,
      fontSize: typeScale.body,
      paddingHorizontal: spacing.md,
    },
    prompt: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: colors.surface,
      justifyContent: "center",
      alignItems: "center",
      padding: spacing.lg,
    },
  });
