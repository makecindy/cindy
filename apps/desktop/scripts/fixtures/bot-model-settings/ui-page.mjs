import assert from 'node:assert/strict';

export default {
  name: 'bot-model-settings',
  entry: './fixture.tsx',
  viewport: { width: 440, height: 880 },
  real: 'BotModelChainEditor, ModelRouteSelector, ModelSelector, themes and all translations',
  notCovered: 'Live catalog discovery, remote devices, persistence and model execution; fixture supplies providers and local component state',
  stubs: {
    'src/renderer/hooks/useControllableDevices': { partial: 'export const useSelectableDevices = () => ({ devices: [], loaded: true });' },
    'src/renderer/hooks/useModelRouteDevices': `export const useModelRouteDevices = ({ leadAgentDeviceId }) => ({
      devices: JSON.parse(document.getElementById('ui-page-context').textContent).case === 'loading-remote-favorite' ? [{ deviceId: 'fixture-device', name: 'Other computer' }]
        : leadAgentDeviceId ? [{ deviceId: leadAgentDeviceId, name: 'Shared models' }] : undefined,
      leadAgentDeviceId: leadAgentDeviceId ?? null,
    });`,
  },
  cases: {
    default: { about: 'Unavailable model; status belongs to the model' },
    available: { about: 'Long available name with reasoning effort; no unavailable status on this model' },
    'plugin-primary': { about: 'Choose a plugin engine as the buddy model' },
    'plugin-speed': { about: 'A plugin engine model with thinking levels and all three speeds; the next model has none' },
    loading: { about: '#10207: local first snapshot pending, then ready while the saved model picker stays open' },
    'loading-remote-favorite': { about: '#10207 review: ready other-computer favorite remains selectable while local catalog is pending' },
    'stored-backups': { about: 'A chain an older version saved with backups shows only its first model, with no backup controls' },
    'global-settings': { about: 'Smart routing settings row: the field picker wraps below the title when narrow, never squeezed' },
    'shared-only': { about: 'Shared-only Gemini labels resolve in the model trigger' },
    'shared-same-id': { about: 'Shared labels and effort never fall back to a same-ID local model' },
  },
  async ready(page) {
    await page.locator('[data-model-settings-fixture]').waitFor();
    if (page.url().includes('shared-')) {
      await page.locator('[data-model-settings-fixture] button[aria-haspopup="listbox"]').first()
        .getByText('Shared Gemini', { exact: true }).waitFor();
      await page.waitForFunction(() => !document.querySelector('[data-model-settings-fixture] button .animate-spinner'));
    }
  },
  async check(page, ui) {
    const pickers = page.locator('[data-model-settings-fixture] button[aria-haspopup="listbox"]');
    if (ui.case === 'plugin-primary') {
      await pickers.first().click();
      const row = page.locator('[data-plugin-engine-model="acp-plugin:sample:engine#sample-model"]').first();
      await row.scrollIntoViewIfNeeded();
      await ui.capture('choose-plugin-model');
      await row.click();
      await pickers.first().getByText('Sample Model', { exact: false }).waitFor();
      assert.equal(await pickers.count(), 1, 'A buddy has one model');
      await ui.capture('plugin-model');
      return;
    }
    if (ui.case === 'plugin-speed') {
      await pickers.first().click();
      const row = (id) => page.locator(`[data-plugin-engine-model="acp-plugin:sample:engine#${id}"]`).first();
      await row('sample-model').scrollIntoViewIfNeeded();
      assert.equal(await row('basic-model').locator('[data-row-quick-config]').count(), 0, 'No speed control without speeds');
      await row('sample-model').locator('[data-row-quick-config]').click();
      const speeds = page.getByRole('radio');
      await speeds.first().waitFor();
      assert.equal(await speeds.count(), 3, 'Only the declared speeds are offered');
      await ui.capture('choose-speed');
      await speeds.last().click();
      await page.locator('[data-plugin-engine-speed="ultrafast"]').first().waitFor();
      await ui.capture('speed-selected');
      return;
    }
    if (ui.case === 'loading-remote-favorite') {
      await pickers.first().click();
      const list = page.getByRole('listbox');
      await list.getByText('Shared Gemini', { exact: true }).waitFor();
      assert.equal(await list.getByRole('status').count(), 0);
      await ui.capture('ready-favorite-local-pending');
      await page.locator('[data-picker-sub-tab=":favorites"]').click();
      await list.getByText('Shared Gemini', { exact: true }).click();
      await pickers.first().getByText('Shared Gemini', { exact: true }).waitFor();
      await ui.capture('selected-remote-favorite');
      return;
    }
    if (ui.case === 'loading') {
      await pickers.first().click();
      const list = page.getByRole('listbox');
      await list.getByRole('status').getByText(await ui.t('newChat.modelSelector.trigger.loading'), { exact: true }).waitFor();
      await ui.capture('pending');
      await page.evaluate(() => window.dispatchEvent(new Event('fixture:catalog-ready')));
      await list.getByRole('option').first().waitFor();
      assert.equal(await list.getByRole('status').count(), 0);
      await ui.capture('ready');
      return;
    }
    assert.equal(await pickers.count(), 1, 'A buddy has one model; no backup pickers');
    const clipped = await pickers.evaluateAll(buttons => buttons.flatMap(button =>
      [...button.querySelectorAll('span')].filter(span => span.textContent?.trim() &&
        ((span.scrollWidth > span.clientWidth + 1 && /hidden|clip/.test(getComputedStyle(span).overflowX)) ||
          (span.scrollHeight > span.clientHeight + 1 && /hidden|clip/.test(getComputedStyle(span).overflowY))) &&
        !Array.from(span.querySelectorAll('*')).concat(span).flatMap((node) => [...node.childNodes])
          .filter((node) => node.nodeType === 3 && node.textContent.trim())
          .every((node) => (button.getAttribute('title') ?? '').includes(node.textContent.trim())))
        .map(span => span.textContent)));
    assert.deepEqual(clipped, [], 'Clipped model text keeps its full name in the hover title');
    if (ui.case === 'default') {
      await pickers.first().click();
      const panel = page.locator('[data-radix-popper-content-wrapper] > *').first();
      await panel.waitFor();
      assert.ok(await panel.evaluate((el) => getComputedStyle(el).boxShadow.includes('16px')), 'Field panel carries --shadow-menu');
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'hidden' });
    }
    const status = await ui.t('settings.auxiliaryModels.unavailable');
    if (ui.case.startsWith('shared-')) {
      const picker = pickers.first();
      assert.equal(await picker.getByText(status, { exact: true }).count(), 0);
      assert.equal(await picker.locator('svg.lucide-circle-alert').count(), 0, 'Shared catalog capabilities load successfully');
      assert.ok(await picker.getByText('Shared Gemini', { exact: true }).isVisible());
      assert.ok(!(await picker.textContent()).includes('Local Shared'));
    } else if (ui.case === 'available') {
      assert.equal(await pickers.first().getByText(status, { exact: true }).count(), 0);
      assert.ok(await pickers.first().getByText('Gemini with a very long model display name', { exact: true }).isVisible());
    } else {
      const first = pickers.first();
      const tag = await ui.t('newChat.modelSelector.source.unavailable');
      assert.ok(await first.getByText('google/gemini-4-argon', { exact: true }).isVisible(), 'Plain model id on the button');
      assert.ok((await first.textContent()).includes(tag), 'Unavailable status stays on the model');
      assert.ok(!(await first.textContent()).includes(status), 'The explanation is not repeated on the button');
      assert.ok((await first.getAttribute('title'))?.includes(status), 'The explanation is in the hover title');
      const box = await first.boundingBox();
      assert.ok(box && Math.abs(box.height - 36) < 1, 'Single-line 36px field');
    }
    if (ui.case === 'stored-backups') {
      assert.equal(await page.locator('[data-model-settings-fixture] button').count(), 1);
    }
  },
};
