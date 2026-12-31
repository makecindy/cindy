import { app } from 'electron';
import { resolveBusinessUserDataDir } from './attachedClientDataCore.js';
import { configureDesktopDisplayLanguageContext, getDesktopDisplayLanguageContext } from './displayLanguageContext.js';
import { createMainI18n, resolveDisplayLanguages } from './i18n.js';
import { configureImText } from './im/shared/imText.js';
configureDesktopDisplayLanguageContext({
  app: () => app,
  profileDirs: () => {
    try {
      return [resolveBusinessUserDataDir(app.getPath('userData'))];
    } catch {
      return [];
    }
  },
});
const mainI18n = createMainI18n(() => resolveDisplayLanguages(getDesktopDisplayLanguageContext()));
configureImText(mainI18n);
export const { setMainLocale, setMainClassicalStyle, getMainClassicalStyle, getResolvedMainLocale, t, tCount, lookupWithFallbackForTest, rawMainString, mainStringKeysUnder } = mainI18n;
