import { useEffect, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from "react-native";
import SegmentedControl from "@expo/ui/community/segmented-control";
import { Check, ChevronDown } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import {
  REMOTE_DESKTOP_VIDEO_QUALITIES,
  type RemoteDesktopDisplayMode,
  type RemoteDesktopVideoQuality,
  type RemoteDesktopVideoSettings,
} from "@cindy/device-link";
import { Text } from "@/components/AppText";
import type { MobileVideoPreference } from "./videoRoutePreference";
import { mobileInteractionStyles } from "@/components/mobileInteractionStyles";
import {
  NativePullDownMenu,
  usesNativePullDownMenu,
} from "@/platform/chrome/NativePullDownMenu";
import {
  spacing,
  radius,
  typeScale,
  iconSize,
  fontWeight,
  lineHeight,
  useTheme,
} from "@/theme";

const QUALITY_LABELS = {
  auto: "remoteDesktop.automatic",
  saver: "remoteDesktop.saver",
  hd: "remoteDesktop.hd",
} as const satisfies Record<RemoteDesktopVideoQuality, string>;

const ROUTE_LABELS = {
  auto: "remoteDesktop.routeAuto",
  preferDirect: "remoteDesktop.routePreferDirect",
  direct: "remoteDesktop.routeDirect",
  relay: "remoteDesktop.routeRelay",
} as const satisfies Record<MobileVideoPreference, string>;

const ROUTE_ROWS = [["auto", "preferDirect"], ["direct", "relay"]] as const;

function routeHint(route: MobileVideoPreference = "auto", hasTurn?: boolean | null) {
  if (route === "direct") return "remoteDesktop.routeDirectHint";
  if (route !== "auto" && hasTurn === false) return "remoteDesktop.connectionRouteRelayUnavailable";
  if (route === "preferDirect") return "remoteDesktop.routePreferDirectHint";
  return "remoteDesktop.connectionRouteHint";
}

type Props = {
  video: {
    supported: boolean;
    settings: RemoteDesktopVideoSettings;
    busy: boolean;
    modesSupported: boolean;
    displayGeometry?: string;
    connectionRoute?: MobileVideoPreference;
    directSupported?: boolean;
    turnAvailable?: boolean | null;
    onConnectionRoute?(route: MobileVideoPreference): void;
    onChange(settings: Partial<RemoteDesktopVideoSettings>): void;
    readModes(): Promise<RemoteDesktopDisplayMode[]>;
    onResolution(mode: RemoteDesktopDisplayMode): Promise<void>;
  };
  connected: boolean;
  controlling: boolean;
  displayControl?: ReactNode;
};
export function RemoteDesktopDisplaySettings({
  video,
  connected,
  controlling,
  displayControl,
}: Props) {
  const { t } = useTranslation();
  const { colors, mode: colorScheme } = useTheme();
  const [modes, setModes] = useState<RemoteDesktopDisplayMode[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!connected || !video.modesSupported) return;
    let active = true;
    setLoading(true);
    setFailure(false);
    void video
      .readModes()
      .then((next) => {
        if (active) setModes(next);
      })
      .catch(() => {
        if (active) setFailure(true);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [connected, video.modesSupported, video.displayGeometry, reload]);
  const disabled = !connected || !controlling || !video.supported;
  const title = {
    color: colors.textPrimary,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
  };
  const hint = {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  };
  const segment = (
    label: string,
    selected: boolean,
    onPress: () => void,
    isDisabled = disabled,
  ) => (
    <Pressable
      key={label}
      accessibilityRole="radio"
      accessibilityState={{ checked: selected, disabled: isDisabled }}
      disabled={isDisabled}
      onPress={onPress}
      style={({ pressed }) => [
        {
          flex: 1,
          minHeight: 44,
          borderRadius: radius.pill,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: selected ? colors.cta : "transparent",
        },
        isDisabled && { opacity: 0.6 },
        pressed && !isDisabled && mobileInteractionStyles.pressed,
      ]}
    >
      <Text
        style={{
          ...title,
          color: selected ? colors.ctaText : colors.textPrimary,
          fontWeight: fontWeight.medium,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
  const segments = {
    flexDirection: "row" as const,
    padding: spacing.xs,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceChip,
  };
  const segmented = (
    name: "frameRate" | "quality",
    values: string[],
    selectedIndex: number,
    onSelect: (index: number) => void,
    isDisabled = disabled,
  ) =>
    Platform.OS === "ios" ? (
      <View
        testID={`remoteDesktop.${name}Control`}
        pointerEvents={isDisabled ? "none" : "auto"}
        accessible={isDisabled}
        accessibilityLabel={t(`remoteDesktop.${name}`)}
        accessibilityState={{ disabled: isDisabled }}
      >
        <SegmentedControl
          values={values}
          selectedIndex={selectedIndex}
          enabled={!isDisabled}
          appearance={colorScheme}
          style={{ height: 44 }}
          onChange={({ nativeEvent }) => {
            const index = nativeEvent.selectedSegmentIndex;
            if (!isDisabled && index >= 0 && index < values.length)
              onSelect(index);
          }}
        />
      </View>
    ) : (
      <View style={segments}>
        {values.map((label, index) =>
          segment(label, index === selectedIndex, () => onSelect(index), isDisabled),
        )}
      </View>
    );
  const fpsValues = [30, 60] as const;
  const current = modes.find((mode) => mode.current);
  const modeLabel = (mode: RemoteDesktopDisplayMode) =>
    `${mode.width} × ${mode.height}${mode.native === true ? ` · ${t("remoteDesktop.nativeResolution")}` : ""}`;
  const chooseMode = (id: string) => {
    const mode = modes.find((item) => item.id === id);
    if (!mode || mode.current || !controlling || video.busy || !connected)
      return;
    void video
      .onResolution(mode)
      .then(() => setExpanded(false))
      .catch(() => {});
  };
  const nativeMenu =
    usesNativePullDownMenu() &&
    connected &&
    controlling &&
    video.modesSupported &&
    !loading &&
    !failure &&
    !video.busy &&
    modes.length > 0;
  const resolutionTrigger = (
    <Pressable
      disabled={!connected || !controlling || !video.modesSupported || loading || video.busy}
      onPress={() =>
        failure ? setReload(reload + 1) : !nativeMenu && setExpanded(!expanded)
      }
      style={styles.row}
      accessibilityRole="button"
      accessibilityState={{ expanded: nativeMenu ? undefined : expanded }}
      accessibilityLabel={
        failure
          ? t("remoteDesktop.retrySettings")
          : t("remoteDesktop.resolution")
      }
    >
      <View style={{ flex: 1, gap: spacing.xs }}>
        <Text style={title}>{t("remoteDesktop.resolution")}</Text>
        <Text style={hint} numberOfLines={1}>
          {!video.modesSupported
            ? t("remoteDesktop.settingUnsupported")
            : current
              ? modeLabel(current)
              : t("remoteDesktop.followComputer")}
        </Text>
      </View>
      <View
        style={{
          width: 24,
          height: 24,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {loading || video.busy ? (
          <ActivityIndicator
            size="small"
            color={colors.textTertiary}
            accessibilityLabel={t("remoteDesktop.loadingSettings")}
          />
        ) : (
          <ChevronDown size={iconSize.md} color={colors.textTertiary} />
        )}
      </View>
    </Pressable>
  );
  return (
    <View style={{ gap: spacing.xl }}>
      <View style={{ gap: spacing.sm }}>
        <Text style={[title, { fontWeight: fontWeight.medium }]}>
          {t("remoteDesktop.frameRate")}
        </Text>
        {segmented(
          "frameRate",
          fpsValues.map((fps) => t("remoteDesktop.fps", { count: fps })),
          fpsValues.indexOf(video.settings.fps),
          (index) => video.onChange({ fps: fpsValues[index] }),
        )}
      </View>
      <View style={{ gap: spacing.sm }}>
        <Text style={[title, { fontWeight: fontWeight.medium }]}>
          {t("remoteDesktop.quality")}
        </Text>
        {segmented(
          "quality",
          REMOTE_DESKTOP_VIDEO_QUALITIES.map((quality) =>
            t(QUALITY_LABELS[quality]),
          ),
          REMOTE_DESKTOP_VIDEO_QUALITIES.indexOf(video.settings.quality),
          (index) =>
            video.onChange({ quality: REMOTE_DESKTOP_VIDEO_QUALITIES[index] }),
        )}
        <Text style={hint}>{t("remoteDesktop.qualityHint")}</Text>
      </View>
      {video.onConnectionRoute && (
        <View style={{ gap: spacing.sm }}>
          <Text style={[title, { fontWeight: fontWeight.medium }]}>
            {t("remoteDesktop.connectionRoute")}
          </Text>
          <View
            testID="remoteDesktop.connectionRouteControl"
            accessibilityRole="radiogroup"
            accessibilityLabel={t("remoteDesktop.connectionRoute")}
            pointerEvents={connected ? "auto" : "none"}
            style={{ gap: spacing.xs }}
          >
            {ROUTE_ROWS.map((row) => (
              <View key={row[0]} style={segments}>
                {row.map((route) => segment(
                  t(ROUTE_LABELS[route]),
                  route === (video.directSupported === false && video.connectionRoute === "preferDirect"
                    ? "auto" : video.connectionRoute ?? "auto"),
                  () => video.onConnectionRoute?.(route),
                  !connected || (video.directSupported === false &&
                    (route === "direct" || route === "preferDirect")),
                ))}
              </View>
            ))}
          </View>
          <Text style={hint}>{t(video.directSupported === false && video.connectionRoute !== "relay"
            ? video.connectionRoute === "direct"
              ? "remoteDesktop.directUnsupported"
              : "remoteDesktop.directLegacyHint"
            : routeHint(video.connectionRoute, video.turnAvailable))}</Text>
        </View>
      )}
      {displayControl !== undefined && (
      <View style={{ gap: spacing.sm }}>
        <View
          style={{
            backgroundColor: colors.surfaceTranslucent,
            borderRadius: radius.container,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.sheetActionBorder,
            padding: spacing.lg,
            gap: spacing.lg,
          }}
        >
          <View style={{ marginHorizontal: -spacing.md }}>
            {displayControl}
          </View>
          <View
            style={{
              height: StyleSheet.hairlineWidth,
              backgroundColor: colors.border,
            }}
          />
          {nativeMenu ? (
            <NativePullDownMenu
              actions={modes.map((mode) => ({
                id: mode.id,
                title: modeLabel(mode),
                state: mode.current ? "on" : "off",
                disabled: !controlling || mode.current,
              }))}
              onAction={chooseMode}
            >
              {resolutionTrigger}
            </NativePullDownMenu>
          ) : (
            resolutionTrigger
          )}
          {!nativeMenu &&
            expanded &&
            modes.map((mode) => (
              <Pressable
                key={mode.id}
                disabled={!controlling || video.busy || mode.current}
                accessibilityRole="radio"
                accessibilityState={{ checked: mode.current }}
                onPress={() => chooseMode(mode.id)}
                style={({ pressed }) => [
                  styles.row,
                  !controlling && { opacity: 0.4 },
                  pressed && mobileInteractionStyles.pressed,
                ]}
              >
                <Text style={[title, { flex: 1 }]}>{modeLabel(mode)}</Text>
                {mode.current && (
                  <Check size={iconSize.md} color={colors.textPrimary} />
                )}
              </Pressable>
            ))}
          {failure && (
            <Text style={hint} accessibilityRole="alert">
              {t("remoteDesktop.retrySettings")}
            </Text>
          )}
        </View>
        <Text style={[hint, { paddingHorizontal: spacing.xs }]}>
          {t(
            controlling
              ? "remoteDesktop.resolutionHint"
              : "remoteDesktop.resolutionControlHint",
          )}
        </Text>
      </View>
      )}
      {!video.supported && (
        <Text style={hint}>{t("remoteDesktop.settingUnsupported")}</Text>
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  row: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
});
