export interface Rgb {
  r: number;
  g: number;
  b: number;
}

const HEX_RE = /^#?([0-9a-f]{3,8})$/i;

function clamp255(value: number): number {
  return Math.min(255, Math.max(0, Math.round(value)));
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function expandHexFull(body: string): { rgb6: string; alpha: number } | null {
  if (body.length === 3 || body.length === 4) {
    const rgb = body.slice(0, 3).split('').map((c) => c + c).join('');
    const a = body.length === 4
      ? Number.parseInt(body[3] + body[3], 16) / 255
      : 1;
    return { rgb6: rgb, alpha: a };
  }
  if (body.length === 6) return { rgb6: body, alpha: 1 };
  if (body.length === 8) {
    return { rgb6: body.slice(0, 6), alpha: Number.parseInt(body.slice(6), 16) / 255 };
  }
  return null;
}

function expandHex(body: string): string | null {
  const result = expandHexFull(body);
  return result ? result.rgb6 : null;
}

function parseHex(raw: string): Rgb | null {
  const m = HEX_RE.exec(raw.trim());
  if (!m) return null;
  const body = expandHex(m[1]);
  if (!body) return null;
  const n = Number.parseInt(body, 16);
  if (!Number.isFinite(n)) return null;
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function hslToRgb(h: number, s: number, l: number): Rgb {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hp < 1) [r1, g1, b1] = [c, x, 0];
  else if (hp < 2) [r1, g1, b1] = [x, c, 0];
  else if (hp < 3) [r1, g1, b1] = [0, c, x];
  else if (hp < 4) [r1, g1, b1] = [0, x, c];
  else if (hp < 5) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  const m = l - c / 2;
  return {
    r: clamp255((r1 + m) * 255),
    g: clamp255((g1 + m) * 255),
    b: clamp255((b1 + m) * 255),
  };
}

interface NumericComponent {
  value: number;
  percent: boolean;
  unit?: string;
}

const ANGLE_UNIT_RE = /^([+-]?\d*\.?\d+)(deg|rad|grad|turn)?$/i;

function parseAngleComponent(raw: string): NumericComponent {
  const m = ANGLE_UNIT_RE.exec(raw);
  if (!m) return { value: Number.parseFloat(raw), percent: false };
  return { value: Number.parseFloat(m[1]), percent: false, unit: m[2]?.toLowerCase() };
}

function angleToDegrees(comp: NumericComponent): number {
  switch (comp.unit) {
    case 'rad': return (comp.value * 180) / Math.PI;
    case 'grad': return (comp.value * 360) / 400;
    case 'turn': return comp.value * 360;
    default: return comp.value;
  }
}

function parseNumberList(body: string): NumericComponent[] | null {
  const parts = body
    .split(/[,/\s]+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length < 3) return null;
  return parts.slice(0, 4).map((p) => (
    p.endsWith('%')
      ? { value: Number.parseFloat(p.slice(0, -1)), percent: true }
      : { value: Number.parseFloat(p), percent: false, unit: ANGLE_UNIT_RE.exec(p)?.[2]?.toLowerCase() }
  ));
}

function parseFunctional(raw: string): Rgb | null {
  const m = /^(rgba?|hsla?)\(([^)]*)\)$/i.exec(raw.trim());
  if (!m) return null;
  const fn = m[1].toLowerCase();
  const nums = parseNumberList(m[2]);
  if (!nums || nums.some((n) => !Number.isFinite(n.value))) return null;
  if (fn.startsWith('rgb')) {
    const channel = ({ value, percent }: NumericComponent): number =>
      clamp255(percent ? (value * 255) / 100 : value);
    return { r: channel(nums[0]), g: channel(nums[1]), b: channel(nums[2]) };
  }
  return hslToRgb(
    angleToDegrees(nums[0]),
    clamp01(nums[1].value / 100),
    clamp01(nums[2].value / 100),
  );
}

export function parseCssColor(raw: string | undefined | null): Rgb | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length === 0) return null;
  return parseHex(value) ?? parseFunctional(value);
}

export function compositeOver(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  const a = clamp01(alpha);
  return {
    r: clamp255(fg.r * a + bg.r * (1 - a)),
    g: clamp255(fg.g * a + bg.g * (1 - a)),
    b: clamp255(fg.b * a + bg.b * (1 - a)),
  };
}

export function parseCssColorComposited(
  raw: string | undefined | null,
  over: Rgb | null,
): Rgb | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length === 0) return null;
  const hexMatch = HEX_RE.exec(value);
  if (hexMatch) {
    const full = expandHexFull(hexMatch[1]);
    if (!full) return null;
    const n = Number.parseInt(full.rgb6, 16);
    if (!Number.isFinite(n)) return null;
    const rgb = { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
    if (full.alpha < 1 && over) return compositeOver(rgb, full.alpha, over);
    return rgb;
  }
  const fnMatch = /^(rgba?|hsla?)\(([^)]*)\)$/i.exec(value);
  if (!fnMatch) return null;
  const fn = fnMatch[1].toLowerCase();
  const nums = parseNumberList(fnMatch[2]);
  if (!nums || nums.some((n) => !Number.isFinite(n.value))) return null;
  let rgb: Rgb;
  if (fn.startsWith('rgb')) {
    const channel = ({ value: v, percent }: NumericComponent): number =>
      clamp255(percent ? (v * 255) / 100 : v);
    rgb = { r: channel(nums[0]), g: channel(nums[1]), b: channel(nums[2]) };
  } else {
    rgb = hslToRgb(
      angleToDegrees(nums[0]),
      clamp01(nums[1].value / 100),
      clamp01(nums[2].value / 100),
    );
  }
  const alpha = nums[3] !== undefined
    ? clamp01(nums[3].percent ? nums[3].value / 100 : nums[3].value)
    : 1;
  if (alpha < 1 && over) return compositeOver(rgb, alpha, over);
  return rgb;
}

export function toHex({ r, g, b }: Rgb): string {
  const hex = ((clamp255(r) << 16) | (clamp255(g) << 8) | clamp255(b))
    .toString(16)
    .padStart(6, '0');
  return `#${hex}`;
}

export function toHslTriplet({ r, g, b }: Rgb): string {
  const rn = clamp255(r) / 255;
  const gn = clamp255(g) / 255;
  const bn = clamp255(b) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const d = max - min;
  let h = 0;
  let s = 0;
  if (d > 0) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
    else if (max === gn) h = ((bn - rn) / d + 2) * 60;
    else h = ((rn - gn) / d + 4) * 60;
  }
  return `${Math.round(h)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%`;
}

export function toRgbaString({ r, g, b }: Rgb, alpha: number): string {
  return `rgba(${clamp255(r)}, ${clamp255(g)}, ${clamp255(b)}, ${alpha})`;
}

export function relativeLuminance({ r, g, b }: Rgb): number {
  const channel = (v: number): number => {
    const n = clamp255(v) / 255;
    return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

export function isDarkBackground(rgb: Rgb): boolean {
  return relativeLuminance(rgb) < 0.2;
}

export function shade(rgb: Rgb, amount: number): Rgb {
  const target = amount >= 0 ? 255 : 0;
  const t = Math.abs(clamp01(Math.abs(amount)));
  return {
    r: clamp255(rgb.r + (target - rgb.r) * t),
    g: clamp255(rgb.g + (target - rgb.g) * t),
    b: clamp255(rgb.b + (target - rgb.b) * t),
  };
}

export function mix(a: Rgb, b: Rgb, t: number): Rgb {
  const k = clamp01(t);
  return {
    r: clamp255(a.r + (b.r - a.r) * k),
    g: clamp255(a.g + (b.g - a.g) * k),
    b: clamp255(a.b + (b.b - a.b) * k),
  };
}
