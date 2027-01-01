import { parse, type DefaultTreeAdapterTypes } from 'parse5';

type Element = DefaultTreeAdapterTypes.Element;
type Node = DefaultTreeAdapterTypes.ChildNode | DefaultTreeAdapterTypes.Node;

export const SVG_TO_RICH_VECTOR_LIMITS = {
  sourceBytes: 128 * 1024,
  shapes: 2048,
  depth: 32,
  useExpansions: 500,
} as const;

export type SvgVectorShapeType = 'path' | 'rect' | 'circle' | 'ellipse' | 'line' | 'polyline' | 'polygon' | 'text';
export type SvgTextRun = { text: string; fill?: string };
export type SvgVectorShape = { type: SvgVectorShapeType; text?: string; runs?: SvgTextRun[] } & Record<
  string,
  string | number | SvgTextRun[] | undefined
>;
export type SvgColorScheme = 'light' | 'dark';
export type SvgToRichVectorOptions = { colorScheme?: SvgColorScheme };
export type SvgToRichVectorFailure =
  | 'empty'
  | 'too-large'
  | 'no-svg'
  | 'no-shapes'
  | 'too-many-shapes'
  | 'too-deep'
  | 'too-many-uses'
  | 'invalid';
export type SvgToRichVectorResult =
  | {
      ok: true;
      viewBox: string;
      shapes: SvgVectorShape[];
      alt?: string;
      themed: boolean;
      lossy: boolean;
      dropped: string[];
    }
  | { ok: false; reason: SvgToRichVectorFailure };

export function isSvgFenceLanguage(language: string | undefined | null): boolean {
  return language?.trim().toLowerCase() === 'svg';
}

class ConversionStop extends Error {
  constructor(readonly reason: SvgToRichVectorFailure) {
    super(reason);
  }
}

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      bytes += 4;
      index++;
    } else bytes += 3;
  }
  return bytes;
}

const round = (value: number): number => {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
};
const num = (value: number): string => String(round(value));

function shiftDashes(dashes: number[], offset: number, linecap?: string): number[] | undefined {
  const pattern = dashes.length % 2 ? [...dashes, ...dashes] : dashes;
  const period = pattern.reduce((sum, n) => sum + n, 0);
  if (!(period > 0) || !offset) return pattern;
  let pos = ((offset % period) + period) % period;
  if (pos < 1e-9 || period - pos < 1e-9) return pattern;
  let index = 0;
  while (pos >= pattern[index]) pos -= pattern[index++];
  const rest = [pattern[index] - pos, ...pattern.slice(index + 1), ...pattern.slice(0, index)];
  if (index % 2 === 0) return pos > 0 ? [...rest, pos, 0] : rest;
  if (linecap && linecap !== 'butt') return undefined;
  return [0, ...rest, pos];
}
const isElement = (node: Node): node is Element => 'tagName' in node;

function attrMap(element: Element): Map<string, string> {
  const map = new Map<string, string>();
  for (const attr of element.attrs) {
    const name = attr.name.toLowerCase();
    if (name === 'href' && attr.prefix === 'xlink' && map.has('href')) continue;
    map.set(name, attr.value);
  }
  return map;
}

function textContent(element: Element): string {
  let text = '';
  for (const child of element.childNodes) {
    if (child.nodeName === '#text') text += (child as DefaultTreeAdapterTypes.TextNode).value;
    else if (isElement(child)) text += textContent(child);
  }
  return text;
}

const NUMBER = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const NUMBER_GLOBAL = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/g;
const numberList = (value: string): number[] => (value.match(NUMBER_GLOBAL) ?? []).map(Number).filter(Number.isFinite);

const lookup = <T>(map: Record<string, T>, key: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;

const ABSOLUTE_UNITS: Record<string, number> = { '': 1, px: 1, pt: 4 / 3, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96, q: 96 / 101.6 };

function parseLength(value: string | undefined): number | 'relative' | undefined {
  if (value === undefined) return undefined;
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(?:\s*([a-zA-Z%]+))?$/.exec(value.trim());
  if (!match) return undefined;
  const unit = (match[2] ?? '').toLowerCase();
  const n = Number(match[1]);
  if (!Number.isFinite(n)) return undefined;
  const scale = lookup(ABSOLUTE_UNITS, unit);
  if (scale !== undefined) return n * scale;
  return 'relative';
}

type Rgb = { r: number; g: number; b: number; a: number };
type Paint =
  | { t: 'none' }
  | { t: 'rgb'; c: Rgb }
  | { t: 'current' }
  | { t: 'currentcolor' }
  | { t: 'ref'; id: string; fallback?: Paint }
  | { t: 'context-stroke' }
  | { t: 'context-fill' };

const NAMED_COLORS: Record<string, string> = Object.fromEntries(
  ('aliceblue:f0f8ff,antiquewhite:faebd7,aqua:00ffff,aquamarine:7fffd4,azure:f0ffff,beige:f5f5dc,bisque:ffe4c4,' +
    'black:000000,blanchedalmond:ffebcd,blue:0000ff,blueviolet:8a2be2,brown:a52a2a,burlywood:deb887,cadetblue:5f9ea0,' +
    'chartreuse:7fff00,chocolate:d2691e,coral:ff7f50,cornflowerblue:6495ed,cornsilk:fff8dc,crimson:dc143c,cyan:00ffff,' +
    'darkblue:00008b,darkcyan:008b8b,darkgoldenrod:b8860b,darkgray:a9a9a9,darkgreen:006400,darkgrey:a9a9a9,' +
    'darkkhaki:bdb76b,darkmagenta:8b008b,darkolivegreen:556b2f,darkorange:ff8c00,darkorchid:9932cc,darkred:8b0000,' +
    'darksalmon:e9967a,darkseagreen:8fbc8f,darkslateblue:483d8b,darkslategray:2f4f4f,darkslategrey:2f4f4f,' +
    'darkturquoise:00ced1,darkviolet:9400d3,deeppink:ff1493,deepskyblue:00bfff,dimgray:696969,dimgrey:696969,' +
    'dodgerblue:1e90ff,firebrick:b22222,floralwhite:fffaf0,forestgreen:228b22,fuchsia:ff00ff,gainsboro:dcdcdc,' +
    'ghostwhite:f8f8ff,gold:ffd700,goldenrod:daa520,gray:808080,green:008000,greenyellow:adff2f,grey:808080,' +
    'honeydew:f0fff0,hotpink:ff69b4,indianred:cd5c5c,indigo:4b0082,ivory:fffff0,khaki:f0e68c,lavender:e6e6fa,' +
    'lavenderblush:fff0f5,lawngreen:7cfc00,lemonchiffon:fffacd,lightblue:add8e6,lightcoral:f08080,lightcyan:e0ffff,' +
    'lightgoldenrodyellow:fafad2,lightgray:d3d3d3,lightgreen:90ee90,lightgrey:d3d3d3,lightpink:ffb6c1,' +
    'lightsalmon:ffa07a,lightseagreen:20b2aa,lightskyblue:87cefa,lightslategray:778899,lightslategrey:778899,' +
    'lightsteelblue:b0c4de,lightyellow:ffffe0,lime:00ff00,limegreen:32cd32,linen:faf0e6,magenta:ff00ff,maroon:800000,' +
    'mediumaquamarine:66cdaa,mediumblue:0000cd,mediumorchid:ba55d3,mediumpurple:9370db,mediumseagreen:3cb371,' +
    'mediumslateblue:7b68ee,mediumspringgreen:00fa9a,mediumturquoise:48d1cc,mediumvioletred:c71585,' +
    'midnightblue:191970,mintcream:f5fffa,mistyrose:ffe4e1,moccasin:ffe4b5,navajowhite:ffdead,navy:000080,' +
    'oldlace:fdf5e6,olive:808000,olivedrab:6b8e23,orange:ffa500,orangered:ff4500,orchid:da70d6,palegoldenrod:eee8aa,' +
    'palegreen:98fb98,paleturquoise:afeeee,palevioletred:db7093,papayawhip:ffefd5,peachpuff:ffdab9,peru:cd853f,' +
    'pink:ffc0cb,plum:dda0dd,powderblue:b0e0e6,purple:800080,rebeccapurple:663399,red:ff0000,rosybrown:bc8f8f,' +
    'royalblue:4169e1,saddlebrown:8b4513,salmon:fa8072,sandybrown:f4a460,seagreen:2e8b57,seashell:fff5ee,sienna:a0522d,' +
    'silver:c0c0c0,skyblue:87ceeb,slateblue:6a5acd,slategray:708090,slategrey:708090,snow:fffafa,springgreen:00ff7f,' +
    'steelblue:4682b4,tan:d2b48c,teal:008080,thistle:d8bfd8,tomato:ff6347,turquoise:40e0d0,violet:ee82ee,wheat:f5deb3,' +
    'white:ffffff,whitesmoke:f5f5f5,yellow:ffff00,yellowgreen:9acd32')
    .split(',')
    .map((entry) => entry.split(':') as [string, string]),
);

function parseHex(hex: string): Rgb | undefined {
  const h = hex.length === 3 || hex.length === 4 ? [...hex].map((c) => c + c).join('') : hex;
  if (!/^[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(h)) return undefined;
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16),
    a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
  };
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

function parseOpacity(value: string): number | undefined {
  const n = value.endsWith('%') ? Number(value.slice(0, -1)) / 100 : Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : undefined;
}

function parseColor(raw: string): Rgb | 'current' | 'transparent' | undefined {
  const value = raw.trim().toLowerCase();
  if (value === 'currentcolor') return 'current';
  if (value === 'transparent') return 'transparent';
  if (value.startsWith('#')) return parseHex(value.slice(1));
  const named = lookup(NAMED_COLORS, value);
  if (named !== undefined) return parseHex(named);
  const fn = /^(rgba?|hsla?)\(([^)]*)\)$/.exec(value);
  if (!fn) return undefined;
  const parts = fn[2].split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return undefined;
  const channel = (part: string, scale: number) =>
    part.endsWith('%') ? (Number(part.slice(0, -1)) / 100) * scale : Number(part);
  const alphaPart = parts[3];
  const a = alphaPart === undefined ? 1 : channel(alphaPart, 1);
  let rgb: [number, number, number];
  if (fn[1].startsWith('rgb')) rgb = [channel(parts[0], 255), channel(parts[1], 255), channel(parts[2], 255)];
  else {
    const hue = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(deg|grad|rad|turn)?$/i.exec(parts[0]);
    if (!hue) return undefined;
    const angle = Number(hue[1]);
    const unit = hue[2]?.toLowerCase() ?? 'deg';
    const scale: Record<string, number> = { deg: 1, grad: 0.9, rad: 180 / Math.PI, turn: 360 };
    const h = angle * scale[unit];
    rgb = hslToRgb(((h % 360) + 360) % 360, channel(parts[1], 1) / (parts[1].endsWith('%') ? 1 : 100), channel(parts[2], 1) / (parts[2].endsWith('%') ? 1 : 100));
  }
  if (![...rgb, a].every(Number.isFinite)) return undefined;
  const clamp = (n: number) => Math.max(0, Math.min(255, n));
  return { r: clamp(rgb[0]), g: clamp(rgb[1]), b: clamp(rgb[2]), a: Math.max(0, Math.min(1, a)) };
}

const THEME_COLOR = 'primary';

function hex({ r, g, b }: Rgb): string {
  return '#' + [r, g, b].map((c) => Math.round(Math.max(0, Math.min(255, c))).toString(16).padStart(2, '0')).join('');
}

type ResolvedPaint = { color: string; alpha: number };
const NO_PAINT: ResolvedPaint = { color: 'none', alpha: 0 };

type Declarations = Map<string, string>;

function parseDeclarations(text: string, drop: Dropper): Declarations {
  const out: Declarations = new Map();
  for (const part of text.split(';')) {
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    const name = part.slice(0, colon).trim().toLowerCase();
    const raw = part.slice(colon + 1).trim();
    const important = /!important$/i.test(raw);
    let value = important ? raw.slice(0, -'!important'.length).trimEnd() : raw;
    if (!name || !value) continue;
    if (/url\s*\(/i.test(value) && !/^url\(\s*['"]?#[\w.:-]+['"]?\s*\)(?:\s+\S+)?$/i.test(value)) {
      drop('css:url', false);
      continue;
    }
    if (/expression\s*\(|javascript:|@import/i.test(value)) {
      drop('css:unsafe', false);
      continue;
    }
    value = value.replace(/\s+/g, ' ');
    out.set(important ? `!${name}` : name, value);
  }
  return out;
}

type CssRule = { kind: 'tag' | 'class' | 'id' | 'tag-class'; tag?: string; name: string; order: number; decls: Declarations };

type StyleSheet = { rules: CssRule[]; adaptive: boolean };

const SCHEME_MEDIA = /^@media\s+(?:(?:only\s+)?(?:screen|all)\s+and\s+)?\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)$/i;

function closingBrace(css: string, open: number): number {
  let depth = 0;
  for (let index = open; index < css.length; index++) {
    if (css[index] === '{') depth++;
    else if (css[index] === '}' && --depth === 0) return index + 1;
  }
  return css.length;
}

function parseStyleSheet(
  text: string,
  drop: Dropper,
  order: { next: number },
  scheme: SvgColorScheme,
  out: StyleSheet = { rules: [], adaptive: false },
): StyleSheet {
  const css = text.replace(/\/\*[\s\S]*?\*\//g, '');
  let index = 0;
  while (index < css.length) {
    if (/\s/.test(css[index])) {
      index++;
      continue;
    }
    if (css[index] === '@') {
      const head = /^@[\w-]*[^;{]*/.exec(css.slice(index))?.[0] ?? '@';
      const after = index + head.length;
      if (css[after] !== '{') {
        drop('css:at-rule', false);
        index = after + 1;
        continue;
      }
      const end = closingBrace(css, after);
      const media = SCHEME_MEDIA.exec(head.trim());
      if (media) {
        out.adaptive = true;
        if (media[1].toLowerCase() === scheme) parseStyleSheet(css.slice(after + 1, end - 1), drop, order, scheme, out);
      } else drop('css:at-rule', true);
      index = end;
      continue;
    }
    const open = css.indexOf('{', index);
    if (open < 0) break;
    const close = css.indexOf('}', open);
    if (close < 0) break;
    const decls = parseDeclarations(css.slice(open + 1, close), drop);
    for (const raw of css.slice(index, open).split(',')) {
      const selector = raw.trim();
      if (!selector) continue;
      let rule: CssRule | undefined;
      let m: RegExpExecArray | null;
      if ((m = /^\.([\w-]+)$/.exec(selector))) rule = { kind: 'class', name: m[1], order: order.next++, decls };
      else if ((m = /^#([\w-]+)$/.exec(selector))) rule = { kind: 'id', name: m[1], order: order.next++, decls };
      else if ((m = /^([a-zA-Z][\w-]*)$/.exec(selector)))
        rule = { kind: 'tag', name: m[1].toLowerCase(), order: order.next++, decls };
      else if ((m = /^([a-zA-Z][\w-]*)\.([\w-]+)$/.exec(selector)))
        rule = { kind: 'tag-class', tag: m[1].toLowerCase(), name: m[2], order: order.next++, decls };
      if (rule) out.rules.push(rule);
      else drop('css:selector', true);
    }
    index = close + 1;
  }
  return out;
}

const TRANSFORM_FUNCTIONS: Record<string, string> = {
  translate: 'translate',
  scale: 'scale',
  rotate: 'rotate',
  matrix: 'matrix',
  skewx: 'skewX',
  skewy: 'skewY',
};
const TRANSFORM_ARITY: Record<string, number[]> = {
  translate: [1, 2],
  scale: [1, 2],
  rotate: [1, 3],
  matrix: [6],
  skewX: [1],
  skewY: [1],
};

function normalizeTransform(value: string): string | undefined {
  const parts: string[] = [];
  const re = /\s*(?:,\s*)?([a-zA-Z]+)\s*\(([^)]*)\)/y;
  let index = 0;
  const trimmed = value.trim();
  while (index < trimmed.length) {
    re.lastIndex = index;
    const m = re.exec(trimmed);
    if (!m) return undefined;
    const name = lookup(TRANSFORM_FUNCTIONS, m[1].toLowerCase());
    if (!name) return undefined;
    if (!/^[\d.,+eE\s-]*$/.test(m[2])) return undefined;
    const args = numberList(m[2]);
    if (!lookup(TRANSFORM_ARITY, name)?.includes(args.length)) return undefined;
    parts.push(`${name}(${args.map(num).join(' ')})`);
    index = re.lastIndex;
    while (index < trimmed.length && /[\s,]/.test(trimmed[index])) index++;
  }
  return parts.join(' ');
}

const joinTransform = (parent: string, own: string | undefined): string =>
  own ? (parent ? `${parent} ${own}` : own) : parent;

type Point = { x: number; y: number };
type Direction = Point & { dx: number; dy: number };
type ParsedPath = {
  d: string;
  start?: Direction;
  end?: Direction;
  bounds: number[];
  vertices?: Point[];
  closed: boolean;
};

const PATH_ARITY: Record<string, number> = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };

function parsePath(d: string): ParsedPath | undefined {
  const out: string[] = [];
  const bounds: number[] = [];
  let index = 0;
  let command = '';
  let cx = 0,
    cy = 0,
    sx = 0,
    sy = 0;
  let lastControl: Point | undefined;
  let lastCommand = '';
  let start: Direction | undefined;
  let end: Direction | undefined;
  let subpaths = 0;
  let straight = true;
  let closed = false;
  const vertices: Point[] = [];
  const skip = () => {
    while (index < d.length && /[\s,]/.test(d[index])) index++;
  };
  const readNumber = (): number | undefined => {
    skip();
    NUMBER.lastIndex = index;
    const m = NUMBER.exec(d);
    if (!m) return undefined;
    index = NUMBER.lastIndex;
    const value = Number(m[0]);
    return Number.isFinite(value) ? value : undefined;
  };
  const readFlag = (): number | undefined => {
    skip();
    const c = d[index];
    if (c !== '0' && c !== '1') return undefined;
    index++;
    return Number(c);
  };
  const segment = (from: Point, control: Point | undefined, to: Point, firstControl?: Point) => {
    const inDx = to.x - (control?.x ?? from.x),
      inDy = to.y - (control?.y ?? from.y);
    const outFrom = firstControl ?? control ?? to;
    const outDx = outFrom.x - from.x,
      outDy = outFrom.y - from.y;
    if (!start && (outDx || outDy || to.x !== from.x || to.y !== from.y))
      start = { x: from.x, y: from.y, dx: outDx || to.x - from.x, dy: outDy || to.y - from.y };
    end = { x: to.x, y: to.y, dx: inDx || to.x - from.x, dy: inDy || to.y - from.y };
    bounds.push(to.x, to.y);
  };
  skip();
  while (index < d.length) {
    const c = d[index];
    if (/[MmZzLlHhVvCcSsQqTtAa]/.test(c)) {
      command = c;
      index++;
    } else if (!command) return undefined;
    else if (command === 'M') command = 'L';
    else if (command === 'm') command = 'l';
    else if (command === 'z' || command === 'Z') return finish();
    const lower = command.toLowerCase();
    if (!out.length && lower !== 'm') return undefined;
    const relative = command === lower;
    const args: number[] = [];
    for (let k = 0; k < PATH_ARITY[lower]; k++) {
      const value = lower === 'a' && (k === 3 || k === 4) ? readFlag() : readNumber();
      if (value === undefined) return finish();
      args.push(value);
    }
    const from = { x: cx, y: cy };
    const abs = (x: number, y: number): Point => (relative ? { x: cx + x, y: cy + y } : { x, y });
    switch (lower) {
      case 'm': {
        const p = abs(args[0], args[1]);
        cx = sx = p.x;
        cy = sy = p.y;
        subpaths++;
        if (subpaths === 1) vertices.push(p);
        bounds.push(p.x, p.y);
        lastControl = undefined;
        break;
      }
      case 'l':
      case 'h':
      case 'v': {
        const p =
          lower === 'l'
            ? abs(args[0], args[1])
            : lower === 'h'
              ? { x: relative ? cx + args[0] : args[0], y: cy }
              : { x: cx, y: relative ? cy + args[0] : args[0] };
        segment(from, undefined, p);
        cx = p.x;
        cy = p.y;
        if (subpaths === 1) vertices.push(p);
        lastControl = undefined;
        break;
      }
      case 'c': {
        const c1 = abs(args[0], args[1]),
          c2 = abs(args[2], args[3]),
          p = abs(args[4], args[5]);
        bounds.push(c1.x, c1.y, c2.x, c2.y);
        segment(from, c2, p, c1);
        cx = p.x;
        cy = p.y;
        lastControl = c2;
        straight = false;
        break;
      }
      case 's': {
        const c1 =
          lastControl && /[cs]/i.test(lastCommand) ? { x: 2 * cx - lastControl.x, y: 2 * cy - lastControl.y } : from;
        const c2 = abs(args[0], args[1]),
          p = abs(args[2], args[3]);
        bounds.push(c2.x, c2.y);
        segment(from, c2, p, c1);
        cx = p.x;
        cy = p.y;
        lastControl = c2;
        straight = false;
        break;
      }
      case 'q': {
        const c1 = abs(args[0], args[1]),
          p = abs(args[2], args[3]);
        bounds.push(c1.x, c1.y);
        segment(from, c1, p, c1);
        cx = p.x;
        cy = p.y;
        lastControl = c1;
        straight = false;
        break;
      }
      case 't': {
        const c1 =
          lastControl && /[qt]/i.test(lastCommand) ? { x: 2 * cx - lastControl.x, y: 2 * cy - lastControl.y } : from;
        const p = abs(args[0], args[1]);
        segment(from, c1, p, c1);
        cx = p.x;
        cy = p.y;
        lastControl = c1;
        straight = false;
        break;
      }
      case 'a': {
        const p = abs(args[5], args[6]);
        bounds.push(Math.min(from.x, p.x) - args[0], Math.min(from.y, p.y) - args[1], Math.max(from.x, p.x) + args[0], Math.max(from.y, p.y) + args[1]);
        segment(from, undefined, p);
        cx = p.x;
        cy = p.y;
        lastControl = undefined;
        straight = false;
        break;
      }
      case 'z': {
        segment(from, undefined, { x: sx, y: sy });
        cx = sx;
        cy = sy;
        closed = true;
        lastControl = undefined;
        break;
      }
    }
    out.push(`${command}${args.map(num).join(' ')}`);
    lastCommand = command;
    skip();
  }
  return finish();

  function finish(): ParsedPath | undefined {
    if (!out.length) return undefined;
    return {
      d: out.join(' '),
      start,
      end,
      bounds,
      vertices: straight && subpaths === 1 ? vertices : undefined,
      closed,
    };
  }
}

type Dropper = (item: string, visible: boolean) => void;

type State = {
  fill: Paint;
  stroke: Paint;
  color: Paint;
  strokeWidth?: number;
  opacity: number;
  fillOpacity: number;
  strokeOpacity: number;
  fontSize: number;
  fontWeight?: string;
  textAnchor?: string;
  baseline?: string;
  letterSpacing?: number;
  linecap?: string;
  linejoin?: string;
  dasharray?: number[];
  dashoffset?: number;
  markerStart?: string;
  markerEnd?: string;
  transform: string;
  hidden: boolean;
};

const ROOT_STATE: State = {
  fill: { t: 'rgb', c: { r: 0, g: 0, b: 0, a: 1 } },
  stroke: { t: 'none' },
  color: { t: 'current' },
  opacity: 1,
  fillOpacity: 1,
  strokeOpacity: 1,
  fontSize: 16,
  transform: '',
  hidden: false,
};

type Emitted = {
  shape: SvgVectorShape;
  bounds?: [number, number, number, number];
  transform: string;
};

const SHAPES = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon']);
const GROUPS = new Set(['g', 'a', 'switch']);
const SILENT = new Set(['defs', 'title', 'desc', 'metadata', 'style', 'symbol', 'marker', 'lineargradient', 'radialgradient', 'clippath', 'mask', 'pattern', 'filter']);
const INERT = new Set(['script', 'animate', 'animatetransform', 'animatemotion', 'set', 'discard', 'cursor', 'view', 'handler', 'listener']);

const PRESENTATION = new Set([
  'fill', 'stroke', 'color', 'stroke-width', 'opacity', 'fill-opacity', 'stroke-opacity', 'font-size', 'font-weight',
  'text-anchor', 'dominant-baseline', 'alignment-baseline', 'letter-spacing', 'stroke-linecap', 'stroke-linejoin',
  'stroke-dasharray', 'marker', 'marker-start', 'marker-end', 'marker-mid', 'display', 'visibility', 'fill-rule',
  'clip-rule', 'filter', 'mask', 'clip-path', 'stroke-dashoffset', 'paint-order', 'font-style', 'text-decoration',
  'mix-blend-mode', 'font', 'font-family', 'stroke-miterlimit', 'shape-rendering', 'text-rendering', 'vector-effect',
  'stop-color', 'stop-opacity',
]);

export function svgToRichVector(source: string, options: SvgToRichVectorOptions = {}): SvgToRichVectorResult {
  if (!source.trim()) return { ok: false, reason: 'empty' };
  if (utf8ByteLength(source) > SVG_TO_RICH_VECTOR_LIMITS.sourceBytes) return { ok: false, reason: 'too-large' };
  try {
    const root = findSvgRoot(parse(source.replace(/^﻿/, '')));
    if (!root) return { ok: false, reason: 'no-svg' };
    return new Converter(root, options.colorScheme ?? 'light').run();
  } catch (error) {
    return { ok: false, reason: error instanceof ConversionStop ? error.reason : 'invalid' };
  }
}

function findSvgRoot(document: DefaultTreeAdapterTypes.Document): Element | undefined {
  const stack: Node[] = [document];
  while (stack.length) {
    const node = stack.pop()!;
    if (isElement(node) && node.tagName === 'svg' && node.namespaceURI === 'http://www.w3.org/2000/svg') return node;
    if ('childNodes' in node) for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]);
  }
  return undefined;
}

class Converter {
  private readonly ids = new Map<string, Element>();
  private readonly rules: CssRule[] = [];
  private readonly emitted: Emitted[] = [];
  private readonly dropped = new Set<string>();
  private visibleDrop = false;
  private uses = 0;
  private usesCurrentColor = false;
  private adaptiveStyles = false;
  private readonly drop: Dropper = (item, visible) => {
    this.dropped.add(item);
    if (visible) this.visibleDrop = true;
  };

  constructor(
    private readonly root: Element,
    private readonly scheme: SvgColorScheme,
  ) {}

  run(): SvgToRichVectorResult {
    this.index();
    const rootAttrs = attrMap(this.root);
    this.render(this.root, ROOT_STATE, 0, [], true);
    this.checkAspect(rootAttrs.get('preserveaspectratio'));
    if (!this.emitted.length) return { ok: false, reason: 'no-shapes' };
    const viewBox = this.viewBox(rootAttrs);
    const alt = this.alt(rootAttrs);
    return {
      ok: true,
      viewBox,
      shapes: this.emitted.map((e) => e.shape),
      ...(alt ? { alt } : {}),
      themed: this.usesCurrentColor || this.adaptiveStyles,
      lossy: this.visibleDrop,
      dropped: [...this.dropped].sort(),
    };
  }

  private index(): void {
    const order = { next: 0 };
    const stack: Array<{ node: Element; depth: number }> = [{ node: this.root, depth: 1 }];
    while (stack.length) {
      const { node, depth } = stack.pop()!;
      if (depth > SVG_TO_RICH_VECTOR_LIMITS.depth) throw new ConversionStop('too-deep');
      const id = node.attrs.find((a) => a.name === 'id')?.value;
      if (id && !this.ids.has(id)) this.ids.set(id, node);
      if (node.tagName === 'style') {
        const sheet = parseStyleSheet(textContent(node), this.drop, order, this.scheme);
        this.rules.push(...sheet.rules);
        if (sheet.adaptive) this.adaptiveStyles = true;
      }
      for (let i = node.childNodes.length - 1; i >= 0; i--) {
        const child = node.childNodes[i];
        if (isElement(child)) stack.push({ node: child, depth: depth + 1 });
      }
    }
  }

  private alt(rootAttrs: Map<string, string>): string | undefined {
    const title = this.root.childNodes.find((c): c is Element => isElement(c) && c.tagName === 'title');
    const desc = this.root.childNodes.find((c): c is Element => isElement(c) && c.tagName === 'desc');
    const text = (title && textContent(title)) || rootAttrs.get('aria-label') || (desc && textContent(desc)) || '';
    const clean = text.replace(/\s+/g, ' ').trim();
    return clean ? clean.slice(0, 200) : undefined;
  }

  private declarations(element: Element, attrs: Map<string, string>): Declarations {
    const out: Declarations = new Map();
    for (const [name, value] of attrs) {
      if (PRESENTATION.has(name)) {
        if (/url\s*\(/i.test(value) && !/^url\(\s*['"]?#[\w.:-]+['"]?\s*\)(?:\s+\S+)?$/i.test(value.trim())) {
          this.drop('css:url', false);
          continue;
        }
        out.set(name, value.trim());
      }
    }
    const classes = (attrs.get('class') ?? '').split(/\s+/).filter(Boolean);
    const id = attrs.get('id');
    const tag = element.tagName.toLowerCase();
    const matched = this.rules
      .filter((rule) =>
        rule.kind === 'tag'
          ? rule.name === tag
          : rule.kind === 'class'
            ? classes.includes(rule.name)
            : rule.kind === 'tag-class'
              ? rule.tag === tag && classes.includes(rule.name)
              : rule.name === id,
      )
      .sort((a, b) => {
        const weight = (r: CssRule) => (r.kind === 'tag' ? 0 : r.kind === 'class' ? 1 : r.kind === 'tag-class' ? 2 : 3);
        return weight(a) - weight(b) || a.order - b.order;
      });
    const important: Declarations = new Map();
    const apply = (decls: Declarations) => {
      for (const [k, v] of decls) {
        if (k.startsWith('!')) important.set(k.slice(1), v);
        else out.set(k, v);
      }
    };
    for (const rule of matched) apply(rule.decls);
    const style = attrs.get('style');
    if (style) apply(parseDeclarations(style, this.drop));
    for (const [k, v] of important) out.set(k, v);
    return out;
  }

  private paint(value: string, parent: State, inheritFrom: Paint): Paint | undefined {
    const v = value.trim();
    const lower = v.toLowerCase();
    if (lower === 'inherit') return inheritFrom;
    if (lower === 'none') return { t: 'none' };
    if (lower === 'context-stroke') return { t: 'context-stroke' };
    if (lower === 'context-fill') return { t: 'context-fill' };
    const ref = /^url\(\s*['"]?#([\w.:-]+)['"]?\s*\)([\s\S]*)$/i.exec(v);
    if (ref) {
      const rest = ref[2].trim();
      const fallback = rest ? this.paint(rest, parent, inheritFrom) : undefined;
      return { t: 'ref', id: ref[1], ...(fallback ? { fallback } : {}) };
    }
    const color = parseColor(v);
    if (color === 'current') return { t: 'currentcolor' };
    if (color === 'transparent') return { t: 'none' };
    if (color) return { t: 'rgb', c: color };
    this.drop('paint:invalid', true);
    return undefined;
  }

  private state(element: Element, attrs: Map<string, string>, parent: State): State {
    const decls = this.declarations(element, attrs);
    const next: State = { ...parent, opacity: parent.opacity };
    const color = decls.get('color');
    if (color) {
      const c = parseColor(color);
      if (c && c !== 'current') next.color = c === 'transparent' ? { t: 'none' } : { t: 'rgb', c };
    }
    for (const [name, raw] of decls) {
      const value = raw.trim();
      const lower = value.toLowerCase();
      if (lower === 'inherit' && name !== 'fill' && name !== 'stroke') continue;
      switch (name) {
        case 'fill':
        case 'stroke': {
          const p = this.paint(value, next, parent[name]);
          if (p) next[name] = p;
          break;
        }
        case 'stroke-width': {
          const n = parseLength(value);
          if (typeof n === 'number' && n >= 0) next.strokeWidth = n;
          else if (n === 'relative') this.drop('length:relative', true);
          break;
        }
        case 'opacity':
        case 'fill-opacity':
        case 'stroke-opacity': {
          const clamped = parseOpacity(value);
          if (clamped === undefined) break;
          if (name === 'opacity') next.opacity = parent.opacity * clamped;
          else if (name === 'fill-opacity') next.fillOpacity = clamped;
          else next.strokeOpacity = clamped;
          break;
        }
        case 'font-size': {
          const keywords: Record<string, number> = { 'xx-small': 9, 'x-small': 10, small: 13, medium: 16, large: 18, 'x-large': 24, 'xx-large': 32 };
          const m = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(em|rem|%)$/.exec(lower);
          const n = parseLength(value);
          if (typeof n === 'number' && n > 0) next.fontSize = n;
          else if (m) next.fontSize = (m[2] === '%' ? Number(m[1]) / 100 : Number(m[1])) * (m[2] === 'rem' ? 16 : parent.fontSize);
          else if (lookup(keywords, lower) !== undefined) next.fontSize = lookup(keywords, lower) as number;
          else if (lower === 'smaller') next.fontSize = parent.fontSize / 1.2;
          else if (lower === 'larger') next.fontSize = parent.fontSize * 1.2;
          break;
        }
        case 'font-weight':
          if (/^(?:[1-9]00|normal|bold)$/.test(lower)) next.fontWeight = lower;
          else if (lower === 'bolder') next.fontWeight = 'bold';
          else if (lower === 'lighter') next.fontWeight = 'normal';
          break;
        case 'text-anchor':
          if (['start', 'middle', 'end'].includes(lower)) next.textAnchor = lower;
          break;
        case 'dominant-baseline':
        case 'alignment-baseline':
          next.baseline = lower;
          break;
        case 'letter-spacing': {
          const n = parseLength(value);
          if (typeof n === 'number') next.letterSpacing = n;
          break;
        }
        case 'stroke-linecap':
          if (['butt', 'round', 'square'].includes(lower)) next.linecap = lower;
          break;
        case 'stroke-linejoin':
          if (['miter', 'round', 'bevel'].includes(lower)) next.linejoin = lower;
          else if (lower === 'miter-clip' || lower === 'arcs') next.linejoin = 'miter';
          break;
        case 'stroke-dasharray': {
          if (lower === 'none') {
            next.dasharray = undefined;
            break;
          }
          const parts = value.split(/[\s,]+/).filter(Boolean).map(parseLength);
          if (parts.length && parts.every((p): p is number => typeof p === 'number' && p >= 0)) next.dasharray = parts;
          else this.drop('length:relative', true);
          break;
        }
        case 'marker':
        case 'marker-start':
        case 'marker-end':
        case 'marker-mid': {
          const ref = /^url\(\s*['"]?#([\w.:-]+)['"]?\s*\)$/i.exec(value);
          const id = lower === 'none' ? undefined : ref?.[1];
          if (name !== 'marker-end' && name !== 'marker-mid') next.markerStart = id;
          if (name !== 'marker-start' && name !== 'marker-mid') next.markerEnd = id;
          if ((name === 'marker' || name === 'marker-mid') && id) this.drop('marker:mid', true);
          break;
        }
        case 'display':
          if (lower === 'none') next.hidden = true;
          break;
        case 'visibility':
          next.hidden = lower === 'hidden' || lower === 'collapse';
          break;
        case 'fill-rule':
          if (lower === 'evenodd') this.drop('property:fill-rule', true);
          break;
        case 'filter':
        case 'mask':
        case 'clip-path':
          if (lower !== 'none') this.drop(`property:${name}`, true);
          break;
        case 'paint-order':
        case 'mix-blend-mode':
          if (lower !== 'normal') this.drop(`property:${name}`, true);
          break;
        case 'stroke-dashoffset': {
          const n = parseLength(value);
          if (typeof n === 'number') next.dashoffset = n;
          else this.drop(`property:${name}`, true);
          break;
        }
        case 'font-style':
          if (lower !== 'normal') this.drop('property:font-style', true);
          break;
        case 'text-decoration':
          if (lower !== 'none') this.drop('property:text-decoration', true);
          break;
      }
    }
    return next;
  }

  private ownTransform(attrs: Map<string, string>): string | undefined {
    const raw = attrs.get('transform');
    if (!raw) return undefined;
    const normalized = normalizeTransform(raw);
    if (normalized === undefined) this.drop('property:transform', true);
    return normalized;
  }

  private render(element: Element, parent: State, depth: number, stack: Element[], isRoot = false): void {
    if (depth >= SVG_TO_RICH_VECTOR_LIMITS.depth) throw new ConversionStop('too-deep');
    const tag = element.tagName.toLowerCase();
    const attrs = attrMap(element);
    for (const name of attrs.keys()) if (/^on/i.test(name)) this.drop('attribute:event-handler', false);
    if (element.namespaceURI !== 'http://www.w3.org/2000/svg') {
      this.drop(`element:${tag}`, true);
      return;
    }
    if (SILENT.has(tag)) return;
    if (INERT.has(tag)) {
      this.drop(`element:${tag}`, false);
      return;
    }
    const isGroup = GROUPS.has(tag) || tag === 'svg';
    if (!isGroup && !SHAPES.has(tag) && tag !== 'text' && tag !== 'use') {
      this.drop(`element:${tag}`, true);
      return;
    }
    if (tag === 'a' && attrs.has('href')) this.drop('attribute:href', false);
    const state = this.state(element, attrs, parent);
    if (state.hidden && (tag === 'g' || SHAPES.has(tag) || tag === 'text' || tag === 'use') && /none/i.test(this.declarations(element, attrs).get('display') ?? '')) return;
    let transform = joinTransform(parent.transform, this.ownTransform(attrs));
    if (tag === 'svg' && !isRoot) transform = joinTransform(transform, this.nestedViewport(attrs));
    state.transform = transform;
    const nextStack = [...stack, element];
    const before = this.emitted.length;
    if (isGroup) {
      for (const child of element.childNodes) if (isElement(child)) this.render(child, state, depth + 1, nextStack);
    } else if (tag === 'use') {
      this.renderUse(element, attrs, state, depth, nextStack);
    }
    if (isGroup || tag === 'use') {
      if (state.opacity < parent.opacity && this.emitted.length - before > 1) this.drop('opacity:group', true);
      return;
    }
    if (state.hidden) return;
    if (tag === 'text') return this.renderText(element, attrs, state);
    this.renderShape(tag as SvgVectorShapeType, attrs, state);
  }

  private nestedViewport(attrs: Map<string, string>): string | undefined {
    const x = Number(parseLength(attrs.get('x')) ?? 0) || 0;
    const y = Number(parseLength(attrs.get('y')) ?? 0) || 0;
    const parts: string[] = [];
    if (x || y) parts.push(`translate(${num(x)} ${num(y)})`);
    const vb = numberList(attrs.get('viewbox') ?? '');
    const w = parseLength(attrs.get('width')),
      h = parseLength(attrs.get('height'));
    if (vb.length === 4 && vb[2] > 0 && vb[3] > 0 && typeof w === 'number' && typeof h === 'number')
      parts.push(this.fitViewBox(vb, w, h, attrs.get('preserveaspectratio')));
    else if (vb.length === 4) this.drop('property:viewBox', true);
    return parts.join(' ') || undefined;
  }

  private checkAspect(aspect: string | undefined): void {
    const mode = (aspect ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (mode && mode !== 'xmidymid' && mode !== 'xmidymid meet') this.drop('property:preserveAspectRatio', true);
  }

  private fitViewBox(vb: number[], w: number, h: number, aspect: string | undefined): string {
    this.checkAspect(aspect);
    const scale = Math.min(w / vb[2], h / vb[3]);
    const dx = (w - vb[2] * scale) / 2,
      dy = (h - vb[3] * scale) / 2;
    const align = dx || dy ? `translate(${num(dx)} ${num(dy)}) ` : '';
    return `${align}scale(${num(scale)}) translate(${num(-vb[0])} ${num(-vb[1])})`;
  }

  private renderUse(element: Element, attrs: Map<string, string>, state: State, depth: number, stack: Element[]): void {
    const href = attrs.get('href') ?? '';
    if (!href.startsWith('#')) {
      this.drop(href ? 'use:external' : 'use:missing', !href);
      return;
    }
    const target = this.ids.get(href.slice(1));
    if (!target) {
      this.drop('use:missing', false);
      return;
    }
    if (stack.includes(target) || target === element) {
      this.drop('use:cycle', false);
      return;
    }
    if (++this.uses > SVG_TO_RICH_VECTOR_LIMITS.useExpansions) throw new ConversionStop('too-many-uses');
    const x = parseLength(attrs.get('x')),
      y = parseLength(attrs.get('y'));
    const tx = typeof x === 'number' ? x : 0,
      ty = typeof y === 'number' ? y : 0;
    let transform = state.transform;
    if (tx || ty) transform = joinTransform(transform, `translate(${num(tx)} ${num(ty)})`);
    if (target.tagName === 'symbol') {
      const vb = numberList(attrMap(target).get('viewbox') ?? '');
      const w = parseLength(attrs.get('width')),
        h = parseLength(attrs.get('height'));
      if (vb.length === 4 && vb[2] > 0 && vb[3] > 0 && typeof w === 'number' && typeof h === 'number')
        transform = joinTransform(transform, this.fitViewBox(vb, w, h, attrMap(target).get('preserveaspectratio')));
      const symbolState = this.state(target, attrMap(target), { ...state, transform });
      symbolState.transform = transform;
      const before = this.emitted.length;
      for (const child of target.childNodes)
        if (isElement(child)) this.render(child, symbolState, depth + 2, [...stack, target]);
      if (symbolState.opacity < state.opacity && this.emitted.length - before > 1) this.drop('opacity:group', true);
      return;
    }
    this.render(target, { ...state, transform }, depth + 1, stack);
  }

  private resolvePaint(paint: Paint, owner: State, context?: State): ResolvedPaint {
    switch (paint.t) {
      case 'none':
        return NO_PAINT;
      case 'current':
        this.usesCurrentColor = true;
        return { color: THEME_COLOR, alpha: 1 };
      case 'currentcolor':
        return this.resolvePaint(owner.color, owner, context);
      case 'rgb':
        return paint.c.a <= 0.01 ? NO_PAINT : { color: hex(paint.c), alpha: paint.c.a };
      case 'context-stroke':
      case 'context-fill':
        return context ? this.resolvePaint(paint.t === 'context-stroke' ? context.stroke : context.fill, context) : NO_PAINT;
      case 'ref': {
        const target = this.ids.get(paint.id);
        const average = target && this.gradientColor(target, 0);
        if (average) {
          this.drop('paint:gradient', true);
          return this.resolvePaint({ t: 'rgb', c: average }, owner);
        }
        this.drop(target ? `paint:${target.tagName.toLowerCase()}` : 'paint:missing', true);
        return paint.fallback ? this.resolvePaint(paint.fallback, owner, context) : NO_PAINT;
      }
    }
  }

  private gradientColor(target: Element, hops: number): Rgb | undefined {
    if (!/^(?:linear|radial)gradient$/i.test(target.tagName) || hops > 8) return undefined;
    const stops = target.childNodes.filter((c): c is Element => isElement(c) && c.tagName === 'stop');
    if (!stops.length) {
      const href = attrMap(target).get('href');
      const next = href?.startsWith('#') ? this.ids.get(href.slice(1)) : undefined;
      return next && next !== target ? this.gradientColor(next, hops + 1) : undefined;
    }
    const colors = stops.map((stop) => {
      const decls = this.declarations(stop, attrMap(stop));
      const color = parseColor(decls.get('stop-color') ?? 'black');
      const alpha = parseOpacity(decls.get('stop-opacity') ?? '1') ?? 1;
      if (color === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
      const rgb = color && color !== 'current' ? color : { r: 0, g: 0, b: 0, a: 1 };
      return { ...rgb, a: rgb.a * alpha };
    });
    const total = colors.reduce((sum, c) => sum + c.a, 0);
    const a = total / colors.length;
    if (total <= 0) return { r: 0, g: 0, b: 0, a: 0 };
    const mix = (key: 'r' | 'g' | 'b') => colors.reduce((sum, c) => sum + c[key] * c.a, 0) / total;
    return { r: mix('r'), g: mix('g'), b: mix('b'), a };
  }

  private push(entry: Emitted): void {
    if (this.emitted.length >= SVG_TO_RICH_VECTOR_LIMITS.shapes) throw new ConversionStop('too-many-shapes');
    this.emitted.push(entry);
  }

  private paintProps(state: State, usage: 'shape' | 'line' | 'text'): Record<string, string | number> | undefined {
    const props: Record<string, string | number> = {};
    let visible = false;
    if (usage !== 'line') {
      const fill = this.resolvePaint(state.fill, state);
      props.fill = fill.color;
      if (fill.color !== 'none') {
        visible = true;
        const fillOpacity = state.fillOpacity * fill.alpha;
        if (fillOpacity < 1) props.fillOpacity = round(fillOpacity);
      }
    }
    const stroke = this.resolvePaint(state.stroke, state);
    if (stroke.color !== 'none') {
      visible = true;
      props.stroke = stroke.color;
      if (state.strokeWidth !== undefined) props.strokeWidth = round(state.strokeWidth);
      const strokeOpacity = state.strokeOpacity * stroke.alpha;
      if (strokeOpacity < 1) props.strokeOpacity = round(strokeOpacity);
      if (state.dasharray) {
        const dashes = shiftDashes(state.dasharray, state.dashoffset ?? 0, state.linecap);
        if (!dashes) this.drop('property:stroke-dashoffset', true);
        props.strokeDasharray = (dashes ?? state.dasharray).map(num).join(' ');
      }
      if (state.linecap) props.strokeLinecap = state.linecap;
      if (state.linejoin) props.strokeLinejoin = state.linejoin;
    }
    if (!visible || state.opacity <= 0) return undefined;
    if (state.opacity < 1) props.opacity = round(state.opacity);
    if (state.transform) props.transform = state.transform;
    return props;
  }

  private renderShape(type: SvgVectorShapeType, attrs: Map<string, string>, state: State): void {
    const geometry: Record<string, string | number> = {};
    const length = (name: string): number | undefined => {
      const value = parseLength(attrs.get(name));
      if (value === 'relative') {
        this.drop('length:relative', true);
        return undefined;
      }
      return value;
    };
    let bounds: [number, number, number, number] | undefined;
    let ends: { start?: Direction; end?: Direction } = {};
    switch (type) {
      case 'rect': {
        const x = length('x') ?? 0,
          y = length('y') ?? 0,
          w = length('width'),
          h = length('height');
        if (!w || !h || w <= 0 || h <= 0) return;
        Object.assign(geometry, { x: round(x), y: round(y), width: round(w), height: round(h) });
        const rx = length('rx'),
          ry = length('ry');
        if (rx !== undefined && rx > 0) geometry.rx = round(rx);
        if (ry !== undefined && ry > 0) geometry.ry = round(ry);
        bounds = [x, y, x + w, y + h];
        break;
      }
      case 'circle': {
        const cx = length('cx') ?? 0,
          cy = length('cy') ?? 0,
          r = length('r');
        if (!r || r <= 0) return;
        Object.assign(geometry, { cx: round(cx), cy: round(cy), r: round(r) });
        bounds = [cx - r, cy - r, cx + r, cy + r];
        break;
      }
      case 'ellipse': {
        const cx = length('cx') ?? 0,
          cy = length('cy') ?? 0,
          rx = length('rx'),
          ry = length('ry');
        if (!rx || !ry || rx <= 0 || ry <= 0) return;
        Object.assign(geometry, { cx: round(cx), cy: round(cy), rx: round(rx), ry: round(ry) });
        bounds = [cx - rx, cy - ry, cx + rx, cy + ry];
        break;
      }
      case 'line': {
        const x1 = length('x1') ?? 0,
          y1 = length('y1') ?? 0,
          x2 = length('x2') ?? 0,
          y2 = length('y2') ?? 0;
        Object.assign(geometry, { x1: round(x1), y1: round(y1), x2: round(x2), y2: round(y2) });
        bounds = [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
        ends = { start: { x: x1, y: y1, dx: x2 - x1, dy: y2 - y1 }, end: { x: x2, y: y2, dx: x2 - x1, dy: y2 - y1 } };
        break;
      }
      case 'polyline':
      case 'polygon': {
        const values = numberList(attrs.get('points') ?? '');
        const points: Point[] = [];
        for (let i = 0; i + 1 < values.length; i += 2) points.push({ x: values[i], y: values[i + 1] });
        if (points.length < 2) return;
        geometry.points = points.map((p) => `${num(p.x)},${num(p.y)}`).join(' ');
        bounds = boundsOf(points.flatMap((p) => [p.x, p.y]));
        const [a, b] = points,
          [y, z] = points.slice(-2);
        ends = { start: { x: a.x, y: a.y, dx: b.x - a.x, dy: b.y - a.y }, end: { x: z.x, y: z.y, dx: z.x - y.x, dy: z.y - y.y } };
        break;
      }
      case 'path': {
        const parsed = parsePath(attrs.get('d') ?? '');
        if (!parsed) {
          if (attrs.get('d')?.trim()) this.drop('path:invalid', true);
          return;
        }
        geometry.d = parsed.d;
        bounds = boundsOf(parsed.bounds);
        ends = { start: parsed.start, end: parsed.end };
        break;
      }
    }
    const painted = this.paintProps(state, type === 'line' ? 'line' : 'shape');
    if (painted) this.push({ shape: { type, ...geometry, ...painted }, bounds, transform: state.transform });
    if (type === 'line' || type === 'polyline' || type === 'path') {
      if (state.markerStart && ends.start) this.renderMarker(state.markerStart, ends.start, true, state);
      if (state.markerEnd && ends.end) this.renderMarker(state.markerEnd, ends.end, false, state);
    } else if (state.markerStart || state.markerEnd) {
      this.drop('marker:unsupported', true);
    }
  }

  private renderMarker(id: string, at: Direction, isStart: boolean, line: State): void {
    const marker = this.ids.get(id);
    if (!marker || marker.tagName !== 'marker') {
      this.drop('marker:missing', false);
      return;
    }
    const attrs = attrMap(marker);
    const children = marker.childNodes.filter(
      (c): c is Element => isElement(c) && !['title', 'desc', 'metadata'].includes(c.tagName),
    );
    const shape = children.length === 1 ? children[0] : undefined;
    const shapeAttrs = shape && attrMap(shape);
    let vertices: Point[] | undefined;
    let closed = false;
    if (shape && shapeAttrs && !shapeAttrs.has('transform')) {
      if (shape.tagName === 'path') {
        const parsed = parsePath(shapeAttrs.get('d') ?? '');
        vertices = parsed?.vertices;
        closed = Boolean(parsed?.closed);
      } else if (shape.tagName === 'polygon' || shape.tagName === 'polyline') {
        const values = numberList(shapeAttrs.get('points') ?? '');
        vertices = [];
        for (let i = 0; i + 1 < values.length; i += 2) vertices.push({ x: values[i], y: values[i + 1] });
        closed = shape.tagName === 'polygon';
      }
    }
    if (vertices && vertices.length > 1) {
      const last = vertices[vertices.length - 1];
      if (last.x === vertices[0].x && last.y === vertices[0].y) {
        vertices = vertices.slice(0, -1);
        closed = true;
      }
    }
    if (!shape || !shapeAttrs || !vertices || vertices.length < 3 || vertices.length > 8) {
      this.drop('marker:unsupported', true);
      return;
    }
    const orient = (attrs.get('orient') ?? '0').trim().toLowerCase();
    let angle: number;
    if (orient === 'auto' || orient === 'auto-start-reverse') {
      if (!at.dx && !at.dy) return;
      angle = Math.atan2(at.dy, at.dx) + (isStart && orient === 'auto-start-reverse' ? Math.PI : 0);
    } else {
      const deg = Number(orient.replace(/deg$/, ''));
      angle = Number.isFinite(deg) ? (deg * Math.PI) / 180 : 0;
    }
    const unit = (attrs.get('markerunits') ?? '').trim() === 'userSpaceOnUse' ? 1 : line.strokeWidth ?? 1;
    const mw = Number(parseLength(attrs.get('markerwidth')) ?? 3) || 3;
    const mh = Number(parseLength(attrs.get('markerheight')) ?? 3) || 3;
    const vb = numberList(attrs.get('viewbox') ?? '');
    const scale = unit * (vb.length === 4 && vb[2] > 0 && vb[3] > 0 ? Math.min(mw / vb[2], mh / vb[3]) : 1);
    const refX = Number(parseLength(attrs.get('refx')) ?? 0) || 0;
    const refY = Number(parseLength(attrs.get('refy')) ?? 0) || 0;
    const cos = Math.cos(angle),
      sin = Math.sin(angle);
    const points = vertices.map((p) => {
      const u = (p.x - refX) * scale,
        v = (p.y - refY) * scale;
      return { x: at.x + cos * u - sin * v, y: at.y + sin * u + cos * v };
    });
    const markerState = this.state(marker, attrs, { ...ROOT_STATE });
    const declared = this.declarations(shape, shapeAttrs);
    const own = this.state(shape, shapeAttrs, markerState);
    const fillDeclared = declared.has('fill') || this.declarations(marker, attrs).has('fill');
    const fill: Paint = fillDeclared ? own.fill : line.stroke;
    const mapped = this.resolvePaint(fill, fillDeclared ? own : line, line);
    const strokePaint = own.stroke.t === 'none' ? undefined : this.resolvePaint(own.stroke, own, line);
    const props: Record<string, string | number> = {};
    if (closed && mapped.color !== 'none') {
      props.fill = mapped.color;
      if (mapped.alpha < 1) props.fillOpacity = round(mapped.alpha);
    } else props.fill = 'none';
    const outline = !closed ? (strokePaint && strokePaint.color !== 'none' ? strokePaint : mapped) : strokePaint;
    if (outline && outline.color !== 'none') {
      props.stroke = outline.color;
      if (outline.alpha < 1) props.strokeOpacity = round(outline.alpha);
      props.strokeWidth = round((own.strokeWidth ?? 1) * scale);
      if (own.linejoin) props.strokeLinejoin = own.linejoin;
      if (own.linecap) props.strokeLinecap = own.linecap;
    }
    if (props.fill === 'none' && !props.stroke) return;
    if (line.opacity < 1) props.opacity = round(line.opacity);
    if (line.transform) props.transform = line.transform;
    this.push({
      shape: {
        type: closed ? 'polygon' : 'polyline',
        points: points.map((p) => `${num(p.x)},${num(p.y)}`).join(' '),
        ...props,
      },
      bounds: boundsOf(points.flatMap((p) => [p.x, p.y])),
      transform: line.transform,
    });
  }

  private renderText(element: Element, attrs: Map<string, string>, state: State): void {
    const first = (name: string, a: Map<string, string>): number | undefined => {
      const raw = a.get(name);
      if (raw === undefined) return undefined;
      const value = parseLength(raw.trim().split(/[\s,]+/)[0]);
      if (value === 'relative') {
        this.drop('length:relative', true);
        return undefined;
      }
      return value;
    };
    type Line = { x: number; y: number; state: State; parts: Array<{ text: string; state: State }> };
    const lines: Line[] = [];
    let current: Line = {
      x: (first('x', attrs) ?? 0) + (first('dx', attrs) ?? 0),
      y: (first('y', attrs) ?? 0) + (first('dy', attrs) ?? 0),
      state,
      parts: [],
    };
    const visit = (node: Element, nodeState: State, depth: number) => {
      if (depth > SVG_TO_RICH_VECTOR_LIMITS.depth) throw new ConversionStop('too-deep');
      for (const child of node.childNodes) {
        if (child.nodeName === '#text') {
          current.parts.push({ text: (child as DefaultTreeAdapterTypes.TextNode).value, state: nodeState });
          continue;
        }
        if (!isElement(child)) continue;
        const tag = child.tagName.toLowerCase();
        const childAttrs = attrMap(child);
        for (const name of childAttrs.keys()) if (/^on/i.test(name)) this.drop('attribute:event-handler', false);
        if (tag === 'tspan' || tag === 'a') {
          const childState = this.state(child, childAttrs, nodeState);
          if (childState.hidden) continue;
          const x = first('x', childAttrs),
            y = first('y', childAttrs),
            dx = first('dx', childAttrs),
            dy = first('dy', childAttrs);
          if (tag === 'tspan' && (x !== undefined || y !== undefined || dy !== undefined)) {
            lines.push(current);
            current = { x: (x ?? current.x) + (dx ?? 0), y: (y ?? current.y) + (dy ?? 0), state: childState, parts: [] };
          }
          visit(child, childState, depth + 1);
        } else if (tag === 'title' || tag === 'desc') continue;
        else this.drop(`element:${tag}`, tag !== 'script');
      }
    };
    visit(element, state, 0);
    lines.push(current);
    for (const line of lines) {
      const segments = this.textSegments(line.parts);
      const text = segments.map((segment) => segment.text).join('');
      if (!text) continue;
      if (
        segments.some(
          (segment) =>
            segment.text.trim() &&
            (segment.state.fontSize !== line.state.fontSize || segment.state.fontWeight !== line.state.fontWeight),
        )
      )
        this.drop('text:style', true);
      const lead = segments.find((segment) => segment.text.trim())?.state ?? line.state;
      const leadFill = lead.fill.t === 'currentcolor' ? lead.color : lead.fill;
      const painted = this.paintProps({ ...line.state, fill: leadFill, fillOpacity: lead.fillOpacity }, 'text');
      if (!painted) continue;
      const s = line.state;
      let y = line.y;
      if (s.baseline && /^(?:middle|central)$/.test(s.baseline)) y += s.fontSize * 0.35;
      else if (s.baseline && /^(?:hanging|text-before-edge|text-top|before-edge)$/.test(s.baseline)) y += s.fontSize * 0.8;
      const shape: SvgVectorShape = { type: 'text', text, x: round(line.x), y: round(y), fontSize: round(s.fontSize), ...painted };
      const runs = this.textRuns(segments);
      if (runs) shape.runs = runs;
      if (s.fontWeight) shape.fontWeight = s.fontWeight;
      if (s.textAnchor) shape.textAnchor = s.textAnchor;
      if (s.letterSpacing !== undefined) shape.letterSpacing = round(s.letterSpacing);
      const width = text.length * s.fontSize * 0.6;
      const left = s.textAnchor === 'middle' ? line.x - width / 2 : s.textAnchor === 'end' ? line.x - width : line.x;
      this.push({ shape, bounds: [left, y - s.fontSize, left + width, y + s.fontSize * 0.25], transform: s.transform });
    }
  }

  private textSegments(parts: Array<{ text: string; state: State }>): Array<{ text: string; state: State }> {
    const out: Array<{ text: string; state: State }> = [];
    let length = 0;
    for (const [index, part] of parts.entries()) {
      if (length >= 1000) {
        if (parts.slice(index).some((rest) => rest.text.trim())) this.drop('text:truncated', true);
        break;
      }
      let text = part.text.replace(/\s+/g, ' ');
      if (out.length === 0 || out[out.length - 1].text.endsWith(' ')) text = text.replace(/^ /, '');
      if (!text) continue;
      if (text.length > 1000 - length) {
        text = text.slice(0, 1000 - length);
        this.drop('text:truncated', true);
      }
      length += text.length;
      out.push({ text, state: part.state });
    }
    while (out.length) {
      const last = out[out.length - 1];
      last.text = last.text.replace(/ $/, '');
      if (last.text) break;
      out.pop();
    }
    return out;
  }

  private textRuns(segments: Array<{ text: string; state: State }>): SvgTextRun[] | undefined {
    const runs: SvgTextRun[] = [];
    for (const segment of segments) {
      const fill = this.resolvePaint(segment.state.fill, segment.state).color;
      const last = runs[runs.length - 1];
      if (last && (last.fill === fill || !segment.text.trim())) last.text += segment.text;
      else if (!last && !segment.text.trim()) runs.push({ text: segment.text });
      else if (last && last.fill === undefined) {
        last.text += segment.text;
        last.fill = fill;
      } else runs.push({ text: segment.text, fill });
    }
    if (runs.length > 64) {
      this.drop('text:runs', true);
      return undefined;
    }
    return runs.length > 1 ? runs : undefined;
  }

  private viewBox(attrs: Map<string, string>): string {
    const vb = numberList(attrs.get('viewbox') ?? '');
    if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) return vb.map(num).join(' ');
    const w = parseLength(attrs.get('width')),
      h = parseLength(attrs.get('height'));
    if (typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0) return `0 0 ${num(w)} ${num(h)}`;
    const values = this.emitted.filter((e) => !e.transform && e.bounds).flatMap((e) => e.bounds!);
    const box = boundsOf(values);
    if (box && box[2] > box[0] && box[3] > box[1]) {
      const pad = Math.max(box[2] - box[0], box[3] - box[1]) * 0.02 + 1;
      return [box[0] - pad, box[1] - pad, box[2] - box[0] + pad * 2, box[3] - box[1] + pad * 2].map(num).join(' ');
    }
    return '0 0 300 150';
  }
}

function boundsOf(values: number[]): [number, number, number, number] | undefined {
  if (values.length < 2) return undefined;
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (let i = 0; i + 1 < values.length; i += 2) {
    x0 = Math.min(x0, values[i]);
    x1 = Math.max(x1, values[i]);
    y0 = Math.min(y0, values[i + 1]);
    y1 = Math.max(y1, values[i + 1]);
  }
  return [x0, y0, x1, y1];
}

export type SvgSourceInfo = {
  bytes: number;
  width?: number;
  height?: number;
  viewBox?: string;
};

function openingSvgTag(text: string): { index: number; tag: string } | undefined {
  const start = /<svg\b/i.exec(text);
  if (!start) return undefined;
  const end = text.indexOf('>', start.index);
  return end < 0 ? undefined : { index: start.index, tag: text.slice(start.index, end + 1) };
}

export function svgSourceInfo(source: string): SvgSourceInfo {
  const bytes = utf8ByteLength(source);
  const tag = openingSvgTag(source)?.tag;
  if (!tag) return { bytes };
  const attr = (name: string) => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  const value = (name: string) => {
    const m = attr(name);
    return m ? (m[1] ?? m[2]) : undefined;
  };
  const vb = numberList(value('viewBox') ?? '');
  const viewBox = vb.length === 4 && vb[2] > 0 && vb[3] > 0 ? vb.map(num).join(' ') : undefined;
  const w = parseLength(value('width')),
    h = parseLength(value('height'));
  const ownWidth = typeof w === 'number' && w > 0 ? w : undefined;
  const ownHeight = typeof h === 'number' && h > 0 ? h : undefined;
  const ratio = viewBox ? vb[3] / vb[2] : undefined;
  const rawWidth = ownWidth ?? (ownHeight !== undefined && ratio ? ownHeight / ratio : viewBox ? vb[2] : undefined);
  const rawHeight = ownHeight ?? (ownWidth !== undefined && ratio ? ownWidth * ratio : viewBox ? vb[3] : undefined);
  const width = rawWidth === undefined ? undefined : round(rawWidth);
  const height = rawHeight === undefined ? undefined : round(rawHeight);
  return { bytes, ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}), ...(viewBox ? { viewBox } : {}) };
}

export function svgDataUrl(source: string): string {
  let text = source.replace(/^﻿/, '').trim();
  const open = openingSvgTag(text);
  if (open) {
    let tag = open.tag;
    if (!/\sxmlns\s*=/i.test(tag)) tag = tag.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
    if (/\bxlink:/i.test(text) && !/\sxmlns:xlink\s*=/i.test(tag))
      tag = tag.replace(/^<svg\b/i, '<svg xmlns:xlink="http://www.w3.org/1999/xlink"');
    text = text.slice(0, open.index) + tag + text.slice(open.index + open.tag.length);
  }
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`;
}

export function formatSvgBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
}
