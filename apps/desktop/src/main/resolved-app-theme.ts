let lastResolvedIsDark: boolean | undefined;

export type AppThemeMode = 'system' | 'light' | 'dark';

export function isAppThemeMode(value: unknown): value is AppThemeMode {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function rememberResolvedAppTheme(isDark: boolean): void {
  lastResolvedIsDark = isDark;
}

export function resolveAppThemeIsDark(
  systemIsDark: boolean,
  persistedMode: AppThemeMode = 'system',
  persistedResolvedIsDark?: boolean,
): boolean {
  if (lastResolvedIsDark !== undefined) return lastResolvedIsDark;
  if (persistedMode === 'system') return systemIsDark;
  if (persistedResolvedIsDark !== undefined) return persistedResolvedIsDark;
  if (persistedMode === 'dark') return true;
  if (persistedMode === 'light') return false;
  return systemIsDark;
}
