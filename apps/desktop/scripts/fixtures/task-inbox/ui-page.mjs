import assert from 'node:assert/strict';
import { checkInboxActions, checkInboxScroll } from './check-inbox-actions.mjs';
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
    if (ui.case === 'bound-im') {
      const target = section => page.locator(`[data-task-inbox-section="${section}"] [data-session-id="im-task"]`);
      const pending = target('inbox');
      await pending.hover();
      await ui.capture('pending');
      await pending.getByRole('button', { name: await ui.t('ccAgent.sidebar.inbox.complete'), exact: true }).click();
      await page.getByTestId('inbox-tab-archived').click();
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
      await page.getByTestId('inbox-tab-inbox').click();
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
      await page.getByTestId('inbox-tab-working').click();
      await page.locator('[data-inbox-cleared]').waitFor({ state: 'hidden' });
      await page.getByTestId('inbox-tab-inbox').click();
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
      await page.getByTestId('inbox-tab-archived').click();
      const archivedSection = page.locator('[data-task-inbox-section="archived"]');
      await archivedSection.locator('[data-session-id="offline-done-target"]').waitFor();
      await archivedSection.getByText(await ui.t('ccAgent.sidebar.inbox.pendingArchiveSync')).waitFor();

      await page.getByTestId('inbox-tab-inbox').click();
      await snoozeTarget.hover();
      await snoozeTarget.getByRole('button', { name: snoozeLabel, exact: true }).click();
      await page.getByRole('menuitem').filter({ hasText: await ui.t('ccAgent.sidebar.inbox.tomorrow') }).click();
      await page.getByTestId('inbox-tab-snoozed').click();
      const snoozedSection = page.locator('[data-task-inbox-section="snoozed"]');
      await snoozedSection.locator('[data-session-id="offline-snooze-target"]').waitFor();
      await snoozedSection.getByText(new RegExp(await ui.t('ccAgent.sidebar.inbox.pendingSync'))).waitFor();
      await ui.capture('offline-queued-states');

      await page.getByTestId('inbox-tab-archived').click();
      await doneTarget.hover();
      await doneTarget.getByRole('button', { name: unarchiveLabel, exact: true }).click();
      await page.getByTestId('inbox-tab-inbox').click();
      const pendingSection = page.locator('[data-task-inbox-section="inbox"]');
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
      await checkInboxScroll(page, ui, scroller);
      const working = page.locator('[data-task-inbox-section="working"]');
      await page.locator('[data-session-id="ready"]').click();
      await scroller.evaluate((node) => { node.scrollTop = 0; });
      await page.locator('[data-session-id="ready"]').hover({ position: { x: 30, y: 10 } });
      await page.evaluate(() => window.__replyToReady());
      await working.locator('[data-session-id="ready"]').waitFor({ state: 'attached' });
      await page.waitForTimeout(400);
      assert.equal(await scroller.evaluate((node) => node.scrollTop), 0, 'The sidebar does not scroll after the moved row');
      await page.getByTestId('inbox-tab-working').click();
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
      const inbox = page.getByTestId('inbox-tab-inbox');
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
      const unreadDot = inbox.locator('.inbox-tab-unread');
      assert.ok(await unreadDot.isVisible(), 'Opening the selected section keeps its unread result');
      const pendingCount = inbox.locator('.tabular-nums');
      const countBox = await pendingCount.boundingBox();
      const dotBox = await unreadDot.boundingBox();
      const tabBox = await inbox.boundingBox();
      const gap = dotBox.x - countBox.x - countBox.width;
      assert.ok(gap >= 0 && gap <= 2, 'The unread dot stays next to the count');
      assert.ok(dotBox.y < countBox.y && dotBox.y >= tabBox.y + 3, 'The dot is raised but inset from the top');
      assert.ok(dotBox.x + dotBox.width <= tabBox.x + tabBox.width - 3, 'The dot clears the rounded end');
      assert.equal(await inbox.getByText(await ui.t('bots.glance.unread')).count(), 0);
      assert.ok((await inbox.getAttribute('aria-label')).includes(await ui.t('bots.glance.unread')));
      await toggle.click();
      await project.waitFor();
      assert.ok(await toggle.getAttribute('aria-description'), 'Leaving with unread results restores the indicator');
      await toggle.click();
      await inbox.waitFor();
      assert.equal(await project.count(), 0);
      assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
      await page.getByTestId('inbox-tab-archived').click();
      await page.locator('[data-session-id="done"]').waitFor();
      assert.ok(await unreadDot.isVisible(), 'An inactive section still signals unread results');
      assert.equal(await page.locator('.inbox-tab-unread').count(), 1);
      assert.equal(await page.locator('[data-project-source]').count(), 0, 'No project name beside inbox titles');
      await ui.capture('inbox-mode');
      const pending = page.getByTestId('inbox-tab-inbox');
      await pending.click();
      const report = page.locator('[data-session-id="report"]');
      await report.waitFor();
      const count = Number(await pendingCount.innerText());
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
      assert.equal(Number(await pendingCount.innerText()), count - 1);
      assert.equal(await toggle.getAttribute('aria-description'), null, 'Only the hidden automation was unread');
      assert.equal(await unreadDot.count(), 0, 'Filtered results do not light the tab');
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
      assert.equal(Number(await pendingCount.innerText()), count);
      await closeMenu();

      const rowStyle = async (key) => {
        await (await menuRow('ccAgent.sidebar.displayHeading')).press('ArrowRight');
        const item = page.getByRole('menuitem', { name: await ui.t(key), exact: true });
        await item.waitFor();
        return item;
      };
      const compact = 'ccAgent.sidebar.viewStyleList';
      const wide = 'ccAgent.sidebar.viewStyleListWide';
      await openSettings();
      await (await rowStyle(compact)).click();
      await page.keyboard.press('ArrowLeft');
      await closeMenu();
      await toggle.click();
      await project.waitFor();
      await openSettings();
      assert.equal(await (await rowStyle(wide)).locator('svg.lucide-check').count(), 1, 'Regular list retains its own row style');
      await page.keyboard.press('ArrowLeft');
      await closeMenu();
      await toggle.click();
      await pending.waitFor();
      await openSettings();
      assert.equal(await (await rowStyle(compact)).locator('svg.lucide-check').count(), 1, 'Inbox restores its row style');
      await page.keyboard.press('ArrowLeft');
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

    await checkInboxActions(page, ui);
  },
};
