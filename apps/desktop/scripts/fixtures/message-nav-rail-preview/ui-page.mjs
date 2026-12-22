import assert from 'node:assert/strict';

export default {
  name: 'message-nav-rail-preview',
  entry: './fixture.tsx',
  viewport: { width: 720, height: 420 },
  real: 'MessageNavRail hover preview with the production entry projection, chat source labels, tooltip, typography and theme',
  notCovered: 'Full MessageStream scrolling and live message sources; the chat history comes from the fixture',
  cases: {
    default: { about: '悬停本人的提问：首行写「你」，问题在与用户气泡同色的圆角框里' },
    filter: { about: '混合导航的过滤：固定位置、淡化和吸附' },
    earlier: { about: '长对话可滚动导轨（70% 限高、无折叠省略号）：过滤后保持刻度对齐' },
    'earlier-none': { about: '长对话可滚动导轨（前半段无本人提问）：过滤后保持刻度对齐与淡化' },
    single: { about: '单人任务不预留过滤入口' },
    worker: { about: '悬停 Orca Worker 的回报：首行写聊天同款来源，正文次级色，不加框' },
  },
  async check(page, ui) {
    const ticks = page.locator('[data-message-nav-index]');
    const positions = () => ticks.evaluateAll(nodes => nodes.map(n => {
      const { x, y, width, height } = n.getBoundingClientRect();
      return { x, y, width, height };
    }));
    const toggle = page.locator('nav button[aria-pressed]');
    if (ui.case === 'single') {
      await ticks.first().waitFor();
      assert.equal(await toggle.count(), 0);
      return;
    }
    if (ui.case === 'earlier' || ui.case === 'earlier-none') {
      const list = page.locator('[data-testid="message-nav-rail-list"]');
      await list.waitFor();
      assert.equal(await list.getAttribute('data-scrollable'), 'true');
      assert.equal(await page.locator('nav').getByText('⋯', { exact: true }).count(), 0);
      const mountedCount = await ticks.count();
      assert.ok(mountedCount > 0 && mountedCount < 60, `expected virtualized window (< 60), got ${mountedCount}`);
      const trackHeight = await list.evaluate(el => el.scrollHeight);
      assert.equal(trackHeight, 60 * 9);
      await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await page.locator('[data-message-nav-index="59"]').waitFor();
      await list.evaluate(el => { el.scrollTop = 0; });
      await page.locator('[data-message-nav-index="0"]').waitFor();
      const listBox = await list.boundingBox();
      assert.ok(listBox && listBox.height < 420 * 0.8);
      const ticksBefore = await positions();
      await ui.capture('earlier-all');
      await list.hover();
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
      assert.deepEqual(await positions(), ticksBefore);
      await ui.capture('earlier-filtered');
      return;
    }
    if (ui.case === 'filter') {
      await toggle.waitFor();
      const before = await positions();
      const toggleBefore = await toggle.boundingBox();
      assert.equal(await toggle.evaluate(el => getComputedStyle(el).opacity), '0');
      await ticks.first().hover();
      assert.equal(await toggle.evaluate(el => getComputedStyle(el).opacity), '1');
      await ui.capture('before-filter');
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
      assert.deepEqual(await positions(), before);
      assert.deepEqual(await toggle.boundingBox(), toggleBefore);
      const dimmed = ticks.nth(1);
      assert.equal(await dimmed.getAttribute('tabindex'), '-1');
      assert.equal(await dimmed.locator('span').evaluate(el => getComputedStyle(el).opacity), '0.26');
      await ticks.first().hover();
      const anchor = await page.locator('[data-radix-popper-content-wrapper] .line-clamp-2').first().elementHandle();
      await dimmed.hover();
      const card = page.locator('[data-radix-popper-content-wrapper]').filter({ hasText: '这次重构对移动端有影响吗？' });
      await card.first().waitFor();
      await ui.capture('snap');
      assert.equal(await anchor.evaluate(el => el.isConnected), true, '跨同目标的淡刻度时不重建预览');
      await ticks.nth(2).hover();
      await page.locator('[data-radix-popper-content-wrapper]').getByText('还剩哪些没做完？').first().waitFor();
      assert.equal(await anchor.evaluate(el => el.isConnected), true, '切换吸附目标时同一预览浮层连续显示');
      await dimmed.hover();
      await card.first().waitFor();
      await dimmed.click();
      assert.equal(await page.locator('[data-ui-page-subject]').getAttribute('data-jumped'), 'own');
      const next = await ticks.nth(2).boundingBox();
      await dimmed.hover();
      await card.first().waitFor();
      await page.mouse.down();
      await page.mouse.move(next.x + next.width / 2, next.y + next.height / 2);
      await page.locator('[data-radix-popper-content-wrapper]').getByText('还剩哪些没做完？').first().waitFor();
      await page.mouse.up();
      assert.equal(await page.locator('[data-ui-page-subject]').getAttribute('data-jumped'), 'third');
      await page.mouse.move(300, 100);
      await page.waitForFunction(() => {
        const nav = document.querySelector('nav');
        return nav !== null && getComputedStyle(nav).opacity === '0.4';
      });
      assert.equal(await toggle.evaluate(el => getComputedStyle(el).opacity), '1');
      assert.equal(await toggle.evaluate(el => getComputedStyle(el.closest('nav')).opacity), '0.4');
      await ui.capture('filtered-idle-visible');
      await ticks.first().hover();
      await toggle.click();
      assert.deepEqual(await positions(), before);
      assert.deepEqual(await toggle.boundingBox(), toggleBefore);
      return;
    }
    const own = ui.case === 'default';
    await page.locator(`[data-message-nav-index="${own ? 0 : 1}"]`).hover();
    const card = page.locator('[data-radix-popper-content-wrapper]');
    await card.getByText(own ? '这次重构对移动端有影响吗？' : '桌面端检查完成', { exact: !own }).first().waitFor();
    if (own) {
      const clamp = card.locator('.line-clamp-2').first();
      const geometry = await clamp.evaluate(el => ({ height: el.getBoundingClientRect().height, line: parseFloat(getComputedStyle(el).lineHeight), scrollHeight: el.scrollHeight }));
      assert.ok(Math.abs(geometry.height - 2 * geometry.line) < 1 && geometry.scrollHeight > geometry.height, '显示恰好两行，更多正文截断');
    }
    await ui.capture(own ? 'own' : 'worker');
    const heading = own ? await ui.t('chat.messageNavRail.you') : await ui.t('chat.userMessage.orcaFromWorker');
    await card.getByText(heading).first().waitFor();
  },
};
