import { useNativeGlassGroupStyle } from "@/platform/chrome/nativeGlassButtonStyle.ios";
import type { ComponentProps } from "react";
import { ScrollView, View, useWindowDimensions } from "react-native";
import { Host } from "@expo/ui";
import {
  BottomSheet,
  Button,
  Group,
  HStack,
  Popover,
  RNHostView,
  Spacer,
  VStack,
} from "@expo/ui/swift-ui";
import {
  accessibilityAddTraits,
  accessibilityElement,
  accessibilityLabel,
  background,
  buttonStyle,
  contentShape,
  disabled,
  frame,
  padding,
  presentationDetents,
  presentationDragIndicator,
  shapes,
} from "@expo/ui/swift-ui/modifiers";
import { Keyboard, SlidersHorizontal } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  lineHeight,
  navigationChrome,
  fontWeight,
  iconSize,
  iconStroke,
  spacing,
  typeScale,
  useTheme,
} from "@/theme";
import { useLiquidGlassAvailable } from "@/session/useLiquidGlassAvailable";
import { useNativeSheetPresentation } from "@/session/nativeModalPresentation";
import { Text as AppText } from "@/components/AppText";
import { RemoteDesktopPanelButton } from "./RemoteDesktopPanelButton";
import {
  AllWindowsIcon,
  ShowDesktopIcon,
  WorkspaceLeftIcon,
  WorkspaceRightIcon,
  OmarchyMenuIcon,
} from "./RemoteDesktopIcons";
import type {
  RemoteDesktopPanel as Panel,
  RemoteDesktopToolbar as Toolbar,
} from "./RemoteDesktopChrome";

const target = navigationChrome.target;
const inset = 0;
const breadth = target + inset * 2;

export function RemoteDesktopToolbar(props: ComponentProps<typeof Toolbar>) {
  const { colors, mode } = useTheme();
  const clearPalette = navigationChrome.clear[mode];
  const { t } = useTranslation();
  const groupStyle = useNativeGlassGroupStyle("clear");
  const glass = useLiquidGlassAvailable();
  const allActions: Array<{
    key: string;
    Icon: typeof Keyboard;
    onPress(): void;
    disabled: boolean;
    selected: boolean;
    label?: string;
  }> = [
    {
      key: props.onWorkspaceLeft ? "workspaceLeft" : "allWindows",
      Icon: props.onWorkspaceLeft ? WorkspaceLeftIcon : AllWindowsIcon,
      onPress: props.onWorkspaceLeft ?? props.onWindows,
      disabled: !props.canControl,
      selected: false,
    },
    {
      key: props.onWorkspaceRight ? "workspaceRight" : "showDesktop",
      Icon: props.onWorkspaceRight ? WorkspaceRightIcon : ShowDesktopIcon,
      onPress: props.onWorkspaceRight ?? props.onDesktop,
      disabled: !props.canControl,
      selected: false,
    },
    ...(props.onOmarchyMenu
      ? [
          {
            key: "omarchyMenu",
            Icon: OmarchyMenuIcon,
            onPress: props.onOmarchyMenu,
            disabled: !props.canControl,
            selected: false,
          },
        ]
      : []),
    {
      key: "keyboard",
      Icon: Keyboard,
      onPress: props.onKeyboard,
      disabled: !props.canControl,
      selected: props.keyboard,
    },
    {
      key: "operations",
      Icon: SlidersHorizontal,
      onPress: props.onOperations,
      disabled: false,
      selected: props.operations,
    },
  ];
  const device = props.device;
  const actions = device
    ? [
        ...device.buttons.map((button) => ({
          key: button.key,
          Icon: button.icon,
          onPress: button.press,
          disabled: !props.canControl,
          selected: false,
          label: button.label,
        })),
        ...allActions.filter(
          ({ key }) => (key === "keyboard" && device.keyboard) || key === "operations",
        ),
      ]
    : props.windowOnly
      ? allActions.filter(({ key }) => key === "keyboard" || key === "operations")
      : allActions;
  const length = target * actions.length + inset * 2;
  const Stack = props.landscape ? VStack : HStack;
  return (
    <Host
      colorScheme={mode}
      seedColor={glass ? clearPalette.foreground : colors.textPrimary}
      ignoreSafeArea="all"
      testID="remoteDesktop.toolbar"
      style={{
        width: props.landscape ? breadth : length,
        height: props.landscape ? length : breadth,
      }}
    >
      <Stack
        spacing={0}
        modifiers={[
          padding({ all: inset }),
          ...groupStyle,
        ]}
      >
        {(props.landscape ? [...actions].reverse() : actions).map(
          ({ key, Icon, onPress, disabled: unavailable, selected, label }) => (
            <Button
              key={key}
              onPress={onPress}
              testID={`remoteDesktop.${key}`}
              modifiers={[
                buttonStyle("borderless"),
                disabled(unavailable),
                frame({ width: target, height: target }),
                ...(selected
                  ? [background(glass ? clearPalette.selected : colors.surfaceChip, shapes.circle())]
                  : []),
                accessibilityElement("ignore"),
                accessibilityLabel(label ?? t(`remoteDesktop.${key}`)),
                accessibilityAddTraits(
                  selected ? ["isButton", "isSelected"] : ["isButton"],
                ),
              ]}
            >
              <VStack
                modifiers={[
                  frame({ width: target, height: target }),
                  contentShape(shapes.rectangle()),
                ]}
              >
                <RNHostView>
                  <View
                    pointerEvents="none"
                    style={{
                      flex: 1,
                      alignItems: "center",
                      justifyContent: "center",
                      opacity: unavailable ? 0.4 : 1,
                    }}
                  >
                    <Icon
                      size={iconSize.action}
                      strokeWidth={iconStroke.regular}
                      color={glass ? clearPalette.foreground : colors.textPrimary}
                    />
                  </View>
                </RNHostView>
              </VStack>
            </Button>
          ),
        )}
      </Stack>
    </Host>
  );
}

export function RemoteDesktopPanel(props: ComponentProps<typeof Panel>) {
  const { colors, mode } = useTheme();
  const { t } = useTranslation();
  const size = useWindowDimensions();
  const safe = useSafeAreaInsets();
  const visible = props.visible ?? true;
  const presentation = useNativeSheetPresentation({
    kind: "details-sheet",
    name: "remote-desktop-panel",
    visible,
    awaitDismiss: !props.landscape,
  });
  const toolbarOnLeft = props.toolbarOnLeft ?? false;
  const length = target * (props.toolbarActionCount ?? 4) + inset * 2;
  const preferredPanelHeight = Math.max(
    target,
    size.height - safe.top - safe.bottom - spacing.lg,
  );
  const railTop =
    safe.top + Math.max(0, (size.height - safe.top - safe.bottom - length) / 2);
  const content = (
    <RNHostView>
      <View
        collapsable={false}
        style={{ flex: 1 }}
        testID="remoteDesktop.panelContentRoot"
      >
        <View
          style={{
            flexShrink: 0,
            flexDirection: "row",
            alignItems: "center",
            padding: spacing.md,
            gap: spacing.sm,
          }}
        >
          <View style={{ width: target, height: target }}>
            {props.onBack && (
              <RemoteDesktopPanelButton
                back
                label={t("remoteDesktop.back")}
                onPress={props.onBack}
              />
            )}
          </View>
          <View style={{ flex: 1, alignItems: "center" }}>
            <AppText
              accessibilityRole="header"
              style={{
                color: colors.textPrimary,
                fontSize: typeScale.body,
                lineHeight: lineHeight.body,
                fontWeight: fontWeight.semibold,
              }}
            >
              {props.title}
            </AppText>
            <AppText
              numberOfLines={1}
              style={{
                color: colors.textPrimary,
                fontSize: typeScale.caption,
                lineHeight: lineHeight.caption,
              }}
            >
              {props.caption}
            </AppText>
          </View>
          <View style={{ width: target, height: target }} />
        </View>
        <ScrollView
          key={props.page}
          testID="remoteDesktop.panelScroll"
          style={{ flex: 1, minHeight: 0 }}
          removeClippedSubviews={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            paddingHorizontal: spacing.lg,
            paddingTop: spacing.lg,
            paddingBottom: spacing.lg + (props.landscape ? 0 : safe.bottom),
            gap: spacing.xl,
          }}
        >
          {props.children}
          {props.footer}
        </ScrollView>
      </View>
    </RNHostView>
  );
  const onPresented = (presented: boolean) => {
    if (!presented) {
      presentation.markCloseRequested();
      props.onClose();
    }
  };
  if (props.landscape)
    return (
      <Host
        key="popover"
        colorScheme={mode}
        seedColor={colors.textPrimary}
        ignoreSafeArea="all"
        pointerEvents="none"
        style={{
          position: "absolute",
          left: toolbarOnLeft ? spacing.lg + inset : undefined,
          right: toolbarOnLeft ? undefined : spacing.lg + inset,
          top: railTop + inset,
          ...(props.railAnchor ?? {}),
          width: target,
          height: target,
        }}
      >
        <Popover
          isPresented={visible}
          onIsPresentedChange={onPresented}
          attachmentAnchor={toolbarOnLeft ? "trailing" : "leading"}
          arrowEdge={toolbarOnLeft ? "leading" : "trailing"}
        >
          <Popover.Trigger>
            <Spacer modifiers={[frame({ width: target, height: target })]} />
          </Popover.Trigger>
          <Popover.Content>
            <Group
              modifiers={[
                frame({
                  width: Math.min(
                    360,
                    size.width - safe.left - safe.right - breadth - spacing.lg,
                  ),
                }),
                frame({
                  minHeight: target,
                  idealHeight: preferredPanelHeight,
                  maxHeight: preferredPanelHeight,
                }),
              ]}
            >
              {content}
            </Group>
          </Popover.Content>
        </Popover>
      </Host>
    );
  return (
    <Host
      key="sheet"
      colorScheme={mode}
      seedColor={colors.textPrimary}
      pointerEvents="none"
      style={{ position: "absolute" }}
    >
      <BottomSheet
        isPresented={visible}
        onDismiss={presentation.markDismissed}
        onIsPresentedChange={onPresented}
      >
        <Group
          modifiers={[
            presentationDetents(["medium", "large"]),
            presentationDragIndicator("visible"),
          ]}
        >
          {content}
        </Group>
      </BottomSheet>
    </Host>
  );
}
