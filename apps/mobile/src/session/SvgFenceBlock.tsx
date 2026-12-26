import { memo, useMemo, useState, type ReactNode } from 'react';
import { Alert, Modal, Platform, Pressable, StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { useWebViewLifetime } from './useWebViewLifetime';
import { Copy, Download, Grid2x2, Moon, Scan, Sun } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import type { RichNode } from '@cindy/maker-shared/rich-answer';
import { formatSvgBytes, svgSourceInfo, svgToRichVector } from '@cindy/maker-shared/svg-to-rich-vector';
import { Text } from '@/components/AppText';
import { darkColors, lightColors, radius, spacing, textStyles, useTheme } from '@/theme';
import { writeClipboardText } from './messageActions';
import { useNativeSheetPresentation } from './nativeModalPresentation';
import { PreviewFooter, PreviewHeader, PreviewIconButton } from './PreviewChrome';
import { AnswerVector, richPalette } from './RichAnswer';
import { svgOriginalHtml, type SvgOriginalBackdrop, type SvgOriginalSize } from './svgOriginalHtml';

const BACKDROPS: readonly SvgOriginalBackdrop[] = ['light', 'dark', 'checker'];

export const SvgFenceBlock = memo(function SvgFenceBlock({
  text,
  source,
  renderSource,
  interactive = true,
}: {
  text: string;
  source?: ReactNode;
  renderSource?: (text: string) => ReactNode;
  interactive?: boolean;
}) {
  const { t } = useTranslation();
  const { colors, mode } = useTheme();
  const palette = useMemo(() => richPalette(colors), [colors]);
  const result = useMemo(() => svgToRichVector(text, { colorScheme: mode }), [text, mode]);
  const info = useMemo(() => svgSourceInfo(text), [text]);
  const [showSource, setShowSource] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const node = useMemo<RichNode | null>(
    () =>
      result.ok
        ? { id: 'svg-fence', kind: 'svg', props: { viewBox: result.viewBox, shapes: result.shapes, alt: result.alt }, children: [] }
        : null,
    [result],
  );
  const drawn = node != null && !showSource;
  const canvas = result.ok && !result.themed && mode === 'dark' ? lightColors.surfaceElevated : undefined;
  const intrinsicWidth = info.width ?? (result.ok ? Number(result.viewBox.split(' ')[2]) : 0);
  const maxWidth = intrinsicWidth > 0 ? Math.max(intrinsicWidth, 64) : undefined;

  const copy = async () => {
    try {
      await writeClipboardText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      Alert.alert(t('message.svg.copyFailed'));
    }
  };

  const action = (label: string, onPress: () => void, testID: string) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      onPress={onPress}
      style={styles.action}
      testID={testID}
    >
      <Text style={[textStyles.caption, { color: colors.textSecondary }]}>{label}</Text>
    </Pressable>
  );

  return (
    <View testID="message.svgBlock">
      {drawn ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={result.ok ? result.alt ?? t('message.svg.viewOriginal') : undefined}
          disabled={!interactive}
          onPress={() => setViewerOpen(true)}
          style={[styles.frame, { borderColor: colors.border }]}
          testID="message.svgDrawing"
        >
          {canvas ? (
            <View
              style={[
                styles.canvas,
                { backgroundColor: canvas, borderColor: colors.border },
                maxWidth ? { maxWidth: maxWidth + spacing.sm * 2 } : null,
              ]}
              testID="message.svgCanvas"
            >
              <AnswerVector node={node} palette={palette} rawColors style={{ width: '100%', maxHeight: 480 }} />
            </View>
          ) : (
            <AnswerVector
              node={node}
              palette={palette}
              rawColors
              style={{ width: '100%', maxWidth, maxHeight: 480, alignSelf: 'center' }}
            />
          )}
        </Pressable>
      ) : (
        renderSource ? renderSource(text) : source
      )}
      {!result.ok ? (
        <Text style={[textStyles.caption, styles.note, { color: colors.textTertiary }]} testID="message.svgUnsupported">
          {t('message.svg.unsupported')}
        </Text>
      ) : drawn && result.lossy ? (
        <Pressable accessibilityRole="button" disabled={!interactive} onPress={() => setViewerOpen(true)} testID="message.svgLossy">
          <Text style={[textStyles.caption, styles.note, { color: colors.textTertiary }]}>{t('message.svg.lossyHint')}</Text>
        </Pressable>
      ) : null}
      {interactive ? (
        <View style={styles.actions}>
          {node != null
            ? action(showSource ? t('message.svg.viewImage') : t('message.svg.viewSource'), () => setShowSource((v) => !v), 'message.svgToggle')
            : null}
          {drawn ? action(copied ? t('message.svg.copied') : t('message.svg.copy'), () => void copy(), 'message.svgCopy') : null}
          {action(t('message.svg.viewOriginal'), () => setViewerOpen(true), 'message.svgViewOriginal')}
        </View>
      ) : null}
      {viewerOpen ? (
        <SvgOriginalViewer
          text={text}
          title={result.ok ? result.alt : undefined}
          onClose={() => setViewerOpen(false)}
        />
      ) : null}
    </View>
  );
});

function SvgOriginalViewer({ text, title, onClose }: { text: string; title?: string; onClose: () => void }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const presentation = useNativeSheetPresentation({
    kind: 'sheet-modal',
    name: 'svg-original-viewer',
    visible: true,
    awaitDismiss: Platform.OS === 'ios',
  });
  const [backdrop, setBackdrop] = useState<SvgOriginalBackdrop>('light');
  const [size, setSize] = useState<SvgOriginalSize>('fit');
  const [copied, setCopied] = useState(false);
  const [recoveryCount, setRecoveryCount] = useState(0);
  const info = useMemo(() => svgSourceInfo(text), [text]);
  const html = useMemo(
    () =>
      svgOriginalHtml({
        source: text,
        backdrop,
        size,
        width: info.width,
        height: info.height,
        colors: { light: lightColors.surface, dark: darkColors.surface, checker: lightColors.border },
      }),
    [text, backdrop, size, info.width, info.height],
  );
  const renderer = useWebViewLifetime(html, recoveryCount);
  const recoverRenderer = () => {
    if (!renderer.finish()) return;
    if (recoveryCount === 0) setRecoveryCount(1);
    else onClose();
  };
  const backdropLabel = t(
    backdrop === 'light' ? 'message.svg.backgroundLight' : backdrop === 'dark' ? 'message.svg.backgroundDark' : 'message.svg.backgroundChecker',
  );
  const detail = [info.width && info.height ? `${info.width} × ${info.height}` : null, formatSvgBytes(info.bytes)]
    .filter(Boolean)
    .join(' · ');

  const copy = async () => {
    try {
      await writeClipboardText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      Alert.alert(t('message.svg.copyFailed'));
    }
  };
  const download = async () => {
    try {
      const { Directory, File, Paths } = await import('expo-file-system');
      const directory = new Directory(Paths.cache, 'svg-original');
      directory.create({ intermediates: true, idempotent: true });
      const file = new File(directory, `${(title || 'image').replace(/[^\w一-鿿-]+/g, '-').slice(0, 40) || 'image'}.svg`);
      if (file.exists) file.delete();
      file.create();
      file.write(text);
      const sharing = await import('expo-sharing');
      await sharing.shareAsync(file.uri, { mimeType: 'image/svg+xml', UTI: 'public.svg-image' });
    } catch {
      Alert.alert(t('message.svg.downloadFailed'));
    }
  };

  return (
    <Modal
      visible
      animationType="fade"
      presentationStyle="fullScreen"
      onRequestClose={onClose}
      onShow={presentation.markShown}
      onDismiss={Platform.OS === 'ios' ? presentation.markDismissed : undefined}
      statusBarTranslucent
    >
      <View style={[styles.viewer, { backgroundColor: colors.surface }]} testID="message.svgOriginalViewer">
        <WebView
          key={`${backdrop}:${size}:${recoveryCount}`}
          source={{ html }}
          originWhitelist={['about:*']}
          onShouldStartLoadWithRequest={(request) => request.url === 'about:blank'}
          onRenderProcessGone={recoverRenderer}
          onContentProcessDidTerminate={recoverRenderer}
          javaScriptEnabled={false}
          allowFileAccess={false}
          allowUniversalAccessFromFileURLs={false}
          javaScriptCanOpenWindowsAutomatically={false}
          setSupportMultipleWindows={false}
          setBuiltInZoomControls
          setDisplayZoomControls={false}
          style={styles.fill}
          testID="message.svgOriginalWebView"
        />
        <PreviewHeader name={title || 'SVG'} detail={detail} onClose={onClose} />
        <PreviewFooter>
          <PreviewIconButton
            icon={backdrop === 'dark' ? Moon : backdrop === 'checker' ? Grid2x2 : Sun}
            systemImage={backdrop === 'dark' ? 'moon' : backdrop === 'checker' ? 'checkerboard.rectangle' : 'sun.max'}
            label={`${t('message.svg.background')}: ${backdropLabel}`}
            title={backdropLabel}
            onPress={() => setBackdrop(BACKDROPS[(BACKDROPS.indexOf(backdrop) + 1) % BACKDROPS.length])}
            testID="message.svgBackdrop"
          />
          <PreviewIconButton
            icon={Scan}
            systemImage="viewfinder"
            label={size === 'fit' ? t('message.svg.actualSize') : t('message.svg.fit')}
            title={size === 'fit' ? t('message.svg.fit') : t('message.svg.actualSize')}
            onPress={() => setSize(size === 'fit' ? 'actual' : 'fit')}
            testID="message.svgSize"
          />
          <PreviewIconButton
            icon={Copy}
            systemImage="doc.on.doc"
            label={copied ? t('message.svg.copied') : t('message.svg.copy')}
            onPress={() => void copy()}
            testID="message.svgOriginalCopy"
          />
          <PreviewIconButton
            icon={Download}
            systemImage="square.and.arrow.down"
            label={t('message.svg.download')}
            onPress={() => void download()}
            testID="message.svgDownload"
          />
        </PreviewFooter>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  frame: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container,
    padding: spacing.md,
    overflow: 'hidden',
  },
  canvas: {
    width: '100%',
    alignSelf: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container,
    padding: spacing.sm,
  },
  note: { marginTop: spacing.xs },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md, marginTop: spacing.xs },
  action: { minHeight: 32, justifyContent: 'center' },
  viewer: { flex: 1 },
  fill: { flex: 1 },
});
