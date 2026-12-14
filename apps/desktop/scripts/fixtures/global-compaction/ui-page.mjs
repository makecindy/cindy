import assert from 'node:assert/strict';

export default {
  name: 'global-compaction',
  entry: './global-compaction-fixture.tsx',
  viewport: { width: 720, height: 420 },
  real: 'GlobalCompactionSettings and its production slider and restore control',
  notCovered: 'Persistence and runtime refresh beyond fixture host responses.',
  cases: {
    default: { about: 'Built-in 90% global compaction threshold' },
    customized: { about: 'Customized global compaction threshold with restore action', data: { customized: true } },
  },
  async ready(page) {
    await page.locator('[data-global-compaction]').waitFor();
  },
  async check(page, ui) {
    const card = page.locator('[data-global-compaction]');
    const slider = card.getByRole('slider');
    assert.equal(await slider.getAttribute('aria-valuenow'), ui.data.customized ? '72' : '90');
    assert.match(await card.innerText(), ui.data.customized ? /Custom/ : /Default/);
    await ui.capture('global-setting', { locator: card });
  },
};
