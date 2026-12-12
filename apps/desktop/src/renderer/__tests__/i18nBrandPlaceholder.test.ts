import { describe, it, expect } from 'vitest';

import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { i18n } from '../i18n';

describe('locale 品牌名插值', () => {
  it('{{appName}} 由 defaultVariables 注入为 BRAND_NAME(端到端)', () => {
    const rendered = i18n.t('update.moveToApplications.message');
    expect(rendered).toContain(BRAND_NAME);
    expect(rendered).not.toContain('{{appName}}');
  });
});
