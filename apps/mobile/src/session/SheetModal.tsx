import { useAdaptiveWindow, PaneViewportProvider, FloatingSheetContext } from '@/platform/AdaptiveWindowContext';
import { modalLayout } from '@/platform/modalLayout';
import { NativeBottomSheet } from './NativeBottomSheet';
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Animated,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
} from 'react-native';
import { useTranslation } from 'react-i18next';
import { BlurBackdrop } from '@/session/BlurBackdrop';
import { GestureHandlerRootView } from '@/platform/gestureHandler';
import { useMobileKeyboardState } from '@/session/useMobileKeyboardState';
import { useModalFadeLifecycle } from '@/session/useModalFadeLifecycle';
import { useNativeSheetPresentation } from '@/session/nativeModalPresentation';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { motionDuration } from '@/theme/tokens';

export interface SheetModalProps {
  nativePresentation?: boolean;
  visible: boolean;
  onRequestClose: () => void;
  onBackdropPress: () => void;
  backdropTestID?: string;
  keyboardAvoiding?: boolean;
  keyboardAvoidingBehavior?: 'height' | 'padding' | undefined;
  onClosed?: () => void;
  onShow?: () => void;
  children: ReactNode;
}

export function SheetModal(props: SheetModalProps) {
  const geometry = useAdaptiveWindow();
  const { floating } = modalLayout(geometry, 0);
  const requested = Platform.OS === 'android' && !!props.nativePresentation;
  const nativeForWindow = requested && !floating && geometry.regions.length === 0;
  const presentation = useRef({ visible: props.visible, requested, native: nativeForWindow });
  const previous = presentation.current;
  const native = props.visible && (!previous.visible || previous.requested !== requested) ? nativeForWindow : previous.native;
  useLayoutEffect(() => {
    presentation.current = { visible: props.visible, requested, native };
  }, [props.visible, requested, native]);
  if (native) {
    return <NativeBottomSheet visible={props.visible} onClose={props.onBackdropPress} onClosed={props.onClosed}>{props.children}</NativeBottomSheet>;
  }
  return <CompatibleSheetModal {...props} keyboardAvoidingBehavior={props.keyboardAvoidingBehavior ?? (requested ? 'padding' : undefined)} />;
}

function CompatibleSheetModal({
  visible,
  onRequestClose,
  onBackdropPress,
  backdropTestID,
  keyboardAvoiding = false,
  keyboardAvoidingBehavior,
  onClosed,
  onShow,
  children,
}: SheetModalProps) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  const { height: windowHeight } = useWindowDimensions();
  const geometry = useAdaptiveWindow();
  const [contentHeight, setContentHeight] = useState(geometry.height);
  const [dialogViewport, setDialogViewport] = useState<{ width: number; height: number } | null>(null);
  const measureDialogViewport = useCallback(({ nativeEvent: { layout: { width, height } } }: LayoutChangeEvent) => {
    if (!(width > 0 && height > 0)) return;
    setDialogViewport(previous => previous?.width === width && previous.height === height ? previous : { width, height });
  }, []);
  const reduceMotion = useReduceMotionEnabled();
  const { mounted, progress, onShowStartIn } = useModalFadeLifecycle(visible, {
    inMs: reduceMotion === false ? motionDuration.enter : 0,
    outMs: reduceMotion === false ? motionDuration.exit : 0,
    onClosed,
  });
  const presentation = useNativeSheetPresentation({
    kind: 'sheet-modal',
    name: backdropTestID,
    visible: mounted,
    awaitDismiss: Platform.OS === 'ios',
  });
  const keyboard = useMobileKeyboardState(keyboardAvoiding && (visible || mounted) && Platform.OS !== 'android');
  const androidKeyboardHeight = Platform.OS === 'android' && keyboardAvoiding && dialogViewport
    && Math.abs(dialogViewport.width - geometry.width) < 1
    ? Math.max(0, geometry.height - dialogViewport.height) : 0;
  const { region, floating } = modalLayout(geometry, Math.max(keyboard.height, androidKeyboardHeight));
  const displaced = floating || geometry.regions.length > 0 || geometry.barEdge !== 'none'
    || geometry.insets.left > 0 || geometry.insets.right > 0;

  const closingRef = useRef(false);
  const [contentEpoch, setContentEpoch] = useState(0);
  useLayoutEffect(() => {
    if (!mounted) {
      closingRef.current = false;
      setDialogViewport(null);
      return;
    }
    if (visible) {
      if (closingRef.current) setContentEpoch((epoch) => epoch + 1);
      closingRef.current = false;
    } else {
      closingRef.current = true;
    }
  }, [visible, mounted]);

  const translateY = useMemo(
    () => progress.interpolate({ inputRange: [0, 1], outputRange: [windowHeight, 0] }),
    [progress, windowHeight],
  );
  const contentLayerStyle = useMemo(
    () => [styles.contentLayer, { justifyContent: floating ? 'center' as const : 'flex-end' as const, transform: [{ translateY }] }],
    [styles, translateY, floating],
  );
  const backdropStyle = useMemo(
    () => [styles.backdrop, { opacity: progress }],
    [styles, progress],
  );

  const content = (
    <Animated.View key={contentEpoch} pointerEvents="box-none" style={contentLayerStyle}
      onLayout={event => setContentHeight(event.nativeEvent.layout.height)}>
      <PaneViewportProvider value={{ width: displaced ? region.width : geometry.width, height: contentHeight }}>
        <FloatingSheetContext.Provider value={floating}>{children}</FloatingSheetContext.Provider>
      </PaneViewportProvider>
    </Animated.View>
  );


  return (
    <Modal
      supportedOrientations={["portrait", "portrait-upside-down", "landscape-left", "landscape-right"]}
      animationType="none"
      onRequestClose={onRequestClose}
      onDismiss={Platform.OS === 'ios' ? presentation.markDismissed : undefined}
      onShow={() => { presentation.markShown(); onShowStartIn(); if (visible) onShow?.(); }}
      presentationStyle="overFullScreen"
      transparent
      visible={mounted}
    >
      <GestureHandlerRootView style={styles.gestureRoot}
        onLayout={Platform.OS === 'android' && keyboardAvoiding && displaced ? measureDialogViewport : undefined}>
      <Animated.View style={backdropStyle}>
        <BlurBackdrop />
        <Pressable
          accessibilityLabel={t('shared.closePanel')}
          accessibilityRole="button"
          onPress={onBackdropPress}
          style={styles.backdropPressable}
          testID={backdropTestID}
        />
      </Animated.View>
      <View pointerEvents="box-none" style={displaced ? {
        position: 'absolute', left: region.x, top: region.y, width: region.width, height: region.height,
      } : styles.keyboardLayer}>
        <KeyboardAvoidingView
          enabled={keyboardAvoiding && !displaced && (Platform.OS !== 'android' || keyboardAvoidingBehavior === 'padding')}
          behavior={keyboardAvoidingBehavior}
          keyboardVerticalOffset={displaced ? region.y : 0}
          pointerEvents="box-none"
          style={styles.keyboardLayer}
        >
          {content}
        </KeyboardAvoidingView>
      </View>
      </GestureHandlerRootView>
    </Modal>
  );
}

function makeStyles(colors: ThemeColors) {
  return {
    gestureRoot: { flex: 1 },
    backdrop: {
      ...StyleSheet.absoluteFill,
    },
    backdropPressable: {
      flex: 1,
    },
    keyboardLayer: {
      flex: 1,
    },
    contentLayer: {
      flex: 1,
      justifyContent: 'flex-end' as const,
    },
  };
}
