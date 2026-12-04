import { Alert, Linking, type AlertButton, type AlertOptions } from 'react-native';
import { parseCustomExternalUrl } from '@cindy/maker-shared/custom-url-scheme';
// App bootstrap initializes this instance; importing '@/i18n' pulls in react-i18next at module load.
import i18n from 'i18next';
import {
  addMobileAllowedCustomUrlScheme,
  isMobileCustomUrlSchemeAllowed,
} from '@/settings/customUrlSchemesPreference';

export type MobileCustomUrlOpenStatus = 'opened' | 'cancelled' | 'expired' | 'blocked' | 'failed';

export interface MobileCustomUrlOpenResult {
  ok: boolean;
  status: MobileCustomUrlOpenStatus;
  scheme?: string;
}

export interface OpenCustomExternalUrlMobileDeps {
  /** Optional deadline budget in ms (used by MCP App `ui/open-link` grants so
   *  a late tap after grant expiry never launches the external app). */
  timeoutMs?: number;
  isAllowed?: (scheme: string) => Promise<boolean>;
  allowScheme?: (scheme: string) => Promise<unknown>;
  openURL?: (url: string) => Promise<unknown>;
  alert?: (title: string, message?: string, buttons?: AlertButton[], options?: AlertOptions) => void;
  showFailureAlert?: boolean;
}

const GRANT_COMPLETION_BUFFER_MS = 500;

function promptConfirmCustomScheme(
  scheme: string,
  url: string,
  alertFn: (title: string, message?: string, buttons?: AlertButton[], options?: AlertOptions) => void,
  timeoutMs?: number,
): Promise<'cancel' | 'once' | 'always' | 'expired'> {
  const schemeDisplay = `${scheme}://`;
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (choice: 'cancel' | 'once' | 'always' | 'expired') => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(choice);
    };
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)) {
      const budgetMs = timeoutMs > GRANT_COMPLETION_BUFFER_MS
        ? timeoutMs - GRANT_COMPLETION_BUFFER_MS
        : timeoutMs;
      if (budgetMs <= 0) {
        finish('expired');
        return;
      }
      timer = setTimeout(() => finish('expired'), budgetMs);
    }
    alertFn(
      i18n.t('settings.customUrlSchemes.confirmTitle'),
      i18n.t('settings.customUrlSchemes.confirmDetail', { scheme: schemeDisplay, url }),
      [
        {
          text: i18n.t('settings.customUrlSchemes.cancel'),
          style: 'cancel',
          onPress: () => finish('cancel'),
        },
        {
          text: i18n.t('settings.customUrlSchemes.openOnce'),
          onPress: () => finish('once'),
        },
        {
          text: i18n.t('settings.customUrlSchemes.alwaysAllow', { scheme: schemeDisplay }),
          onPress: () => finish('always'),
        },
      ],
      { cancelable: true, onDismiss: () => finish('cancel') },
    );
  });
}

/**
 * Open a validated third-party custom URL scheme on Mobile with native
 * confirmation on first use, persistent allowlist support, and explicit error
 * feedback if the target app is not installed or fails to launch.
 */
export async function openCustomExternalUrlMobile(
  url: string,
  deps: OpenCustomExternalUrlMobileDeps = {},
): Promise<MobileCustomUrlOpenResult> {
  const parsed = parseCustomExternalUrl(url);
  if (!parsed) {
    return { ok: false, status: 'blocked' };
  }

  const isAllowed = deps.isAllowed ?? isMobileCustomUrlSchemeAllowed;
  const allowScheme = deps.allowScheme ?? addMobileAllowedCustomUrlScheme;
  const openURL = deps.openURL ?? ((target: string) => Linking.openURL(target));
  const alertFn = deps.alert ?? ((title: string, message?: string, buttons?: AlertButton[], options?: AlertOptions) => {
    Alert.alert(title, message, buttons, options);
  });

  if (!(await isAllowed(parsed.scheme))) {
    const choice = await promptConfirmCustomScheme(
      parsed.scheme,
      parsed.href,
      alertFn,
      deps.timeoutMs,
    );
    if (choice === 'expired') {
      return { ok: false, status: 'expired', scheme: parsed.scheme };
    }
    if (choice === 'cancel') {
      return { ok: false, status: 'cancelled', scheme: parsed.scheme };
    }
    if (choice === 'always') {
      try {
        await allowScheme(parsed.scheme);
      } catch {
        /* Still proceed with opening once if persistence fails. */
      }
    }
  }

  try {
    await openURL(parsed.href);
    return { ok: true, status: 'opened', scheme: parsed.scheme };
  } catch {
    if (deps.showFailureAlert !== false) {
      alertFn(
        i18n.t('settings.customUrlSchemes.openFailedTitle'),
        i18n.t('settings.customUrlSchemes.openFailedDetail', { scheme: `${parsed.scheme}://` }),
      );
    }
    return { ok: false, status: 'failed', scheme: parsed.scheme };
  }
}
