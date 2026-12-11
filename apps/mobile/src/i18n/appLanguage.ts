import type { SupportedLocale } from "./locale";

let manualLocaleOverride: SupportedLocale | null = null;

export function setManualLocaleOverride(locale: SupportedLocale | null): void {
  manualLocaleOverride = locale;
}

export function getManualLocaleOverride(): SupportedLocale | null {
  return manualLocaleOverride;
}
