import type { ViewInstance } from 'react-native';
import {
  isValidElement,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Animated,
  Easing,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
  type AccessibilityProps,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Check, ChevronLeft, ChevronRight, Minus } from "lucide-react-native";
import { Text } from "@/components/AppText";
import { FilterReminderDot } from "@/components/FilterReminderDot";
import { useNativeSheetPresentation } from "@/session/nativeModalPresentation";
import { useReduceMotionEnabled } from "@/hooks/useReduceMotion";
import type { NativePullDownAction } from "@/platform/chrome/NativePullDownMenu";
import {
  buildPullDownMenuSections,
  resolvePullDownSubmenu,
} from "@/platform/chrome/pullDownMenuModel";
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  motionDuration,
  motionEasing,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";

const MENU_MIN_WIDTH = 220;
const MENU_MAX_WIDTH = 300;
const MENU_GAP = 4;
const EDGE_MARGIN = spacing.sm;
const PREFERRED_MIN_HEIGHT = 240;

type Anchor = { x: number; y: number; width: number; height: number };
type Viewport = Pick<Anchor, "width" | "height">;

type ChildAccessibility = Pick<
  AccessibilityProps,
  | "accessibilityHint"
  | "accessibilityLabel"
  | "accessibilityState"
  | "accessibilityValue"
>;

function childAccessibility(children: ReactNode): ChildAccessibility {
  if (!isValidElement(children)) return {};
  const props = children.props as ChildAccessibility;
  return {
    accessibilityHint:
      typeof props.accessibilityHint === "string"
        ? props.accessibilityHint
        : undefined,
    accessibilityLabel:
      typeof props.accessibilityLabel === "string"
        ? props.accessibilityLabel
        : undefined,
    accessibilityState: props.accessibilityState ?? undefined,
    accessibilityValue: props.accessibilityValue ?? undefined,
  };
}

export function AnchoredPullDownMenu({
  accessibilityLabel,
  actions,
  children,
  disabled = false,
  longPress = false,
  onAction,
  onPress,
  style,
  testID,
  open: controlledOpen,
  trackPresentation = false,
  followAnchorOnResize = false,
  onOpenChange,
}: {
  accessibilityLabel?: string;
  actions: readonly NativePullDownAction[];
  children: ReactNode;
  disabled?: boolean;
  longPress?: boolean;
  onAction(id: string): void;
  onPress?(): void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  open?: boolean;
  trackPresentation?: boolean;
  followAnchorOnResize?: boolean;
  onOpenChange?(open: boolean): void;
}) {
  const styles = useThemedStyles(makeStyles);
  const anchorRef = useRef<ViewInstance>(null);
  const measurement = useRef(0);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [path, setPath] = useState<string[]>([]);
  const open = anchor !== null;
  useNativeSheetPresentation({ kind: "action-menu", name: "anchored-pull-down", visible: trackPresentation && open });
  const controlled = controlledOpen !== undefined;

  const close = useCallback(() => {
    measurement.current += 1;
    setAnchor(null);
    onOpenChange?.(false);
  }, [onOpenChange]);
  const measureAnchor = useCallback((viewport?: Viewport, onMissingAnchor?: () => void) => {
    if (disabled) return;
    const node = anchorRef.current;
    if (!node) return;
    const request = ++measurement.current;
    node.measureInWindow((x, y, width, height) => {
      if (request !== measurement.current || node !== anchorRef.current) return;
      if (viewport && !(
        width > 0 && height > 0 && x + width > 0 && y + height > 0
        && x < viewport.width && y < viewport.height
      )) {
        onMissingAnchor?.();
        return;
      }
      if (!viewport) setPath([]);
      setAnchor({ x, y, width, height });
    });
  }, [disabled]);
  const show = useCallback(() => measureAnchor(), [measureAnchor]);
  const refreshAnchor = useCallback((viewport: Viewport) => measureAnchor(viewport, close), [close, measureAnchor]);
  useEffect(() => {
    if (!controlled) return;
    if (controlledOpen) show();
    else {
      measurement.current += 1;
      setAnchor(null);
    }
  }, [controlled, controlledOpen, show]);

  const child = childAccessibility(children);
  return (
    <>
      {controlled ? (
        <View ref={anchorRef} collapsable={false} style={style} testID={testID}>{children}</View>
      ) : (
      <Pressable
        ref={anchorRef}
        accessibilityHint={child.accessibilityHint}
        accessibilityLabel={accessibilityLabel ?? child.accessibilityLabel}
        accessibilityRole="button"
        accessibilityState={{ ...child.accessibilityState, ...(disabled ? { disabled: true } : {}), expanded: open }}
        accessibilityValue={child.accessibilityValue}
        collapsable={false}
        disabled={disabled}
        onLongPress={longPress ? show : undefined}
        onPress={longPress ? onPress : show}
        style={({ pressed }) => [style, pressed && styles.triggerPressed]}
        testID={testID}
      >
        <View
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          style={style ? styles.triggerFill : undefined}
        >
          {children}
        </View>
      </Pressable>
      )}
      {followAnchorOnResize && (controlled ? controlledOpen : open) ? (
        <ViewportAnchorWatcher onChange={refreshAnchor} />
      ) : null}
      {open ? (
        <AnchoredMenuOverlay
          actions={actions}
          anchor={anchor}
          disabled={disabled}
          onAction={onAction}
          onBack={() => setPath((current) => current.slice(0, -1))}
          onClose={close}
          onEnter={(id) => setPath((current) => [...current, id])}
          path={path}
          testID={testID ? `${testID}.menu` : undefined}
        />
      ) : null}
    </>
  );
}

// Subscribe only while the opted-in menu is requested, including while the
// first measure is in flight. Closed rows do not each watch window resizes.
function ViewportAnchorWatcher({ onChange }: { onChange(viewport: Viewport): void }) {
  const { width, height } = useWindowDimensions();
  const previousViewport = useRef<Viewport>({ width, height });

  useEffect(() => {
    const previous = previousViewport.current;
    if (width === previous.width && height === previous.height) return;
    previousViewport.current = { width, height };
    onChange({ width, height });
  }, [height, onChange, width]);

  return null;
}

function AnchoredMenuOverlay({
  actions,
  anchor,
  disabled = false,
  onAction,
  onBack,
  onClose,
  onEnter,
  path,
  testID,
}: {
  actions: readonly NativePullDownAction[];
  anchor: Anchor;
  disabled?: boolean;
  onAction(id: string): void;
  onBack(): void;
  onClose(): void;
  onEnter(id: string): void;
  path: readonly string[];
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const reduceMotion = useReduceMotionEnabled();
  const progress = useRef(new Animated.Value(reduceMotion ? 1 : 0)).current;

  useEffect(() => {
    if (reduceMotion) {
      progress.setValue(1);
      return;
    }
    Animated.timing(progress, {
      toValue: 1,
      duration: motionDuration.fast,
      easing: Easing.bezier(...motionEasing.out),
      useNativeDriver: true,
    }).start();
  }, [progress, reduceMotion]);

  const submenu = path.length ? resolvePullDownSubmenu(actions, path) : null;
  const pageActions = submenu?.subactions ?? actions;
  const sections = buildPullDownMenuSections(pageActions);

  const width = Math.min(
    MENU_MAX_WIDTH,
    Math.max(MENU_MIN_WIDTH, anchor.width),
    window.width - EDGE_MARGIN * 2,
  );
  const anchorCenter = anchor.x + anchor.width / 2;
  const clampLeft = (value: number) =>
    Math.min(Math.max(EDGE_MARGIN, value), window.width - EDGE_MARGIN - width);
  const left =
    Math.abs(anchorCenter - window.width / 2) <= window.width * 0.1
      ? clampLeft(anchorCenter - width / 2)
      : anchorCenter > window.width / 2
        ? clampLeft(
            Math.min(anchor.x + anchor.width, window.width - EDGE_MARGIN) -
              width,
          )
        : clampLeft(anchor.x);
  const spaceBelow =
    window.height -
    insets.bottom -
    EDGE_MARGIN -
    (anchor.y + anchor.height + MENU_GAP);
  const spaceAbove = anchor.y - MENU_GAP - insets.top - EDGE_MARGIN;
  const below = spaceBelow >= PREFERRED_MIN_HEIGHT || spaceBelow >= spaceAbove;
  const maxHeight = Math.max(below ? spaceBelow : spaceAbove, 120);
  const vertical = below
    ? { top: anchor.y + anchor.height + MENU_GAP }
    : { bottom: window.height - anchor.y + MENU_GAP };

  const choose = (action: NativePullDownAction) => {
    if (disabled || action.disabled) return;
    if (action.subactions?.length && !action.displayInline) {
      onEnter(action.id);
      return;
    }
    onAction(action.id);
    if (!action.keepPresented) onClose();
  };

  return (
    <Modal
      animationType="none"
      navigationBarTranslucent
      onRequestClose={submenu ? onBack : onClose}
      statusBarTranslucent
      supportedOrientations={[
        "portrait",
        "portrait-upside-down",
        "landscape-left",
        "landscape-right",
      ]}
      transparent
      visible
    >
      <Pressable
        accessible={false}
        onPress={onClose}
        style={StyleSheet.absoluteFill}
        testID={testID ? `${testID}.backdrop` : undefined}
      />
      <Animated.View
        accessibilityViewIsModal
        style={[
          styles.positioner,
          { left, width, ...vertical },
          {
            opacity: progress,
            transform: [
              {
                scale: progress.interpolate({
                  inputRange: [0, 1],
                  outputRange: [0.96, 1],
                }),
              },
            ],
          },
        ]}
      >
        <View style={styles.panel} testID={testID ?? "pullDownMenu"}>
          <ScrollView
            bounces={false}
            contentContainerStyle={styles.panelBody}
            style={{ maxHeight }}
            showsVerticalScrollIndicator
          >
            {submenu ? (
              <Pressable
                accessibilityLabel={submenu.title}
                accessibilityRole="button"
                onPress={onBack}
                style={({ pressed }) => [
                  styles.row,
                  pressed && styles.rowPressed,
                ]}
              >
                <View style={styles.leading}>
                  <ChevronLeft
                    color={colors.textSecondary}
                    size={iconSize.md}
                    strokeWidth={iconStroke.medium}
                  />
                </View>
                <Text numberOfLines={1} style={styles.backTitle}>
                  {submenu.title}
                </Text>
              </Pressable>
            ) : null}
            {sections.map((section, index) => (
              <View key={section.key}>
                {index > 0 || submenu ? <View style={styles.divider} /> : null}
                {section.title ? (
                  <Text accessibilityRole="header" style={styles.sectionTitle}>
                    {section.title}
                  </Text>
                ) : null}
                {section.rows.map((action) => (
                  <MenuRow
                    key={action.id}
                    action={action}
                    onPress={() => choose(action)}
                  />
                ))}
              </View>
            ))}
          </ScrollView>
        </View>
      </Animated.View>
    </Modal>
  );
}

function MenuRow({
  action,
  onPress,
}: {
  action: NativePullDownAction;
  onPress(): void;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const submenu = !!action.subactions?.length && !action.displayInline;
  const tint = action.destructive ? colors.destructive : colors.textPrimary;
  const Icon = action.icon;
  return (
    <Pressable
      accessibilityLabel={
        action.subtitle ? `${action.title}, ${action.subtitle}` : action.title
      }
      accessibilityRole="menuitem"
      accessibilityState={{
        checked:
          action.state === "mixed"
            ? "mixed"
            : action.state === "on"
              ? true
              : undefined,
        disabled: !!action.disabled,
      }}
      disabled={action.disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        pressed && styles.rowPressed,
        action.disabled && styles.rowDisabled,
      ]}
      testID={`pullDownMenu.item.${action.id}`}
    >
      <View style={styles.leading}>
        {action.state === "on" ? (
          <Check
            color={tint}
            size={iconSize.md}
            strokeWidth={iconStroke.medium}
          />
        ) : action.state === "mixed" ? (
          <Minus
            color={tint}
            size={iconSize.md}
            strokeWidth={iconStroke.medium}
          />
        ) : Icon ? (
          <Icon color={tint} size={iconSize.md} strokeWidth={iconStroke.regular} />
        ) : null}
      </View>
      <View style={styles.rowText}>
        <Text
          numberOfLines={2}
          style={[
            styles.rowTitle,
            action.destructive && { color: colors.destructive },
          ]}
        >
          {action.title}
        </Text>
        {action.subtitle ? (
          <Text numberOfLines={2} style={styles.rowSubtitle}>
            {action.subtitle}
          </Text>
        ) : null}
      </View>
      {action.filterReminder ? <FilterReminderDot /> : null}
      {submenu ? (
        <ChevronRight
          color={colors.textTertiary}
          size={iconSize.md}
          strokeWidth={iconStroke.regular}
        />
      ) : null}
    </Pressable>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    triggerFill: {
      flexGrow: 1,
    },
    triggerPressed: {
      opacity: 0.72,
    },
    positioner: {
      position: "absolute",
    },
    panel: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: 1,
      overflow: "hidden",
    },
    panelBody: {
      padding: spacing.xs,
    },
    row: {
      alignItems: "center",
      borderRadius: radius.container,
      flexDirection: "row",
      gap: spacing.md,
      minHeight: 44,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    rowPressed: {
      backgroundColor: colors.surfaceChip,
    },
    rowDisabled: {
      opacity: 0.4,
    },
    leading: {
      alignItems: "center",
      width: iconSize.md,
    },
    rowText: {
      flex: 1,
      minWidth: 0,
    },
    rowTitle: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.body,
    },
    rowSubtitle: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    backTitle: {
      color: colors.textSecondary,
      flex: 1,
      fontSize: typeScale.body,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.body,
    },
    sectionTitle: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.caption,
      paddingBottom: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingTop: spacing.sm,
    },
    divider: {
      backgroundColor: colors.border,
      height: StyleSheet.hairlineWidth,
      marginHorizontal: spacing.sm,
      marginVertical: spacing.xs,
    },
  });
