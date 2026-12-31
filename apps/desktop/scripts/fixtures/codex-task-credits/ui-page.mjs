import assert from 'node:assert/strict';
import organizationQuota from '../organization-quota/ui-page.mjs';

const { ['src/renderer/hooks/useAccountUsage']: accountUsage, ['src/renderer/hooks/useRemoteDeviceUsage']: remoteUsage, ...stubs } = organizationQuota.stubs;
export default {
  name: 'codex-task-credits',
  entry: './fixture.tsx',
  viewport: { width: 720, height: 485 },
  real: 'TodaySpendChip, ContextCapacityRing, SessionSubscriptionAccountProvider, quota formatting, translations and themes',
  notCovered: 'Subscription account and model calls are simulated. No OpenAI account is used.',
  stubs: {
    ...stubs,
    'src/renderer/hooks/useCodexContextWindow': 'export const useCodexContextWindow = () => null;',
    'src/renderer/hooks/useSessionUsageMoney': `
      export const useSessionUsageMoney = id => {
        const estimate = id === 'narrow' ? { amount: 8.15, currency: 'USD', kind: 'value-estimate', approximate: true } : null;
        return { actualMoney: null, estimatedValueMoney: estimate, totalMoney: estimate };
      };`,
    'src/renderer/lib/makerChatStore': 'const snapshot = { messages: [] }; export const makerChatStore = { getSnapshot: () => snapshot, hasClearedHistory: () => false, subscribe: () => () => {} };',
  },
  cases: {
    default: { about: 'The current account has run out of weekly quota and has credits' },
    mixed: { about: 'The current account has credits and the smart route has 0% subscription quota' },
    'no-credits': { about: 'Weekly quota is depleted and the account has no credits' },
    normal: { about: 'Weekly quota is available' },
    narrow: { about: 'Two countdowns, task estimate and context ring survive resizing the task footer' },
  },
  async ready(page) {
    await page.getByTestId('task-usage-trigger').getByText(/0%/).first().waitFor();
  },
  async check(page, ui) {
    const trigger = page.getByTestId('task-usage-trigger');
    if (ui.case === 'narrow') {
      await trigger.getByText(/8[.,]15/).waitFor();
      const ring = page.getByText('21%', { exact: true }).locator('..');
      const directory = page.getByText('sample-project-with-a-long-directory-name');
      for (const width of [720, 360, 320, 720]) {
        await page.setViewportSize({ width, height: ui.viewport.height });
        const box = await trigger.boundingBox();
        const context = await ring.boundingBox();
        const label = await directory.boundingBox();
        assert.ok(label.width > 0 && label.x + label.width <= box.x, 'working directory retains space');
        assert.ok(box.x + box.width <= context.x && context.x + context.width <= width, 'usage and context fit together');
        const segments = await trigger.evaluate(el => {
          const edge = el.getBoundingClientRect().right;
          return Array.from(el.querySelectorAll('[aria-hidden="true"]'), separator => {
            const segment = separator.parentElement;
            const range = document.createRange();
            range.selectNodeContents(segment);
            range.setEndBefore(separator);
            const { left, right, top, bottom } = range.getBoundingClientRect();
            const visibleSeparator = separator.getBoundingClientRect().left < edge - 0.5;
            return { text: range.toString(), left, right, top, bottom, visibleSeparator };
          });
        });
        assert.equal(segments.length, 3);
        assert.match(segments[0].text, /80%/);
        assert.match(segments[1].text, /40%/);
        assert.match(segments[2].text, /8[.,]15/);
        assert.ok(segments.every(s => s.left >= box.x - 1 && s.right <= box.x + box.width + 1 &&
          s.top >= box.y - 1 && s.bottom <= box.y + box.height + 1), 'complete segments stay in the trigger');
        const rows = new Set(segments.map(s => s.top));
        assert.equal(rows.size > 1, width < 720);
        for (const top of rows) {
          const row = segments.filter(s => s.top === top);
          const end = row.at(-1);
          assert.ok(row.slice(0, -1).every(s => s.visibleSeparator), 'adjacent segments are separated');
          assert.equal(end.visibleSeparator, false, 'no separator at the end of a row');
          assert.ok(Math.abs(end.right - box.x - box.width) < 1, 'each row ends at the same edge');
        }
        if (width < 720) await ui.capture('footer-' + width);
      }
      await page.setViewportSize(ui.viewport);
    }
    const showsCredits = ui.case === 'default' || ui.case === 'mixed';
    if (showsCredits) {
      const amount = await ui.t('modelGroups.overview.balance.creditsLeft', { left: 0, credits: new Intl.NumberFormat(ui.locale, { notation: 'compact', maximumFractionDigits: 1 }).format(32804.31) });
      assert.match(await trigger.getByText(amount, { exact: true }).getAttribute('class'), /quota-bar-warn/);
      assert.equal(await trigger.locator('[class*="quota-bar-crit"]').count(), 0);
    } else {
      assert.equal(await trigger.locator('[class*="quota-bar-crit"]').count(), ui.case === 'no-credits' ? 1 : 0);
    }
    await ui.capture('footer');
    await trigger.hover();
    const card = page.getByTestId('quota-hover-card');
    await card.waitFor();
    if (showsCredits) {
      const balance = new Intl.NumberFormat(ui.locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(32804.31);
      await card.getByText(await ui.t('todaySpend.codex.creditsLine', { credits: balance }), { exact: true }).waitFor();
    }
    await ui.capture('details');
  },
};
