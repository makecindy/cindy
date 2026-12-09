import { buildThemeColorsFromPalette } from './palette';
import { UnsupportedThemePaletteError } from './errors';
import { stripProtectedTokens } from './protected-tokens';
import type {
  ConvertedTheme,
  ThemeConversionResult,
  ThemeImportSource,
} from './types';
import { collectObsidianVars, extractObsidianPalette } from './obsidian';
import { extractVsCodePalette, parseVsCodeThemeJson } from './vscode';

export type { ConvertedTheme, ThemeConversionResult } from './types';
export { UnsupportedThemePaletteError };
export { TEMPLATE_TOKEN_IDS, buildThemeColorsFromPalette } from './palette';
export { isProtectedToken, stripProtectedTokens } from './protected-tokens';

export const PALETTE_ROLE_COUNT = 13;

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

const MAX_SLUG_LENGTH = 200;

function toSlug(name: string): string {
  let slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length === 0) return 'imported-theme';
  if (WINDOWS_RESERVED_RE.test(slug)) slug = `theme-${slug}`;
  if (slug.length > MAX_SLUG_LENGTH) {
    slug = slug.slice(0, MAX_SLUG_LENGTH).replace(/-+$/, '');
  }
  return slug;
}

export function themeFamilyId(name: string): string {
  return toSlug(name);
}

export function convertVsCodeTheme(
  raw: string,
  fallbackName: string,
): ThemeConversionResult | null {
  const parsed = parseVsCodeThemeJson(raw);
  if (!parsed) return null;
  const extracted = extractVsCodePalette(parsed, fallbackName);
  if (!extracted) {
    if (parsed.include) {
      return {
        themes: [],
        report: {
          source: 'vscode',
          resolvedRoles: 0,
          derivedRoles: [],
          unresolved: [`include:${parsed.include}`],
          skippedProtected: 0,
        },
      };
    }
    return null;
  }
  const built = buildThemeColorsFromPalette(
    extracted.palette,
    extracted.type,
    extracted.markdown,
  );
  const { colors, skipped } = stripProtectedTokens(built);
  return {
    themes: [{ name: extracted.name, type: extracted.type, colors }],
    report: {
      source: 'vscode',
      resolvedRoles: extracted.resolvedRoles,
      derivedRoles: extracted.derivedRoles,
      unresolved: extracted.unresolved,
      skippedProtected: skipped.length,
    },
  };
}

export function convertObsidianTheme(
  css: string,
  name: string,
): ThemeConversionResult | null {
  const modes = collectObsidianVars(css);
  if (modes.length === 0) return null;

  const themes: ConvertedTheme[] = [];
  const derivedRoles: string[] = [];
  const unresolved: string[] = [];
  const skippedIds = new Set<string>();
  let resolvedRoles = 0;

  for (const mode of modes) {
    const extracted = extractObsidianPalette(mode);
    if (!extracted) {
      unresolved.push(`mode:${mode.type}`);
      continue;
    }
    let built: Record<string, string>;
    try {
      built = buildThemeColorsFromPalette(
        extracted.palette,
        extracted.type,
        extracted.markdown,
      );
    } catch (error) {
      if (!(error instanceof UnsupportedThemePaletteError)) throw error;
      unresolved.push(`mode:${mode.type}`);
      continue;
    }
    const { colors, skipped } = stripProtectedTokens(built);
    themes.push({ name, type: extracted.type, colors });
    resolvedRoles = Math.max(resolvedRoles, extracted.resolvedRoles);
    for (const id of skipped) skippedIds.add(id);
    for (const role of extracted.derivedRoles) {
      if (!derivedRoles.includes(role)) derivedRoles.push(role);
    }
    for (const item of extracted.unresolved) {
      if (!unresolved.includes(item)) unresolved.push(item);
    }
  }

  if (themes.length === 0) return null;
  return {
    themes,
    report: {
      source: 'obsidian',
      resolvedRoles,
      derivedRoles,
      unresolved,
      skippedProtected: skippedIds.size,
    },
  };
}

export function detectImportSource(fileName: string): ThemeImportSource | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.css')) return 'obsidian';
  if (lower.endsWith('.json') || lower.endsWith('.jsonc')) return 'vscode';
  return null;
}
