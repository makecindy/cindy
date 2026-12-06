import type { WebPreferences } from 'electron';

/**
 * Locked Electron BrowserWindow security baseline.
 *
 * Replaces prose-only BrowserWindow checklists with a compile-time and runtime
 * boundary: callers supply window-specific overrides (preload, partition,
 * backgroundThrottling, etc.) and cannot weaken any locked security flag or
 * pass `enableBlinkFeatures`.
 */
export const LOCKED_SECURE_WEB_PREFERENCES = Object.freeze({
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  experimentalFeatures: false,
  plugins: false,
  navigateOnDragDrop: false,
} as const);

export type LockedSecureWebPreferenceKey =
  | keyof typeof LOCKED_SECURE_WEB_PREFERENCES
  | 'enableBlinkFeatures';

export type SecureWebPreferencesOverrides = Omit<WebPreferences, LockedSecureWebPreferenceKey> & {
  [K in LockedSecureWebPreferenceKey]?: never;
};

/**
 * Build BrowserWindow `webPreferences` with all mandatory Electron security
 * options explicitly populated and non-overridable.
 */
export function createSecureWebPreferences(
  overrides: SecureWebPreferencesOverrides = {},
): WebPreferences {
  const sanitized: Record<string, unknown> = { ...overrides };
  delete sanitized.enableBlinkFeatures;
  return {
    ...(sanitized as WebPreferences),
    ...LOCKED_SECURE_WEB_PREFERENCES,
  };
}
