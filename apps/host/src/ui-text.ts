import { createMainI18n } from '../../desktop/src/main/i18n.js';
import { configureUiText } from '../../desktop/src/main/uiText.ts';

export function bindHostUiText(
  resolveSystemLanguages: () => string[] = () => [Intl.DateTimeFormat().resolvedOptions().locale],
): void {
  const { t } = createMainI18n(resolveSystemLanguages);
  configureUiText((key, fallback) => {
    const localized = t(key);
    return localized === key ? fallback : localized;
  });
}
