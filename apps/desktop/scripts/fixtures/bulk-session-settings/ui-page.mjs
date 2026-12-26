import archived from '../archived-orca-workers/ui-page.mjs';

export default {
  name: 'bulk-session-settings',
  entry: './fixture.tsx',
  viewport: { width: 920, height: 640 },
  real: 'Session selection, bulk settings dialog, permission preview and results',
  notCovered: 'Synthetic host, no user database or live agents',
  stubs: archived.stubs,
  cases: {
    default: { about: 'Three sessions with different outcomes' },
    model: { about: 'Change models without changing permissions' },
    combined: { about: 'Normalize permissions after changing agent and separate deferred switches' },
  },
  async check(page, ui) {
    const button = name => page.getByRole('button', { name, exact: true });
    await page.locator('[data-session-id="docs"]').first().click({ modifiers: ['Shift'] });
    await button('全选当前列表中的可见任务').click();
    await ui.capture('selection');
    await button('批量修改配置').click();
    if (ui.case !== 'model') await page.getByLabel('修改权限模式', { exact: true }).check();
    if (ui.case === 'combined' || ui.case === 'model') {
      if (ui.case === 'combined') {
        await page.getByText('默认权限', { exact: true }).click();
        await page.locator('[data-permission-mode="acceptEdits"]').click();
      }
      await page.getByLabel('修改 Agent 和模型', { exact: true }).check();
      await page.locator('button[aria-haspopup="listbox"]').last().click();
      await ui.capture('picker');
      await page.getByText('Demo Codex', { exact: true }).filter({ visible: true }).click();
      if (ui.case === 'combined') await page.getByText('默认权限', { exact: true }).waitFor();
      await button('预览变更').click();
      await page.getByText(/Pi .* → Codex .*fixture-codex/).waitFor();
      await ui.capture('combined');
      await button('应用变更').click();
      await page.getByText('成功 1 · 待生效 2 · 未完成 0 · 跳过 0').waitFor();
      await page.getByText('切换待生效，请核对任务').first().waitFor();
      if (ui.case === 'combined') await page.getByText(/本次不修改权限/).first().waitFor();
      await ui.capture('pending');
      return;
    }
    await ui.capture('configure');
    await page.getByText('默认权限', { exact: true }).click();
    await page.locator('[data-permission-mode="bypassPermissions"]').click();
    await button('预览变更').click();
    await page.getByText('将提高 3 个任务的权限').waitFor();
    await ui.capture('elevation');
    await button('应用变更').click();
    await page.getByText('开启完全访问？', { exact: true }).waitFor();
    await button('返回').click();
    await button('返回').click();
    await page.getByText('完全访问', { exact: true }).click();
    await page.locator('[data-permission-mode="ask"]').click();
    await button('预览变更').click();
    await page.getByText('无需修改', { exact: true }).waitFor();
    await ui.capture('preview');
    await button('应用变更').click();
    await page.getByText('成功 1 · 待生效 0 · 未完成 1 · 跳过 1').waitFor();
    await ui.capture('results');
    await button('重新预览失败项').click();
    await page.getByText('已选 1 个', { exact: true }).waitFor();
    await page.getByText('无需修改', { exact: true }).waitFor();
    if (await button('应用变更').isEnabled()) throw new Error('A verified change must not be repeated');
    await button('返回').click();
    await button('预览变更').click();
    await page.getByText('已选 1 个', { exact: true }).waitFor();
    await button('取消').click();
  },
};
