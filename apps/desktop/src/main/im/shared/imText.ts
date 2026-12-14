import { createMainI18n } from '../../i18n.js';
import { createImText } from './imTextCore.js';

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
