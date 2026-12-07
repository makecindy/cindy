import assert from 'node:assert/strict';
export default {
  name: 'task-inbox',
  entry: './fixture.tsx',
  viewport: { width: 320, height: 640 },
  real: 'TaskInbox, SessionEntryRows, SessionItem, shared inbox classifier',
  notCovered: 'Persistence, remote devices, mobile native sheets, full sidebar filtering',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({dataOwnerId: "fixture", isAuthenticated: false});',
    },
  },
  cases: {
    'worktree-roundtrip': {
      about: 'A dismissed worktree group stays hidden after switching to the list and back',
    },
    structure: {
      about: 'Switch modes and filter automation tasks from the inbox menu',
      // Leave room next to the sidebar for its cascading desktop menus.
      viewport: { width: 880, height: 560 },
    },
    list: { about: 'Default list-row presentation with inbox actions at narrow width' },
    default: {
      about: 'Switch between the four Inbox tabs and keep the existing task actions',
    },
    reply: {
      about: 'Tabs stay visible during scrolling; replying moves the task without scrolling the sidebar',
    },
    pinned: {
      about: 'Pinned items in inbox mode share inbox display rules without Snooze or Done buttons',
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
    'health-automation-quota': {
      about: 'Blocked automations surface shared subscription quota cause, earliest reset time, and one-click Resolve with AI action',
    },
  },
  async check(page, ui) {
    const tab = async (section) => {
      const label = await ui.t('ccAgent.sidebar.inbox.' + section);
      return page.getByRole('tab', { name: new RegExp('^' + label + ' [0-9]+$') });
    };
    const panel = (section) => page.locator('[data-task-inbox-section="' + section + '"]');
    const select = async (section) => (await tab(section)).click();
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
      await select('archived');
      await page.locator('[data-inbox-cleared]').waitFor({ state: 'detached' });
      await select('inbox');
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

      // Queue offline Complete -> moves to Archived with pending-archive subtitle
      await doneTarget.getByRole('button', { name: completeLabel, exact: true }).click();
      const archivedSection = panel('archived');
      await select('archived');
      await archivedSection.locator('[data-session-id="offline-done-target"]').waitFor();
      await archivedSection.getByText(await ui.t('ccAgent.sidebar.inbox.pendingArchiveSync')).waitFor();

      // Queue offline Snooze -> moves to Snoozed with pending-sync indicator
      await select('inbox');
      await snoozeTarget.hover();
      await snoozeTarget.getByRole('button', { name: snoozeLabel, exact: true }).click();
      await page.getByRole('menuitem').filter({ hasText: await ui.t('ccAgent.sidebar.inbox.tomorrow') }).click();
      const snoozedSection = panel('snoozed');
      await select('snoozed');
      await snoozedSection.locator('[data-session-id="offline-snooze-target"]').waitFor();
      await snoozedSection.getByText(new RegExp(await ui.t('ccAgent.sidebar.inbox.pendingSync'))).waitFor();
      await ui.capture('offline-queued-states');

      // Offline Undo on queued Complete restores it back to Pending
      await select('archived');
      await doneTarget.hover();
      await doneTarget.getByRole('button', { name: unarchiveLabel, exact: true }).click();
      await select('inbox');
      await panel('inbox').locator('[data-session-id="offline-done-target"]').waitFor();
      await ui.capture('offline-undo');
      return;
    }
    if (ui.case === 'pinned') {
      const pinnedScope = page.locator('[data-sortable-scope="pinned"]');
      const pinnedRow = pinnedScope.locator('[data-session-id="pinned-ready"]');
      const pinnedChild = pinnedScope.locator('[data-session-id="pinned-project-child"]');
      const inboxRow = page.locator('[data-task-inbox-section="inbox"] [data-session-id="ready"]');
      await pinnedRow.waitFor();
      await pinnedChild.waitFor();
      await inboxRow.waitFor();
      // Same inbox display rules: no inline project name and no automation mark in pinned rows.
      assert.equal(await pinnedScope.locator('[data-project-source]').count(), 0, 'No project name beside pinned titles in inbox mode');
      assert.equal(await pinnedScope.locator('.lucide-timer').count(), 0, 'No automation mark in pinned rows in inbox mode');
      await pinnedRow.hover();
      // The sole difference from inbox rows: no Snooze, Done, More, or Archive buttons on hover.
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
      // Regular inbox rows right below still expose Snooze + Done on hover.
      await inboxRow.hover();
      assert.equal(await inboxRow.getByRole('button', { name: snoozeLabel, exact: true }).count(), 1);
      assert.equal(await inboxRow.getByRole('button', { name: doneLabel, exact: true }).count(), 1);
      await page.mouse.move(1, 639);
      await ui.capture('pinned-inbox-list');
      return;
    }
    if (ui.case === 'reply') {
      const scroller = page.locator('[data-inbox-scroller]');
      const tabList = page.getByRole('tablist');
      const tabs = tabList.getByRole('tab');
      await tabs.last().waitFor();
      assert.equal(await tabs.count(), 4);
      const viewport = await scroller.boundingBox();
      const scrolled = await scroller.evaluate((node) => {
        node.scrollTop = node.clientHeight;
        return node.scrollTop;
      });
      assert.ok(viewport && scrolled >= viewport.height, 'The pending list scrolls at least one viewport');
      const stuck = await tabList.boundingBox();
      const stickyHeader = await tabList.locator('..').boundingBox();
      assert.ok(stickyHeader && Math.abs(viewport.y - stickyHeader.y) <= 1,
        'The tab row sticks to the top of the scroller: ' + JSON.stringify({ viewport, stickyHeader, scrolled }));
      const boxes = await Promise.all((await tabs.all()).map((item) => item.boundingBox()));
      assert.ok(stuck && boxes[0] && boxes.every((box) => box && Math.abs(box.y - boxes[0].y) <= 1
        && box.x >= stuck.x && box.x + box.width <= stuck.x + stuck.width + 1), 'All four tabs fit in one row');
      await ui.capture('long-pending-scrolled');
      await select('archived');
      assert.equal(await (await tab('archived')).getAttribute('aria-selected'), 'true');
      await panel('archived').locator('[data-session-id="done"]').waitFor();
      await ui.capture('archived-from-long-list');
      await (await tab('archived')).press('Home');
      assert.equal(await (await tab('inbox')).getAttribute('aria-selected'), 'true');
      await page.locator('[data-session-id="ready"]').click();
      await scroller.evaluate((node) => { node.scrollTop = 0; });
      // Reading a row inside the list must allow it to change sections.
      await page.locator('[data-session-id="ready"]').hover({ position: { x: 30, y: 10 } });
      await page.evaluate(() => window.__replyToReady());
      await page.locator('[data-session-id="ready"]').waitFor({ state: 'detached' });
      assert.equal(await scroller.evaluate((node) => node.scrollTop), 0, 'The sidebar does not scroll after the moved row');
      await select('working');
      await panel('working').locator('[data-session-id="ready"]').waitFor();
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
      // Shown once: leaving and entering again goes straight to the inbox.
      await toggle.click();
      await toggle.click();
      assert.equal(await intro.count(), 0);
      return;
    }
    if (ui.case === 'structure') {
      const project = page.locator('[data-project-header]').first();
      const inbox = panel('inbox');
      await project.waitFor();
      await project.click();
      assert.equal(await inbox.count(), 0);
      await ui.capture('task-list-mode');
      // The toggle at the right end of the top chrome row switches modes and shows pressed in the inbox.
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
      await select('archived');
      await page.locator('[data-session-id="done"]').waitFor();
      // The project icon is enough: no project name beside inbox titles (2026-11-18 user decision).
      assert.equal(await page.locator('[data-project-source]').count(), 0, 'No project name beside inbox titles');
      await ui.capture('inbox-mode');
      await select('inbox');
      const pending = await tab('inbox');
      const report = page.locator('[data-session-id="report"]');
      await report.waitFor();
      const count = Number(await pending.locator('span').last().innerText());
      const settings = page.getByRole('button').filter({ has: page.locator('svg.lucide-sliders-horizontal') });
      const taskStatusHeading = new RegExp(await ui.t('ccAgent.sidebar.taskStatusHeading'));
      const menuRow = async (key) => page.getByRole('menuitem', { name: new RegExp(`^${await ui.t(key)}`) });
      const modeChoice = async (mode) =>
        page.getByRole('radio', { name: await ui.t(`ccAgent.sidebar.taskListMode.${mode}`), exact: true });
      // The menu keeps the list mode switch and shows each mode its own rows (2026-11-28 user decision).
      // Wait for each open and close to finish: keys sent while a panel is still animating go astray.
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
      // What to hide is its own row beside the filters, checked like the grouping choices.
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
      // Every teammate's tasks are hidden from the same submenu (2026-11-28 user decision).
      await page.getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.sidebar.hideOptions.teammates'), exact: true }).click();
      await teammate.waitFor({ state: 'detached' });
      await page.locator('[data-session-id="ready"]').waitFor();
      await ui.capture('task-list-filters');
      await closeMenu();
      await toggle.click();
      await pending.waitFor();
      assert.equal(await report.count(), 0);
      // Each mode keeps its own hidden kinds: showing automations again here leaves the task list as it was.
      await openHidden();
      await hide.click();
      await report.waitFor();
      assert.equal(Number(await pending.locator('span').last().innerText()), count);
      await closeMenu();

      // Row style is chosen in place, and each mode keeps its own.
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
      // 「收件箱使用技巧」 reopens the introduction, which otherwise shows once per computer.
      await (await menuRow('ccAgent.sidebar.taskListMode.inboxTips')).click();
      const introduction = page.getByRole('dialog', { name: await ui.t('featureIntro.taskInbox.title') });
      await introduction.waitFor();
      await page.keyboard.press('Escape');
      await introduction.waitFor({ state: 'detached' });
      await openSettings();
      // The switch inside the menu changes the list and the menu's own rows without closing it.
      await (await modeChoice('tasks')).click();
      await project.waitFor();
      assert.equal(await page.getByRole('menuitem', { name: taskStatusHeading }).count(), 1);
      assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
      await ui.capture('menu-mode-switch');
      return;
    }

    // Hidden inbox actions must not reserve a second column beside the task row.
    // Check a non-hovered row after focusing a different task so keyboard actions remain covered.
    await page.mouse.move(1, 639);
    const ready = page.locator('[data-session-id="ready"]');
    const sectionHeader = panel('inbox');
    const rowBox = await ready.boundingBox();
    const headerBox = await sectionHeader.boundingBox();
    assert.ok(rowBox && headerBox);
    assert.ok(
      Math.abs(rowBox.width - headerBox.width) <= 2,
      `Task row must use section width: ${rowBox.width} / ${headerBox.width}`,
    );
    await page.locator('[data-session-id="ready"]').click();
    assert.equal(await page.locator('[data-session-id="ready"]').count(), 1);
    await ui.capture('pending');
    await select('archived');
    await page.locator('[data-session-id="done"]').waitFor();
    await select('working');
    const workingSection = panel('working');
    await workingSection.locator('[data-session-id="following"]').waitFor();
    assert.equal(await workingSection.locator('[data-session-id="running"]').count(), 1);
    assert.equal(await workingSection.locator('[data-session-id="waiting"]').count(), 0);
    // Schedules have loaded ('following' sits in Working). The inbox still shows no automation
    // mark, although 'ready' and 'following' are bound to automations (2026-11-18 user decision).
    for (const key of ['ccAgent.sidebar.scheduleBinding.viewTask', 'ccAgent.sidebar.scheduleBinding.label']) {
      assert.equal(await page.locator(`[aria-label="${await ui.t(key)}"]`).count(), 0, 'No automation mark in inbox rows');
    }
    await ui.capture('working');
    await select('inbox');
    await ready.hover();
    // Inbox shows a one-click Done instead of the two-step archive.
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
    // One click on Done archives at once (even for the open task). The list holds still while
    // hovered, but an explicit Done leaves its slot immediately; restore brings it back.
    await ready.hover();
    await ready.getByRole('button', { name: archiveLabel, exact: true }).click();
    await select('archived');
    const archivedSection = panel('archived');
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
    await select('inbox');
    await ready.getByRole('button', { name: archiveLabel, exact: true }).waitFor();
    await select('snoozed');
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
    // A pinned task snoozes like any other; the write carries only the snooze, so it stays pinned.
    await select('inbox');
    const pinnedTask = page.locator('[data-session-id="waiting"]');
    await pinnedTask.hover();
    await pinnedTask.getByRole('button', { name: snoozeLabel, exact: true }).click();
    await page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.inbox.indefinite'), exact: true }).click();
    await page.waitForFunction(() => document.documentElement.dataset.snoozedSession === 'waiting'
      && document.documentElement.dataset.snoozedUntil === '9999-12-31T23:59:59.999Z'
      && document.documentElement.dataset.patchKeys === 'snoozedUntil');
  },
};
