/**
 * Declarative theme decorations carried by `.cindy` theme packages (format v2).
 *
 * A theme supplies vector path data, numbers and colors only. The client owns
 * every renderer and every place a decoration can appear; packages never carry
 * markup, CSS, URLs or scripts. Older clients ignore the whole `decorations`
 * field, so a decorated package still installs there with its colors and assets.
 */

export type ThemeDecorationViewBox = [number, number, number, number];

/** `#rrggbb`, `#rrggbbaa`, or the id of a color token in the active palette. */
export type ThemeDecorationColor = string;

interface ThemeDecorationArt {
  viewBox: ThemeDecorationViewBox;
  /** Stroked path data. At least one of `paths` / `fills` is required. */
  paths?: string[];
  /** Filled path data, e.g. a pencil ribbon whose thickness varies like pen pressure. */
  fills?: string[];
  /** Stroke width of `paths` in CSS px. */
  strokeWidth?: number;
  color?: ThemeDecorationColor;
}

/** A stroked vector drawn on a navigation row while it is hovered or selected. */
export interface ThemeRowStateDecoration extends ThemeDecorationArt {
  /** `frame` covers the row; `underline` sits under its content. */
  placement: 'frame' | 'underline';
  /** Frame only: keep this many viewBox units at each corner undistorted (9-slice). */
  slice?: number;
  /** Underline only: repeat the artwork horizontally at its own aspect ratio. */
  tile?: boolean;
  /** Frame: inset (negative extends outside) on every side. Underline: horizontal inset. */
  inset?: number;
  /** Underline box height. */
  height?: number;
  /** Underline distance from the row's bottom edge. */
  offset?: number;
  /** Left-to-right draw-in when the state starts. 0 or absent shows it at once. */
  revealMs?: number;
  /** Opacity settle when the state starts, from `fadeFrom` to 1. */
  fadeMs?: number;
  fadeFrom?: number;
  /**
   * Selected only: when the selection moves within a list, the ornament slides
   * from the previous row to the new one for up to this long. 0 or absent jumps.
   */
  glideMs?: number;
}

/** A 9-slice frame drawn around a surface, replacing its plain border. */
export interface ThemeSurfaceFrameDecoration extends ThemeDecorationArt {
  /** Corner size in viewBox units; the artwork renders 1 unit = 1 CSS px. */
  slice: number;
  /** Extends the frame outside the surface without changing layout. */
  outset?: number;
}

export interface ThemeSelectionDecoration {
  style: 'wavy-underline' | 'underline' | 'highlight';
  color?: ThemeDecorationColor;
  /** Selection background; required for `highlight`, transparent by default otherwise. */
  background?: ThemeDecorationColor;
  thickness?: number;
}

export interface ThemeSignaturePenStroke {
  /** Center line revealing the artwork, in writing order. */
  d: string;
  /** Pen width in viewBox units. */
  width?: number;
  delayMs?: number;
  durationMs?: number;
}

/** Brand signature: written once on the startup brand stage, static elsewhere. */
export interface ThemeSignatureDecoration {
  viewBox: ThemeDecorationViewBox;
  /** Filled artwork paths (an outlined signature). */
  fill?: string[];
  /** Stroked artwork paths (center-line lettering). */
  lines?: string[];
  /** Width of `lines`, in viewBox units. */
  lineWidth?: number;
  /** Writing order; defaults to `lines`. Filled artwork needs pen strokes to animate. */
  pen?: ThemeSignaturePenStroke[];
  color?: ThemeDecorationColor;
  /** Total writing time when pen strokes omit their own timing. 0 or absent is static. */
  writeMs?: number;
}

export interface ThemeDecorations {
  row?: { hover?: ThemeRowStateDecoration; selected?: ThemeRowStateDecoration };
  composer?: { rest?: ThemeSurfaceFrameDecoration; focus?: ThemeSurfaceFrameDecoration };
  selection?: ThemeSelectionDecoration;
  signature?: ThemeSignatureDecoration;
}

export const THEME_DECORATION_LIMITS = {
  pathChars: 65_536,
  artPaths: 32,
  signaturePaths: 256,
  penStrokes: 128,
  viewBoxMagnitude: 100_000,
  strokeWidth: [0.5, 8],
  frameInset: [-8, 16],
  surfaceOutset: [0, 8],
  underlineInset: [0, 48],
  underlineHeight: [2, 24],
  underlineOffset: [-8, 16],
  rowMs: [0, 1000],
  fadeFrom: [0, 1],
  /** A glide is a short transition between rows, within the base motion range. */
  glideMs: [0, 400],
  selectionThickness: [1, 4],
  signatureWidth: [0.1, 100],
  /** Writing ends within the shortest startup screen (2s for returning sessions). */
  signatureMs: [0, 1800],
  /** 9-slice art renders 1 viewBox unit = 1px; keeps the rasterized image small. */
  sliceArtSize: 2048,
} as const;

export const THEME_DECORATION_DEFAULTS = {
  strokeWidth: 1.5,
  frameInset: 0,
  underlineInset: 12,
  underlineHeight: 6,
  underlineOffset: 2,
  selectionThickness: 1.5,
} as const;

// Path data grammar characters only: commands, numbers, separators. No quotes,
// angle brackets, parentheses or `#`, so a value cannot leave an attribute or URL.
// Whitespace is spelled out so the authoring checker (Python) accepts the same set.
const PATH_DATA = /^[ \t\n\r\f]*[Mm][MmLlHhVvCcSsQqTtAaZz0-9eE.,+\- \t\n\r\f]*$/;
const HEX_COLOR = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const COLOR_TOKEN = /^[a-z][a-z0-9-]{0,63}$/;

function fail(field: string): never {
  throw new Error(`Invalid 'decorations${field ? `.${field}` : ''}'.`);
}

/**
 * Known fields are validated strictly and unknown fields are ignored. A slot
 * whose known fields are invalid is skipped by `parseThemeDecorations`, so a
 * package written for a newer client (new values, wider ranges) still installs
 * here with its colors and the decorations this client understands. Authoring
 * validation (the theme creator's checker) reports both cases instead.
 */
function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(field);
  return value as Record<string, unknown>;
}

function number(value: unknown, field: string, range: readonly [number, number]): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < range[0] || value > range[1]) fail(field);
  return value;
}

function optionalNumber(value: unknown, field: string, range: readonly [number, number]): number | undefined {
  return value === undefined ? undefined : number(value, field, range);
}

function color(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !(HEX_COLOR.test(value) || COLOR_TOKEN.test(value))) fail(field);
  return value;
}

function pathData(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length > THEME_DECORATION_LIMITS.pathChars || !PATH_DATA.test(value)) fail(field);
  return value.trim().replace(/[ \t\n\r\f]+/g, ' ');
}

function paths(value: unknown, field: string, max: number, required: boolean): string[] | undefined {
  if (value === undefined && !required) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > max) fail(field);
  return value.map((entry, i) => pathData(entry, `${field}[${i}]`));
}

function viewBox(value: unknown, field: string): ThemeDecorationViewBox {
  const limit = THEME_DECORATION_LIMITS.viewBoxMagnitude;
  if (!Array.isArray(value) || value.length !== 4) fail(field);
  const [x, y, w, h] = value.map((n, i) => number(n, `${field}[${i}]`, [-limit, limit]));
  if (w <= 0 || h <= 0) fail(field);
  return [x, y, w, h];
}

function slice(value: unknown, field: string, box: ThemeDecorationViewBox, required: boolean): number | undefined {
  if (value === undefined && !required) return undefined;
  const corner = number(value, field, [1, THEME_DECORATION_LIMITS.viewBoxMagnitude]);
  if (corner * 2 >= Math.min(box[2], box[3])) fail(field);
  if (Math.max(box[2], box[3]) > THEME_DECORATION_LIMITS.sliceArtSize) fail(field);
  return corner;
}

function art(raw: Record<string, unknown>, field: string): ThemeDecorationArt {
  const strokeWidth = optionalNumber(raw.strokeWidth, `${field}.strokeWidth`, THEME_DECORATION_LIMITS.strokeWidth);
  const tint = color(raw.color, `${field}.color`);
  const stroked = paths(raw.paths, `${field}.paths`, THEME_DECORATION_LIMITS.artPaths, false);
  const filled = paths(raw.fills, `${field}.fills`, THEME_DECORATION_LIMITS.artPaths, false);
  if (!stroked && !filled) fail(`${field}.paths`);
  if (strokeWidth !== undefined && !stroked) fail(`${field}.strokeWidth`);
  return {
    viewBox: viewBox(raw.viewBox, `${field}.viewBox`),
    ...(stroked ? { paths: stroked } : {}),
    ...(filled ? { fills: filled } : {}),
    ...(strokeWidth !== undefined ? { strokeWidth } : {}),
    ...(tint ? { color: tint } : {}),
  };
}

function parseRowState(value: unknown, field: string): ThemeRowStateDecoration {
  const L = THEME_DECORATION_LIMITS;
  const raw = record(value, field);
  if (raw.placement !== 'frame' && raw.placement !== 'underline') fail(`${field}.placement`);
  const underline = raw.placement === 'underline';
  if (underline ? raw.slice !== undefined : (raw.tile !== undefined || raw.height !== undefined || raw.offset !== undefined)) fail(field);
  if (raw.tile !== undefined && typeof raw.tile !== 'boolean') fail(`${field}.tile`);
  const base = art(raw, field);
  const corner = slice(raw.slice, `${field}.slice`, base.viewBox, false);
  const inset = optionalNumber(raw.inset, `${field}.inset`, underline ? L.underlineInset : L.frameInset);
  const height = optionalNumber(raw.height, `${field}.height`, L.underlineHeight);
  const offset = optionalNumber(raw.offset, `${field}.offset`, L.underlineOffset);
  const revealMs = optionalNumber(raw.revealMs, `${field}.revealMs`, L.rowMs);
  const fadeMs = optionalNumber(raw.fadeMs, `${field}.fadeMs`, L.rowMs);
  const fadeFrom = optionalNumber(raw.fadeFrom, `${field}.fadeFrom`, L.fadeFrom);
  if (fadeFrom !== undefined && fadeMs === undefined) fail(`${field}.fadeFrom`);
  // Only a selection moves between rows; a hover ornament has nowhere to glide from.
  if (raw.glideMs !== undefined && field !== 'row.selected') fail(`${field}.glideMs`);
  const glideMs = optionalNumber(raw.glideMs, `${field}.glideMs`, L.glideMs);
  return {
    placement: raw.placement,
    ...base,
    ...(corner !== undefined ? { slice: corner } : {}),
    ...(raw.tile === true ? { tile: true } : {}),
    ...(inset !== undefined ? { inset } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(revealMs !== undefined ? { revealMs } : {}),
    ...(fadeMs !== undefined ? { fadeMs } : {}),
    ...(fadeFrom !== undefined ? { fadeFrom } : {}),
    ...(glideMs !== undefined ? { glideMs } : {}),
  };
}

function parseSurfaceFrame(value: unknown, field: string): ThemeSurfaceFrameDecoration {
  const raw = record(value, field);
  const base = art(raw, field);
  const outset = optionalNumber(raw.outset, `${field}.outset`, THEME_DECORATION_LIMITS.surfaceOutset);
  return {
    ...base,
    slice: slice(raw.slice, `${field}.slice`, base.viewBox, true)!,
    ...(outset !== undefined ? { outset } : {}),
  };
}

function parseSelection(value: unknown): ThemeSelectionDecoration {
  const raw = record(value, 'selection');
  if (typeof raw.style !== 'string' || !['wavy-underline', 'underline', 'highlight'].includes(raw.style)) fail('selection.style');
  const tint = color(raw.color, 'selection.color');
  const background = color(raw.background, 'selection.background');
  const thickness = optionalNumber(raw.thickness, 'selection.thickness', THEME_DECORATION_LIMITS.selectionThickness);
  if (raw.style === 'highlight' && (thickness !== undefined || !background)) fail('selection');
  return {
    style: raw.style as ThemeSelectionDecoration['style'],
    ...(tint ? { color: tint } : {}),
    ...(background ? { background } : {}),
    ...(thickness !== undefined ? { thickness } : {}),
  };
}

function parseSignature(value: unknown): ThemeSignatureDecoration {
  const L = THEME_DECORATION_LIMITS;
  const raw = record(value, 'signature');
  const fill = paths(raw.fill, 'signature.fill', L.signaturePaths, false);
  const lines = paths(raw.lines, 'signature.lines', L.signaturePaths, false);
  if (!fill && !lines) fail('signature');
  const lineWidth = optionalNumber(raw.lineWidth, 'signature.lineWidth', L.signatureWidth);
  if (lineWidth !== undefined && !lines) fail('signature.lineWidth');
  let pen: ThemeSignaturePenStroke[] | undefined;
  if (raw.pen !== undefined) {
    if (!Array.isArray(raw.pen) || raw.pen.length === 0 || raw.pen.length > L.penStrokes) fail('signature.pen');
    pen = raw.pen.map((entry, i) => {
      const field = `signature.pen[${i}]`;
      const stroke = record(entry, field);
      const width = optionalNumber(stroke.width, `${field}.width`, L.signatureWidth);
      const delayMs = optionalNumber(stroke.delayMs, `${field}.delayMs`, L.signatureMs);
      const durationMs = optionalNumber(stroke.durationMs, `${field}.durationMs`, L.signatureMs);
      return {
        d: pathData(stroke.d, `${field}.d`),
        ...(width !== undefined ? { width } : {}),
        ...(delayMs !== undefined ? { delayMs } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    });
    // Explicit timing is all-or-nothing so a sequence is never half specified.
    const timed = pen.filter(stroke => stroke.delayMs !== undefined || stroke.durationMs !== undefined);
    if (timed.length && (timed.length !== pen.length || timed.some(s => s.delayMs === undefined || s.durationMs === undefined))) {
      fail('signature.pen');
    }
    // The whole sequence, not each stroke, must end within the startup screen.
    if (timed.length && Math.max(...pen.map(s => s.delayMs! + s.durationMs!)) > L.signatureMs[1]) fail('signature.pen');
  }
  const writeMs = optionalNumber(raw.writeMs, 'signature.writeMs', L.signatureMs);
  // Filled artwork has no center line to follow; it needs explicit pen strokes to write.
  if (writeMs && !lines && !pen) fail('signature.pen');
  const tint = color(raw.color, 'signature.color');
  return {
    viewBox: viewBox(raw.viewBox, 'signature.viewBox'),
    ...(fill ? { fill } : {}),
    ...(lines ? { lines } : {}),
    ...(lineWidth !== undefined ? { lineWidth } : {}),
    ...(pen ? { pen } : {}),
    ...(tint ? { color: tint } : {}),
    ...(writeMs !== undefined ? { writeMs } : {}),
  };
}

/** Parses one slot; an invalid slot is skipped rather than rejecting the theme. */
function slot<T>(value: unknown, parse: (value: unknown) => T): T | undefined {
  if (value === undefined) return undefined;
  try {
    return parse(value);
  } catch {
    return undefined;
  }
}

function group(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * Package parser: keeps every valid slot and drops invalid or unknown ones, so
 * nothing invalid reaches rendering and nothing here rejects a theme. Yields
 * undefined when no slot survives.
 */
export function parseThemeDecorations(raw: unknown): ThemeDecorations | undefined {
  const value = group(raw);
  const row = group(value.row);
  const composer = group(value.composer);
  const hover = slot(row.hover, v => parseRowState(v, 'row.hover'));
  const selected = slot(row.selected, v => parseRowState(v, 'row.selected'));
  const rest = slot(composer.rest, v => parseSurfaceFrame(v, 'composer.rest'));
  const focus = slot(composer.focus, v => parseSurfaceFrame(v, 'composer.focus'));
  const selection = slot(value.selection, parseSelection);
  const signature = slot(value.signature, parseSignature);
  const result: ThemeDecorations = {
    ...(hover || selected ? { row: { ...(hover ? { hover } : {}), ...(selected ? { selected } : {}) } } : {}),
    ...(rest || focus ? { composer: { ...(rest ? { rest } : {}), ...(focus ? { focus } : {}) } } : {}),
    ...(selection ? { selection } : {}),
    ...(signature ? { signature } : {}),
  };
  return Object.keys(result).length ? result : undefined;
}

export function isThemeDecorationHexColor(value: string): boolean {
  return HEX_COLOR.test(value);
}
