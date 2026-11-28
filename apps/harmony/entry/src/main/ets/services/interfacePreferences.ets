import { common, ConfigurationConstant } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { i18n } from '@kit.LocalizationKit';

export type DisplayMode = 'system' | 'light' | 'dark';
export type InterfaceLanguage = 'system' | 'zh-CN' | 'en-US';

function store(context: common.UIAbilityContext): preferences.Preferences {
  return preferences.getPreferencesSync(context, { name: 'interface_preferences' });
}

function colorMode(value: DisplayMode): ConfigurationConstant.ColorMode {
  if (value === 'dark') return ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
  if (value === 'light') return ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT;
  return ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET;
}

// Keep the user's choice separate from the language actually used to render the app.
let languageOverrideInProcess = false;
let appliedLanguage = '';

function updateLocale(context: common.UIAbilityContext, value: InterfaceLanguage): void {
  const locale = value === 'system' ? i18n.System.getSystemLanguage() : value;
  const pinLanguage = value !== 'system' && !languageOverrideInProcess;
  if (pinLanguage || (languageOverrideInProcess && appliedLanguage !== locale)) {
    context.getApplicationContext().setLanguage(locale);
    languageOverrideInProcess = true;
  }
  appliedLanguage = locale;
  AppStorage.setOrCreate('interfaceLocale', locale);
}

export function followSystemLanguage(context: common.UIAbilityContext): void {
  if (AppStorage.get<InterfaceLanguage>('interfaceLanguage') === 'system') updateLocale(context, 'system');
}

export function restoreInterface(context: common.UIAbilityContext): void {
  let mode: preferences.ValueType = 'system';
  let language: preferences.ValueType = 'system';
  try {
    const prefs = store(context);
    mode = prefs.getSync('displayMode', 'system');
    language = prefs.getSync('language', 'system');
  } catch { /* Start with system settings if local preferences are unavailable. */ }
  const selectedMode: DisplayMode = mode === 'light' || mode === 'dark' ? mode : 'system';
  const selectedLanguage: InterfaceLanguage = language === 'en-US' || language === 'zh-CN' ? language : 'system';
  AppStorage.setOrCreate('displayMode', selectedMode);
  AppStorage.setOrCreate('interfaceLanguage', selectedLanguage);
  context.getApplicationContext().setColorMode(colorMode(selectedMode));
  updateLocale(context, selectedLanguage);
}

async function save(context: common.UIAbilityContext, key: string, previous: string, next: string, apply: () => void): Promise<void> {
  if (next === previous) return;
  const prefs = store(context);
  try {
    prefs.putSync(key, next);
    await prefs.flush();
    apply();
  } catch (error) {
    prefs.putSync(key, previous);
    await prefs.flush();
    throw error as Error;
  }
}

export async function changeDisplayMode(context: common.UIAbilityContext, next: DisplayMode): Promise<void> {
  const previous = AppStorage.get<DisplayMode>('displayMode') || 'system';
  await save(context, 'displayMode', previous, next, () => {
    context.getApplicationContext().setColorMode(colorMode(next));
    AppStorage.setOrCreate('displayMode', next);
  });
}

export async function changeInterfaceLanguage(context: common.UIAbilityContext, next: InterfaceLanguage): Promise<void> {
  const previous = AppStorage.get<InterfaceLanguage>('interfaceLanguage') || 'system';
  await save(context, 'language', previous, next, () => {
    updateLocale(context, next);
    AppStorage.setOrCreate('interfaceLanguage', next);
  });
}
