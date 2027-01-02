import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Modal, Platform, Pressable, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { X, Share2, Image as Photo, Download } from 'lucide-react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { useTranslation } from 'react-i18next';
import { useReducedMotion } from 'react-native-reanimated';
import { File, FileMode, Paths } from 'expo-file-system';
import { Text } from '@/components/AppText';
import { useTheme } from '@/theme';
import { fontWeight, iconSize, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { base64ToUint8Array } from '@/utils/gzipBase64';
import { loadRecapRuntime } from '@/session/webviewRuntimeAssets';
import type { aggregate } from './history';
import type { ConnectionCounts } from '@cindy/maker-shared/recap-connections';
import { recapDocument } from './document';

const RECAP_BASE_URL = 'https://xdt-maker-mobile.local';
const RECAP_ERROR_STAGES = new Set([
  'guard',
  'poster',
  'encode',
  'empty',
  'transfer',
  'media-library',
  'sharing',
  'native',
]);
const RECAP_ERROR_CODES = new Set([
  'insecure-context',
  'encoder-unavailable',
  'codec-unsupported',
  'timeout',
  'oom',
  'invalid-media',
  'invalid-year',
  'no-export',
  'invalid-length',
  'incomplete-export',
  'incomplete-file',
  'unknown',
]);
function isAllowedRecapNavigation(url: string): boolean {
  return url === 'about:blank' || url === RECAP_BASE_URL || url === `${RECAP_BASE_URL}/`;
}
function sanitizeRecapCode(value: unknown, allowed: Set<string>): string {
  return typeof value === 'string' && allowed.has(value) ? value : 'unknown';
}
function toRecapNativeErrorCode(error: unknown): string {
  const text = error instanceof Error ? error.message : '';
  if (text === 'Invalid media') return 'invalid-media';
  if (text === 'Invalid year') return 'invalid-year';
  if (text === 'No export') return 'no-export';
  if (text === 'Invalid length') return 'invalid-length';
  if (text === 'Incomplete export') return 'incomplete-export';
  if (text === 'Incomplete file') return 'incomplete-file';
  return 'unknown';
}
function logRecapExportFailure(kind: Action, stage: unknown, code: unknown): void {
  console.warn(
    '[recap-export]',
    JSON.stringify({
      kind,
      stage: sanitizeRecapCode(stage, RECAP_ERROR_STAGES),
      code: sanitizeRecapCode(code, RECAP_ERROR_CODES),
    }),
  );
}
type Action = 'save' | 'poster' | 'share';
type Pending = {
  id: number;
  kind: Action;
  target?: { file: File; handle: ReturnType<File['open']>; size: number; written: number; mime: string };
};
type Props = {
  connections?: ConnectionCounts;
  history: ReturnType<typeof aggregate>;
  year: number;
  partial: boolean;
  single: boolean;
  close(): void;
};
export default function Studio({ connections, history, year, partial, single, close }: Props) {
  const { colors } = useTheme();
  const { t, i18n } = useTranslation();
  const tr = (k: string) => t('devices.recap.' + k);
  const label = single ? tr('single') : t('devices.usageAllComputers');
  const source = label + (partial ? ' · ' + tr('partial') : '');
  const reduced = useReducedMotion();
  const [payload] = useState(() => ({
    connections,
    history,
    year,
    locale: i18n.language,
    source,
    partial,
    reduced,
    copy: { templates: tr('templates'), done: tr('done') },
  }));
  const [content, setContent] = useState<string>();
  const web = useRef<WebView>(null);
  const sequence = useRef(0);
  const pending = useRef<Pending | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [ready, setReady] = useState(false);
  const [issue, setIssue] = useState(false);
  const [result, setResult] = useState('');
  const [attempt, setAttempt] = useState(0);
  const live = useRef(true);
  const [palette] = useState(colors);
  const doc = useMemo(
    () => (content ? { html: content, baseUrl: RECAP_BASE_URL } : undefined),
    [content],
  );
  const inject = (code: string) => web.current?.injectJavaScript(code + ';true;');
  function release() {
    const file = pending.current?.target;
    pending.current = null;
    if (!file) return;
    try {
      file.handle.close();
    } catch {}
    try {
      file.file.delete();
    } catch {}
  }
  useEffect(() => {
    live.current = true;
    let active = true;
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') inject('window.pauseRecap?.()');
    });
    setReady(false);
    setIssue(false);
    setContent(undefined);
    void loadRecapRuntime()
      .then((script) => {
        if (active) setContent(recapDocument(script, payload, palette));
      })
      .catch(() => {
        if (active) setIssue(true);
      });
    return () => {
      active = false;
      live.current = false;
      sub.remove();
      release();
    };
  }, [attempt, payload, palette]);
  function cancel() {
    inject('window.cancelRecap?.()');
    release();
    setProgress(null);
  }
  function begin(kind: Action) {
    if (!ready || pending.current) return;
    const id = ++sequence.current;
    pending.current = { kind, id };
    setResult('');
    setProgress(0);
    inject("window.exportRecap('" + (kind === 'poster' ? 'poster' : 'video') + "'," + id + ')');
  }
  function failed() {
    cancel();
    setReady(false);
    setIssue(true);
  }
  async function message(event: WebViewMessageEvent) {
    const job = pending.current;
    let stage = 'native';
    try {
      const m = JSON.parse(event.nativeEvent.data);
      if (m.type === 'ready') {
        setReady(true);
        return;
      }
      if (m.type === 'error' && m.id === undefined) {
        failed();
        return;
      }
      if (!job || m.id !== job.id) return;
      if (m.type === 'error') {
        logRecapExportFailure(job.kind, m.stage, m.code);
        cancel();
        setResult(tr('failed'));
        return;
      }
      if (m.type === 'progress') {
        if (Number.isFinite(m.value)) setProgress(m.value);
        return;
      }
      if (m.type === 'cancelled') {
        release();
        setProgress(null);
        return;
      }
      if (m.type === 'start' && !job.target) {
        const ext =
          job.kind === 'poster'
            ? m.mime === 'image/png'
              ? 'png'
              : null
            : m.mime === 'video/mp4'
              ? 'mp4'
              : m.mime === 'video/webm'
                ? 'webm'
                : null;
        if (!ext || !Number.isSafeInteger(m.size) || m.size < 1 || m.size > 128 * 1024 * 1024)
          throw Error('Invalid media');
        if (!Number.isInteger(m.year) || m.year < 1 || m.year > 9999) throw Error('Invalid year');
        const file = new File(Paths.cache, 'Cindy-' + m.year + '-' + Date.now().toString(36) + '.' + ext);
        file.create();
        job.target = { file, handle: file.open(FileMode.WriteOnly), size: m.size, written: 0, mime: m.mime };
        return;
      }
      const target = job.target;
      if (!target) throw Error('No export');
      if (m.type === 'chunk' && typeof m.chunk === 'string' && m.chunk.length <= 262144) {
        const bytes = base64ToUint8Array(m.chunk);
        target.written += bytes.length;
        if (target.written > target.size) throw Error('Invalid length');
        target.handle.writeBytesSync(bytes);
        inject('window.ackRecap(' + job.id + ')');
        return;
      }
      if (m.type !== 'end' || target.written !== target.size) throw Error('Incomplete export');
      target.handle.close();
      if (target.file.size !== target.size) throw Error('Incomplete file');
      setProgress(100);
      if (job.kind === 'share' || Platform.OS === 'ios' || Number(Platform.Version) < 30) {
        stage = 'sharing';
        const sharing = await import('expo-sharing');
        if (!live.current || pending.current !== job) return;
        await sharing.shareAsync(target.file.uri, { mimeType: target.mime });
      } else {
        stage = 'media-library';
        const { Asset } = await import('expo-media-library');
        if (!live.current || pending.current !== job) return;
        await Asset.create(target.file.uri);
        if (live.current) setResult(tr('saved'));
      }
      if (live.current && pending.current === job) {
        release();
        setProgress(null);
      }
    } catch (error) {
      if (!job || !live.current || pending.current !== job) return;
      logRecapExportFailure(job.kind, stage, toRecapNativeErrorCode(error));
      cancel();
      setResult(tr('failed'));
    }
  }
  const actions: Action[] = Platform.OS === 'ios' ? ['poster', 'share'] : ['poster', 'save', 'share'];
  return (
    <Modal
      visible
      animationType={reduced ? 'none' : 'slide'}
      onRequestClose={progress === null ? close : cancel}
    >
      <SafeAreaView style={[s.full, { backgroundColor: palette.surface }]}>
        <View style={s.row}>
          <Text style={[s.meta, { flex: 1, color: palette.textSecondary }]}>{source}</Text>
          <Pressable
            accessibilityLabel={t('shared.closePanel')}
            accessibilityRole="button"
            style={s.close}
            onPress={close}
          >
            <X size={iconSize.xl} color={palette.textPrimary} />
          </Pressable>
        </View>
        <View style={s.full}>
          {doc && !issue && (
            <WebView
              ref={web}
              source={doc}
              style={{ backgroundColor: palette.surface }}
              scrollEnabled={false}
              allowFileAccess={false}
              allowFileAccessFromFileURLs={false}
              allowUniversalAccessFromFileURLs={false}
              setSupportMultipleWindows={false}
              javaScriptCanOpenWindowsAutomatically={false}
              originWhitelist={['*']}
              onShouldStartLoadWithRequest={(req) => isAllowedRecapNavigation(req.url)}
              onMessage={message}
              onError={failed}
              onRenderProcessGone={failed}
              onContentProcessDidTerminate={failed}
            />
          )}
          {!ready && (
            <View style={[StyleSheet.absoluteFill, s.center, { backgroundColor: palette.surface }]}>
              {issue ? (
                <Pressable
                  accessibilityRole="button"
                  style={s.close}
                  onPress={() => setAttempt((a) => a + 1)}
                >
                  <Text style={{ color: palette.textPrimary }}>{tr('retry')}</Text>
                </Pressable>
              ) : (
                <ActivityIndicator color={palette.textSecondary} />
              )}
            </View>
          )}
        </View>
        <Text
          style={[
            s.meta,
            { textAlign: 'center', paddingHorizontal: spacing.lg, color: palette.textSecondary },
          ]}
        >
          {result || tr('hint')}
        </Text>
        <View style={[s.row, { paddingVertical: spacing.sm }]}>
          {progress === null ? (
            actions.map((action) => {
              const Icon = action === 'poster' ? Photo : action === 'save' ? Download : Share2;
              const color = action === 'share' ? palette.ctaText : palette.textPrimary;
              return (
                <Pressable
                  key={action}
                  testID={'recap.' + action}
                  accessibilityRole="button"
                  disabled={!ready}
                  onPress={() => begin(action)}
                  style={[
                    s.button,
                    {
                      backgroundColor: action === 'share' ? palette.cta : palette.surfaceChip,
                      opacity: ready ? 1 : 0.5,
                    },
                  ]}
                >
                  <Icon size={iconSize.md} color={color} />
                  <Text style={[s.action, { color }]}>{tr(action)}</Text>
                </Pressable>
              );
            })
          ) : (
            <Pressable
              accessibilityRole="button"
              onPress={cancel}
              style={[s.button, { backgroundColor: palette.surfaceChip }]}
            >
              <Text style={{ color: palette.textPrimary }}>
                {t('shared.cancel')} · {progress}%
              </Text>
            </Pressable>
          )}
        </View>
      </SafeAreaView>
    </Modal>
  );
}
const s = StyleSheet.create({
  full: { flex: 1 },
  center: { alignItems: 'center', justifyContent: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.lg },
  close: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  meta: { fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  action: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.semibold, flexShrink: 1 },
  button: {
    flex: 1,
    minHeight: 48,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
  },
});
