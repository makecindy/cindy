import assert from 'node:assert/strict';

export default {
  name: 'model-selector-upstream-access', entry: './fixture.tsx', viewport: { width: 860, height: 660 },
  real: 'Production ModelSelector, UnifiedModelList, grouped and flat locked rows, and the apply dialog',
  notCovered: 'Directory delivery from a v3 server, opening the external browser, mobile',
  stubs: {
    'src/renderer/hooks/useAgentCapabilities': { partial: 'const state = { capabilities: { hasFastMode: true, availableModels: [], effortLevels: [{ id: "low", displayName: "Low" }, { id: "medium", displayName: "Medium" }, { id: "high", displayName: "High" }], permissionModes: [] }, loading: false, error: null }; export const useAgentCapabilities = () => state;' },
    'src/renderer/hooks/useProviders': { partial: 'export const useProviders = () => window.upstreamAccessFixture.local;' },
    'src/renderer/hooks/useDeviceProviders': { partial: 'export const useDeviceProviders = () => window.upstreamAccessFixture.empty;' },
    'src/renderer/hooks/useDevicesProviders': { partial: 'export const useDevicesProviders = (ids) => new Map(ids.map((id) => [id, window.upstreamAccessFixture.empty]));' },
    'src/renderer/features/provider-group/useLocalProviderGroups': { partial: 'export const useLocalProviderGroups = () => ({});' },
  },
  cases: {
    default: { about: 'Supplier requires the member to apply; apply link present' },
    hide: { about: 'The v3 directory omits the locked provider' },
    'provider-no-link': { about: 'Supplier requires an application without an external link' },
    settings: { about: 'Model settings group the locked rows under one application link' },
    'settings-no-link': { about: 'Model settings show the organization’s application instructions' },
    'custom-copy': { about: 'Custom application text and a verified destination in the model selector' },
    'settings-custom-no-link': { about: 'Model settings open a multiline custom description without a link' },
  },
  async check(page, ui) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const dialog = page.getByRole('alertdialog');
    if (ui.case === 'settings-custom-no-link') {
      const guide = page.locator('[data-upstream-application-guide="group"]');
      await guide.getByRole('button').click();
      await dialog.waitFor();
      assert.match(await dialog.innerText(), /Read the onboarding checklist\.\s+Then contact your organization\./);
      assert.match(await dialog.innerText(), /OpenAI-Codex/);
      assert.equal(await dialog.getByRole('button').count(), 1);
      assert.equal(await dialog.getByRole('link').count(), 0);
      await ui.capture('settings-custom-guide');
      return;
    }
    if (ui.case.startsWith('settings')) {
      const settings = page.locator('[data-upstream-settings]');
      const guide = settings.locator('[data-upstream-application-guide="group"]');
      await guide.waitFor();
      assert.equal(await settings.locator('[data-upstream-application-row]').count(), 2);
      assert.equal(await settings.locator('[data-upstream-application-guide="row"]').count(), 0);
      assert.equal(await guide.getByRole('button').count(), ui.case === 'settings' ? 1 : 0);
      await ui.capture('settings-guide');
      return;
    }
    await page.locator('[data-upstream-trigger] button').first().click();
    await page.getByRole('listbox').waitFor();
    const listbox = page.getByRole('listbox');
    const groupGuide = listbox.locator('[data-upstream-application-guide="group"]');
    const rowGuide = listbox.locator('[data-upstream-application-guide="row"]');
    const providerTab = page.locator('[data-rail-item="provider:byok-1"]');
    if (ui.case === 'hide') {
      await page.locator('[data-rail-item="all"]').click();
      await listbox.getByRole('option', { name: /GPT-5.5/ }).waitFor();
      assert.equal(await providerTab.count(), 0);
      assert.equal(await listbox.getByText('OpenAI-Codex', { exact: true }).count(), 0);
      assert.equal(await groupGuide.count(), 0);
      await ui.capture('hide-mode');
      return;
    }
    await providerTab.click();
    await groupGuide.waitFor();
    await rowGuide.first().waitFor({ state: 'hidden' });
    assert.equal(await groupGuide.count(), 1);
    assert.equal(await rowGuide.count(), 0);
    assert.equal(await groupGuide.getByRole('button').count(), ui.case === 'provider-no-link' ? 0 : 1);
    await ui.capture('provider-group');
    if (ui.case === 'provider-no-link') return;
    if (ui.case === 'custom-copy') {
      assert.match(await groupGuide.innerText(), /Complete the model training/);
      const action = groupGuide.getByRole('button');
      assert.equal(await action.getAttribute('title'), (await action.innerText()) + ' (console.example.com)');
      await listbox.getByRole('option', { name: /GPT-6-SOL/ }).click();
      await dialog.waitFor();
      assert.match(await dialog.innerText(), /Read the onboarding checklist\.\s+Then apply for access/);
      assert.match(await dialog.innerText(), /OpenAI-Codex/);
      assert.match(await dialog.innerText(), /console\.example\.com/);
      assert.equal(await dialog.getByRole('link').count(), 0);
      await ui.capture('custom-guide-dialog');
      return;
    }

    await page.locator('[data-rail-item="all"]').click();
    await page.locator('[data-picker-sub-tab=":all"]').click();
    await page.evaluate(() => window.upstreamAccessFixture.saveModel('byok-1', 'byok-openai-codex/gpt-6-sol'));
    await groupGuide.waitFor();
    await rowGuide.waitFor();
    await listbox.locator('[data-group-provider="xd"]').waitFor();
    assert.equal(await groupGuide.count(), 1);
    assert.equal(await rowGuide.getByRole('button').count(), 1);
    await ui.capture('all-provider-groups');
    await page.evaluate(() => window.upstreamAccessFixture.saveModel('xd', 'gpt-5.5'));

    await page.locator('[data-picker-sub-tab=":recent"]').click();
    await rowGuide.waitFor();
    await groupGuide.first().waitFor({ state: 'hidden' });
    assert.equal(await groupGuide.count(), 0);
    assert.equal(await rowGuide.getByRole('button').count(), 1);
    await listbox.getByRole('option', { name: /GPT-5.5/ }).waitFor();
    await ui.capture('recent-row-guides');

    await page.locator('[data-picker-sub-tab=":favorites"]').click();
    await rowGuide.waitFor();
    await groupGuide.first().waitFor({ state: 'hidden' });
    assert.equal(await groupGuide.count(), 0);
    assert.equal(await rowGuide.getByRole('button').count(), 1);
    await ui.capture('favorite-row-guides');
    assert.equal(await rowGuide.getByRole('button').getAttribute('title'), null);
    await rowGuide.getByRole('button').click();
    assert.equal(await dialog.count(), 0);
    assert.equal((await page.evaluate(() => window.upstreamAccessFixture.calls.external)).length, 1);
    const row = page.getByRole('option').filter({ hasText: 'GPT-6-SOL' }).first();
    await row.getByText('GPT-6-SOL', { exact: true }).click();
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /GPT-6-SOL/);
    assert.doesNotMatch(await dialog.innerText(), /OpenAI-Codex|console\.example\.com/);
    await ui.capture('apply-dialog');
    assert.deepEqual(await page.evaluate(() => window.upstreamAccessFixture.calls.unified), []);
  },
};
