import assert from 'node:assert/strict';

export default {
  name: 'task-menu-footer',
  entry: './fixture.tsx',
  viewport: { width: 1280, height: 600 },
  real: 'SessionTaskMenu, Radix dropdown positioning and keyboard navigation',
  notCovered: 'Native OS drag regions, actual task deletion, remote writes and the surrounding sidebar',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export function useAuth() { return { dataOwnerId: "fixture-owner", isAuthenticated: true }; }',
    },
    'src/renderer/features/right-sidebar/lib/openSideChatTab': {
      partial: 'export async function openSideChatTab(sessionId, options) { (window.__fixtureSideChatCalls ??= []).push({ sessionId, options }); return true; }',
    },
  },
  cases: {
    default: { about: 'Archive and Delete remain visible before scrolling a short menu' },
    context: { about: 'The same footer is visible when opening with a right click' },
    project: {
      about: 'A project task reaches its project settings from a group just above Archive and Delete',
      data: { project: true },
    },
    'buddy-assign': {
      about: 'An ordinary task assigns or clears its buddy from the submenu and reports the result',
      data: { buddyAssign: true },
    },
  },
  async check(page, ui) {
    const trigger = page.getByRole('button', { name: 'Fixture task', exact: true });
    await trigger.click(ui.case === 'context' ? { button: 'right' } : {});
    const menu = page.getByRole('menu').first();
    await menu.waitFor();
    const remove = page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.sessionMenu.delete'), exact: true });
    const pin = page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.sessionMenu.pin'), exact: true });
    if (ui.case === 'buddy-assign') {
      const assign = page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.sessionMenu.assignToBuddy'), exact: true });
      await assign.focus();
      await page.keyboard.press('ArrowRight');
      const submenu = page.getByRole('menu').nth(1);
      await submenu.waitFor();
      await page.getByRole('menuitem', { name: '彤彤', exact: true }).waitFor();
      await ui.capture('buddy-submenu');
      if (ui.role !== 'before') {
        await page.getByRole('menuitem', { name: '彤彤', exact: true }).click();
        await page.waitForFunction(() => window.__buddyAssignLog.length === 1);
        const log = await page.evaluate(() => window.__buddyAssignLog);
        assert.deepEqual(log, [['fixture-task', 'buddy-1']]);
        await trigger.click();
        await menu.waitFor();
        await page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.sessionMenu.assignToBuddy'), exact: true }).focus();
        await page.keyboard.press('ArrowRight');
        await page.getByRole('menu').nth(1).waitFor();
      }
      return;
    }
    await ui.capture('initial');
    for (const target of [remove, pin]) {
      const box = await target.boundingBox();
      const bounds = await menu.boundingBox();
      assert.ok(box && bounds && box.y >= bounds.y && box.y + box.height <= bounds.y + bounds.height,
        'Both the first action and Delete must be visible without scrolling');
    }
    if (ui.role === 'before') return;
    await remove.click();
    await page.getByRole('dialog').waitFor();
    await page.getByRole('button', { name: 'Cancel fixture deletion' }).click();
    await trigger.click();
    await menu.waitFor();
    await pin.focus();
    await page.keyboard.press('End');
    await page.waitForFunction(label => document.activeElement?.textContent === label, await remove.textContent());
    await page.keyboard.press('Home');
    await page.waitForFunction(label => document.activeElement?.textContent === label, await pin.textContent());
    await ui.capture('final');
    const move = page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.sessionMenu.moveToProject'), exact: true }).first();
    await move.focus();
    await page.keyboard.press('ArrowRight');
    await page.getByRole('menu').nth(1).waitFor();
    await page.keyboard.press('Escape');

    const sideChatLabel = await ui.t('chat.sideChat.title');
    const newWindowLabel = await ui.t('ccAgent.sidebar.sessionMenu.openInNewWindow');
    if (!(await menu.isVisible())) await trigger.click();
    await menu.waitFor();
    const visibleItems = await menu.getByRole('menuitem').allTextContents();
    assert.equal(
      visibleItems.indexOf(sideChatLabel) + 1,
      visibleItems.indexOf(newWindowLabel),
      `New side chat sits directly above Open in new window: ${JSON.stringify(visibleItems)}`,
    );
    const sideChat = page.getByRole('menuitem', { name: sideChatLabel, exact: true });
    await sideChat.click();
    await page.waitForFunction(() => (window.__fixtureSideChatCalls?.length ?? 0) === 1);
    const calls = await page.evaluate(() => window.__fixtureSideChatCalls);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sessionId, 'fixture-task');
    assert.equal(calls[0].options.deviceId, null);
    assert.equal(calls[0].options.activateTargetSession, true);
    assert.equal(calls[0].options.parentSession?.id, 'fixture-task');

    if (ui.case !== 'project') return;
    const settingsLabel = await ui.t('projectSettings.title');
    const deleteLabel = await ui.t('ccAgent.sidebar.sessionMenu.delete');
    if (!(await menu.isVisible())) await trigger.click();
    await menu.waitFor();
    const items = await menu.getByRole('menuitem').allTextContents();
    assert.equal(items.indexOf(settingsLabel), items.length - 3, `Project settings sits directly above the footer: ${JSON.stringify(items)}`);
    assert.equal(items.at(-1), deleteLabel);
    const settings = page.getByRole('menuitem', { name: settingsLabel, exact: true });
    await settings.focus();
    await ui.capture('project-menu');
    await settings.click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText(settingsLabel).first().waitFor();
    await ui.capture('project-settings');
  },
};
