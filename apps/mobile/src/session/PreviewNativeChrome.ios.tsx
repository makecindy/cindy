import { useEffect, useMemo, useLayoutEffect, useRef, type ReactNode } from "react";
import { Stack } from "expo-router";
import { SystemNavigationBack, useSystemNavigationBack } from "@/platform/chrome/SystemNavigationBack";
import { View } from "react-native";
import { GlassView } from "expo-glass-effect";
import { useLiquidGlassAvailable } from "./useLiquidGlassAvailable";
import { Host } from "@expo/ui";
import {
  Button,
  HStack,
  Image,
  Menu,
  ProgressView,
  Text as NativeText,
} from "@expo/ui/swift-ui";
import {
  accessibilityHint,
  accessibilityLabel,
  buttonStyle,
  contentShape,
  disabled,
  font,
  frame,
  labelStyle,
  lineLimit,
  menuIndicator,
  menuOrder,
  menuStyle,
  padding,
  shapes,
  truncationMode,
} from "@expo/ui/swift-ui/modifiers";
import { NativeChromeButton } from "@/platform/chrome/NativeChromeButton.ios";
import {
  useNativeGlassButtonStyle,
  useNativeGlassGroupStyle,
} from "@/platform/chrome/nativeGlassButtonStyle.ios";
import { iconSize, navigationChrome, spacing, typeScale, useTheme } from "@/theme";
import {
  PreviewNativeGroupContext,
  type NativePreviewButtonProps,
  type NativePreviewHeaderProps,
} from "./PreviewNativeChrome.types";

export const NATIVE_PREVIEW_CHROME = true;

const SIZE = navigationChrome.target;
const MAX_TITLE_WIDTH = 560;

function useHostProps() {
  const { colors, mode } = useTheme();
  return { colorScheme: mode, seedColor: colors.textPrimary, ignoreSafeArea: "all" } as const;
}

export function NativePreviewButton({
  label,
  systemImage,
  onPress,
  disabled: off = false,
  testID,
  hint,
  title,
}: NativePreviewButtonProps) {
  return (
    <Button
      label={title ?? label}
      systemImage={systemImage}
      onPress={onPress}
      testID={testID}
      modifiers={[
        labelStyle(title ? "titleAndIcon" : "iconOnly"),
        buttonStyle("borderless"),
        font({ size: title ? typeScale.footnote : iconSize.action, ...(title ? { weight: "medium" as const } : {}) }),
        ...(title ? [padding({ horizontal: spacing.md }), frame({ height: SIZE })] : [frame({ width: SIZE, height: SIZE })]),
        disabled(off),
        accessibilityLabel(label),
        ...(hint ? [accessibilityHint(hint)] : []),
      ]}
    />
  );
}

export function NativePreviewLabel({ text }: { text: string }) {
  return (
    <NativeText
      modifiers={[
        font({ size: typeScale.footnote, weight: "medium" }),
        lineLimit(1),
        padding({ horizontal: spacing.xs }),
        frame({ height: SIZE }),
      ]}
    >
      {text}
    </NativeText>
  );
}

export function NativePreviewGroup({ children }: { children: ReactNode }) {
  const host = useHostProps();
  const groupStyle = useNativeGlassGroupStyle();
  return (
    <PreviewNativeGroupContext.Provider value>
      <Host {...host} matchContents>
        <HStack spacing={0} modifiers={groupStyle}>
          {children}
        </HStack>
      </Host>
    </PreviewNativeGroupContext.Provider>
  );
}

export function NativePreviewLoadingPill({
  label,
  testID,
}: {
  label: string;
  testID?: string;
}) {
  const host = useHostProps();
  const groupStyle = useNativeGlassGroupStyle();
  return (
    <Host {...host} matchContents>
      <HStack
        spacing={spacing.sm}
        testID={testID}
        modifiers={[
          padding({ horizontal: spacing.lg }),
          frame({ height: SIZE }),
          accessibilityLabel(label),
          ...groupStyle,
        ]}
      >
        <ProgressView />
        <NativeText modifiers={[font({ size: typeScale.footnote }), lineLimit(1)]}>
          {label}
        </NativeText>
      </HStack>
    </Host>
  );
}

export function NativePreviewHeader({
  accessory,
  pageTitle,
  name,
  onClose,
  closeLabel,
  closeDisabled,
  closeTestID,
  moreLabel,
  onMenuTouch,
  onRailMenu,
  actions,
  standalone = true,
}: NativePreviewHeaderProps) {
  const host = useHostProps();
  const groupStyle = useNativeGlassGroupStyle();
  const glass = useLiquidGlassAvailable();
  const { colors, mode } = useTheme();
  const circleStyle = useNativeGlassButtonStyle({ shape: "circle" });
  const rail = useSystemNavigationBack() && !standalone;
  const currentActions = useRef(actions);
  useLayoutEffect(() => { currentActions.current = actions; }, [actions]);
  const railMenuChange = useRef(onRailMenu);
  useLayoutEffect(() => { railMenuChange.current = onRailMenu; }, [onRailMenu]);
  useEffect(() => {
    if (!rail) return;
    railMenuChange.current?.(true);
    return () => railMenuChange.current?.(false);
  }, [rail]);
  const menuSignature = JSON.stringify(actions.map(({ key, label, disabled }) => ({ key, label, disabled })));
  const railMenu = useMemo(() => {
    const items = JSON.parse(menuSignature) as Array<{ key: string; label: string; disabled?: boolean }>;
    return <Stack.Toolbar placement="right">
      <Stack.Toolbar.Menu icon="ellipsis" title={moreLabel}>
        {items.map(item => <Stack.Toolbar.MenuAction key={item.key} disabled={item.disabled}
          onPress={() => currentActions.current.find(action => action.key === item.key)?.onPress()}>
          {item.label}
        </Stack.Toolbar.MenuAction>)}
      </Stack.Toolbar.Menu>
    </Stack.Toolbar>;
  }, [menuSignature, moreLabel]);
  return (
    <View pointerEvents="box-none" style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
      {!standalone ? <SystemNavigationBack close onPress={onClose} label={closeLabel} disabled={closeDisabled} /> : null}
      {rail ? railMenu : null}
      {!rail ? <NativeChromeButton
        label={closeLabel}
        systemImage="xmark"
        onPress={onClose}
        disabled={closeDisabled}
        testID={closeTestID}
      /> : null}
      <View pointerEvents={pageTitle ? "box-none" : "none"} style={{ flex: 1, minWidth: 0, alignItems: "center" }}>
        {pageTitle ? (
          <View style={{ maxWidth: "100%", borderRadius: SIZE / 2, overflow: "hidden", backgroundColor: glass ? undefined : colors.surfaceElevated }}>
            {glass && <GlassView pointerEvents="none" colorScheme={mode} glassEffectStyle="regular" tintColor={colors.surfaceTranslucent}
              style={{ position: "absolute", inset: 0, borderRadius: SIZE / 2 }} />}
            {pageTitle}
          </View>
        ) : name === undefined ? null : (
          <Host {...host} style={{ width: "100%", maxWidth: MAX_TITLE_WIDTH, height: SIZE }}>
            <NativeText
              testID="preview.title"
              modifiers={[
                font({ size: typeScale.body, weight: "semibold" }),
                lineLimit(1),
                truncationMode("tail"),
                accessibilityLabel(name),
                padding({ horizontal: spacing.lg }),
                frame({ height: SIZE }),
                ...groupStyle,
                frame({ minWidth: 0, maxWidth: Infinity }),
              ]}
            >
              {name}
            </NativeText>
          </Host>
        )}
      </View>
      {accessory}
      {!rail ? <View onTouchStart={onMenuTouch}>
        <Host {...host} style={{ width: SIZE, height: SIZE }}>
          <Menu
            testID="preview.more"
            label={<Image systemName="ellipsis" size={iconSize.action}
              modifiers={[frame({ width: SIZE, height: SIZE }), contentShape(shapes.circle())]} />}
            modifiers={[
              menuStyle("button"),
              menuIndicator("hidden"),
              ...circleStyle,
              menuOrder("fixed"),
              accessibilityLabel(moreLabel),
            ]}
          >
            {actions.map((action) => (
              <Button
                key={action.key}
                label={action.label}
                onPress={action.onPress}
                modifiers={[disabled(!!action.disabled)]}
              />
            ))}
          </Menu>
        </Host>
      </View> : null}
    </View>
  );
}
