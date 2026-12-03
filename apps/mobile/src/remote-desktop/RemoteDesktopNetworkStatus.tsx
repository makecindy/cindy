import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { formatVideoReceiveQuality } from "@cindy/maker-shared/remote-desktop-quality";
import { spacing, typeScale, useTheme } from "@/theme";
import { formatReceiveRate, type DesktopNetworkStats } from "./networkStats";

// Render inside the viewer, between its backdrop and interactive desktop.
export function RemoteDesktopNetworkStatus({
  stats,
  video,
  top,
  right = spacing.sm,
  send,
  foreground,
}: {
  stats: DesktopNetworkStats | null;
  video: boolean;
  top: number;
  right?: number;
  send: (message: object) => void;
  foreground?: string;
}) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const textColor = foreground ?? colors.textPrimary;
  const transport = stats?.transport ?? (video ? "video" : "screenshots");
  const label =
    !stats && !video
      ? "connecting"
      : {
          video: "live",
          direct: "directConnection",
          relay: "videoRelay",
          screenshots: "screenshotRelay",
        }[transport];
  const latency = stats?.latencyMs;
  const measured = stats?.videoQuality && formatVideoReceiveQuality(stats.videoQuality, i18n.resolvedLanguage);
  const quality = measured && [
    measured.fps !== null ? `${measured.fps} FPS` : null,
    measured.loss !== null ? t("remoteDesktop.packetLoss", { value: measured.loss }) : null,
  ].filter(Boolean).join(" · ");
  const hasQuality = !!quality;
  const text = `${t(`remoteDesktop.${label}`)}\n${formatReceiveRate(stats?.bytesPerSecond ?? null)}${latency != null ? ` · ${Math.round(latency)} ms` : ""}${quality ? `\n${quality}` : ""}`;
  useEffect(() => {
    send({
      type: "networkStatus",
      text,
      top,
      right,
      quality: hasQuality,
      fontSize: typeScale.caption,
      color: textColor,
    });
  }, [send, text, top, right, hasQuality, textColor]);
  useEffect(
    () => () => {
      send({ type: "networkStatus", text: "" });
    },
    [send],
  );
  return null;
}
