import { createMainI18n } from '../../i18n.js';
import { createImText, type ImTextVars } from './imTextCore.js';
import type { SupportedLocale } from '../../../shared/locale.js';

export type { ImTextVars } from './imTextCore.js';
type Translator = Pick<ReturnType<typeof createMainI18n>, 't' | 'tCount'>
  & Partial<Pick<ReturnType<typeof createMainI18n>, 'getResolvedMainLocale'>>;
let translator: Translator = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
export function configureImText(next: Translator): void {
  translator = next;
}
export function getImLocale(): string | undefined {
  return translator.getResolvedMainLocale?.();
}
export const imText = createImText(key => translator.t(key), (key, count) => translator.tCount(key, count));
export function imTextIn(locale: SupportedLocale | undefined, key: string, vars?: ImTextVars): string {
  return createImText(k => translator.t(k, locale), (k, count) => translator.tCount(k, count, locale))(key, vars);
}
