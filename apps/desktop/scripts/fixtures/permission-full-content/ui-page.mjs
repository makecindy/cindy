import assert from 'node:assert/strict';

export default {
  name: 'permission-full-content',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 560 },
  real: 'PermissionPrompt, Button, Kbd, Tip, official mountPage themes (Light and Dark) and translations',
  notCovered: 'Permission delivery and responses; covered by PermissionPrompt and interaction unit tests',
  cases: {
    default: { about: 'Multi-file change with contents longer than the collapsed card' },
    narrow: { about: 'Narrow desktop split pane wrapping check', viewport: { width: 410, height: 620 } },
  },
  async check(page, ui) {
    const code = page.locator('pre');
    await code.waitFor();
    await ui.capture('collapsed');
    assert.match(await code.innerText(), /data\/backup\.sql/);
    assert.doesNotMatch(await code.innerText(), /select 1;/);
    await page.getByRole('button', { name: await ui.t('newChat.permissionPrompt.viewAll'), exact: true }).click();
    assert.match(await code.innerText(), /select 1;/);
    await ui.capture('expanded');
  },
};
