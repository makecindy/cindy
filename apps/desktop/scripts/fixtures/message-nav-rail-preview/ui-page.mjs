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
    earlier: { about: '长对话的较早占位：过滤后只显示较早的本人提问计数' },
    'earlier-none': { about: '较早占位没有本人提问：原位变淡、不弹提示' },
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
      const marker = page.locator('nav').getByText('⋯', { exact: true });
      await marker.waitFor();
      const row = marker.locator('..');
      const markerBefore = await row.boundingBox();
      const ticksBefore = await positions();
      const earlier = Number(await ticks.first().getAttribute('data-message-nav-index'));
      assert.ok(earlier > 2);
      await marker.hover();
      const card = page.locator('[data-radix-popper-content-wrapper]');
      await card.getByText(await ui.t('chat.messageNavRail.hiddenEarlier', { count: earlier }), { exact: true }).first().waitFor();
      await ui.capture('earlier-all');
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
      assert.deepEqual(await row.boundingBox(), markerBefore);
      assert.deepEqual(await positions(), ticksBefore);
      await marker.hover();
      if (ui.case === 'earlier') {
        await card.getByText(await ui.t('chat.messageNavRail.hiddenEarlierOwn', { count: 2 }), { exact: true }).first().waitFor();
        assert.equal(await marker.evaluate(el => getComputedStyle(el).opacity), '1');
      } else {
        assert.equal(await marker.evaluate(el => getComputedStyle(el).opacity), '0.4');
        // 阴性用例覆盖真实 tooltip 的 150ms 悬停延时，不能只检查刚移入时的瞬间。
        await page.waitForTimeout(200);
        assert.equal(await card.count(), 0);
      }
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
      // 按住他人刻度拖到另一条本人提问，受控预览不能被按下事件关掉。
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
    // Radix 另渲染一份 1×1 的读屏副本，截图和放大都以可见的弹层容器为准。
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
