import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Image, Pressable, View, useWindowDimensions, type LayoutChangeEvent } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Svg, { Circle, Line, Polyline, Rect } from "react-native-svg";
import { useTranslation } from "react-i18next";
import {
  ArrowUpRight, Crosshair, Hand, Maximize, Minus, MousePointer2, Pencil, Plus, Redo2, Square, Trash2, Undo2,
} from "lucide-react-native";
import {
  richMarks, richMarkTools, richNextMarkId, richString,
  type RichData, type RichMark, type RichMarkType, type RichNode,
  richStageHeight,
} from "@cindy/maker-shared/rich-answer";
import { Text } from "@/components/AppText";
import { iconSize, iconStroke, radius, spacing, useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import { useSessionGestureLock } from "./SessionGestureLockContext";

type Tool = "select" | "pan" | RichMarkType;
const ZOOM_STEPS = [0.5, 0.75, 1, 1.5, 2, 3, 4];

/** Touch version of the desktop annotation canvas: the same marks (normalized 0–1) are
 * bound like any input, so a button can send or submit them. */
export function RichAnnotate({ node, url, load, value, onChange }: {
  node: RichNode;
  url: string | null;
  /** Fetches task files and managed images from the computer (web images load directly). */
  load?: (url: string, signal: AbortSignal) => Promise<string>;
  value: RichData | undefined;
  onChange: (marks: RichMark[]) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const marks = useMemo(() => richMarks(value), [value]);
  const tools = richMarkTools(node);
  const [tool, setTool] = useState<Tool>(tools[0]);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [stageWidth, setStageWidth] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [draft, setDraft] = useState<RichMark | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [past, setPast] = useState<RichMark[][]>([]);
  const [future, setFuture] = useState<RichMark[][]>([]);
  const start = useRef({ x: 0, y: 0, ox: 0, oy: 0 });
  // Gesture callbacks read the latest state through this ref.
  const live = useRef({ tool, marks, draft, offset, width: 0, height: 0 });

  // The canvas follows the image's shape; up to 60% of the screen (an unfolded or
  // landscape screen gets a taller canvas than a phone in portrait).
  const { height: windowHeight } = useWindowDimensions();
  const stageHeight = richStageHeight(natural, stageWidth, Math.max(240, Math.min(640, windowHeight * 0.6)));
  const fit = natural && stageWidth ? Math.min(1, stageWidth / natural.w, stageHeight / natural.h) : 1;
  const scale = fit * zoom;
  const width = natural ? natural.w * scale : 0, height = natural ? natural.h * scale : 0;
  live.current = { tool, marks, draft, offset, width, height };

  const commit = (next: RichMark[]) => {
    setPast((list) => [...list.slice(-49), live.current.marks]);
    setFuture([]);
    onChange(next);
  };
  const undo = () => {
    if (!past.length) return;
    setFuture((list) => [marks, ...list]);
    onChange(past[past.length - 1]);
    setPast((list) => list.slice(0, -1));
  };
  const redo = () => {
    if (!future.length) return;
    setPast((list) => [...list, marks]);
    onChange(future[0]);
    setFuture((list) => list.slice(1));
  };
  const remove = () => {
    if (!selected) return;
    commit(marks.filter((mark) => mark.id !== selected));
    setSelected(null);
  };
  const zoomBy = (direction: 1 | -1) => {
    const steps = direction > 0 ? ZOOM_STEPS.filter((z) => z > zoom + 1e-6) : ZOOM_STEPS.filter((z) => z < zoom - 1e-6).reverse();
    if (steps.length) setZoom(steps[0]);
  };

  const lock = useSessionGestureLock();
  // A fast stroke can end before React re-renders, so the stroke in progress is kept in the ref too.
  const draw = (next: RichMark | null) => { live.current.draft = next; setDraft(next); };
  // Touch position in the image, from the stage's own coordinates.
  const at = (x: number, y: number) => {
    const { width: w, height: h, offset: o } = live.current;
    if (!w || !h) return null;
    const left = (stageWidth - w) / 2 + o.x, top = (stageHeight - h) / 2 + o.y;
    const clamp = (n: number) => Math.min(1, Math.max(0, n));
    return { x: clamp((x - left) / w), y: clamp((y - top) / h) };
  };
  const begin = (x: number, y: number) => {
    const current = live.current;
    if (current.tool === "pan") {
      start.current = { x: 0, y: 0, ox: current.offset.x, oy: current.offset.y };
      return;
    }
    const p = at(x, y);
    if (!p) return;
    const id = richNextMarkId(current.marks);
    if (current.tool === "point") { commit([...current.marks, { id, type: "point", ...p }]); setSelected(id); return; }
    if (current.tool === "box") draw({ id, type: "box", ...p, w: 0, h: 0 });
    if (current.tool === "arrow") draw({ id, type: "arrow", ...p, x2: p.x, y2: p.y });
    if (current.tool === "brush") draw({ id, type: "brush", ...p, points: [[p.x, p.y]] });
  };
  const move = (x: number, y: number, dx: number, dy: number) => {
    const current = live.current;
    if (current.tool === "pan") {
      setOffset({ x: start.current.ox + dx, y: start.current.oy + dy });
      return;
    }
    const d = current.draft, p = at(x, y);
    if (!d || !p) return;
    if (d.type === "box") draw({ ...d, w: p.x - d.x, h: p.y - d.y });
    if (d.type === "arrow") draw({ ...d, x2: p.x, y2: p.y });
    if (d.type === "brush") {
      const last = d.points![d.points!.length - 1];
      if (Math.hypot(p.x - last[0], p.y - last[1]) > 0.006 && d.points!.length < 400) draw({ ...d, points: [...d.points!, [p.x, p.y]] });
    }
  };
  const finish = () => {
    const d = live.current.draft;
    if (!d) return;
    let mark: RichMark | null = d;
    if (d.type === "box") {
      const w = d.w ?? 0, h = d.h ?? 0;
      mark = Math.abs(w) > 0.01 && Math.abs(h) > 0.01
        ? { ...d, x: w < 0 ? d.x + w : d.x, y: h < 0 ? d.y + h : d.y, w: Math.abs(w), h: Math.abs(h) } : null;
    }
    if (d.type === "arrow" && Math.hypot((d.x2 ?? 0) - d.x, (d.y2 ?? 0) - d.y) < 0.02) mark = null;
    if (d.type === "brush" && (d.points?.length ?? 0) < 2) mark = null;
    draw(null);
    if (mark) { commit([...live.current.marks, mark]); setSelected(mark.id); }
  };
  // Gesture callbacks capture what they use when they are created, so everything they call
  // is defined above this point.
  // The canvas claims the finger at once (no slop), so neither the task drawer nor the
  // message list moves while drawing; the screen's swipe-back is paused for the touch.
  // With the select tool the canvas lets the page scroll as usual.
  const pan = Gesture.Pan().runOnJS(true).minDistance(0).enabled(tool !== "select")
    .onBegin((e) => { lock?.(true); begin(e.x, e.y); })
    .onUpdate((e) => move(e.x, e.y, e.translationX, e.translationY))
    .onFinalize(() => { lock?.(false); finish(); });

  // Web images load directly; task files and managed media come through the computer
  // like any answer image.
  const direct = !!url && /^(?:https?|file|data):/i.test(url);
  const [fetched, setFetched] = useState<{ from: string; src: string | null } | null>(null);
  useEffect(() => {
    if (!url || direct || !load) return;
    const controller = new AbortController();
    load(url, controller.signal).then(
      (src) => { if (!controller.signal.aborted) setFetched({ from: url, src }); },
      () => { if (!controller.signal.aborted) setFetched({ from: url, src: null }); },
    );
    return () => controller.abort();
  }, [url, direct, load]);
  const src = !url ? null : direct || !load ? url : fetched?.from === url ? fetched.src : undefined;

  if (src === null) return <Text style={styles.caption}>{t("message.richAnswer.annotate.imageUnavailable")}</Text>;
  const shown = draft ? [...marks, draft] : marks;
  const icon = (name: Tool | "undo" | "redo" | "remove" | "zoomIn" | "zoomOut" | "fit"): ReactNode => {
    const props = { size: iconSize.sm, strokeWidth: iconStroke.regular, color: colors.textPrimary, accessible: false } as const;
    switch (name) {
      case "select": return <MousePointer2 {...props} />;
      case "pan": return <Hand {...props} />;
      case "point": return <Crosshair {...props} />;
      case "box": return <Square {...props} />;
      case "brush": return <Pencil {...props} />;
      case "arrow": return <ArrowUpRight {...props} />;
      case "undo": return <Undo2 {...props} />;
      case "redo": return <Redo2 {...props} />;
      case "remove": return <Trash2 {...props} />;
      case "zoomIn": return <Plus {...props} />;
      case "zoomOut": return <Minus {...props} />;
      default: return <Maximize {...props} />;
    }
  };
  const control = (name: Parameters<typeof icon>[0], onPress: () => void, state: { selected?: boolean; disabled?: boolean } = {}) => (
    <Pressable key={name} accessibilityRole="button" accessibilityLabel={t(`message.richAnswer.annotate.${name}`)}
      accessibilityState={state} disabled={state.disabled} onPress={onPress} hitSlop={4}
      style={[styles.control, state.selected && styles.controlSelected, state.disabled && styles.disabled]}>
      {icon(name)}
    </Pressable>
  );
  const w = natural?.w ?? 1, h = natural?.h ?? 1;
  return (
    <View style={styles.root}>
      <View style={styles.toolbar}>
        {control("undo", undo, { disabled: !past.length })}
        {control("redo", redo, { disabled: !future.length })}
        {(["select", "pan", ...tools] as Tool[]).map((name) => control(name, () => setTool(name), { selected: tool === name }))}
        {control("remove", remove, { disabled: !selected })}
        {control("zoomOut", () => zoomBy(-1))}
        <Text style={styles.zoom}>{natural ? `${Math.round(scale * 100)}%` : "—"}</Text>
        {control("zoomIn", () => zoomBy(1))}
        {control("fit", () => { setZoom(1); setOffset({ x: 0, y: 0 }); })}
      </View>
      <GestureDetector gesture={pan}>
      <View style={[styles.stage, { height: stageHeight }]} onLayout={(e: LayoutChangeEvent) => setStageWidth(e.nativeEvent.layout.width)}>
        <View pointerEvents="box-none" style={{ width, height, transform: [{ translateX: offset.x }, { translateY: offset.y }] }}>
          {src ? <Image source={{ uri: src }} style={{ width, height }} accessibilityLabel={richString(node, "alt")}
            onLoad={(e) => setNatural({ w: e.nativeEvent.source.width || 1, h: e.nativeEvent.source.height || 1 })} /> : null}
          {natural ? (
            <Svg style={{ position: "absolute", left: 0, top: 0 }} width={width} height={height} viewBox={`0 0 ${w} ${h}`}>
              {shown.map((mark) => <Shape key={mark.id} mark={mark} w={w} h={h} scale={scale} color={colors.textPrimary} halo={colors.surface} />)}
            </Svg>
          ) : null}
          {natural ? shown.map((mark) => (
            <Pressable key={mark.id} accessibilityRole="button" accessibilityLabel={mark.id} disabled={tool !== "select"}
              onPress={() => setSelected(mark.id)}
              style={[styles.label, mark.id === selected && styles.labelSelected, { left: mark.x * width - 14, top: mark.y * height - 26 }]}>
              <Text style={styles.labelText}>{mark.id}</Text>
            </Pressable>
          )) : null}
        </View>
      </View>
      </GestureDetector>
      {richString(node, "label", richString(node, "alt")) ? (
        <Text style={styles.caption}>{richString(node, "label", richString(node, "alt"))}</Text>
      ) : null}
    </View>
  );
}

function Shape({ mark, w, h, scale, color, halo }: { mark: RichMark; w: number; h: number; scale: number; color: string; halo: string }) {
  // Two passes (halo, then line) keep marks readable on light and dark photos.
  const passes = [{ stroke: halo, width: 4 / scale }, { stroke: color, width: 2 / scale }];
  if (mark.type === "point")
    return <>{passes.map((p, i) => <Circle key={i} cx={mark.x * w} cy={mark.y * h} r={5 / scale} fill={color} stroke={p.stroke} strokeWidth={p.width} />)}</>;
  if (mark.type === "box")
    return <>{passes.map((p, i) => <Rect key={i} x={mark.x * w} y={mark.y * h} width={(mark.w ?? 0) * w} height={(mark.h ?? 0) * h}
      fill="none" stroke={p.stroke} strokeWidth={p.width} />)}</>;
  if (mark.type === "brush") {
    const points = (mark.points ?? []).map(([x, y]) => `${x * w},${y * h}`).join(" ");
    return <>{passes.map((p, i) => <Polyline key={i} points={points} fill="none" stroke={p.stroke} strokeWidth={p.width}
      strokeLinecap="round" strokeLinejoin="round" />)}</>;
  }
  const x1 = mark.x * w, y1 = mark.y * h, x2 = (mark.x2 ?? mark.x) * w, y2 = (mark.y2 ?? mark.y) * h;
  const angle = Math.atan2(y2 - y1, x2 - x1), head = 12 / scale;
  const wing = (side: 1 | -1) => `${x2 - head * Math.cos(angle - side * 0.45)},${y2 - head * Math.sin(angle - side * 0.45)}`;
  return <>{passes.map((p, i) => (
    <Polyline key={i} points={`${x1},${y1} ${x2},${y2} ${wing(1)} ${x2},${y2} ${wing(-1)}`} fill="none"
      stroke={p.stroke} strokeWidth={p.width} strokeLinecap="round" strokeLinejoin="round" />
  ))}</>;
}

const makeStyles = (colors: ThemeColors) => ({
  root: { gap: spacing.sm },
  toolbar: { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, gap: spacing.xs },
  control: {
    minWidth: 44, minHeight: 44, alignItems: "center" as const, justifyContent: "center" as const,
    borderRadius: radius.control, borderWidth: 1, borderColor: "transparent",
  },
  controlSelected: { borderColor: colors.borderStrong },
  disabled: { opacity: 0.4 },
  zoom: { minWidth: 44, textAlign: "center" as const, color: colors.textSecondary, fontVariant: ["tabular-nums" as const] },
  stage: {
    overflow: "hidden" as const, alignItems: "center" as const, justifyContent: "center" as const,
    borderWidth: 1, borderColor: colors.border, borderRadius: radius.container, backgroundColor: colors.surface,
  },
  label: {
    position: "absolute" as const, minWidth: 28, paddingHorizontal: spacing.xs, borderRadius: radius.pill,
    borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceElevated, alignItems: "center" as const,
  },
  labelSelected: { borderColor: colors.textPrimary },
  labelText: { color: colors.textPrimary, fontVariant: ["tabular-nums" as const] },
  caption: { color: colors.textSecondary },
});
