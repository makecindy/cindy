import { useNativeGlassButtonStyle } from "@/platform/chrome/nativeGlassButtonStyle.ios";
import { Host } from "@expo/ui";
import {
  BottomSheet,
  Button,
  Divider,
  Group,
  HStack,
  RNHostView,
  Spacer,
  Text,
  VStack,
} from "@expo/ui/swift-ui";
import {
  background,
  buttonStyle,
  contentShape,
  disabled,
  foregroundStyle,
  frame,
  labelStyle,
  lineLimit,
  onGeometryChange,
  padding,
  presentationDetents,
  presentationDragIndicator,
  shapes,
} from "@expo/ui/swift-ui/modifiers";
import { ScrollView, View } from "react-native";
import { useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { radius, spacing, useTheme } from "@/theme";
import type {
  SessionDetailsAction,
  SessionDetailsNativeProps,
} from "./SessionDetailsNative";
import { useNativeSheetPresentation } from "./nativeModalPresentation";

export function SessionDetailsNative({
  visible,
  title,
  backLabel,
  onClose,
  onClosed,
  onBack,
  children,
  footer,
  pinnedTop,
  renderScrollContent,
  contentPaddingTop = spacing.lg,
}: SessionDetailsNativeProps) {
  const { colors, mode } = useTheme();
  const [scrollViewport, setScrollViewport] = useState<number>();
  const [detent, setDetent] = useState<"medium" | "large">("medium");
  const { bottom: bottomInset } = useSafeAreaInsets();
  const presentation = useNativeSheetPresentation({
    kind: "details-sheet",
    name: "session.details",
    visible,
    awaitDismiss: true,
  });
  return (
    <Host
      colorScheme={mode}
      seedColor={colors.textPrimary}
      pointerEvents="none"
      style={{ position: "absolute" }}
    >
      <BottomSheet
        isPresented={visible}
        onIsPresentedChange={(presented) => {
          if (!presented) {
            if (visible) presentation.markCloseRequested();
            onClose();
          }
        }}
        onDismiss={() => {
          setDetent("medium");
          presentation.markDismissed();
          onClosed?.();
        }}
      >
        <Group
          modifiers={[
            presentationDetents(["medium", "large"], { selection: detent, onSelectionChange: value => { if (value === "medium" || value === "large") setDetent(value); } }),
            presentationDragIndicator("visible"),
          ]}
        >
          <VStack
            spacing={0}
            modifiers={[frame({ maxWidth: Infinity, maxHeight: Infinity })]}
          >
            <SessionDetailsNativeHeading title={title} backLabel={backLabel} onBack={onBack} />
            {/* Extend the viewport through the sheet's bottom safe area. Keep the
                inset inside scroll content, not as an empty strip below its clip. */}
            <Group modifiers={[
              padding({ bottom: footer ? 0 : -bottomInset }),
              onGeometryChange(({ height }) => {
                // Native medium sheets can lay out their content at the large detent's
                // height and clip it at the window edge. Give the list the visible viewport.
                const viewport = Math.round(height);
                if (viewport > 0) setScrollViewport(viewport);
              }),
            ]}>
              <RNHostView>
                <View style={{ flex: 1, maxHeight: renderScrollContent ? scrollViewport : undefined }}>
                  {pinnedTop}
                  {renderScrollContent ? renderScrollContent({
                    style: { flex: 1 },
                    keyboardShouldPersistTaps: "handled",
                    contentContainerStyle: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xxl + bottomInset },
                  }) : (
                    <ScrollView
                      keyboardShouldPersistTaps="handled"
                      contentContainerStyle={{
                        padding: spacing.lg,
                        paddingTop: contentPaddingTop,
                        paddingBottom: spacing.xxl + (footer ? 0 : bottomInset),
                      }}
                    >
                      {children}
                    </ScrollView>
                  )}
                </View>
              </RNHostView>
            </Group>
            {/* Let SwiftUI reserve the footer's intrinsic height above its keyboard
                safe area. A footer inside the filling RN host can overflow the
                native viewport when the sheet changes detents. */}
            {footer ? (
              <RNHostView matchContents>
                <View style={{ padding: spacing.lg }}>{footer}</View>
              </RNHostView>
            ) : null}
          </VStack>
        </Group>
      </BottomSheet>
    </Host>
  );
}

export function SessionDetailsNativeActions({
  actions,
}: {
  actions: SessionDetailsAction[];
}) {
  const { colors, mode } = useTheme();
  const [width, setWidth] = useState(0);
  if (!actions.length) return null;
  return (
    <View
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={{ alignSelf: "stretch", paddingTop: spacing.lg }}
    >
      {width > 0 ? (
        <Host
          key={width}
          colorScheme={mode}
          matchContents={{ vertical: true }}
          style={{ width }}
        >
          <VStack
            spacing={0}
            modifiers={[
              frame({ width }),
              background(
                colors.surfaceTranslucent,
                shapes.roundedRectangle({ cornerRadius: radius.container }),
              ),
            ]}
          >
            {actions.map((action, index) => (
              <Group key={action.testID}>
                {index > 0 ? (
                  <Divider modifiers={[padding({ leading: spacing.lg })]} />
                ) : null}
                {action.trailingAction ? (
                  <HStack
                    spacing={0}
                    modifiers={[frame({ width }), frame({ minHeight: 48 })]}
                  >
                    <Button
                      onPress={action.onPress}
                      testID={action.testID}
                      modifiers={[
                        buttonStyle("plain"),
                        disabled(!!action.disabled),
                      ]}
                    >
                      <Text
                        modifiers={[
                          foregroundStyle(
                            action.danger ? colors.destructive : colors.textPrimary,
                          ),
                          frame({ minHeight: 48 }),
                          frame({
                            width: Math.max(0, width - 48 - spacing.lg - spacing.xs),
                            alignment: "leading",
                          }),
                          padding({ leading: spacing.lg, trailing: spacing.xs }),
                          // Apply after sizing the label so empty row space receives taps too.
                          contentShape(shapes.rectangle()),
                        ]}
                      >
                        {action.label}
                      </Text>
                    </Button>
                    <Button
                      label={action.trailingAction.label}
                      systemImage={action.trailingAction.systemImage ?? "xmark"}
                      onPress={action.trailingAction.onPress}
                      testID={action.trailingAction.testID}
                      modifiers={[
                        labelStyle("iconOnly"),
                        buttonStyle("plain"),
                        foregroundStyle(
                          action.trailingAction.danger
                            ? colors.destructive
                            : colors.textSecondary,
                        ),
                        disabled(!!action.trailingAction.disabled),
                        frame({ width: 48, height: 48 }),
                        contentShape(shapes.rectangle()),
                      ]}
                    />
                  </HStack>
                ) : (
                  <Button
                    onPress={action.onPress}
                    testID={action.testID}
                    modifiers={[
                      buttonStyle("plain"),
                      disabled(!!action.disabled),
                    ]}
                  >
                    <Text
                      modifiers={[
                        foregroundStyle(
                          action.danger ? colors.destructive : colors.textPrimary,
                        ),
                        frame({ minHeight: 48 }),
                        frame({
                          width: Math.max(0, width - spacing.lg * 2),
                          alignment: "leading",
                        }),
                        padding({ leading: spacing.lg, trailing: spacing.lg }),
                        // Apply after sizing the label so empty row space receives taps too.
                        contentShape(shapes.rectangle()),
                      ]}
                    >
                      {action.label}
                    </Text>
                  </Button>
                )}
              </Group>
            ))}
          </VStack>
        </Host>
      ) : null}
    </View>
  );
}

export function SessionDetailsNativeHeading({
  title,
  backLabel,
  onBack,
}: Pick<SessionDetailsNativeProps, 'title' | 'backLabel' | 'onBack'>) {
  const glassStyle = useNativeGlassButtonStyle({ shape: 'circle' });
  return (
    <HStack
      modifiers={[
        padding({
          top: spacing.lg,
          bottom: spacing.sm,
          leading: spacing.lg,
          trailing: spacing.lg,
        }),
      ]}
    >
      {onBack ? (
        <Button
          label={backLabel}
          systemImage="chevron.backward"
          onPress={onBack}
          modifiers={[
            labelStyle('iconOnly'),
            ...glassStyle,
            frame({ width: 44, height: 44 }),
          ]}
        />
      ) : (
        <Spacer modifiers={[frame({ width: 44 })]} />
      )}
      <Spacer />
      <Text modifiers={[lineLimit(1)]}>{title}</Text>
      <Spacer />
      <Spacer modifiers={[frame({ width: 44, height: 44 })]} />
    </HStack>
  );
}
