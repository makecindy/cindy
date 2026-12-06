import assert from 'node:assert/strict';
import organizationQuota from '../organization-quota/ui-page.mjs';
const { ['src/renderer/hooks/useClaudeSubscriptionUsage']: ignored, ...stubs } = organizationQuota.stubs;
export default {
  name: 'claude-quota-warning',
  entry: './quota-fixture.tsx',
  viewport: { width: 720, height: 400 },
  real: 'TodaySpendChip, useClaudeSubscriptionUsage, QuotaHoverCard, translations and themes',
  notCovered: 'Live accounts and remote transport; all quota and task costs are synthetic.',
  stubs: {
    ...stubs,
    'src/renderer/hooks/useClaudeOAuthConnected': 'export const useClaudeOAuthConnected = () => true;',
    'src/renderer/hooks/useClaudeAccountUsage': 'export const useClaudeAccountUsage = () => null;',
    'src/renderer/hooks/useSessionUsageMoney': `const money = { amount: 8.15, currency: 'USD', approximate: true, kind: 'value-estimate' }; export const useSessionUsageMoney = () => ({ actualMoney: null, estimatedValueMoney: money, totalMoney: money });`,
  },
  cases: {
    'official-plan-name': { about: 'Official Ultra display name wins over the native pro machine code', data: { totalUsed: 76, planDisplayName: 'Ultra' } },
    'official-plan-name-narrow': { about: 'Official Ultra display name at 320-pixel content width', viewport: { width: 320, height: 400 }, data: { totalUsed: 76, planDisplayName: 'Ultra' } },
    default: { about: 'Hidden total week is shown in yellow, with neutral task value', data: { totalUsed: 76 } },
    collapsed: { about: 'Collapsed label keeps the total-week alarm visible before hover', data: { totalUsed: 76, collapsed: true } },
    'collapsed-normal': { about: 'Collapsed label without an alarm stays a short summary', data: { totalUsed: 20, collapsed: true } },
    'collapsed-rejected': { about: 'Collapsed label keeps the rejection status next to the alarm', data: { totalUsed: 76, rejected: true, collapsed: true } },
    'collapsed-narrow': { about: 'Collapsed label at 320-pixel content width still shows the alarm', viewport: { width: 320, height: 400 }, data: { totalUsed: 76, collapsed: true } },
    normal: { about: 'Healthy total week stays compact', data: { totalUsed: 20 } },
    critical: { about: 'Only the depleted total-week percentage turns red', data: { totalUsed: 95 } },
    rejected: { about: 'Request rejection is a separate red status with quota details', data: { totalUsed: 76, rejected: true } },
    narrow: { about: 'Extra total-week warning at narrow desktop width', viewport: { width: 320, height: 400 }, data: { totalUsed: 76 } },
    days: { about: 'Weekly window resets in 4 days 1 hour: the chip keeps the hour instead of rounding the day up', data: { totalUsed: 76, resetInDays: 4 } },
  },
  async ready(page) {
    await page.getByTestId('task-usage-trigger').waitFor();
    // 收起态摘要按告警优先, 首屏可能只显示总周限(24%), 不一定有 75%。
    await page.waitForFunction(() => /%/.test(
      document.querySelector('[data-testid="task-usage-trigger"]')?.textContent ?? '',
    ));
  },
  async check(page, ui) {
    const trigger = page.getByTestId('task-usage-trigger');
    const totalWeekly = await ui.t('todaySpend.claude.totalWeeklyLabel');
    const temporarilyLimited = await ui.t('todaySpend.claude.temporarilyLimited');
    if (ui.case.startsWith('collapsed')) {
      await ui.capture('chip');
      const compact = (await trigger.textContent()) ?? '';
      const taskPrefix = (await ui.t('todaySpend.codex.sessionValueLabel', { cost: '' })).trim();
      if (ui.case === 'collapsed-normal') {
        // 正常态: 只留一段短摘要(最近的窗口), 不挤占输入区。
        assert.ok(compact.includes('75%'), `compact label keeps the nearest quota: ${compact}`);
        assert.equal(compact.includes(totalWeekly), false);
      } else {
        // 告警态: 未悬停的底栏就要能认出总周额度预警(24%)。
        assert.ok(compact.includes(totalWeekly), `compact label keeps the total-week alarm: ${compact}`);
        assert.ok(compact.includes('24%'), `compact label keeps the remaining percent: ${compact}`);
      }
      if (ui.case === 'collapsed-rejected') {
        assert.ok(compact.includes(temporarilyLimited), `compact label keeps the rejection: ${compact}`);
        assert.equal(await trigger.locator('[class*="error-fg"]').count(), 1);
      }
      assert.equal(compact.includes(taskPrefix), false);
      assert.equal(await page.evaluate(() => localStorage.getItem('usageChip.collapsed')), 'true');
      await trigger.hover();
      const card = page.getByTestId('quota-hover-card');
      await card.waitFor();
      assert.ok(((await card.textContent()) ?? '').includes(taskPrefix));
      assert.equal(await page.evaluate(() => localStorage.getItem('usageChip.collapsed')), 'true');
      await ui.capture('collapsed-hover');
      return;
    }
    assert.ok(!(await trigger.getAttribute('class')).includes('error-fg'));
    const box = await trigger.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= await page.evaluate(() => window.innerWidth), 'quota chip stays inside the viewport');
    const total = await ui.t('todaySpend.claude.totalWeeklyLabel');
    assert.equal((await trigger.textContent()).includes(total), ui.case !== 'normal');
    assert.equal(await trigger.locator('[class*="error-fg"]').count(), ui.case === 'rejected' ? 1 : 0);
    if (ui.case === 'days') {
      // 剩 4天1小时: 胶囊必须带小时段, 不能向上取整成「5天」(与悬浮窗同串)。
      // 期望值按当前语言拼, 换 --locale 时断言跟着走。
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
