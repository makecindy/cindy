import assert from 'node:assert/strict';

export default {
  name: 'agent-message', entry: './agent-message-fixture.tsx', viewport: { width: 820, height: 1180 },
  real: 'UserMessage with host-stamped Orca origins: AgentMessage, UserAgentMessage, agentMessageSender, MarkdownRenderer, MessageActionBar',
  notCovered: 'Selecting a Worker in the collaboration panel (no team loaded), cross-device file reads and real task navigation',
  cases: {
    default: { about: 'Own message, folded long Worker report, short report, automatic and failed reports, merged reports, Lead message' },
    'one-line': {
      about: 'Worker reports show only sender rows, including failed and merged reports',
      storage: { 'appearance.workerReports': 'oneLine' },
      viewport: { width: 390, height: 760 },
    },
    expanded: { about: 'The long Worker report expanded from its sender row' },
    narrow: { about: 'Phone-width column: sender row, rail and fade stay inside 390px', viewport: { width: 390, height: 1400 } },
  },
  async check(page, ui) {
    const messages = page.locator('[data-agent-message]');
    assert.equal(await messages.count(), 6, 'six agent messages render on the reply side');
    const long = page.locator('[data-fixture-row="long"] [data-agent-message]');
    const body = long.locator('[data-agent-message-body]');
    if (ui.case === 'one-line') {
      assert.equal(await messages.locator('[data-agent-message-body]').count(), 1, 'only Lead text remains');
      assert.equal(await messages.locator('[data-agent-message-toggle]').count(), 5);
      const failed = page.locator('[data-fixture-row="failed"]');
      for (const selector of ['[data-agent-message-glyph]', '[data-agent-auto-report="failed"]']) {
        assert.ok(await failed.locator(selector).evaluate((el) => {
          const probe = document.createElement('span');
          probe.style.color = 'var(--error-fg)';
          document.body.append(probe);
          const matches = getComputedStyle(el).color === getComputedStyle(probe).color;
          probe.remove();
          return matches;
        }));
      }
      for (const row of ['long', 'short', 'auto', 'failed', 'batch']) {
        const message = page.locator(`[data-fixture-row="${row}"] [data-agent-message]`);
        const toggle = message.locator('[data-agent-message-toggle]');
        assert.ok((await message.boundingBox()).height <= 24, 'only the sender row is visible');
        await toggle.click();
        assert.equal(await message.locator('[data-agent-message-body="full"]').count(), 1);
        await toggle.click();
        assert.equal(await message.locator('[data-agent-message-body]').count(), 0);
      }
      return;
    }
    assert.equal(await body.getAttribute('data-agent-message-body'), 'folded', 'a long report folds');
    assert.ok((await body.boundingBox()).height < 140, 'the folded body keeps about five lines');
    for (const row of ['short', 'auto', 'failed', 'lead']) {
      assert.equal(await page.locator(`[data-fixture-row="${row}"] [data-agent-message-toggle]`).count(), 0, `${row}: no expand control`);
    }
    assert.equal(await page.locator('[data-fixture-row="auto"] [data-agent-auto-report="done"]').count(), 1);
    assert.equal(await page.locator('[data-fixture-row="failed"] [data-agent-auto-report="failed"]').count(), 1);
    const colors = await page.evaluate(() => {
      const rail = document.querySelector('[data-fixture-row="failed"] [data-agent-message-rail]');
      const probe = document.createElement('span');
      probe.style.color = 'var(--error-fg)';
      document.body.append(probe);
      const error = getComputedStyle(probe).color;
      probe.remove();
      return { rail: getComputedStyle(rail).backgroundColor, error };
    });
    assert.equal(colors.rail, colors.error, 'a failed report draws its rail in --error-fg');
    const text = await page.locator('[data-fixture-row="auto"] [data-agent-message-body]').innerText();
    assert.ok(!text.includes('Auto-bridged'), 'the host line is not shown');
    if (ui.case === 'expanded') {
      await long.locator('[data-agent-message-toggle]').click();
      assert.equal(await body.getAttribute('data-agent-message-body'), 'full');
      assert.ok((await body.boundingBox()).height > 200, 'the whole report shows after expanding');
      await ui.capture('expanded');
    }
  },
};
