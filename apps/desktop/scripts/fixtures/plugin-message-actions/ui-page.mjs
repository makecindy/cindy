export default {
  name: 'plugin-message-actions', entry: './fixture.tsx',
  viewport: { width: 760, height: 460 },
  real: 'AssistantMessage, MarkdownRenderer, MessageActionBar, PluginUiProvider, plugin message display and selection',
  notCovered: 'Electron process boundary and tool execution, covered by message action IPC tests',
  cases: { default: { about: 'Read one reply, add paragraph and table cell notes, then restore the original' } },
  async check(page, ui) {
    const action = page.getByRole('button', { name: '术语注解', exact: true });
    await page.locator('main p').first().hover();
    await action.waitFor();
    if (await action.textContent()) throw new Error('Expected an icon-only action');
    await ui.capture('action');
    await action.click();
    await page.getByText('负责检查改动的成员', { exact: true }).waitFor();
    if (await page.locator('td [data-cindy-message-addition]').count() !== 2) throw new Error('Cell notes misplaced');
    await page.locator('main p').first().hover();
    await ui.capture('notes');
    await page.getByRole('button', { name: '收起注解', exact: true }).click();
    await page.locator('[data-cindy-message-addition]').first().waitFor({ state: 'detached' });
  },
};
