import assert from 'node:assert/strict';
export default {
  name: 'permission-modes', entry: './fixture.tsx', viewport: { width: 390, height: 470 },
  real: 'PermissionSelector chip, compact and settings-field variants, real menu, translations and themes',
  notCovered: 'Host permission enforcement and persistence; fixture supplies available modes, no live task is changed',
  cases: {
    default: { about: 'Composer permission menu with all four modes' },
    collapsed: { about: 'Collapsed triggers for all four modes' },
    'new-task-default': { about: 'New task permission policy, initially following the last selection' },
    field: { about: 'Settings permission field with explanations' },
    compact: { about: 'Narrow composer icon-only trigger and menu' },
  },
  async check(page, ui) {
    if (ui.case === 'collapsed') return;
    await page.locator('[data-picker] button').first().click();
    await page.getByRole('listbox').waitFor();
    assert.equal(await page.getByRole('option').count(), ui.case === 'new-task-default' ? 3 : 4);
    if (ui.case === 'new-task-default') {
      assert.equal(await page.getByRole('option', { selected: true }).getAttribute('aria-label'), await ui.t('settings.newChatDefaults.followLast'));
    }
    await ui.capture('menu');
    await page.getByRole('option', { name: await ui.t('newChat.permissionSelector.modes.claude-code.bypassPermissions.label'), exact: true }).click();
    await page.getByRole('listbox').waitFor({ state: 'hidden' });
    await ui.capture('full-access-selected');
  },
};
