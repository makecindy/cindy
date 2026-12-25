import { VideoPreviewControls, type VideoPreviewOptions } from './VideoPreviewControls';
import { useEvent } from "expo";
import { GlassView } from "expo-glass-effect";
import { useVideoPlayer, VideoView } from "expo-video";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  AppState,
  Platform,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { Text } from "@/components/AppText";
import { mobileDebugLog } from "@/debug/mobileDebugLog";
import { createForegroundWait } from "@/debug/foregroundWait";
import { recordMobileHealth } from "@/debug/structuredDiagnosticEvents";
import { watchPeerPlaybackStart } from "@/device-link/peerPlaybackStart";
import type { MessageImageOpen } from "./messageImageOpen";
import { nextFileTrace, sanitizeDiagnosticText } from "@/debug/fileDiagnostics";
import { createMediaPlayerWebViewLifecycle } from "@/session/mediaPlayerWebViewLifecycle";
import { transferPercent } from "@/session/transferProgress";
import { useLiquidGlassAvailable } from "@/session/useLiquidGlassAvailable";
import { lineHeight, radius, spacing, typeScale } from "@/theme/tokens";

const BUFFERING_HINT_DELAY_MS = 400;
const BUFFER_SAMPLE_MS = 500;
const STALLED_PLAYBACK_MS = 3000;
const MAX_START_ESTIMATE_SECONDS = 600;
const HINT_SPINNER = "#FFFFFF";

export interface SlowVideoStart {
  needed(): boolean;
  playRequested(): boolean;
  startAt(): number;
}

type BufferProgress = { percent: number; seconds: number | null };

function estimateSeconds(ms: number | null | undefined) {
  if (ms == null) return null;
  const seconds = Math.ceil(ms / 1000);
  const rounded = seconds > 10 ? Math.ceil(seconds / 5) * 5 : seconds;
  return rounded <= MAX_START_ESTIMATE_SECONDS ? rounded : null;
}

export function NativeVideoPlayer({
  onError,
  style,
  testID,
  url,
  visible,
  autoPlay = false,
  startAt = 0,
  nativeControls = true,
  onVideoSize,
  onFullscreenChange,
  onSlowStart,
  preview,
  timing,
}: {
  timing?: MessageImageOpen;
  onError(detail: string): void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  url: string;
  visible: boolean;
  autoPlay?: boolean;
  startAt?: number;
  nativeControls?: boolean;
  onFullscreenChange?(active: boolean): void;
  onSlowStart?(start: SlowVideoStart): Promise<void> | void;
  preview?: VideoPreviewOptions;
  onVideoSize?: (size: { width: number; height: number }) => void;
}) {
  const { t } = useTranslation();
  const liquidGlass = useLiquidGlassAvailable();
  const [session] = useState(() => ({ id: nextFileTrace(), start: performance.now() }));
  const video = useRef<VideoView>(null);
  const [systemFullscreen, setSystemFullscreen] = useState(false);
  useEffect(() => {
    if (!systemFullscreen) return;
    const frame = requestAnimationFrame(() => {
      void video.current?.enterFullscreen().catch(() => setSystemFullscreen(false));
    });
    return () => cancelAnimationFrame(frame);
  }, [systemFullscreen]);
  const displayed = useRef(false);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = visible;
    return () => { active.current = false; };
  }, [visible]);
  const localStream = /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{43}$/.test(url);
  const player = useVideoPlayer(url, player => {
    if (localStream)
      player.bufferOptions = { preferredForwardBufferDuration: 5 };
    if (startAt > 0) player.currentTime = startAt;
  });
  const pendingPlay = useRef(false);
  const playRequested = useRef(false);
  const fullscreen = useRef(false);
  const slowStart = useRef(onSlowStart);
  slowStart.current = onSlowStart;
  const previewing = !!preview;
  const startWatch = useRef<ReturnType<typeof watchPeerPlaybackStart> | undefined>(undefined);
  const interrupted = useRef(false);
  const [switching, setSwitching] = useState(false);
  const requestSmaller = useRef((start: SlowVideoStart) => {
    const request = slowStart.current?.(start);
    if (!request) return;
    setSwitching(true);
    void request.finally(() => setSwitching(false));
  }).current;
  useLayoutEffect(() => { displayed.current = false; }, [player]);
  useLayoutEffect(() => {
    pendingPlay.current = autoPlay;
    playRequested.current = autoPlay;
  }, [autoPlay, player]);
  useLayoutEffect(() => {
    if (!visible || (!autoPlay && !previewing)) return;
    const waiting = () => active.current && !player.playing && AppState.currentState === "active"
      && player.status === "loading" && player.currentTime === 0;
    const start = localStream && Platform.OS === "ios" ? watchPeerPlaybackStart(url, () => player.duration, () => {
      if (!playRequested.current || !displayed.current || !waiting()) return false;
      player.bufferOptions = { preferredForwardBufferDuration: 5, waitsToMinimizeStalling: false };
      try {
        if (pendingPlay.current) {
          pendingPlay.current = false;
          player.play();
        }
      } finally {
        player.bufferOptions = { preferredForwardBufferDuration: 5, waitsToMinimizeStalling: true };
      }
      return true;
    }, () => {
      if (!waiting() || fullscreen.current) return false;
      requestSmaller({
        needed: () => waiting() && !fullscreen.current && !!start?.waitingLong(),
        playRequested: () => playRequested.current,
        startAt: () => 0,
      });
      return true;
    }) : undefined;
    startWatch.current = start;
    const wait = localStream && autoPlay ? createForegroundWait(10_000, durationMs => {
      if (active.current && player.status === "loading" && !player.playing && player.currentTime === 0) {
        recordMobileHealth({
          code: "MOBILE_VIDEO_START_SLOW",
          durationMs,
          action: displayed.current ? "frame" : "no_frame",
          phase: start?.stage() ?? "unwatched",
        });
      }
    }) : undefined;
    wait?.sync(AppState.currentState === "active");
    start?.sync(AppState.currentState === "active");
    const lifecycle = wait || start ? AppState.addEventListener("change", next => {
      wait?.sync(next === "active");
      start?.sync(next === "active");
      if (next === "active") start?.check();
    }) : undefined;
    const subscription = player.addListener("playingChange", event => {
      if (event.isPlaying && active.current) {
        start?.stop();
        wait?.dispose();
        pendingPlay.current = false;
        if (autoPlay) timing?.playing();
      }
    });
    return () => {
      startWatch.current = undefined;
      wait?.dispose();
      lifecycle?.remove();
      start?.stop();
      subscription.remove();
    };
  }, [autoPlay, localStream, player, previewing, requestSmaller, timing, url, visible]);
  const { status, error } = useEvent(player, "statusChange", {
    status: player.status,
  });
  useEffect(() => {
    if (!visible) pendingPlay.current = false;
    if (pendingPlay.current && visible && status === 'readyToPlay') {
      pendingPlay.current = false;
      player.play();
    }
  }, [autoPlay, player, status, visible]);
  useEffect(() => {
    interrupted.current = false;
    const subscription = player.addListener("playingChange", event => {
      interrupted.current = !event.isPlaying && player.status === "loading";
    });
    return () => subscription.remove();
  }, [player]);
  useEffect(() => {
    if (!visible || !localStream || Platform.OS !== "ios" || status !== "loading") return;
    const stalled = () => active.current && interrupted.current && !fullscreen.current && AppState.currentState === "active"
      && player.status === "loading" && !player.playing && player.currentTime > 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (stalled()) requestSmaller({ needed: stalled, playRequested: () => true, startAt: () => player.currentTime });
      }, STALLED_PLAYBACK_MS);
    };
    // 只累计前台时间：退到后台就停表，回到前台再从头计时，避免后台里错过检查后一直卡着。
    if (AppState.currentState === "active") arm();
    const lifecycle = AppState.addEventListener("change", next => {
      clearTimeout(timer);
      if (next === "active") arm();
    });
    return () => { clearTimeout(timer); lifecycle.remove(); };
  }, [localStream, player, requestSmaller, status, visible]);
  const [buffering, setBuffering] = useState(false);
  const [progress, setProgress] = useState<BufferProgress | null>(null);

  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  useEffect(() => {
    mobileDebugLog(
      status === "error" ? "warn" : "debug",
      "files",
      "native video state",
      {
        state: status,
        playerId: session.id,
        openId: timing?.openId,
        elapsedMs: Math.round(performance.now() - session.start),
        mediaError: error?.message
          ? sanitizeDiagnosticText(error.message)
          : null,
      },
    );
    if (status === "error") onErrorRef.current(error?.message ?? "media error");
  }, [error, session, status, timing]);

  useEffect(() => {
    if (!visible || status !== "loading") {
      setBuffering(false);
      return undefined;
    }
    const timer = setTimeout(() => setBuffering(true), BUFFERING_HINT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [status, visible]);

  useEffect(() => {
    if (!visible || !buffering) return;
    const sample = () => {
      const received = player.duration > 0 && player.bufferedPosition > 0
        ? { loaded: player.bufferedPosition, total: player.duration }
        : startWatch.current?.received();
      setProgress(received ? {
        percent: transferPercent(received),
        seconds: playRequested.current ? estimateSeconds(startWatch.current?.startsInMs()) : null,
      } : null);
    };
    sample();
    const timer = setInterval(sample, BUFFER_SAMPLE_MS);
    return () => { clearInterval(timer); setProgress(null); };
  }, [buffering, player, visible]);

  const lifecycleRef = useRef(createMediaPlayerWebViewLifecycle());
  useEffect(() => {
    if (lifecycleRef.current.onVisibilityChange(visible)) player.pause();
  }, [player, visible]);

  const label = switching
    ? t("files.preview.videoSwitchingToSmooth")
    : !progress
      ? t("files.preview.videoBuffering")
      : progress.seconds === null
        ? t("files.preview.videoBufferingPercent", { percent: progress.percent })
        : t("files.preview.videoBufferingEstimate", { percent: progress.percent, seconds: progress.seconds });

  return (
    <View style={[styles.stage, style]} testID={testID}>
      <VideoView
        allowsPictureInPicture={false}
        contentFit="contain"
        fullscreenOptions={{ enable: nativeControls, orientation: "default" }}
        ref={video}
        nativeControls={nativeControls && (!preview || systemFullscreen)}
        onFullscreenEnter={() => { fullscreen.current = true; onFullscreenChange?.(true); }}
        onFullscreenExit={() => { fullscreen.current = false; setSystemFullscreen(false); onFullscreenChange?.(false); }}
        onFirstFrameRender={() => {
          if (!active.current) return;
          if (!displayed.current) {
            displayed.current = true;
            mobileDebugLog("debug", "files", "native video first frame", {
              playerId: session.id,
              openId: timing?.openId,
              elapsedMs: Math.round(performance.now() - session.start),
            });
            timing?.record("firstFrame");
          }
          startWatch.current?.check();
          const size = player.videoTrack?.size;
          if (size && Number.isFinite(size.width) && Number.isFinite(size.height)
            && size.width > 0 && size.height > 0) onVideoSize?.(size);
        }}
        player={player}
        style={StyleSheet.absoluteFill}
      />
      {preview && visible ? <VideoPreviewControls {...preview} player={player}
        onPlay={() => { playRequested.current = true; startWatch.current?.check(); }}
        fullscreen={() => setSystemFullscreen(true)} /> : null}
      {visible && buffering ? (
        <View
          accessible
          accessibilityRole="progressbar"
          accessibilityLabel={label}
          pointerEvents="none"
          style={[styles.hintAnchor, preview && styles.previewHint]}
          testID="filePreview.videoBuffering"
        >
          {liquidGlass ? (
            <GlassView
              colorScheme="dark"
              glassEffectStyle="regular"
              style={styles.hintPill}
            >
              <ActivityIndicator color={HINT_SPINNER} size="small" />
              <Text style={styles.hintText}>{label}</Text>
            </GlassView>
          ) : (
            <View style={[styles.hintPill, styles.hintPillFallback]}>
              <ActivityIndicator color={HINT_SPINNER} size="small" />
              <Text style={styles.hintText}>{label}</Text>
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  stage: { backgroundColor: "#000000", flex: 1, overflow: "hidden" },
  previewHint: { top: '40%' },
  hintAnchor: {
    alignItems: "center",
    left: 0,
    paddingHorizontal: spacing.md,
    position: "absolute",
    right: 0,
    top: spacing.lg,
  },
  hintPill: {
    alignItems: "center",
    borderRadius: radius.pill,
    flexDirection: "row",
    gap: spacing.sm,
    maxWidth: "100%",
    overflow: "hidden",
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  hintPillFallback: {
    backgroundColor: "rgba(0, 0, 0, 0.6)",
    borderColor: "rgba(255, 255, 255, 0.22)",
    borderWidth: StyleSheet.hairlineWidth,
  },
  hintText: {
    color: "rgba(255, 255, 255, 0.85)",
    flexShrink: 1,
    fontSize: typeScale.footnote,
    fontVariant: ["tabular-nums"],
    lineHeight: lineHeight.caption,
  },
});
