import assert from 'node:assert/strict';

export default {
  name: 'plugin-rating', entry: './fixture.tsx', viewport: { width: 800, height: 1000 },
  real: 'GhostSummonCard, PluginReviewEditor, PluginReviewsSection, MarketPluginCard, both plugin detail views and shared usage metadata.',
  notCovered: '验收样本：评价与安装均为中性 fixture；不验证真实账号、Main IPC、服务端数据库或真实插件调用。',
  stubs: {
    'src/renderer/contexts/AuthContext': `export const useAuth = () => ({ mode: 'cloud', dataOwnerId: 'fixture-owner', dataOwnerGeneration: 1, isAuthenticated: true, user: { id: 'fixture-owner', membershipKind: 'personal' } }); export const useOptionalAuthUser = () => null; export const useOptionalAuthDeviceId = () => 'fixture'; export const useOptionalDataOwnerGeneration = () => 1;`,
  },
  cases: {
    default: { about: 'Running installed plugin with an on-demand review editor.' },
    ...Object.fromEntries(['card', 'multi', 'list', 'market', 'installed', 'empty'].map(mode => [`${mode}-narrow`, { about: '320px minimum column: ' + mode, viewport: { width: 320, height: 1000 } }])),
    card: { about: 'Running installed plugin, hollow entry and on-demand review editor.' },
    multi: { about: 'Multiple installed plugins keep their version and draft separate.' },
    list: { about: 'Scores next to download counts; no per-row review request.' },
    market: { about: 'Uninstalled marketplace detail reads public reviews without allowing submission.' },
    installed: { about: 'Installed detail, previous review, explicit editing and withdrawal.' },
    empty: { about: 'No ratings: hide the top score and allow the installed plugin’s first review.' },
  },
  async check(page, ui) {
    const mode = ui.case === 'default' ? 'card' : ui.case.replace(/-narrow$/, '');
    const counters = () => page.evaluate(() => window.__ratingFixture);
    if (mode === 'list') {
      assert.deepEqual(await counters(), { target: 0, mine: 0, writes: 0, public: 0 });
      return;
    }
    if (['card', 'multi'].includes(mode)) {
      assert.equal((await counters()).mine, 0);
      await page.getByRole('button', { name: await ui.t('settings.ghosts.reviews.open'), exact: true }).click();
      await page.locator('textarea').waitFor();
      await page.getByRole('button', { name: await ui.t('settings.ghosts.reviews.update'), exact: true }).waitFor();
      assert.equal(await page.getByText(await ui.t('chat.ghostSummon.semanticNote'), { exact: true }).count(), 0);
      await ui.capture('editor');
      const anonymous = page.getByRole('switch', { name: await ui.t('settings.ghosts.reviews.anonymousToggle'), exact: true });
      await anonymous.click();
      await page.getByText(await ui.t('settings.ghosts.reviews.publicName', { name: 'Example User' }), { exact: true }).waitFor();
      await ui.capture('named-preview');
      if (mode === 'multi') {
        await page.getByRole('button', { name: 'Repository', exact: true }).click();
        await page.getByText('v2.0.0', { exact: true }).waitFor();
        await ui.capture('second-plugin');
      }
      return;
    }
    await page.getByRole('tab', { name: await ui.t('settings.ghosts.reviews.title'), exact: true }).click();
    await page.getByRole('heading', { name: await ui.t('settings.ghosts.reviews.all'), exact: true }).waitFor();
    await page.getByRole('heading', { name: await ui.t('settings.ghosts.reviews.mine'), exact: true }).waitFor();
    await ui.capture('reviews');
    if (mode === 'installed') {
      await page.getByRole('button', { name: await ui.t('settings.ghosts.reviews.edit'), exact: true }).click();
      await page.locator('textarea').waitFor();
      await ui.capture('edit-mine');
      await page.getByRole('switch', { name: await ui.t('settings.ghosts.reviews.anonymousToggle'), exact: true }).click();
      await page.getByText(await ui.t('settings.ghosts.reviews.publicName', { name: 'Example User' }), { exact: true }).waitFor();
      await ui.capture('named-preview');
    } else if (mode === 'empty') {
      await page.getByRole('button', { name: await ui.t('settings.ghosts.reviews.submit'), exact: true }).click();
      await page.locator('textarea').waitFor();
      assert.equal(await page.getByRole('button', { name: await ui.t('settings.ghosts.reviews.submit'), exact: true }).isDisabled(), true);
      await ui.capture('first-review');
    }
  },
};
