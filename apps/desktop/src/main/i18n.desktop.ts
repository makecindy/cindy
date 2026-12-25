import { app } from 'electron';
import { createMainI18n } from './i18n.js';
import { configureImText } from './im/shared/imText.js';
const mainI18n = createMainI18n(() => {
  let languages: string[] = [];
  try { languages = app.getPreferredSystemLanguages(); } catch { }
  if (!languages.length) {
    try { languages = [app.getLocale()]; } catch { }
  }
  return languages;
});
configureImText(mainI18n);
export const { setMainLocale, setMainClassicalStyle, getMainClassicalStyle, getResolvedMainLocale, t, tCount, lookupWithFallbackForTest, rawMainString, mainStringKeysUnder } = mainI18n;
