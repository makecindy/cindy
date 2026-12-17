import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Platform, Pressable, StyleSheet, View, type ViewInstance } from 'react-native';
import { useIsFocused } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Play } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { useTheme } from '@/theme';
import { iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { VideoDownloadButton } from './VideoDownloadButton';
import { NativeVideoPlayer } from './NativeVideoPlayer';
import { ChatMediaTint } from './ChatMediaTint';
import { useMessageHistoryActive } from './messageHistoryActivity';
import type { MessageListVisibility } from './messageListVisibility';
import { isDirectPreviewableMediaUrl, type ResolveRemoteMediaFn } from './remoteMedia';
import { startMessageMediaOpen, type MessageImageOpen } from './messageImageOpen';
import { videoCompatForPlatform } from './videoCompat';

export function InlineVideoPlayer({ url, label, width, visible, list, resolve, onOpen }: {
  url: string;
  label: string;
  width: number;
  visible: boolean;
  list?: MessageListVisibility;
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
  const [started, setStarted] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const promote = useRef<(() => void) | undefined>(undefined);
  const timing = useRef<MessageImageOpen | undefined>(undefined);
  const streaming = useRef(false);
  const releaseSource = useRef<(() => void) | undefined>(undefined);
  const container = useRef<ViewInstance>(null);
  const [inViewport, setInViewport] = useState(false);
  const interactive = focused && historyActive && foreground;
  const measure = useCallback(() => {
    const bounds = container.current?.getBoundingClientRect?.();
    const frame = list?.viewport?.();
    const intersects = bounds && frame
      ? bounds.height > 0 && frame.bottom > frame.top && bounds.bottom > frame.top && bounds.top < frame.bottom
      : visible;
    setInViewport(intersects);
    return intersects;
  }, [list, visible]);
  const canPreparePreview = isDirectPreviewableMediaUrl(url) || /^(?:cindy-(?:remote-)?media|xdt-video):\/\//i.test(url);
  const track = interactive && list !== undefined && ((visible && canPreparePreview) || started || source !== null);
  useLayoutEffect(() => {
    if (!track || !list) { setInViewport(false); return; }
    measure();
    return list.onViewportChange(measure);
  }, [list, measure, track]);
  const active = interactive && (list ? inViewport : visible);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => setForeground(state === 'active'));
    return () => { subscription.remove(); pending.current?.abort(); timing.current?.record('left'); releaseSource.current?.(); };
  }, []);
  useEffect(() => {
    if (!active) {
      pending.current?.abort(); pending.current = null; setLoading(false);
      if (!source || started || streaming.current) timing.current?.record('left');
      if (!source) setStarted(false);
      if (streaming.current && !started) {
        releaseSource.current?.();
        releaseSource.current = undefined;
        streaming.current = false;
        setSource(null);
      }
    }
  }, [active, source, started]);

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
          { kind: 'video', url, previewable: false, ...(videoCompat ? { videoCompat } : {}) },
          { front, prefetch: !front, signal: controller.signal, imageOpen: open,
            onQueued: moveToFront => { if (!controller.signal.aborted) promote.current = moveToFront; } },
        );
        if (controller.signal.aborted) return;
        streaming.current = !!media.isAvailable;
        if (!media.previewable || !media.mimeType.startsWith('video/')) throw new Error('Not video');
        next = media.url;
        nextMime = media.mimeType;
        protectLocalFile = media.protectLocalFile;
      }
      if (!controller.signal.aborted) {
        releaseSource.current?.();
        releaseSource.current = protectLocalFile?.();
        open.ready();
        setMimeType(nextMime);
        setSource(next);
      }
    } catch {
      if (!controller.signal.aborted) { open.record('failed'); setFailed(true); }
    } finally {
      if (pending.current === controller) { promote.current = undefined; pending.current = null; setLoading(false); }
    }
  }, [label, resolve, url]);
  useEffect(() => {
    if (active && visible && canPreparePreview && !source && !failed) void prepare();
  }, [active, visible, canPreparePreview, source, failed, prepare]);
  const ratio = videoSize ? videoSize.width / videoSize.height : 16 / 9;
  const previewWidth = Math.min(width, 480);
  const height = Math.min(previewWidth / ratio, previewWidth * 4 / 3);
  const frame = { width: Math.min(previewWidth, height * ratio), height, borderRadius: radius.container, overflow: 'hidden' as const };
  return <View ref={list ? container : undefined} onLayout={track ? measure : undefined} style={{ alignSelf: 'flex-start' }}>
    <View style={[frame, { backgroundColor: colors.surface }]}>
    {source ? <View pointerEvents={started ? 'auto' : 'none'} accessibilityElementsHidden={!started}
      importantForAccessibility={started ? 'auto' : 'no-hide-descendants'}>
      <NativeVideoPlayer key={source} url={source} visible={active} autoPlay={started} nativeControls={started}
        timing={timing.current} onVideoSize={setVideoSize}
        style={[frame, { flex: 0, backgroundColor: colors.surface }]} testID="message.inlineVideo"
        onError={() => { timing.current?.record('failed'); releaseSource.current?.(); releaseSource.current = undefined; setSource(null); setFailed(true); }} />
    </View> : null}
    {source && !started ? <ChatMediaTint /> : null}
    {!started || !source ? <Pressable accessibilityRole="button"
      accessibilityLabel={`${t('message.richAnswer.playVideo')} ${label}`}
      testID="message.inlineVideoPlay" onPress={() => {
        if (!interactive || (list && !measure())) return;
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
    {source ? <VideoDownloadButton source={source} mimeType={mimeType} active={active} /> : null}
  </View>;
}
