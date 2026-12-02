import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('RolePillDropdown worker count summary', () => {
  it('defines the pluralized summary string in every locale', () => {
    for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko']) {
      const raw = readFileSync(
        resolve(__dirname, '..', 'i18n', 'locales', locale, 'common.json'),
        'utf8',
      );
      const json = JSON.parse(raw) as {
        orca?: { rolePill?: Record<string, unknown> };
      };
      const rp = json.orca?.rolePill ?? {};
      // 传 count 后 i18next 对所有语言都按 _other 解析 (zh/ja/ko 仅 other 复数类别);
      // en 额外需要 _one, 否则 totalCount===1 时显示 "1 workers" 语法错误。
      const other = rp.workerCountSummary_other;
      expect(other).toEqual(expect.any(String));
      expect(other).toContain('{{totalCount}}');
      expect(other).toContain('{{activeCount}}');
      if (locale === 'en') {
        const one = rp.workerCountSummary_one;
        expect(one).toEqual(expect.any(String));
        expect(one).toContain('{{totalCount}}');
        expect(one).toContain('{{activeCount}}');
      }
    }
  });
});
