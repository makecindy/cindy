import { requireNativeView, requireOptionalNativeModule } from 'expo';
import type { ComposerVoiceShortcutEvent } from './composerKeyboardVoice';
import type { ScrollViewInstance, ViewInstance } from 'react-native';
import { ComposerKeyboardScope } from './ComposerKeyboardScope';
import { ComposerFrame, nativeComposerFrameAvailable } from './ComposerFrame';
import * as ReactNative from 'react-native';
import {
  Animated,
  Platform,
  Pressable,
  ScrollView,
  Easing,
  StyleSheet,
  View,
  type GestureResponderHandlers,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
  type ViewProps,
  type ViewStyle,
} from 'react-native';
import { Text, TextInput } from '@/components/AppText';
import Reanimated, { useAnimatedStyle, useSharedValue, type AnimatedRef, type SharedValue } from 'react-native-reanimated';
import { GestureDetector, type Gesture } from '@/platform/gestureHandler';
type NativeGesture = ReturnType<typeof Gesture.Native>;
type PanGesture = ReturnType<typeof Gesture.Pan>;
import Constants, { ExecutionEnvironment } from 'expo-constants';
import { TextInputWrapper, type PasteEventPayload } from 'expo-paste-input';
import { Mic } from 'lucide-react-native';
import { useCallback, useEffect, useRef, type MutableRefObject, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { iconSize, iconStroke, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { motionDuration, motionEasing, radius, spacing, typeScale } from '@/theme/tokens';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { useIosKeyboardFocusRecovery, type KeyboardEventSource } from '@/session/useIosKeyboardFocusRecovery';
import { useVoicePillWidthStyle } from './voicePillWidthMotion';
import {
  COMPOSER_SINGLE_LINE_HEIGHT,
  COMPOSER_TEXT_HORIZONTAL_PADDING,
  COMPOSER_TEXT_LINE_HEIGHT,
  COMPOSER_TEXT_STYLE,
  COMPOSER_TEXT_VERTICAL_PADDING,
} from '@/session/composerTextMetrics';
import {
  COMPOSER_TEXT_GEOMETRIC_PADDING_BOTTOM,
  COMPOSER_TEXT_GEOMETRIC_PADDING_TOP,
  COMPOSER_TEXT_PADDING_BOTTOM,
  COMPOSER_TEXT_PADDING_TOP,
} from '@/session/composerTextPlatformMetrics';
import {
  MOBILE_COMPOSER_CONTROL_SIZE,
  MOBILE_COMPOSER_TOOL_GAP,
  MOBILE_COMPOSER_VOICE_ANCHOR_CARD_BOTTOM,
  resolveMobileComposerVoiceButtonAnchorStyle,
  type MobileComposerVoiceButtonPlacement,
} from '@/session/composerVoiceButtonAnchor';

export {
  MOBILE_COMPOSER_CONTROL_SIZE,
  MOBILE_COMPOSER_TOOL_GAP,
  MOBILE_COMPOSER_VOICE_ANCHOR_CARD_BOTTOM,
  MOBILE_COMPOSER_VOICE_ANCHOR_RIGHT,
  resolveMobileComposerVoiceButtonAnchorStyle,
  resolveMobileComposerVoiceButtonPlacement,
  type MobileComposerVoiceButtonPlacement,
} from '@/session/composerVoiceButtonAnchor';

export const MOBILE_COMPOSER_DRAFT_TEXT_STYLE = COMPOSER_TEXT_STYLE;

export const MOBILE_COMPOSER_INPUT_LINE_HEIGHT = COMPOSER_TEXT_LINE_HEIGHT;
export const MOBILE_COMPOSER_INPUT_VERTICAL_PADDING = COMPOSER_TEXT_VERTICAL_PADDING;
export const MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT = COMPOSER_SINGLE_LINE_HEIGHT;
export const MOBILE_COMPOSER_INPUT_MAX_VISIBLE_LINES = 12;
export const MOBILE_COMPOSER_INPUT_MAX_HEIGHT = (MOBILE_COMPOSER_INPUT_LINE_HEIGHT * MOBILE_COMPOSER_INPUT_MAX_VISIBLE_LINES)
  + (MOBILE_COMPOSER_INPUT_VERTICAL_PADDING * 2);
export const MOBILE_COMPOSER_MIN_TOUCH_TARGET = 44;
const COMPOSER_CARD_PADDING_TOP_IOS = spacing.md;
const COMPOSER_CARD_PADDING_TOP = 26;
const RESIZE_GRABBER_HIT_HEIGHT = Platform.OS === 'ios' ? COMPOSER_CARD_PADDING_TOP_IOS : COMPOSER_CARD_PADDING_TOP;
const isExpoGo =
  Constants.executionEnvironment === ExecutionEnvironment.StoreClient;
const rnKeyboard: KeyboardEventSource | null =
  Object.prototype.hasOwnProperty.call(ReactNative, 'Keyboard')
  && typeof (ReactNative as unknown as { Keyboard?: KeyboardEventSource }).Keyboard?.addListener === 'function'
    ? ((ReactNative as unknown as { Keyboard?: KeyboardEventSource }).Keyboard ?? null)
    : null;

const ComposerKeyboardView = requireOptionalNativeModule('CindyComposerKeyboard')
  ? requireNativeView<ViewProps & {
    shortcutEnabled: boolean;
    onVoiceShortcut(event: { nativeEvent: ComposerVoiceShortcutEvent }): void;
  }>('CindyComposerKeyboard')
  : null;

export interface MobileComposerInputRowProps {
  onKeyboardVoice?(event: ComposerVoiceShortcutEvent): void;
  keyboardVoiceEnabled?: boolean;
  entryTransitionId?: string;
  onEntryTransitionComplete?(): void;
  collapsedHeight?: number;
  collapsedOverflowText?: string;
  onCollapsedPress?(): void;
  expandToken?: string;
  accessibilityHint?: string;
  accessibilityLabel: string;
  accessoryAbove?: ReactNode;
  onAccessoryAboveHeightChange?: (height: number) => void;
  cardActive?: boolean;
  collapseProgress?: SharedValue<number>;
  frameOutside?: boolean;
  bodyScrollGesture?: NativeGesture;
  bodyScrollRef?: Ref<ScrollViewInstance>;
  bodyScrollEnabled?: boolean;
  bodyScrollTestID?: string;
  caretHidden?: boolean;
  compact?: boolean;
  autoFocus?: TextInputProps['autoFocus'];
  cursorColor?: TextInputProps['cursorColor'];
  editable?: boolean;
  floatingVoiceButton?: (style: StyleProp<ViewStyle>) => ReactNode;
  floatingVoiceButtonStyle?: StyleProp<ViewStyle>;
  inputFrameHeight?: number | null;
  inputFrameAnimatedStyle?: ReturnType<typeof useAnimatedStyle<ViewStyle>>;
  inputFrameRef?: AnimatedRef<ViewInstance>;
  inputFrameMinHeight?: number;
  inputElement?: ReactNode;
  inputOverlay?: ReactNode;
  recordingContent?: ReactNode;
  holdToTalk?: ReactNode;
  inputRef?: unknown;
  inputStyle?: StyleProp<TextStyle>;
  inputTestID: string;
  leading?: ReactNode;
  maxHeight?: number;
  multiline?: boolean;
  multilineShape?: boolean;
  onScroll?: TextInputProps['onScroll'];
  onBlur?: TextInputProps['onBlur'];
  onChangeText: (value: string) => void;
  onHardwareSubmit?: () => void;
  onKeyPress?: TextInputProps['onKeyPress'];
  onSelectionChange?: TextInputProps['onSelectionChange'];
  onContentSizeChange?: TextInputProps['onContentSizeChange'];
  onFocus?: TextInputProps['onFocus'];
  onPasteImages?: (uris: string[]) => void;
  onPasteImagesLoading?: (count: number) => void;
  onPasteImagesLoadFailed?: () => void;
  onPressIn?: TextInputProps['onPressIn'];
  placeholder: string;
  placeholderTextColor: string;
  selection?: TextInputProps['selection'];
  resizeHandle?: ReactNode;
  rowStyle?: StyleProp<ViewStyle>;
  scrollEnabled?: boolean;
  selectionColor?: TextInputProps['selectionColor'];
  testID?: string;
  toolbar?: ReactNode;
  trailing?: ReactNode;
  value: string;
  voicePlacement?: MobileComposerVoiceButtonPlacement;
}

export function MobileComposerInputRow({
  onKeyboardVoice,
  keyboardVoiceEnabled,
  entryTransitionId,
  onEntryTransitionComplete,
  collapsedHeight,
  collapsedOverflowText,
  onCollapsedPress,
  expandToken,
  accessibilityHint,
  accessibilityLabel,
  accessoryAbove,
  onAccessoryAboveHeightChange,
  autoFocus,
  cardActive,
  frameOutside,
  bodyScrollGesture,
  bodyScrollRef,
  bodyScrollEnabled = true,
  bodyScrollTestID,
  collapseProgress,
  caretHidden,
  compact,
  cursorColor,
  editable = true,
  floatingVoiceButton,
  floatingVoiceButtonStyle,
  inputFrameHeight,
  inputFrameAnimatedStyle,
  inputFrameRef,
  inputFrameMinHeight,
  inputElement,
  inputOverlay,
  recordingContent,
  holdToTalk,
  inputRef,
  inputStyle,
  inputTestID,
  leading,
  maxHeight = MOBILE_COMPOSER_INPUT_MAX_HEIGHT,
  multiline = true,
  multilineShape,
  onScroll,
  onBlur,
  onChangeText,
  onHardwareSubmit,
  onKeyPress,
  onSelectionChange,
  onContentSizeChange,
  onFocus,
  onPasteImages,
  onPasteImagesLoading,
  onPasteImagesLoadFailed,
  onPressIn,
  placeholder,
  placeholderTextColor,
  selection,
  resizeHandle,
  rowStyle,
  scrollEnabled,
  selectionColor,
  testID,
  toolbar,
  trailing,
  value,
  voicePlacement,
}: MobileComposerInputRowProps) {
  const styles = useThemedStyles(makeMobileComposerInputRowStyles);
  const cardLayout = cardActive === true;
  const geometricSingleLine = !cardLayout;
  const collapsedPlaceholder = geometricSingleLine && inputElement == null && value.length === 0 && !!placeholder;
  const collapsedPreview = geometricSingleLine && value.length > 0 && !!collapsedOverflowText;
  const previewOpensEditor = collapsedPreview && inputElement != null;
  const rowSurface = !collapsedPreview || nativeComposerFrameAvailable
    ? null
    : (StyleSheet.flatten(rowStyle)?.backgroundColor ?? styles.row.backgroundColor);
  const rawTextInputRef = useRef<{ focus?(): void; blur?(): void } | null>(null);
  const getRawTextInputTarget = () =>
    rawTextInputRef.current
    ?? (inputRef as { current?: { focus?(): void; blur?(): void } | null } | undefined)?.current;
  const onBlurRef = useRef(onBlur);
  onBlurRef.current = onBlur;
  const wrapTextInputRef = Platform.OS === 'ios' && inputElement == null;
  const keyboardRecovery = useIosKeyboardFocusRecovery({
    enabled: wrapTextInputRef,
    editable: editable !== false,
    blur: () => {
      getRawTextInputTarget()?.blur?.();
    },
    focus: () => {
      getRawTextInputTarget()?.focus?.();
    },
    onBlurFallback: () => onBlurRef.current?.({} as never),
    keyboard: rnKeyboard,
  });
  const keyboardRecoveryRef = useRef(keyboardRecovery);
  keyboardRecoveryRef.current = keyboardRecovery;
  const setTextInputRef = useCallback((node: ({ focus?(): void; blur?(): void } & object) | null) => {
    rawTextInputRef.current = node;
    const exposedNode = node && wrapTextInputRef && typeof Proxy === 'function'
      ? new Proxy(node, {
          get(target, prop) {
            if (prop === 'focus') {
              return () => {
                if (!keyboardRecoveryRef.current.recoverIfNeeded()) {
                  target.focus?.();
                }
              };
            }
            if (prop === 'blur') {
              return () => {
                keyboardRecoveryRef.current.reset();
                target.blur?.();
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        })
      : node;
    if (typeof inputRef === 'function') {
      (inputRef as (instance: unknown) => void)(exposedNode);
    } else if (inputRef && typeof inputRef === 'object' && 'current' in inputRef) {
      (inputRef as MutableRefObject<unknown>).current = exposedNode;
    }
  }, [inputRef, wrapTextInputRef]);
  const focusInputKeepingSelection = () => {
    if (editable === false) return;
    if (inputElement == null) {
      if (!keyboardRecoveryRef.current.recoverIfNeeded()) {
        getRawTextInputTarget()?.focus?.();
      }
      return;
    }
    (inputRef as { current?: { focus?(): void } | null } | undefined)?.current?.focus?.();
  };
  const concentricInset = geometricSingleLine && collapsedHeight != null
    ? Math.max(0, (collapsedHeight - MOBILE_COMPOSER_CONTROL_SIZE) / 2) : null;
  const resolvedInputFrameHeight = typeof inputFrameHeight === 'number' && inputFrameMinHeight != null
    ? Math.max(inputFrameHeight, inputFrameMinHeight)
    : inputFrameHeight;
  const handleNativePaste = useCallback((payload: PasteEventPayload) => {
    if (payload.type === 'images' && payload.uris.length > 0) {
      onPasteImages?.(payload.uris);
    } else if (payload.type === 'images-loading' && payload.count > 0) {
      onPasteImagesLoading?.(payload.count);
    } else if (payload.type === 'images-load-failed') {
      onPasteImagesLoadFailed?.();
    }
  }, [onPasteImages, onPasteImagesLoading, onPasteImagesLoadFailed]);
  const bodyScrollNodeRef = useRef<ScrollViewInstance | null>(null);
  const setBodyScrollRef = useCallback((node: ScrollViewInstance | null) => {
    bodyScrollNodeRef.current = node;
    if (typeof bodyScrollRef === 'function') bodyScrollRef(node);
    else if (bodyScrollRef) (bodyScrollRef as MutableRefObject<ScrollViewInstance | null>).current = node;
  }, [bodyScrollRef]);
  const pinBodyScrollToEnd = useCallback(() => {
    if (cardLayout) bodyScrollNodeRef.current?.scrollToEnd({ animated: false });
  }, [cardLayout]);
  const showAccessoryAbove = cardLayout && !!accessoryAbove;
  useEffect(() => {
    if (!showAccessoryAbove) onAccessoryAboveHeightChange?.(0);
  }, [showAccessoryAbove, onAccessoryAboveHeightChange]);
  const textInputElement = (
    <TextInput
      ref={setTextInputRef as never}
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint ?? (collapsedPlaceholder ? placeholder : undefined)}
      autoFocus={autoFocus}
      caretHidden={caretHidden}
      cursorColor={cursorColor}
      editable={editable}
      multiline={multiline}
      onScroll={onScroll}
      onBlur={(event) => {
        if (keyboardRecovery.onBlur()) return;
        onBlur?.(event);
      }}
      onChangeText={onChangeText}
      onSelectionChange={onSelectionChange}
      onKeyPress={onKeyPress}
      onContentSizeChange={onContentSizeChange}
      onFocus={(event) => {
        keyboardRecovery.onFocus();
        onFocus?.(event);
      }}
      onPressIn={onPressIn}
      onTouchCancel={keyboardRecovery.onTouchCancel}
      onTouchEnd={keyboardRecovery.onTouchEnd}
      onTouchStart={keyboardRecovery.onTouchStart}
      placeholder={collapsedPlaceholder ? '' : placeholder}
      placeholderTextColor={placeholderTextColor}
      scrollEnabled={scrollEnabled}
      selection={selection}
      selectionColor={selectionColor}
      style={[
        styles.input,
        geometricSingleLine && styles.inputGeometricSingleLine,
        { maxHeight },
        inputStyle,
        collapsedPreview && rowSurface == null && styles.inputUnderPreview,
      ]}
      testID={inputTestID}
      value={value}
    />
  );
  const inputContent = (
    <>
      {inputElement ?? (onPasteImages && !isExpoGo ? (
        <TextInputWrapper onPaste={handleNativePaste} style={styles.pasteWrapper}>
          {textInputElement}
        </TextInputWrapper>
      ) : textInputElement)}
      {collapsedPlaceholder ? (
        <View
          accessible={false}
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, styles.collapsedPlaceholderOverlay]}
        >
          <Text
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            pointerEvents="none"
            numberOfLines={1}
            ellipsizeMode="tail"
            style={[styles.input, styles.inputGeometricSingleLine, styles.collapsedPlaceholderText, inputStyle, { color: placeholderTextColor }]}
          >{placeholder}</Text>
        </View>
      ) : null}
      {collapsedPreview ? <Text
        accessible={false} importantForAccessibility="no-hide-descendants" pointerEvents="none"
        numberOfLines={1} ellipsizeMode="tail"
        style={[styles.input, previewOpensEditor ? styles.richInputPreview : styles.inputGeometricSingleLine, inputStyle, StyleSheet.absoluteFill,
          rowSurface != null && { backgroundColor: rowSurface }]}
        testID={`${inputTestID}.collapsedPreview`}
      >{collapsedOverflowText}</Text> : null}
    </>
  );
  const inputBody = (
    <>
      {showAccessoryAbove ? (
        <ComposerFoldingSection onNaturalHeight={onAccessoryAboveHeightChange} progress={collapseProgress}>
          {accessoryAbove}
        </ComposerFoldingSection>
      ) : null}
      <View
        style={[
          styles.mainRow,
          recordingContent != null && styles.mainRowRecordingHidden,
          geometricSingleLine && styles.mainRowCollapsedTouch,
          !geometricSingleLine && multilineShape && styles.mainRowMultiline,
          !cardLayout && voicePlacement?.inline && styles.mainRowVoiceInset,
        ]}
      >
        {cardLayout ? null : leading}
        <Reanimated.View
          ref={inputFrameRef}
          collapsable={false}
          style={[
            styles.inputFrame,
            geometricSingleLine && inputFrameMinHeight == null && styles.inputFrameSingleLine,
            inputFrameMinHeight != null && { minHeight: inputFrameMinHeight },
            rowSurface != null && styles.inputFramePreviewClip,
            resolvedInputFrameHeight != null && { height: resolvedInputFrameHeight },
            inputFrameAnimatedStyle,
          ]}
        >
          {ComposerKeyboardView && onKeyboardVoice ? (
            <ComposerKeyboardView
              shortcutEnabled={editable && keyboardVoiceEnabled === true}
              onVoiceShortcut={event => onKeyboardVoice(event.nativeEvent)}
              renderToHardwareTextureAndroid={rowSurface != null}
              style={[styles.inputLayer, geometricSingleLine && inputFrameMinHeight == null && styles.inputFrameSingleLine]}>
              {inputContent}
            </ComposerKeyboardView>
          ) : Platform.OS === 'android' ? (
            <View collapsable={false} renderToHardwareTextureAndroid={rowSurface != null}
              style={[styles.inputLayer, geometricSingleLine && inputFrameMinHeight == null && styles.inputFrameSingleLine]}>
              {inputContent}
            </View>
          ) : ComposerKeyboardScope ? (
            <ComposerKeyboardScope
              style={[styles.inputLayer, geometricSingleLine && inputFrameMinHeight == null && styles.inputFrameSingleLine]}
              onHardwareSubmit={() => { if (editable) onHardwareSubmit?.(); }}
            >{inputContent}</ComposerKeyboardScope>
          ) : inputContent}
          {inputOverlay}
          {!cardLayout && (onCollapsedPress || collapsedPreview) ? (
            <Pressable accessible={previewOpensEditor} focusable={previewOpensEditor}
              accessibilityRole={previewOpensEditor ? 'button' : undefined}
              accessibilityLabel={previewOpensEditor ? accessibilityLabel : undefined}
              accessibilityValue={previewOpensEditor ? { text: value } : undefined}
              importantForAccessibility={previewOpensEditor ? 'yes' : 'no-hide-descendants'}
              onPress={onCollapsedPress ?? focusInputKeepingSelection} style={StyleSheet.absoluteFill} testID={testID ? `${testID}.collapsedOpen` : undefined} />
          ) : null}
          {holdToTalk}
        </Reanimated.View>
        {cardLayout ? null : trailing}
      </View>
    </>
  );
  return (
    <ComposerFrame
      entryTransitionId={entryTransitionId}
      onEntryTransitionComplete={onEntryTransitionComplete}
      expandToken={expandToken}
      expanded={cardLayout}
      unframed={frameOutside}
      style={[
        styles.row,
        compact && styles.rowCompact,
        geometricSingleLine && styles.rowCollapsedTouch,
        geometricSingleLine && collapsedHeight != null && { minHeight: collapsedHeight },
        concentricInset != null && {
          paddingLeft: Math.max(0, concentricInset - (MOBILE_COMPOSER_MIN_TOUCH_TARGET - MOBILE_COMPOSER_CONTROL_SIZE) / 2),
          paddingRight: concentricInset,
        },
        !geometricSingleLine && multilineShape && styles.rowMultiline,
        cardLayout && styles.rowCard,
        Platform.OS === 'ios' && cardLayout && styles.rowNativeCard,
        recordingContent != null && styles.rowRecording,
        nativeComposerFrameAvailable && { backgroundColor: 'transparent', borderWidth: 0, borderRadius: 0 },
        rowStyle,
      ]}
      testID={testID}
    >
      {resizeHandle}
      {bodyScrollGesture ? (
        <GestureDetector gesture={bodyScrollGesture}>
          <ScrollView
            ref={setBodyScrollRef}
            onContentSizeChange={pinBodyScrollToEnd}
            onLayout={pinBodyScrollToEnd}
            style={[styles.bodyScroll, geometricSingleLine && styles.bodyScrollCollapsed]}
            contentContainerStyle={[styles.bodyScrollContent, geometricSingleLine && styles.bodyScrollCollapsed]}
            keyboardShouldPersistTaps="handled"
            bounces={false}
            scrollEnabled={cardLayout && bodyScrollEnabled && recordingContent == null}
            showsVerticalScrollIndicator={cardLayout && bodyScrollEnabled && recordingContent == null}
            testID={bodyScrollTestID ?? (testID ? `${testID}.bodyScroll` : undefined)}
          >
            {inputBody}
          </ScrollView>
        </GestureDetector>
      ) : inputBody}
      {recordingContent}
      {cardLayout && toolbar != null ? (
        <ComposerFoldingSection progress={collapseProgress}>
        <View
          style={styles.toolbarRow}
          testID={testID ? `${testID}.toolbar` : undefined}
        >
          {toolbar}
        </View>
        </ComposerFoldingSection>
      ) : null}
      {recordingContent == null && (voicePlacement?.inline || voicePlacement?.floating) ? (
        <View
          pointerEvents="box-none"
          style={[
            styles.voiceButtonTouchTarget,
            resolveMobileComposerVoiceButtonAnchorStyle({
              cardLayout,
              floating: voicePlacement.floating,
            }),
            concentricInset != null && {
              right: voicePlacement.floating
                ? concentricInset + MOBILE_COMPOSER_CONTROL_SIZE + MOBILE_COMPOSER_TOOL_GAP
                : concentricInset,
            },
          ]}
        >
          {floatingVoiceButton?.(floatingVoiceButtonStyle)}
        </View>
      ) : null}
    </ComposerFrame>
  );
}

export function ComposerToolbarLeftGroup({
  children,
  testID,
}: {
  children: ReactNode;
  testID?: string;
}) {
  const styles = useThemedStyles(makeMobileComposerInputRowStyles);
  return (
    <View style={styles.toolbarLeftGroup} testID={testID}>
      {children}
    </View>
  );
}

export function ComposerToolbarSpacer() {
  const styles = useThemedStyles(makeMobileComposerInputRowStyles);
  return <View style={styles.toolbarSpacer} />;
}

export function ComposerToolbarVoiceSlot({ width }: { width?: number }) {
  const styles = useThemedStyles(makeMobileComposerInputRowStyles);
  const widthStyle = useVoicePillWidthStyle(width ?? MOBILE_COMPOSER_CONTROL_SIZE);
  return <Reanimated.View style={[styles.toolbarVoiceSlot, widthStyle]} />;
}

export interface ComposerResizeGrabberProps {
  onAdjust?: (direction: 1 | -1) => void;
  panHandlers: GestureResponderHandlers & Pick<ViewProps, 'onTouchStart' | 'onTouchEnd' | 'onTouchCancel'>;
  gesture: PanGesture;
  visible: boolean;
  measureRef?: AnimatedRef<ViewInstance>;
  testID?: string;
}

function ComposerFoldingSection({ progress, onNaturalHeight, children }: {
  progress?: SharedValue<number>;
  onNaturalHeight?: (height: number) => void;
  children: ReactNode;
}) {
  const measuredHeight = useSharedValue(0);
  const style = useAnimatedStyle(() => {
    const amount = progress?.value ?? 0;
    return {
      height: amount > 0 ? measuredHeight.value * (1 - amount) : 'auto' as const,
      opacity: 1 - amount,
      overflow: 'hidden' as const,
      flexShrink: 0,
    };
  });
  return <Reanimated.View style={style}>
    <View style={{ flexShrink: 0 }} onLayout={event => {
      if ((progress?.value ?? 0) === 0 || measuredHeight.value === 0) {
        measuredHeight.value = event.nativeEvent.layout.height;
        onNaturalHeight?.(event.nativeEvent.layout.height);
      }
    }}>
      {children}
    </View>
  </Reanimated.View>;
}

export function ComposerResizeGrabber({ onAdjust, panHandlers, gesture, visible, measureRef, testID }: ComposerResizeGrabberProps) {
  const { colors, mode } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeMobileComposerInputRowStyles);
  const opacity = useRef(new Animated.Value(visible ? 1 : 0)).current;
  const reduceMotion = useReduceMotionEnabled();

  useEffect(() => {
    if (reduceMotion !== false) {
      opacity.setValue(visible ? 1 : 0);
      return undefined;
    }
    const animation = Animated.timing(opacity, {
      duration: motionDuration.fast,
      easing: visible ? Easing.bezier(...motionEasing.out) : Easing.bezier(...motionEasing.in),
      toValue: visible ? 1 : 0,
      useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [opacity, reduceMotion, visible]);

  return (
    <Animated.View
      pointerEvents={visible ? 'box-none' : 'none'}
      style={[styles.resizeGrabberTouch, { opacity }]}
    >
      <GestureDetector gesture={gesture}>
      <Reanimated.View
        ref={measureRef}
        collapsable={false}
        accessibilityActions={[
          { label: t('composer.input.resize.increaseHeight'), name: 'increment' },
          { label: t('composer.input.resize.decreaseHeight'), name: 'decrement' },
        ]}
        accessibilityHint={t('composer.input.resize.hint')}
        accessibilityLabel={t('composer.input.resize.label')}
        accessibilityRole="adjustable"
        onAccessibilityAction={(event) => {
          onAdjust?.(event.nativeEvent.actionName === 'increment' ? 1 : -1);
        }}
        style={styles.resizeGrabberHit}
        testID={testID}
        {...panHandlers}
      >
        <View style={[styles.resizeGrabberBar, mode === 'dark' && { backgroundColor: colors.sheetGrabber, opacity: 0.62 }]} />
      </Reanimated.View>
      </GestureDetector>
    </Animated.View>
  );
}

const VOICE_WAVE_HALF_CYCLE_MS = 550;
const VOICE_WAVE_STAGGER_MS = 180;

export function VoiceMicWaveCaret({ barsOnly, color, testID, viewRef }: { barsOnly?: boolean; color: string; testID?: string; viewRef?: Ref<ViewInstance> }) {
  const styles = useThemedStyles(makeMobileComposerInputRowStyles);
  const bar1 = useRef(new Animated.Value(0)).current;
  const bar2 = useRef(new Animated.Value(0)).current;
  const bar3 = useRef(new Animated.Value(0)).current;
  const reduceMotion = useReduceMotionEnabled();

  useEffect(() => {
    const bars = [bar1, bar2, bar3] as const;
    if (reduceMotion !== false) {
      bars.forEach((bar) => bar.setValue(1));
      return undefined;
    }
    const loops = bars.map((bar, index) => Animated.loop(
      Animated.sequence([
        Animated.delay(index * VOICE_WAVE_STAGGER_MS),
        Animated.timing(bar, {
          duration: VOICE_WAVE_HALF_CYCLE_MS,
          easing: Easing.inOut(Easing.ease),
          toValue: 1,
          useNativeDriver: true,
        }),
        Animated.timing(bar, {
          duration: VOICE_WAVE_HALF_CYCLE_MS,
          easing: Easing.inOut(Easing.ease),
          toValue: 0,
          useNativeDriver: true,
        }),
      ]),
    ));
    loops.forEach((loop) => loop.start());
    return () => {
      loops.forEach((loop) => loop.stop());
    };
  }, [bar1, bar2, bar3, reduceMotion]);

  const animatedBarStyle = (bar: Animated.Value) => ({
    opacity: bar.interpolate({
      inputRange: [0, 1],
      outputRange: [0.5, 1],
    }),
    transform: [{
      scaleY: bar.interpolate({
        inputRange: [0, 1],
        outputRange: [0.42, 1],
      }),
    }],
  });

  return (
    <View
      pointerEvents="none"
      style={styles.voiceMicCaret}
      ref={viewRef}
      collapsable={false}
      testID={testID}
    >
      {barsOnly ? null : <Mic color={color} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
      <View style={[styles.voiceMicBars, barsOnly && styles.voiceMicBarsOnly]}>
        <Animated.View
          style={[
            styles.voiceMicBar,
            styles.voiceMicBarSide,
            barsOnly && styles.voiceMicBarOnly,
            barsOnly && styles.voiceMicBarSideOnly,
            { backgroundColor: color },
            animatedBarStyle(bar1),
          ]}
        />
        <Animated.View
          style={[
            styles.voiceMicBar,
            styles.voiceMicBarMiddle,
            barsOnly && styles.voiceMicBarOnly,
            barsOnly && styles.voiceMicBarMiddleOnly,
            { backgroundColor: color },
            animatedBarStyle(bar2),
          ]}
        />
        <Animated.View
          style={[
            styles.voiceMicBar,
            styles.voiceMicBarSide,
            barsOnly && styles.voiceMicBarOnly,
            barsOnly && styles.voiceMicBarSideOnly,
            { backgroundColor: color },
            animatedBarStyle(bar3),
          ]}
        />
      </View>
    </View>
  );
}

const makeMobileComposerInputRowStyles = (colors: ThemeColors) => ({
  row: {
    alignItems: 'stretch',
    backgroundColor: colors.chatCodeSurface,
    borderColor: colors.sheetActionBorder,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'column',
    flexShrink: 1,
    minHeight: 50,
    overflow: 'visible',
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    position: 'relative',
  },
  rowCollapsedTouch: {
    minHeight: MOBILE_COMPOSER_MIN_TOUCH_TARGET + 6,
    paddingVertical: 3,
  },
  rowMultiline: {
    borderRadius: 30,
  },
  rowCompact: {
    gap: MOBILE_COMPOSER_TOOL_GAP,
  },
  rowCard: {
    borderRadius: radius.control,
    paddingBottom: MOBILE_COMPOSER_VOICE_ANCHOR_CARD_BOTTOM,
    paddingTop: COMPOSER_CARD_PADDING_TOP,
  },
  rowNativeCard: { borderRadius: 30, paddingTop: COMPOSER_CARD_PADDING_TOP_IOS },
  rowRecording: { paddingTop: COMPOSER_CARD_PADDING_TOP_IOS },
  mainRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexGrow: 1,
    gap: MOBILE_COMPOSER_TOOL_GAP,
    minWidth: 0,
    overflow: 'visible',
  },
  mainRowRecordingHidden: { display: 'none' },
  mainRowCollapsedTouch: {
    minHeight: MOBILE_COMPOSER_MIN_TOUCH_TARGET,
  },
  mainRowMultiline: {
    alignItems: 'flex-end',
  },
  mainRowVoiceInset: {
    paddingRight: MOBILE_COMPOSER_CONTROL_SIZE + MOBILE_COMPOSER_TOOL_GAP,
  },
  inputFrame: {
    alignItems: 'stretch',
    flex: 1,
    flexDirection: 'row',
    minWidth: 0,
    position: 'relative',
  },
  inputFramePreviewClip: { borderRadius: radius.pill, overflow: 'hidden' as const },
  inputLayer: {
    alignSelf: 'stretch',
    flex: 1,
    flexDirection: 'row',
    minWidth: 0,
    position: 'relative',
  },
  inputFrameSingleLine: {
    alignItems: 'center',
  },
  collapsedPlaceholderOverlay: {
    alignItems: 'center',
    flexDirection: 'row',
  },
  collapsedPlaceholderText: {
    minWidth: 0,
  },
  pasteWrapper: {
    flex: 1,
    flexDirection: 'row',
    minWidth: 0,
  },
  bodyScroll: { flexGrow: 0, flexShrink: 1 },
  bodyScrollContent: { flexGrow: 0 },
  bodyScrollCollapsed: { flexGrow: 1 },
  toolbarRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: MOBILE_COMPOSER_TOOL_GAP,
    justifyContent: 'flex-start',
    marginTop: 8,
  },
  toolbarLeftGroup: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 1,
    gap: MOBILE_COMPOSER_TOOL_GAP,
    justifyContent: 'flex-start',
    minWidth: 0,
  },
  toolbarSpacer: {
    flex: 1,
    minWidth: 0,
  },
  toolbarVoiceSlot: {
    height: MOBILE_COMPOSER_CONTROL_SIZE,
    width: MOBILE_COMPOSER_CONTROL_SIZE,
  },
  voiceButtonTouchTarget: {
    minWidth: MOBILE_COMPOSER_MIN_TOUCH_TARGET,
  },
  input: {
    backgroundColor: 'transparent',
    borderWidth: 0,
    color: colors.textPrimary,
    flex: 1,
    ...COMPOSER_TEXT_STYLE,
    maxHeight: MOBILE_COMPOSER_INPUT_MAX_HEIGHT,
    minHeight: MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT,
    paddingBottom: COMPOSER_TEXT_PADDING_BOTTOM,
    paddingHorizontal: COMPOSER_TEXT_HORIZONTAL_PADDING,
    paddingTop: COMPOSER_TEXT_PADDING_TOP,
    textAlignVertical: 'top',
  },
  inputUnderPreview: { color: 'transparent' },
  richInputPreview: { fontSize: typeScale.bodyLarge, lineHeight: COMPOSER_TEXT_LINE_HEIGHT, paddingHorizontal: 0 },
  inputGeometricSingleLine: {
    paddingBottom: COMPOSER_TEXT_GEOMETRIC_PADDING_BOTTOM,
    paddingTop: COMPOSER_TEXT_GEOMETRIC_PADDING_TOP,
    textAlignVertical: 'center',
  },
  resizeGrabberTouch: {
    alignItems: 'stretch',
    height: RESIZE_GRABBER_HIT_HEIGHT,
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0,
    zIndex: 3,
  },
  resizeGrabberHit: {
    alignItems: 'center',
    height: RESIZE_GRABBER_HIT_HEIGHT,
  },
  resizeGrabberBar: {
    backgroundColor: colors.borderTranslucent,
    borderRadius: radius.pill,
    height: 4.5,
    marginTop: 8,
    width: 40,
  },
  voiceMicCaret: {
    alignItems: 'center',
    height: MOBILE_COMPOSER_INPUT_LINE_HEIGHT,
    justifyContent: 'center',
    marginLeft: 2,
    marginRight: 5,
    width: 18,
  },
  voiceMicBars: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 1.1,
    height: 8,
    justifyContent: 'center',
    left: 5.9,
    overflow: 'hidden',
    position: 'absolute',
    top: 6.8,
    width: 6.2,
  },
  voiceMicBarsOnly: { gap: 2, height: 14, left: 0, position: 'relative', top: 0, width: 11 },
  voiceMicBar: {
    borderRadius: radius.pill,
    width: 1.15,
  },
  voiceMicBarOnly: {
    width: 1.8,
  },
  voiceMicBarSide: {
    height: 3.4,
  },
  voiceMicBarSideOnly: {
    height: 6,
  },
  voiceMicBarMiddle: {
    height: 6.4,
  },
  voiceMicBarMiddleOnly: {
    height: 12,
  },
} satisfies Record<string, ViewStyle | TextStyle>);
