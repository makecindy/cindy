import i18next from 'i18next';
import { describe, expect, it, vi } from 'vitest';
import { installI18nHotPathCache } from '../hotPathCache';

/**
 * 测试价值
 * - 生产入口与可观察结果：通过 installI18nHotPathCache 包装真实 i18next 实例，验证
 *   zh-CN 等带连字符 locale 下高频 t()/getFixedT() 不再反复调用 Intl.getCanonicalLocales，
 *   同时插值、显式 lng、切换语言与动态加包均返回最新准确译文。
 * - Bug／规则依据：CN-YXE4-43QR / CN-ZZ97-CDC4 等 5 份性能报告中 i18next
 *   formatLanguageCode / toResolveHierarchy 累计耗时 112–252ms。
 * - 现有覆盖缺口：现有 i18n 单测仅校验文案完整性与术语表，未覆盖运行期热点缓存与失效。
 * - 最小失败输入：zh-CN 下连续 20 次 t('common.ok') + 一次 changeLanguage('en')；tier: unit。
 */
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
    // Idempotent second install must not stack wrappers.
    installI18nHotPathCache(instance);

    const canonicalSpy = vi.spyOn(Intl, 'getCanonicalLocales');
    const fixedT = instance.getFixedT(null, 'common');

    // Warm cache + repeat hot-path plain and interpolated lookups.
    for (let i = 0; i < 20; i += 1) {
      expect(fixedT('tokens')).toBe('Token 用量');
      expect(instance.t('brand')).toBe('欢迎使用 Cindy');
      expect(fixedT('minutes', { count: i + 1 })).toBe(`${i + 1} 分钟`);
    }
    // Canonicalization runs at most once per unique hyphenated locale code (`zh-CN`).
    expect(canonicalSpy.mock.calls.length).toBeLessThanOrEqual(1);

    // Explicit options (lng, ns, defaultValue) and 4-arg overloads bypass stale entries accurately.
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

    // Mutating the array returned by toResolveHierarchy must not corrupt cached entries.
    const languageUtils = instance.services.languageUtils as {
      toResolveHierarchy: (code: string, fallbackCode?: unknown) => string[];
    };
    const hierarchy = languageUtils.toResolveHierarchy('zh-CN');
    const snapshot = [...hierarchy];
    hierarchy.unshift('mutated-lng');
    expect(languageUtils.toResolveHierarchy('zh-CN')).toEqual(snapshot);

    // Switching language invalidates cached lookups immediately.
    await instance.changeLanguage('en');
    expect(instance.t('tokens')).toBe('Tokens');
    expect(instance.t('brand')).toBe('Welcome to Cindy');

    // Resource bundle mutation invalidates cached lookups immediately.
    instance.addResourceBundle('en', 'common', { tokens: 'Token usage' }, true, true);
    expect(instance.t('tokens')).toBe('Token usage');

    canonicalSpy.mockRestore();
  });
});
