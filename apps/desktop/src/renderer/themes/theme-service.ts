import { MODEL_SPECTRUM_COLORS } from '@cindy/model-providers/branding';
import { colorRegistry } from './color-registry';
import { setThemeRowGlide } from './decorationGlide';
import { serializeThemeDecorationCss } from './decorations';
import { Emitter } from './event';
import type { ColorIdentifier, ColorValue, Theme } from './types';

const THEME_STYLE_ID = 'theme-vars';
const THEME_DECORATION_STYLE_ID = 'theme-decorations';

export function resolveThemeValue(
  theme: Theme,
  id: ColorIdentifier,
): ColorValue | null {
  const override = theme.colors[id];
  if (override !== undefined) {
    return override;
  }

  const currentDefault = colorRegistry.resolveDefault(id, theme.type);
  if (currentDefault !== null) {
    return currentDefault;
  }

  if (theme.type === 'dark') {
    return colorRegistry.resolveDefault(id, 'light');
  }

  return null;
}

export function exportThemeColors(theme: Theme): Record<string, ColorValue> {
  const out: Record<string, ColorValue> = {};
  for (const contribution of colorRegistry.getColors()) {
    const value = resolveThemeValue(theme, contribution.id);
    if (value !== null) {
      out[contribution.id] = value;
    }
  }
  return out;
}

function modelSpectrumVariables(mode: 'light' | 'dark'): Record<string, ColorValue> {
  const out: Record<string, ColorValue> = {};
  MODEL_SPECTRUM_COLORS[mode].forEach((color, index) => {
    out[`model-spectrum-${index + 1}`] = color;
  });
  return out;
}

export function exportThemeCssVariables(theme: Theme): Record<string, ColorValue> {
  return {
    ...exportThemeColors(theme),
    ...modelSpectrumVariables(theme.type),
  };
}

export function resolveThemeCssVariable(
  name: string,
  mode: 'light' | 'dark',
  theme: Theme | null,
): ColorValue | null {
  const spectrumMatch = /^model-spectrum-(\d+)$/.exec(name);
  if (spectrumMatch) {
    const color = MODEL_SPECTRUM_COLORS[mode][Number(spectrumMatch[1]) - 1];
    if (color !== undefined) {
      return color;
    }
  }
  if (theme && theme.type === mode) {
    return resolveThemeValue(theme, name);
  }
  return colorRegistry.resolveDefault(name, mode);
}

function serializeThemeCss(theme: Theme): string {
  const declarations = Object.entries(exportThemeCssVariables(theme))
    .map(([id, value]) => `--${id}:${value}`);
  return `:root{${declarations.join(';')};}`;
}

export class ThemeService {
  private readonly didChangeTheme = new Emitter<Theme>();
  private currentTheme: Theme | null = null;

  applyTheme(theme: Theme): void {
    const style = this.getOrCreateStyle(THEME_STYLE_ID);
    style.textContent = serializeThemeCss(theme);
    const decorations = serializeThemeDecorationCss(theme, id => resolveThemeValue(theme, id));
    const decorationStyle = decorations ? this.getOrCreateStyle(THEME_DECORATION_STYLE_ID) : document.getElementById(THEME_DECORATION_STYLE_ID);
    if (decorationStyle) decorationStyle.textContent = decorations;
    setThemeRowGlide(theme.decorations?.row?.selected?.glideMs);

    const root = document.documentElement;
    root.dataset.theme = theme.id;
    root.classList.toggle('dark', theme.type === 'dark');
    root.style.colorScheme = theme.type;

    this.currentTheme = theme;
    this.didChangeTheme.fire(theme);
  }

  getColor(id: ColorIdentifier): ColorValue | null {
    if (this.currentTheme === null) {
      return null;
    }
    return resolveThemeValue(this.currentTheme, id);
  }

  getCurrentTheme(): Theme | null {
    return this.currentTheme;
  }

  onDidChangeTheme(listener: (theme: Theme) => void): () => void {
    return this.didChangeTheme.event(listener);
  }

  private getOrCreateStyle(id: string): HTMLStyleElement {
    const existing = document.getElementById(id);
    if (existing instanceof HTMLStyleElement) {
      return existing;
    }

    const style = document.createElement('style');
    style.id = id;
    document.head.appendChild(style);
    return style;
  }
}

export const themeService = new ThemeService();
