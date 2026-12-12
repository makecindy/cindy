export const DOCS_THEME_NAMES = ['light', 'dark', 'navy'] as const;
export type DocsThemeName = (typeof DOCS_THEME_NAMES)[number];
export const DEFAULT_DOCS_THEME: DocsThemeName = 'light';

export interface DocsTheme {
  background: string;
  surface: string;
  zebra: string;
  title: string;
  body: string;
  accent: string;
  accentOn: string;
  muted: string;
  line: string;
}

export const DOCS_THEMES: Record<DocsThemeName, DocsTheme> = {
  light: {
    background: 'FFFFFF',
    surface: 'F2F3F5',
    zebra: 'F0F2F6',
    title: '1B1F24',
    body: '2E3440',
    accent: '2F6FEB',
    accentOn: 'FFFFFF',
    muted: '6B7280',
    line: 'D8DCE2',
  },
  dark: {
    background: '14181D',
    surface: '1E242C',
    zebra: '1D242D',
    title: 'F5F7FA',
    body: 'D6DBE3',
    accent: '6AA6FF',
    accentOn: '0B1220',
    muted: '9AA3B0',
    line: '2C3440',
  },
  navy: {
    background: 'FFFFFF',
    surface: 'EEF2F7',
    zebra: 'EDF2F8',
    title: '0F2744',
    body: '243040',
    accent: '1F4E79',
    accentOn: 'FFFFFF',
    muted: '5C6470',
    line: 'D8DCE2',
  },
};

export function resolveDocsTheme(name: DocsThemeName | undefined): DocsTheme {
  return DOCS_THEMES[name ?? DEFAULT_DOCS_THEME];
}

export function themeToArgb(hex: string): string {
  const clean = hex.replace('#', '').toUpperCase();
  if (clean.length === 8) return clean;
  return `FF${clean}`;
}

export function themeToCssHex(hex: string): string {
  const clean = hex.replace('#', '');
  return `#${clean}`;
}

export function formatDocsDate(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
