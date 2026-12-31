import assert from 'node:assert/strict';

const localBuddy = (id, name, lastMessageAt, pinnedAt) => ({
  id, name, status: 'active', avatar: name.slice(-1), avatarColor: 'violet', channel: 'local', enabled: true,
  skills: [], capabilities: {}, createdAt: Date.now() - 86_400_000, lastMessageAt: Date.now() - lastMessageAt * 60_000, pinnedAt,
  lastMessagePreview: '评审意见已整理', sessions: [],
});
const organization = {
  folders: [
    { id: 'work', parentId: null, name: '项目协作', collapsed: false },
    { id: 'product', parentId: 'work', name: '产品体验', collapsed: false },
    { id: 'review', parentId: 'product', name: '设计评审', collapsed: false },
    { id: 'daily', parentId: null, name: '日常事务', collapsed: false },
  ],
  membership: Object.fromEntries([[JSON.stringify([null, 'draft']), 'review'],
    [JSON.stringify(['studio', 'draft']), 'review'], [JSON.stringify([null, 'pin']), 'daily']]),
  pins: [], legacyUnpinned: [],
};
const folderCase = {
  about: 'Real sidebar components. Three folder levels, legacy and new pins, search and unchanged task scope in both modes.',
  viewport: { width: 320, height: 1120 },
  storage: {
    'sidebar.teammateOrganization.v1.owner.fixture': JSON.stringify(organization),
    'sidebar.taskListMode': 'tasks',
    'featureIntro.taskInbox.seen': '1',
  },
  data: {
    profiles: [localBuddy('draft', '小麦', 100), localBuddy('pin', '松果', 30, 40), localBuddy('free', '云朵', 20)],
    remoteBots: [{ id: 'draft', deviceId: 'studio', deviceName: '工作室电脑', name: '小麦', avatar: '麦', avatarColor: 'teal',
      activityAt: Date.now() - 3_600_000, online: true, preview: '资料已整理' }],
  },
};
const longBuddyName = '产品体验与界面可用性专项设计评审伙伴'.repeat(3);
const longNamesCase = {
  ...folderCase,
  about: 'Same-name local and remote buddies keep device and time columns inside the third-level rows',
  data: {
    ...folderCase.data,
    profiles: folderCase.data.profiles.map(profile => profile.id === 'draft' ? { ...profile, name: longBuddyName } : profile),
    remoteBots: folderCase.data.remoteBots.map(profile => ({ ...profile, name: longBuddyName })),
  },
};
export default {
  name: 'task-inbox',
  entry: './fixture.tsx',
  viewport: { width: 320, height: 640 },
  real: 'TaskInbox, ProjectsSection, PinnedSection, TaskListModeToggle, TeammatesSection, TeammateSearchResults, SessionEntryRows and shared inbox classifier',
  notCovered: 'Live devices, mobile native sheets, account footer, complete sidebar filtering',
  stubs: {
    'src/renderer/features/bots/botStore': { partial: 'export const useBotProfiles=()=>window.__uiPage.ctx.data.profiles || []; export const useBotUnreadCounts=()=>window.__uiPage.ctx.data.unread || {}; export const useBotProfilesLoadState=()=>"ready"; export const hasLoadedBotProfiles=()=>true;' },
    'src/renderer/features/bots/useRemoteBots': { partial: 'export const useRemoteBots=()=>window.__uiPage.ctx.data.remoteBots || [];' },
    'src/renderer/features/bots/companionCloudStore': { partial: 'const snapshot={enabled:false,actors:[],demotedBotIds:[]}; export const useCompanionCloud=()=>snapshot;' },
    'src/renderer/features/bots/botGroupStore': { partial: 'export const useBotGroupList=()=>({groups:[],loaded:true});' },
    'src/renderer/features/device-link/useDeviceLinkDeviceList': { partial: 'export const useDeviceLinkDeviceList=()=>[]; export const useDeviceLinkDeviceListRequestState=()=>({status:"ready",error:null});' },
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({dataOwnerId: "fixture", isAuthenticated: false});',
    },
  },
  cases: {
    'buddy-folders-long-320': longNamesCase,
    'buddy-folders-long-390': { ...longNamesCase, viewport: { width: 390, height: 1120 }, data: { ...longNamesCase.data, sidebarWidth: 390 } },
    'buddy-folders-320': folderCase,
    'buddy-folders-390': { ...folderCase, viewport: { width: 390, height: 1120 }, data: { ...folderCase.data, sidebarWidth: 390 } },
    'buddy-folders-desktop': { ...folderCase, viewport: { width: 960, height: 1120 } },
    'buddy-folders-compact': {
      ...folderCase,
      about: 'Pinned buddies keep both visible avatar slots after selection and activity. Overflow opens a temporary list.',
      viewport: { width: 320, height: 400 },
      data: { ...folderCase.data, sidebarWidth: 178, profiles: [
        localBuddy('pin', '松果', 30, 40), localBuddy('pin-2', '小麦', 60, 30), localBuddy('pin-3', '灯灯', 5, 20),
        localBuddy('free', '云朵', 1),
      ], remoteBots: [] },
    },
    'bound-im': { about: 'A bound IM conversation can move from Pending to Done and back without archiving' },
    'worktree-roundtrip': {
      about: 'A dismissed worktree group stays hidden after switching to the list and back',
    },
    structure: {
      about: 'Switch modes and filter automation tasks from the inbox menu',
      viewport: { width: 880, height: 560 },
    },
    list: { about: 'Default list-row presentation with inbox actions at narrow width' },
    default: {
      about: 'Read task stays in inbox, waiting task above running, snoozed and processed sections',
    },
    reply: {
      about: 'Replying to the open task moves it to Working at once without scrolling the sidebar',
    },
    pinned: {
      about: 'Pinned items in inbox mode share inbox display rules without Snooze or Done buttons',
    },
    'pinned-empty': {
      about: 'Keep individual pins when an empty project disappears and restore the project on its next active task',
      storage: { 'sidebar.taskListMode': 'inbox', 'sidebar.cardMode': 'list' },
    },
    'pinned-icons': {
      about: 'Pinned tasks show project or dialogue icons by default while tasks inside pinned folders follow the checkbox',
      storage: { 'cc-agent.sidebar.filter.taskInfo': '{"version":2,"fields":["time"]}' },
    },
    intro: {
      about: 'The first switch into the inbox on this computer introduces it once; later switches do not',
      viewport: { width: 1040, height: 760 },
    },
    offline: {
      about: 'Offline remote computer tasks support queueing Done, Snooze, pending-sync labels, and offline Undo',
    },
    cleared: {
      about: 'Done on the last pending task shows an encouraging cleared state without confetti',
    },
    'health-single': {
      about: 'Single environment health alert renders compact one-click fix card at top of Inbox',
    },
    'health-multi': {
      about: 'Multiple environment health alerts aggregate into a collapsible summary card',
    },
    'health-worktree': {
      about: 'Paused worktree cleanup conflict surfaces in Inbox health strip with Storage settings action',
    },
    'health-worktree-missing': {
      about: 'Paused worktree cleanup whose Git data was lost names the cause instead of asking to retry',
    },
    'health-worktree-locked': {
      about: 'Paused worktree cleanup blocked by a Git lock file names the cause and recovery guidance',
    },
    'health-automation-quota': {
      about: 'Blocked automations surface shared subscription quota cause, earliest reset time, and one-click Resolve with AI action',
    },
  },
  async check(page, ui) {
    if (ui.case.startsWith('buddy-folders-long-')) {
      const leaf = page.locator('[data-teammate-folder=review]');
      const names = leaf.getByText(longBuddyName, { exact: true });
      assert.equal(await names.count(), 2);
      await ui.capture('long-names');
      const deviceLabels = [];
      for (const name of await names.all()) {
        const layout = await name.evaluate(node => {
          const device = node.nextElementSibling;
          const row = node.closest('button');
          const timestamp = row.querySelector('[data-teammate-timestamp]');
          const bounds = item => item.getBoundingClientRect();
          return { name: bounds(node).right, overflow: node.scrollWidth > node.clientWidth,
            deviceStart: bounds(device).left, deviceEnd: bounds(device).right, deviceWidth: bounds(device).width,
            label: device.getAttribute('title'), timeStart: bounds(timestamp).left, time: timestamp.textContent,
            rowEnd: bounds(row).right, timeEnd: bounds(timestamp).right };
        });
        assert.ok(layout.overflow, JSON.stringify(layout));
        assert.ok(layout.deviceWidth > 0 && layout.label && layout.time, JSON.stringify(layout));
        assert.ok(layout.name <= layout.deviceStart && layout.deviceEnd <= layout.timeStart && layout.timeEnd <= layout.rowEnd, JSON.stringify(layout));
        deviceLabels.push(layout.label);
      }
      assert.deepEqual(new Set(deviceLabels), new Set([await ui.t('bots.devicePicker.local'), '工作室电脑']));
      const row = names.first().locator('xpath=ancestor::button');
      await row.press('Shift+F10');
      await page.getByRole('menuitem', { name: await ui.t('bots.folders.moveBuddy'), exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await page.waitForFunction(name => document.activeElement?.querySelector('[title="' + name + '"]') !== null
        && document.activeElement?.tagName === 'BUTTON', longBuddyName);
      assert.ok(await row.evaluate(node => node.matches(':focus-visible') && getComputedStyle(node).boxShadow.includes('inset')));
      await ui.capture('keyboard-focus');
      return;
    }
    if (ui.case === 'buddy-folders-compact') {
      const roster = page.locator('[data-sidebar-section=teammates]');
      const frame = page.locator('[data-buddy-folders-frame]');
      const header = roster.getByRole('button', { name: await ui.t('bots.title'), exact: true });
      const style = roster.getByRole('button', { name: await ui.t('ccAgent.sidebar.viewStyle'), exact: true });
      const icons = await ui.t('bots.list.viewIcons');
      const pins = roster.getByRole('region', { name: await ui.t('bots.folders.pinned'), exact: true });
      const rows = root => root.locator('[data-teammate-organization-key]');
      const pinOrder = () => rows(pins).evaluateAll(nodes => nodes.map(node => JSON.parse(node.dataset.teammateOrganizationKey).at(-1)));
      assert.deepEqual(await pinOrder(), ['pin', 'pin-2', 'pin-3']);
      assert.equal(await frame.evaluate(node => node.scrollHeight > node.clientHeight), true);
      await header.press('Enter');
      assert.deepEqual(await pinOrder(), ['pin', 'pin-2', 'pin-3']);
      await header.press('Enter');
      await ui.capture('compact-list');
      await style.press('Enter');
      await page.getByRole('menuitem', { name: icons, exact: true }).click();
      const overflow = roster.getByRole('button', { name: /\+2/ });
      const compactOrder = () => roster.locator('button[data-teammate-organization-key]:visible').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));
      await overflow.waitFor();
      assert.deepEqual(await compactOrder(), ['松果', '小麦']);
      await overflow.press('Enter');
      const back = roster.getByRole('button', { name: icons, exact: true });
      await back.waitFor();
      await page.waitForFunction(label => document.activeElement?.textContent?.trim() === label, icons);
      await roster.getByText('云朵', { exact: true }).click();
      await back.press('Enter');
      await overflow.waitFor();
      await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '+2');
      assert.deepEqual(await compactOrder(), ['松果', '小麦']);
      await header.press('Enter');
      await page.getByRole('button', { name: 'Simulate new activity' }).click();
      assert.deepEqual((await compactOrder()).slice(0, 3), ['松果', '小麦', '灯灯']);
      await header.press('Enter');
      await overflow.waitFor();
      assert.deepEqual(await compactOrder(), ['松果', '小麦']);
      await page.locator('[data-task-list-mode-toggle]').click();
      await page.locator('[data-task-inbox-section=inbox]').waitFor();
      assert.deepEqual(await compactOrder(), ['松果', '小麦']);
      await page.locator('[data-task-list-mode-toggle]').click();
      assert.equal(await page.evaluate(() => localStorage.getItem('sidebar.teammatesView.v1.owner.fixture')), 'icons');
      await ui.capture('compact-avatars');
      const secondPin = roster.getByRole('button', { name: '小麦', exact: true });
      await secondPin.press('Shift+F10');
      await page.getByRole('menuitem', { name: await ui.t('bots.folders.pinUp'), exact: true }).click();
      assert.deepEqual(await compactOrder(), ['小麦', '松果']);
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '小麦');
      await style.press('Enter');
      await page.getByRole('menuitem', { name: await ui.t('bots.folders.show'), exact: true }).click();
      const daily = roster.locator('[data-teammate-folder-toggle=daily]');
      await daily.press('Enter');
      assert.equal(await daily.getAttribute('aria-expanded'), 'false');
      assert.deepEqual(await pinOrder(), ['pin-2', 'pin', 'pin-3']);
      return;
    }
    if (ui.case.startsWith('buddy-folders')) {
      const roster = page.locator('[data-sidebar-section=teammates]');
      const folder = id => roster.locator('[data-teammate-folder-toggle=' + id + ']');
      const local = roster.locator('[data-teammate-organization-key]').filter({ hasText: await ui.t('bots.devicePicker.local') }).getByRole('button').first();
      const pins = roster.getByRole('region', { name: await ui.t('bots.folders.pinned'), exact: true });
      const toggle = page.locator('[data-task-list-mode-toggle]');
      await folder('review').waitFor();
      await folder('review').locator('..').getByRole('button', { name: /设计评审/ }).last().press('Enter');
      const createChild = page.getByRole('menuitem', { name: await ui.t('bots.folders.createChild'), exact: true });
      assert.equal(await createChild.getAttribute('aria-disabled'), 'true');
      await page.keyboard.press('Escape');
      const scope = page.getByText(await ui.t('ccAgent.sidebar.allSessions'), { exact: true });
      assert.equal(await scope.count(), 1);
      const frameWidth = await page.locator('[data-buddy-folders-frame]').evaluate(element => element.getBoundingClientRect().width);
      assert.equal(frameWidth, ui.case === 'buddy-folders-390' ? 390 : 320);
      assert.equal(await roster.getByText(await ui.t('bots.folders.membersPinned'), { exact: true }).count(), 1);
      assert.equal(await pins.getByText('松果').count(), 1);
      await page.mouse.move(318, 1);
      await ui.capture('tasks');
      await toggle.click();
      await page.locator('[data-task-inbox-section=inbox]').waitFor();
      assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
      assert.equal(await scope.count(), 1);
      for (const bucket of ['inbox', 'working', 'snoozed', 'archived']) {
        await page.locator('[data-task-inbox-section=' + bucket + ']').waitFor();
      }
      await page.mouse.move(318, 1);
      await ui.capture('inbox');
      await local.press('Shift+F10');
      await page.getByRole('menuitem', { name: await ui.t('bots.list.pin'), exact: true }).click();
      await pins.getByText('小麦', { exact: false }).first().waitFor();
      for (const id of ['review','product','work']) await folder(id).click();
      await pins.getByText('小麦', { exact: false }).first().click();
      assert.equal(await folder('work').getAttribute('aria-expanded'), 'false');
      const search = page.getByRole('textbox',{name:'Search roster',exact:true});
      await search.fill('设计评审');
      assert.equal(await page.locator('[data-teammate-search-results]').getByText('小麦',{exact:true}).count(), 2);
      await search.fill('');
      const pinnedRow = pins.getByText('小麦',{exact:false}).first();
      await pinnedRow.click({button:'right'});
      await page.getByRole('menuitem',{name:await ui.t('bots.folders.pinUp'),exact:true}).click();
      assert.match(await pins.locator('[data-teammate-organization-key]').first().innerText(), /小麦/);
      await pinnedRow.click({button:'right'});
      await page.getByRole('menuitem',{name:await ui.t('bots.folders.moveBuddy'),exact:true}).click();
      await page.getByRole('dialog').getByText('小麦 · 项目协作 / 产品体验 / 设计评审',{exact:true}).waitFor();
      await page.keyboard.press('Escape');
      await pinnedRow.click({button:'right'});
      await page.getByRole('menuitem',{name:await ui.t('bots.list.unpin'),exact:true}).click();
      assert.equal(await folder('work').getAttribute('aria-expanded'), 'false');
      await page.waitForFunction(() => document.activeElement?.getAttribute('data-teammate-folder-toggle') === 'work');
      for (const id of ['work','product','review']) await folder(id).click();
      await local.waitFor();
      assert.equal(await pins.getByText('小麦',{exact:false}).count(), 0);
      const menuItem = async key => page.getByRole('menuitem', { name: await ui.t(key), exact: true });
      const input = page.getByRole('textbox', { name: await ui.t('bots.folders.name') });
      const save = page.getByRole('dialog').getByRole('button', { name: await ui.t('bots.folders.save'), exact: true });
      await roster.getByRole('button', { name: await ui.t('bots.list.createMenu'), exact: true }).press('Enter');
      await (await menuItem('bots.folders.create')).click();
      await input.fill('资料归档');
      await save.click();
      const newGroup = roster.getByRole('button', { name: '资料归档', exact: true });
      await newGroup.waitFor();
      const siblingMenu = newGroup.locator('..').getByRole('button', { name: /资料归档/ }).last();
      await siblingMenu.press('Enter');
      await (await menuItem('bots.folders.rename')).click();
      await input.fill('已改名资料');
      await save.click();
      const renamed = roster.getByRole('button', { name: '已改名资料', exact: true });
      await renamed.waitFor();
      await renamed.locator('..').getByRole('button', { name: /已改名资料/ }).last().press('Enter');
      await (await menuItem('bots.folders.delete')).click();
      await page.getByRole('dialog').getByRole('button', { name: await ui.t('bots.folders.delete'), exact: true }).click();
      await renamed.waitFor({ state: 'detached' });
      await folder('work').locator('..').getByRole('button', { name: /项目协作/ }).last().press('Enter');
      await (await menuItem('bots.folders.move')).click();
      await page.getByRole('combobox').press('Enter');
      const invalid = page.getByRole('option', { name: '项目协作 / 产品体验 / 设计评审', exact: true });
      assert.equal(await invalid.getAttribute('aria-disabled'), 'true');
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
      const animation = await folder('review').evaluate(async button => {
        const panel = document.getElementById(button.getAttribute('aria-controls'));
        const start = panel.getBoundingClientRect().height;
        const reducingMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
        const heights = [];
        button.click();
        for (let frame = 0; frame < 24; frame++) {
          await new Promise(requestAnimationFrame);
          heights.push(panel.getBoundingClientRect().height);
          if (heights.at(-1) === 0) break;
        }
        const inert = panel.inert;
        button.click();
        const expanding = [];
        for (let frame = 0; frame < 24; frame++) {
          await new Promise(requestAnimationFrame);
          expanding.push(panel.getBoundingClientRect().height);
          if (expanding.at(-1) === start) break;
        }
        return { start, reducingMotion, heights, inert, expanding, openInert: panel.inert };
      });
      assert(animation.start > 0);
      assert(animation.inert);
      assert.equal(animation.heights.at(-1), 0);
      const passedThroughIntermediateHeight = animation.heights.some(height => height > 0 && height < animation.start);
      assert.equal(passedThroughIntermediateHeight, !animation.reducingMotion);
      assert.equal(animation.openInert, false);
      assert.equal(animation.expanding.at(-1), animation.start);
      assert.equal(animation.expanding.some(height => height > 0 && height < animation.start), !animation.reducingMotion);
      return;
    }
    if (ui.case === 'bound-im') {
      const target = section => page.locator(`[data-task-inbox-section="${section}"] [data-session-id="im-task"]`);
      const pending = target('inbox');
      await pending.hover();
      await ui.capture('pending');
      await pending.getByRole('button', { name: await ui.t('ccAgent.sidebar.inbox.complete'), exact: true }).click();
      const toggle = page.locator('[data-task-inbox-section="archived"] > button').first();
      if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
      const done = target('archived');
      await done.hover();
      await ui.capture('handled');
      await done.click({ button: 'right' });
      const footer = page.locator('[data-task-menu-footer]');
      await footer.getByText(await ui.t('ccAgent.sidebar.sessionMenu.archived'), { exact: true }).waitFor();
      assert.equal(await footer.getByText(await ui.t('ccAgent.sidebar.sessionMenu.unarchive'), { exact: true }).count(), 0);
      await page.keyboard.press('Escape');
      await done.hover();
      await done.getByRole('button', { name: await ui.t('ccAgent.sidebar.inbox.restore'), exact: true }).click();
      await pending.waitFor();
      await ui.capture('reopened');
      return;
    }
    if (ui.case === 'worktree-roundtrip') {
      const toggle = page.locator('[data-task-list-mode-toggle]');
      const strip = page.getByTestId('inbox-environment-health');
      await toggle.click();
      await strip.waitFor();
      await ui.capture('paused');
      await strip.getByRole('button', { name: await ui.t('ccAgent.sidebar.inbox.health.dismiss') }).click();
      await strip.waitFor({ state: 'detached' });
      await toggle.click();
      await page.locator('[data-project-header]').first().waitFor();
      await toggle.click();
      await page.locator('[data-task-inbox-section="inbox"]').waitFor();
      await ui.capture('returned-to-inbox');
      assert.equal(await strip.count(), 0);
      return;
    }
    if (ui.case === 'cleared') {
      await page.evaluate(() => {
        window.__confettiSeen = false;
        new MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (node instanceof Element && node.matches('[data-confetti-burst]')) window.__confettiSeen = true;
            }
          }
        }).observe(document.body, { childList: true, subtree: true });
      });
      const ready = page.locator('[data-session-id="ready"]');
      await ready.hover();
      await ready.getByRole('button', { name: await ui.t('ccAgent.sidebar.inbox.complete'), exact: true }).click();
      await page.locator('[data-inbox-cleared]').waitFor();
      assert.equal(await page.evaluate(() => window.__confettiSeen), false);
      const mood = await page.locator('[data-inbox-cleared]').getAttribute('data-inbox-cleared');
      const pendingHeader = page.locator('[data-task-inbox-section="inbox"] > button');
      await pendingHeader.click();
      await page.locator('[data-inbox-cleared]').waitFor({ state: 'detached' });
      await pendingHeader.click();
      await page.locator('[data-inbox-cleared]').waitFor();
      assert.equal(await page.locator('[data-inbox-cleared]').getAttribute('data-inbox-cleared'), mood);
      assert.equal(await page.evaluate(() => window.__confettiSeen), false);
      await page.mouse.move(1, 639);
      await ui.capture('cleared');
      return;
    }
    if (ui.case === 'health-single') {
      const strip = page.getByTestId('inbox-environment-health');
      await strip.waitFor();
      await ui.capture('health-single');
      await strip.getByRole('button', { name: await ui.t('ccAgent.sidebar.inbox.health.actions.connectGithub'), exact: true }).click();
      assert.equal(
        await page.locator('[data-inbox-scroller]').getAttribute('data-last-health-action'),
        'github:connect',
      );
      return;
    }
    if (ui.case === 'health-worktree-missing') {
      const strip = page.getByTestId('inbox-environment-health');
      await strip.waitFor();
      await strip.getByText(await ui.t('ccAgent.sidebar.inbox.health.worktreeRecycleMissingDesc')).waitFor();
      await ui.capture('health-worktree-missing');
      return;
    }
    if (ui.case === 'health-worktree-locked') {
      const strip = page.getByTestId('inbox-environment-health');
      await strip.waitFor();
      await strip.getByText(await ui.t('ccAgent.sidebar.inbox.health.worktreeRecycleLockedDesc')).waitFor();
      await ui.capture('health-worktree-locked');
      return;
    }
    if (ui.case === 'health-worktree') {
      const strip = page.getByTestId('inbox-environment-health');
      await strip.waitFor();
      await ui.capture('health-worktree');
      await strip.getByRole('button', { name: await ui.t('ccAgent.sidebar.inbox.health.actions.openWorktreeCleanup'), exact: true }).click();
      assert.equal(
        await page.locator('[data-inbox-scroller]').getAttribute('data-last-health-action'),
        '/settings?tab=storage',
      );
      return;
    }
    if (ui.case === 'health-automation-quota') {
      const strip = page.getByTestId('inbox-environment-health');
      await strip.waitFor();
      await ui.capture('health-automation-quota');
      await strip.getByRole('button', { name: await ui.t('ccAgent.sidebar.inbox.health.actions.resolveWithAi'), exact: true }).click();
      assert.equal(
        await page.locator('[data-inbox-scroller]').getAttribute('data-last-health-action'),
        'ai-resolve:3',
      );
      return;
    }
    if (ui.case === 'health-multi') {
      const strip = page.getByTestId('inbox-environment-health');
      await strip.waitFor();
      const toggle = strip.locator('button[aria-expanded]');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      await ui.capture('health-multi-collapsed');
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      await ui.capture('health-multi-expanded');
      return;
    }
    if (ui.case === 'offline') {
      const doneTarget = page.locator('[data-session-id="offline-done-target"]');
      const snoozeTarget = page.locator('[data-session-id="offline-snooze-target"]');
      const completeLabel = await ui.t('ccAgent.sidebar.inbox.complete');
      const snoozeLabel = await ui.t('ccAgent.sidebar.inbox.snooze');
      const unarchiveLabel = await ui.t('ccAgent.sidebar.sessionMenu.unarchive');

      await doneTarget.waitFor();
      await doneTarget.hover();
      assert.equal(await doneTarget.getByRole('button', { name: completeLabel, exact: true }).count(), 1);
      assert.equal(await doneTarget.getByRole('button', { name: snoozeLabel, exact: true }).count(), 1);
      await ui.capture('offline-actions');

      await doneTarget.getByRole('button', { name: completeLabel, exact: true }).click();
      const archivedSection = page.locator('section > button')
        .filter({ hasText: await ui.t('ccAgent.sidebar.inbox.archived') }).locator('..');
      await archivedSection.locator('> button').click();
      await archivedSection.locator('[data-session-id="offline-done-target"]').waitFor();
      await archivedSection.getByText(await ui.t('ccAgent.sidebar.inbox.pendingArchiveSync')).waitFor();

      await snoozeTarget.hover();
      await snoozeTarget.getByRole('button', { name: snoozeLabel, exact: true }).click();
      await page.getByRole('menuitem').filter({ hasText: await ui.t('ccAgent.sidebar.inbox.tomorrow') }).click();
      const snoozedSection = page.locator('section > button')
        .filter({ hasText: await ui.t('ccAgent.sidebar.inbox.snoozed') }).locator('..');
      await snoozedSection.locator('> button').click();
      await snoozedSection.locator('[data-session-id="offline-snooze-target"]').waitFor();
      await snoozedSection.getByText(new RegExp(await ui.t('ccAgent.sidebar.inbox.pendingSync'))).waitFor();
      await ui.capture('offline-queued-states');

      await doneTarget.hover();
      await doneTarget.getByRole('button', { name: unarchiveLabel, exact: true }).click();
      const pendingSection = page.locator('section > button')
        .filter({ hasText: await ui.t('ccAgent.sidebar.inbox.inbox') }).locator('..');
      await pendingSection.locator('[data-session-id="offline-done-target"]').waitFor();
      await ui.capture('offline-undo');
      return;
    }
    if (ui.case === 'pinned-empty') {
      const pins = page.locator('[data-sortable-scope="pinned"]');
      const project = pins.locator('[data-project-header]');
      const child = pins.locator('[data-session-id="pinned-project-child"]');
      await project.waitFor();
      assert.equal(await child.count(), 0);
      await page.evaluate(() => window.__hideEmptyProjects(true));
      await project.waitFor({ state: 'detached' });
      assert.equal(await pins.locator('[data-session-id="pinned-ready"]').count(), 1);
      await ui.capture('empty-project-hidden');
      await page.evaluate(() => window.__addPinnedChild());
      await child.waitFor();
      assert.equal(await project.count(), 1);
      assert.equal(await pins.locator('[data-session-id="previous-child"]').count(), 0);
      assert.equal(await pins.locator('[data-session-id="pinned-ready"]').count(), 1);
      await ui.capture('project-restored');
      return;
    }
    if (ui.case === 'pinned' || ui.case === 'pinned-icons') {
      const pinnedScope = page.locator('[data-sortable-scope="pinned"]');
      const pinnedRow = pinnedScope.locator('[data-session-id="pinned-ready"]');
      const dialogueRow = pinnedScope.locator('[data-session-id="pinned-dialogue"]');
      const pinnedChild = pinnedScope.locator('[data-session-id="pinned-project-child"]');
      const inboxRow = page.locator('[data-task-inbox-section="inbox"] [data-session-id="ready"]');
      await pinnedRow.waitFor();
      await pinnedChild.waitFor();
      await inboxRow.waitFor();
      if (ui.case === 'pinned-icons') {
        assert.equal(await pinnedRow.locator('svg').count(), 1);
        assert.equal(await dialogueRow.locator('svg.lucide-message-square').count(), 1);
        assert.equal(await pinnedChild.locator('svg').count(), 0);
        const folderIcon = await pinnedScope.locator('[data-project-header] svg').first().boundingBox();
        const taskIcon = await pinnedRow.locator('svg').first().boundingBox();
        assert.ok(folderIcon && taskIcon && Math.abs(folderIcon.x - taskIcon.x) <= 2);
        const folderName = await pinnedScope.locator('[data-project-header] span.truncate').first().boundingBox();
        const taskTitle = await pinnedRow.locator('.sidebar-title-marquee').boundingBox();
        assert.ok(folderName && taskTitle && Math.abs(folderName.x - taskTitle.x) <= 2);
        await ui.capture('pinned-default-icons');
        return;
      }
      assert.equal(await pinnedScope.locator('[data-project-source]').count(), 0, 'No project name beside pinned titles in inbox mode');
      assert.equal(await pinnedScope.locator('.lucide-timer').count(), 0, 'No automation mark in pinned rows in inbox mode');
      await pinnedRow.hover();
      const doneLabel = await ui.t('ccAgent.sidebar.inbox.complete');
      const snoozeLabel = await ui.t('ccAgent.sidebar.inbox.snooze');
      const moreLabel = await ui.t('ccAgent.sidebar.sessionMenu.moreActions');
      const archiveLabel = await ui.t('ccAgent.sidebar.sessionMenu.archived');
      for (const row of [pinnedRow, pinnedChild]) {
        await row.hover();
        assert.equal(await row.getByRole('button', { name: snoozeLabel, exact: true }).count(), 0);
        assert.equal(await row.getByRole('button', { name: doneLabel, exact: true }).count(), 0);
        assert.equal(await row.getByRole('button', { name: moreLabel, exact: true }).count(), 0);
        assert.equal(await row.getByRole('button', { name: archiveLabel, exact: true }).count(), 0);
      }
      await inboxRow.hover();
      assert.equal(await inboxRow.getByRole('button', { name: snoozeLabel, exact: true }).count(), 1);
      assert.equal(await inboxRow.getByRole('button', { name: doneLabel, exact: true }).count(), 1);
      await page.mouse.move(1, 639);
      await ui.capture('pinned-inbox-list');
      return;
    }
    if (ui.case === 'reply') {
      const scroller = page.locator('[data-inbox-scroller]');
      const working = page.locator('section').filter({ has: page.locator('button', { hasText: await ui.t('ccAgent.sidebar.inbox.working') }) });
      await working.locator('> button').click();
      await page.locator('[data-session-id="ready"]').click();
      const furthest = await scroller.evaluate((node) => { node.scrollTop = node.scrollHeight; return node.scrollTop; });
      assert.ok(furthest > 0, 'The sidebar must be able to scroll before the reply');
      await scroller.evaluate((node) => { node.scrollTop = 0; });
      await page.locator('[data-session-id="ready"]').hover({ position: { x: 30, y: 10 } });
      await page.evaluate(() => window.__replyToReady());
      await working.locator('[data-session-id="ready"]').waitFor();
      await page.waitForTimeout(400);
      assert.equal(await scroller.evaluate((node) => node.scrollTop), 0, 'The sidebar does not scroll after the moved row');
      await ui.capture('replied');
      return;
    }
    if (ui.case === 'intro') {
      const toggle = page.locator('[data-task-list-mode-toggle]');
      await toggle.click();
      const intro = page.locator('[data-feature-intro]');
      await page.getByText(await ui.t('featureIntro.taskInbox.lead'), { exact: true }).waitFor();
      const box = await intro.boundingBox();
      assert.ok(box && box.height < ui.viewport.height, 'The introduction fits without scrolling');
      await ui.capture('intro');
      await page.getByRole('button', { name: await ui.t('featureIntro.taskInbox.start'), exact: true }).click();
      await intro.waitFor({ state: 'detached' });
      assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
      await toggle.click();
      await toggle.click();
      assert.equal(await intro.count(), 0);
      return;
    }
    if (ui.case === 'structure') {
      const project = page.locator('[data-project-header]').first();
      const inbox = page.locator('section > button').first();
      await project.waitFor();
      await project.click();
      assert.equal(await inbox.count(), 0);
      await ui.capture('task-list-mode');
      const toggle = page.locator('[data-task-list-mode-toggle]');
      assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
      assert.ok(await toggle.getAttribute('aria-description'), 'Unread inbox result in task list mode');
      await ui.capture('mode-toggle');
      await toggle.click();
      await inbox.waitFor();
      assert.equal(await toggle.getAttribute('aria-description'), null, 'Entering the inbox hides the unread indicator');
      await toggle.click();
      await project.waitFor();
      assert.ok(await toggle.getAttribute('aria-description'), 'Leaving with unread results restores the indicator');
      await toggle.click();
      await inbox.waitFor();
      assert.equal(await project.count(), 0);
      assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
      await page
        .locator('section > button')
        .filter({ hasText: await ui.t('ccAgent.sidebar.inbox.archived') })
        .click();
      await page.locator('[data-session-id="done"]').waitFor();
      assert.equal(await page.locator('[data-project-source]').count(), 0, 'No project name beside inbox titles');
      await ui.capture('inbox-mode');
      const pending = page.locator('section > button').filter({ hasText: await ui.t('ccAgent.sidebar.inbox.inbox') });
      const report = page.locator('[data-session-id="report"]');
      await report.waitFor();
      const count = Number(await pending.locator('span').last().innerText());
      const settings = page.getByRole('button').filter({ has: page.locator('svg.lucide-sliders-horizontal') });
      const taskStatusHeading = new RegExp(await ui.t('ccAgent.sidebar.taskStatusHeading'));
      const menuRow = async (key) => page.getByRole('menuitem', { name: new RegExp(`^${await ui.t(key)}`) });
      const modeChoice = async (mode) =>
        page.getByRole('radio', { name: await ui.t(`ccAgent.sidebar.taskListMode.${mode}`), exact: true });
      async function openSettings() {
        await settings.focus();
        await settings.press('Enter');
        await (await modeChoice('tasks')).waitFor();
      }
      async function closeMenu() {
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => document.querySelectorAll('[role="menu"]').length === 0);
      }
      async function openMenu(inboxMode = true) {
        await openSettings();
        assert.equal(await page.getByRole('menuitem', { name: taskStatusHeading }).count(), inboxMode ? 0 : 1);
        assert.equal(await (await modeChoice('inbox')).getAttribute('aria-checked'), String(inboxMode));
      }
      async function openHidden(inboxMode = true) {
        await openMenu(inboxMode);
        await (await menuRow('ccAgent.sidebar.hideHeading')).press('ArrowRight');
      }
      await openHidden();
      const hide = page.getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.sidebar.hideOptions.automations'), exact: true });
      assert.equal(await hide.getAttribute('aria-checked'), 'false');
      await hide.click();
      await report.waitFor({ state: 'detached' });
      assert.equal(await hide.getAttribute('aria-checked'), 'true');
      assert.equal(Number(await pending.locator('span').last().innerText()), count - 1);
      assert.equal(await toggle.getAttribute('aria-description'), null, 'Only the hidden automation was unread');
      await ui.capture('inbox-filter');
      await closeMenu();
      await toggle.click();
      await project.waitFor();
      await report.waitFor();
      const teammate = page.locator('[data-session-id="teammate"]');
      await teammate.waitFor();
      assert.equal(await toggle.getAttribute('aria-description'), null, 'Task mode keeps the inbox filter for its dot');
      await openHidden(false);
      assert.equal(await hide.getAttribute('aria-checked'), 'false');
      await hide.click();
      await report.waitFor({ state: 'detached' });
      await page.getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.sidebar.hideOptions.teammates'), exact: true }).click();
      await teammate.waitFor({ state: 'detached' });
      await page.locator('[data-session-id="ready"]').waitFor();
      await ui.capture('task-list-filters');
      await closeMenu();
      await toggle.click();
      await pending.waitFor();
      assert.equal(await report.count(), 0);
      await openHidden();
      await hide.click();
      await report.waitFor();
      assert.equal(Number(await pending.locator('span').last().innerText()), count);
      await closeMenu();

      const rowStyle = async (key) => page.getByRole('radio', { name: await ui.t(key), exact: true });
      const compact = 'ccAgent.sidebar.viewStyleList';
      const wide = 'ccAgent.sidebar.viewStyleListWide';
      await openSettings();
      await (await rowStyle(compact)).click();
      await closeMenu();
      await toggle.click();
      await project.waitFor();
      await openSettings();
      assert.equal(await (await rowStyle(wide)).getAttribute('aria-checked'), 'true', 'Regular list retains its own row style');
      await closeMenu();
      await toggle.click();
      await pending.waitFor();
      await openSettings();
      assert.equal(await (await rowStyle(compact)).getAttribute('aria-checked'), 'true', 'Inbox restores its row style');
      await (await menuRow('ccAgent.sidebar.taskListMode.inboxTips')).click();
      const introduction = page.getByRole('dialog', { name: await ui.t('featureIntro.taskInbox.title') });
      await introduction.waitFor();
      await page.keyboard.press('Escape');
      await introduction.waitFor({ state: 'detached' });
      await openSettings();
      await (await modeChoice('tasks')).click();
      await project.waitFor();
      assert.equal(await page.getByRole('menuitem', { name: taskStatusHeading }).count(), 1);
      assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
      await ui.capture('menu-mode-switch');
      return;
    }

    await page.mouse.move(1, 639);
    const ready = page.locator('[data-session-id="ready"]');
    const sectionHeader = page.locator('section > button').first();
    const rowBox = await ready.boundingBox();
    const headerBox = await sectionHeader.boundingBox();
    assert.ok(rowBox && headerBox);
    assert.ok(
      Math.abs(rowBox.width - headerBox.width) <= 2,
      `Task row must use section width: ${rowBox.width} / ${headerBox.width}`,
    );
    await page.locator('[data-session-id="ready"]').click();
    assert.equal(await page.locator('[data-session-id="ready"]').count(), 1);
    for (const section of ['working', 'snoozed', 'archived']) {
      await page
        .locator('section > button')
        .filter({ hasText: await ui.t(`ccAgent.sidebar.inbox.${section}`) })
        .first()
        .click();
    }
    await page.locator('[data-session-id="done"]').waitFor();
    const workingSection = page.locator('section > button').filter({ hasText: await ui.t('ccAgent.sidebar.inbox.working') }).locator('..');
    await workingSection.locator('[data-session-id="following"]').waitFor();
    assert.equal(await workingSection.locator('[data-session-id="running"]').count(), 1);
    assert.equal(await workingSection.locator('[data-session-id="waiting"]').count(), 0);
    for (const key of ['ccAgent.sidebar.scheduleBinding.viewTask', 'ccAgent.sidebar.scheduleBinding.label']) {
      assert.equal(await page.locator(`[aria-label="${await ui.t(key)}"]`).count(), 0, 'No automation mark in inbox rows');
    }
    await ui.capture('all-sections');
    await ready.hover();
    const archiveLabel = await ui.t('ccAgent.sidebar.inbox.complete');
    const snoozeLabel = await ui.t('ccAgent.sidebar.inbox.snooze');
    const pinned = page.locator('[data-session-id="waiting"]');
    assert.equal(await pinned.getByRole('button', { name: archiveLabel, exact: true }).count(), 1);
    assert.equal(await pinned.getByRole('button', { name: snoozeLabel, exact: true }).count(), 1);
    const moreLabel = await ui.t('ccAgent.sidebar.sessionMenu.moreActions');
    assert.equal(await ready.getByRole('button', { name: archiveLabel, exact: true }).count(), 1);
    assert.equal(await page.getByRole('button', { name: moreLabel, exact: true }).count(), 0);
    const hoverBox = await ready.boundingBox();
    assert.ok(Math.abs(hoverBox.width - headerBox.width) <= 2);
    await ui.capture('row-actions');
    await ready.click({ button: 'right' });
    await page.getByRole('menu').waitFor();
    await page.getByRole('menuitem', { name: snoozeLabel, exact: true }).waitFor();
    await ui.capture('context-menu');
    await page.keyboard.press('Escape');
    await ready.hover();
    await ready.getByRole('button', { name: archiveLabel, exact: true }).click();
    const archivedSection = page.locator('section > button')
      .filter({ hasText: await ui.t('ccAgent.sidebar.inbox.archived') }).locator('..');
    await archivedSection.locator('[data-session-id="ready"]').waitFor();
    assert.equal(await ready.getByRole('button', {
      name: await ui.t('ccAgent.sidebar.sessionMenu.archived'), exact: true,
    }).count(), 0);
    await ready.click({ button: 'right' });
    await page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.sessionMenu.unarchive'), exact: true }).waitFor();
    assert.equal(await page.getByRole('menuitem', { name: snoozeLabel, exact: true }).count(), 0);
    await page.keyboard.press('Escape');
    await ready.hover();
    await ready
      .getByRole('button', {
        name: await ui.t('ccAgent.sidebar.sessionMenu.unarchive'),
        exact: true,
      })
      .click();
    await ready.getByRole('button', { name: archiveLabel, exact: true }).waitFor();
    await page.locator('[data-session-id="later"]').hover();
    await page
      .locator('[data-session-id="later"]')
      .getByRole('button', { name: await ui.t('ccAgent.sidebar.inbox.snooze'), exact: true })
      .click();
    await page
      .getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.inbox.wake'), exact: true })
      .waitFor();
    await ui.capture('snooze-menu');
    const tomorrow = page
      .getByRole('menuitem')
      .filter({ hasText: await ui.t('ccAgent.sidebar.inbox.tomorrow') });
    assert.equal(await tomorrow.locator('time').count(), 1);
    const previewedUntil = await tomorrow.locator('time').getAttribute('datetime');
    await tomorrow.click();
    await page.waitForFunction(
      (expected) => document.documentElement.dataset.snoozedUntil === expected,
      previewedUntil,
    );
    const later = page.locator('[data-session-id="later"]');
    await later.getByRole('button', { name: snoozeLabel, exact: true }).click();
    const indefinite = page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.inbox.indefinite'), exact: true });
    assert.equal(await indefinite.locator('time').count(), 0);
    await indefinite.click();
    await page.waitForFunction(() => document.documentElement.dataset.snoozedUntil === '9999-12-31T23:59:59.999Z');
    await later.click({ button: 'right' });
    await page.getByRole('menuitem', { name: snoozeLabel, exact: true }).click();
    await page
      .getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.inbox.custom'), exact: true })
      .click();
    const dialog = page.getByRole('alertdialog');
    const input = dialog.locator('input[type="datetime-local"]');
    await input.fill('2000-01-01T09:00');
    const confirm = dialog.getByRole('button', {
      name: await ui.t('ccAgent.sidebar.inbox.snooze'),
      exact: true,
    });
    assert.equal(await confirm.isDisabled(), true);
    const customValue = await page.evaluate(() => {
      const date = new Date();
      date.setDate(date.getDate() + 2);
      date.setHours(10, 30, 0, 0);
      const pad = (value) => String(value).padStart(2, '0');
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T10:30`;
    });
    await input.fill(customValue);
    await ui.capture('custom-time');
    const expectedCustom = await page.evaluate(
      (value) => new Date(value).toISOString(),
      customValue,
    );
    await confirm.click();
    await page.waitForFunction(
      (expected) => document.documentElement.dataset.snoozedUntil === expected,
      expectedCustom,
    );
    assert.equal(await dialog.count(), 0);
    const pinnedTask = page.locator('[data-session-id="waiting"]');
    await pinnedTask.hover();
    await pinnedTask.getByRole('button', { name: snoozeLabel, exact: true }).click();
    await page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.inbox.indefinite'), exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.snoozedSession === 'waiting'
      && document.documentElement.dataset.snoozedUntil === '9999-12-31T23:59:59.999Z'
      && document.documentElement.dataset.patchKeys === 'snoozedUntil');
  },
};
