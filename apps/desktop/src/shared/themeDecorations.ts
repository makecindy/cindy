export type ThemeDecorationViewBox = [number, number, number, number];

export type ThemeDecorationColor = string;

interface ThemeDecorationArt {
  viewBox: ThemeDecorationViewBox;
  paths?: string[];
  fills?: string[];
  strokeWidth?: number;
  color?: ThemeDecorationColor;
}

export interface ThemeRowStateDecoration extends ThemeDecorationArt {
  placement: 'frame' | 'underline';
  extent?: 'label';
  slice?: number;
  tile?: boolean;
  inset?: number;
  height?: number;
  offset?: number;
  revealMs?: number;
  fadeMs?: number;
  fadeFrom?: number;
  glideMs?: number;
}

export interface ThemeSurfaceFrameDecoration extends ThemeDecorationArt {
  slice: number;
  outset?: number;
}

export interface ThemeSelectionDecoration {
  style: 'wavy-underline' | 'underline' | 'highlight';
  color?: ThemeDecorationColor;
  background?: ThemeDecorationColor;
  thickness?: number;
}

export interface ThemeSignaturePenStroke {
  d: string;
  width?: number;
  delayMs?: number;
  durationMs?: number;
}

export interface ThemeSignatureDecoration {
  viewBox: ThemeDecorationViewBox;
  fill?: string[];
  lines?: string[];
  lineWidth?: number;
  pen?: ThemeSignaturePenStroke[];
  color?: ThemeDecorationColor;
  writeMs?: number;
}

export interface ThemeMarkDecoration extends ThemeDecorationArt {
  redraw?: ThemeDecorationArt[];
  texture?: 'watercolor';
}

export const CONTROL_DECORATION_SLOTS = [
  'checkboxCheck', 'checkboxMixed', 'checkboxCircle', 'circleCheck', 'switchThumb',
  'switchFill', 'sliderThumb', 'sliderTrack', 'sliderFill', 'sliderTick',
  'tabUnderline', 'sendButton', 'sendRing', 'sendStop', 'sendPlane',
  'railSelection', 'toolbarCircle', 'toolbarFrame', 'toolbarHover', 'primaryButton', 'segmentedSelection',
  'effortDot', 'workingDirectoryIcon', 'toolbarPlus', 'toolbarMic', 'voiceOutline', 'toolbarChevron', 'permissionAsk',
  'permissionBypass', 'permissionPlan', 'permissionEdit', 'permissionAuto', 'permissionFollow',
] as const;
export const MARK_DECORATION_SLOTS = [
  'navTick', 'planDivider', 'planProgress', 'quotaSeparator', 'planActive',
  'planDone', 'planPending', 'planList', 'planExpand', 'planCollapse',
  'workGroup',
] as const;
export const USAGE_DECORATION_SLOTS = [
  'statWash', 'heatmapDay', 'tokenBar',
] as const;
export const CHAT_DECORATION_SLOTS = [
  'userBubble', 'planCard', 'planStep', 'attachmentChip', 'messageEdit', 'planPill',
  'effortPopover',
] as const;

export const PROGRESS_DECORATION_SLOTS = ['plan', 'capacity'] as const;

export interface ThemeDecorations {
  devicePanel?: 'flat';
  statusFont?: 'handwriting' | 'ui' | 'body';
  progress?: Partial<Record<typeof PROGRESS_DECORATION_SLOTS[number], ThemeMarkDecoration>>;
  controls?: Partial<Record<typeof CONTROL_DECORATION_SLOTS[number], ThemeMarkDecoration>>;
  marks?: Partial<Record<typeof MARK_DECORATION_SLOTS[number], ThemeMarkDecoration>>;
  usage?: Partial<Record<typeof USAGE_DECORATION_SLOTS[number], ThemeMarkDecoration>> & { style?: 'watercolor' };
  chat?: Partial<Record<typeof CHAT_DECORATION_SLOTS[number], ThemeSurfaceFrameDecoration>>;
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
  glideMs: [0, 400],
  selectionThickness: [1, 4],
  signatureWidth: [0.1, 100],
  signatureMs: [0, 1800],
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

const PATH_DATA = /^[ \t\n\r\f]*[Mm][MmLlHhVvCcSsQqTtAaZz0-9eE.,+\- \t\n\r\f]*$/;
const HEX_COLOR = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const COLOR_TOKEN = /^[a-z][a-z0-9-]{0,63}$/;

function fail(field: string): never {
  throw new Error(`Invalid 'decorations${field ? `.${field}` : ''}'.`);
}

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
  if (raw.extent !== undefined && !(raw.extent === 'label' && underline && field === 'row.hover')) fail(field);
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
  if (raw.glideMs !== undefined && field !== 'row.selected') fail(`${field}.glideMs`);
  const glideMs = optionalNumber(raw.glideMs, `${field}.glideMs`, L.glideMs);
  return {
    placement: raw.placement,
    ...(raw.extent === 'label' ? { extent: 'label' as const } : {}),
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
    const timed = pen.filter(stroke => stroke.delayMs !== undefined || stroke.durationMs !== undefined);
    if (timed.length && (timed.length !== pen.length || timed.some(s => s.delayMs === undefined || s.durationMs === undefined))) {
      fail('signature.pen');
    }
    if (timed.length && Math.max(...pen.map(s => s.delayMs! + s.durationMs!)) > L.signatureMs[1]) fail('signature.pen');
  }
  const writeMs = optionalNumber(raw.writeMs, 'signature.writeMs', L.signatureMs);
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

function parseMarks<K extends string>(raw: unknown, field: string, keys: readonly K[]) {
  const input = group(raw);
  const result: Partial<Record<K, ThemeMarkDecoration>> = {};
  for (const key of keys) {
    const name = field + '.' + key;
    const mark = slot(input[key], value => {
      const drawing = record(value, name);
      const base: ThemeMarkDecoration = art(drawing, name);
      if (field === 'progress' && (!base.paths?.length || drawing.fills || drawing.redraw || drawing.texture)) fail(name);
      if (drawing.texture !== undefined && drawing.texture !== 'watercolor') fail(name);
      if (drawing.texture === 'watercolor') base.texture = 'watercolor';
      if (drawing.redraw === undefined) return base;
      if (!Array.isArray(drawing.redraw) || drawing.redraw.length > (key === 'sendRing' ? 5 : 2)) fail(name);
      return { ...base, redraw: drawing.redraw.map(frame => art(record(frame, name), name)) };
    });
    if (mark) result[key] = mark;
  }
  return Object.keys(result).length ? result : undefined;
}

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
  const controls = parseMarks(value.controls, 'controls', CONTROL_DECORATION_SLOTS);
  const marks = parseMarks(value.marks, 'marks', MARK_DECORATION_SLOTS);
  const usageMarks = parseMarks(value.usage, 'usage', USAGE_DECORATION_SLOTS);
  const usage = group(value.usage).style === 'watercolor' ? { ...usageMarks, style: 'watercolor' as const } : usageMarks;
  const chat: NonNullable<ThemeDecorations['chat']> = {};
  const chatGroup = group(value.chat);
  for (const key of CHAT_DECORATION_SLOTS) {
    const parsed = slot(chatGroup[key], v => parseSurfaceFrame(v, `chat.${key}`));
    if (parsed) chat[key] = parsed;
  }
  const progress = parseMarks(value.progress, 'progress', PROGRESS_DECORATION_SLOTS);
  const result: ThemeDecorations = {
    ...(value.devicePanel === 'flat' ? { devicePanel: value.devicePanel } : {}),
    ...(value.statusFont === 'handwriting' || value.statusFont === 'ui' || value.statusFont === 'body'
      ? { statusFont: value.statusFont } : {}),
    ...(progress ? { progress } : {}),
    ...(controls ? { controls } : {}),
    ...(marks ? { marks } : {}),
    ...(usage ? { usage } : {}),
    ...(Object.keys(chat).length ? { chat } : {}),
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
