import { Image } from 'expo-image';
import { ImageIcon, X } from 'lucide-react-native';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FlatList, Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/AppText';
import { ErrorNotice, ErrorNoticeAction } from '@/components/ErrorNotice';
import { formatShortDateTime } from '@/i18n/dateFormatters';
import { iconSize, iconStroke, radius, spacing, textStyles, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { FileBrowserSegmentedControl } from './FileBrowserSegmentedControl';
import type { MessageImageComparisonCandidate, MobileMessageGalleryImage } from './messageGallery';
import { PreviewGlassGroup, PreviewIconButton, PreviewLoadingPill } from './PreviewChrome';
import { mediaLoadFailureKey, type MobileResolvedRemoteMedia, type ResolveRemoteMediaFn } from './remoteMedia';

type Side = 'before' | 'after';

interface ImagePairProps {
  origin: MobileMessageGalleryImage;
  loadedOrigin?: MobileResolvedRemoteMedia;
  candidates: readonly MessageImageComparisonCandidate[];
  resolveOrigin?: ResolveRemoteMediaFn;
  resolveCandidate?: ResolveRemoteMediaFn;
  onClose(): void;
}

export function MessageImageComparison({ origin, loadedOrigin, candidates, resolveOrigin, resolveCandidate, onClose }: ImagePairProps) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const styles = useThemedStyles(makeStyles);
  const [after, setAfter] = useState<MessageImageComparisonCandidate | null>(null);
  const [side, setSide] = useState<Side>('after');
  const title = t(after ? 'message.lightbox.comparisonTitle' : 'message.lightbox.compareAnother');
  const close = t(after ? 'message.lightbox.exitComparison' : 'message.lightbox.cancel');

  return (
    <View accessibilityViewIsModal testID="message.imageComparison" style={[styles.overlay, {
      paddingTop: insets.top,
      paddingBottom: insets.bottom,
      paddingLeft: insets.left + spacing.lg,
      paddingRight: insets.right + spacing.lg,
    }]}>
      <View style={styles.header}>
        <PreviewGlassGroup>
          <PreviewIconButton icon={X} systemImage="xmark" label={close} onPress={onClose}
            testID="message.imageComparison.close" />
        </PreviewGlassGroup>
        <Text accessibilityRole="header" numberOfLines={1} style={styles.title}>{title}</Text>
      </View>
      {after ? (
        <>
          <FileBrowserSegmentedControl<Side>
            accessibilityLabel={title}
            fullTouchTargets
            options={[
              { value: 'before', label: t('message.lightbox.comparisonBefore'), testID: 'message.imageComparison.before' },
              { value: 'after', label: t('message.lightbox.comparisonAfter'), testID: 'message.imageComparison.after' },
            ]}
            testID="message.imageComparison.tabs"
            value={side}
            onChange={setSide}
          />
          <View style={styles.stage} testID="message.imageComparison.stage">
            <ComparisonImage image={origin} initialMedia={loadedOrigin} active={side === 'before'}
              side="before" resolve={resolveOrigin} />
            <ComparisonImage image={after} active={side === 'after'} side="after" resolve={resolveCandidate} />
          </View>
        </>
      ) : (
        <FlatList data={candidates} keyExtractor={(image) => image.key} testID="message.imageComparison.picker"
          renderItem={({ item }) => <CandidateRow image={item} resolve={resolveCandidate} onSelect={setAfter} />}
          ListEmptyComponent={<Text style={styles.empty}>{t('message.lightbox.noComparisonImages')}</Text>}
        />
      )}
    </View>
  );
}

function CandidateRow({ image, resolve, onSelect }: {
  image: MessageImageComparisonCandidate;
  resolve?: ResolveRemoteMediaFn;
  onSelect(image: MessageImageComparisonCandidate): void;
}) {
  const { i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { media } = image.payload;
  const webUrl = /^https?:\/\//.test(media.url);
  const localPreview = image.previewUri ?? (media.previewable && !webUrl ? media.url : null);
  const [cachedThumb, setCachedThumb] = useState<string | null>(null);
  const [failedThumbnail, setFailedThumbnail] = useState<string | null>(null);
  useEffect(() => {
    if (localPreview) return;
    const request = new AbortController();
    const cached = async () => {
      if (media.previewable) {
        if (!webUrl) return null;
        const path = await Image.getCachePathAsync(media.cacheKey ?? media.url);
        return path ? (path.startsWith('/') ? `file://${path}` : path) : null;
      }
      const thumb = await resolve?.({ kind: 'image', url: media.url, previewable: false, thumbnail: true },
        { cachedOnly: true, signal: request.signal });
      return thumb?.previewable && !/^https?:\/\//.test(thumb.url) ? thumb.url : null;
    };
    void cached()
      .then((thumb) => {
        if (!request.signal.aborted) setCachedThumb(thumb);
      }).catch(() => undefined);
    return () => request.abort();
  }, [localPreview, media.cacheKey, media.previewable, media.url, resolve, webUrl]);

  const thumbnail = localPreview ?? cachedThumb;
  const timestamp = Date.parse(image.createdAt);
  const time = Number.isFinite(timestamp) ? formatShortDateTime(timestamp, i18n?.language || 'en') : null;
  return (
    <Pressable accessibilityRole="button" onPress={() => onSelect(image)}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
      testID="message.imageComparison.candidate">
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.thumbnail}>
        {thumbnail && thumbnail !== failedThumbnail ? <Image source={{ uri: thumbnail }} contentFit="contain"
          autoplay={false} cachePolicy="none" onError={() => setFailedThumbnail(thumbnail)}
          style={StyleSheet.absoluteFill} />
          : <ImageIcon size={iconSize.action} color={colors.textSecondary} strokeWidth={iconStroke.regular} />}
      </View>
      <View style={styles.rowText}>
        <Text numberOfLines={1} ellipsizeMode="middle" style={styles.fileName}>{image.title}</Text>
        {time ? <Text numberOfLines={1} style={styles.meta}>{time}</Text> : null}
      </View>
    </Pressable>
  );
}

interface ComparisonImageProps {
  image: MobileMessageGalleryImage;
  initialMedia?: MobileResolvedRemoteMedia;
  side: Side;
  active: boolean;
  resolve?: ResolveRemoteMediaFn;
}

function ComparisonImage(props: ComparisonImageProps) {
  const [attempt, setAttempt] = useState(0);
  return <ComparisonImageAttempt key={attempt} {...props} retrying={attempt > 0}
    onRetry={() => setAttempt((value) => value + 1)} />;
}

type ComparisonImageState =
  | { kind: 'loading' }
  | { kind: 'ready'; resolved: MobileResolvedRemoteMedia }
  | { kind: 'failed'; reason: ReturnType<typeof mediaLoadFailureKey> };

function ComparisonImageAttempt({ image, initialMedia, side, active, resolve, retrying, onRetry }: ComparisonImageProps & {
  retrying: boolean;
  onRetry(): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { media } = image.payload;
  const useInitialMedia = !!initialMedia && !retrying;
  const resolveRef = useRef(resolve);
  resolveRef.current = resolve;
  const [state, setState] = useState<ComparisonImageState>(() => useInitialMedia
    ? { kind: 'ready', resolved: initialMedia } : { kind: 'loading' });
  const [decoded, setDecoded] = useState(false);
  const [decodeFailed, setDecodeFailed] = useState(false);
  useEffect(() => {
    if (!media.previewable && !useInitialMedia) {
      const load = resolveRef.current;
      if (!load) {
        setState({ kind: 'failed', reason: 'message.lightbox.loadFailed' });
        return;
      }
      const request = new AbortController();
      void load({ kind: 'image', url: media.url, previewable: false },
        { front: true, forceRefresh: retrying, signal: request.signal })
        .then((resolved) => {
          if (request.signal.aborted) return;
          setState(resolved.previewable && resolved.url
            ? { kind: 'ready', resolved }
            : { kind: 'failed', reason: 'message.lightbox.loadFailed' });
        }).catch((error: unknown) => {
          if (!request.signal.aborted) setState({ kind: 'failed', reason: mediaLoadFailureKey(error) });
        });
      return () => request.abort();
    }
  }, [media.previewable, media.url, retrying, useInitialMedia]);

  const resolved = state.kind === 'ready' ? state.resolved : null;
  useEffect(() => resolved?.protectLocalFile?.(), [resolved]);
  const uri = !decodeFailed ? (media.previewable ? media.url : resolved?.url) : undefined;
  const failure = decodeFailed ? 'message.lightbox.loadFailed' : state.kind === 'failed' ? state.reason : null;
  return (
    <View accessibilityElementsHidden={!active} importantForAccessibility={active ? 'auto' : 'no-hide-descendants'}
      pointerEvents={active ? 'auto' : 'none'} testID={`message.imageComparison.stage.${side}`}
      style={[StyleSheet.absoluteFill, styles.picture, !active && styles.inactive]}>
      {uri ? <Image source={{ uri }} contentFit="contain" autoplay={active}
        cachePolicy={retrying && media.previewable ? 'none' : 'disk'}
        accessibilityLabel={image.title} testID={`message.imageComparison.image.${side}`}
        recyclingKey={image.key} style={StyleSheet.absoluteFill}
        onLoad={() => setDecoded(true)} onError={() => setDecodeFailed(true)} /> : null}
      {active && failure ? <ErrorNotice message={t(failure)}
        testID="message.imageComparison.error"
        actions={<ErrorNoticeAction label={t('message.lightbox.retry')} onPress={onRetry}
          testID="message.imageComparison.retry" />} /> : null}
      {active && !failure && !decoded ? <PreviewLoadingPill label={t('message.lightbox.loadingOriginal')} /> : null}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  overlay: { ...StyleSheet.absoluteFill, backgroundColor: colors.surface, gap: spacing.sm },
  header: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.sm },
  title: { ...textStyles.subtitle, color: colors.textPrimary, flex: 1 },
  stage: { flex: 1, minHeight: 0, overflow: 'hidden' },
  picture: { alignItems: 'center', justifyContent: 'center' },
  inactive: { opacity: 0 },
  row: {
    minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border,
    paddingVertical: spacing.sm,
  },
  pressed: { backgroundColor: colors.surfaceChip },
  rowText: { flex: 1, gap: spacing.xs },
  fileName: { ...textStyles.body, color: colors.textPrimary },
  meta: { ...textStyles.caption, color: colors.textSecondary },
  empty: { ...textStyles.bodySmall, color: colors.textSecondary, paddingVertical: spacing.md },
  thumbnail: {
    width: 48, height: 48, alignItems: 'center', justifyContent: 'center',
    borderRadius: radius.control, overflow: 'hidden', backgroundColor: colors.surfaceElevated,
  },
});
