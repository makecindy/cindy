import assert from 'node:assert/strict';
import organizationQuota from '../organization-quota/ui-page.mjs';
const { ['src/renderer/hooks/useClaudeSubscriptionUsage']: ignored, ...stubs } = organizationQuota.stubs;

const estimate = amount => ({ amount, currency: 'USD', approximate: true, kind: 'value-estimate' });
const messages = [
  { role: 'user', clientId: 'start', content: 'Hello' },
  ...['claude-opus-4-6', 'claude-opus-4-6[1m]'].map((model, index) => ({
    role: 'assistant', clientId: String(index), content: model,
    userTurnMoney: estimate(index ? 3 : 1),
    turnUsageDetails: {
      model, providerId: 'anthropic', billingSource: 'subscription',
      inputTokens: 9, outputTokens: 3, cacheReadTokens: 0, cacheCreateTokens: 0, totalTokens: 12,
      perModelCost: [{ model, money: estimate(index + 1) }],
    },
  })),
];

const measureRows = (trigger) => {
  const visibleRight = trigger.getBoundingClientRect().right;
  const rows = new Map();
  const walker = document.createTreeWalker(trigger, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const range = document.createRange();
    range.selectNodeContents(walker.currentNode);
    const { right, top, height } = range.getBoundingClientRect();
    const key = Math.round((top + height / 2) / 10);
    const row = rows.get(key) ?? { right: 0, separators: [] };
    row.right = Math.max(row.right, right);
    rows.set(key, row);
  }
  for (const separator of trigger.querySelectorAll('[aria-hidden="true"]')) {
    const { left, top, height } = separator.getBoundingClientRect();
    if (left < visibleRight - 0.5) rows.get(Math.round((top + height / 2) / 10))?.separators.push(left);
  }
  return [...rows.values()].map(({ right, separators }) => ({
    right,
    trailingSeparator: separators.some((left) => left >= right),
  }));
};

export default {
  name: 'claude-quota-warning',
  entry: './quota-fixture.tsx',
  viewport: { width: 720, height: 400 },
  real: 'TodaySpendChip, useClaudeSubscriptionUsage, QuotaHoverCard, translations and themes',
  notCovered: 'Live accounts and remote transport; all quota and task costs are synthetic.',
  stubs: {
    ...stubs,
    'src/renderer/lib/makerChatStore': `
      const empty = { messages: [] };
      export const makerChatStore = {
        getSnapshot: () => window.__uiPage.ctx.data.snapshot ?? empty,
        hasClearedHistory: () => false,
        subscribe: () => () => {},
      };`,
    'src/renderer/hooks/useClaudeOAuthConnected': 'export const useClaudeOAuthConnected = () => true;',
    'src/renderer/hooks/useClaudeAccountUsage': 'export const useClaudeAccountUsage = () => null;',
    'src/renderer/hooks/useSessionUsageMoney': `const money = { amount: 8.15, currency: 'USD', approximate: true, kind: 'value-estimate' }; export const useSessionUsageMoney = () => ({ actualMoney: null, estimatedValueMoney: money, totalMoney: money });`,
  },
  cases: {
    'turn-aliases': {
      about: 'One turn spans two context windows of the same subscription model',
      viewport: { width: 720, height: 900 }, data: { totalUsed: 76, snapshot: { messages } },
    },
    'official-plan-name': { about: 'Official Ultra display name wins over the native pro machine code', data: { totalUsed: 76, planDisplayName: 'Ultra' } },
    'official-plan-name-narrow': { about: 'Official Ultra display name at 320-pixel content width', viewport: { width: 320, height: 400 }, data: { totalUsed: 76, planDisplayName: 'Ultra' } },
    default: { about: 'Hidden total week is shown in yellow, with neutral task value', data: { totalUsed: 76 } },
    normal: { about: 'Healthy total week stays compact', data: { totalUsed: 20 } },
    critical: { about: 'Only the depleted total-week percentage turns red', data: { totalUsed: 95 } },
    rejected: { about: 'Request rejection is a separate red status with quota details', data: { totalUsed: 76, rejected: true } },
    narrow: { about: 'Extra total-week warning at narrow desktop width', viewport: { width: 320, height: 400 }, data: { totalUsed: 76 } },
    'wrapped-rows': { about: 'Rows stay right-aligned without a dangling separator at every wrapping width', data: { totalUsed: 76 } },
    days: { about: 'Weekly window resets in 4 days 1 hour: the chip keeps the hour instead of rounding the day up', data: { totalUsed: 76, resetInDays: 4 } },
  },
  async ready(page) {
    await page.getByTestId('task-usage-trigger').getByText(/75%/).waitFor();
  },
  async check(page, ui) {
    const trigger = page.getByTestId('task-usage-trigger');
    if (ui.case === 'turn-aliases') {
      await trigger.hover();
      const turn = page.getByTestId('quota-turn-usage');
      await turn.getByText('claude-opus-4-6', { exact: true }).waitFor();
      assert.equal(await turn.getByTestId('quota-model-cost-breakdown').count(), 0);
      assert.match(await turn.innerText(), /\$3\.00/);
      assert.match(await turn.innerText(), /\b24\b/);
      await ui.capture('latest-turn', { locator: page.getByTestId('quota-hover-card') });
      return;
    }
    assert.ok(!(await trigger.getAttribute('class')).includes('error-fg'));
    const box = await trigger.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= await page.evaluate(() => window.innerWidth), 'quota chip stays inside the viewport');
    if (ui.case === 'wrapped-rows') {
      const rowCounts = new Set();
      for (let width = 720; width >= 240; width -= 8) {
        await page.setViewportSize({ width, height: 400 });
        const rows = await trigger.evaluate(measureRows);
        rowCounts.add(rows.length);
        for (const row of rows) {
          assert.equal(row.trailingSeparator, false, `no separator after the last item of a row at ${width}px`);
          assert.ok(Math.abs(row.right - rows[0].right) < 1, `row right edges line up at ${width}px`);
        }
      }
      assert.ok(rowCounts.has(1) && rowCounts.has(2), `widths cover one and two rows: ${[...rowCounts]}`);
      await page.setViewportSize({ width: 360, height: 400 });
      await ui.capture('two-rows');
      return;
    }
    const total = await ui.t('todaySpend.claude.totalWeeklyLabel');
    assert.equal((await trigger.textContent()).includes(total), ui.case !== 'normal');
    assert.equal(await trigger.locator('[class*="error-fg"]').count(), ui.case === 'rejected' ? 1 : 0);
    if (ui.case === 'days') {
      const duration = `4${await ui.t('todaySpend.unit.day')} 1${await ui.t('todaySpend.unit.hour')}`;
      const chip = (await trigger.textContent()) ?? '';
      assert.ok(chip.includes(duration), `chip keeps the hour: ${chip}`);
      assert.ok(!chip.includes(`5${await ui.t('todaySpend.unit.day')}`), `chip must not round the day up: ${chip}`);
      await ui.capture('chip');
      await trigger.hover();
      const card = page.getByTestId('quota-hover-card');
      await card.waitFor();
      const resetIn = await ui.t('quotaCard.resetIn', { duration });
      assert.ok(((await card.textContent()) ?? '').includes(resetIn), `hover card reads ${resetIn}`);
    }
    if (ui.case === 'rejected' || ui.case.startsWith('official-plan-name')) {
      await ui.capture('chip');
      await trigger.hover();
      await page.getByTestId('quota-hover-card').waitFor();
      if (ui.case.startsWith('official-plan-name')) {
        const card = page.getByTestId('quota-hover-card');
        await card.getByText('Ultra', { exact: true }).waitFor();
        assert.equal(await card.getByText('Pro', { exact: true }).count(), 0);
        await ui.capture('official-plan-name');
      }
    }
  },
};
