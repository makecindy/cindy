import assert from 'node:assert/strict';
export default {
  name: 'teammate-task-filter', entry: './fixture.tsx', viewport: { width: 840, height: 640 },
  real: 'SidebarFilterPopover, useSidebarFilter persistence/reset, task creator matching and BotFollowMark with real themes and translations',
  notCovered: 'Live cross-device transport and host database reads; task/roster snapshots are fixture data. Pinned exemptions remain in the full sidebar.',
  stubs: {
    'src/renderer/features/bots/botStore': `const bots = [{id:'cindy-default',name:'Cindy',avatar:'',avatarColor:'blue',enabled:true,status:'active'}, { id:'dash',name:'Dash',avatar:'',avatarColor:'blue',enabled:true,status:'active' }]; export const getBotProfiles=()=>bots; export const useBotProfiles=getBotProfiles; export const hasLoadedBotProfiles=()=>true; export const ensureBotProfilesLoaded=async()=>bots;`,
    'src/renderer/features/bots/useRemoteBots': `const bots = [{id:'remote-cindy',templateId:'cindy',name:'Cindy',avatar:'',avatarColor:'blue',deviceId:'laptop',deviceName:'MacBook Pro',delegatedSessionIds:['cindy-remote']},{id:'lizi',name:'Lizi',avatar:'',avatarColor:'green',deviceId:'laptop',deviceName:'MacBook Pro',followingSessionIds:[],delegatedSessionIds:['remote']}]; export const useRemoteBots=()=>bots; const ids = new Set(['remote-cindy']); export const useRemoteCindyIds=()=>ids;`,
    'src/renderer/features/device-link/useMachineSwitcher': `export const useEffectiveSelectedMachineId=()=> 'all'; export const useMachineSwitcher=()=>({devices:[],select(){}});`,
    'src/renderer/features/cc-agent/hooks/useRemoteHostProjectOrders': `export const useLocalHostProjectOrder=()=>({snapshot:undefined}); export const useRemoteHostProjectOrders=()=>({orders:new Map()}); export const projectOrderWriteScopeForSelection=()=>({kind:'viewer'}); export const controllerManualOrderForDevice=()=>[];`,
  },
  cases: {
    default: { about: 'Teammate marks stay off until chosen in task information → legacy choice migration → one Cindy across computers → unrestricted → single/multiple/reset; archived creator avatar' },
    'task-info': { about: 'The three row identifiers start off and can be shown and hidden independently in the task information menu' },
    layout: { about: 'Every submenu of the display settings menu: grouping, sorting, the harness list with a plugin harness, hiding and task information' },
    'inbox-hidden': { about: 'Inbox display settings have no reminder dot while automation tasks are hidden; hidden choices remain checked' },
    'inbox-empty-projects': { about: 'Hide empty projects in the inbox independently of the task list' },
    'task-status': { about: 'Task status is chosen from its submenu, which stays open; viewing archived tasks no longer marks the menu or its button' },
  },
  async check(page, ui) {
    const checkedRows = (menu) => menu.getByRole('menuitemcheckbox').evaluateAll((rows) => rows
      .map((row) => [row.querySelector('span.truncate')?.textContent, row.getAttribute('aria-checked')]));
    const marks = page.locator('[data-task] [data-testid="bot-follow-mark"]');
    if (ui.case === 'inbox-hidden' || ui.case === 'inbox-empty-projects') {
      const emptyProjects = ui.case === 'inbox-empty-projects';
      await page.evaluate(() => localStorage.setItem('featureIntro.taskInbox.seen', '1'));
      await page.getByRole('radio', { name: await ui.t('ccAgent.sidebar.taskListMode.inbox'), exact: true }).click();
      await page.getByRole('menuitem', { name: new RegExp(`^${await ui.t('ccAgent.sidebar.hideHeading')}`) }).press('ArrowRight');
      const hide = page.getByRole('menuitemcheckbox', {
        name: await ui.t(emptyProjects ? 'ccAgent.sidebar.hideOptions.emptyProjects' : 'ccAgent.sidebar.hideOptions.automations'), exact: true,
      });
      if (emptyProjects) assert.equal(await hide.getAttribute('aria-checked'), 'false');
      await hide.click();
      await page.getByRole('menuitem', { name: new RegExp(`^${await ui.t('ccAgent.sidebar.hideHeading')}`) }).press('ArrowRight');
      assert.equal(await hide.getAttribute('aria-checked'), 'true');
      assert.equal(await page.locator('[data-filter-reminder]').count(), 0);
      await ui.capture(emptyProjects ? 'inbox-empty-projects' : 'inbox-hidden-no-reminder');
      return;
    }
    if (ui.case === 'task-info') {
      const info = page.getByRole('menuitem').filter({ hasText: await ui.t('ccAgent.sidebar.taskInfoHeading') }).first();
      await info.press('ArrowRight');
      await page.waitForFunction(() => document.querySelectorAll('[role="menu"]').length === 2);
      const menu = page.getByRole('menu').nth(1);
      const defaults = ['unmerged', 'time'];
      const identifiers = ['harness', 'project', 'teammate'];
      const fieldLabel = (field) => ui.t(field === 'unmerged' ? 'ccAgent.sidebar.unmergedChanges.label' : 'ccAgent.sidebar.taskInfo.' + field);
      const expectShown = async (fields) => {
        const rows = await checkedRows(menu);
        const states = new Map(rows);
        for (const field of identifiers) assert.equal(states.get(await fieldLabel(field)), String(fields.includes(field)), field);
        assert.deepEqual(
          rows.filter(([, checked]) => checked !== 'false').map(([label]) => label).sort(),
          (await Promise.all(fields.map(fieldLabel))).sort(),
        );
      };
      const toggle = async (field) => menu.getByRole('menuitemcheckbox', { name: await fieldLabel(field), exact: true }).click();
      await expectShown(defaults);
      assert.equal(await marks.count(), 0, 'teammate marks are off by default');
      for (const [index, field] of identifiers.entries()) {
        await toggle(field);
        await expectShown([...defaults, ...identifiers.slice(0, index + 1)]);
      }
      await marks.first().waitFor();
      assert.equal(await marks.count(), await page.locator('[data-task]').count(), 'every teammate task carries its mark');
      await ui.capture('shown-identifiers');
      for (const [index, field] of identifiers.entries()) {
        await toggle(field);
        await expectShown([...defaults, ...identifiers.slice(index + 1)]);
      }
      assert.equal(await marks.count(), 0, 'teammate marks are hidden again');
      await ui.capture('hidden-identifiers');
      return;
    }
    if (ui.case === 'layout') {
      const row = async (key) => page.getByRole('menuitem', { name: new RegExp(`^${await ui.t(key)}`) }).first();
      const openOnly = async (key, name) => {
        await page.waitForFunction(() => document.querySelectorAll('[role="menu"]').length === 1);
        await (await row(key)).press('ArrowRight');
        await page.waitForFunction(() => document.querySelectorAll('[role="menu"]').length === 2);
        await ui.capture(name);
      };
      await openOnly('ccAgent.sidebar.filterGroupByHeading', 'grouping');
      const grouping = (key) => ui.t(`ccAgent.sidebar.filterGroupBy.${key}`);
      assert.deepEqual(await checkedRows(page.getByRole('menu').nth(1)), [
        [await grouping('device'), 'true'],
        [await grouping('project'), 'true'],
        [await grouping('worktree'), 'false'],
        [await grouping('dialogue'), 'true'],
        [await grouping('automation'), 'true'],
        [await grouping('im'), 'true'],
        [await ui.t('sidebar.tabs.plugins'), 'true'],
      ]);
      await page.keyboard.press('ArrowLeft');
      await openOnly('ccAgent.sidebar.filterSortByHeading', 'sorting');
      await page.keyboard.press('ArrowLeft');
      await openOnly('ccAgent.sidebar.hideHeading', 'hiding');
      await page.keyboard.press('ArrowLeft');
      await openOnly('ccAgent.sidebar.taskInfoHeading', 'task-information');
      await page.keyboard.press('ArrowLeft');
      await openOnly('ccAgent.sidebar.filterHeading', 'filters');
      await (await row('ccAgent.sidebar.filterAgentHeading')).press('ArrowRight');
      const orbit = page.getByRole('menuitemcheckbox', { name: 'Orbit', exact: true });
      await orbit.click();
      await page.getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.sidebar.filterVendor.pi'), exact: true }).click();
      assert.equal(await orbit.getAttribute('aria-checked'), 'true');
      assert.equal(await page.getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.sidebar.filterVendor.cc'), exact: true }).getAttribute('aria-checked'), 'false');
      await ui.capture('harnesses');
      return;
    }
    if (ui.case === 'task-status') {
      const statusRow = page.getByRole('menuitem', { name: new RegExp(`^${await ui.t('ccAgent.sidebar.taskStatusHeading')}`) }).first();
      await statusRow.press('ArrowRight');
      await page.waitForFunction(() => document.querySelectorAll('[role="menu"]').length === 2);
      const submenu = page.getByRole('menu').nth(1);
      for (const value of ['archived', 'all', 'active']) {
        const label = await ui.t(`ccAgent.sidebar.taskStatus.${value}`);
        const option = submenu.getByRole('menuitemradio', { name: label, exact: true });
        await option.click();
        await page.waitForFunction(
          ({ heading, label }) => [...document.querySelectorAll('[role="menuitem"]')]
            .some((row) => row.textContent?.startsWith(heading) && row.textContent.includes(label)),
          { heading: await ui.t('ccAgent.sidebar.taskStatusHeading'), label },
        );
        assert.equal(await page.getByRole('menu').count(), 2, 'the status submenu stays open');
        assert.equal(await option.getAttribute('aria-checked'), 'true');
        assert.equal(await submenu.getByRole('menuitemradio', { checked: true }).count(), 1);
        assert.equal(await page.locator('[data-filter-reminder]').count(), 0);
        if (value === 'archived') await ui.capture('archived');
      }
      return;
    }
    const rows = page.locator('[data-task]');
    assert.equal(await rows.count(), 4);
    const creatorsHeading = await ui.t('ccAgent.sidebar.filterCreatorsHeading');
    const menus = (count) => page.waitForFunction((n) => document.querySelectorAll('[role="menu"]').length === n, count);
    const menuRow = async (key) => page.getByRole('menuitem', { name: new RegExp(`^${await ui.t(key)}`) }).first();
    const openSubmenu = async (key, depth) => {
      await (await menuRow(key)).press('ArrowRight');
      await menus(depth);
    };
    const openCreators = async () => {
      await openSubmenu('ccAgent.sidebar.filterHeading', 2);
      await openSubmenu('ccAgent.sidebar.filterCreatorsHeading', 3);
    };
    assert.equal(await marks.count(), 0, 'teammate marks are off by default');
    await openSubmenu('ccAgent.sidebar.taskInfoHeading', 2);
    await page.getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.sidebar.taskInfo.teammate'), exact: true }).press('Enter');
    await marks.first().waitFor();
    await page.keyboard.press('ArrowLeft');
    await menus(1);
    await openCreators();
    const cindy = page.getByRole('menuitemcheckbox', { name: 'Cindy', exact: true });
    assert.equal(await cindy.count(), 1);
    assert.equal(await cindy.getAttribute('aria-checked'), 'true');
    await page.getByRole('menuitemradio', { name: await ui.t('ccAgent.sidebar.filterCreatorsAny'), exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-task]').length === 7);
    await page.locator('[data-task="remote"] [data-testid="bot-follow-mark"]').waitFor();
    await page.keyboard.press('ArrowLeft');
    await menus(2);
    await page.keyboard.press('ArrowLeft');
    await menus(1);
    await openSubmenu('ccAgent.sidebar.hideHeading', 2);
    const hideTeammates = page.getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.sidebar.hideOptions.teammates'), exact: true });
    await hideTeammates.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('[data-task]').length === 1);
    assert.equal(await rows.getAttribute('data-task'), 'owner');
    assert.equal(await hideTeammates.getAttribute('aria-checked'), 'true');
    await ui.capture('hide-all');
    await page.keyboard.press('ArrowLeft');
    await menus(1);
    await openCreators();
    const local = page.getByRole('menuitemcheckbox', { name: 'Dash', exact: true });
    const remote = page.getByRole('menuitemcheckbox', { name: 'Lizi MacBook Pro', exact: true });
    await local.click();
    await page.waitForFunction(() => document.querySelectorAll('[data-task]').length === 1);
    assert.equal(await page.locator('[data-task]').getAttribute('data-task'), 'local');
    await remote.click();
    await page.waitForFunction(() => document.querySelectorAll('[data-task]').length === 2);
    await local.click();
    await page.waitForFunction(() => document.querySelectorAll('[data-task]').length === 1);
    assert.equal(await page.locator('[data-task]').getAttribute('data-task'), 'remote');
    const all = page.getByRole('menuitemradio', { name: await ui.t('ccAgent.sidebar.filterCreatorsAny'), exact: true });
    await all.click();
    await page.waitForFunction(() => document.querySelectorAll('[data-task]').length === 7);
    await local.click();
    await local.press('ArrowLeft');
    await page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.filterReset'), exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-task]').length === 7);
    await page.getByRole('menuitem').filter({ hasText: creatorsHeading }).last().hover();
    await page.getByRole('menuitem').filter({ hasText: creatorsHeading }).last().press('ArrowRight');
    await local.click();
    await remote.click();
    assert.equal(await local.getAttribute('aria-checked'), 'true');
    assert.equal(await remote.getAttribute('aria-checked'), 'true');
    await all.click();
    await cindy.click();
    await page.waitForFunction(() => document.querySelectorAll('[data-task]').length === 4);
    assert.deepEqual(await rows.evaluateAll(rows => rows.map(row => row.dataset.task)), ['cindy-local', 'cindy-remote', 'routine', 'channel']);
    for (const id of ['routine', 'channel']) {
      const mark = page.locator(`[data-task="${id}"] [data-testid="bot-follow-mark"]`);
      assert.equal(await mark.getAttribute('aria-label'), await ui.t('bots.workbench.ownedMark', { names: 'Cindy' }));
    }
  },
};
