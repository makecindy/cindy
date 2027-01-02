import { normalizeAppearanceSettings } from '../../shared/appearanceSettings.js';

const omitted = ['customWallpaperUrl', 'customWallpaperFallbackUrl', 'uiFontResource', 'codeFontResource',
  'bodyFontResource', 'terminalFontResource', 'customizedKeys', 'singleWallpaperUrlDuringPlaylist'];

export const portableAppearanceOptions = {
  omitKeys: omitted,
  optionalKeys: ['wallpaperBlur', 'wallpaperVisibility', 'desktopVisibility'],
  filter(values: Record<string, unknown>) {
    if (values.wallpaperId !== 'custom') return values;
    const rest = { ...values };
    delete rest.wallpaperId;
    return rest;
  },
};

export function portableAppearancePatch(values: Record<string, unknown>) {
  const fields = portableAppearanceOptions.filter(values);
  const normalized = normalizeAppearanceSettings(fields);
  return Object.fromEntries(Object.entries(normalized).filter(([name, value]) =>
    Object.hasOwn(fields, name) && !omitted.includes(name) && fields[name] != null && value !== undefined));
}
