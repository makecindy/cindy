import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { editorCopy } from '../localDb/ipc/botRemoteEditors';
import { findForbiddenViolations, type ShadowCatalogEntry } from './shadowCatalogGlossary';

const REPO_ROOT = resolve(__dirname, '../../../../..');

const KEY_PREFIX = 'desktop:botRemoteEditors.';

const glossary = JSON.parse(readFileSync(resolve(REPO_ROOT, 'i18n/glossary.json'), 'utf8')) as {
  terms: { en: string }[];
};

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
    for (const locale of ['en', 'zh-CN', 'zh-TW', 'ja', 'ko']) {
      expect(entries.some((e) => e.locale === locale), '缺少 ' + locale).toBe(true);
    }
    const { violations } = findForbiddenViolations(entries);
    expect(violations, 'editorCopy 命中 Buddy 禁用译法:\n' + violations.join('\n')).toEqual([]);
  });

  it('英文 fallback 命中时会被判出（位置参数覆盖）', () => {
    const sample = flattenLocalizedCatalog({
      create: { fallback: 'New teammate', translations: { ja: 'チームメイト作成', 'zh-CN': '创建伙伴' } },
    });
    const { violations } = findForbiddenViolations(sample);
    expect(violations.length).toBe(2);
    expect(violations.join('\n')).toContain('en');
    expect(violations.join('\n')).toContain('ja');
  });

  it('glossary 的 exempt 条目能真正豁免（key 命名空间生效）', () => {
    const entries: ShadowCatalogEntry[] = [
      { locale: 'en', key: 'desktop:issueTracker.row', value: 'Teammate avatar' },
    ];
    expect(findForbiddenViolations(entries).violations).toEqual([]);
  });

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
