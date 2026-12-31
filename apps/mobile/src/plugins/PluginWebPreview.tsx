import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { AppState, Platform, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { SafeAreaProvider, useSafeAreaInsets, type EdgeInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { RotateCw, X, type LucideIcon } from 'lucide-react-native';
import type { PluginNativeIntent } from '@cindy/device-link';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { NativeMcpAppHost, NativeMcpAppSlot } from '@/session/NativeMcpAppSurface';
import { NativePreviewModal } from '@/session/NativePreviewModal';
import { HtmlSnapshotReader } from '@/session/HtmlFileReader';
import { HtmlPreviewLoading } from '@/session/HtmlPreviewLoading';
import { HTML_BROWSER_CONTROL_SIZE } from '@/session/HtmlBrowserChrome.types';
import { useHtmlSnapshot } from '@/session/useHtmlSnapshot';
import { formatTransferProgress, formatTransferSize } from '@/session/transferProgress';
import type { PrepareMobileHtmlPreview } from '@/session/mobileHtmlPreview';
import { iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme } from '@/theme';
import { allowPlayNavigation, isPlayPreview, playCoveredScript, playProgressScript, preparePlayShell, playSource } from './tapTapPlayPreview';
import type { PreviewReader } from './pluginPreviewTransfer';

interface PluginWebPreviewProps {
  intent: Extract<PluginNativeIntent, { kind: 'preview' }>;
  deviceId: string;
  read: PreviewReader;
  cover?: ReactNode;
  minimized?: boolean;
  onMinimize?(): void;
  onClose(): void;
}

function PreviewSurface({ browser, children }: { browser?: RefObject<WebView | null>; children(insets: EdgeInsets): ReactNode }) {
  const insets = useSafeAreaInsets();
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    browser?.current?.injectJavaScript(`
      document.documentElement.style.setProperty('--xd-sat', '${Math.round(insets.top)}px');
      document.documentElement.style.setProperty('--xd-sab', '${Math.round(insets.bottom)}px');
      window.dispatchEvent(new Event('resize')); true;
    `);
  }, [browser, insets.top, insets.bottom]);
  return children(insets);
}

export function PluginWebPreview({ intent, deviceId, read, onClose, cover, minimized = false, onMinimize }: PluginWebPreviewProps) {
  const { t, i18n } = useTranslation();
  const lang = i18n?.language;
  const isPlay = isPlayPreview(intent.pluginId, intent.url);
  const { colors } = useTheme();
  const viewport = useWindowDimensions();
  const surfaceId = 'play-preview:' + useId();
  const canMinimize = isPlay && !!onMinimize && !!NativeMcpAppHost && !!NativeMcpAppSlot;
  const browser = useRef<WebView>(null);
  const reader = useRef(read);
  reader.current = read;
  const [shell, setShell] = useState<Awaited<ReturnType<typeof preparePlayShell>>>();
  const [poster, setPoster] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [missing, setMissing] = useState<string>();
  const [ready, setReady] = useState(false);
  const prepare = useCallback<PrepareMobileHtmlPreview>(async (url, signal, onProgress) => {
    setFailure(undefined);
    setMissing(undefined);
    setPoster(undefined);
    setReady(false);
    setShell(undefined);
    const loading = isPlay ? preparePlayShell(url, (...args) => reader.current(...args), signal, lang) : undefined;
    const { preparePluginLocalPreview } = await import('./pluginLocalPreview');
    const preview = await preparePluginLocalPreview(url, (...args) => reader.current(...args), signal, {
      deviceId, pluginId: intent.pluginId, onProgress, waitForPoster: isPlay, keepTrying: isPlay,
      onPoster: uri => { if (!signal.aborted) setPoster(uri); },
      onFailure: (name, entry) => {
        if (signal.aborted) return;
        if (entry) setFailure(name);
        else setMissing(old => old ?? name);
      },
    });
    const player = await loading;
    if (!signal.aborted) setShell(player);
    return preview;
  }, [deviceId, intent.pluginId, isPlay, lang]);
  const snapshot = useHtmlSnapshot(intent.url, !cover || ready, prepare);
  const entry = snapshot.preview?.url;
  const closeLabel = t('plugins.returnToPlugin');
  const reloadLabel = t('files.preview.htmlReload');
  const minimizeLabel = canMinimize ? t('plugins.minimizePlay') : undefined;
  const player = useMemo(() => shell && entry ? playSource(shell, entry, { close: closeLabel, reload: reloadLabel,
    ...(minimizeLabel ? { minimize: minimizeLabel } : {}) }, lang, poster) : undefined,
  [shell, entry, closeLabel, reloadLabel, minimizeLabel, lang, poster]);
  useEffect(() => {
    if (!player || ready) return;
    const timeout = setTimeout(() => setShell(undefined), 12000);
    return () => clearTimeout(timeout);
  }, [player, ready]);
  useEffect(() => {
    if (player && ready && canMinimize) browser.current?.injectJavaScript(playCoveredScript(minimized));
  }, [player, ready, canMinimize, minimized]);
  const { progress } = snapshot;
  useEffect(() => {
    if (player && ready && progress?.download) browser.current?.injectJavaScript(playProgressScript(progress));
  }, [player, ready, progress]);
  const failed = !!snapshot.error || failure !== undefined;
  const params = new URL(intent.url).searchParams;
  const immersive = params.get('cindyView') === 'immersive';
  const title = immersive ? params.get('cindyTitle')?.slice(0, 80) || intent.ghostName : undefined;
  const button = (Icon: LucideIcon, label: string, action: () => void) => (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={action}
      style={({ pressed }) => [styles.button, pressed && { backgroundColor: colors.surfaceChip }]}>
      <Icon size={iconSize.action} strokeWidth={iconStroke.regular} color={colors.textPrimary} />
    </Pressable>
  );
  const reload = !failed && !cover && button(RotateCw, reloadLabel, snapshot.retry);
  const close = button(X, closeLabel, onClose);
  const chrome = { backgroundColor: colors.surfaceElevated, borderColor: colors.borderTranslucent };
  const leavePlayer = () => setShell(undefined);
  const retry = useRef(snapshot.retry);
  retry.current = snapshot.retry;
  const reclaimed = useRef(false);
  const reloadReclaimed = useCallback(() => {
    if (!reclaimed.current || AppState.currentState !== 'active') return;
    reclaimed.current = false;
    retry.current();
  }, []);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', reloadReclaimed);
    return () => subscription.remove();
  }, [reloadReclaimed]);
  useEffect(() => { if (!minimized) reloadReclaimed(); }, [minimized, reloadReclaimed]);
  const starting = player && !ready && !failed && !cover && snapshot.progress?.loaded ? snapshot.progress : undefined;
  const reclaim = () => {
    if (!minimized) return leavePlayer();
    reclaimed.current = true;
    reloadReclaimed();
  };
  const Host = canMinimize ? NativeMcpAppHost : null;
  const Slot = canMinimize ? NativeMcpAppSlot : null;
  const playing = !failed && !!player;
  const game = playing ? <WebView ref={browser} source={player} incognito
    originWhitelist={['*']} allowFileAccess={false} setSupportMultipleWindows={false}
    mediaCapturePermissionGrantType="deny" automaticallyAdjustContentInsets={false} contentInsetAdjustmentBehavior="never"
    onShouldStartLoadWithRequest={request => allowPlayNavigation(request, player.baseUrl, entry, Platform.OS)}
    onHttpError={({ nativeEvent }) => {
      if (entry && (nativeEvent.url === entry || nativeEvent.url === new URL('/_m/index.html', entry).href)) leavePlayer();
    }}
    onError={leavePlayer} onContentProcessDidTerminate={reclaim}
    onRenderProcessGone={reclaim}
    onMessage={({ nativeEvent: { data } }) => {
      if (data === 'preview:ready') { snapshot.onReady(); setReady(true); }
      if (data === 'preview:close') onClose();
      if (data === 'preview:reload') snapshot.retry();
      if (data === 'preview:minimize' && canMinimize) onMinimize();
    }}
  /> : null;
  return <>
    {Host && game ? <Host surfaceId={surfaceId} pointerEvents="none"
      accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={[styles.offscreen, { width: viewport.width, height: viewport.height }]}>{game}</Host> : null}
    <NativePreviewModal visible={!minimized} animationType="slide" onRequestClose={onClose}
      supportedOrientations={['portrait', 'landscape-left', 'landscape-right']}>
      <SafeAreaProvider>
        <PreviewSurface browser={playing && ready ? browser : undefined}>{insets => {
          const controlsTop = insets.top + spacing.xs;
          const sides = Platform.OS === 'android' ? { marginLeft: insets.left, marginRight: insets.right } : undefined;
          return <View style={[styles.fill, { backgroundColor: colors.surface }, !immersive && {
            paddingTop: insets.top, paddingBottom: insets.bottom, paddingLeft: insets.left, paddingRight: insets.right,
          }]}>
            {!immersive && <View style={styles.header}>
              <Text style={[styles.heading, { color: colors.textPrimary }]} numberOfLines={1}>{intent.ghostName}</Text>
              {reload}{close}
            </View>}
            {failed ? <View style={styles.error}>
              <Text style={[styles.message, { color: colors.textPrimary }]}>{t('plugins.previewFailed')}</Text>
              {!!failure && <Text numberOfLines={1} style={{ color: colors.textSecondary }}>{failure}</Text>}
              <MainWindowActionButton action={{ label: t('files.preview.htmlReload'), onPress: snapshot.retry }} />
            </View> : playing ? Slot ? <Slot surfaceId={surfaceId} style={[styles.fill, sides]} />
              : <View style={[styles.fill, sides]}>{game}</View> : <View style={styles.fill}>
              <HtmlSnapshotReader preview={snapshot.preview}
                onError={() => setFailure(old => old ?? '')} onReady={() => { snapshot.onReady(); setReady(true); }}
                viewportInsets={immersive ? { ...insets, top: controlsTop + HTML_BROWSER_CONTROL_SIZE + spacing.xs } : undefined}
                onNavigationStateChange={snapshot.onNavigationStateChange}
                loading={<HtmlPreviewLoading title={title} poster={poster} progress={snapshot.progress} />} />
            </View>}
            {starting && !missing && <View pointerEvents="none" style={[styles.progressRow, {
              bottom: insets.bottom + spacing.lg, left: insets.left + spacing.md, right: insets.right + spacing.md,
            }]}>
              <Text numberOfLines={1} style={[styles.progress, chrome, { color: colors.textSecondary }]}>
                {(starting.total > 0 ? formatTransferProgress(starting) + ' · ' : '') + formatTransferSize(starting)}
              </Text>
            </View>}
            {missing && !failed && <View style={[styles.notice, {
              bottom: insets.bottom + spacing.sm, left: insets.left + spacing.md, right: insets.right + spacing.md,
              backgroundColor: colors.surfaceElevated, borderColor: colors.border,
            }]}>
              <Text style={[styles.warning, { color: colors.errorText }]} numberOfLines={3}>{t('plugins.previewFailed') + '\n' + missing}</Text>
              {button(RotateCw, t('files.preview.htmlReload'), snapshot.retry)}
              {button(X, t('files.preview.done'), () => setMissing(undefined))}
            </View>}
            {cover && <View style={StyleSheet.absoluteFill} accessibilityViewIsModal={!immersive}>{cover}</View>}
            {immersive && (!player || failed || !!cover || !ready) && <>
              {isPlay && <View style={[styles.controls, chrome, { top: controlsTop, left: insets.left + spacing.sm }]}>{close}</View>}
              {(!isPlay || reload) && <View style={[styles.controls, chrome, { top: controlsTop, right: insets.right + spacing.sm }]}>
                {reload}{!isPlay && close}
              </View>}
            </>}
          </View>;
        }}</PreviewSurface>
      </SafeAreaProvider>
    </NativePreviewModal>
  </>;
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  offscreen: { position: 'absolute', left: -100_000, top: 0 },
  notice: { position: 'absolute', flexDirection: 'row', alignItems: 'center', padding: spacing.sm,
    borderRadius: radius.container, borderWidth: StyleSheet.hairlineWidth },
  progressRow: { position: 'absolute', alignItems: 'center' },
  progress: { maxWidth: '100%', overflow: 'hidden', paddingHorizontal: spacing.md, paddingVertical: spacing.xs,
    borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth, textAlign: 'center',
    fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontVariant: ['tabular-nums'] },
  warning: { flex: 1, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  controls: { position: 'absolute', flexDirection: 'row', borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth },
  header: { flexDirection: 'row', alignItems: 'center', paddingLeft: spacing.lg, paddingRight: spacing.sm },
  heading: { flex: 1, fontSize: typeScale.body, lineHeight: lineHeight.body },
  button: { height: HTML_BROWSER_CONTROL_SIZE, width: HTML_BROWSER_CONTROL_SIZE, borderRadius: radius.pill,
    alignItems: 'center', justifyContent: 'center' },
  error: { flex: 1, padding: spacing.xl, alignItems: 'center', justifyContent: 'center', gap: spacing.md },
  message: { fontSize: typeScale.body, lineHeight: lineHeight.body, textAlign: 'center' },
});
