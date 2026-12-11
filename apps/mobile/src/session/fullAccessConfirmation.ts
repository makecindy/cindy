import { Alert, type AlertButton, type AlertOptions } from "react-native";
import { getLocales } from "expo-localization";
import { requiresFullAccessConfirmation } from "@cindy/maker-shared/permission-mode";

import { getManualLocaleOverride } from "@/i18n/appLanguage";
import { resolveSystemLocale } from "@/i18n/locale";
import {
  FULL_ACCESS_CONFIRMATION_COPY,
  type FullAccessConfirmationCopy,
} from "./fullAccessConfirmationCopy";

export function getFullAccessConfirmationCopy(
  languageTag = getManualLocaleOverride() ??
    getLocales()[0]?.languageTag ??
    getLocales()[0]?.languageCode,
): FullAccessConfirmationCopy {
  const language = resolveSystemLocale(languageTag);
  return FULL_ACCESS_CONFIRMATION_COPY[language];
}

type ShowAlert = (
  title: string,
  message?: string,
  buttons?: AlertButton[],
  options?: AlertOptions,
) => void;

export interface FullAccessConfirmationOptions {
  restoringRememberedChoice?: boolean;
  showAlert?: ShowAlert;
}

export function confirmFullAccessChange(
  currentMode: unknown,
  nextMode: unknown,
  options: FullAccessConfirmationOptions = {},
): Promise<boolean> {
  if (
    options.restoringRememberedChoice ||
    !requiresFullAccessConfirmation(currentMode, nextMode)
  ) {
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      resolve(confirmed);
    };

    const copy = getFullAccessConfirmationCopy();
    (options.showAlert ?? Alert.alert)(
      copy.title,
      copy.description,
      [
        { text: copy.cancel, style: "cancel", onPress: () => finish(false) },
        {
          text: copy.confirm,
          style: "destructive",
          onPress: () => finish(true),
        },
      ],
      { cancelable: true, onDismiss: () => finish(false) },
    );
  });
}
