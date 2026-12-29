import assert from 'node:assert/strict';

export default {
  name: 'context-capacity',
  entry: './context-capacity-fixture.tsx',
  viewport: { width: 560, height: 650 },
  real: 'PluginEngineUsageChip, QuotaHoverCard, ContextCapacityRing, ContextWindowBudgetChip and their real popovers',
  notCovered: 'Real model settings, remote writes and compaction. Uses fixture host data.',
  stubs: {
    'src/renderer/lib/modelDefinitions': 'export const getModelsForVendor = () => [];',
  },
  cases: {
    'remote-task-quota': { about: 'Remote task bound to the second account, original account paused', data: { usage: 'remote' } },
    'plugin-quotas': { about: 'ACP account quotas beside its reported context window', data: { usage: 'quotas' }, viewport: { width: 320, height: 420 } },
    'plugin-balance': { about: 'Zero available balance', data: { usage: 'balance' } },
    'plugin-missing': { about: 'Engine provides neither account nor context data', data: { usage: 'missing' } },
    'plugin-compaction': {
      about: 'Plugin engine near its reported 512K auto-compaction threshold inside a 1M window',
      data: { pluginCompaction: 'reported' },
    },
    'plugin-observed-compaction': {
      about: 'Plugin engine near its observed 512K auto-compaction threshold inside a 1M window',
      data: { pluginCompaction: 'observed' },
    },
    default: { about: 'One ring opens usage, manual compaction and window choices' },
    'claude-400k': { about: 'Claude 1M model defaults to 400K with 400K / 700K / 1M choices', data: { claude: true } },
    high: { about: 'Context nearly full', data: { high: true } },
    breakdown: {
      about: 'Context breakdown bar, category legend and clickable top items inside the ring popover',
      data: { high: true, breakdown: true },
      viewport: { width: 560, height: 760 },
    },
    codex: { about: 'Native Codex details above window choices', data: { codex: true } },
    'shared-provider': {
      about: 'Shared Codex provider with a 536K window and a local model limited to 272K',
      data: { codex: true, shared: true },
    },
    'received-claude': {
      about: 'Shared Claude route with a 600K recipient default and no applied window yet',
      data: { shared: true, received: true },
    },
    narrow: {
      about: 'Read-only task at 320px',
      data: { readOnly: true },
      viewport: { width: 320, height: 650 },
    },
    'narrow-editable': {
      about: 'Window controls and model settings at 320px',
      viewport: { width: 320, height: 650 },
    },
    unknown: {
      about: 'Missing route data keeps the ring and usage details',
      data: { unknown: true },
    },
  },
  async ready(page) {
    await page.getByTestId('context-footer').waitFor();
  },
  async check(page, ui) {
    if (ui.data.pluginCompaction) {
      const footer = page.getByTestId('context-footer');
      assert.equal(await footer.locator('[data-context-window-budget-chip]').count(), 0);
      const ring = footer.getByTestId('context-capacity-ring-trigger');
      await ring.waitFor();
      assert.equal(await ring.textContent(), '46%');
      assert.equal(await ring.locator('[data-compaction-threshold-tick="50"]').count(), 1);
      await ui.capture('entry', { locator: footer });
      await ring.hover();
      const card = page.getByRole('dialog');
      await card.waitFor();
      assert.equal(await card.locator('[data-compaction-threshold-marker="50"]').count(), 1);
      await card.getByTestId('plugin-compaction-section').waitFor();
      await ui.capture('details', { locator: card });
      return;
    }
    if (ui.data.usage) {
      const footer = page.getByTestId('context-footer');
      assert.equal(await footer.locator('[data-context-window-budget-chip]').count(), 0);
      if (ui.data.usage === 'missing') {
        assert.equal(await footer.innerText(), '—');
        return;
      }
      const trigger = footer.getByTestId('task-usage-trigger');
      await trigger.waitFor();
      assert.match(await footer.innerText(), /12%/);
      if (ui.data.usage === 'remote') {
        assert.match(await trigger.innerText(), /98%/);
        await ui.capture('entry', { locator: footer });
        await trigger.click();
        const card = page.getByTestId('quota-hover-card');
        await card.waitFor();
        assert.match(await card.innerText(), /98%/);
        await ui.capture('details', { locator: card });
        return;
      }
      assert.match(await trigger.innerText(), ui.data.usage === 'balance' ? /CNY\s*0[.,]00/ : /(?:6天|6d)[\s\S]*0%/);
      await ui.capture('entry', { locator: footer });
      if (ui.data.usage === 'balance') {
        await page.keyboard.press('Tab');
        assert.ok(await trigger.evaluate(button => button.matches(':focus-visible') && getComputedStyle(button).boxShadow !== 'none'));
        await page.keyboard.press('Enter');
      } else {
        await trigger.hover();
      }
      const card = page.getByTestId('quota-hover-card');
      await card.waitFor();
      if (ui.data.usage === 'quotas') {
        assert.match(await card.innerText(), /Gemini/);
        assert.match(await card.innerText(), /Archive/);
        assert.doesNotMatch(await card.innerText(), /91%/);
      }
      await ui.capture('details', { locator: card });
      return;
    }
    const ring = page.locator('[data-context-window-budget-chip]');
    if (ui.data.received) await ring.getByText('20%', { exact: true }).waitFor();
    else assert.equal(await ring.textContent(), ui.data.claude ? '40%' : ui.data.high ? '92%' : '12%');
    assert.equal(await page.getByRole('radiogroup').count(), 0);
    await ui.capture('entry', { locator: page.locator('[data-testid="context-footer"]') });
    await ring.hover();
    const card = page.getByRole('dialog');
    await card.waitFor();
    await card.hover();
    if (ui.data.breakdown) {
      await card.getByTestId('context-breakdown-section').waitFor();
    }
    await ui.capture('details', { locator: card });
    if (ui.case === 'codex') {
      const technical = card.locator('details:not([data-context-window-options]) > summary');
      await technical.click();
      await ui.capture('native-details', { locator: card });
      await technical.click();
    }
    if (ui.case === 'unknown') {
      assert.equal(await page.getByRole('radiogroup').count(), 0);
    } else {
      await page.locator('[data-context-window-options] > summary').click();
      const rows = page.getByRole('radio');
      assert.equal(await rows.count(), ui.data.shared ? 2 : 3);
      if (ui.case === 'narrow') assert.equal(await rows.first().isDisabled(), true);
    }
    await ui.capture('expanded', { locator: card });
    if (ui.data.received) {
      assert.equal(await card.getByRole('progressbar').getAttribute('aria-valuenow'), '20');
      assert.equal(await card.locator('[data-token="600000"]').getAttribute('aria-checked'), 'true');
      await card.locator('[data-token="1000000"]').click();
      await ring.getByText('12%', { exact: true }).waitFor();
      assert.equal(await card.getByRole('progressbar').getAttribute('aria-valuenow'), '12');
      await ui.capture('selected-1m', { locator: card });
    } else if (ui.data.shared) {
      const rows = page.getByRole('radio');
      assert.match(await rows.first().innerText(), /536K/);
      assert.match(await rows.last().innerText(), /1\.05M/);
      assert.equal(await rows.first().getAttribute('aria-checked'), 'true');
      await rows.last().click();
      await page.locator('[data-token="1050000"][aria-checked="true"]').waitFor();
      assert.equal(await ring.textContent(), '12%');
      assert.equal(await card.getByRole('progressbar').getAttribute('aria-valuenow'), '12');
      await ui.capture('selected-1050k', { locator: card });
      await rows.first().click();
      await page.locator('[data-token="536000"][aria-checked="true"]').waitFor();
    }
    if (ui.data.claude) {
      const rows = page.getByRole('radio');
      assert.match(await rows.nth(0).innerText(), /400K/);
      assert.match(await rows.nth(1).innerText(), /700K/);
      assert.match(await rows.nth(2).innerText(), /1M/);
      await rows.nth(2).click();
      await page.waitForFunction(() => document.querySelectorAll('[role="radio"]')[2]?.getAttribute('aria-checked') === 'true');
      await ui.capture('selected-1m', { locator: card });
    }
    const box = await card.boundingBox();
    const height = await page.evaluate(() => window.innerHeight);
    assert.ok(box && box.y >= -1 && box.y + box.height <= height + 1,
      `Expanded controls stay within the viewport: ${JSON.stringify(box)} / ${height}`);
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'hidden' });
    await ring.focus();
    await page.keyboard.press('Enter');
    await card.waitFor();
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'hidden' });
  },
};
