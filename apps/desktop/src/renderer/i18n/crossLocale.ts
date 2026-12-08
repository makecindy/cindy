import type { SupportedLocale } from '../../shared/locale';
import crossLocaleStrings from './crossLocaleStrings.generated.json';

const table: Partial<Record<string, Record<string, string>>> = crossLocaleStrings;

export function getCrossLocaleString(locale: SupportedLocale, key: string): string | undefined {
  return table[locale]?.[key];
}
