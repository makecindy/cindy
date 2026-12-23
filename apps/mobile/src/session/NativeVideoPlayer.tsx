import { VideoPreviewControls, type VideoPreviewOptions } from './VideoPreviewControls';
import { useEvent } from "expo";
import { GlassView } from "expo-glass-effect";
import { useVideoPlayer, VideoView } from "expo-video";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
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
import { mobileDebugLog } from "@/debug/mobileDebugLog";
import { createForegroundWait } from "@/debug/foregroundWait";
import { recordMobileHealth } from "@/debug/structuredDiagnosticEvents";
import { watchPeerPlaybackStart } from "@/device-link/peerPlaybackStart";
import type { MessageImageOpen } from "./messageImageOpen";
import { nextFileTrace, sanitizeDiagnosticText } from "@/debug/fileDiagnostics";
import { createMediaPlayerWebViewLifecycle } from "@/session/mediaPlayerWebViewLifecycle";
import { useLiquidGlassAvailable } from "@/session/useLiquidGlassAvailable";
import { radius, spacing } from "@/theme/tokens";

const BUFFERING_HINT_DELAY_MS = 400;
const HINT_SPINNER = "#FFFFFF";
type RateOwnership = "app" | "external" | "verify";
const nativePlaybackRates = new Set([0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]);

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
  const iOSRateOwnership = useRef<RateOwnership>("app");
  const [verifyingRate, setVerifyingRate] = useState(false);
  const setRateOwnership = useCallback((owner: RateOwnership) => {
    iOSRateOwnership.current = owner;
    setVerifyingRate(owner === "verify");
  }, []);
  const iOSRateFullscreen = useRef<"idle" | "requested" | "entered">("idle");
  const verifyNativeResume = useRef(false);
  const rateClock = useRef<{ currentTime: number; sampledAt: number } | null>(null);
  const clearRateClock = useCallback(() => { rateClock.current = null; }, []);
  const finishSystemFullscreen = useCallback((exited = false) => {
    if (iOSRateFullscreen.current !== "idle") {
      verifyNativeResume.current = exited && iOSRateFullscreen.current === "entered";
      iOSRateFullscreen.current = "idle";
      clearRateClock();
      setRateOwnership(AppState.currentState === "active" ? "verify" : "external");
    }
    setSystemFullscreen(false);
  }, [clearRateClock, setRateOwnership]);
  useEffect(() => {
    if (!systemFullscreen) return;
    const frame = requestAnimationFrame(() => {
      void video.current?.enterFullscreen().catch(() => finishSystemFullscreen());
    });
    return () => cancelAnimationFrame(frame);
  }, [finishSystemFullscreen, systemFullscreen]);
  const displayed = useRef(false);
  const active = useRef(false);
  const ratePause = useRef<"transport" | "hidden" | null>(null);
  useLayoutEffect(() => {
    active.current = visible;
    if (!visible) {
      ratePause.current = "hidden";
      verifyNativeResume.current = false;
      clearRateClock();
    }
    return () => { active.current = false; };
  }, [clearRateClock, visible]);
  const localStream = /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{43}$/.test(url);
  const player = useVideoPlayer(url, player => {
    if (localStream)
      player.bufferOptions = { preferredForwardBufferDuration: 5 };
  });
  const [playbackRate, setPlaybackRate] = useState(1);
  const [requestedRate, setRequestedRate] = useState<number | null>(null);
  const pendingRate = useRef<number | null>(null);
  const rateEnabled = preview !== undefined;
  const applyPendingRate = useCallback(() => {
    const rate = pendingRate.current;
    if (rate === null || ratePause.current !== null || iOSRateOwnership.current !== "app"
      || !active.current || !player.playing || AppState.currentState !== "active") return;
    pendingRate.current = null;
    setRequestedRate(null);
    try {
      if (player.playbackRate !== rate) {
        player.preservesPitch = true;
        player.playbackRate = rate;
      }
    } catch {
    }
    const actual = player.playbackRate;
    if (nativePlaybackRates.has(actual)) setPlaybackRate(actual);
  }, [player]);
  useLayoutEffect(() => {
    pendingRate.current = null;
    ratePause.current = active.current ? null : "hidden";
    verifyNativeResume.current = false;
    setRequestedRate(null);
    if (!rateEnabled) return;
    clearRateClock();
    let lastAppState = AppState.currentState;
    setRateOwnership(Platform.OS === "ios" && (iOSRateFullscreen.current !== "idle" || lastAppState !== "active")
      ? "external" : "app");
    const lifecycle = Platform.OS === "ios" ? AppState.addEventListener("change", state => {
      if (state === lastAppState) return;
      lastAppState = state;
      clearRateClock();
      setRateOwnership(state !== "active" || iOSRateFullscreen.current !== "idle" ? "external" : "verify");
    }) : undefined;
    pendingRate.current = player.playbackRate !== 1 ? 1 : null;
    setPlaybackRate(1);
    const playing = player.addListener("playingChange", ({ isPlaying }) => {
      if (isPlaying) applyPendingRate();
    });
    const rate = player.addListener("playbackRateChange", ({ playbackRate: actual }) => {
      if (pendingRate.current === null && player.playbackRate === actual && nativePlaybackRates.has(actual)) {
        setPlaybackRate(actual);
      }
    });
    applyPendingRate();
    return () => { playing.remove(); rate.remove(); lifecycle?.remove(); };
  }, [applyPendingRate, clearRateClock, player, rateEnabled, setRateOwnership, url]);
  const observeRateClock = useCallback((eventTime: number) => {
    if (iOSRateOwnership.current !== "verify" || ratePause.current === "hidden"
      || (ratePause.current === "transport" && !verifyNativeResume.current)
      || !active.current || !player.playing || AppState.currentState !== "active") return;
    const currentTime = player.currentTime;
    if (!Number.isFinite(currentTime) || !Number.isFinite(eventTime) || Math.abs(currentTime - eventTime) > 0.15) return;
    const sampledAt = performance.now();
    const previous = rateClock.current;
    const elapsed = previous ? (sampledAt - previous.sampledAt) / 1000 : 0;
    if (previous && elapsed < 0.1) return;
    rateClock.current = { currentTime, sampledAt };
    if (!previous) return;
    const advanced = currentTime - previous.currentTime;
    if (advanced <= 0.01 || advanced > elapsed * 2 + 0.15) return;
    ratePause.current = null;
    verifyNativeResume.current = false;
    setRateOwnership("app");
    clearRateClock();
    applyPendingRate();
  }, [applyPendingRate, clearRateClock, player, setRateOwnership]);
  const selectPlaybackRate = (rate: number) => {
    if (player.playbackRate === rate) {
      pendingRate.current = null;
      setRequestedRate(null);
      setPlaybackRate(rate);
      return;
    }
    pendingRate.current = rate;
    setRequestedRate(rate);
    applyPendingRate();
  };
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

  const lifecycleRef = useRef(createMediaPlayerWebViewLifecycle());
  useEffect(() => {
    if (lifecycleRef.current.onVisibilityChange(visible)) player.pause();
  }, [player, visible]);

  return (
    <View style={[styles.stage, style]} testID={testID}>
      <VideoView
        allowsPictureInPicture={false}
        contentFit="contain"
        fullscreenOptions={{ enable: nativeControls, orientation: "default" }}
        ref={video}
        nativeControls={nativeControls && (!preview || systemFullscreen)}
        onFullscreenEnter={() => {
          if (iOSRateFullscreen.current === "requested") iOSRateFullscreen.current = "entered";
          onFullscreenChange?.(true);
        }}
        onFullscreenExit={() => { finishSystemFullscreen(true); onFullscreenChange?.(false); }}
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
        playbackRate={playbackRate} requestedRate={requestedRate} onPlaybackRateChange={selectPlaybackRate}
        onPlaybackIntent={playing => {
          ratePause.current = playing ? null : "transport";
          verifyNativeResume.current = false;
          clearRateClock();
          if (playing && iOSRateOwnership.current === "verify") setRateOwnership("app");
        }}
        verifyPendingRate={verifyingRate && requestedRate !== null && status === "readyToPlay"}
        onPlaybackProgress={observeRateClock}
        onResetPlaybackClock={clearRateClock}
        fullscreen={() => {
          if (Platform.OS === "ios") {
            iOSRateFullscreen.current = "requested";
            verifyNativeResume.current = false;
            setRateOwnership("external");
            clearRateClock();
          }
          setSystemFullscreen(true);
        }} /> : null}
      {visible && buffering ? (
        <View
          accessible
          accessibilityRole="progressbar"
          accessibilityLabel={t("files.preview.videoBuffering")}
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
            </GlassView>
          ) : (
            <View style={[styles.hintPill, styles.hintPillFallback]}>
              <ActivityIndicator color={HINT_SPINNER} size="small" />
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
    overflow: "hidden",
    padding: spacing.sm,
  },
  hintPillFallback: {
    backgroundColor: "rgba(0, 0, 0, 0.6)",
    borderColor: "rgba(255, 255, 255, 0.22)",
    borderWidth: StyleSheet.hairlineWidth,
  },
});
