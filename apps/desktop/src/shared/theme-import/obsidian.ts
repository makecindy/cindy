import { isDarkBackground, parseCssColor, parseCssColorComposited, shade, type Rgb } from './color';
import type { MarkdownPalette, ThemePalette, ThemeTypeName } from './palette';

type VarMap = Map<string, string>;

interface CssRule {
  selector: string;
  body: string;
}

export function stripCssComments(source: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    if (quote !== null) {
      out += c;
      if (c === '\\') {
        if (i + 1 < source.length) {
          out += source[i + 1];
          i += 1;
        }
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      out += c;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 1;
      continue;
    }
    out += c;
  }
  return out;
}

const MAX_AT_RULE_DEPTH = 8;

export function collectCssRules(source: string): CssRule[] {
  return scanCssRules(stripCssComments(source), 0);
}

function findBlockEnd(source: string, openIndex: number): number {
  let depth = 1;
  let quote: string | null = null;
  let j = openIndex + 1;
  while (j < source.length && depth > 0) {
    const c = source[j];
    if (quote !== null) {
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (c === quote) quote = null;
      j += 1;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '{') depth += 1;
    else if (c === '}') depth -= 1;
    j += 1;
  }
  return j;
}

const SKIP_AT_RULE_RE = /^@(supports|font-face|keyframes|counter-style|page)\b/i;
const PRINT_MEDIA_RE = /^@media\b[^{]*\bprint\b/i;
const VIEWPORT_MEDIA_RE = /^@media\b[^{]*\b(max-width|max-height)\b/i;

function shouldRecurseAtRule(selector: string): boolean {
  if (SKIP_AT_RULE_RE.test(selector)) return false;
  if (PRINT_MEDIA_RE.test(selector)) return false;
  if (VIEWPORT_MEDIA_RE.test(selector)) return false;
  return true;
}

const NESTED_THEME_SELECTOR_RE = /(?:^|[,\s])&\s*\.theme-(dark|light)/i;

function scanCssRules(source: string, depth: number): CssRule[] {
  if (depth >= MAX_AT_RULE_DEPTH) return [];
  const rules: CssRule[] = [];
  let selectorStart = 0;
  let i = 0;
  let quote: string | null = null;
  while (i < source.length) {
    const ch = source[i];
    if (quote !== null) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === ';') {
      const pending = source.slice(selectorStart, i).trim();
      if (pending.startsWith('@')) {
        i += 1;
        selectorStart = i;
        continue;
      }
      i += 1;
      selectorStart = i;
      continue;
    }
    if (ch === '{') {
      const selector = source.slice(selectorStart, i).trim();
      const j = findBlockEnd(source, i);
      const body = source.slice(i + 1, Math.max(i + 1, j - 1));
      if (selector.startsWith('@')) {
        if (shouldRecurseAtRule(selector)) {
          rules.push(...scanCssRules(body, depth + 1));
        }
      } else if (selector.length > 0) {
        rules.push({ selector, body });
        const nested = scanCssRules(body, depth + 1);
        for (const child of nested) {
          if (!NESTED_THEME_SELECTOR_RE.test(child.selector)) continue;
          const parentParts = selector.split(',').map((p) => p.trim()).filter(Boolean);
          const childParts = child.selector.split(',').map((p) => p.trim()).filter(Boolean);
          const expanded = childParts.flatMap((cp) =>
            parentParts.map((pp) => cp.replace(/&/g, pp)),
          );
          const resolved = expanded.join(', ');
          if (selectorMode(resolved) !== null) {
            rules.push({ selector: resolved, body: child.body });
          }
        }
      }
      i = j;
      selectorStart = i;
      continue;
    }
    if (ch === '}') {
      i += 1;
      selectorStart = i;
      continue;
    }
    i += 1;
  }
  return rules;
}

function collectCustomProps(body: string, into: VarMap, locked?: Set<string>): void {
  const flat = stripNestedBlocks(body);
  for (const m of flat.matchAll(/(--[A-Za-z0-9_-]+)\s*:\s*([^;]+)(?:;|$)/g)) {
    const name = m[1].trim();
    const rawValue = m[2].trim();
    const isImportant = /!important\s*$/i.test(rawValue);
    const value = rawValue.replace(/!important/gi, '').trim();
    if (value.length === 0) continue;
    if (locked?.has(name) && !isImportant) continue;
    into.set(name, value);
    if (isImportant) locked?.add(name);
  }
}

function stripNestedBlocks(body: string): string {
  let out = '';
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (quote !== null) {
      if (c === '\\') {
        if (depth === 0) out += c + (body[i + 1] ?? '');
        i += 1;
        continue;
      }
      if (c === quote) quote = null;
      if (depth === 0) out += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      if (depth === 0) out += c;
      continue;
    }
    if (c === '{') { depth += 1; continue; }
    if (c === '}') { if (depth > 0) depth -= 1; continue; }
    if (depth === 0) out += c;
  }
  return out;
}

const MAX_VAR_DEPTH = 8;
const MAX_EXPANDED_LENGTH = 100_000;

export function resolveVarValue(
  raw: string,
  vars: VarMap,
  depth = 0,
): string {
  if (depth >= MAX_VAR_DEPTH || !raw.includes('var(')) return raw;
  if (raw.length > MAX_EXPANDED_LENGTH) return raw;
  let changed = false;
  let budget = MAX_EXPANDED_LENGTH;
  const replaced = raw.replace(
    /var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,([^()]*(?:\([^()]*\)[^()]*)*))?\)/g,
    (_all, name: string, fallback: string | undefined) => {
      if (budget <= 0) return _all;
      const hit = vars.get(name);
      if (hit !== undefined) {
        budget -= hit.length;
        changed = true;
        return hit;
      }
      if (fallback !== undefined) {
        budget -= fallback.length;
        changed = true;
        return fallback.trim();
      }
      return _all;
    },
  );
  if (!changed || replaced.length > MAX_EXPANDED_LENGTH) return replaced;
  return resolveVarValue(replaced, vars, depth + 1);
}

export interface ObsidianExtraction {
  palette: ThemePalette;
  type: ThemeTypeName;
  markdown: MarkdownPalette;
  derivedRoles: string[];
  resolvedRoles: number;
  unresolved: string[];
}

interface ModeVars {
  type: ThemeTypeName;
  vars: VarMap;
}

function selectorMode(selector: string): ThemeTypeName | 'base' | null {
  const parts = selector.split(',').map((p) => p.toLowerCase().trim()).filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  let hasDark = false;
  let hasLight = false;
  let hasBase = false;
  for (const s of parts) {
    if (/^(body|html|:root|\*)?\s*\.theme-(dark|light)\s*$/.test(s)) {
      if (s.includes('.theme-dark')) hasDark = true;
      if (s.includes('.theme-light')) hasLight = true;
    } else if (/^(:root|html|body|\*)$/.test(s)) {
      hasBase = true;
    }
  }
  if (hasDark && hasLight) return 'base';
  if ((hasDark || hasLight) && hasBase) return 'base';
  if (hasDark) return 'dark';
  if (hasLight) return 'light';
  if (hasBase || (parts.length === 1 && /^(:root|html|body|\*)$/.test(parts[0]))) return 'base';
  return null;
}

export function collectObsidianVars(source: string): ModeVars[] {
  const base: VarMap = new Map();
  const dark: VarMap = new Map();
  const light: VarMap = new Map();
  const baseLocked = new Set<string>();
  const darkLocked = new Set<string>();
  const lightLocked = new Set<string>();
  for (const rule of collectCssRules(source)) {
    const mode = selectorMode(rule.selector);
    if (mode === null) continue;
    if (mode === 'base') {
      collectCustomProps(rule.body, base, baseLocked);
      continue;
    }
    collectCustomProps(
      rule.body,
      mode === 'dark' ? dark : light,
      mode === 'dark' ? darkLocked : lightLocked,
    );
  }
  const out: ModeVars[] = [];
  const merge = (mode: VarMap, modeLocked: Set<string>): VarMap => {
    const merged = new Map([...base, ...mode]);
    for (const name of baseLocked) {
      if (modeLocked.has(name)) continue;
      const baseVal = base.get(name);
      if (baseVal !== undefined) merged.set(name, baseVal);
    }
    return merged;
  };
  if (dark.size > 0) out.push({ type: 'dark', vars: merge(dark, darkLocked) });
  if (light.size > 0) out.push({ type: 'light', vars: merge(light, lightLocked) });
  if (out.length === 0 && base.size > 0) {
    const bg = readColor(base, ['--background-primary', '--color-base-00']);
    out.push({
      type: bg && isDarkBackground(bg) ? 'dark' : 'light',
      vars: base,
    });
  }
  if (out.length === 1 && base.size > 0) {
    const existing = out[0].type;
    const bg = readColor(base, ['--background-primary', '--color-base-00']);
    const baseType: ThemeTypeName = bg && isDarkBackground(bg) ? 'dark' : 'light';
    if (baseType !== existing) {
      out.push({ type: baseType, vars: base });
    }
  }
  return out;
}

function readColor(vars: VarMap, names: string[], unresolved?: string[], compositeBg?: Rgb | null): Rgb | null {
  for (const name of names) {
    const raw = vars.get(name);
    if (raw === undefined) continue;
    const resolved = resolveVarValue(raw, vars);
    const rgb = compositeBg
      ? parseCssColorComposited(resolved, compositeBg)
      : parseCssColor(resolved);
    if (rgb) return rgb;
    unresolved?.push(name);
  }
  return null;
}

export function extractObsidianPalette({ type, vars }: ModeVars): ObsidianExtraction | null {
  const unresolved: string[] = [];
  const derivedRoles: string[] = [];
  let resolvedRoles = 0;

  const role = (name: string, names: string[], derive: () => Rgb, compositeBg?: Rgb | null): Rgb => {
    const hit = readColor(vars, names, unresolved, compositeBg);
    if (hit) {
      resolvedRoles += 1;
      return hit;
    }
    derivedRoles.push(name);
    return derive();
  };

  const surface = readColor(vars, ['--background-primary', '--color-base-00'], unresolved);
  if (!surface) return null;
  resolvedRoles += 1;

  const dark = type === 'dark';
  const step = (base: Rgb, amount: number): Rgb => shade(base, dark ? amount : -amount);

  const elevated = role(
    'elevated',
    ['--background-secondary', '--background-primary-alt', '--color-base-10'],
    () => step(surface, 0.05),
    surface,
  );
  const hover = (() => {
    const hit = readColor(vars, ['--background-modifier-hover', '--color-base-20'], unresolved, surface);
    if (hit) { resolvedRoles += 1; return hit; }
    derivedRoles.push('hover');
    return step(surface, 0.08);
  })();
  const chip = (() => {
    const hit = readColor(vars, ['--background-secondary-alt', '--background-modifier-active-hover', '--color-base-25'], unresolved, surface);
    if (hit) { resolvedRoles += 1; return hit; }
    derivedRoles.push('chip');
    return step(hover, 0.04);
  })();
  const border = (() => {
    const hit = readColor(vars, ['--background-modifier-border', '--divider-color', '--color-base-30'], unresolved, surface);
    if (hit) { resolvedRoles += 1; return hit; }
    derivedRoles.push('border');
    return step(surface, 0.2);
  })();

  const textPrimary = (() => {
    const hit = readColor(vars, ['--text-normal', '--color-base-100'], unresolved, surface);
    if (hit) { resolvedRoles += 1; return hit; }
    derivedRoles.push('textPrimary');
    return dark ? { r: 212, g: 212, b: 212 } : { r: 38, g: 38, b: 38 };
  })();
  const textSecondary = (() => {
    const hit = readColor(vars, ['--text-muted', '--color-base-70'], unresolved, surface);
    if (hit) { resolvedRoles += 1; return hit; }
    derivedRoles.push('textSecondary');
    return shade(textPrimary, dark ? -0.28 : 0.28);
  })();
  const textTertiary = (() => {
    const hit = readColor(vars, ['--text-faint', '--color-base-50'], unresolved, surface);
    if (hit) { resolvedRoles += 1; return hit; }
    derivedRoles.push('textTertiary');
    return shade(textSecondary, dark ? -0.16 : 0.16);
  })();
  const textDisabled = role(
    'textDisabled',
    ['--color-base-40'],
    () => shade(textTertiary, dark ? -0.25 : 0.25),
  );

  const accentPrimary = role(
    'accentPrimary',
    ['--interactive-accent', '--color-accent', '--text-accent'],
    () => textPrimary,
  );
  const accentSoftHit = readColor(vars, ['--text-accent-hover', '--color-accent-2']);
  const accentSoft = accentSoftHit ?? shade(accentPrimary, dark ? 0.22 : -0.28);
  if (accentSoftHit) resolvedRoles += 1;
  else derivedRoles.push('accentSoft');
  const accentDeepHit = readColor(vars, ['--interactive-accent-hover', '--color-accent-1']);
  const accentDeep = accentDeepHit ?? shade(accentPrimary, dark ? -0.22 : -0.28);
  if (accentDeepHit) resolvedRoles += 1;
  else derivedRoles.push('accentDeep');
  const elevatedSoft = dark ? elevated : step(elevated, 0.08);
  derivedRoles.push('elevatedSoft');

  const headings = ['--h1-color', '--h2-color', '--h3-color', '--h4-color', '--h5-color', '--h6-color']
    .map((name) => readColor(vars, [name], unresolved));
  const strong = readColor(vars, ['--bold-color', '--text-bold'], unresolved);
  const markdown: MarkdownPalette = {
    ...(headings.some(Boolean) ? { headings } : {}),
    ...(strong ? { strong } : {}),
  };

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
    markdown,
    derivedRoles,
    resolvedRoles,
    unresolved,
  };
}
