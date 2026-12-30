import assert from 'node:assert/strict';
import base from '../provider-share-sources/ui-page.mjs';

export default {
  name: 'provider-share-switching',
  entry: './fixture.tsx',
  viewport: { width: 1200, height: 820 },
  real: 'ProvidersSection list and details, ProviderShareManagePage beside the list, its fixed header, provider switching, translations and themes',
  notCovered: 'Real accounts, sharing service, other computers and plugin providers; all names and numbers are fixture data',
  stubs: base.stubs,
  cases: {
    default: { about: 'Sharing opens beside the provider list, keeps its header fixed, and stays open while switching providers' },
    narrow: { about: 'The provider list folds into one row and the sharing header stays fixed', viewport: { width: 460, height: 760 } },
    tight: { about: 'Just wide enough for the list beside sharing: header buttons wrap instead of being cut off', viewport: { width: 566, height: 760 } },
  },
  async ready(page) {
    await page.getByTestId('provider-share-entry').waitFor();
  },
  async check(page, ui) {
    const narrow = ui.case === 'narrow';
    const list = page.getByTestId('provider-list-scroll');
    const sharing = page.getByTestId('provider-share-manage');
    const scroll = page.getByTestId('provider-share-scroll');
    const back = page.getByTestId('provider-share-back').filter({ visible: true });
    const pick = async (name) => {
      if (narrow) await page.getByRole('button', { name: await ui.t('settings.tabs.providers'), exact: true }).click();
      await list.getByRole('button', { name }).last().click();
    };
    const title = (name) => page.getByRole('heading', { level: 2, name, exact: true }).filter({ visible: true }).waitFor();

    await page.getByTestId('provider-share-entry').click();
    await title('Claude');
    assert.equal(await list.isVisible(), !narrow);
    await page.getByTestId('remote-agent-limit-perDevice').waitFor();
    await page.getByTestId('provider-usage-row').first().waitFor();
    const actions = page.getByTestId('provider-detail-actions').filter({ visible: true }).getByRole('button');
    assert.equal(await actions.count(), 2);
    const pane = await sharing.boundingBox();
    for (const action of await actions.all()) {
      const box = await action.boundingBox();
      assert.ok(box.x >= pane.x && box.x + box.width <= pane.x + pane.width, 'header buttons stay inside the sharing pane');
    }
    await ui.capture('sharing-top');
    if (ui.case === 'tight') return;

    const before = await back.boundingBox();
    await page.getByTestId('remote-agent-limits').evaluate(node => node.scrollIntoView({ block: 'start' }));
    assert.ok(await scroll.evaluate(node => node.scrollTop) > 100);
    assert.deepEqual(await back.boundingBox(), before, 'the back button stays in place while the page scrolls');
    assert.equal(await scroll.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true, 'sharing never scrolls sideways');
    await page.getByTestId('remote-agent-limit-perDevice').fill('12');
    await ui.capture('sharing-scrolled');
    await scroll.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await ui.capture('sharing-usage');

    await pick(/^Grok/);
    await title('Grok');
    assert.equal(await scroll.evaluate(node => node.scrollTop), 0, 'another provider starts at the top');
    assert.equal(await page.getByTestId('remote-agent-limit-perDevice').inputValue(), '12', 'the unsaved limit survives switching');
    await pick(/^Gemini/);
    await page.getByText(await ui.t('providerShare.manage.unavailable'), { exact: true }).waitFor();
    await ui.capture('unavailable');
    await pick(/Team Claude/);
    await page.getByText(await ui.t('providerShare.manage.unavailableReceived'), { exact: true }).waitFor();
    await pick(/^ChatGPT/);
    await title('ChatGPT');
    await sharing.waitFor();
    await ui.capture('switched');
    await back.click();
    await page.getByTestId('provider-detail-identity').filter({ visible: true, hasText: 'ChatGPT' }).waitFor();
    assert.equal(await sharing.count(), 0);
    await ui.capture('details');
  },
};
