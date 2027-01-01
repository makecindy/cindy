import { createInstance } from 'i18next';
import { describe, expect, it } from 'vitest';
import en from '@/i18n/locales/en/session.json';
import zhCN from '@/i18n/locales/zh-CN/session.json';
import zhTW from '@/i18n/locales/zh-TW/session.json';
import ja from '@/i18n/locales/ja/session.json';
import ko from '@/i18n/locales/ko/session.json';
import es from '@/i18n/locales/es/session.json';
import fr from '@/i18n/locales/fr/session.json';
import de from '@/i18n/locales/de/session.json';
import ptPT from '@/i18n/locales/pt-PT/session.json';
import ptBR from '@/i18n/locales/pt-BR/session.json';
import id from '@/i18n/locales/id/session.json';
import lzhHant from '@/i18n/locales/zh-Hant-x-lzh/session.json';
import lzhHans from '@/i18n/locales/zh-Hans-x-lzh/session.json';
import { SUPPORTED_LOCALES, type SupportedLocale } from '@/i18n/locale';
import { localizeSearchLoadEarlierAction } from '@/session/sessionSearchPresentation';

const locales = {
  'en': en,
  'zh-CN': zhCN,
  'zh-TW': zhTW,
  'ja': ja,
  'ko': ko,
  'es': es,
  'fr': fr,
  'de': de,
  'pt-PT': ptPT,
  'pt-BR': ptBR,
  'id': id,
  'zh-Hant-x-lzh': lzhHant,
  'zh-Hans-x-lzh': lzhHans,
} satisfies Record<SupportedLocale, { screen: { searchLoadEarlier: string; searchLoadEarlierA11y: string; searchLoadingEarlier: string; searchContinueEarlier: string } }>;

describe('session search earlier history presentation', () => {
  it.each(SUPPORTED_LOCALES)('uses the %s catalog in each state without changing the action flags', async (locale) => {
    const catalog = locales[locale];
    const instance = createInstance();
    await instance.init({
      lng: locale,
      fallbackLng: false,
      defaultNS: 'common',
      ns: ['common'],
      resources: { [locale]: { common: { session: catalog } } },
    });
    const t = instance.getFixedT(locale);
    for (const [visible, disabled, hasHits, expected] of [
      [true, true, false, catalog.screen.searchLoadingEarlier],
      [true, true, true, catalog.screen.searchLoadingEarlier],
      [true, false, true, catalog.screen.searchContinueEarlier],
      [true, false, false, catalog.screen.searchLoadEarlier],
      [false, false, false, catalog.screen.searchLoadEarlier],
    ] as const) {
      const actual = localizeSearchLoadEarlierAction({ visible, disabled }, hasHits, t);
      expect(actual).toEqual({
        visible,
        disabled,
        label: expected,
        accessibilityLabel: catalog.screen.searchLoadEarlierA11y,
      });
    }
  });
  it('does not keep the old language when the search sheet changes language', async () => {
    const instance = createInstance();
    await instance.init({
      lng: 'zh-CN',
      fallbackLng: false,
      defaultNS: 'common',
      ns: ['common'],
      resources: {
        'zh-CN': { common: { session: zhCN } },
        en: { common: { session: en } },
      },
    });
    const action = { visible: true, disabled: false };
    expect(localizeSearchLoadEarlierAction(action, false, instance.getFixedT('zh-CN')).label).toBe('加载更早继续搜索');
    await instance.changeLanguage('en');
    expect(localizeSearchLoadEarlierAction(action, false, instance.getFixedT('en')).label).toBe('Load earlier and search');
  });
});
