import type { RichNode } from "./richAnswer";

export type RichVisualStyle = Record<string, string | number>;
const lengths = new Set([
  "width",
  "maxWidth",
  "minWidth",
  "height",
  "minHeight",
  "maxHeight",
  "padding",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "marginTop",
  "marginBottom",
  "gap",
  "borderRadius",
  "borderWidth",
  "fontSize",
  "lineHeight",
  "letterSpacing",
  "flexGrow",
  "flexShrink",
]);
const enums = new Map<string, readonly string[]>([
  ["textAlign", ["left", "center", "right", "justify"]],
  ["fontStyle", ["normal", "italic"]],
  ["alignItems", ["flex-start", "center", "flex-end", "stretch"]],
  [
    "justifyContent",
    [
      "flex-start",
      "center",
      "flex-end",
      "space-between",
      "space-around",
      "space-evenly",
    ],
  ],
  ["flexDirection", ["row", "column", "row-reverse", "column-reverse"]],
  ["flexWrap", ["wrap", "nowrap"]],
  ["textDecorationLine", ["none", "underline", "line-through"]],
  ["borderStyle", ["solid", "dashed", "dotted"]],
]);
export const RICH_COLOR_ROLES = [
  "primary",
  "secondary",
  "tertiary",
  "success",
  "warning",
  "danger",
] as const;
export type RichColorRole = (typeof RICH_COLOR_ROLES)[number];
export type RichPalette = Record<RichColorRole | "border", string>;
export function richColor(
  value: unknown,
  palette: RichPalette,
): string | undefined {
  return typeof value === "string" &&
    (RICH_COLOR_ROLES as readonly string[]).includes(value)
    ? palette[value as RichColorRole]
    : undefined;
}
export function richVisualStyle(
  node: RichNode,
  palette?: RichPalette,
): RichVisualStyle {
  const raw = node.props.style;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const style = raw as Record<string, unknown>;
  const out: RichVisualStyle = {};
  for (const [key, value] of Object.entries(style)) {
    if (key === "color") {
      const color = palette && richColor(value, palette);
      if (color) out[key] = color;
    } else if (key === "borderWidth" && typeof value === "number") {
      if (value > 0) out[key] = 1;
    } else if (
      lengths.has(key) &&
      typeof value === "number" &&
      Number.isFinite(value)
    ) {
      out[key] = value;
    } else if (
      [
        "width",
        "maxWidth",
        "minWidth",
        "height",
        "minHeight",
        "maxHeight",
      ].includes(key) &&
      typeof value === "string" &&
      /^(?:\d+(?:\.\d+)?%|auto)$/.test(value)
    ) {
      out[key] = value;
    } else if (
      key === "fontWeight" &&
      (typeof value === "string" || typeof value === "number") &&
      /^(?:[1-9]00|normal|bold)$/.test(String(value))
    )
      out[key] = String(value);
    else if (
      key === "fontFamily" &&
      typeof value === "string" &&
      /^[\w ,'-]{1,120}$/.test(value)
    )
      out[key] = value;
    else if (
      key === "opacity" &&
      typeof value === "number" &&
      Number.isFinite(value)
    )
      out[key] = Math.max(0, Math.min(1, value));
    else if (typeof value === "string" && enums.get(key)?.includes(value))
      out[key] = value;
  }
  if (palette && (out.borderWidth || out.borderStyle)) {
    out.borderWidth ??= 1;
    out.borderStyle ??= "solid";
    out.borderColor = palette.border;
  }
  return out;
}
export function richWrappedHeight(
  visual: RichVisualStyle,
  children: number,
  columns: number,
  wideColumns: number,
): { height: "auto"; minHeight: number } | undefined {
  if (
    visual.flexDirection === "column" ||
    visual.flexDirection === "column-reverse" ||
    visual.flexWrap === "nowrap" ||
    children <= 0 ||
    columns <= 0 ||
    wideColumns <= 0 ||
    Math.ceil(children / columns) <= Math.ceil(children / wideColumns)
  )
    return undefined;
  const { height, minHeight = 0, maxHeight = Infinity } = visual;
  if (
    typeof height !== "number" ||
    height <= 0 ||
    typeof minHeight !== "number" ||
    typeof maxHeight !== "number" ||
    Math.max(height, minHeight) > maxHeight
  )
    return undefined;
  return { height: "auto", minHeight: Math.max(height, minHeight) };
}
export type RichVectorShape = {
  type:
    | "path"
    | "rect"
    | "circle"
    | "ellipse"
    | "line"
    | "polyline"
    | "polygon"
    | "text";
  props: Record<string, string | number>;
  text?: string;
  runs?: { text: string; fill?: string }[];
};
const RAW_COLOR = /^#[0-9a-f]{6}$/i;
const shapeTypes = new Set([
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
]);
const numbers = new Set([
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "width",
  "height",
  "rx",
  "ry",
  "cx",
  "cy",
  "r",
  "strokeWidth",
  "opacity",
  "fillOpacity",
  "strokeOpacity",
  "fontSize",
  "letterSpacing",
]);
export function richVector(
  node: RichNode,
  palette: RichPalette,
  options: { rawColors?: boolean } = {},
): { viewBox: string; shapes: RichVectorShape[] } {
  const paint = (value: unknown): string | undefined =>
    value === "none"
      ? "none"
      : (richColor(value, palette) ??
        (options.rawColors && typeof value === "string" && RAW_COLOR.test(value)
          ? value.toLowerCase()
          : undefined));
  const vb = Array.isArray(node.props.viewBox)
    ? node.props.viewBox
    : typeof node.props.viewBox === "string"
      ? node.props.viewBox.split(/[ ,]+/).map(Number)
      : [];
  const viewBox =
    vb.length === 4 &&
    vb.every((v) => typeof v === "number" && Number.isFinite(v)) &&
    vb[2] > 0 &&
    vb[3] > 0
      ? vb.join(" ")
      : "0 0 640 360";
  const shapes: RichVectorShape[] = [];
  for (const raw of Array.isArray(node.props.shapes)
    ? node.props.shapes.slice(0, 2048)
    : []) {
    if (!raw || typeof raw !== "object" || !shapeTypes.has(raw.type)) continue;
    const props: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (numbers.has(k) && typeof v === "number" && Number.isFinite(v))
        props[k] = v;
      else if (["fill", "stroke"].includes(k)) {
        const c = paint(v);
        if (c) props[k] = c;
      } else if (
        k === "d" &&
        typeof v === "string" &&
        /^[MmZzLlHhVvCcSsQqTtAa\d.,+eE\s-]+$/.test(v)
      )
        props[k] = v;
      else if (
        ["points", "strokeDasharray"].includes(k) &&
        typeof v === "string" &&
        /^[\d.,+eE\s-]+$/.test(v)
      )
        props[k] = v;
      else if (
        k === "transform" &&
        typeof v === "string" &&
        /^(?:(?:translate|scale|rotate|matrix|skewX|skewY)\([\d.,+eE\s-]+\)\s*)+$/.test(
          v,
        )
      )
        props[k] = v;
      else if (
        k === "textAnchor" &&
        typeof v === "string" &&
        ["start", "middle", "end"].includes(v)
      )
        props[k] = v;
      else if (
        k === "fontWeight" &&
        (typeof v === "string" || typeof v === "number") &&
        /^(?:[1-9]00|normal|bold)$/.test(String(v))
      )
        props[k] = String(v);
      else if (
        k === "strokeLinecap" &&
        typeof v === "string" &&
        ["butt", "round", "square"].includes(v)
      )
        props[k] = v;
      else if (
        k === "strokeLinejoin" &&
        typeof v === "string" &&
        ["miter", "round", "bevel"].includes(v)
      )
        props[k] = v;
    }
    const runs =
      options.rawColors && raw.type === "text" && Array.isArray(raw.runs)
        ? (raw.runs as unknown[]).slice(0, 64).flatMap((run) => {
            if (!run || typeof run !== "object") return [];
            const { text, fill } = run as { text?: unknown; fill?: unknown };
            if (typeof text !== "string") return [];
            const color = paint(fill);
            return [color ? { text, fill: color } : { text }];
          })
        : undefined;
    shapes.push({
      type: raw.type,
      props,
      text:
        raw.type === "text"
          ? typeof raw.text === "string" ||
            typeof raw.text === "number" ||
            typeof raw.text === "boolean"
            ? String(raw.text)
            : ""
          : undefined,
      ...(runs?.length ? { runs } : {}),
    });
  }
  return { viewBox, shapes };
}
