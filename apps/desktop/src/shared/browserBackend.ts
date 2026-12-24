export const BROWSER_BACKEND_KINDS = ['external', 'rsb-webview', 'user-browser'] as const;

export type BrowserBackendKind = (typeof BROWSER_BACKEND_KINDS)[number];

export interface BrowserBackendSettingsState {
  active: BrowserBackendKind;
  systemDefault: BrowserBackendKind;
  isOverride: boolean;
  useRealProfile: boolean;
  customBrowser?: { executablePath: string | null };
}

export type BrowserPickResult = { canceled: true } | { canceled: false; state: BrowserBackendSettingsState };

export function isBrowserBackendKind(value: unknown): value is BrowserBackendKind {
  return typeof value === 'string' && (BROWSER_BACKEND_KINDS as readonly string[]).includes(value);
}

export const OPTIONAL_BROWSER_PROFILE_DATABASES = [
  'Login Data',
  'Login Data For Account',
  'Web Data',
] as const;

export interface BrowserProfileCopyWarning {
  database: (typeof OPTIONAL_BROWSER_PROFILE_DATABASES)[number];
  reason: 'locked' | 'permission-denied' | 'copy-failed';
}

export function browserProfileCopyWarningsFromData(data: unknown): BrowserProfileCopyWarning[] {
  const raw = (data as { realProfile?: { warnings?: unknown } } | null)?.realProfile?.warnings;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const { database, reason } = entry;
    if (!(OPTIONAL_BROWSER_PROFILE_DATABASES as readonly unknown[]).includes(database)) return [];
    if (reason !== 'locked' && reason !== 'permission-denied' && reason !== 'copy-failed')
      return [];
    return [{ database, reason } as BrowserProfileCopyWarning];
  });
}

export const FOREIGN_AGENT_BROWSER_ERROR = 'FOREIGN_AGENT_BROWSER';

export const REAL_PROFILE_READ_DENIED = 'REAL_PROFILE_READ_DENIED';

export const BROWSER_OPEN_FOR_LOGIN_ERROR_CODES = [
  'PROFILE_LOCKED',
  REAL_PROFILE_READ_DENIED,
  'NO_CHROMIUM',
  'NO_AUTH_DB',
  'COPY_FAILED',
  'HEADLESS_FORBIDDEN',
  'STOP_FAILED',
  'BROWSER_STATUS_UNAVAILABLE',
  FOREIGN_AGENT_BROWSER_ERROR,
  'APP_BOUND_ENCRYPTION_UNSUPPORTED',
  'CUSTOM_BROWSER_INVALID',
  'CUSTOM_BROWSER_START_FAILED',
] as const;

export type BrowserOpenForLoginErrorCode = (typeof BROWSER_OPEN_FOR_LOGIN_ERROR_CODES)[number];

export function isBrowserOpenForLoginErrorCode(
  value: unknown,
): value is BrowserOpenForLoginErrorCode {
  return (BROWSER_OPEN_FOR_LOGIN_ERROR_CODES as readonly unknown[]).includes(value);
}

export class BrowserOpenForLoginError extends Error {
  readonly code: BrowserOpenForLoginErrorCode;

  constructor(code: BrowserOpenForLoginErrorCode) {
    super(code);
    this.name = 'BrowserOpenForLoginError';
    this.code = code;
  }
}

export function isBrowserOpenForLoginError(err: unknown): err is BrowserOpenForLoginError {
  return err instanceof BrowserOpenForLoginError;
}

export function browserOpenForLoginErrorCodeFromData(
  data: unknown,
): BrowserOpenForLoginErrorCode | null {
  if (!data || typeof data !== 'object') return null;
  const reason = (data as { reason?: unknown }).reason;
  return isBrowserOpenForLoginErrorCode(reason) ? reason : null;
}

export type BrowserBackendHealthReason =
  | 'disposing'
  | 'host-unavailable'
  | 'start-failed'
  | 'status-failed'
  | 'recovery-failed'
  | 'extension-disconnected'
  | 'plugin-missing'
  | 'browser-missing'
  | 'plugin-updating'
  | 'plugin-selection-required';

export const RECOMMENDED_PAGE_CONTROL_PLUGIN_ID = 'my-browser';

export const RECOMMENDED_PAGE_CONTROL_EXTENSION_STORE_URL =
  'https://chromewebstore.google.com/detail/cindy/dmbhhhdijpeaibfeocdcjhfefkgpkeef';

export type BrowserExtensionStoreOpenResult =
  | { ok: true }
  | { ok: false; error: 'NO_CHROMIUM' | 'OPEN_FAILED' };

export interface BrowserBackendHealth {
  active: BrowserBackendKind;
  status: 'ready' | 'error';
  canRecover: boolean;
  reason?: BrowserBackendHealthReason;
  errorCode?: string;
}

export interface BrowserBackendRecoveryResult {
  ok: boolean;
  health: BrowserBackendHealth;
}

export interface BrowserBackendSourceReadAccess {
  readable: boolean;
}
