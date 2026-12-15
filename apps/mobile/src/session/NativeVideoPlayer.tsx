import { useEvent } from "expo";
import { GlassView } from "expo-glass-effect";
import { useVideoPlayer, VideoView } from "expo-video";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { Text } from "@/components/AppText";
import { mobileDebugLog } from "@/debug/mobileDebugLog";
import { sanitizeDiagnosticText } from "@/debug/fileDiagnostics";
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
}: {
  onError(detail: string): void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  url: string;
  visible: boolean;
  autoPlay?: boolean;
  nativeControls?: boolean;
  onVideoSize?: (size: { width: number; height: number }) => void;
}) {
  const { t } = useTranslation();
  const liquidGlass = useLiquidGlassAvailable();
  const player = useVideoPlayer(url, player => {
    if (/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{43}$/.test(url))
      player.bufferOptions = { preferredForwardBufferDuration: 5 };
  });
  const pendingPlay = useRef(false);
  useEffect(() => { pendingPlay.current = autoPlay; }, [autoPlay, player]);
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

  const loadingWhileVisible = visible && status === "loading";
  const showBufferingHint = loadingWhileVisible && buffering;

  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  useEffect(() => {
    mobileDebugLog(
      status === "error" ? "warn" : "debug",
      "files",
      "native video state",
      {
        state: status,
        mediaError: error?.message
          ? sanitizeDiagnosticText(error.message)
          : null,
      },
    );
    if (status === "error") onErrorRef.current(error?.message ?? "media error");
  }, [error, status]);

  useEffect(() => {
    if (!loadingWhileVisible) {
      setBuffering(false);
      setBufferedPercent(null);
      return undefined;
    }
    const timer = setTimeout(() => setBuffering(true), BUFFERING_HINT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [loadingWhileVisible]);

  useEffect(() => {
    if (!showBufferingHint) return undefined;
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
  }, [showBufferingHint, player]);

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
        nativeControls={nativeControls}
        onFirstFrameRender={() => {
          const size = player.videoTrack?.size;
          if (size && Number.isFinite(size.width) && Number.isFinite(size.height)
            && size.width > 0 && size.height > 0) onVideoSize?.(size);
        }}
        player={player}
        style={StyleSheet.absoluteFill}
      />
      {showBufferingHint ? (
        <View
          pointerEvents="none"
          style={styles.hintAnchor}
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
