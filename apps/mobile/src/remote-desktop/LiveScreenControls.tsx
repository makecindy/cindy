import SegmentedControl from "@expo/ui/community/segmented-control";
import { GlassContainer, GlassView } from "expo-glass-effect";
import {
  ChevronLeft,
  Monitor,
  SlidersHorizontal,
  Smartphone,
  Tablet,
  type LucideIcon,
} from "lucide-react-native";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Animated,
  BackHandler,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import { Text } from "@/components/AppText";
import { useReduceMotionEnabled } from "@/hooks/useReduceMotion";
import { BlurBackdrop } from "@/session/BlurBackdrop";
import { useLiquidGlassAvailable } from "@/session/useLiquidGlassAvailable";
import {
  fontWeight,
  iconSize,
  iconStroke,
  radius,
  spacing,
  textStyles,
  ThemeOverrideProvider,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import { liveScreenBackAction } from "./liveScreen";

export interface LiveScreenAction {
  key: string;
  icon: LucideIcon;
  label: string;
  onPress(): void;
}

export type LiveScreenPicture = "fit" | "fill" | "zoom";

export interface LiveScreenControlsProps {
  platform?: string;
  name: string;
  status: {
    text: string;
    tone: "live" | "connecting" | "failed";
    accessibilityLabel?: string;
  };
  actions: LiveScreenAction[];
  volume?: { down: LiveScreenAction; up: LiveScreenAction };
  posture?: LiveScreenAction[];
  orientation?: {
    following?: boolean;
    onFollow?(): void;
    rotate: { left: LiveScreenAction; right: LiveScreenAction };
  };
  picture: {
    value: LiveScreenPicture;
    editing: boolean;
    onChange(value: LiveScreenPicture): void;
    onDone(): void;
  };
  inputDisabled: boolean;
  onSettings(): void;
  onBack(): void;
  insets: { top: number; bottom: number; left: number; right: number };
  focused: boolean;
  hidden?: boolean;
  labels: {
    menu: string;
    orientation: string;
    follow: string;
    posture: string;
    picture: string;
    pictures: Record<LiveScreenPicture, string>;
    zoomHint: string;
    zoomDone: string;
    volume: string;
    settings: string;
    back: string;
  };
}

const BUTTON = 48;
const EDGE = spacing.sm;
const TAP_SLOP = 6;
const TUCK_MS = 2500;
const TUCK_REACH = BUTTON / 2;
const PANEL_WIDTH = 296;
const ACTION = 52;
const PICTURES: LiveScreenPicture[] = ["fit", "fill", "zoom"];
const ACTIONS_PER_ROW = 4;

function chunk<T>(items: T[], size: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    rows.push(items.slice(i, i + size));
  return rows;
}

type Side = "left" | "right";

const PanelGlass = createContext(false);
type Bounds = { left: number; right: number; top: number; bottom: number };

export function LiveScreenControls(props: LiveScreenControlsProps) {
  const { focused, insets, hidden, labels } = props;
  const window = useWindowDimensions();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const reduceMotion = useReduceMotionEnabled();
  const liquidGlass = useLiquidGlassAvailable();
  const [open, setOpen] = useState(false);
  const bounds = useMemo<Bounds>(
    () => ({
      left: insets.left + EDGE,
      right: window.width - insets.right - EDGE - BUTTON,
      top: insets.top + EDGE,
      bottom: window.height - insets.bottom - EDGE - BUTTON,
    }),
    [
      insets.bottom,
      insets.left,
      insets.right,
      insets.top,
      window.height,
      window.width,
    ],
  );
  const boundsRef = useRef(bounds);
  boundsRef.current = bounds;
  const rest = useRef<{ side: Side; y: number }>({ side: "right", y: 0.62 });
  const [tuckedSide, setTuckedSide] = useState<Side | null>(null);
  const [anchor, setAnchor] = useState(rest.current);
  const position = useRef(
    new Animated.ValueXY(restPoint(rest.current, bounds, false)),
  ).current;
  const tuckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const animate = (to: { x: number; y: number }) => {
    if (reduceMotion !== false) position.setValue(to);
    else
      Animated.spring(position, {
        toValue: to,
        useNativeDriver: false,
        friction: 8,
      }).start();
  };
  const animateRef = useRef(animate);
  animateRef.current = animate;
  const wake = () => {
    if (tuckTimer.current) clearTimeout(tuckTimer.current);
    tuckTimer.current = setTimeout(
      () => {
        setTuckedSide(rest.current.side);
        animateRef.current(restPoint(rest.current, boundsRef.current, true));
      },
      TUCK_MS,
    );
  };
  const wakeRef = useRef(wake);
  wakeRef.current = wake;
  useEffect(() => {
    wakeRef.current();
    return () => {
      if (tuckTimer.current) clearTimeout(tuckTimer.current);
    };
  }, []);
  useEffect(() => {
    position.setValue(restPoint(rest.current, bounds, false));
    setTuckedSide(null);
    wakeRef.current();
  }, [bounds, position]);

  const pan = useMemo(() => {
    let start = { x: 0, y: 0 };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => {
        if (tuckTimer.current) clearTimeout(tuckTimer.current);
        position.stopAnimation();
        setTuckedSide(null);
        start = restPoint(rest.current, boundsRef.current, false);
        position.setValue(start);
      },
      onPanResponderMove: (_, g) => {
        const b = boundsRef.current;
        position.setValue({
          x: clamp(start.x + g.dx, b.left, b.right),
          y: clamp(start.y + g.dy, b.top, b.bottom),
        });
      },
      onPanResponderRelease: (_, g) => {
        if (Math.abs(g.dx) < TAP_SLOP && Math.abs(g.dy) < TAP_SLOP) {
          setAnchor({ ...rest.current });
          setOpen(true);
          return;
        }
        const b = boundsRef.current;
        const x = clamp(start.x + g.dx, b.left, b.right);
        const y = clamp(start.y + g.dy, b.top, b.bottom);
        rest.current = {
          side:
            x + BUTTON / 2 < (b.left + b.right + BUTTON) / 2 ? "left" : "right",
          y: b.bottom > b.top ? (y - b.top) / (b.bottom - b.top) : 0,
        };
        animateRef.current(restPoint(rest.current, b, false));
        wakeRef.current();
      },
      onPanResponderTerminate: () => {
        position.setValue(restPoint(rest.current, boundsRef.current, false));
        wakeRef.current();
      },
    });
  }, [position]);

  const close = () => {
    setOpen(false);
    wakeRef.current();
  };
  const zooming = props.picture.editing;
  const closeRef = useRef(close);
  closeRef.current = close;
  const zoomDoneRef = useRef(props.picture.onDone);
  zoomDoneRef.current = props.picture.onDone;
  const backAction = liveScreenBackAction({
    focused,
    hidden: Boolean(hidden),
    open,
    zooming,
  });
  useEffect(() => {
    if (!backAction) return;
    const listener = BackHandler.addEventListener("hardwareBackPress", () => {
      if (backAction === "panel") closeRef.current();
      else zoomDoneRef.current();
      return true;
    });
    return () => listener.remove();
  }, [backAction]);
  const DeviceIcon =
    props.platform === "ipados"
      ? Tablet
      : props.platform === "tvos"
        ? Monitor
        : Smartphone;

  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      {zooming && !hidden && (
        <View
          pointerEvents="box-none"
          style={[styles.zoomBar, { top: insets.top + spacing.sm }]}
        >
          <Glass style={styles.zoomPill}>
            <Text numberOfLines={1} style={styles.zoomHint}>
              {labels.zoomHint}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={props.picture.onDone}
              hitSlop={spacing.sm}
              style={({ pressed }) => [
                styles.zoomDone,
                pressed && styles.pressed,
              ]}
              testID="liveScreen.zoomDone"
            >
              <Text style={styles.zoomDoneText}>{labels.zoomDone}</Text>
            </Pressable>
          </Glass>
        </View>
      )}
      {!open && !hidden && (
        <Animated.View
          {...pan.panHandlers}
          accessible
          accessibilityRole="button"
          accessibilityLabel={labels.menu}
          accessibilityActions={[{ name: "activate" }]}
          onAccessibilityAction={() => {
            setAnchor({ ...rest.current });
            setOpen(true);
          }}
          testID="liveScreen.controls"
          style={[
            styles.button,
            tuckedSide === "left" && styles.buttonTuckedLeft,
            tuckedSide === "right" && styles.buttonTuckedRight,
            { transform: position.getTranslateTransform() },
          ]}
        >
          <Glass interactive style={styles.buttonGlass}>
            <DeviceIcon
              size={iconSize.xl}
              strokeWidth={iconStroke.regular}
              color={colors.textPrimary}
            />
          </Glass>
        </Animated.View>
      )}
      {open && !hidden && (
        <ThemeOverrideProvider mode={liquidGlass ? "dark" : null}>
          <PanelGlass.Provider value={liquidGlass}>
            <LiveScreenPanel
              {...props}
              anchor={anchor}
              bounds={bounds}
              onClose={close}
              animated={reduceMotion === false}
            />
          </PanelGlass.Provider>
        </ThemeOverrideProvider>
      )}
    </View>
  );
}

function LiveScreenPanel({
  name,
  status,
  actions,
  volume,
  posture,
  orientation,
  picture,
  inputDisabled,
  onSettings,
  onBack,
  labels,
  insets,
  anchor,
  bounds,
  onClose,
  animated,
}: LiveScreenControlsProps & {
  anchor: { side: Side; y: number };
  bounds: Bounds;
  onClose(): void;
  animated: boolean;
}) {
  const window = useWindowDimensions();
  const { colors, mode } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const glass = useContext(PanelGlass);
  const [height, setHeight] = useState(0);
  const scale = useRef(new Animated.Value(animated ? 0.92 : 1)).current;
  useEffect(() => {
    if (animated)
      Animated.spring(scale, {
        toValue: 1,
        useNativeDriver: true,
        friction: 8,
        tension: 120,
      }).start();
  }, [animated, scale]);
  const wide = window.width > window.height;
  const width = Math.min(
    wide ? PANEL_WIDTH * 2 : PANEL_WIDTH,
    window.width - insets.left - insets.right - spacing.lg * 2,
  );
  const button = restPoint(anchor, bounds, false);
  const left = clamp(
    anchor.side === "right"
      ? button.x - spacing.sm - width
      : button.x + BUTTON + spacing.sm,
    insets.left + spacing.lg,
    window.width - insets.right - spacing.lg - width,
  );
  const scrollPanel = Platform.OS === "android";
  const maxHeight = Math.max(
    1,
    window.height - insets.top - insets.bottom - spacing.sm * 2,
  );
  const panelHeight = scrollPanel ? Math.min(height, maxHeight) : height;
  const top = clamp(
    button.y + BUTTON / 2 - panelHeight / 2,
    insets.top + spacing.sm,
    window.height - insets.bottom - spacing.sm - panelHeight,
  );
  const run = (action: () => void) => () => {
    onClose();
    action();
  };
  const dot =
    status.tone === "live"
      ? colors.statusReady
      : status.tone === "connecting"
        ? colors.statusAccent
        : colors.statusError;

  const footerControls = (
    <View style={styles.footer}>
      <Tile
        icon={ChevronLeft}
        label={labels.back}
        onPress={run(onBack)}
        style={styles.footerTile}
        testID="liveScreen.back"
      />
      <Tile
        icon={SlidersHorizontal}
        label={labels.settings}
        onPress={run(onSettings)}
        style={styles.footerTile}
        testID="liveScreen.settings"
      />
    </View>
  );
  const Slab = glass ? GlassContainer : Glass;
  const PanelFrame = scrollPanel ? Animated.ScrollView : Animated.View;

  return (
    <Pressable
      accessible={false}
      onPress={onClose}
      style={StyleSheet.absoluteFill}
      testID="liveScreen.panelBackdrop"
    >
      {glass && <BlurBackdrop />}
      <PanelFrame
        testID={scrollPanel ? "liveScreen.panelScroll" : undefined}
        onLayout={({ nativeEvent }) => setHeight(nativeEvent.layout.height)}
        style={[
          styles.panel,
          {
            width,
            left,
            top: height ? top : -window.height,
            ...(scrollPanel ? { maxHeight } : {}),
            transform: [{ scale }],
          },
        ]}
      >
        <Pressable
          onPress={() => undefined}
          accessible={false}
          accessibilityViewIsModal
          onAccessibilityEscape={onClose}
          testID="liveScreen.panel"
        >
          <Slab
            key={wide ? "wide" : "tall"}
            spacing={spacing.sm}
            style={[
              glass ? styles.panelOpen : styles.panelGlass,
              wide && styles.panelWide,
            ]}
          >
            <View style={wide ? styles.column : styles.stack}>
              <View style={styles.header}>
                <View style={[styles.dot, { backgroundColor: dot }]} />
                <View style={styles.headerText}>
                  <Text numberOfLines={1} style={styles.name}>
                    {name}
                  </Text>
                  <Text
                    accessibilityLabel={status.accessibilityLabel}
                    numberOfLines={1}
                    style={styles.status}
                  >
                    {status.text}
                  </Text>
                </View>
              </View>
              {actions.length > 0 && (
                <View style={styles.actionRows}>
                  {chunk(actions, ACTIONS_PER_ROW).map((row) => (
                    <View key={row[0].key} style={styles.actions}>
                      {row.map((action) => (
                        <ActionButton
                          key={action.key}
                          action={action}
                          disabled={inputDisabled}
                          onPress={run(action.onPress)}
                        />
                      ))}
                      {actions.length > ACTIONS_PER_ROW &&
                        Array.from(
                          { length: ACTIONS_PER_ROW - row.length },
                          (_, index) => (
                            <View key={`gap-${index}`} style={styles.action} />
                          ),
                        )}
                    </View>
                  ))}
                </View>
              )}
              {wide && <View style={styles.spacer} />}
              {wide && footerControls}
            </View>
            {wide && !glass && <View style={styles.verticalDivider} />}
            <View style={wide ? styles.column : styles.stack}>
              {orientation && (
                <Row label={labels.orientation}>
                  <View style={styles.volume}>
                    {orientation.onFollow && (
                      <Tile
                        role="switch"
                        on={orientation.following === true}
                        label={labels.follow}
                        disabled={inputDisabled}
                        onPress={orientation.onFollow}
                        style={styles.follow}
                        testID="liveScreen.follow"
                      />
                    )}
                    {[orientation.rotate.left, orientation.rotate.right].map(
                      (action) => (
                        <ChipButton
                          key={action.key}
                          action={action}
                          disabled={inputDisabled}
                        />
                      ),
                    )}
                  </View>
                </Row>
              )}
              {posture && (
                <Row label={labels.posture}>
                  <View style={styles.volume}>
                    {posture.map((action) => (
                      <ChipButton
                        key={action.key}
                        action={action}
                        disabled={inputDisabled}
                      />
                    ))}
                  </View>
                </Row>
              )}
              <Row label={labels.picture}>
                <SegmentedControl
                  values={PICTURES.map((value) => labels.pictures[value])}
                  selectedIndex={PICTURES.indexOf(picture.value)}
                  appearance={glass ? "dark" : mode}
                  style={styles.segments}
                  onChange={({ nativeEvent }) => {
                    const value = PICTURES[nativeEvent.selectedSegmentIndex];
                    if (!value) return;
                    if (value === "zoom") onClose();
                    picture.onChange(value);
                  }}
                  testID="liveScreen.picture"
                />
              </Row>
              {volume && (
                <Row label={labels.volume}>
                  <View style={styles.volume}>
                    {[volume.down, volume.up].map((action) => (
                      <ChipButton
                        key={action.key}
                        action={action}
                        disabled={inputDisabled}
                      />
                    ))}
                  </View>
                </Row>
              )}
              {!wide && !glass && <View style={styles.divider} />}
              {!wide && footerControls}
            </View>
          </Slab>
        </Pressable>
      </PanelFrame>
    </Pressable>
  );
}

function ActionButton({
  action,
  disabled,
  onPress,
}: {
  action: LiveScreenAction;
  disabled: boolean;
  onPress(): void;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const glass = useContext(PanelGlass);
  const Icon = action.icon;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={action.label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.action,
        pressed && !glass && styles.pressed,
        disabled && styles.disabled,
      ]}
      testID={`liveScreen.action.${action.key}`}
    >
      <Surface style={styles.actionCircle}>
        <Icon
          size={iconSize.xl}
          strokeWidth={iconStroke.regular}
          color={colors.textPrimary}
        />
      </Surface>
      <Text numberOfLines={1} style={styles.actionLabel}>
        {action.label}
      </Text>
    </Pressable>
  );
}

function ChipButton({
  action,
  disabled,
}: {
  action: LiveScreenAction;
  disabled: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <Tile
      icon={action.icon}
      label={action.label}
      iconOnly
      disabled={disabled}
      onPress={action.onPress}
      style={styles.chip}
      testID={`liveScreen.${action.key}`}
    />
  );
}

function Tile({
  icon: Icon,
  label,
  iconOnly = false,
  color,
  role = "button",
  on,
  disabled = false,
  onPress,
  style,
  testID,
}: {
  icon?: LucideIcon;
  label: string;
  iconOnly?: boolean;
  color?: string;
  role?: "button" | "switch";
  on?: boolean;
  disabled?: boolean;
  onPress(): void;
  style: object;
  testID: string;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const glass = useContext(PanelGlass);
  const foreground = on ? colors.ctaText : (color ?? colors.textPrimary);
  return (
    <Pressable
      accessibilityRole={role}
      accessibilityLabel={label}
      accessibilityState={
        role === "switch" ? { checked: on === true, disabled } : { disabled }
      }
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        style,
        pressed && !glass && styles.pressed,
        disabled && styles.disabled,
      ]}
      testID={testID}
    >
      <Surface on={on} style={styles.tileSurface}>
        {Icon && (
          <Icon
            size={iconSize.lg}
            strokeWidth={iconStroke.regular}
            color={foreground}
          />
        )}
        {!iconOnly && (
          <Text
            numberOfLines={1}
            style={[styles.tileLabel, { color: foreground }]}
          >
            {label}
          </Text>
        )}
      </Surface>
    </Pressable>
  );
}

function Surface({
  on,
  style,
  children,
}: {
  on?: boolean;
  style: object;
  children: ReactNode;
}) {
  const { colors, mode } = useTheme();
  const glass = useContext(PanelGlass);
  return glass ? (
    <GlassView
      colorScheme={mode}
      glassEffectStyle="regular"
      isInteractive
      tintColor={on ? colors.cta : undefined}
      style={style}
    >
      {children}
    </GlassView>
  ) : (
    <View
      style={[style, { backgroundColor: on ? colors.cta : colors.surfaceChip }]}
    >
      {children}
    </View>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.row}>
      <Text numberOfLines={1} style={styles.sectionLabel}>
        {label}
      </Text>
      <View style={styles.rowControl}>{children}</View>
    </View>
  );
}

function Glass({
  interactive = false,
  style,
  children,
}: {
  interactive?: boolean;
  spacing?: number;
  style: object;
  children: ReactNode;
}) {
  const { colors, mode } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const liquidGlass = useLiquidGlassAvailable();
  return liquidGlass ? (
    <GlassView
      colorScheme={mode}
      glassEffectStyle="regular"
      isInteractive={interactive}
      style={style}
    >
      {children}
    </GlassView>
  ) : (
    <View style={[style, styles.solid]}>
      <BlurBackdrop intensity={40} overlayColor={colors.sheetSurface} />
      {children}
    </View>
  );
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

function restPoint(
  rest: { side: Side; y: number },
  b: Bounds,
  tucked: boolean,
) {
  const tuck = tucked ? BUTTON / 2 + EDGE : 0;
  return {
    x: rest.side === "left" ? b.left - tuck : Math.max(b.left, b.right) + tuck,
    y: b.top + clamp(rest.y, 0, 1) * Math.max(0, b.bottom - b.top),
  };
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    button: {
      position: "absolute",
      left: 0,
      top: 0,
      width: BUTTON,
      height: BUTTON,
    },
    buttonTuckedLeft: {
      flexDirection: "row",
      justifyContent: "flex-start",
      width: BUTTON + TUCK_REACH,
    },
    buttonTuckedRight: {
      flexDirection: "row",
      justifyContent: "flex-end",
      left: -TUCK_REACH,
      width: BUTTON + TUCK_REACH,
    },
    buttonGlass: {
      width: BUTTON,
      height: BUTTON,
      borderRadius: radius.pill,
      overflow: "hidden",
      alignItems: "center",
      justifyContent: "center",
    },
    solid: {
      overflow: "hidden",
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
    },
    panel: { position: "absolute" },
    panelGlass: {
      borderRadius: radius.container,
      overflow: "hidden",
      paddingTop: spacing.lg,
      paddingBottom: spacing.sm,
      paddingHorizontal: spacing.lg,
      gap: spacing.md,
    },
    panelOpen: { paddingVertical: spacing.sm, gap: spacing.md },
    panelWide: { flexDirection: "row", gap: spacing.lg },
    stack: { gap: spacing.md },
    column: { flex: 1, gap: spacing.md },
    spacer: { flex: 1 },
    verticalDivider: {
      width: StyleSheet.hairlineWidth,
      backgroundColor: colors.border,
    },
    header: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
    dot: { width: spacing.sm, height: spacing.sm, borderRadius: radius.pill },
    headerText: { flex: 1, minWidth: 0 },
    name: {
      ...textStyles.body,
      fontWeight: fontWeight.semibold,
      color: colors.textPrimary,
    },
    status: { ...textStyles.caption, color: colors.textTertiary },
    actionRows: { gap: spacing.sm },
    actions: {
      flexDirection: "row",
      justifyContent: "space-between",
      paddingVertical: spacing.xs,
    },
    action: { flex: 1, alignItems: "center", gap: spacing.xs },
    actionCircle: {
      width: ACTION,
      height: ACTION,
      borderRadius: radius.pill,
      overflow: "hidden",
      alignItems: "center",
      justifyContent: "center",
    },
    actionLabel: { ...textStyles.caption, color: colors.textSecondary },
    row: { flexDirection: "row", alignItems: "center", gap: spacing.md },
    sectionLabel: {
      ...textStyles.footnote,
      fontWeight: fontWeight.semibold,
      color: colors.textTertiary,
      width: spacing.xxl,
    },
    rowControl: { flex: 1 },
    segments: { height: spacing.xxl },
    volume: { flexDirection: "row", gap: spacing.sm },
    follow: { flex: 2, height: spacing.xxl },
    chip: { flex: 1, height: spacing.xxl },
    tileSurface: {
      flex: 1,
      flexDirection: "row",
      gap: spacing.sm,
      borderRadius: radius.pill,
      overflow: "hidden",
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: spacing.sm,
    },
    tileLabel: { ...textStyles.bodySmall, fontWeight: fontWeight.medium },
    divider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.border,
    },
    footer: { flexDirection: "row", gap: spacing.sm },
    footerTile: { flex: 1, height: BUTTON - spacing.xs },
    zoomBar: {
      position: "absolute",
      left: 0,
      right: 0,
      alignItems: "center",
    },
    zoomPill: {
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.md,
      borderRadius: radius.pill,
      overflow: "hidden",
      paddingLeft: spacing.lg,
      paddingRight: spacing.xs,
      paddingVertical: spacing.xs,
    },
    zoomHint: { ...textStyles.footnote, color: colors.textSecondary },
    zoomDone: {
      borderRadius: radius.pill,
      backgroundColor: colors.cta,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.xs,
    },
    zoomDoneText: {
      ...textStyles.bodySmall,
      fontWeight: fontWeight.medium,
      color: colors.ctaText,
    },
    pressed: { opacity: 0.6 },
    disabled: { opacity: 0.4 },
  });
