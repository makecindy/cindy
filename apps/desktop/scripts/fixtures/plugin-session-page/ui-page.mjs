import assert from 'node:assert/strict';

export default {
  name: 'plugin-session-page',
  entry: './fixture.tsx',
  viewport: { width: 920, height: 520 },
  real: 'PluginSessionContent, McpAppCard, plugin source icons and availability copy',
  notCovered: 'Chromium uses fixture host responses and a simulated Cindy transport. Provider authorization and native WebView behavior use the targeted tests.',
  cases: {
    default: { about: 'Unopened tasks create no page. The same native entry reports disabled and uninstalled plugins.' },
    readiness: { about: 'Only a foreground static page with a loaded document records a read. Startup errors and disabled pages remain unread.' },
  },
  async check(page, ui) {
    assert.equal(await page.locator('iframe').count(), 0);
    const state = page.getByTestId('page-open-count');
    assert.equal(await state.getAttribute('data-count'), '0');
    if (ui.case === 'readiness') {
      await page.clock.install();
      await page.evaluate(() => {
        Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
      });
      await page.getByRole('button', { name: '静态任务页' }).click();
      await page.frameLocator('iframe').getByText('静态文档', { exact: true }).waitFor();
      await page.waitForFunction(() => document.querySelector('iframe')?.style.opacity === '1');
      await ui.emit('agent-island:activity', ['fixture-static', 'fixture-init-error', 'fixture-disabled']
        .map(sessionId => ({ sessionId, phase: 'idle', attention: true })));
      assert.equal(await state.getAttribute('data-cleared'), '');
      await page.evaluate(() => {
        Reflect.deleteProperty(document, 'hasFocus');
        window.dispatchEvent(new Event('focus'));
      });
      await page.waitForFunction(() => document.querySelector('[data-testid="page-open-count"]')?.dataset.cleared === 'fixture-static');
      await ui.capture('static-ready');

      await page.getByRole('button', { name: '初始化失败页' }).click();
      await page.frameLocator('iframe').getByText('静态文档', { exact: true }).waitFor();
      await page.clock.runFor(370);
      await page.getByText(await ui.t('mcpApps.loadFailed'), { exact: true }).waitFor();
      assert.equal(await state.getAttribute('data-cleared'), 'fixture-static');
      await ui.capture('initialization-failed');

      await page.getByRole('button', { name: '季度回顾' }).click();
      await page.getByText(await ui.t('mcpApps.sessionDisabled'), { exact: true }).waitFor();
      assert.equal(await state.getAttribute('data-cleared'), 'fixture-static');
      assert.equal(await page.locator('iframe').count(), 0);
      await ui.capture('disabled-unread');
      return;
    }
    await page.getByRole('button', { name: '季度回顾' }).click();
    const disabled = page.getByText(await ui.t('mcpApps.sessionDisabled'), { exact: true });
    await disabled.waitFor();
    assert.equal(await page.getByTestId('page-open-count').getAttribute('data-count'), '1');
    await ui.capture('disabled');
    await page.getByRole('button', { name: '五月计划' }).click();
    const uninstalled = page.getByText(await ui.t('mcpApps.sessionUninstalled'), { exact: true });
    await uninstalled.waitFor();
    assert.equal(await disabled.count(), 0);
    assert.equal(await page.getByTestId('page-open-count').getAttribute('data-count'), '2');
    assert.equal(await page.locator('iframe').count(), 0);
    await ui.capture('uninstalled');
  },
};
