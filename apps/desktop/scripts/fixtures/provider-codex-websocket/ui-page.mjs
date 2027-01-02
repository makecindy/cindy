import assert from 'node:assert/strict';

export default {
  name: 'provider-codex-websocket',
  entry: './fixture.tsx',
  viewport: { width: 900, height: 1000 },
  real: '自定义供应商 Codex 设置中的 Responses WebSocket 传输复选框及保存序列化',
  notCovered: '仅使用夹具凭据和宿主更新；不覆盖真实供应商请求、WebSocket 握手或磁盘持久化。',
  cases: {
    default: { about: '打开 Codex 高级设置并勾选 Responses WebSocket 传输' },
  },
  async check(page, ui) {
    await page.waitForFunction(
      () => document.querySelector('input[type=password]')?.value === 'fixture-codex-key',
    );
    const connectionAdvanced = await ui.t('settings.providers.custom.advanced.label');
    await page.getByRole('button', { name: connectionAdvanced, exact: true }).click();
    const runtimeAdvanced = await ui.t('settings.providers.custom.fields.runtimeAdvanced');
    await page.getByRole('button', { name: runtimeAdvanced, exact: true }).click();
    const checkbox = page.locator(
      'input[type="checkbox"][data-settings-search-action*="WebSocket"]',
    );
    await checkbox.waitFor({ state: 'attached' });
    await checkbox.scrollIntoViewIfNeeded();
    assert.equal(await checkbox.isChecked(), true);
    const hint = await ui.t('settings.providers.custom.fields.runtimeSupportsWebSocketsHint');
    await page.getByText(hint, { exact: true }).scrollIntoViewIfNeeded();
    assert.equal(await page.getByText(hint, { exact: true }).count(), 1);
    await ui.capture('websocket-enabled', { locator: page.getByRole('dialog') });
    await checkbox.click();
    assert.equal(await checkbox.isChecked(), false);
    await checkbox.click();
    assert.equal(await checkbox.isChecked(), true);
    await ui.capture('final', { locator: page.getByRole('dialog') });
    const save = await ui.t('settings.providers.custom.save');
    await page.getByRole('button', { name: save, exact: true }).click();
    await page.waitForFunction(() => Boolean(window.webSocketEvidence?.config));
    const saved = await page.evaluate(() => window.webSocketEvidence);
    assert.equal(saved.config.runtimes.codex.supportsWebSockets, true);
  },
};
