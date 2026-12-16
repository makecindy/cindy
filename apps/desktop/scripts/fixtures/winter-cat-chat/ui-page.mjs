export default {
  name: 'winter-cat-chat',
  entry: './cat-fixture.tsx',
  viewport: { width: 1040, height: 760 },
  real: 'WinterMascot, WinterCatArt, PluginMascotPopover, PluginUiView, McpAppCard, native dialog and Radix focus handling',
  notCovered: 'Synthetic roster, contribution updates and iframe transport. No real plugin sandbox, account or messages.',
  cases: {
    default: { about: 'Plugin is disabled' },
    missing: { about: 'No installed plugin' },
    unauthorized: { about: 'Plugin is awaiting approval' },
    approved: { about: 'An approved plugin reveals its action and keeps its live view across fullscreen Escape' },
    daily: { about: 'Outside the holiday season, a draggable static cat opens the approved view' },
  },
  async check(page, ui) {
    const label = await ui.t('settings.appearance.limitedAppearance.catChat.title');
    if (ui.case === 'missing') {
      const original = page.locator('.winter-mascot');
      await original.waitFor();
      if (await original.getAttribute('aria-hidden') !== 'true') throw new Error('Unexpected chat action');
      const box = await original.boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(400);
      if (await page.getByRole('dialog').count()) throw new Error('Missing plugin opened a panel');
      await ui.capture('original');
      return;
    }
    const cat = page.getByRole('button', { name: label, exact: true });
    const waitForCatFocus = () => page.locator('.winter-mascot:focus').waitFor({ timeout: 1000 });
    const approved = ui.case === 'approved' || ui.case === 'daily';
    if (approved) {
      await page.evaluate(() => {
        const src = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
        Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
          ...src,
          set(value) {
            if (value.split('?')[0] !== 'cindy-mcp-app://cat-fixture/sandbox') return src.set.call(this, value);
            Object.defineProperty(HTMLIFrameElement.prototype, 'src', src);
            this.addEventListener('load', () => { this.contentWindow.postMessage = () => {}; }, { capture: true, once: true });
            this.srcdoc = `<meta name="color-scheme" content="${window.__uiPage.ctx.theme}">
              <style>body{background:Canvas;color:CanvasText;font:14px system-ui}</style>已授权的插件视图 · 验收样本`;
          },
        });
      });
    }
    if (ui.case === 'daily') {
      await cat.locator('.lucide-cat').waitFor();
      if (await cat.locator('.winter-powder-air, .winter-cat-perched').count()) throw new Error('Unexpected holiday art');
      const box = await cat.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 48, box.y - 10, { steps: 6 });
      await page.mouse.up();
      if (await cat.getAttribute('aria-expanded') !== 'false' || (await cat.boundingBox()).x - box.x < 30)
        throw new Error('Daily cat drag did not reposition cleanly');
      await ui.capture('daily');
      await cat.locator('.lucide-cat').click();
    } else {
      await cat.focus();
      await cat.press('Enter');
    }
    const dialog = page.getByRole('dialog', { name: label });
    await dialog.waitFor();
    if (approved) {
      const frame = dialog.locator('iframe');
      await frame.waitFor();
      await page.waitForFunction(() => getComputedStyle(document.querySelector('iframe')).opacity === '1');
      await ui.capture('inline');
      const original = await frame.elementHandle();
      await frame.evaluate(element => window.dispatchEvent(new MessageEvent('message', {
        source: element.contentWindow,
        data: { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { displayMode: 'fullscreen' } },
      })));
      await page.locator('dialog:modal [data-exit-fullscreen]:focus').waitFor();
      await ui.capture('fullscreen');
      await page.keyboard.press('Escape');
      await page.locator('dialog:modal').waitFor({ state: 'hidden' });
      if (!await original.evaluate(element => element.isConnected && element.closest('dialog')?.role === 'region') ||
          await cat.getAttribute('aria-expanded') !== 'true') throw new Error('Fullscreen Escape dismissed the plugin');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await waitForCatFocus();
      return;
    }
    const state = ui.case === 'unauthorized' ? 'unauthorized' : 'disabled';
    if (await dialog.getByRole('status').textContent() !== await ui.t(`settings.appearance.limitedAppearance.catChat.${state}`))
      throw new Error('Wrong plugin empty state');
    if (await cat.getAttribute('aria-expanded') !== 'true') throw new Error('Cat did not open');
    await ui.capture('open');
    const editor = page.getByRole('textbox', { name: '外部输入框' });
    for (const action of ['click', 'focus']) {
      await editor[action]();
      await dialog.waitFor({ state: 'hidden' });
      await page.keyboard.type('a');
      if (await editor.inputValue() !== 'a') throw new Error('Editor lost focus after ' + action);
      await editor.clear();
      await cat.press('Enter');
      await dialog.waitFor();
    }
    for (const edge of ['top', 'left', 'right', 'bottom']) {
      await page.getByLabel('锚点位置').selectOption(edge);
      await page.waitForTimeout(120);
      const box = await dialog.boundingBox();
      const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      if (!box || box.x < 0 || box.y < 0 || box.x + box.width > viewport.width + 1 || box.y + box.height > viewport.height + 1)
        throw new Error('Panel outside viewport at ' + edge);
      await ui.capture(edge);
    }
    await dialog.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await waitForCatFocus();
    await cat.press('Space');
    await dialog.waitFor();
    await page.getByRole('button', { name: await ui.t('settings.appearance.limitedAppearance.catChat.close'), exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await waitForCatFocus();
    const box = await cat.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2 - 60, { steps: 8 });
    await page.waitForTimeout(80);
    if (!await cat.evaluate(element => element.hasAttribute('data-held'))) throw new Error('Dragging did not lift the original cat');
    await page.mouse.up();
    await page.waitForTimeout(400);
    if (await cat.getAttribute('aria-expanded') !== 'false') throw new Error('Drag opened chat');
    const landed = await cat.boundingBox();
    await page.mouse.click(landed.x + landed.width / 2, landed.y + landed.height / 2);
    await dialog.waitFor();
    const before = await dialog.boundingBox();
    const grip = await cat.boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2 + 30, grip.y + grip.height / 2 - 60, { steps: 8 });
    await page.waitForTimeout(100);
    const following = await dialog.boundingBox();
    if (!following || Math.abs(following.x - before.x) + Math.abs(following.y - before.y) < 10)
      throw new Error('Open panel did not follow dragged cat');
    await page.mouse.up();
    await dialog.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  },
};
