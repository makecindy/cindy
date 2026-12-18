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
const HINT_SPINNER = "#FFFFFF";

export function NativeVideoPlayer({
  onError,
  style,
  testID,
  url,
  visible,
  autoPlay = false,
  nativeControls = true,
  onVideoSize,
  onFullscreenChange,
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
  nativeControls?: boolean;
  onFullscreenChange?(active: boolean): void;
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
  });
  const pendingPlay = useRef(false);
  const checkStart = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => { displayed.current = false; }, [player]);
  useLayoutEffect(() => { pendingPlay.current = autoPlay; }, [autoPlay, player]);
  useLayoutEffect(() => {
    if (!autoPlay || !visible) return;
    const start = localStream && Platform.OS === "ios" ? watchPeerPlaybackStart(url, () => player.duration, () => {
      if (!active.current || !displayed.current || player.playing || AppState.currentState !== "active"
        || player.status !== "loading" || player.currentTime !== 0) return false;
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
    }) : undefined;
    checkStart.current = start?.check;
    const wait = localStream ? createForegroundWait(10_000, durationMs => {
      if (active.current && player.status === "loading" && !player.playing && player.currentTime === 0) {
        recordMobileHealth({ code: "MOBILE_VIDEO_START_SLOW", durationMs });
      }
    }) : undefined;
    wait?.sync(AppState.currentState === "active");
    start?.sync(AppState.currentState === "active");
    const lifecycle = wait ? AppState.addEventListener("change", next => {
      wait.sync(next === "active");
      start?.sync(next === "active");
      if (next === "active") start?.check();
    }) : undefined;
    const subscription = player.addListener("playingChange", event => {
      if (event.isPlaying && active.current) {
        start?.stop();
        wait?.dispose();
        pendingPlay.current = false;
        timing?.playing();
      }
    });
    return () => {
      checkStart.current = undefined;
      wait?.dispose();
      lifecycle?.remove();
      start?.stop();
      subscription.remove();
    };
  }, [autoPlay, localStream, player, timing, url, visible]);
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
  const [buffering, setBuffering] = useState(false);
  const [bufferedPercent, setBufferedPercent] = useState<number | null>(null);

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
    if (status !== "loading") {
      setBuffering(false);
      return undefined;
    }
    const timer = setTimeout(() => setBuffering(true), BUFFERING_HINT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [status]);

  useEffect(() => {
    if (!visible || !buffering) return undefined;
    const sample = () => {
      const duration = player.duration;
      const loaded = player.bufferedPosition;
      setBufferedPercent(
        duration > 0 && loaded >= 0
          ? transferPercent({ loaded, total: duration })
          : null,
      );
    };
    sample();
    const timer = setInterval(sample, BUFFER_SAMPLE_MS);
    return () => clearInterval(timer);
  }, [buffering, player, visible]);

  const lifecycleRef = useRef(createMediaPlayerWebViewLifecycle());
  useEffect(() => {
    if (lifecycleRef.current.onVisibilityChange(visible)) player.pause();
  }, [player, visible]);

  const label =
    bufferedPercent === null
      ? t("files.preview.videoBuffering")
      : t("files.preview.videoBufferingPercent", { percent: bufferedPercent });

  return (
    <View style={[styles.stage, style]} testID={testID}>
      <VideoView
        allowsPictureInPicture={false}
        contentFit="contain"
        fullscreenOptions={{ enable: nativeControls, orientation: "default" }}
        ref={video}
        nativeControls={nativeControls && (!preview || systemFullscreen)}
        onFullscreenEnter={() => onFullscreenChange?.(true)}
        onFullscreenExit={() => { setSystemFullscreen(false); onFullscreenChange?.(false); }}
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
          checkStart.current?.();
          const size = player.videoTrack?.size;
          if (size && Number.isFinite(size.width) && Number.isFinite(size.height)
            && size.width > 0 && size.height > 0) onVideoSize?.(size);
        }}
        player={player}
        style={StyleSheet.absoluteFill}
      />
      {preview && visible ? <VideoPreviewControls {...preview} player={player}
        fullscreen={() => setSystemFullscreen(true)} /> : null}
      {buffering ? (
        <View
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
    position: "absolute",
    right: 0,
    top: spacing.lg,
  },
  hintPill: {
    alignItems: "center",
    borderRadius: radius.pill,
    flexDirection: "row",
    gap: spacing.sm,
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
    fontSize: typeScale.footnote,
    fontVariant: ["tabular-nums"],
    lineHeight: lineHeight.caption,
  },
});
