import { atomOneLight } from './builtin/atom-one-light';
import { defaultDark } from './builtin/default-dark';
import { defaultLight } from './builtin/default-light';
import { eclipse } from './builtin/eclipse';
import { githubDark } from './builtin/github-dark';
import { materialOceanHC } from './builtin/material-ocean-hc';
import { monokaiPro } from './builtin/monokai-pro';
import { oneDarkPro } from './builtin/one-dark-pro';
import { solarizedLight } from './builtin/solarized-light';
import { cindyDark } from './builtin/cindy-dark';
import { cindyLight } from './builtin/cindy-light';
import { LOCAL_THEME_SUFFIX } from '../../shared/local-themes';
import { getLocalThemes } from './local-themes';
import type { Theme, ThemeType } from './types';

export interface ThemeFamily {
  id: string;
  name: string;
  light: Theme | null;
  dark: Theme | null;
}

export const DEFAULT_FAMILY_ID = 'cindy';

const BUILTIN_FAMILIES: ThemeFamily[] = [
  {
    id: 'cindy',
    name: 'Cindy',
    light: cindyLight,
    dark: cindyDark,
  },
  { id: 'default', name: 'Classic', light: defaultLight, dark: defaultDark },
  { id: 'atom-one', name: 'Atom One', light: atomOneLight, dark: oneDarkPro },
  { id: 'solarized-light', name: 'Solarized Light', light: solarizedLight, dark: null },
  { id: 'eclipse', name: 'Eclipse', light: null, dark: eclipse },
  { id: 'monokai-pro', name: 'Monokai Pro', light: null, dark: monokaiPro },
  { id: 'github', name: 'GitHub', light: null, dark: githubDark },
  {
    id: 'material-ocean-hc',
    name: 'Material Ocean High Contrast',
    light: null,
    dark: materialOceanHC,
  },
];

function buildLocalFamilies(): ThemeFamily[] {
  const families: ThemeFamily[] = [];
  const byKey = new Map<string, ThemeFamily>();
  for (const theme of getLocalThemes()) {
    const key = theme.family ? `${theme.family}${LOCAL_THEME_SUFFIX}` : theme.id;
    const existing = byKey.get(key);
    if (existing) {
      if (theme.type === 'light') existing.light ??= theme;
      else existing.dark ??= theme;
      continue;
    }
    const family: ThemeFamily = {
      id: key,
      name: theme.name,
      light: theme.type === 'light' ? theme : null,
      dark: theme.type === 'dark' ? theme : null,
    };
    byKey.set(key, family);
    families.push(family);
  }
  return families;
}

export function getThemeFamilies(): ThemeFamily[] {
  return [...BUILTIN_FAMILIES, ...buildLocalFamilies()];
}

export function getFamily(id: string): ThemeFamily {
  const family = getThemeFamilies().find((entry) => entry.id === id) ?? null;
  if (!family) {
    throw new Error(`Unknown theme family '${id}'.`);
  }
  return family;
}

export function tryGetFamily(id: string | null | undefined): ThemeFamily | null {
  if (!id) return null;
  return getThemeFamilies().find((family) => family.id === id) ?? null;
}

export function findFamilyByThemeId(themeId: string | null | undefined): ThemeFamily | null {
  if (!themeId) return null;
  return getThemeFamilies().find((family) =>
    family.light?.id === themeId || family.dark?.id === themeId) ?? null;
}

export interface ResolvedFamilyVariant {
  theme: Theme;
  fallback: boolean;
  requestedType: ThemeType;
}

export function resolveFamilyVariant(
  familyId: string,
  requestedType: ThemeType,
): ResolvedFamilyVariant {
  const family = getFamily(familyId);
  const preferred = family[requestedType];
  if (preferred) {
    return { theme: preferred, fallback: false, requestedType };
  }
  const other: ThemeType = requestedType === 'light' ? 'dark' : 'light';
  const fallback = family[other];
  if (!fallback) {
    throw new Error(`Theme family '${familyId}' has no variants.`);
  }
  return { theme: fallback, fallback: true, requestedType };
}
