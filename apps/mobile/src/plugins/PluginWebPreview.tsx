import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { EllipsisVertical, RotateCw, X, type LucideIcon } from 'lucide-react-native';
import type { PluginNativeIntent } from '@cindy/device-link';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { useScreenReaderEnabled } from '@/hooks/useScreenReaderEnabled';
import { NativePreviewModal } from '@/session/NativePreviewModal';
import { HtmlSnapshotReader } from '@/session/HtmlFileReader';
import { HtmlPreviewLoading } from '@/session/HtmlPreviewLoading';
import { HTML_BROWSER_CONTROL_SIZE } from '@/session/HtmlBrowserChrome.types';
import { useHtmlSnapshot } from '@/session/useHtmlSnapshot';
import type { PrepareMobileHtmlPreview } from '@/session/mobileHtmlPreview';
import { iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme } from '@/theme';
import type { PreviewReader } from './pluginPreviewTransfer';

export function PluginWebPreview({ intent, deviceId, read, onClose, cover }: {
  intent: Extract<PluginNativeIntent, { kind: 'preview' }>;
  deviceId: string;
  read: PreviewReader;
  cover?: React.ReactNode;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const screenReader = useScreenReaderEnabled();
  const reader = useRef(read);
  reader.current = read;
  const [poster, setPoster] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [missing, setMissing] = useState<string>();
  const [ready, setReady] = useState(false);
  const [menu, setMenu] = useState<'initial' | 'collapsed' | 'expanded'>('initial');
  const prepare = useCallback<PrepareMobileHtmlPreview>(async (url, signal, onProgress) => {
    setFailure(undefined);
    setMissing(undefined);
    setPoster(undefined);
    setReady(false);
    setMenu('initial');
    const { preparePluginLocalPreview } = await import('./pluginLocalPreview');
    return preparePluginLocalPreview(url, (...args) => reader.current(...args), signal, {
      deviceId, pluginId: intent.pluginId, onProgress,
      onPoster: uri => { if (!signal.aborted) setPoster(uri); },
      onFailure: (name, entry) => {
        if (signal.aborted) return;
        if (entry) setFailure(name);
        else setMissing(old => old ?? name);
      },
    });
  }, [deviceId, intent.pluginId]);
  const snapshot = useHtmlSnapshot(intent.url, !cover || ready, prepare);
  const failed = !!snapshot.error || failure !== undefined;
  const params = new URL(intent.url).searchParams;
  const immersive = params.get('cindyView') === 'immersive';
  const title = immersive ? params.get('cindyTitle')?.slice(0, 80) || intent.ghostName : undefined;
  useEffect(() => {
    if (!immersive || !ready || failed || screenReader || menu === 'collapsed') return;
    const timer = setTimeout(() => setMenu('collapsed'), menu === 'initial' ? 3200 : 12000);
    return () => clearTimeout(timer);
  }, [immersive, ready, failed, screenReader, menu]);
  const compact = immersive && menu === 'collapsed' && !screenReader && !failed;
  const button = (Icon: LucideIcon, label: string, action: () => void) => (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={action}
      style={({ pressed }) => [styles.button, compact && styles.handle, pressed && { backgroundColor: colors.surfaceChip }]}>
      <View style={compact && [styles.tab, { backgroundColor: colors.mediaPlayBackground }]}>
        <Icon size={iconSize.action} strokeWidth={iconStroke.regular} color={compact ? colors.mediaPlayForeground : colors.textPrimary} />
      </View>
    </Pressable>
  );
  const actions = <>
    {!failed && button(RotateCw, t('files.preview.htmlReload'), snapshot.retry)}
    {button(X, t('plugins.returnToPlugin'), onClose)}
  </>;
  return <NativePreviewModal visible animationType="slide" onRequestClose={onClose}
    supportedOrientations={['portrait', 'landscape-left', 'landscape-right']}>
    <View style={[styles.fill, { backgroundColor: colors.surface }, !immersive && {
      paddingTop: insets.top, paddingBottom: insets.bottom, paddingLeft: insets.left, paddingRight: insets.right,
    }]}>
      {!immersive && <View style={styles.header}>
        <Text style={[styles.heading, { color: colors.textPrimary }]} numberOfLines={1}>{intent.ghostName}</Text>
        {actions}
      </View>}
      {failed ? <View style={styles.error}>
        <Text style={[styles.message, { color: colors.textPrimary }]}>{t('plugins.previewFailed')}</Text>
        {!!failure && <Text numberOfLines={1} style={{ color: colors.textSecondary }}>{failure}</Text>}
        <MainWindowActionButton action={{ label: t('files.preview.htmlReload'), onPress: snapshot.retry }} />
      </View> : <View style={styles.fill} onTouchStart={immersive && ready && !compact && !screenReader
        ? () => setMenu('collapsed') : undefined}>
        <HtmlSnapshotReader preview={snapshot.preview}
          onError={() => setFailure(old => old ?? '')} onReady={() => { snapshot.onReady(); setReady(true); }}
          viewportInsets={immersive ? insets : undefined} onNavigationStateChange={snapshot.onNavigationStateChange}
          loading={<HtmlPreviewLoading title={title} poster={poster} progress={snapshot.progress} />} />
      </View>}
      {missing && !failed && <View style={[styles.notice, {
        bottom: insets.bottom + spacing.sm, left: insets.left + spacing.md, right: insets.right + spacing.md,
        backgroundColor: colors.surfaceElevated, borderColor: colors.border,
      }]}>
        <Text style={[styles.warning, { color: colors.errorText }]} numberOfLines={3}>{t('plugins.previewFailed') + '\n' + missing}</Text>
        {button(RotateCw, t('files.preview.htmlReload'), snapshot.retry)}
        {button(X, t('files.preview.done'), () => setMissing(undefined))}
      </View>}
      {immersive && <View style={[styles.controls, {
        top: ready && !failed ? '32%' : insets.top + spacing.xs,
        right: insets.right + (compact ? 0 : spacing.sm),
      }, !compact && { backgroundColor: colors.surfaceElevated, borderColor: colors.borderTranslucent, borderWidth: StyleSheet.hairlineWidth }]}>
        {compact ? button(EllipsisVertical, t('files.preview.browserMore'), () => setMenu('expanded')) : actions}
      </View>}
      {cover}
    </View>
  </NativePreviewModal>;
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  notice: { position: 'absolute', flexDirection: 'row', alignItems: 'center', padding: spacing.sm,
    borderRadius: radius.container, borderWidth: StyleSheet.hairlineWidth },
  warning: { flex: 1, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  controls: { position: 'absolute', flexDirection: 'row', borderRadius: radius.pill },
  header: { flexDirection: 'row', alignItems: 'center', paddingLeft: spacing.lg, paddingRight: spacing.sm },
  heading: { flex: 1, fontSize: typeScale.body, lineHeight: lineHeight.body },
  handle: { alignItems: 'flex-end' },
  tab: { height: HTML_BROWSER_CONTROL_SIZE, width: spacing.xl, borderTopLeftRadius: radius.pill,
    borderBottomLeftRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  button: { height: HTML_BROWSER_CONTROL_SIZE, width: HTML_BROWSER_CONTROL_SIZE, borderRadius: radius.pill,
    alignItems: 'center', justifyContent: 'center' },
  error: { flex: 1, padding: spacing.xl, alignItems: 'center', justifyContent: 'center', gap: spacing.md },
  message: { fontSize: typeScale.body, lineHeight: lineHeight.body, textAlign: 'center' },
});
