import { expect, it } from 'vitest';
import { i18n } from '@/i18n';

it.each([['zh-CN', '桌面操作'], ['en', 'desktop actions']])('explains desktop actions in the on-demand hint in %s', async (locale, actions) => {
  await i18n.changeLanguage(locale);
  expect(i18n.t('session.new.onDemandHint')).toContain(actions);
});
