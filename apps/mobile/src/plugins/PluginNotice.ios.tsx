import { useState } from "react";
import { View, useWindowDimensions } from "react-native";
import { Host, HStack, Image, Text, VStack, Button } from "@expo/ui/swift-ui";
import { background, buttonStyle, clipShape, contentShape, controlSize, disabled, fixedSize, font, foregroundStyle, frame, onGeometryChange, padding, shapes } from "@expo/ui/swift-ui/modifiers";
import { iconSize, radius, spacing, useTheme } from "@/theme";
import type { PluginNoticeProps } from "./PluginNotice";

export function PluginNativeNotice({ title, detail, icon = "info", testID, actions, unavailable, compact = false, onPress }: PluginNoticeProps) {
  const { colors } = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const availableWidth = measuredWidth || width - (spacing.lg + spacing.xs) * 2;
  const stackedActions = (actions?.length ?? 0) > 1 || (!unavailable && !!detail) || availableWidth < 340 || fontScale > 1.2;
  const systemImage = icon === "offline" ? "desktopcomputer.trianglebadge.exclamationmark" : icon === "warning" ? "exclamationmark.circle" : "info.circle";
  const buttons = onPress ? actions?.map((action) => <Text key={action.label} testID={action.testID}
    modifiers={[font({ textStyle: "subheadline", weight: "semibold" }), foregroundStyle(colors.textPrimary),
      fixedSize({ horizontal: false, vertical: true })]}>{action.label}</Text>)
    : actions?.map((action) => <Button
    key={action.label} label={action.label} testID={action.testID} onPress={action.onPress}
    modifiers={[buttonStyle("bordered"), controlSize("small"),
      fixedSize(stackedActions ? { horizontal: false, vertical: true } : { horizontal: true, vertical: false }),
      frame({ minHeight: 44 }), disabled(Boolean(action.disabled))]}
  />);
  const notice = <VStack testID={onPress ? (testID ? testID + ".label" : undefined) : testID} alignment="leading" spacing={spacing.sm}
    modifiers={[
      padding({ horizontal: compact ? 0 : spacing.md, vertical: spacing.xs }),
      frame({ minHeight: 48, maxWidth: Infinity, alignment: "leading" }),
      ...(compact ? [] : [background(colors.surfaceChip), clipShape("roundedRectangle", radius.container)]),
      onGeometryChange(({ width: nextWidth }) => setMeasuredWidth((previous) => previous === nextWidth ? previous : nextWidth)),
      ...(onPress ? [contentShape(shapes.rectangle())] : []),
    ]}>
    <HStack alignment={stackedActions ? "top" : "center"} spacing={spacing.sm}>
      <VStack modifiers={[frame({ width: iconSize.md, alignment: "top" })]}>
        <Image systemName={systemImage} size={iconSize.md} modifiers={[foregroundStyle(colors.textSecondary)]} />
      </VStack>
      <VStack alignment="leading" spacing={spacing.sm} modifiers={[frame({ maxWidth: Infinity, alignment: "leading" })]}>
        <Text modifiers={[font({ textStyle: "subheadline" }), foregroundStyle(colors.textPrimary), fixedSize({ horizontal: false, vertical: true })]}>{title}</Text>
        {!unavailable && detail ? <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textSecondary), fixedSize({ horizontal: false, vertical: true })]}>{detail}</Text> : null}
        {stackedActions ? buttons : null}
      </VStack>
      {!stackedActions ? buttons : null}
    </HStack>
  </VStack>;
  return onPress ? <Button testID={testID} onPress={onPress} modifiers={[buttonStyle("plain"), frame({ maxWidth: Infinity, alignment: "leading" })]}>
    {notice}
  </Button> : notice;
}
export function PluginNotice(props: PluginNoticeProps) {
  const { mode } = useTheme();
  const [width, setWidth] = useState(0);
  return (
    <View
      testID={props.testID ? props.testID + ".layout" : undefined}
      collapsable={false}
      style={{ width: "100%", minHeight: 44 }}
      onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
    >
      {width > 0 ? (
        <Host colorScheme={mode} matchContents={{ vertical: true }} style={{ width }}>
          <VStack modifiers={[frame({ width, alignment: "leading" })]}>
            <PluginNativeNotice {...props} />
          </VStack>
        </Host>
      ) : null}
    </View>
  );
}
