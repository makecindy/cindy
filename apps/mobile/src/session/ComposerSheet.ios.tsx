import { iconSize } from '@/theme';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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

const HOST_STYLE = { position: "absolute" } as const;
const SHEET_VSTACK_BASE_MODIFIERS = [
  frame({ maxWidth: Infinity, maxHeight: Infinity }),
  containerRelativeFrame({ axes: 'horizontal' }),
];
const ZSTACK_MODIFIERS = [frame({ maxWidth: Infinity, maxHeight: Infinity })];
const HEADER_HSTACK_MODIFIERS = [
  padding({ top: 12, leading: 20, trailing: 20, bottom: 8 }),
  frame({ minHeight: 52 }),
];
const HEADLINE_FONT_MODIFIERS = [font({ textStyle: "headline" })];
const BACK_CHEVRON_MODIFIERS = [frame({ width: 44, height: 44 }), contentShape(shapes.rectangle())];
const BACK_TRAILING_SPACER_MODIFIERS = [frame({ width: 44 })];
const FOOTER_GROUP_MODIFIERS = [padding({ leading: 20, trailing: 20, bottom: 12 })];
const SCROLL_VIEW_MODIFIERS = [scrollDismissesKeyboard("interactively")];
const EMPTY_MODIFIERS: never[] = [];

export const ComposerSheet = memo(function ComposerSheet({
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
  const [contentMounted, setContentMounted] = useState(visible);
  if (visible && !contentMounted) setContentMounted(true);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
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
  const handleIsPresentedChange = useCallback((open: boolean) => {
    if (!open && visibleRef.current) {
      presentation.markCloseRequested();
      onCloseRef.current();
    }
  }, [presentation]);
  const handleSheetGeometryChange = useCallback((size: { width: number }) => {
    if (size.width > 0) setSheetWidth(size.width);
  }, []);
  const landscape = width > height;
  const largeOnly = landscape || largeOnlyRequested || (!!contentScrolls && !!footer);
  const hasAboveContent = Boolean(aboveContent);
  const groupModifiers = useMemo(
    () => [
      presentationDetents(
        largeOnly ? ["large"] : ["medium", "large"],
        { selection: largeOnly || initialSnap === "full" ? "large" : "medium" },
      ),
      presentationDragIndicator("visible"),
      interactiveDismissDisabled(preventDismiss),
    ],
    [largeOnly, initialSnap, preventDismiss],
  );
  const outerVStackModifiers = useMemo(
    () => (hasAboveContent
      ? [...SHEET_VSTACK_BASE_MODIFIERS, onGeometryChange(handleSheetGeometryChange)]
      : SHEET_VSTACK_BASE_MODIFIERS),
    [hasAboveContent, handleSheetGeometryChange],
  );
  const backAccessibilityLabel = backLabel ?? t("interaction.contextSheet.backAccessibility");
  const backButtonModifiers = useMemo(
    () => [buttonStyle("plain"), disabled(backDisabled), accessibilityLabel(backAccessibilityLabel)],
    [backDisabled, backAccessibilityLabel],
  );
  const hasAboveContentTitle = hasAboveContent && Boolean(aboveContentTitle);
  const aboveContentTitleModifiers = useMemo(
    () => (hasAboveContentTitle
      ? [
          font({ textStyle: "subheadline" }),
          foregroundStyle(colors.textSecondary),
          frame({ maxWidth: Infinity, alignment: "leading" }),
          padding({ top: 24, leading: 36, trailing: 36, bottom: 12 }),
        ]
      : EMPTY_MODIFIERS),
    [colors.textSecondary, hasAboveContentTitle],
  );
  const editModeModifiers = useMemo(
    () => (nativeEditMode === undefined
      ? EMPTY_MODIFIERS
      : [environment('editMode', nativeEditMode ? 'active' : 'inactive')]),
    [nativeEditMode],
  );
  const hasNativeRoot = Boolean(nativeContent && nativeRoot);
  const nativeRootActive = nativeRoot?.active ?? true;
  const nativeRootVStackModifiers = useMemo(
    () => (hasNativeRoot
      ? [
          frame({ maxWidth: Infinity, maxHeight: Infinity }),
          opacity(nativeRootActive ? 1 : 0),
          disabled(!nativeRootActive),
          scrollDisabled(!nativeRootActive),
          accessibilityElement(nativeRootActive ? "contain" : "ignore"),
          accessibilityHidden(!nativeRootActive),
        ]
      : EMPTY_MODIFIERS),
    [hasNativeRoot, nativeRootActive],
  );
  const nativeRootScrollModifiers = nativeRoot?.scrollModifiers;
  const nativeRootScrollResetKey = nativeRoot?.scrollResetKey;
  const nativeRootFormModifiers = useMemo(
    () => (hasNativeRoot
      ? [
          ...editModeModifiers,
          containerRelativeFrame({ axes: 'horizontal' }),
          scrollContentBackground("hidden"),
          scrollDismissesKeyboard("interactively"),
          ...((nativeRootScrollModifiers ?? EMPTY_MODIFIERS) as never[]),
          ...(nativeRootScrollResetKey ? [id(nativeRootScrollResetKey)] : EMPTY_MODIFIERS),
        ]
      : EMPTY_MODIFIERS),
    [editModeModifiers, hasNativeRoot, nativeRootScrollModifiers, nativeRootScrollResetKey],
  );
  const secondaryFormModifiers = useMemo(
    () => (hasNativeRoot
      ? [
          ...editModeModifiers,
          containerRelativeFrame({ axes: 'horizontal' }),
          scrollContentBackground("hidden"),
          scrollDismissesKeyboard("interactively"),
        ]
      : EMPTY_MODIFIERS),
    [editModeModifiers, hasNativeRoot],
  );
  const usesNativeList = Boolean(nativeContent && !nativeRoot && nativeList);
  const nativeListModifiers = useMemo(
    () => (usesNativeList
      ? [
          ...editModeModifiers,
          containerRelativeFrame({ axes: 'horizontal' }),
          listStyle("plain"),
          scrollContentBackground("hidden"),
          scrollDismissesKeyboard("interactively"),
        ]
      : EMPTY_MODIFIERS),
    [editModeModifiers, usesNativeList],
  );
  const usesPlainNativeForm = Boolean(nativeContent && !nativeRoot && !nativeList);
  const nativeContentFormModifiers = useMemo(
    () => (usesPlainNativeForm
      ? [
          ...editModeModifiers,
          containerRelativeFrame({ axes: 'horizontal' }),
          scrollContentBackground("hidden"),
          scrollDismissesKeyboard("interactively"),
          ...(hasAboveContent ? [padding({ top: -12 })] : EMPTY_MODIFIERS),
          ...((nativeContentModifiers ?? EMPTY_MODIFIERS) as never[]),
        ]
      : EMPTY_MODIFIERS),
    [editModeModifiers, hasAboveContent, nativeContentModifiers, usesPlainNativeForm],
  );
  const renderContent = visible || contentMounted;
  return (
    <Host
      colorScheme={mode}
      seedColor={colors.textPrimary}
      pointerEvents="none"
      style={HOST_STYLE}
    >
      <BottomSheet
        isPresented={visible}
        onIsPresentedChange={handleIsPresentedChange}
        onDismiss={onClosed}
      >
        {renderContent ? (
        <Group modifiers={groupModifiers}>
          <VStack
            spacing={0}
            modifiers={outerVStackModifiers}
          >
            {title || onBack ? <HStack modifiers={HEADER_HSTACK_MODIFIERS}>
              {onBack ? (
                <Button onPress={onBack} modifiers={backButtonModifiers}>
                  <Image size={iconSize.lg} systemName="chevron.left" modifiers={BACK_CHEVRON_MODIFIERS} />
                </Button>
              ) : null}
              <Spacer />
              <Text modifiers={HEADLINE_FONT_MODIFIERS}>{title}</Text>
              <Spacer />
              {headerTrailing ?? (onBack ? <Spacer modifiers={BACK_TRAILING_SPACER_MODIFIERS} /> : null)}
            </HStack> : null}
            {!nativeRoot && nativeHeader}
            {aboveContent && aboveContentTitle ? (
              <Text modifiers={aboveContentTitleModifiers}>{aboveContentTitle}</Text>
            ) : null}
            {aboveContent ? (
              <RNHostView matchContents>
                <View style={{ width: sheetWidth, paddingHorizontal: 20, paddingTop: aboveContentTitle ? 0 : 24 }}>
                  {sheetWidth > 0 ? aboveContent : null}
                </View>
              </RNHostView>
            ) : null}
            {nativeContent && nativeRoot ? (
              <ZStack modifiers={ZSTACK_MODIFIERS}>
                <VStack
                  spacing={0}
                  modifiers={nativeRootVStackModifiers}
                >
                  {nativeRoot.header}
                  <Form
                    testID={testID ? `${testID}.list` : undefined}
                    initialScrollTargetId={nativeRoot.initialScrollTargetId}
                    modifiers={nativeRootFormModifiers}
                  >
                    {nativeRoot.content}
                  </Form>
                </VStack>
                {!nativeRoot.active ? (
                  <VStack
                    spacing={0}
                    modifiers={ZSTACK_MODIFIERS}
                  >
                    {nativeHeader}
                    <Form
                      testID={testID}
                      modifiers={secondaryFormModifiers}
                    >
                      {children}
                    </Form>
                  </VStack>
                ) : null}
              </ZStack>
            ) : nativeContent && nativeList ? (
              <List testID={testID} modifiers={nativeListModifiers}>
                {children}
              </List>
            ) : nativeContent ? (() => {
              const form = (
                <Form testID={testID} modifiers={nativeContentFormModifiers}>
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
                <ScrollView modifiers={SCROLL_VIEW_MODIFIERS}>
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
              <Group modifiers={FOOTER_GROUP_MODIFIERS}>
                {footer}
              </Group>
            ) : null}
          </VStack>
        </Group>
        ) : null}
      </BottomSheet>
    </Host>
  );
});
