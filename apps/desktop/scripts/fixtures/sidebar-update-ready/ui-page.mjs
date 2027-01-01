import assert from 'node:assert/strict';

export default {
  name: 'sidebar-update-ready',
  entry: './fixture.tsx',
  viewport: { width: 248, height: 240 },
  real: 'Sidebar UpdateBanner with a newer version ready to install and the real localized restart action',
  notCovered: 'Downloading, installing and restarting the desktop app',
  cases: {
    default: { about: 'A staged update shows the target version without claiming it is installed' },
  },
  async check(page, ui) {
    const version = '1.4.0';
    const action = page.getByRole('button', { name: await ui.t('update.banner.ariaExpanded', { version }), exact: true });
    await action.waitFor();
    assert.ok(await action.isEnabled());
    const title = await ui.t('update.banner.title', { version });
    assert.ok(await page.getByText(title, { exact: true }).isVisible());
    assert.ok(await page.getByText(await ui.t('update.banner.subtitle'), { exact: true }).isVisible());
    assert.ok(title.includes(version));
    if (ui.locale === 'zh-CN') assert.match(title, /已就绪/);
    if (ui.locale === 'en') assert.match(title, /ready/i);
  },
};
