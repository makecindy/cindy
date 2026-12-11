import type { AppearanceDefinition, AppearanceResourceDefinition } from './appearanceDefinition';

export interface BuiltinThemeVariant {
  id: string;
  appearance?: AppearanceDefinition;
  resources?: readonly AppearanceResourceDefinition[];
}

interface BuiltinThemeFamily {
  id: string;
  name: string;
  light?: BuiltinThemeVariant;
  dark?: BuiltinThemeVariant;
}

export const builtinThemeFamilies: readonly BuiltinThemeFamily[] = [
  { id: 'cindy', name: 'Cindy', light: { id: 'cindy-light' }, dark: { id: 'cindy-dark' } },
  { id: 'default', name: 'Classic', light: { id: 'default-light' }, dark: { id: 'default-dark' } },
  { id: 'atom-one', name: 'Atom One', light: { id: 'atom-one-light' }, dark: { id: 'one-dark-pro' } },
  { id: 'solarized-light', name: 'Solarized Light', light: { id: 'solarized-light' } },
  { id: 'eclipse', name: 'Eclipse', dark: { id: 'eclipse' } },
  { id: 'monokai-pro', name: 'Monokai Pro', dark: { id: 'monokai-pro' } },
  { id: 'github', name: 'GitHub', dark: { id: 'github-dark' } },
  { id: 'material-ocean-hc', name: 'Material Ocean High Contrast', dark: { id: 'material-ocean-hc' } },
];
