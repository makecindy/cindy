import { MenuView, type MenuAction } from "@react-native-menu/menu";
import { cloneElement, isValidElement, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react-native";
import {
  NativeModules,
  Platform,
  UIManager,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { AnchoredPullDownMenu } from "@/platform/chrome/AnchoredPullDownMenu";
import { useTheme, type ThemeColors } from "@/theme";
import { useNativeMenuReminderImage } from './useNativeMenuReminderImage';

export type NativePullDownAction = {
  disabled?: boolean;
  destructive?: boolean;
  displayInline?: boolean;
  filterReminder?: boolean;
  id: string;
  image?: MenuAction["image"];
  icon?: LucideIcon;
  keepPresented?: boolean;
  preferredElementSize?: "small" | "medium" | "large";
  state?: "on" | "off" | "mixed";
  subactions?: NativePullDownAction[];
  subtitle?: string;
  title: string;
};

let nativePullDownAvailable: boolean | null = null;

export function usesNativePullDownMenu(): boolean {
  if (Platform.OS === "android") return true;
  if (Platform.OS !== "ios") return false;
  if (nativePullDownAvailable !== null) return nativePullDownAvailable;
  const config = UIManager.getViewManagerConfig?.("MenuView");
  nativePullDownAvailable = Boolean(config || NativeModules.MenuView);
  return nativePullDownAvailable;
}

function toMenuAction(
  action: NativePullDownAction,
  colors: ThemeColors,
  reminderImage: string | undefined,
): MenuAction {
  const showReminder = action.filterReminder && reminderImage !== undefined;
  const image = showReminder ? reminderImage : action.image;
  return {
    id: action.id,
    title: action.title,
    ...(image
      ? {
          image,
          imageColor: showReminder
            ? colors.statusAccent
            : action.destructive
              ? colors.destructive
              : colors.textPrimary,
        }
      : {}),
    ...(action.subtitle ? { subtitle: action.subtitle } : {}),
    ...(action.state ? { state: action.state } : {}),
    ...(action.displayInline ? { displayInline: true } : {}),
    ...(action.preferredElementSize
      ? { preferredElementSize: action.preferredElementSize }
      : {}),
    ...(action.destructive || action.disabled || action.keepPresented
      ? {
          attributes: {
            ...(action.destructive ? { destructive: true } : {}),
            ...(action.disabled ? { disabled: true } : {}),
            ...(action.keepPresented ? { keepsMenuPresented: true } : {}),
          },
        }
      : {}),
    ...(action.subactions?.length
      ? {
          subactions: action.subactions.map((item) =>
            toMenuAction(item, colors, reminderImage),
          ),
        }
      : {}),
  };
}

export function hasActionablePullDownChoice(
  actions: readonly NativePullDownAction[],
): boolean {
  return actions.some(
    (action) =>
      !action.disabled &&
      (action.subactions?.length
        ? hasActionablePullDownChoice(action.subactions)
        : true),
  );
}

function childDisabled(children: ReactNode): boolean {
  if (!isValidElement(children)) return false;
  return (children.props as { disabled?: unknown }).disabled === true;
}

function usesFilterReminder(actions: readonly NativePullDownAction[]): boolean {
  return actions.some((action) =>
    action.filterReminder !== undefined ||
    (action.subactions !== undefined && usesFilterReminder(action.subactions)),
  );
}

export function NativePullDownMenu({
  accessibilityLabel,
  actions,
  children,
  disabled = false,
  keepMountedWhenDisabled = false,
  longPress = false,
  onAction,
  onPress,
  style,
  testID,
}: {
  accessibilityLabel?: string;
  actions: readonly NativePullDownAction[];
  children: ReactNode;
  disabled?: boolean;
  keepMountedWhenDisabled?: boolean;
  longPress?: boolean;
  onAction(id: string): void;
  onPress?(): void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const { colors } = useTheme();
  const reminderImage = useNativeMenuReminderImage(usesFilterReminder(actions));
  const isDisabled = disabled || childDisabled(children);
  if (!usesNativePullDownMenu()) return children;
  if (isDisabled && !(Platform.OS === "android" && keepMountedWhenDisabled)) {
    return children;
  }
  if (!hasActionablePullDownChoice(actions))
    return isValidElement<{ disabled?: boolean }>(children)
      ? cloneElement(children, { disabled: true })
      : children;
  if (Platform.OS === "android") {
    return (
      <AnchoredPullDownMenu
        accessibilityLabel={accessibilityLabel}
        actions={actions}
        disabled={isDisabled}
        longPress={longPress}
        onAction={onAction}
        onPress={onPress}
        style={style}
        testID={testID}
      >
        {children}
      </AnchoredPullDownMenu>
    );
  }
  return (
    <MenuView
      actions={actions.map((action) => toMenuAction(action, colors, reminderImage))}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event) onAction(nativeEvent.event);
      }}
      shouldOpenOnLongPress={longPress}
      style={style}
      testID={testID}
    >
      {children}
    </MenuView>
  );
}
