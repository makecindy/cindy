import { Alert, Linking, type AlertButton } from 'react-native';
import { parseCustomExternalUrl } from '@cindy/maker-shared/custom-url-scheme';
import { i18n } from '@/i18n';
import {
  addMobileAllowedCustomUrlScheme,
  isMobileCustomUrlSchemeAllowed,
} from '@/settings/customUrlSchemesPreference';

export type MobileCustomUrlOpenStatus = 'opened' | 'cancelled' | 'blocked' | 'failed';

export interface MobileCustomUrlOpenResult {
  ok: boolean;
  status: MobileCustomUrlOpenStatus;
  scheme?: string;
}

export interface OpenCustomExternalUrlMobileDeps {
  isAllowed?: (scheme: string) => Promise<boolean>;
  allowScheme?: (scheme: string) => Promise<unknown>;
  openURL?: (url: string) => Promise<unknown>;
  alert?: (title: string, message?: string, buttons?: AlertButton[]) => void;
  showFailureAlert?: boolean;
}

function promptConfirmCustomScheme(
  scheme: string,
  url: string,
  alertFn: (title: string, message?: string, buttons?: AlertButton[]) => void,
): Promise<'cancel' | 'once' | 'always'> {
  const schemeDisplay = `${scheme}://`;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (choice: 'cancel' | 'once' | 'always') => {
      if (settled) return;
      settled = true;
      resolve(choice);
    };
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
  const alertFn = deps.alert ?? ((title: string, message?: string, buttons?: AlertButton[]) => {
    Alert.alert(title, message, buttons);
  });

  if (!(await isAllowed(parsed.scheme))) {
    const choice = await promptConfirmCustomScheme(parsed.scheme, parsed.href, alertFn);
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
