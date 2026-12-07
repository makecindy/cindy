import i18next from 'i18next';
import { describe, expect, it, vi } from 'vitest';
import { installI18nHotPathCache } from '../hotPathCache';

describe('installI18nHotPathCache', () => {
  it('memoizes locale canonicalization and plain lookups while invalidating on language/resource changes', async () => {
    const instance = i18next.createInstance();
    await instance.init({
      lng: 'zh-CN',
      fallbackLng: {
        'zh-Hant-x-lzh': ['zh-TW', 'en'],
        default: ['en'],
      },
      defaultNS: 'common',
      ns: ['common', 'extra'],
      interpolation: {
        escapeValue: false,
        defaultVariables: { appName: 'Cindy' },
      },
      resources: {
        'zh-CN': {
          common: {
            brand: '欢迎使用 {{appName}}',
            tokens: 'Token 用量',
            minutes: '{{count}} 分钟',
          },
          extra: {
            label: '扩展文案',
          },
        },
        en: {
          common: {
            brand: 'Welcome to {{appName}}',
            tokens: 'Tokens',
            minutes: '{{count}}m',
          },
          extra: {
            label: 'Extra copy',
          },
        },
      },
    });

    installI18nHotPathCache(instance);
    installI18nHotPathCache(instance);

    const canonicalSpy = vi.spyOn(Intl, 'getCanonicalLocales');
    const fixedT = instance.getFixedT(null, 'common');

    for (let i = 0; i < 20; i += 1) {
      expect(fixedT('tokens')).toBe('Token 用量');
      expect(instance.t('brand')).toBe('欢迎使用 Cindy');
      expect(fixedT('minutes', { count: i + 1 })).toBe(`${i + 1} 分钟`);
    }
    expect(canonicalSpy.mock.calls.length).toBeLessThanOrEqual(1);

    expect(instance.t('tokens', { lng: 'en' })).toBe('Tokens');
    expect(instance.t('label', { ns: 'extra' })).toBe('扩展文案');
    expect(instance.t('missing.key', { defaultValue: '兜底值' })).toBe('兜底值');
    expect(
      (instance.t as unknown as (...args: unknown[]) => string)(
        'missing.fourArg',
        '{{count}} items',
        'description',
        { count: 3 },
      ),
    ).toBe('3 items');

    const languageUtils = instance.services.languageUtils as {
      toResolveHierarchy: (code: string, fallbackCode?: unknown) => string[];
    };
    const hierarchy = languageUtils.toResolveHierarchy('zh-CN');
    const snapshot = [...hierarchy];
    hierarchy.unshift('mutated-lng');
    expect(languageUtils.toResolveHierarchy('zh-CN')).toEqual(snapshot);

    await instance.changeLanguage('en');
    expect(instance.t('tokens')).toBe('Tokens');
    expect(instance.t('brand')).toBe('Welcome to Cindy');

    instance.addResourceBundle('en', 'common', { tokens: 'Token usage' }, true, true);
    expect(instance.t('tokens')).toBe('Token usage');

    canonicalSpy.mockRestore();
  });
});
