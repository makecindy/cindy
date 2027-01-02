import assert from 'node:assert/strict';

const profiles = [{
  id: 'writer', name: 'Writer', avatar: '', avatarColor: 'violet', channel: 'local',
  status: 'active', enabled: true, skills: [], capabilities: {}, createdAt: 0,
  sessions: [{ id: 'writer-chat', kind: 'chat', role: 'canonical' }],
}];

export default {
  name: 'teammate-task-menu',
  entry: './fixture.tsx',
  viewport: { width: 860, height: 520 },
  real: 'CCAgentSidebarUpper, teammate list and avatar tasks, context menu hit testing, focus and delete confirmation',
  notCovered: 'Synthetic local roster, activity, sessions and worktree preview. No task is deleted.',
  stubs: {
    'src/renderer/contexts/AuthContext': 'export const useAuth = () => ({ user: { id: "menu-fixture" }, dataOwnerId: "menu-fixture", dataOwnerGeneration: 1, deviceId: "local" }); export const useOptionalAuthUser = () => ({id:"menu-fixture"}); export const useOptionalAuthDeviceId = () => "local"; export const useOptionalDataOwnerGeneration = () => 1;',
    'src/renderer/features/bots/botStore': { partial: `const profiles = ${JSON.stringify(profiles)};
      export const useBotProfiles = () => profiles;
      export const hasLoadedBotProfiles = () => true;
      export const useBotProfilesLoadState = () => 'ready';` },
    'src/renderer/state/agentIslandActivity': { partial: `const active = new Map(['task-A', 'task-B'].map(sessionId => [sessionId, {sessionId, phase: 'needs-interaction'}]));
      export const useAgentIslandActivityMap = () => active;
      const picked = new Map();
      export const useAgentIslandActivitiesFor = (ids) => {
        const key = ids.join('|');
        if (!picked.has(key)) picked.set(key, new Map(ids.filter((id) => active.has(id)).map((id) => [id, active.get(id)])));
        return picked.get(key);
      };` },
  },
  cases: {
    default: { about: '#17597: right-click inside the sidebar and choose a menu item over the workspace in both teammate views' },
    'collapse-hides-tasks': { about: 'Collapsing the teammates section hides partner tasks across list, collapsed-avatars and icons modes' },
  },
  async check(page, ui) {
    const section = page.locator('[data-sidebar-section="teammates"]');
    if (ui.case === 'collapse-hides-tasks') {
      const header = section.getByRole('button', { name: await ui.t('bots.title'), exact: true });
      const openViewMenu = async () => {
        await header.hover();
        await section.getByRole('button', { name: await ui.t('ccAgent.sidebar.viewStyle'), exact: true }).click();
      };
      await section.getByTestId('bot-nested-toggle').click();
      await section.getByTestId('bot-nested-task-row').first().waitFor();
      await ui.capture('list-expanded');
      await header.click();
      await section.getByTestId('bot-nested-task-row').first().waitFor({ state: 'hidden' });
      assert.equal(await section.getByTestId('bot-icons-active-toggle').count(), 0);
      await ui.capture('list-collapsed');
      await openViewMenu();
      await page.getByRole('menuitemcheckbox', { name: await ui.t('bots.list.showCollapsedTeammateAvatars'), exact: true }).click();
      await section.getByRole('button', { name: /^Writer\b/ }).waitFor();
      assert.equal(await section.getByTestId('bot-icons-active-toggle').count(), 0);
      await ui.capture('list-collapsed-avatars');
      await openViewMenu();
      await page.getByRole('menuitemradio', { name: await ui.t('bots.list.viewIcons') }).click();
      assert.equal(await section.getByTestId('bot-icons-active-toggle').count(), 0);
      await header.click();
      await section.getByTestId('bot-icons-active-toggle').click();
      await section.getByTestId('bot-icons-task-row').first().waitFor();
      await ui.capture('icons-expanded');
      await header.click();
      assert.equal(await section.getByTestId('bot-icons-active-toggle').count(), 0);
      assert.equal(await section.getByTestId('bot-icons-task-row').count(), 0);
      await ui.capture('icons-collapsed');
      return;
    }
    const menu = page.getByTestId('bot-nested-task-context-menu');
    const previews = () => page.evaluate(() => globalThis.__uiPage.ctx.data.previews);
    const expected = [];
    for (const mode of ['list', 'icons']) {
      if (mode === 'icons') {
        await section.getByRole('button', { name: await ui.t('bots.title'), exact: true }).hover();
        await section.getByRole('button', { name: await ui.t('ccAgent.sidebar.viewStyle'), exact: true }).click();
        await page.getByRole('menuitemradio', { name: await ui.t('bots.list.viewIcons') }).click();
      }
      await page.getByTestId(mode === 'list' ? 'bot-nested-toggle' : 'bot-icons-active-toggle').click();
      const rows = page.getByTestId(mode === 'list' ? 'bot-nested-task-row' : 'bot-icons-task-row');
      const task = title => rows.getByRole('button').filter({ has: page.getByText(title, { exact: true }) });
      const trigger = task('Review A');
      await trigger.hover();
      assert.equal(await rows.count(), 2);
      await task('Review B').waitFor();
      const bounds = await trigger.boundingBox();
      const open = async () => {
        await trigger.click({ button: 'right', position: { x: bounds.width - 4, y: bounds.height / 2 } });
        await menu.waitFor();
        assert.deepEqual(await previews(), expected);
      };
      await open();
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      await page.waitForFunction(el => el.ownerDocument.activeElement === el, await trigger.elementHandle());
      await open();
      const item = menu.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.sessionMenu.delete'), exact: true });
      await item.waitFor();
      await menu.locator('[data-task-menu-scroll]').getByRole('menuitem').last().scrollIntoViewIfNeeded();
      await ui.capture(mode + '-menu');
      const point = await item.evaluate(element => {
        const area = element.ownerDocument.querySelector('[data-ui-frame="content"]').getBoundingClientRect();
        const rect = element.getBoundingClientRect();
        const x = (Math.max(area.left, rect.left) + Math.min(area.right, rect.right)) / 2;
        const y = (rect.top + rect.bottom) / 2;
        return { x, y, overContent: x > area.left, hit: element.contains(element.ownerDocument.elementFromPoint(x, y)) };
      });
      assert.ok(point.overContent && point.hit, JSON.stringify(point));
      await page.mouse.click(point.x, point.y);
      const dialog = page.getByRole('alertdialog', { name: await ui.t('ccAgent.sidebar.confirmDelete.title') });
      await dialog.waitFor();
      expected.push('task-A');
      assert.deepEqual(await previews(), expected);
      await ui.capture(mode + '-confirmation');
      await dialog.getByRole('button', { name: await ui.t('ccAgent.sidebar.confirmDelete.cancel'), exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await trigger.waitFor();
      await task('Review B').waitFor();
      assert.deepEqual(await previews(), expected);
      assert.equal(await page.locator('[data-workspace-route]').getAttribute('data-workspace-route'), '/cc-agent');
      assert.deepEqual(await page.evaluate(() => globalThis.__uiPage.mutations), []);
    }
  },
};
