import type { WebPreferences } from 'electron';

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
