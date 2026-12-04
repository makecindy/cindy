import assert from 'node:assert/strict';

/** Orca Lead / Worker messages on the reply side: sender row, rail, five-line preview (message-source.md 2026-12-04). */
export default {
  name: 'agent-message', entry: './agent-message-fixture.tsx', viewport: { width: 820, height: 1180 },
  real: 'UserMessage with host-stamped Orca origins: AgentMessage, UserAgentMessage, agentMessageSender, MarkdownRenderer, MessageActionBar',
  notCovered: 'Selecting a Worker in the collaboration panel (no team loaded), cross-device file reads and real task navigation',
  cases: {
    default: { about: 'Own message, folded long Worker report, short report, automatic and failed reports, merged reports, Lead message' },
    expanded: { about: 'The long Worker report expanded from its sender row' },
    narrow: { about: 'Phone-width column: sender row, rail and fade stay inside 390px', viewport: { width: 390, height: 1400 } },
  },
  async check(page, ui) {
    const messages = page.locator('[data-agent-message]');
    assert.equal(await messages.count(), 6, 'six agent messages render on the reply side');
    const long = page.locator('[data-fixture-row="long"] [data-agent-message]');
    const body = long.locator('[data-agent-message-body]');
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
