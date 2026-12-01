import { common, ConfigurationConstant } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { i18n } from '@kit.LocalizationKit';

import { bubblePalette, parseUserBubblePreference } from './userBubble';

export type DisplayMode = 'system' | 'light' | 'dark';
export type TextSizeKey = 'interfaceTextSize' | 'messageTextSize';
export type TextSizeChoice = 'system' | 'interface' | 'small' | 'standard' | 'large' | 'extraLarge';

export function textSizeChoices(key: TextSizeKey): TextSizeChoice[] {
  return key === 'interfaceTextSize' ? ['system', 'small', 'large', 'extraLarge'] :
    ['interface', 'small', 'standard', 'large', 'extraLarge'];
}

function readTextSize(key: TextSizeKey, raw: preferences.ValueType): TextSizeChoice {
  const choices = textSizeChoices(key);
  return choices.find((choice: TextSizeChoice) => choice === raw) || choices[0];
}

function typeScale(choice: TextSizeChoice): number {
  switch (choice) {
    case 'small': return 0.875;
    case 'large': return 1.125;
    case 'extraLarge': return 1.25;
    default: return 1;
  }
}

// ArkUI applies the system font scale to fp. The two local choices are relative to that same baseline.
function applyTextSizes(ui: TextSizeChoice, message: TextSizeChoice): void {
  AppStorage.setOrCreate('interfaceTextSize', ui);
  AppStorage.setOrCreate('messageTextSize', message);
  AppStorage.setOrCreate('uiTypeScale', typeScale(ui));
  AppStorage.setOrCreate('messageTypeScale', typeScale(message === 'interface' ? ui : message));
}

export type InterfaceLanguage = 'system' | 'zh-CN' | 'zh-TW' | 'en-US' | 'ja' | 'ko' | 'es' | 'fr' | 'de' | 'pt-PT' | 'pt-BR' | 'lzh';
export const interfaceLanguages: InterfaceLanguage[] = [
  'system', 'zh-CN', 'zh-TW', 'en-US', 'ja', 'ko', 'es', 'fr', 'de', 'pt-PT', 'pt-BR', 'lzh'
];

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
  AppStorage.setOrCreate('interfaceLocale', locale === 'lzh' ? 'zh-Hant-x-lzh' : locale);
}

export function followSystemLanguage(context: common.UIAbilityContext): void {
  if (AppStorage.get<InterfaceLanguage>('interfaceLanguage') === 'system') updateLocale(context, 'system');
}

export function restoreInterface(context: common.UIAbilityContext): void {
  let uiSize: TextSizeChoice = 'system';
  let messageSize: TextSizeChoice = 'interface';
  let bubble: preferences.ValueType = 'default';
  let mode: preferences.ValueType = 'system';
  let language: preferences.ValueType = 'system';
  try {
    const prefs = store(context);
    uiSize = readTextSize('interfaceTextSize', prefs.getSync('interfaceTextSize', 'system'));
    messageSize = readTextSize('messageTextSize', prefs.getSync('messageTextSize', 'interface'));
    bubble = prefs.getSync('userBubble', 'default');
    mode = prefs.getSync('displayMode', 'system');
    language = prefs.getSync('language', 'system');
  } catch { /* Start with system settings if local preferences are unavailable. */ }
  applyTextSizes(uiSize, messageSize);
  const selectedMode: DisplayMode = mode === 'light' || mode === 'dark' ? mode : 'system';
  const selectedLanguage: InterfaceLanguage = interfaceLanguages.find((choice: InterfaceLanguage) => choice === language) || 'system';
  AppStorage.setOrCreate('displayMode', selectedMode);
  AppStorage.setOrCreate('interfaceLanguage', selectedLanguage);
  context.getApplicationContext().setColorMode(colorMode(selectedMode));
  updateLocale(context, selectedLanguage);
  AppStorage.setOrCreate('userBubble', parseUserBubblePreference(bubble));
  refreshBubble(context);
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

export function refreshBubble(context: common.UIAbilityContext): void {
  const preference = AppStorage.get<string>('userBubble') || 'default';
  const color = (res: Resource): string => '#' + (context.resourceManager.getColorSync(res.id) >>> 0).toString(16).padStart(8, '0').slice(-6);
  const dark = context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
  const palette = preference === 'default' ? null : bubblePalette(preference, dark, [
    color($r('app.color.ink')), color($r('app.color.muted')), color($r('app.color.faint'))
  ]);
  AppStorage.setOrCreate('userBubbleFill', palette?.background || '');
  AppStorage.setOrCreate('userBubbleBorder', palette?.border || '');
}

export async function changeBubble(context: common.UIAbilityContext, next: string): Promise<void> {
  await save(context, 'userBubble', AppStorage.get<string>('userBubble') || 'default', next, () => {
    AppStorage.setOrCreate('userBubble', next);
    refreshBubble(context);
  });
}

export async function changeTextSize(context: common.UIAbilityContext, key: TextSizeKey, next: TextSizeChoice): Promise<void> {
  const ui = AppStorage.get<TextSizeChoice>('interfaceTextSize') || 'system';
  const message = AppStorage.get<TextSizeChoice>('messageTextSize') || 'interface';
  await save(context, key, key === 'interfaceTextSize' ? ui : message, next, () => {
    applyTextSizes(key === 'interfaceTextSize' ? next : ui, key === 'messageTextSize' ? next : message);
  });
}
