import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Animated, { interpolate, useAnimatedStyle, type SharedValue } from 'react-native-reanimated';
import { Pin, PinOff } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { ReanimatedSwipeable, type SwipeableMethods } from '@/platform/gestureHandler';
import { iconSize, iconStroke, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { radius, spacing } from '@/theme/tokens';
import { useWallpaper } from '@/theme/wallpaper';
import { useDisclosurePrepare } from './listDisclosureTransition';
import { usePaneEdgeInset } from './SessionPaneDivider';
import type { SwipeRowRegistry } from './swipeRowRegistry';

const ACTION_SIZE = 56;
const GAP = spacing.md;
const LEADING_WIDTH = ACTION_SIZE + GAP * 2;
const EDGE_HIT_SLOP = { left: -spacing.xl };

export interface SwipeableCompanionRowProps {
  rowKey: string;
  pinned: boolean;
  registry?: SwipeRowRegistry;
  onTogglePin?(): void;
  enabled?: boolean;
  testID?: string;
  actionTestID?: string;
  children: ReactNode;
}

/** Wraps a teammate or group chat row so swiping right reveals the shared orange pin action. */
export const SwipeableCompanionRow = memo(function SwipeableCompanionRow({
  rowKey,
  pinned,
  registry,
  onTogglePin,
  enabled = true,
  testID,
  actionTestID,
  children,
}: SwipeableCompanionRowProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const methods = useRef<SwipeableMethods | null>(null);
  const edgeInset = usePaneEdgeInset();
  const hitSlop = useMemo(() => ({ ...EDGE_HIT_SLOP, right: -edgeInset }), [edgeInset]);
  const { selected } = useWallpaper();
  const [swiping, setSwiping] = useState<string | null>(null);
  const surface = selected === 'none' || swiping === rowKey ? styles.surface : undefined;
  const close = useCallback(() => methods.current?.close(), []);

  const active = enabled && Boolean(registry) && Boolean(onTogglePin);

  useEffect(() => {
    if (!active) {
      registry?.onRowClose(rowKey);
      setSwiping(null);
      return;
    }
    methods.current?.reset();
    return () => {
      registry?.onRowClose(rowKey);
    };
  }, [active, registry, rowKey]);

  const togglePin = useCallback(() => {
    registry?.onRowClose(rowKey);
    close();
    onTogglePin?.();
  }, [close, onTogglePin, registry, rowKey]);

  const gestureInputs = useRef({ registry, rowKey });
  useLayoutEffect(() => {
    gestureInputs.current = { registry, rowKey };
  });

  const handleOpenStartDrag = useCallback(() => {
    const { registry: activeRegistry, rowKey: activeKey } = gestureInputs.current;
    activeRegistry?.onRowOpen(activeKey, close);
    if (selected !== 'none') setSwiping(activeKey);
  }, [close, selected]);

  const handleClose = useCallback(() => {
    const { registry: activeRegistry, rowKey: activeKey } = gestureInputs.current;
    activeRegistry?.onRowClose(activeKey);
    setSwiping(null);
  }, []);

  const pinLabel = t(pinned ? 'devices.companions.unpin' : 'devices.companions.pin');
  const renderLeftActions = useCallback(
    (_progress: SharedValue<number>, offset: SharedValue<number>) => (
      <View style={styles.leadingShell}>
        <CompanionPinSwipeAction
          actionTestID={actionTestID}
          pinned={pinned}
          label={pinLabel}
          onPress={togglePin}
          offset={offset}
          styles={styles}
          background={colors.swipeActionPin}
          foreground={colors.swipeActionText}
        />
      </View>
    ),
    [actionTestID, colors.swipeActionPin, colors.swipeActionText, pinLabel, pinned, styles, togglePin],
  );

  if (!active) {
    return <>{children}</>;
  }

  return (
    <ReanimatedSwipeable
      ref={methods}
      testID={testID}
      containerStyle={surface}
      childrenContainerStyle={surface}
      hitSlop={hitSlop}
      overshootLeft={false}
      onSwipeableOpenStartDrag={handleOpenStartDrag}
      onSwipeableClose={handleClose}
      renderLeftActions={renderLeftActions}
    >
      {children}
    </ReanimatedSwipeable>
  );
});

function CompanionPinSwipeAction({
  actionTestID,
  pinned,
  label,
  onPress,
  offset,
  styles,
  background,
  foreground,
}: {
  actionTestID?: string;
  pinned: boolean;
  label: string;
  onPress(): void;
  offset: SharedValue<number>;
  styles: ReturnType<typeof makeStyles>;
  background: string;
  foreground: string;
}) {
  const prepareDisclosure = useDisclosurePrepare();
  const animatedStyle = useAnimatedStyle(() => {
    const revealed = Math.max(0, offset.value);
    const progress = Math.min(1, revealed / LEADING_WIDTH);
    return {
      opacity: interpolate(progress, [0.15, 0.7], [0, 1], 'clamp'),
      transform: [{ scale: interpolate(progress, [0.15, 1], [0.5, 1], 'clamp') }],
      width: ACTION_SIZE,
    };
  });
  const PinIcon = pinned ? PinOff : Pin;
  return (
    <Animated.View style={[styles.action, { backgroundColor: background }, animatedStyle]}>
      <Pressable
        accessibilityLabel={label}
        accessibilityRole="button"
        onPressIn={() => prepareDisclosure()}
        onPress={onPress}
        style={styles.pressable}
        testID={actionTestID}
      >
        <View style={styles.icon}>
          <PinIcon size={iconSize.swipeAction} strokeWidth={iconStroke.regular} color={foreground} />
        </View>
      </Pressable>
    </Animated.View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    surface: { backgroundColor: colors.surface },
    leadingShell: { width: LEADING_WIDTH, overflow: 'visible' },
    action: {
      borderRadius: radius.pill,
      height: ACTION_SIZE,
      position: 'absolute',
      left: GAP,
      top: '50%',
      marginTop: -ACTION_SIZE / 2,
      overflow: 'hidden',
    },
    pressable: { flex: 1 },
    icon: {
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: 0,
      width: ACTION_SIZE,
      alignItems: 'center',
      justifyContent: 'center',
    },
  });
