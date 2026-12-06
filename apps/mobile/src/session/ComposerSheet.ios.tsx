import { iconSize } from '@/theme';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Host } from "@expo/ui";
import {
  BottomSheet,
  Form,
  List,
  Button,
  Group,
  HStack,
  Image,
  RNHostView,
  ScrollView,
  Spacer,
  Text,
  VStack,
  ZStack,
  Overlay,
} from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  accessibilityElement,
  accessibilityHidden,
  disabled,
  environment,
  opacity,
  scrollDisabled,
  contentShape,
  containerRelativeFrame,
  onGeometryChange,
  shapes,
  buttonStyle,
  font,
  foregroundStyle,
  frame,
  id,
  padding,
  presentationDetents,
  interactiveDismissDisabled,
  presentationDragIndicator,
  scrollContentBackground,
  listStyle,
  scrollDismissesKeyboard,
} from "@expo/ui/swift-ui/modifiers";
import { useTranslation } from "react-i18next";
import { ScrollView as RNScrollView, View, useWindowDimensions } from "react-native";
import { useTheme } from "@/theme";
import type { ComposerSheetProps } from "./ComposerSheet";
import { CompanionNativeContent } from "./CompanionNativeContent.ios";
import {
  NATIVE_SHEET_DISMISS_FALLBACK_MS,
  useNativeSheetPresentation,
} from "./nativeModalPresentation";

/** One native presentation; secondary pages replace content without a second backdrop. */
export function ComposerSheet({
  visible,
  onClose,
  onClosed: onClosedProp,
  title,
  onBack,
  backDisabled = false,
  backLabel,
  headerTrailing,
  children,
  aboveContent,
  aboveContentTitle,
  footer,
  testID,
  initialSnap,
  nativeContent,
  contentScrolls,
  nativeList,
  nativeEditMode,
  nativeHeader,
  nativeRoot,
  preventDismiss = false,
  largeOnly: largeOnlyRequested = false,
  nativeContentModifiers,
  nativeContentOverlay,
}: ComposerSheetProps) {
  const { mode, colors } = useTheme();
  const { t } = useTranslation();
  const { width, height } = useWindowDimensions();
  const [sheetWidth, setSheetWidth] = useState(0);
  // Keep SwiftUI content mounted only while presented or playing the UIKit dismiss transition.
  // Once dismissed (onDismiss or fallback timeout), unmount the Form/RNHostView tree so hidden
  // sheets cost nothing while the parent streams tokens or handles typing.
  const [contentMounted, setContentMounted] = useState(visible);
  if (visible && !contentMounted) setContentMounted(true);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  useEffect(() => {
    if (visible || !contentMounted) return;
    const timer = setTimeout(() => {
      if (!visibleRef.current) setContentMounted(false);
    }, NATIVE_SHEET_DISMISS_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [visible, contentMounted]);
  const presentation = useNativeSheetPresentation({
    kind: 'composer-sheet',
    name: testID,
    visible,
    awaitDismiss: true,
  });
  const onClosed = useCallback(() => {
    presentation.markDismissed();
    if (!visibleRef.current) setContentMounted(false);
    onClosedProp?.();
  }, [onClosedProp, presentation]);
  // UIKit disables the medium detent in compact-height landscape. Never bind
  // selection to an unavailable detent, including after rotating an open sheet.
  const landscape = width > height;
  // The hosted RN tree keeps its first detent's layout, so a pinned footer is pushed below a
  // medium sheet or under the home indicator after resizing. Such sheets always open large.
  const largeOnly = landscape || largeOnlyRequested || (!!contentScrolls && !!footer);
  const editModeModifiers = nativeEditMode === undefined
    ? []
    : [environment('editMode', nativeEditMode ? 'active' : 'inactive')];
  const renderContent = visible || contentMounted;
  return (
    <Host
      colorScheme={mode}
      seedColor={colors.textPrimary}
      pointerEvents="none"
      style={{ position: "absolute" }}
    >
      <BottomSheet
        isPresented={visible}
        onIsPresentedChange={(open) => {
          if (!open && visible) {
            presentation.markCloseRequested();
            onClose();
          }
        }}
        onDismiss={onClosed}
      >
        {renderContent ? (
        <Group
          modifiers={[
            presentationDetents(largeOnly ? ["large"] : ["medium", "large"], { selection: largeOnly || initialSnap === "full" ? "large" : "medium" }),
            presentationDragIndicator("visible"),
            interactiveDismissDisabled(preventDismiss),
          ]}
        >
          <VStack
            spacing={0}
            modifiers={[
              frame({ maxWidth: Infinity, maxHeight: Infinity }),
              containerRelativeFrame({ axes: 'horizontal' }),
              onGeometryChange(size => { if (size.width > 0) setSheetWidth(size.width); }),
            ]}
          >
            {title || onBack ? <HStack
              modifiers={[
                padding({ top: 12, leading: 20, trailing: 20, bottom: 8 }),
                frame({ minHeight: 52 }),
              ]}
            >
              {onBack ? (
                <Button onPress={onBack} modifiers={[buttonStyle("plain"), disabled(backDisabled), accessibilityLabel(backLabel ?? t("interaction.contextSheet.backAccessibility"))]}>
                  <Image size={iconSize.lg} systemName="chevron.left" modifiers={[frame({ width: 44, height: 44 }), contentShape(shapes.rectangle())]} />
                </Button>
              ) : null}
              <Spacer />
              <Text modifiers={[font({ textStyle: "headline" })]}>{title}</Text>
              <Spacer />
              {headerTrailing ?? (onBack ? <Spacer modifiers={[frame({ width: 44 })]} /> : null)}
            </HStack> : null}
            {!nativeRoot && nativeHeader}
            {aboveContent && aboveContentTitle ? (
              <Text modifiers={[
                font({ textStyle: "subheadline" }),
                foregroundStyle(colors.textSecondary),
                frame({ maxWidth: Infinity, alignment: "leading" }),
                padding({ top: 24, leading: 36, trailing: 36, bottom: 12 }),
              ]}>{aboveContentTitle}</Text>
            ) : null}
            {aboveContent ? (
              // Constrain the photo strip to the presented sheet, which can be
              // narrower than the window on Duo/iPad and in landscape.
              <RNHostView matchContents>
                <View style={{ width: sheetWidth, paddingHorizontal: 20, paddingTop: aboveContentTitle ? 0 : 24 }}>
                  {sheetWidth > 0 ? aboveContent : null}
                </View>
              </RNHostView>
            ) : null}
            {nativeContent && nativeRoot ? (
              <ZStack
                modifiers={[frame({ maxWidth: Infinity, maxHeight: Infinity })]}
              >
                <VStack
                  spacing={0}
                  modifiers={[
                    frame({ maxWidth: Infinity, maxHeight: Infinity }),
                    opacity(nativeRoot.active ? 1 : 0),
                    disabled(!nativeRoot.active),
                    scrollDisabled(!nativeRoot.active),
                    accessibilityElement(
                      nativeRoot.active ? "contain" : "ignore",
                    ),
                    accessibilityHidden(!nativeRoot.active),
                  ]}
                >
                  {nativeRoot.header}
                  <Form
                    testID={testID ? `${testID}.list` : undefined}
                    initialScrollTargetId={nativeRoot.initialScrollTargetId}
                    modifiers={[
                      ...editModeModifiers,
                      containerRelativeFrame({ axes: 'horizontal' }),
                      scrollContentBackground("hidden"),
                      scrollDismissesKeyboard("interactively"),
                      ...((nativeRoot.scrollModifiers ?? []) as never[]),
                      ...(nativeRoot.scrollResetKey ? [id(nativeRoot.scrollResetKey)] : []),
                    ]}
                  >
                    {nativeRoot.content}
                  </Form>
                </VStack>
                {!nativeRoot.active ? (
                  <VStack
                    spacing={0}
                    modifiers={[
                      frame({ maxWidth: Infinity, maxHeight: Infinity }),
                    ]}
                  >
                    {nativeHeader}
                    <Form
                      testID={testID}
                      modifiers={[...editModeModifiers, containerRelativeFrame({ axes: 'horizontal' }), scrollContentBackground("hidden"), scrollDismissesKeyboard("interactively")]}
                    >
                      {children}
                    </Form>
                  </VStack>
                ) : null}
              </ZStack>
            ) : nativeContent && nativeList ? (
              <List testID={testID} modifiers={[
                ...editModeModifiers,
                containerRelativeFrame({ axes: 'horizontal' }),
                listStyle("plain"),
                scrollContentBackground("hidden"),
                scrollDismissesKeyboard("interactively"),
              ]}>
                {children}
              </List>
            ) : nativeContent ? (() => {
              const form = (
                <Form testID={testID} modifiers={[
                  ...editModeModifiers,
                  containerRelativeFrame({ axes: 'horizontal' }),
                  scrollContentBackground("hidden"),
                  scrollDismissesKeyboard("interactively"),
                  ...(aboveContent ? [padding({ top: -12 })] : []),
                  ...((nativeContentModifiers ?? []) as never[]),
                ]}>
                  {children}
                </Form>
              );
              return nativeContentOverlay ? (
                <Overlay alignment="bottom">
                  {form}
                  <Overlay.Content>{nativeContentOverlay}</Overlay.Content>
                </Overlay>
              ) : form;
            })() : contentScrolls ? (
              <RNHostView>
                <View style={{ flex: 1 }} testID={testID}>
                  <RNScrollView
                    keyboardShouldPersistTaps="handled"
                    keyboardDismissMode="interactive"
                    contentContainerStyle={{
                      paddingHorizontal: 16,
                      paddingBottom: 16,
                    }}
                  >
                    {children}
                  </RNScrollView>
                  {footer ? (
                    <View style={{ padding: 16 }}>{footer}</View>
                  ) : null}
                </View>
              </RNHostView>
            ) : (
              <>
                {/* Native scrolling keeps the viewport aligned with the sheet detent. */}
                <ScrollView modifiers={[scrollDismissesKeyboard("interactively")]}>
                  <CompanionNativeContent>
                    <View testID={testID} style={{ paddingHorizontal: 16, paddingBottom: 16 }}>
                      {children}
                    </View>
                  </CompanionNativeContent>
                </ScrollView>
                {footer ? (
                  <CompanionNativeContent>
                    <View style={{ padding: 16 }}>{footer}</View>
                  </CompanionNativeContent>
                ) : null}
              </>
            )}
            {nativeContent && footer ? (
              <Group
                modifiers={[padding({ leading: 20, trailing: 20, bottom: 12 })]}
              >
                {footer}
              </Group>
            ) : null}
          </VStack>
        </Group>
        ) : null}
      </BottomSheet>
    </Host>
  );
}
