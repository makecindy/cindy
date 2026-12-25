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
