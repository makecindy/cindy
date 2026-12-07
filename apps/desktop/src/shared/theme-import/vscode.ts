import {
  isDarkBackground,
  parseCssColor,
  parseCssColorComposited,
  shade,
  toHex,
  type Rgb,
} from './color';
import type { MarkdownPalette, ThemePalette, ThemeTypeName } from './palette';

function stripBom(input: string): string {
  return input.charCodeAt(0) === 0xFEFF ? input.slice(1) : input;
}

export function stripJsonComments(input: string): string {
  let out = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < input.length; i += 1) {
    const c = input[i];
    const next = input[i + 1];
    if (inLineComment) {
      if (c === '\n') {
        inLineComment = false;
        out += c;
      }
      continue;
    }
    if (inBlockComment) {
      if (c === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += c;
      if (c === '\\') {
        if (next !== undefined) {
          out += next;
          i += 1;
        }
        continue;
      }
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (c === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    out += c;
  }
  return stripTrailingCommas(out);
}

function stripTrailingCommas(input: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < input.length; i += 1) {
    const c = input[i];
    if (inString) {
      out += c;
      if (c === '\\') {
        if (i + 1 < input.length) {
          out += input[i + 1];
          i += 1;
        }
        continue;
      }
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === ',' && isTrailingComma(input, i)) continue;
    out += c;
  }
  return out;
}

function isTrailingComma(input: string, commaIndex: number): boolean {
  for (let j = commaIndex + 1; j < input.length; j += 1) {
    const c = input[j];
    if (c === '}' || c === ']') return true;
    if (!/\s/.test(c)) return false;
  }
  return false;
}

interface VsCodeTokenColor {
  scope?: string | string[];
  settings?: { foreground?: string; fontStyle?: string };
}

interface VsCodeThemeJson {
  name?: string;
  type?: string;
  include?: string;
  colors?: Record<string, unknown>;
  tokenColors?: VsCodeTokenColor[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseVsCodeThemeJson(raw: string): VsCodeThemeJson | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(stripBom(raw)));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const hasColors = isRecord(parsed.colors);
  const hasTokenColors = Array.isArray(parsed.tokenColors);
  if (!hasColors && !hasTokenColors) return null;
  return {
    ...(typeof parsed.name === 'string' ? { name: parsed.name } : {}),
    ...(typeof parsed.type === 'string' ? { type: parsed.type } : {}),
    ...(typeof parsed.include === 'string' ? { include: parsed.include } : {}),
    ...(hasColors ? { colors: parsed.colors as Record<string, unknown> } : {}),
    ...(hasTokenColors ? { tokenColors: parsed.tokenColors as VsCodeTokenColor[] } : {}),
  };
}

function scopeList(scope: string | string[] | undefined): string[] {
  if (Array.isArray(scope)) return scope.flatMap((s) => scopeList(s));
  if (typeof scope !== 'string') return [];
  return scope
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function tokenColorFor(theme: VsCodeThemeJson, wanted: string, over?: Rgb | null): Rgb | null {
  const entries = theme.tokenColors ?? [];
  let prefixHit: Rgb | null = null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const fg = entries[i].settings?.foreground;
    if (typeof fg !== 'string') continue;
    for (const scope of scopeList(entries[i].scope)) {
      if (scope === wanted) {
        const rgb = over ? parseCssColorComposited(fg, over) : parseCssColor(fg);
        if (rgb) return rgb;
      }
      if (!prefixHit && wanted.startsWith(`${scope}.`)) {
        prefixHit = over ? parseCssColorComposited(fg, over) : parseCssColor(fg);
      }
    }
  }
  return prefixHit;
}

export interface VsCodeExtraction {
  palette: ThemePalette;
  type: ThemeTypeName;
  name: string;
  markdown: MarkdownPalette;
  derivedRoles: string[];
  resolvedRoles: number;
  unresolved: string[];
}

export function extractVsCodePalette(
  theme: VsCodeThemeJson,
  fallbackName: string,
): VsCodeExtraction | null {
  const colors = theme.colors ?? {};
  const unresolved: string[] = [];
  const derivedRoles: string[] = [];
  let resolvedRoles = 0;

  const pickColor = (keys: string[], compositeBg?: Rgb | null): Rgb | null => {
    for (const key of keys) {
      const raw = colors[key];
      if (typeof raw !== 'string') continue;
      const rgb = compositeBg
        ? parseCssColorComposited(raw, compositeBg)
        : parseCssColor(raw);
      if (rgb) return rgb;
      unresolved.push(key);
    }
    return null;
  };

  const role = (name: string, keys: string[], derive: () => Rgb, compositeBg?: Rgb | null): Rgb => {
    const hit = pickColor(keys, compositeBg);
    if (hit) {
      resolvedRoles += 1;
      return hit;
    }
    derivedRoles.push(name);
    return derive();
  };

  const surfaceHit = pickColor(['editor.background', 'editorPane.background']);
  if (!surfaceHit) {
    return null;
  }
  resolvedRoles += 1;
  const surface = surfaceHit;

  const declaredType = theme.type?.toLowerCase();
  const type: ThemeTypeName = declaredType === 'light' || declaredType === 'dark'
    ? declaredType
    : isDarkBackground(surface)
      ? 'dark'
      : 'light';
  const dark = type === 'dark';
  const step = (base: Rgb, amount: number): Rgb => shade(base, dark ? amount : -amount);

  const elevated = role(
    'elevated',
    ['sideBar.background', 'editorWidget.background', 'panel.background', 'activityBar.background'],
    () => step(surface, 0.05),
  );
  const hover = role(
    'hover',
    ['list.hoverBackground', 'toolbar.hoverBackground', 'menu.selectionBackground'],
    () => step(surface, 0.08),
    surfaceHit,
  );
  const chip = role(
    'chip',
    ['list.activeSelectionBackground', 'editorGroupHeader.tabsBackground', 'badge.background'],
    () => step(hover, 0.04),
    surfaceHit,
  );
  const border = role(
    'border',
    ['panel.border', 'editorGroup.border', 'input.border', 'contrastBorder', 'widget.border'],
    () => step(surface, 0.2),
    surfaceHit,
  );

  const textPrimary = role(
    'textPrimary',
    ['editor.foreground', 'foreground'],
    () => (dark ? { r: 212, g: 212, b: 212 } : { r: 38, g: 38, b: 38 }),
    surfaceHit,
  );
  const commentColor = tokenColorFor(theme, 'comment', surfaceHit);
  if (commentColor) resolvedRoles += 1;
  const textSecondary = commentColor ?? role(
    'textSecondary',
    ['descriptionForeground', 'editorCodeLens.foreground'],
    () => shade(textPrimary, dark ? -0.28 : 0.28),
    surfaceHit,
  );
  const textDisabled = role(
    'textDisabled',
    ['editorLineNumber.foreground', 'editorWhitespace.foreground'],
    () => shade(textSecondary, dark ? -0.35 : 0.35),
    surfaceHit,
  );
  const textTertiary = role(
    'textTertiary',
    ['editorHint.foreground', 'breadcrumb.foreground'],
    () => shade(textSecondary, dark ? -0.16 : 0.16),
  );

  const accentPrimary = role(
    'accentPrimary',
    [
      'button.background',
      'focusBorder',
      'textLink.foreground',
      'activityBarBadge.background',
      'progressBar.background',
      'statusBarItem.remoteBackground',
    ],
    () => textPrimary,
  );
  const accentSoft = shade(accentPrimary, dark ? 0.22 : -0.28);
  derivedRoles.push('accentSoft');
  const accentDeep = shade(accentPrimary, dark ? -0.22 : -0.28);
  derivedRoles.push('accentDeep');
  const elevatedSoft = dark ? elevated : step(elevated, 0.08);
  derivedRoles.push('elevatedSoft');

  const headingColor = tokenColorFor(theme, 'markup.heading', surfaceHit);
  const boldColor = tokenColorFor(theme, 'markup.bold', surfaceHit);
  const markdown: MarkdownPalette = {
    ...(headingColor ? { headings: Array.from({ length: 6 }, () => headingColor) } : {}),
    ...(boldColor ? { strong: boldColor } : {}),
  };

  if (theme.include) {
    unresolved.push(`include:${theme.include}`);
  }

  return {
    palette: {
      surface,
      elevated,
      elevatedSoft,
      hover,
      chip,
      border,
      textPrimary,
      textSecondary,
      textTertiary,
      textDisabled,
      accentPrimary,
      accentSoft,
      accentDeep,
    },
    type,
    name: theme.name?.trim() || fallbackName,
    markdown,
    derivedRoles,
    resolvedRoles,
    unresolved,
  };
}

export function paletteToHex(palette: ThemePalette): Record<string, string> {
  return Object.fromEntries(
    Object.entries(palette).map(([k, v]) => [k, toHex(v as Rgb)]),
  );
}
