import assert from 'node:assert/strict';

export default {
  name: 'copilot-enterprise-signin',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 620 },
  real: 'AddProviderWizard Copilot sign-in step, GitHub Enterprise domain validation and created connection',
  notCovered: 'Sign-in is a fake host interface. No real GitHub device code, token exchange or network.',
  cases: {
    default: { about: 'GitHub.com stays the default sign-in' },
    enterprise: { about: 'Company GitHub Enterprise domain, validation and the created connection' },
  },
  async ready(page) { await page.getByRole('dialog').waitFor(); },
  async check(page, ui) {
    const authorize = page.getByRole('button', { name: await ui.t('settings.providers.wizard.authorizeWithDeviceCode') });
    await authorize.waitFor();
    if (ui.case === 'default') {
      assert.equal(await authorize.isEnabled(), true);
      await ui.capture('github-com');
      return;
    }
    await page.getByRole('radio', { name: 'GitHub Enterprise' }).click();
    const domain = page.getByPlaceholder('company.ghe.com');
    await domain.waitFor();
    assert.equal(await authorize.isEnabled(), false, 'Sign-in waits for a company domain');
    await domain.fill('github.com');
    await page.getByText(await ui.t('settings.providers.wizard.copilot.enterpriseDomainInvalid')).waitFor();
    assert.equal(await authorize.isEnabled(), false);
    await ui.capture('invalid-domain');
    await domain.fill('https://acme.ghe.com/');
    await page.getByText(await ui.t('settings.providers.wizard.copilot.enterpriseDomainHint')).waitFor();
    await ui.capture('enterprise-domain');
    await authorize.click();
    await page.waitForFunction(() => window.copilotEvidence.deleted.length === 1);
    await page.getByText(await ui.t('settings.providers.wizard.copilot.notEntitled')).waitFor();
    await ui.capture('not-entitled');
    const evidence = await page.evaluate(() => window.copilotEvidence);
    assert.equal(evidence.created.length, 1);
    const created = evidence.created[0];
    assert.equal(created.name, 'GitHub Copilot (acme.ghe.com)');
    assert.equal(created.auth.oauth.deviceAuthorizationUrl, 'https://acme.ghe.com/login/device/code');
    assert.equal(created.auth.oauth.tokenUrl, 'https://acme.ghe.com/login/oauth/access_token');
    for (const runtime of Object.values(created.runtimes)) {
      assert.equal(runtime.baseUrl, 'https://copilot-api.acme.ghe.com');
      for (const model of runtime.models) if (model.route?.baseUrl) assert.equal(model.route.baseUrl, 'https://copilot-api.acme.ghe.com');
    }
    assert.deepEqual(evidence.deleted, [evidence.logins[0].id], 'A failed sign-in removes its draft connection');
  },
};
