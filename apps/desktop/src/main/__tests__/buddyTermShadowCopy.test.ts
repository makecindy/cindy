/**
 * 主进程手写多语 catalog 的 Buddy 术语守卫。
 *
 * 为什么需要它：根门禁只扫 renderer / mobile 的 locale JSON，
 * apps/desktop/src/main 下还有一批「字符串直接写在 TS 里」的 catalog
 * （editorCopy、菜单项、OAuth 结果页等）。术语表改判时，这些地方
 * 不会被门禁发现，「Teammate avatar」这一类就是这么漏过一轮的。
 *
 * 为什么读运行时对象而不是正则扫源码：editorCopy 用 text(fallback, zh-CN, zh-TW, ja, ko, {...})
 * 传参，en / ja / ko 根本不出现在「locale: value」这种字面量里，正则扫不到。
 * 这里直接取求值后的 fallback 与 translations，位置参数也一并覆盖。
 *
 * 判定本身复用 shadowCatalogGlossary 的 findForbiddenViolations：那套口径带
 * `exempt`（同形异义保留旧叫法）与 `whenEn`（条件禁用），不能在这里再抄一份——
 * 抄出来的版本正是丢了这两个通道、把 §5.1 给的修复路径堵死的那一版。
 *
 * key 必须带 `desktop:` 前缀：glossary.json 的 exempt 只认这个命名空间，
 * 用裸属性名（`create`）写不出豁免条目。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { editorCopy } from '../localDb/ipc/botRemoteEditors';
import { findForbiddenViolations, type ShadowCatalogEntry } from './shadowCatalogGlossary';

const REPO_ROOT = resolve(__dirname, '../../../../..');

/** 这份 catalog 的命名空间，editorCopy 的豁免条目按 `desktop:botRemoteEditors.<key>` 写。 */
const KEY_PREFIX = 'desktop:botRemoteEditors.';

const glossary = JSON.parse(readFileSync(resolve(REPO_ROOT, 'i18n/glossary.json'), 'utf8')) as {
  terms: { en: string }[];
};

/** 展开 RemoteLocalizedText：fallback 是英文，translations 覆盖其余语种。 */
export function flattenLocalizedCatalog(
  catalog: Readonly<Record<string, unknown>>,
): ShadowCatalogEntry[] {
  const out: ShadowCatalogEntry[] = [];
  for (const [key, entry] of Object.entries(catalog)) {
    if (!entry || typeof entry !== 'object') continue;
    const localized = entry as { fallback?: unknown; translations?: unknown };
    if (typeof localized.fallback === 'string') {
      out.push({ locale: 'en', key: KEY_PREFIX + key, value: localized.fallback });
    }
    if (localized.translations && typeof localized.translations === 'object') {
      for (const [locale, value] of Object.entries(localized.translations as Record<string, unknown>)) {
        if (typeof value === 'string') out.push({ locale, key: KEY_PREFIX + key, value });
      }
    }
  }
  return out;
}

describe('主进程手写 catalog 的 Buddy 术语', () => {
  it('editorCopy 的 12 个语种都不使用 Buddy 禁用译法', () => {
    const entries = flattenLocalizedCatalog(editorCopy as unknown as Record<string, unknown>);
    // 位置参数也要覆盖：en / zh / ja / ko 都在，缺一个说明展开逻辑漏了。
    for (const locale of ['en', 'zh-CN', 'zh-TW', 'ja', 'ko']) {
      expect(entries.some((e) => e.locale === locale), '缺少 ' + locale).toBe(true);
    }
    const { violations } = findForbiddenViolations(entries);
    expect(violations, 'editorCopy 命中 Buddy 禁用译法:\n' + violations.join('\n')).toEqual([]);
  });

  // 证明位置参数那几种语言真的会被抓到：把英文 fallback 换成旧叫法就应当报红。
  it('英文 fallback 命中时会被判出（位置参数覆盖）', () => {
    const sample = flattenLocalizedCatalog({
      create: { fallback: 'New teammate', translations: { ja: 'チームメイト作成', 'zh-CN': '创建伙伴' } },
    });
    const { violations } = findForbiddenViolations(sample);
    expect(violations.length).toBe(2);
    expect(violations.join('\n')).toContain('en');
    expect(violations.join('\n')).toContain('ja');
  });

  // §5.1 给同形异义留了出口：glossary 的 exempt 命中就不该报红。
  // 用 Buddy 条目里真实存在的前缀（desktop:issueTracker.），确认命名空间对得上。
  it('glossary 的 exempt 条目能真正豁免（key 命名空间生效）', () => {
    const entries: ShadowCatalogEntry[] = [
      { locale: 'en', key: 'desktop:issueTracker.row', value: 'Teammate avatar' },
    ];
    expect(findForbiddenViolations(entries).violations).toEqual([]);
  });

  // whenEn 是条件禁用：英文源不提这个概念时，译文里的旧叫法不算违规。
  // 用术语表里真实带 whenEn 的条目（Active / zh-CN「活动」）验证两个方向。
  it('whenEn 条件禁用按英文源判断', () => {
    const withoutConcept: ShadowCatalogEntry[] = [
      { locale: 'en', key: KEY_PREFIX + 'a', value: 'Keep the session awake' },
      { locale: 'zh-CN', key: KEY_PREFIX + 'a', value: '保持活动' },
    ];
    expect(findForbiddenViolations(withoutConcept).violations).toEqual([]);
    const withConcept: ShadowCatalogEntry[] = [
      { locale: 'en', key: KEY_PREFIX + 'b', value: 'Active' },
      { locale: 'zh-CN', key: KEY_PREFIX + 'b', value: '保持活动' },
    ];
    expect(findForbiddenViolations(withConcept).violations.length).toBe(1);
  });
});
