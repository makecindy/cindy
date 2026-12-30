export default {
  name: 'plugin-message-actions', entry: './fixture.tsx',
  viewport: { width: 760, height: 460 },
  real: 'MessageStream, AssistantMessage, MarkdownRenderer, MessageActionBar, PluginUiProvider, plugin message display and selection',
  notCovered: 'Electron process boundary and tool execution, covered by message action IPC tests',
  cases: {
    default: { about: 'Read one reply, add paragraph and table cell notes, then restore the original' },
    table: { about: 'Keep the current row visible when another batch arrives above the viewport' },
    transform: { about: 'Restore the original reply while the translation call is still pending' },
  },
  async check(page, ui) {
    if (ui.case === 'transform') {
      const translate = page.getByRole('button', { name: '翻译', exact: true });
      const original = page.getByText('The draft is ready for review.', { exact: true });
      const replacement = page.getByText('草稿已准备好，可以审查。', { exact: true });
      await original.hover();
      await translate.click();
      await replacement.hover();
      await page.getByRole('button', { name: '正在翻译' }).and(page.locator('button[aria-busy="true"]:disabled')).waitFor();
      await ui.capture('transforming');
      await page.getByRole('button', { name: await ui.t('pluginUi.restoreOriginal') }).click();
      await original.hover();
      await ui.capture('restored');
      if (ui.role === 'before') return;
      await translate.and(page.locator('button[aria-busy="false"]:enabled')).waitFor({ timeout: 2000 });
      await translate.click();
      await replacement.waitFor();
      await page.evaluate(() => window.dispatchEvent(new Event('finish-transform')));
      return;
    }
    const action = page.getByRole('button', { name: '术语注解', exact: true });
    if (ui.case === 'table') {
      const scroll = page.locator('[data-scroll-container]').first();
      await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await page.locator('tbody tr').last().hover();
      await action.click();
      const notes = page.locator('td [data-cindy-message-addition]');
      await notes.nth(9).waitFor({ state: 'attached' });
      const row = page.locator('tbody tr').nth(44);
      await row.evaluate(el => {
        const viewport = el.closest('[data-scroll-container]');
        viewport.scrollTop += el.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 8;
      });
      await ui.capture('reading');
      const top = await row.evaluate(el => el.getBoundingClientRect().top);
      await page.evaluate(() => window.dispatchEvent(new Event('next-batch')));
      await notes.nth(29).waitFor({ state: 'attached' });
      await ui.capture('updated');
      const shift = await row.evaluate(el => el.getBoundingClientRect().top) - top;
      if (Math.abs(shift) > 1) throw new Error(`Table reading position shifted by ${shift}px`);
      return;
    }
    await page.locator('main p').first().hover();
    await action.waitFor();
    if (await action.textContent()) throw new Error('Expected an icon-only action');
    await ui.capture('action');
    await action.click();
    const expanded = page.getByRole('button', { name: '收起注解', expanded: true });
    const partial = expanded.and(page.locator('button[aria-busy="true"]:enabled'));
    await partial.waitFor();
    await page.locator('main p').first().hover();
    await ui.capture('partial');
    await expanded.click();
    await page.locator('[data-cindy-message-addition]').first().waitFor({ state: 'detached' });
    await action.click();
    await partial.waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event('next-batch')));
    await page.getByText('负责检查改动的成员', { exact: true }).waitFor();
    await expanded.and(page.locator('button[aria-busy="false"]:enabled')).waitFor();
    if (await page.locator('td [data-cindy-message-addition]').count() !== 2) throw new Error('Cell notes misplaced');
    await page.locator('main p').first().hover();
    await ui.capture('notes');
    await expanded.click();
    await page.locator('[data-cindy-message-addition]').first().waitFor({ state: 'detached' });
    await action.and(page.locator('button[aria-expanded="false"]')).waitFor();
  },
};
