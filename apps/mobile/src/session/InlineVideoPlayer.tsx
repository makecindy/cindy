import { useCallback, useContext, useLayoutEffect, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Platform, Pressable, StyleSheet, View } from 'react-native';
import { useIsFocused } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Maximize2, Play } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { useTheme } from '@/theme';
import { iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { VideoDownloadButton } from './VideoDownloadButton';
import { NativeVideoPlayer, type SlowVideoStart } from './NativeVideoPlayer';
import { ChatMediaTint } from './ChatMediaTint';
import { InlinePreviewCovered, FullscreenVideoRow, PinFullscreenVideo, useMessageHistoryActive } from './messageHistoryActivity';
import { isDirectPreviewableMediaUrl, type ResolveRemoteMediaFn } from './remoteMedia';
import { startMessageMediaOpen, type MessageImageOpen } from './messageImageOpen';
import { VideoPrefetchDeferred } from './videoPrefetch';
import { videoCompatForPlatform } from './videoCompat';

export function InlineVideoPlayer({ url, label, width, visible, resolve, onOpen }: {
  url: string;
  label: string;
  width: number;
  visible: boolean;
  resolve?: ResolveRemoteMediaFn;
  onOpen?: () => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const focused = useIsFocused();
  const historyActive = useMessageHistoryActive();
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const [mimeType, setMimeType] = useState<string | undefined>();
  const [source, setSource] = useState<string | null>(null);
  const [videoSize, setVideoSize] = useState<{ width: number; height: number } | null>(null);
  const [preview, setPreview] = useState(false);
  const [startAt, setStartAt] = useState(0);
  const original = useRef(false);
  const [started, setStarted] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [deferred, setDeferred] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const smaller = useRef<{ controller: AbortController; slow: SlowVideoStart } | null>(null);
  const promote = useRef<(() => void) | undefined>(undefined);
  const timing = useRef<MessageImageOpen | undefined>(undefined);
  const streaming = useRef(false);
  const currentSource = useRef(source);
  currentSource.current = source;
  const releaseSource = useRef<(() => void) | undefined>(undefined);
  const row = useContext(FullscreenVideoRow);
  const pin = useContext(PinFullscreenVideo);
  const [fullscreen, setFullscreen] = useState(false);
  const covered = useContext(InlinePreviewCovered);
  const active = (visible || fullscreen) && focused && historyActive && foreground;
  useLayoutEffect(() => {
    if (fullscreen && row && source) return pin?.(row);
  }, [fullscreen, pin, row, source]);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => setForeground(state === 'active'));
    return () => { subscription.remove(); pending.current?.abort(); smaller.current?.controller.abort(); timing.current?.record('left'); releaseSource.current?.(); };
  }, []);
  useEffect(() => {
    if (!active || (covered && !source)) {
      pending.current?.abort(); pending.current = null; setLoading(false);
      smaller.current?.controller.abort();
      if (!source || started || streaming.current) timing.current?.record('left');
      if (!source && !original.current) setStarted(false);
      if (streaming.current && !started) {
        releaseSource.current?.();
        releaseSource.current = undefined;
        streaming.current = false;
        setSource(null);
      }
    }
  }, [active, covered, source, started]);

  const prepare = useCallback(async (front = false) => {
    if (pending.current) return;
    const controller = new AbortController();
    const open = startMessageMediaOpen('video', !front);
    timing.current = open;
    open.request();
    promote.current = undefined;
    pending.current = controller;
    setLoading(true);
    try {
      let next = url;
      let adapted = false;
      let nextMime: string | undefined;
      let protectLocalFile: (() => () => void) | undefined;
      if (!isDirectPreviewableMediaUrl(url)) {
        if (!resolve) throw new Error('No media resolver');
        let platform = '';
        try {
          platform = Platform.OS;
        } catch {
          platform = '';
        }
        const videoCompat = videoCompatForPlatform(url, platform) ?? videoCompatForPlatform(label, platform);
        const media = await resolve(
          { kind: 'video', url, previewable: false, ...(videoCompat ? { videoCompat }
            : platform === 'ios' && !original.current ? { adaptivePlayback: true } : {}) },
          { front, prefetch: !front, signal: controller.signal, imageOpen: open,
            onQueued: moveToFront => { if (!controller.signal.aborted) promote.current = moveToFront; } },
        );
        if (controller.signal.aborted) { media.closeUnusedStream?.(); return; }
        if (!media.previewable || !media.mimeType.startsWith('video/')) {
          media.closeUnusedStream?.();
          throw new Error('Not video');
        }
        adapted = !!media.playbackPreview;
        streaming.current = !!media.isAvailable;
        next = media.url;
        nextMime = media.mimeType;
        protectLocalFile = media.protectLocalFile;
      }
      if (!controller.signal.aborted) {
        releaseSource.current?.();
        releaseSource.current = protectLocalFile?.();
        open.ready();
        setPreview(adapted);
        setMimeType(nextMime);
        setSource(next);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof VideoPrefetchDeferred && !front) {
        open.record('left');
        setDeferred(true);
      } else {
        open.record('failed');
        setFailed(true);
      }
    } finally {
      if (pending.current === controller) { promote.current = undefined; pending.current = null; setLoading(false); }
    }
  }, [label, resolve, url]);
  const switchToOriginal = () => {
    if (original.current || pending.current) return;
    original.current = true;
    smaller.current?.controller.abort();
    setFullscreen(false);
    timing.current?.record('left');
    releaseSource.current?.();
    releaseSource.current = undefined;
    streaming.current = false;
    setSource(null);
    setStartAt(0);
    setPreview(false);
    if (active && !covered) void prepare(started);
  };
  const requestSmallerVideo = (slow: SlowVideoStart) => {
    if (!resolve || !source || preview || original.current || Platform.OS !== 'ios'
      || videoCompatForPlatform(url, 'ios') || videoCompatForPlatform(label, 'ios')) return;
    const inFlight = smaller.current;
    if (inFlight && !inFlight.controller.signal.aborted) {
      inFlight.slow = slow;
      return;
    }
    const flight = { controller: new AbortController(), slow };
    smaller.current = flight;
    return resolve({ kind: 'video', url, previewable: false, adaptivePlayback: 'stalled' }, { front: true, signal: flight.controller.signal })
      .then(media => {
        const current = smaller.current === flight ? flight.slow : slow;
        if (flight.controller.signal.aborted || currentSource.current !== source || !media.playbackPreview || !media.previewable || !current.needed()) {
          media.closeUnusedStream?.();
          if (media.playbackPreview && smaller.current === flight) smaller.current = null;
          return;
        }
        releaseSource.current?.();
        releaseSource.current = media.protectLocalFile?.();
        setStartAt(current.startAt());
        streaming.current = !!media.isAvailable;
        setPreview(true);
        setMimeType(media.mimeType);
        setSource(media.url);
      })
      .catch(() => undefined);
  };
  const resolveOriginal = useCallback(async (signal: AbortSignal) => {
    if (!resolve) throw new Error('REMOTE_MEDIA_UNAVAILABLE');
    const file = await resolve({ kind: 'video', url, previewable: false }, { signal, front: true });
    if (signal.aborted || file.playbackPreview || !file.previewable || !file.mimeType.startsWith('video/')) {
      file.closeUnusedStream?.();
      throw new Error('REMOTE_MEDIA_UNAVAILABLE');
    }
    return { url: file.url, release: file.protectLocalFile?.() };
  }, [resolve, url]);
  const canPreparePreview = isDirectPreviewableMediaUrl(url) || /^(?:cindy-(?:remote-)?media|xdt-video):\/\//i.test(url);
  useEffect(() => {
    if (deferred && !started) return;
    if (active && !covered && (canPreparePreview || (original.current && started)) && !source && !failed) void prepare(started);
  }, [active, covered, canPreparePreview, source, failed, prepare, started, deferred]);
  const ratio = videoSize ? videoSize.width / videoSize.height : 16 / 9;
  const previewWidth = Math.min(width, 480);
  const height = Math.min(previewWidth / ratio, previewWidth * 4 / 3);
  const frame = { width: Math.min(previewWidth, height * ratio), height, borderRadius: radius.container, overflow: 'hidden' as const };
  return <View style={{ alignSelf: 'flex-start' }}>
    <View style={[frame, { backgroundColor: colors.surface }]}>
    {source ? <View pointerEvents={started ? 'auto' : 'none'} accessibilityElementsHidden={!started}
      importantForAccessibility={started ? 'auto' : 'no-hide-descendants'}>
      <NativeVideoPlayer key={source} url={source} visible={active && !covered} autoPlay={started} startAt={startAt} nativeControls={started}
        onFullscreenChange={setFullscreen} onSlowStart={requestSmallerVideo} timing={timing.current} onVideoSize={setVideoSize}
        style={[frame, { flex: 0, backgroundColor: colors.surface }]} testID="message.inlineVideo"
        onError={() => {
          setFullscreen(false);
          timing.current?.record('failed');
          if (preview) { switchToOriginal(); return; }
          releaseSource.current?.();
          releaseSource.current = undefined;
          setSource(null);
          setFailed(true);
        }} />
    </View> : null}
    {source && !started ? <ChatMediaTint /> : null}
    {!started || !source ? <Pressable accessibilityRole="button"
      accessibilityLabel={`${t('message.richAnswer.playVideo')} ${label}`}
      testID="message.inlineVideoPlay" onPress={() => {
        if (failed) { onOpen?.(); return; }
        setStarted(true);
        if (pending.current || source) {
          timing.current?.record('tap');
          promote.current?.();
        } else void prepare(true);
      }} style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center', gap: spacing.sm }]}>
      <View style={{ width: 56, height: 56, borderRadius: radius.pill, backgroundColor: colors.mediaPlayBackground, alignItems: 'center', justifyContent: 'center' }}>
        <Play size={iconSize.lg} strokeWidth={iconStroke.regular} color={colors.mediaPlayForeground} fill={colors.mediaPlayForeground} />
      </View>
      {!source ? <View style={{ alignItems: 'center', gap: spacing.sm }}>
        {loading ? <ActivityIndicator color={colors.textSecondary} /> : null}
        <Text style={{ color: colors.textSecondary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall }}>
          {t(loading ? 'message.renderer.loading' : 'message.richAnswer.playVideo')}
        </Text>
      </View> : null}
    </Pressable> : null}
    </View>
    {source || onOpen ? (
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', maxWidth: previewWidth }}>
        {onOpen ? (
          <Pressable accessibilityRole="button" accessibilityLabel={t('message.attachmentPreview.open')}
            onPress={onOpen} testID="message.inlineVideoPreview"
            style={({ pressed }) => ({ minHeight: 44, paddingHorizontal: spacing.md, flexDirection: 'row', alignItems: 'center',
              justifyContent: 'center', gap: spacing.sm, borderRadius: radius.pill, backgroundColor: pressed ? colors.surfaceChip : undefined })}>
            <Maximize2 size={iconSize.action} strokeWidth={iconStroke.regular} color={colors.textPrimary} />
            <Text style={{ fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, color: colors.textPrimary }}>
              {t('message.attachmentPreview.open')}
            </Text>
          </Pressable>
        ) : null}
        {source && preview ? <Pressable accessibilityRole="button" disabled={!active} onPress={switchToOriginal}
          testID="message.originalQuality" style={({ pressed }) => ({ minHeight: 44, justifyContent: 'center',
            alignItems: 'center', paddingHorizontal: spacing.md, borderRadius: radius.pill, backgroundColor: pressed ? colors.surfaceChip : undefined })}>
          <Text style={{ color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall }}>
            {t('message.richAnswer.switchToOriginalVideo')}
          </Text>
        </Pressable> : null}
        {source ? <VideoDownloadButton source={source} mimeType={mimeType} active={active}
          resolveOriginal={preview ? resolveOriginal : undefined} /> : null}
      </View>
    ) : null}
  </View>;
}
