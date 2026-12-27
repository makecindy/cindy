import { useEvent } from 'expo';
import type { VideoPlayer } from 'expo-video';
import { Maximize, Pause, Play, RotateCcw, RotateCw, Volume2, VolumeX } from 'lucide-react-native';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/AppText';
import { useScreenReaderEnabled } from '@/hooks/useScreenReaderEnabled';
import { ThemeOverrideProvider } from '@/theme';
import { darkColors, iconSize, iconStroke, radius, spacing, textStyles } from '@/theme/tokens';
import { AudioPlayerScrubber } from './AudioPlayerScrubber';

export interface VideoPreviewOptions {
  onControlsVisible(visible: boolean): void;
  menuOpen?: boolean;
  onMenuDone?(): void;
}

function clock(seconds: number) {
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  const short = [minutes % 60, whole % 60].map(part => String(part).padStart(2, '0')).join(':');
  return minutes < 60 ? short : Math.floor(minutes / 60) + ':' + short;
}

const foreground = darkColors.mediaPlayForeground;

export function VideoPreviewControls({
  player, fullscreen, onControlsVisible, menuOpen = false, onMenuDone, onPlay,
}: VideoPreviewOptions & {
  player: VideoPlayer;
  onPlay(): void;
  fullscreen(): void;
}) {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const screenReader = useScreenReaderEnabled();
  const { t } = useTranslation();
  const [shown, setShown] = useState(true);
  const [interaction, setInteraction] = useState(0);
  const [drag, setDrag] = useState<number | null>(null);
  const { isPlaying } = useEvent(player, 'playingChange', { isPlaying: player.playing });
  const { muted } = useEvent(player, 'mutedChange', { muted: player.muted });
  const [currentTime, setCurrentTime] = useState(() => player.currentTime);
  const length = player.duration;
  const duration = Number.isFinite(length) && length > 0 ? length : 0;
  const time = Math.max(0, Math.min(duration, drag ?? currentTime));
  const compact = width - insets.left - insets.right >= 600 && width > height;
  useEffect(() => setDrag(null), [compact]);
  const touch = () => {
    onMenuDone?.();
    setInteraction(i => i + 1);
  };
  const seek = (value: number) => {
    const target = Math.max(0, Math.min(duration, value));
    setCurrentTime(target);
    player.currentTime = target;
  };
  useEffect(() => {
    if (!shown) return;
    setCurrentTime(player.currentTime);
    const progress = player.addListener('timeUpdate', event => setCurrentTime(event.currentTime));
    player.timeUpdateEventInterval = 0.25;
    return () => { progress.remove(); player.timeUpdateEventInterval = 0; };
  }, [player, shown]);
  useEffect(() => {
    if (!isPlaying || screenReader) setShown(true);
  }, [isPlaying, screenReader]);
  useEffect(() => {
    if (menuOpen) setShown(true);
  }, [menuOpen]);
  useEffect(() => {
    if (screenReader || !shown || !isPlaying || drag !== null || menuOpen) return;
    const timer = setTimeout(() => setShown(false), 3200);
    return () => clearTimeout(timer);
  }, [shown, isPlaying, interaction, drag, screenReader, menuOpen]);
  useEffect(() => { onControlsVisible(shown); }, [shown, onControlsVisible]);
  useEffect(() => () => onControlsVisible(true), [onControlsVisible]);

  const button = (label: string, action: () => void, child: ReactNode, primary = false, disabled = false) =>
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled}
      accessibilityState={{ disabled }} onPress={() => { touch(); action(); }}
      style={({ pressed }) => [styles.button, primary && styles.primary, (pressed || disabled) && styles.dim]}>
      {child}
    </Pressable>;
  const skip = (back: boolean) => {
    const Icon = back ? RotateCcw : RotateCw;
    return button(t(back ? 'message.attachmentPreview.audioBackTen' : 'message.attachmentPreview.audioForwardTen'),
      () => seek(player.currentTime + (back ? -10 : 10)),
      <>
        <Icon color={foreground} size={iconSize.xxl} strokeWidth={iconStroke.thin} />
        <Text style={styles.seconds}>10</Text>
      </>, false, !duration);
  };
  const Toggle = isPlaying ? Pause : Play;
  const Sound = muted ? VolumeX : Volume2;
  const sound = button(t(muted ? 'message.attachmentPreview.audioUnmute' : 'message.attachmentPreview.audioMute'),
    () => { player.muted = !muted; }, <Sound size={iconSize.action} color={foreground} />);
  const elapsed = clock(time);
  const total = duration ? clock(duration) : '––:––';
  const timeline = <View style={styles.timeline}>
    <Text style={styles.clock}>{elapsed}</Text>
    <View style={styles.slider}>
      <ThemeOverrideProvider mode="dark">
        <AudioPlayerScrubber enabled={duration > 0} time={time} duration={duration}
          label={t('message.attachmentPreview.audioProgress')}
          valueText={elapsed + ' / ' + total} onPreview={setDrag}
          onSeek={value => { touch(); seek(value); }} />
      </ThemeOverrideProvider>
    </View>
    <Text style={styles.clock}>{total}</Text>
  </View>;
  return <>
    <Pressable style={StyleSheet.absoluteFill} testID="video.toggleControls"
      accessibilityLabel={t('files.preview.videoControls')} accessibilityRole="button"
      onPress={() => { onMenuDone?.(); setShown(value => !value); }} />
    {shown ? <View pointerEvents="box-none" style={[styles.dock, {
      left: insets.left + spacing.md, right: insets.right + spacing.md,
      bottom: insets.bottom + spacing.sm,
    }]}>
      <View style={[styles.panel, compact && styles.compact]}>
        {!compact && timeline}
        <View style={[styles.actions, compact && styles.inline]}>
          {!compact && sound}
          {skip(true)}
          {button(t(isPlaying ? 'files.preview.pauseVideo' : 'message.richAnswer.playVideo'), () => {
            if (isPlaying) player.pause();
            else if (duration && player.currentTime >= duration) player.replay();
            else {
              player.play();
              onPlay();
            }
          }, <Toggle size={iconSize.xl} color={darkColors.surface} fill={darkColors.surface} />, true)}
          {skip(false)}
          {compact && timeline}
          {compact && sound}
          {button(t('files.preview.fullscreenVideo'), fullscreen, <Maximize size={iconSize.action} color={foreground} />)}
        </View>
      </View>
    </View> : null}
  </>;
}

const styles = StyleSheet.create({
  dock: { position: 'absolute', alignItems: 'center' },
  panel: {
    width: '100%', maxWidth: 480, borderRadius: radius.container, paddingHorizontal: spacing.md,
    paddingBottom: spacing.md, backgroundColor: darkColors.surfaceTranslucentSidebar,
    borderColor: darkColors.borderStrong, borderWidth: StyleSheet.hairlineWidth,
  },
  compact: { maxWidth: 840, paddingVertical: spacing.sm, paddingBottom: spacing.sm, borderRadius: radius.pill },
  actions: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  inline: { gap: spacing.xs },
  button: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  primary: { backgroundColor: foreground, borderRadius: radius.pill },
  dim: { opacity: 0.5 },
  timeline: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexGrow: 1, flexShrink: 1 },
  slider: { flex: 1 },
  clock: { ...textStyles.footnote, color: foreground, fontVariant: ['tabular-nums'] },
  seconds: { ...textStyles.micro, position: 'absolute', color: foreground, fontVariant: ['tabular-nums'] },
});
