import { RemoteDesktopActionButton } from "./RemoteDesktopActionButton";
import type { ReactNode } from "react";
import { ANDROID_SIDE_TOOLBAR_WIDTH } from "./geometry";
import { Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import {
  Keyboard,
  SlidersHorizontal,
  type LucideIcon,
} from "lucide-react-native";
import {
  AllWindowsIcon,
  ShowDesktopIcon,
  WorkspaceLeftIcon,
  WorkspaceRightIcon,
  OmarchyMenuIcon,
} from "./RemoteDesktopIcons";
import { RemoteDesktopPanelButton } from "./RemoteDesktopPanelButton";
import { useTranslation } from "react-i18next";
import { Text } from "@/components/AppText";
import {
  iconSize,
  iconStroke,
  fontWeight,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";

export function RemoteDesktopToolbar({
  landscape,
  canControl,
  keyboard,
  operations,
  onWindows,
  onDesktop,
  onKeyboard,
  onOperations,
  onWorkspaceLeft,
  onWorkspaceRight,
  onOmarchyMenu,
  windowOnly,
  device,
}: {
  landscape: boolean;
  canControl: boolean;
  keyboard: boolean;
  operations: boolean;
  onWindows(): void;
  onDesktop(): void;
  onKeyboard(): void;
  onOperations(): void;
  onWorkspaceLeft?: () => void;
  onWorkspaceRight?: () => void;
  onOmarchyMenu?: () => void;
  windowOnly?: boolean;
  device?: { buttons: RemoteDesktopDeviceButton[]; keyboard: boolean };
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const actions: Array<{
    key: string;
    icon: LucideIcon;
    press(): void;
    selected?: boolean;
    disabled?: boolean;
    label?: string;
  }> = [
    {
      key: onWorkspaceLeft ? "workspaceLeft" : "allWindows",
      icon: onWorkspaceLeft ? WorkspaceLeftIcon : AllWindowsIcon,
      press: onWorkspaceLeft ?? onWindows,
      disabled: !canControl,
    },
    {
      key: onWorkspaceRight ? "workspaceRight" : "showDesktop",
      icon: onWorkspaceRight ? WorkspaceRightIcon : ShowDesktopIcon,
      press: onWorkspaceRight ?? onDesktop,
      disabled: !canControl,
    },
    ...(onOmarchyMenu
      ? [
          {
            key: "omarchyMenu",
            icon: OmarchyMenuIcon,
            press: onOmarchyMenu,
            disabled: !canControl,
          },
        ]
      : []),
    {
      key: "keyboard",
      icon: Keyboard,
      press: onKeyboard,
      selected: keyboard,
      disabled: !canControl,
    },
    {
      key: "operations",
      icon: SlidersHorizontal,
      press: onOperations,
      selected: operations,
    },
  ];
  const shown: typeof actions = device
    ? [
        ...device.buttons.map((button) => ({ ...button, disabled: !canControl })),
        ...actions.filter(
          ({ key }) => (key === "keyboard" && device.keyboard) || key === "operations",
        ),
      ]
    : windowOnly
      ? actions.filter(({ key }) => key === "keyboard" || key === "operations")
      : actions;
  const buttons = (landscape ? [...shown].reverse() : shown).map(
    ({ key, icon: Icon, press, selected, disabled, label }) => (
      <RemoteDesktopActionButton
        key={key}
        testID={`remoteDesktop.${key}`}
        accessibilityRole="button"
        accessibilityLabel={label ?? t(`remoteDesktop.${key}`)}
        accessibilityState={{ selected, disabled }}
        disabled={disabled}
        onPress={press}
        style={({ pressed }) => [
          styles.tool,
          landscape && styles.railTool,
          (pressed || selected) && styles.selected,
          disabled && styles.disabled,
        ]}
      >
        <Icon
          size={iconSize.action}
          strokeWidth={iconStroke.regular}
          color={colors.textPrimary}
        />
        <Text numberOfLines={2} style={styles.label}>
          {label ?? t(`remoteDesktop.${key}`)}
        </Text>
      </RemoteDesktopActionButton>
    ),
  );
  if (landscape && Platform.OS === "android")
    return (
      <ScrollView
        style={styles.railViewport}
        contentContainerStyle={[styles.toolbar, styles.scrollableRail]}
        keyboardShouldPersistTaps="handled"
        testID="remoteDesktop.toolbar"
      >
        {buttons}
      </ScrollView>
    );
  return (
    <View style={[styles.toolbar, landscape && styles.rail]} testID="remoteDesktop.toolbar">
      {buttons}
    </View>
  );
}

export interface RemoteDesktopDeviceButton {
  key: string;
  icon: LucideIcon;
  label: string;
  press(): void;
}

export function RemoteDesktopPanel({
  landscape,
  topInset,
  title,
  caption,
  onClose,
  onBack,
  page,
  children,
  footer,
  visible = true,
}: {
  landscape: boolean;
  topInset: number;
  toolbarOnLeft?: boolean;
  toolbarActionCount?: number;
  railAnchor?: { top: number; right: number };
  title: string;
  caption: string;
  onClose(): void;
  onBack?(): void;
  page?: string;
  children: ReactNode;
  footer?: ReactNode;
  visible?: boolean;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  if (!visible) return null;
  return (
    <View
      style={StyleSheet.absoluteFill}
      testID="remoteDesktop.operationsPanel"
    >
      <Pressable
        style={StyleSheet.absoluteFill}
        onPress={onClose}
        accessibilityLabel={t("remoteDesktop.close")}
        accessibilityRole="button"
      />
      <View
        accessibilityViewIsModal
        testID="remoteDesktop.panelSurface"
        style={[
          styles.panel,
          landscape ? styles.sidePanel : styles.bottomPanel,
          { top: landscape ? topInset : undefined },
        ]}
      >
        <View style={styles.panelHeader}>
          <View style={styles.close}>
            {onBack && (
              <RemoteDesktopPanelButton
                back
                label={t("remoteDesktop.back")}
                onPress={onBack}
              />
            )}
          </View>
          <View style={styles.heading}>
            <Text numberOfLines={1} style={styles.title}>
              {title}
            </Text>
            <Text numberOfLines={1} style={styles.caption}>
              {caption}
            </Text>
          </View>
          <View style={styles.close} />
        </View>
        <ScrollView
          key={page}
          testID="remoteDesktop.panelScroll"
          style={styles.panelScroll}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.panelContent}
        >
          {children}
          {footer && <View style={styles.panelFooter}>{footer}</View>}
        </ScrollView>
      </View>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    toolbar: { flexDirection: "row", padding: spacing.xs, gap: spacing.xs },
    railViewport: { flex: 1, width: ANDROID_SIDE_TOOLBAR_WIDTH },
    scrollableRail: { flexDirection: "column", flexGrow: 1, justifyContent: "space-around" },
    rail: {
      flexDirection: "column",
      flex: 1,
      width: ANDROID_SIDE_TOOLBAR_WIDTH,
      justifyContent: "space-around",
    },
    tool: {
      flex: 1,
      minHeight: 56,
      minWidth: 44,
      alignItems: "center",
      justifyContent: "center",
      gap: spacing.xs,
      borderRadius: radius.control,
      padding: spacing.xs,
    },
    railTool: { flex: 0, width: "100%" },
    label: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      textAlign: "center",
    },
    selected: { backgroundColor: colors.surfaceChip },
    disabled: { opacity: 0.4 },
    panel: {
      position: "absolute",
      bottom: 0,
      right: 0,
      backgroundColor: colors.sheetSurface,
      borderTopLeftRadius: radius.container,
      borderLeftWidth: StyleSheet.hairlineWidth,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.sheetActionBorder,
      overflow: "hidden",
    },
    bottomPanel: {
      left: 0,
      height: "50%",
      borderTopRightRadius: radius.container,
    },
    sidePanel: { width: "48%", minWidth: 280, maxWidth: 360 },
    panelHeader: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      gap: spacing.sm,
    },
    heading: { flex: 1, gap: spacing.xs, alignItems: "center" },
    title: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.semibold,
    },
    caption: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
    close: {
      width: 44,
      height: 44,
      alignItems: "center",
      justifyContent: "center",
    },
    panelScroll: { flex: 1, minHeight: 0 },
    panelContent: { padding: spacing.md, gap: spacing.md },
    panelFooter: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.sheetActionBorder,
    },
  });
