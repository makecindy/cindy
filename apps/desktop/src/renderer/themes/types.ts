import type { ImageVisibleBounds } from '../../shared/imageVisibleBounds';
import type { AppearanceDefinition } from '../../shared/appearanceDefinition';
import type { ThemeDecorations } from '../../shared/themeDecorations';

export type ColorIdentifier = string;
export type ColorValue = string;
export type ThemeType = 'light' | 'dark';

export interface ColorDefaults {
  light: ColorValue | null;
  dark: ColorValue | null;
}

export interface ColorContribution {
  id: ColorIdentifier;
  defaults: ColorDefaults;
  description: string;
}

export interface ThemeBrandAsset {
  src: string;
  visibleBounds?: ImageVisibleBounds;
}

export interface ThemeBrand {
  icon?: ThemeBrandAsset;
  logo?: ThemeBrandAsset;
  splashArtwork?: ThemeBrandAsset;
}

export interface Theme {
  id: string;
  name: string;
  type: ThemeType;
  family?: string;
  colors: Partial<Record<ColorIdentifier, ColorValue>>;
  brand?: ThemeBrand;
  packageSha256?: string;
  appearance?: AppearanceDefinition;
  decorations?: ThemeDecorations;
}
