import { useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import SegmentedControl from "@expo/ui/community/segmented-control";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  Fullscreen,
  Volume2,
  PictureInPicture2,
  LogOut,
  Monitor,
  Shield,
  type LucideIcon,
} from "lucide-react-native";
import { useTranslation } from "react-i18next";
import type {
  RemoteDesktopConnectionRoute,
  RemoteDesktopDisplay,
  RemoteDesktopVideoSettings,
  RemoteDesktopDisplayMode,
} from "@cindy/device-link";
import { RemoteDesktopDisplaySettings } from "./RemoteDesktopDisplaySettings";
import {
  RemoteDesktopSecuritySettings,
  type RemoteDesktopSecuritySettingsProps,
} from "./RemoteDesktopSecuritySettings";
import { Text } from "@/components/AppText";
import { MainWindowOptionButton } from "@/components/MobilePrimitives";
import { RemoteDesktopActionButton } from "./RemoteDesktopActionButton";
import type { RemoteDesktopDeviceButton } from "./RemoteDesktopChrome";
import {
  NativePullDownMenu,
  usesNativePullDownMenu,
} from "@/platform/chrome/NativePullDownMenu";
import { NativeSwitch } from "@/platform/chrome/NativeSwitch";
import {
  peripheralActions, peripheralHotkeys, pointerSpeeds, type PeripheralOptions,
} from "./useRemotePeripherals";
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";

type PeripheralSettings = {
  options: PeripheralOptions;
  change(value: Partial<PeripheralOptions>): void;
  mac: boolean;
  allowLink: boolean;
  multiple: boolean;
  dragDisplay: boolean;
};
type ControlPage = "controls" | "display" | "security" | "peripherals";

export function RemoteDesktopControls({
  connected,
  controlling,
  viewOnly = !controlling,
  controlDisabled,
  inputMode,
  displays,
  displayId,
  onViewOnly,
  onInputMode,
  showMouseButtons,
  onShowMouseButtons,
  onDisplay,
  presentation,
  video,
  security,
  page,
  onPage,
  device,
  peripherals,
}: {
  device?: { buttons: RemoteDesktopDeviceButton[] };
  peripherals?: PeripheralSettings;
  page: ControlPage;
  onPage(page: ControlPage): void;
  connected: boolean;
  security?: RemoteDesktopSecuritySettingsProps;
  controlling: boolean;
  viewOnly?: boolean;
  controlDisabled: boolean;
  inputMode: "touch" | "pointer";
  displays: RemoteDesktopDisplay[];
  displayId?: string;
  onViewOnly(): void;
  onInputMode(mode: "touch" | "pointer"): void;
  showMouseButtons: boolean;
  onShowMouseButtons(value: boolean): void;
  onDisplay(id: string): void;
  presentation: {
    canPip: boolean;
    canAudio: boolean;
    enabled?: boolean;
    onPip(): void;
  };
  video: {
    supported: boolean;
    settings: RemoteDesktopVideoSettings;
    busy: boolean;
    modesSupported: boolean;
    displayGeometry?: string;
    connectionRoute?: RemoteDesktopConnectionRoute;
    turnAvailable?: boolean | null;
    onConnectionRoute?(route: RemoteDesktopConnectionRoute): void;
    viewerDisplaySupported?: boolean;
    autoFitEnabled?: boolean;
    onFitDisplay?(): void;
    notice: string | null;
    onChange(settings: Partial<RemoteDesktopVideoSettings>): void;
    readModes(): Promise<RemoteDesktopDisplayMode[]>;
    onResolution(mode: RemoteDesktopDisplayMode): Promise<void>;
  };
}) {
  const { t } = useTranslation();
  const { colors, mode: colorScheme } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [showDisplays, setShowDisplays] = useState(false);
  const displaySettings = page === "display";
  const securitySettings = page === "security";
  const currentDisplay = displays.find((display) => display.id === displayId);
  const canChooseDisplay = connected && displays.length > 1;
  const nativeDisplayMenu = canChooseDisplay && usesNativePullDownMenu();
  const hint = viewOnly
    ? "viewOnlyHint"
    : !controlling
      ? "controlUnavailableHint"
      : `${inputMode}Hint`;
  const displayLabel = (display: RemoteDesktopDisplay, index: number) =>
    display.name?.trim() ||
    t("remoteDesktop.displayNumber", { number: index + 1 });
  const quickActions: Array<{
    key: string;
    icon: LucideIcon;
    onPress(): void;
    disabled?: boolean;
    selected?: boolean;
    label?: string;
  }> = [
    ...(device?.buttons ?? []).map((button) => ({
      key: button.key,
      icon: button.icon,
      onPress: button.press,
      disabled: !controlling || viewOnly,
      label: button.label,
    })),
    {
      key: "fitViewerDisplay",
      icon: Fullscreen,
      onPress: () => video.onFitDisplay?.(),
      disabled:
        !video.viewerDisplaySupported ||
        !connected ||
        !controlling ||
        video.busy,
      selected: video.autoFitEnabled,
    },
    {
      key: "sound",
      icon: Volume2,
      onPress: () => video.onChange({ audio: !video.settings.audio }),
      disabled: !presentation.canAudio || video.busy || !connected,
      selected: video.settings.audio,
    },
    {
      key: "viewOnly",
      icon: Eye,
      onPress: onViewOnly,
      disabled: controlDisabled,
      selected: connected && viewOnly,
    },
    {
      key: "smallWindow",
      icon: PictureInPicture2,
      onPress: presentation.onPip,
      disabled: !presentation.enabled && (!presentation.canPip || !connected),
      selected: presentation.enabled,
    },
  ];

  if (page === "peripherals" && peripherals)
    return <RemotePeripheralSettings {...peripherals} />;
  if (securitySettings && security)
    return <RemoteDesktopSecuritySettings {...security} />;

  return (
    <>
      {!displaySettings && (
        <View style={styles.quickActions}>
          {quickActions.map(
            ({ key, icon: Icon, onPress, disabled, selected, label }) => (
              <RemoteDesktopActionButton
                key={key}
                testID={`remoteDesktop.${key}`}
                accessibilityRole="button"
                accessibilityLabel={label ?? t(`remoteDesktop.${key}`)}
                accessibilityHint={
                  key === "smallWindow"
                    ? t("remoteDesktop.backgroundRunningHint")
                    : undefined
                }
                accessibilityState={{ disabled, selected }}
                disabled={disabled}
                onPress={onPress}
                style={({ pressed }) => [
                  styles.quickAction,
                  selected && styles.quickSelected,
                  pressed && styles.pressed,
                  disabled && styles.disabled,
                ]}
              >
                <Icon
                  size={iconSize.action}
                  strokeWidth={iconStroke.regular}
                  color={selected ? colors.ctaText : colors.textPrimary}
                />
                <Text
                  style={[
                    styles.quickLabel,
                    selected && styles.quickSelectedLabel,
                  ]}
                >
                  {label ?? t(`remoteDesktop.${key}`)}
                </Text>
              </RemoteDesktopActionButton>
            ),
          )}
        </View>
      )}

      {!displaySettings && (
        <Text style={styles.hint}>
          {t("remoteDesktop.backgroundRunningHint")}
        </Text>
      )}

      {!displaySettings && !device && (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>
            {t("remoteDesktop.inputMode")}
          </Text>
          {Platform.OS === "ios" ? (
            <SegmentedControl
              values={[t("remoteDesktop.touch"), t("remoteDesktop.pointer")]}
              selectedIndex={inputMode === "touch" ? 0 : 1}
              enabled={connected}
              appearance={colorScheme}
              style={{ height: 44 }}
              onChange={({ nativeEvent }) => {
                if (
                  connected &&
                  [0, 1].includes(nativeEvent.selectedSegmentIndex)
                )
                  onInputMode(
                    nativeEvent.selectedSegmentIndex === 0
                      ? "touch"
                      : "pointer",
                  );
              }}
            />
          ) : (
            <View style={styles.segments}>
              {(["touch", "pointer"] as const).map((value) => (
                <MainWindowOptionButton
                  key={value}
                  accessibilityRole="tab"
                  label={t(`remoteDesktop.${value}`)}
                  testID={`remoteDesktop.${value}`}
                  variant="segmented"
                  density="default"
                  selected={inputMode === value}
                  disabled={!connected}
                  onPress={() => onInputMode(value)}
                  style={styles.segment}
                />
              ))}
            </View>
          )}
          <View
            testID="remoteDesktop.inputHintSlot"
            style={{ overflow: "hidden" }}
          >
            <View
              pointerEvents="none"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={{ flexDirection: "row", opacity: 0 }}
            >
              {[
                "touchHint",
                "pointerHint",
                "viewOnlyHint",
                "controlUnavailableHint",
              ].map((key) => (
                <Text
                  key={key}
                  style={[styles.hint, { width: "100%", flexShrink: 0 }]}
                >
                  {t(`remoteDesktop.${key}`)}
                </Text>
              ))}
            </View>
            <Text
              style={[
                styles.hint,
                { position: "absolute", top: 0, left: 0, right: 0 },
              ]}
            >
              {t(`remoteDesktop.${hint}`)}
            </Text>
          </View>
          <View style={styles.row}>
            <Text style={[styles.rowTitle, styles.expand]}>
              {t("remoteDesktop.showMouseButtons")}
            </Text>
            <View
              style={{
                width: 56,
                minHeight: 44,
                alignItems: "flex-end",
                justifyContent: "center",
              }}
            >
              <NativeSwitch
                seedColor={colors.inputCaret}
                accessibilityLabel={t("remoteDesktop.showMouseButtons")}
                testID="remoteDesktop.showMouseButtons"
                value={showMouseButtons}
                onValueChange={onShowMouseButtons}
              />
            </View>
          </View>
        </View>
      )}
      {!displaySettings && (
        <View style={styles.group}>
          {peripherals && (
            <>
              <Pressable onPress={() => onPage("peripherals")} style={styles.row}
                accessibilityRole="button" accessibilityLabel={t("remoteDesktop.peripherals")}
                testID="remoteDesktop.peripherals">
                <Text style={[styles.rowTitle, styles.expand]}>{t("remoteDesktop.peripherals")}</Text>
                <ChevronRight size={iconSize.lg} color={colors.textTertiary} />
              </Pressable>
              <View style={styles.divider} />
            </>
          )}
          <Pressable
            onPress={() => onPage("display")}
            style={styles.row}
            accessibilityRole="button"
            accessibilityLabel={t("remoteDesktop.displaySettings")}
            testID="remoteDesktop.displaySettings"
          >
            <Monitor size={iconSize.action} color={colors.textPrimary} />
            <View style={styles.displayText}>
              <Text style={styles.rowTitle}>
                {t("remoteDesktop.displaySettings")}
              </Text>
              {currentDisplay && (
                <Text style={styles.hint}>
                  {currentDisplay.width} × {currentDisplay.height}
                </Text>
              )}
            </View>
            <ChevronRight
              size={iconSize.lg}
              strokeWidth={iconStroke.regular}
              color={colors.textTertiary}
            />
          </Pressable>
          {security && (
            <>
              <View style={styles.divider} />
              <Pressable
                onPress={() => onPage("security")}
                style={styles.row}
                testID="remoteDesktop.security"
                accessibilityRole="button"
                accessibilityLabel={t("remoteDesktop.security")}
              >
                <Shield
                  size={iconSize.lg}
                  strokeWidth={iconStroke.regular}
                  color={colors.textPrimary}
                />
                <Text style={[styles.rowTitle, styles.expand]}>
                  {t("remoteDesktop.security")}
                </Text>
                <ChevronRight
                  size={iconSize.lg}
                  strokeWidth={iconStroke.regular}
                  color={colors.textTertiary}
                />
              </Pressable>
            </>
          )}
        </View>
      )}
      {displaySettings && (
        <>
          <RemoteDesktopDisplaySettings
            key={displayId}
            video={video}
            connected={connected}
            controlling={controlling}
            displayControl={
              <View>
                {displays.length > 0 && (
                  <>
                    <NativePullDownMenu
                      disabled={!nativeDisplayMenu}
                      actions={
                        nativeDisplayMenu
                          ? displays.map((display, index) => ({
                              id: display.id,
                              title: displayLabel(display, index),
                              subtitle: `${display.width} × ${display.height}`,
                              state:
                                display.id === displayId
                                  ? ("on" as const)
                                  : ("off" as const),
                            }))
                          : []
                      }
                      onAction={(id) => {
                        if (
                          canChooseDisplay &&
                          id !== displayId &&
                          displays.some((display) => display.id === id)
                        )
                          onDisplay(id);
                      }}
                    >
                      <Pressable
                        testID="remoteDesktop.display"
                        accessibilityRole={canChooseDisplay ? "button" : "text"}
                        accessibilityLabel={t("remoteDesktop.display")}
                        accessibilityState={
                          canChooseDisplay
                            ? {
                                expanded: nativeDisplayMenu
                                  ? undefined
                                  : showDisplays,
                              }
                            : undefined
                        }
                        disabled={!canChooseDisplay}
                        onPress={() => {
                          if (!nativeDisplayMenu)
                            setShowDisplays(!showDisplays);
                        }}
                        style={({ pressed }) => [
                          styles.row,
                          pressed && styles.pressed,
                        ]}
                      >
                        <Monitor
                          size={iconSize.action}
                          color={colors.textPrimary}
                          strokeWidth={iconStroke.regular}
                        />
                        <View style={styles.displayText}>
                          <Text style={styles.rowTitle}>
                            {currentDisplay
                              ? displayLabel(
                                  currentDisplay,
                                  displays.indexOf(currentDisplay),
                                )
                              : t("remoteDesktop.display")}
                          </Text>
                        </View>
                        {canChooseDisplay &&
                          (showDisplays ? (
                            <ChevronDown
                              size={iconSize.md}
                              color={colors.textTertiary}
                            />
                          ) : (
                            <ChevronRight
                              size={iconSize.md}
                              color={colors.textTertiary}
                            />
                          ))}
                      </Pressable>
                    </NativePullDownMenu>
                    {canChooseDisplay &&
                      !nativeDisplayMenu &&
                      showDisplays &&
                      displays.map((display, index) => (
                        <Pressable
                          key={display.id}
                          testID={`remoteDesktop.display.${display.id}`}
                          accessibilityRole="radio"
                          accessibilityLabel={displayLabel(display, index)}
                          accessibilityState={{
                            checked: display.id === displayId,
                          }}
                          onPress={() => {
                            if (display.id !== displayId) onDisplay(display.id);
                          }}
                          style={({ pressed }) => [
                            styles.displayOption,
                            pressed && styles.pressed,
                          ]}
                        >
                          <View style={styles.displayText}>
                            <Text style={styles.rowTitle}>
                              {displayLabel(display, index)}
                            </Text>
                            <Text style={styles.hint}>
                              {display.width} × {display.height}
                            </Text>
                          </View>
                          {display.id === displayId && (
                            <Check
                              size={iconSize.md}
                              color={colors.textPrimary}
                            />
                          )}
                        </Pressable>
                      ))}
                  </>
                )}
              </View>
            }
          />
        </>
      )}
      {video.notice && (
        <Text style={styles.hint} accessibilityRole="alert">
          {video.notice}
        </Text>
      )}
    </>
  );
}

function RemotePeripheralSettings({ options, change, mac, allowLink, multiple, dragDisplay }: PeripheralSettings) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [expanded, setExpanded] = useState<"back" | "forward" | "action" | null>(null);
  const toggle = (key: "macShortcuts" | "reverse" | "linked" | "autoHide", hint?: string) => (
    <View style={styles.row}>
      <View style={styles.displayText}>
        <Text style={styles.rowTitle}>{t(`remoteDesktop.peripheral_${key}`)}</Text>
        {hint && <Text style={styles.hint}>{t(`remoteDesktop.peripheral_${hint}`)}</Text>}
      </View>
      <NativeSwitch testID={`remoteDesktop.peripheral.${key}`} seedColor={colors.inputCaret}
        accessibilityLabel={t(`remoteDesktop.peripheral_${key}`)} value={options[key]}
        onValueChange={(value) => change({ [key]: value })} />
    </View>
  );
  const assign = (key: "back" | "forward" | "action") => {
    const label = key === "action" ? "Ctrl + Alt + " + options.hotkey.slice(-1)
      : t(`remoteDesktop.peripheral_button_${key}`);
    const selection = !multiple && (options[key] === "next" || options[key] === "previous")
      ? "off" : options[key];
    const value = t(`remoteDesktop.peripheral_${selection}`);
    return (
      <View>
        <Pressable style={styles.row} accessibilityRole="button" accessibilityState={{ expanded: expanded === key }}
          accessibilityLabel={label} accessibilityValue={{ text: value }}
          testID={`remoteDesktop.assign.${key}`} onPress={() => setExpanded(expanded === key ? null : key)}>
          <View style={styles.displayText}>
            <Text style={styles.rowTitle}>{label}</Text>
            <Text style={styles.hint}>{value}</Text>
          </View>
          <ChevronDown size={iconSize.lg} color={colors.textTertiary} />
        </Pressable>
        {expanded === key && peripheralActions.map((item) => {
          if (!multiple && (item === "previous" || item === "next")) return null;
          return (
            <Pressable key={item} style={styles.displayOption} accessibilityRole="radio"
              accessibilityState={{ checked: selection === item }} testID={`remoteDesktop.assign.${key}.${item}`}
              onPress={() => { change({ [key]: item }); setExpanded(null); }}>
              <Text style={[styles.rowTitle, styles.expand]}>{t(`remoteDesktop.peripheral_${item}`)}</Text>
              {selection === item && <Check size={iconSize.lg} color={colors.inputCaret} />}
            </Pressable>
          );
        })}
      </View>
    );
  };
  return (
    <>
      <View style={styles.group}>
        {toggle("autoHide", "autoHideHint")}
        {mac && toggle("macShortcuts", "macHint")}
        {allowLink && toggle("linked", "linkHint")}
        {toggle("reverse")}
      </View>
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>{t("remoteDesktop.peripheral_speed")}</Text>
        <View style={styles.segments}>
          {pointerSpeeds.map((speed) => (
            <MainWindowOptionButton key={speed} label={speed + "×"} variant="segmented" density="default"
              selected={options.speed === speed} onPress={() => change({ speed })} style={styles.segment} />
          ))}
        </View>
      </View>
      <View style={styles.group}>
        {assign("back")}
        <View style={styles.divider} />
        {assign("forward")}
      </View>
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>{t("remoteDesktop.peripheral_hotkey")}</Text>
        <View style={styles.segments}>
          {peripheralHotkeys.map((hotkey) => (
            <MainWindowOptionButton key={hotkey} label={hotkey.slice(-1)} variant="segmented" density="default"
              selected={options.hotkey === hotkey} onPress={() => change({ hotkey })} style={styles.segment} />
          ))}
        </View>
        <View style={styles.group}>{assign("action")}</View>
        {multiple && <Text style={styles.hint}>{t("remoteDesktop.peripheral_displayHint")}</Text>}
        {dragDisplay && <Text style={styles.hint}>{t("remoteDesktop.peripheral_dragHint")}</Text>}
      </View>
    </>
  );
}

export function RemoteDesktopDisconnect({ onPress }: { onPress(): void }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <RemoteDesktopActionButton
      testID="remoteDesktop.disconnect"
      accessibilityRole="button"
      accessibilityLabel={t("remoteDesktop.disconnect")}
      onPress={onPress}
      style={({ pressed }) => [styles.disconnect, pressed && styles.pressed]}
    >
      <LogOut
        size={iconSize.md}
        color={colors.destructive}
        strokeWidth={iconStroke.regular}
      />
      <Text style={styles.disconnectLabel}>
        {t("remoteDesktop.disconnect")}
      </Text>
    </RemoteDesktopActionButton>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    quickActions: { flexDirection: "row", gap: spacing.sm },
    quickAction: {
      flex: 1,
      minHeight: 80,
      padding: spacing.sm,
      gap: spacing.sm,
      borderRadius: radius.container,
      backgroundColor: colors.surfaceChip,
      alignItems: "center",
      justifyContent: "center",
    },
    quickSelected: { backgroundColor: colors.cta },
    quickLabel: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      textAlign: "center",
    },
    quickSelectedLabel: { color: colors.ctaText },
    section: { gap: spacing.sm },
    sectionTitle: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.semibold,
    },
    segments: {
      flexDirection: "row",
      gap: spacing.xs,
      backgroundColor: colors.surfaceChip,
      padding: spacing.xs,
      borderRadius: radius.pill,
    },
    segment: { flex: 1, minHeight: 44, borderRadius: radius.pill },
    hint: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    group: {
      backgroundColor: colors.surfaceTranslucent,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.sheetActionBorder,
      overflow: "hidden",
    },
    row: {
      minHeight: 58,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.sm,
    },
    rowTitle: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
    },
    expand: { flex: 1 },
    divider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.sheetActionBorder,
      marginLeft: spacing.md,
    },
    displayText: { flex: 1, gap: spacing.xs },
    displayOption: {
      minHeight: 52,
      paddingVertical: spacing.sm,
      paddingLeft: spacing.xl,
      paddingRight: spacing.md,
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.sm,
    },
    disconnect: {
      minHeight: 44,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: spacing.sm,
      borderRadius: radius.control,
    },
    disconnectLabel: {
      color: colors.destructive,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
    },
    disabled: { opacity: 0.4 },
    pressed: { opacity: 0.72 },
  });
