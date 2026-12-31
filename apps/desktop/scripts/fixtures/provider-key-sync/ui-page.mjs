import assert from 'node:assert/strict';
export default {
  name: 'provider-key-sync', entry: './fixture.tsx', viewport: { width: 900, height: 1000 },
  real: 'ProviderConnectionDialog with real inputs, checkboxes, translations and save serialization',
  notCovered: 'Scenario credentials and host update only; no real secrets, supplier requests or disk persistence.',
  cases: {
    default: { about: 'Existing edit form has no sync controls until a key changes' },
    'image-limit': { about: 'Image count defaults and a model override are saved for every engine' },
    'same-key': { about: 'Both previously shared keys are selected by default' },
    'different-key': { about: 'A different Pi key remains unchecked and survives saving' },
  },
  async check(page, ui) {
    const key = page.getByLabel(await ui.t('settings.providers.custom.fields.apiKey'), { exact: true });
    await page.waitForFunction(() => document.querySelector('input[type=password]')?.value === 'fake-shared-key');
    const group = page.getByRole('group', { name: await ui.t('settings.providers.custom.keySync.title') });
    assert.equal(await group.count(), 0);
    if (ui.case === 'image-limit') {
      await page.getByRole('button', { name: await ui.t('settings.providers.custom.advanced.label') }).click();
      if (ui.role === 'before') {
        await page.getByText(await ui.t('settings.providers.custom.fields.wireProtocol'), { exact: true }).first().evaluate(el => el.scrollIntoView({ block: 'center' }));
        await ui.capture('provider-limit', { locator: page.getByRole('dialog') });
        return;
      }
      const max = page.getByLabel(await ui.t('settings.providers.custom.fields.imageMax'), { exact: true });
      const margin = page.getByLabel(await ui.t('settings.providers.custom.fields.imageMargin'), { exact: true });
      await max.fill('50');
      await margin.fill('5');
      await margin.evaluate(el => el.scrollIntoView({ block: 'center' }));
      await ui.capture('provider-limit', { locator: page.getByRole('dialog') });
      await page.getByRole('combobox', { name: await ui.t('settings.providers.custom.fields.imageLimit') }).click();
      await page.getByRole('option', { name: 'fixture-model' }).click();
      assert.equal(await max.getAttribute('placeholder'), '50');
      assert.equal(await margin.getAttribute('placeholder'), '5');
      await max.fill('10');
      assert.equal(await page.getByRole('combobox', { name: await ui.t('settings.providers.custom.fields.imageLimit') }).textContent(), 'fixture-model');
      await ui.capture('model-limit', { locator: page.getByRole('dialog') });
      await page.getByRole('button', { name: await ui.t('settings.providers.custom.save'), exact: true }).click();
      await page.waitForFunction(() => window.keySyncEvidence?.config);
      const saved = await page.evaluate(() => window.keySyncEvidence.config);
      for (const engine of ['pi', 'codex', 'claude-code']) {
        assert.deepEqual(saved.runtimes[engine].requestImageLimit, { maxImages: 50, safetyMargin: 5 });
        assert.deepEqual(saved.runtimes[engine].models[0].requestImageLimit, { maxImages: 10, safetyMargin: 0 });
      }
      return;
    }
    if (ui.case === 'default') { await ui.capture('unchanged', { locator: page.getByRole('dialog') }); return; }
    await key.fill('fake-replacement-key');
    await group.waitFor();
    const targets = group.getByRole('checkbox');
    assert.equal(await targets.count(), 2);
    assert.equal(await targets.nth(0).isChecked(), true);
    assert.equal(await targets.nth(1).isChecked(), ui.case === 'same-key');
    await targets.nth(0).focus();
    await targets.nth(0).press('Space');
    assert.equal(await targets.nth(0).isChecked(), false);
    await targets.nth(0).press('Space');
    await ui.capture('replacement-scope', { locator: page.getByRole('dialog') });
    await page.getByRole('button', { name: await ui.t('settings.providers.custom.save'), exact: true }).click();
    await page.waitForFunction(() => window.keySyncEvidence?.keys);
    const saved = await page.evaluate(() => window.keySyncEvidence);
    assert.deepEqual(saved.keys, {
      'claude-code': 'fake-replacement-key', codex: 'fake-replacement-key',
      ...(ui.case === 'same-key' ? { pi: 'fake-replacement-key' } : {}),
    });
    assert.equal(saved.config.runtimes.codex.baseUrl, 'https://fixture.example/responses');
    assert.equal(saved.config.runtimes.pi.baseUrl, 'https://fixture.example/chat');
  },
};
