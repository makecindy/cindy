import { parsePluginAppearancePatch, PLUGIN_APPEARANCE_LIMITS, type PluginAppearancePatch, type PluginAppearanceFont } from '@cindy/plugin-protocol/appearance';

export interface SidebarTypography {
  projectWeight?: number;
  sessionWeight?: number;
}

export interface AppearanceDefinition extends Omit<PluginAppearancePatch, 'theme'> {
  terminalFont?: Omit<PluginAppearanceFont, 'weight' | 'style'>;
  sidebar?: SidebarTypography;
  density?: number;
  motion?: number;
}

export interface AppearanceResourceDefinition {
  id: string;
  kind: 'font' | 'image' | 'video';
  path: string;
}

export interface ThemeSelection {
  mode: 'system' | 'light' | 'dark';
  familyId: string;
}

export function parseThemeSelection(raw: unknown): ThemeSelection | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(key => !['mode', 'familyId'].includes(key)) ||
      !['system', 'light', 'dark'].includes(String(value.mode)) || typeof value.familyId !== 'string' ||
      !value.familyId.trim() || value.familyId.length > 512) return null;
  return { mode: value.mode as ThemeSelection['mode'], familyId: value.familyId };
}

export interface ThemeFontResource {
  source: { themeId: string; packageSha256: string };
  reference: string;
  hash: string;
  family: string;
}

export function parseSidebarTypography(raw: unknown): SidebarTypography | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const keys = Object.keys(value);
  if (!keys.length || keys.some(key => key !== 'projectWeight' && key !== 'sessionWeight')) return null;
  const [minWeight, maxWeight] = PLUGIN_APPEARANCE_LIMITS.weight;
  const result: SidebarTypography = {};
  for (const key of ['projectWeight', 'sessionWeight'] as const) {
    const weight = value[key];
    if (weight === undefined) continue;
    if (typeof weight !== 'number' || !Number.isFinite(weight) || !Number.isInteger(weight) || weight < minWeight || weight > maxWeight) return null;
    result[key] = weight;
  }
  return result;
}

export function parseAppearanceDefinition(raw: unknown): AppearanceDefinition | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { terminalFont, sidebar, density, motion, ...fixed } = raw as Record<string, unknown>;
  const parsed = Object.keys(fixed).length ? parsePluginAppearancePatch(fixed) : {};
  if (!parsed || 'theme' in parsed) return null;
  const terminal = terminalFont === undefined ? undefined : parsePluginAppearancePatch({ codeFont: terminalFont })?.codeFont;
  if (terminalFont !== undefined && (!terminal || terminal.weight !== undefined || terminal.style !== undefined)) return null;
  const parsedSidebar = sidebar === undefined ? undefined : parseSidebarTypography(sidebar);
  if (sidebar !== undefined && !parsedSidebar) return null;
  if (density !== undefined && (typeof density !== 'number' || !Number.isFinite(density) || density < 0.75 || density > 1.25)) return null;
  if (motion !== undefined && (typeof motion !== 'number' || !Number.isFinite(motion) || motion < 0 || motion > 2)) return null;
  const result: AppearanceDefinition = { ...parsed, ...(terminal ? { terminalFont: terminal } : {}),
    ...(parsedSidebar ? { sidebar: parsedSidebar } : {}),
    ...(density !== undefined ? { density: density as number } : {}), ...(motion !== undefined ? { motion: motion as number } : {}) };
  for (const { reference } of appearanceResourceReferences(result)) {
    if (!/^asset:[a-zA-Z0-9_-]{1,64}$/.test(reference)) return null;
  }
  return result;
}

export function appearanceResourceReferences(value: AppearanceDefinition): Array<{
  reference: string;
  kind: AppearanceResourceDefinition['kind'] | 'wallpaper';
}> {
  const refs: ReturnType<typeof appearanceResourceReferences> = [];
  for (const role of ['uiFont', 'codeFont', 'bodyFont', 'terminalFont'] as const) {
    if (value[role]?.resource) refs.push({ reference: value[role]!.resource!, kind: 'font' });
  }
  if (value.wallpaper?.resource) refs.push({ reference: value.wallpaper.resource, kind: 'wallpaper' });
  if (value.wallpaper?.fallbackResource) refs.push({ reference: value.wallpaper.fallbackResource, kind: 'image' });
  return refs;
}
