import { forwardRef, useCallback, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Image, Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { RichContentContext, useDeferredRichContent } from './richContentContext';
import { Directory, File, Paths } from 'expo-file-system';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import type { ConversationShareImage } from './conversationShareWebViewHtml';
import { buildMermaidWebViewHtml } from '@/session/mermaidWebViewHtml';
import { registerMobileMessageWebView } from '@/session/mobileMessageWebViewMetrics';
import {
  getCachedMermaidRuntime,
  loadMermaidRuntime,
} from '@/session/webviewRuntimeAssets';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { lineHeight, radius, spacing, typeScale } from '@/theme/tokens';

const EXPORT_PNG_SCALE = 3;
const EXPORT_TIMEOUT_MS = 10_000;
const EXPORT_TMP_DIR_NAME = 'mermaid-export';

export interface MermaidDiagramWebViewHandle {
  exportPng(): Promise<string>;
  zoom(factor: number | "fit"): void;
}

interface PendingExport {
  resolve: (base64: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export const MermaidDiagramWebView = forwardRef<MermaidDiagramWebViewHandle, {
  bare?: boolean;
  deferSource?: boolean;
  fill?: boolean;
  height?: number;
  source: string;
  testID?: string;
  zoomable?: boolean;
  active?: boolean;
  cachePreview?: boolean;
  onSnapshot?: (source: string, image: ConversationShareImage | null) => void;
}>(function MermaidDiagramWebView({
  active = true,
  cachePreview = false,
  onSnapshot,
  bare = false,
  deferSource = false,
  fill = false,
  height = 220,
  source,
  testID,
  zoomable = false,
}, ref) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { colors, mode } = useTheme();
  const runtime = useContext(RichContentContext);
  const previewEnabled = cachePreview && !!runtime && !fill && !zoomable;
  const [width, setWidth] = useState(0);
  const canvas = bare ? colors.surface : colors.surfaceChip;
  const cacheKey = JSON.stringify(['mermaid', source, mode, canvas, colors.surfaceElevated,
    colors.border, colors.permAutoAccent, colors.textPrimary, colors.textSecondary, colors.textTertiary]);
  const [snapshot, setSnapshot] = useState<{ runtime: typeof runtime; key: string; uri: string;
  } | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const cachedPreview = useMemo(() => (previewEnabled ? runtime?.get(cacheKey) : undefined),
    [cacheKey, previewEnabled, runtime]);
  const preview = previewEnabled && failedKey !== cacheKey
    ? snapshot?.runtime === runtime && snapshot?.key === cacheKey ? snapshot.uri : cachedPreview
      : undefined;
  const mountWebView = useDeferredRichContent(active && !preview && (!previewEnabled || width > 0), cacheKey, previewEnabled);
  const [loadedMermaid, setLoadedMermaid] = useState<string | null>(() => (mountWebView ? getCachedMermaidRuntime() : null));
  const cachedMermaid = mountWebView && loadedMermaid === null ? getCachedMermaidRuntime() : null;
  const [runtimeFailed, setRuntimeFailed] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const mermaidJs = loadedMermaid ?? cachedMermaid;
  const currentKeyRef = useRef(cacheKey);
  currentKeyRef.current = active ? cacheKey : '';
  const webViewRef = useRef<WebView | null>(null);
  const pendingExportsRef = useRef(new Map<string, PendingExport>());
  const exportSeqRef = useRef(0);

  useEffect(() => {
    if (!mountWebView) return;
    if (loadedMermaid !== null) {
      setRuntimeFailed(false);
      return;
    }
    const cached = getCachedMermaidRuntime();
    if (cached !== null) {
      setRuntimeFailed(false);
      setLoadedMermaid(cached);
      return;
    }
    let cancelled = false;
    setRuntimeFailed(false);
    void loadMermaidRuntime()
      .then((runtimeJs) => {
        if (!cancelled) {
          setRuntimeFailed(false);
          setLoadedMermaid(runtimeJs);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRuntimeFailed(true);
          onSnapshot?.(source, null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [mountWebView, loadedMermaid, active, source, retryCount, onSnapshot]);

  const webViewReady = mountWebView && mermaidJs !== null && !runtimeFailed;

  useEffect(() => {
    if (!webViewReady) return undefined;
    return registerMobileMessageWebView('mermaid');
  }, [webViewReady]);

  useImperativeHandle(ref, () => ({
      zoom(factor) {
        webViewRef.current?.injectJavaScript(
          `(function(){var r=document.getElementById('root');if(!r)return;var s=${factor == "fit" ? "1" : `(Number(r.dataset.previewScale)||1)*${factor}`};s=Math.max(.5,Math.min(5,s));r.dataset.previewScale=String(s);r.style.width=(innerWidth*s)+'px';r.style.minHeight=(innerHeight*s)+'px';var svg=r.querySelector('svg');if(svg)svg.style.setProperty('height',(innerHeight*s-24)+'px','important');if(s===1)window.scrollTo(0,0);})();true;`,
        );
      },
      exportPng() {
      return new Promise<string>((resolve, reject) => {
        const webView = webViewRef.current;
        if (!webView) {
          reject(new Error('mermaid webview not mounted'));
          return;
        }
        exportSeqRef.current += 1;
        const id = `export-${exportSeqRef.current}`;
        const timer = setTimeout(() => {
          pendingExportsRef.current.delete(id);
          reject(new Error('mermaid export timed out'));
        }, EXPORT_TIMEOUT_MS);
        pendingExportsRef.current.set(id, { resolve, reject, timer });
        webView.injectJavaScript(`(function () {
  if (window.__cindyMermaidExportPng) {
    window.__cindyMermaidExportPng(${JSON.stringify(id)}, ${EXPORT_PNG_SCALE});
  } else if (window.ReactNativeWebView) {
    window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'mermaid-export', id: ${JSON.stringify(id)}, ok: false, error: 'not-ready' }));
  }
})(); true;`);
      });
    },
  }), []);

  const handleMessage = useCallback((event: WebViewMessageEvent) => {
    if (!active || currentKeyRef.current !== cacheKey) return;
    let message: unknown;
    try {
      message = JSON.parse(event.nativeEvent.data);
    } catch {
      return;
    }
    if (
      typeof message !== 'object' || message === null
      || (message as { type?: unknown }).type !== 'mermaid-export'
    ) return;
    const { id, ok, base64, error, width, height } = message as {
      id?: unknown; ok?: unknown; base64?: unknown; error?: unknown; width?: unknown; height?: unknown;
    };
    if (typeof id !== 'string') return;
    if (id === 'inline-preview' && (previewEnabled || onSnapshot)) {
      if (ok === true && typeof base64 === 'string' && base64.startsWith('iVBORw0KGgo')
        && base64.length < 1024 * 1024) {
        const uri = `data:image/png;base64,${base64}`;
        if (onSnapshot) {
          const valid = typeof width === 'number' && width > 0 && width <= 1536
            && typeof height === 'number' && height > 0 && height <= 1536;
          onSnapshot(source, valid ? { uri, width, height } : null);
        } else if (runtime?.set(cacheKey, uri)) setSnapshot({ runtime, key: cacheKey, uri });
      } else onSnapshot?.(source, null);
      return;
    }
    const pending = pendingExportsRef.current.get(id);
    if (!pending) return;
    pendingExportsRef.current.delete(id);
    clearTimeout(pending.timer);
    if (ok === true && typeof base64 === 'string' && base64.length > 0) {
      pending.resolve(base64);
    } else {
      pending.reject(new Error(typeof error === 'string' && error ? error : 'mermaid export failed'));
    }
  }, [active, cacheKey, previewEnabled, runtime, onSnapshot, source]);

  useEffect(() => () => {
    for (const pending of pendingExportsRef.current.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('mermaid webview unmounted'));
    }
    pendingExportsRef.current.clear();
  }, [active, source]);

  const html = useMemo(
    () => {
      if (!webViewReady || mermaidJs === null) return '';
      return buildMermaidWebViewHtml(source, {
        surfaceChip: canvas,
        surfaceElevated: colors.surfaceElevated,
        border: colors.border,
        infoAccent: colors.permAutoAccent,
        textPrimary: colors.textPrimary,
        textSecondary: colors.textSecondary,
        textTertiary: colors.textTertiary,
        dark: mode === 'dark',
        deferSource,
        zoomable,
        preview: Boolean(onSnapshot) || (previewEnabled && failedKey !== cacheKey),
        mermaidJs,
      });
    },
    [webViewReady, mermaidJs, source, canvas, colors.surfaceElevated, colors.border, colors.permAutoAccent, colors.textPrimary, colors.textSecondary, colors.textTertiary, mode, deferSource, zoomable, previewEnabled, failedKey, cacheKey, onSnapshot],
  );
  return (
    <View
      style={[
        bare ? styles.containerBare : styles.container,
        fill ? styles.containerFill : { height },
      ]}
      testID={testID}
      onLayout={previewEnabled ? (event) => setWidth(Math.round(event.nativeEvent.layout.width)) : undefined}
    >
      {active && preview ? (
        <Image
        source={{ uri: preview }}
        resizeMode="contain"
        style={styles.preview}
        onError={() => { runtime?.delete(cacheKey); setFailedKey(cacheKey); }}
      />
      ) : webViewReady ? (
        <WebView
        key={`${cacheKey}:${retryCount}`}
        automaticallyAdjustContentInsets={false}
        javaScriptEnabled
        nestedScrollEnabled
        onMessage={handleMessage}
        onError={onSnapshot ? () => onSnapshot(source, null) : undefined}
        onRenderProcessGone={() => {
          setRuntimeFailed(true);
          onSnapshot?.(source, null);
        }}
        originWhitelist={['*']}
        ref={webViewRef}
        scrollEnabled
        setSupportMultipleWindows={false}
        source={{
          html,
          baseUrl: 'https://xdt-maker-mobile.local',
        }}
        style={styles.webView}
      />
      ) : mountWebView && runtimeFailed ? (
        <View style={styles.loading} testID="mermaid.runtimeError">
          <Text style={styles.errorText}>
            {t('files.preview.readFailed')}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              setRuntimeFailed(false);
              setRetryCount((value) => value + 1);
            }}
            style={styles.retryButton}
            testID="mermaid.runtimeRetry"
          >
            <Text style={styles.retryText}>
              {t('message.attachmentPreview.retry')}
            </Text>
          </Pressable>
        </View>
      ) : mountWebView ? (
        <View style={styles.loading}>
          <ActivityIndicator color={colors.textSecondary} />
        </View>
      ) : null}
    </View>
  );
});

export interface MermaidExportTemp {
  uri: string;
  release(): void;
}

function isExpectedMermaidExportCleanupError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { name, code } = error as { name?: unknown; code?: unknown };
  return name === 'AbortError' || code === 'ENOENT';
}

function isMermaidExportTempAbsent(file: File): boolean {
  try {
    return !file.exists;
  } catch {
    return false;
  }
}

export async function writeMermaidExportPngTemp(base64: string): Promise<MermaidExportTemp | null> {
  let temporary: MermaidExportTemp | undefined;
  let complete = false;
  try {
    const dir = new Directory(Paths.cache, EXPORT_TMP_DIR_NAME);
    dir.create({ intermediates: true, idempotent: true });
    const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const file = new File(dir, `chart-${unique}.png`);
    temporary = {
      uri: file.uri,
      release() {
        let stage: 'inspect' | 'remove' = 'inspect';
        try {
          if (!file.exists) return;
          stage = 'remove';
          file.delete();
        } catch (error) {
          if (isExpectedMermaidExportCleanupError(error) || (stage === 'remove' && isMermaidExportTempAbsent(file))) return;
          mobileDebugLog('warn', 'files', 'mermaid export temporary cleanup failed', {
            stage,
            code: 'MERMAID_EXPORT_TEMP_CLEANUP_FAILED',
          });
        }
      },
    };
    const FileSystem = await import('expo-file-system/legacy');
    await FileSystem.writeAsStringAsync(file.uri, base64, { encoding: FileSystem.EncodingType.Base64 });
    complete = (file.size ?? 0) > 0;
    return complete ? temporary : null;
  } catch {
    return null;
  } finally {
    if (!complete) temporary?.release();
  }
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  preview: { flex: 1, margin: spacing.md },
  container: {
    backgroundColor: colors.surfaceChip,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  containerBare: {
    backgroundColor: colors.surface,
    overflow: 'hidden',
  },
  containerFill: {
    alignSelf: 'stretch',
    flex: 1,
  },
  webView: {
    backgroundColor: colors.surfaceChip,
    flex: 1,
    width: '100%',
  },
  loading: {
    alignItems: 'center',
    flex: 1,
    gap: spacing.xs,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
  },
  errorText: {
    color: colors.textSecondary,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
    textAlign: 'center',
  },
  retryButton: {
    justifyContent: 'center',
    minHeight: 48,
    paddingHorizontal: spacing.md,
  },
  retryText: {
    color: colors.textPrimary,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
  },
});
