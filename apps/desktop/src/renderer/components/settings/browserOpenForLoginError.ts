import {
  isBrowserOpenForLoginErrorCode,
  type BrowserOpenForLoginErrorCode,
} from '../../../shared/browserBackend';
import { extractIpcError } from '../../utils/ipcError';

const TOAST_KEYS: Partial<Record<BrowserOpenForLoginErrorCode, string>> = {
  PROFILE_LOCKED: 'settings.computerUse.browser.toast.profileLocked',
  NO_CHROMIUM: 'settings.computerUse.browser.toast.noChromium',
  NO_AUTH_DB: 'settings.computerUse.browser.toast.noAuthDb',
  COPY_FAILED: 'settings.computerUse.browser.toast.copyFailed',
  HEADLESS_FORBIDDEN: 'settings.computerUse.browser.toast.headlessForbidden',
  BROWSER_STATUS_UNAVAILABLE: 'settings.computerUse.browser.toast.statusUnavailable',
  STOP_FAILED: 'settings.computerUse.browser.toast.stopFailed',
  FOREIGN_AGENT_BROWSER: 'settings.computerUse.browser.toast.foreignInstance',
  CUSTOM_BROWSER_INVALID: 'settings.computerUse.customBrowser.invalid',
  CUSTOM_BROWSER_START_FAILED: 'settings.computerUse.customBrowser.startFailed',
  APP_BOUND_ENCRYPTION_UNSUPPORTED:
    'settings.computerUse.browser.toast.appBoundEncryptionUnsupported',
};

export function browserOpenForLoginErrorCode(
  err: unknown,
): BrowserOpenForLoginErrorCode | null {
  const code = extractIpcError(err)?.code;
  return isBrowserOpenForLoginErrorCode(code) ? code : null;
}

export function browserOpenForLoginToastKey(
  code: BrowserOpenForLoginErrorCode,
  fallback = 'settings.computerUse.browser.toast.openForLoginFailed',
): string {
  return TOAST_KEYS[code] ?? fallback;
}
