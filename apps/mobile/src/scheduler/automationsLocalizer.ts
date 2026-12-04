import type { PresentationLocalizer } from '@cindy/maker-shared/presentation-localization';
import { i18n } from '@/i18n';
import { mobilePresentationLocalizer } from '@/i18n/presentationLocalizer';

const SHARED_PREFIX = 'devices.automations.presentation.';
const MOBILE_PREFIX = 'automations.presentation.';

/**
 * Maps shared `@cindy/maker-shared` schedule presentation keys
 * (`devices.automations.presentation.*`) onto the dedicated mobile
 * `automations.presentation.*` namespace while reusing mobile date/time
 * formatters and passing other keys straight through to mobile i18n.
 */
export const automationsPresentationLocalizer: PresentationLocalizer = {
  translate(key, fallback, values) {
    const mappedKey = key.startsWith(SHARED_PREFIX)
      ? `${MOBILE_PREFIX}${key.slice(SHARED_PREFIX.length)}`
      : key;
    if (i18n.exists(mappedKey)) {
      const translated = i18n.t(mappedKey, values as Record<string, unknown> | undefined);
      if (typeof translated === 'string' && translated !== mappedKey) return translated;
    }
    return mobilePresentationLocalizer.translate(key, fallback, values);
  },
  formatDate: mobilePresentationLocalizer.formatDate,
  formatTime: mobilePresentationLocalizer.formatTime,
};
