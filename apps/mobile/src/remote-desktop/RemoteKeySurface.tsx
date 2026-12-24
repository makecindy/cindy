import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { StyleSheet, View, type GestureResponderEvent } from "react-native";
import Animated from "react-native-reanimated";
import { RetroKeycap, type RetroKeycapProfile } from "./RetroKeycap";
import { useReduceMotionEnabled } from "@/hooks/useReduceMotion";
import {
  ArrowBigUp,
  ArrowBigUpDash,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Command,
  CornerDownLeft,
  Delete,
  Globe,
  Keyboard,
  Option,
  Redo2,
  Undo2,
  ArrowRightToLine,
  type LucideIcon,
} from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Text } from "@/components/AppText";
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  type ThemeColors,
} from "@/theme";
import {
  KEY_CAPS,
  KEY_FN,
  RemoteKeyInput,
  fnLayerCode,
  type RemoteKeyEvent,
  type KeyLatch,
} from "./remoteKeyInput";
import {
  ESCAPE_CELL,
  FN_CELL,
  KEY_PAGE,
  classicKeyboardRows,
  keyAt,
  keyRects,
  keyboardRows,
  type KeyStrip,
  type HostPlatform,
  type KeyCell,
  type KeyRect,
} from "./remoteKeyLayout";

export type SystemKeyAction = {
  id: string;
  label: string;
  Icon: LucideIcon;
  press(): void;
};

const INPUT_METHOD = "inputMethod";
const SWITCH_INPUT_SOURCE = "switchInputSource";
const HINT_WIDTH = 160;
const STRIP_END = "stripEnd.";
const FN_LEGENDS: Record<string, string> = {
  Delete: "Del",
  Home: "Home",
  End: "End",
  PageUp: "PgUp",
  PageDown: "PgDn",
};
const KEY_ICONS: Record<string, LucideIcon> = {
  Backspace: Delete,
  Tab: ArrowRightToLine,
  [KEY_CAPS]: ArrowBigUpDash,
  Enter: CornerDownLeft,
  ShiftLeft: ArrowBigUp,
  ShiftRight: ArrowBigUp,
  ArrowLeft: ChevronLeft,
  ArrowRight: ChevronRight,
  ArrowUp: ChevronUp,
  ArrowDown: ChevronDown,
};
const MAC_ICONS: Record<string, LucideIcon> = {
  ControlLeft: ChevronUp,
  ControlRight: ChevronUp,
  AltLeft: Option,
  AltRight: Option,
  MetaLeft: Command,
  MetaRight: Command,
};
const PC_LEGENDS: Record<string, string> = {
  ControlLeft: "Ctrl",
  ControlRight: "Ctrl",
  AltLeft: "Alt",
  AltRight: "Alt",
};

type KeycapAppearance = RetroKeycapProfile | "themed";

const Keycap = memo(function Keycap({
  rect,
  styles,
  palette,
  legend,
  shifted,
  Icon,
  label,
  subdued,
  pressed,
  latch,
  appearance,
  animate,
  onActivate,
  disabled,
}: {
  rect: KeyRect;
  styles: ReturnType<typeof makeStyles>;
  palette: ThemeColors;
  legend?: string;
  shifted?: string;
  Icon?: LucideIcon;
  label: string;
  subdued: boolean;
  pressed: boolean;
  latch: KeyLatch | null;
  appearance?: KeycapAppearance;
  animate: boolean;
  onActivate(id: string): void;
  disabled: boolean;
}) {
  const selected = latch !== null;
  const themed = appearance === "themed";
  const hardware =
    appearance && appearance !== "themed" ? appearance : undefined;
  const foreground =
    selected && !hardware
      ? palette.ctaText
      : themed || rect.bare || (subdued && !hardware)
        ? palette.textSecondary
        : palette.textPrimary;
  const small = (legend?.length ?? 0) > 1;
  const travel = Math.min(hardware?.travel ?? 1.25, rect.height * 0.12);
  const splitPrint =
    themed && Boolean(shifted) && rect.width >= 26 && rect.height >= 26;
  const depressed = pressed || selected;
  const travelDuration = animate ? (depressed ? 45 : 110) : 0;
  return (
    <View
      testID={`remoteDesktop.key.${rect.id}`}
      accessible
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected, disabled }}
      accessibilityActions={[{ name: "activate" }]}
      onAccessibilityAction={() => onActivate(rect.id)}
      style={[
        styles.key,
        subdued && styles.keySubdued,
        rect.bare && styles.keyBare,
        hardware && styles.hardwareWindow,
        themed && styles.themedBed,
        pressed && !appearance && styles.keyPressed,
        selected && !appearance && styles.keySelected,
        {
          left: rect.x,
          top: rect.y,
          width: rect.width,
          height: rect.height,
        },
      ]}
    >
      {hardware && (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.keySocket,
            { backgroundColor: hardware.material.contact },
            {
              opacity: depressed ? 0.2 : 0.8,
              transitionProperty: "opacity",
              transitionDuration: animate ? 110 : 0,
            },
          ]}
        />
      )}
      <Animated.View
        pointerEvents="none"
        testID={`remoteDesktop.keyFace.${rect.id}`}
        style={[
          styles.keyFace,
          themed && styles.themedFace,
          themed && subdued && styles.themedControl,
          themed && pressed && styles.keyPressed,
          themed && selected && styles.keySelected,
          splitPrint && styles.themedPrint,
          appearance
            ? {
                bottom: travel,
                transform: [{ translateY: depressed ? travel : 0 }],
                transitionProperty: "transform",
                transitionDuration: travelDuration,
                transitionTimingFunction: "ease-out",
              }
            : null,
        ]}
      >
        {hardware ? (
          <RetroKeycap
            profile={hardware}
            rect={rect}
            legend={legend}
            shifted={shifted}
            depressed={depressed}
            travelDuration={travelDuration}
          />
        ) : (
          <>
            {shifted && (!themed || splitPrint) ? (
              <Text
                numberOfLines={1}
                style={[
                  styles.shiftedLegend,
                  splitPrint && styles.themedAlternate,
                  selected && { color: foreground },
                ]}
              >
                {shifted}
              </Text>
            ) : null}
            {Icon ? (
              <Icon
                size={rect.half ? iconSize.sm : iconSize.action}
                strokeWidth={iconStroke.regular}
                color={foreground}
              />
            ) : legend ? (
              <Text
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.7}
                style={[
                  small || (shifted && !themed)
                    ? styles.smallLegend
                    : styles.legend,
                  { color: foreground },
                ]}
              >
                {legend}
              </Text>
            ) : null}
            {themed &&
              rect.height >= 26 &&
              (rect.code === "KeyF" || rect.code === "KeyJ") && (
                <View style={styles.homingBar} />
              )}
          </>
        )}
        {latch === "locked" && (
          <View
            testID={`remoteDesktop.keyLock.${rect.id}`}
            style={[
              hardware ? styles.hardwareLatch : styles.lockMark,
              { backgroundColor: hardware?.material.ink ?? foreground },
            ]}
          />
        )}
      </Animated.View>
    </View>
  );
});

export type RemoteKeySurfaceInput = {
  reset(): void;
  resync(): void;
};

export function RemoteKeySurface({
  platform,
  enabled,
  allowInput,
  send,
  systemActions,
  undo,
  redo,
  keyLabel,
  onInputMethod,
  onSwitchInputSource,
  extendedKeys = false,
  compact = false,
  mode = "keyboard",
  strip,
  stripEnd,
  palette,
  keycap,
  keyGap,
  renderOverlay,
  testID = "remoteDesktop.keys",
  inputRef,
  onKeyDown,
}: {
  onKeyDown?: (code: string) => void;
  platform: HostPlatform;
  enabled: boolean;
  allowInput(): boolean;
  send(message: object): void;
  systemActions: SystemKeyAction[];
  undo(): void;
  redo(): void;
  keyLabel(code: string): string;
  onInputMethod?: () => void;
  onSwitchInputSource?: () => void;
  extendedKeys?: boolean;
  compact?: boolean;
  mode?: "keyboard" | "classic" | "bar";
  strip?: KeyStrip;
  stripEnd?: ReactNode[];
  palette?: ThemeColors;
  keycap?: KeycapAppearance;
  keyGap?: number;
  renderOverlay?: (rects: KeyRect[]) => ReactNode;
  testID?: string;
  inputRef?: MutableRefObject<RemoteKeySurfaceInput | null>;
}) {
  const { t } = useTranslation();
  const { colors: themeColors } = useTheme();
  const colors = palette ?? themeColors;
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const input = useRef(new RemoteKeyInput()).current;
  const touches = useRef(new Map<string | number, KeyRect>());
  const [size, setSize] = useState({ width: 0, height: 0 });
  const reduceMotion = useReduceMotionEnabled();
  const [pressed, setPressed] = useState<ReadonlySet<string>>(new Set());
  const [symbols, setSymbols] = useState(false);
  const [, refresh] = useState(0);

  const actions = useMemo(() => {
    const entries: Record<string, () => void> = {
      undo,
      redo,
      [KEY_PAGE]: () => setSymbols((value) => !value),
    };
    if (onInputMethod) entries[INPUT_METHOD] = onInputMethod;
    if (onSwitchInputSource) entries[SWITCH_INPUT_SOURCE] = onSwitchInputSource;
    for (const action of systemActions) entries[action.id] = action.press;
    return entries;
  }, [undo, redo, onInputMethod, onSwitchInputSource, systemActions]);
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  const systemKey = systemActions.map((action) => action.id).join();
  const hasInputMethod = Boolean(onInputMethod);
  const hasSwitchInputSource = Boolean(onSwitchInputSource);
  const stripEndCount = stripEnd?.length ?? 0;
  const stripKey = strip ? `${strip.height},${strip.left},${strip.right}` : "";
  const allRects = useMemo(() => {
    if (mode === "classic")
      return keyRects(
        classicKeyboardRows(platform),
        size.width,
        size.height,
        false,
        keyGap,
      );
    const gap = compact ? 0.3 : 0.6;
    const bareKey = (code: string): KeyCell => ({
      id: code,
      code,
      weight: 1,
      bare: true,
    });
    const typingStrip: KeyCell[] =
      mode === "bar"
        ? [
            ESCAPE_CELL,
            bareKey("Tab"),
            { ...bareKey("ArrowLeft"), groupGap: gap },
            bareKey("ArrowUp"),
            bareKey("ArrowDown"),
            bareKey("ArrowRight"),
            ...(!compact && hasSwitchInputSource
              ? [{ id: SWITCH_INPUT_SOURCE, weight: 1, bare: true, groupGap: gap }]
              : []),
          ]
        : [
            ESCAPE_CELL,
            ...(compact ? [bareKey("Tab")] : []),
            ...(compact && strip
              ? []
              : systemKey
                  .split(",")
                  .filter(Boolean)
                  .map((id, index) => ({
                    id,
                    weight: 1,
                    bare: true,
                    groupGap: index === 0 ? gap : 0,
                  }))),
            { id: "undo", weight: 1, bare: true, groupGap: gap },
            { id: "redo", weight: 1, bare: true },
            { ...FN_CELL, groupGap: gap },
            ...(hasSwitchInputSource
              ? [{ id: SWITCH_INPUT_SOURCE, weight: 1, bare: true }]
              : []),
            ...(hasInputMethod
              ? [{ id: INPUT_METHOD, weight: 1, bare: true }]
              : []),
            ...Array.from({ length: stripEndCount }, (_, index) => ({
              id: `${STRIP_END}${index}`,
              weight: 1,
              bare: true,
              groupGap: index === 0 ? gap : 0,
            })),
          ];
    const rows =
      mode === "bar"
        ? [typingStrip]
        : keyboardRows(platform, typingStrip, compact, symbols, extendedKeys);
    return keyRects(rows, size.width, size.height, strip ?? {}, keyGap);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    stripEndCount,
    platform,
    systemKey,
    hasInputMethod,
    hasSwitchInputSource,
    extendedKeys,
    compact,
    symbols,
    size,
    mode,
    keyGap,
    stripKey,
  ]);
  const rects = useMemo(
    () => allRects.filter((rect) => !rect.id.startsWith(STRIP_END)),
    [allRects],
  );
  const rectsRef = useRef(rects);
  rectsRef.current = rects;

  const emit = useCallback((events: RemoteKeyEvent[]) => {
    if (events.length) send({ type: "events", events });
  }, [send]);
  const resetInput = useCallback(() => {
    input.reset();
    touches.current.clear();
    setPressed(new Set());
  }, [input]);
  useLayoutEffect(() => {
    if (!inputRef) return;
    const surface = { reset: resetInput, resync: () => emit(input.resync()) };
    inputRef.current = surface;
    return () => {
      if (inputRef.current === surface) inputRef.current = null;
    };
  }, [emit, input, inputRef, resetInput]);
  const showPressed = () => {
    setPressed(new Set([...touches.current.values()].map((rect) => rect.id)));
    refresh((value) => value + 1);
  };
  const begin = (touch: string | number, rect: KeyRect) => {
    if (touches.current.has(touch)) return;
    const alreadyPressed = [...touches.current.values()].some(
      (held) => held.code === rect.code,
    );
    touches.current.set(touch, rect);
    if (rect.code && allowInput()) {
      emit(input.press(touch, rect.code));
      if (!alreadyPressed) onKeyDown?.(rect.code);
    }
    showPressed();
  };
  const finish = (touch: string | number, cancelled: boolean) => {
    const rect = touches.current.get(touch);
    if (!rect) return;
    touches.current.delete(touch);
    emit(input.release(touch, cancelled));
    if (!rect.code && !cancelled && (rect.id === KEY_PAGE || allowInput())) {
      if (rect.id !== KEY_PAGE) emit(input.suspend());
      actionsRef.current[rect.id]?.();
      if (rect.id !== KEY_PAGE) emit(input.resync());
    }
    showPressed();
  };
  const touchId = (event: GestureResponderEvent) =>
    event.nativeEvent.identifier ?? "touch";

  useEffect(() => {
    if (enabled) return;
    resetInput();
    send({ type: "releaseInput" });
  }, [enabled, resetInput, send]);
  useEffect(
    () => () => {
      input.reset();
      touches.current.clear();
      send({ type: "releaseInput" });
    },
    [input, send],
  );

  const label = (rect: KeyRect) => {
    if (rect.id === INPUT_METHOD) return t("remoteDesktop.inputMethod");
    if (rect.id === SWITCH_INPUT_SOURCE)
      return t("remoteDesktop.switchInputSource");
    if (rect.id === "undo") return t("remoteDesktop.keyUndo");
    if (rect.id === "redo") return t("remoteDesktop.keyRedo");
    if (rect.id === KEY_PAGE)
      return symbols ? "ABC" : t("remoteDesktop.functionKeys");
    const system = systemActions.find((action) => action.id === rect.id);
    if (system) return system.label;
    if (rect.id === KEY_FN) return "Fn";
    if (rect.id === KEY_CAPS) return "Caps Lock";
    if (rect.id === "Space") return t("remoteDesktop.keySpace");
    return keyLabel(rect.code ?? rect.id);
  };
  const legend = (rect: KeyRect, fn: boolean, uppercase: boolean) => {
    if (fn && rect.code) {
      const resolved = fnLayerCode(rect.code);
      if (resolved !== rect.code) return FN_LEGENDS[resolved] ?? resolved;
    }
    if (rect.legend)
      return /^Key/.test(rect.id) && !uppercase && mode !== "classic"
        ? rect.legend.toLowerCase()
        : rect.legend;
    if (rect.id === "Escape") return "esc";
    if (rect.id === KEY_FN) return "fn";
    if (rect.code === "MetaLeft" || rect.code === "MetaRight")
      return platform === "win32" ? "Win" : "Super";
    return rect.code ? PC_LEGENDS[rect.code] : undefined;
  };
  const icon = (rect: KeyRect, fn: boolean) => {
    if (rect.id === INPUT_METHOD) return Keyboard;
    if (rect.id === SWITCH_INPUT_SOURCE) return Globe;
    if (rect.id === "undo") return Undo2;
    if (rect.id === "redo") return Redo2;
    const system = systemActions.find((action) => action.id === rect.id);
    if (system) return system.Icon;
    if (!rect.code || rect.legend !== undefined) return undefined;
    if (fn && fnLayerCode(rect.code) !== rect.code) return undefined;
    return (
      KEY_ICONS[rect.code] ??
      (platform === "darwin" ? MAC_ICONS[rect.code] : undefined)
    );
  };
  const hint = rects.find(
    (rect) => rect.bare && !rect.code && pressed.has(rect.id),
  );
  const fn = input.latch(KEY_FN) !== null;
  const uppercase = input.uppercase();
  const activateRef = useRef((_id: string) => {});
  activateRef.current = (id) => {
    if (!enabled) return;
    const rect = rectsRef.current.find((item) => item.id === id);
    if (!rect) return;
    begin("accessibility", rect);
    finish("accessibility", false);
  };
  const activate = useCallback((id: string) => activateRef.current(id), []);

  const keys = (
    <View
      testID={testID}
      pointerEvents="box-only"
      style={styles.surface}
      onLayout={({ nativeEvent: { layout } }) =>
        setSize({ width: layout.width, height: layout.height })
      }
      onTouchStart={(event) => {
        if (!enabled) return;
        const { locationX, locationY } = event.nativeEvent;
        const rect = keyAt(rectsRef.current, locationX, locationY);
        if (rect) begin(touchId(event), rect);
      }}
      onTouchEnd={(event) => finish(touchId(event), false)}
      onTouchCancel={(event) => finish(touchId(event), true)}
    >
      {rects.map((rect) => (
        <Keycap
          key={rect.id}
          rect={rect}
          styles={styles}
          palette={colors}
          legend={legend(rect, fn, uppercase)}
          shifted={
            fn && rect.code && fnLayerCode(rect.code) !== rect.code
              ? undefined
              : rect.shifted
          }
          Icon={icon(rect, fn)}
          label={label(rect)}
          subdued={
            !rect.bare &&
            (Boolean(rect.control) || (!rect.legend && rect.id !== "Space"))
          }
          pressed={pressed.has(rect.id)}
          latch={rect.code ? input.latch(rect.code) : null}
          appearance={rect.bare ? undefined : keycap}
          animate={reduceMotion === false}
          onActivate={activate}
          disabled={!enabled}
        />
      ))}
      {renderOverlay?.(rects)}
      {hint ? (
        <View
          testID="remoteDesktop.keyHint"
          style={[
            styles.hint,
            {
              top: hint.y + hint.height + 2,
              left: Math.max(
                0,
                Math.min(
                  size.width - HINT_WIDTH,
                  hint.x + (hint.width - HINT_WIDTH) / 2,
                ),
              ),
            },
          ]}
        >
          <Text numberOfLines={1} style={styles.hintText}>
            {label(hint)}
          </Text>
        </View>
      ) : null}
    </View>
  );
  if (!stripEnd?.length) return keys;
  return (
    <View pointerEvents="box-none" style={styles.surface}>
      {keys}
      {stripEnd.map((node, index) => {
        const cell = allRects.find(
          (rect) => rect.id === `${STRIP_END}${index}`,
        );
        return cell ? (
          <View
            key={cell.id}
            style={[
              styles.stripEnd,
              {
                left: cell.x,
                top: cell.y,
                width: cell.width,
                height: cell.height,
              },
            ]}
          >
            {node}
          </View>
        ) : null;
      })}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    surface: { flex: 1, minHeight: 0 },
    stripEnd: {
      position: "absolute",
      alignItems: "center",
      justifyContent: "center",
    },
    key: {
      position: "absolute",
      alignItems: "center",
      justifyContent: "center",
      overflow: "hidden",
      borderRadius: radius.control,
      backgroundColor: colors.surfaceChip,
    },
    keySubdued: {
      backgroundColor: colors.surfaceElevated,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.borderTranslucent,
    },
    keyBare: { backgroundColor: "transparent", borderRadius: radius.pill },
    hardwareWindow: {
      backgroundColor: "transparent",
      borderWidth: 0,
      borderRadius: radius.micro,
    },
    themedBed: { backgroundColor: colors.border, borderWidth: 0 },
    themedFace: {
      borderRadius: radius.control,
      backgroundColor: colors.surfaceChip,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.borderTranslucent,
    },
    themedControl: { backgroundColor: colors.surfaceElevated },
    themedPrint: {
      alignItems: "flex-start",
      justifyContent: "flex-end",
      paddingLeft: spacing.sm,
    },
    themedAlternate: {
      position: "absolute",
      right: spacing.xs,
      top: 0,
      color: colors.textTertiary,
    },
    keyFace: {
      ...StyleSheet.absoluteFill,
      alignItems: "center",
      justifyContent: "center",
    },
    keySocket: {
      ...StyleSheet.absoluteFill,
      top: 5,
      bottom: StyleSheet.hairlineWidth,
      marginHorizontal: 1,
      borderRadius: radius.micro,
    },
    homingBar: {
      position: "absolute",
      bottom: 3,
      width: 7,
      height: 1,
      backgroundColor: colors.borderTranslucent,
    },
    hardwareLatch: {
      position: "absolute",
      right: 6,
      top: 5,
      width: 3,
      height: 3,
      borderRadius: radius.pill,
    },
    keyPressed: { backgroundColor: colors.border },
    keySelected: { backgroundColor: colors.cta },
    legend: {
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.regular,
    },
    smallLegend: {
      fontSize: typeScale.micro,
      lineHeight: lineHeight.micro,
      fontWeight: fontWeight.regular,
      paddingHorizontal: 2,
    },
    shiftedLegend: {
      fontSize: typeScale.micro,
      lineHeight: lineHeight.micro,
      fontWeight: fontWeight.regular,
      color: colors.textTertiary,
    },
    lockMark: {
      position: "absolute",
      bottom: 3,
      width: 12,
      height: 2,
      borderRadius: radius.pill,
    },
    hint: {
      position: "absolute",
      width: HINT_WIDTH,
      alignItems: "center",
    },
    hintText: {
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: colors.textSecondary,
      paddingHorizontal: spacing.md,
      borderRadius: radius.pill,
      overflow: "hidden",
      backgroundColor: colors.surfaceGlassPanel,
    },
  });
