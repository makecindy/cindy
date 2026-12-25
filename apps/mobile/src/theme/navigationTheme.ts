import type { Theme as NavigationTheme } from 'expo-router';
import type { ThemeColors } from './tokens';

export function createNavigationTheme(
  baseTheme: NavigationTheme,
  colors: ThemeColors,
): NavigationTheme {
  return {
    ...baseTheme,
    colors: {
      ...baseTheme.colors,
      primary: colors.inputCaret,
      background: colors.surface,
      card: colors.surface,
      text: colors.textPrimary,
      border: colors.border,
      notification: colors.statusError,
    },
  };
}
