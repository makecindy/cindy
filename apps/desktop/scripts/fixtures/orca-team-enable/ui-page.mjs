import assert from 'node:assert/strict';
import { checkWorkerRoleNames } from '../collab-start/worker-role-names.mjs';

export default {
  name: 'orca-team-enable',
  entry: '../collab-start/fixture.tsx',
  viewport: { width: 1320, height: 840 },
  real: 'Start Collaboration dialog, active collaboration toolbar, team canvas, member editor, team creation queue, and local chat summary',
  notCovered: 'Actual Host writes, live devices, native folders, worktrees, and cross-computer creation',
  cases: {
    'ssh-favorite': { about: 'Move a saved team member with a remote Agent back to the SSH host' },
    'worker-role-names': { about: 'Worker display names with team mode on' },
    'append-composer-archive': { about: 'Archive remote and local members, refresh capacity, and close after the last member' },
    'append-composer-open': { about: 'Open the append canvas from a Lead composer beside the collaboration sidebar' },
    'append-composer-collapsed': { about: 'Open the same append canvas with the collaboration sidebar absent' },
    'append-composer-limit': { about: 'View the existing team when all Worker slots are occupied' },
    'append-composer-permission': { about: 'Append explicit Full access from the Lead composer without confirmation' },
    'append-hard-limit': { about: 'Explain why teams that exceed the available slots are disabled' },
    'append-clear': { about: 'Clear the pending append roster and restore the previous draft explicitly' },
    'append-plan': { about: 'Plan additions beside existing members of an active team' },
    'append-creating': { about: 'Show running append progress with the mode switch disabled' },
    'append-partial': { about: 'Keep the active roster visible while offering retry for a failed addition' },
    'append-partial-reopen': { about: 'Reopen a partial append and submit only the remaining member' },
    'append-favorite': { about: 'Use a saved team to plan additions and avoid a duplicate display name' },
    'append-permission': { about: 'Close a mixed-permission draft without writes, then append with the default permission captured' },
    'append-permission-retry': { about: 'Retry a member with the same default permission captured on submission' },
    default: { about: 'Open the team planner, switch modes without losing the draft, then let progress continue in the background' },
    'chat-single': { about: 'Show the completed chat card for one Worker' },
    'local-rollback': { about: 'Edit the team draft and switch to single mode after a verified local rollback' },
    partial: { about: 'Show a partial result and retry only the failed member from the chat card' },
    'new-task-cancel': { about: 'Remove the last member and return to the ordinary composer' },
    'new-task': { about: 'Configure a team, save it to the Lead composer, then send and show its creation progress on the canvas' },
    'progress-focus': { about: 'Reopen creation progress with the pointer, then focus its close button from the keyboard' },
    'single-progress': { about: 'Show real creation progress for three members on one computer', viewport: { width: 1440, height: 900 } },
    'progress-motion': { about: 'Follow four members being created across two computers with motion enabled' },
    'progress-motion-reduced': { about: 'Keep creation states visible without animations when Cindy motion is reduced' },
    'v5-progress': { about: 'Ordinary team creation with the v5 comparison data' },
    'v5-new-progress': { about: 'New-task team creation with the v5 comparison data' },
    'v5-new-progress-long-title': { about: 'Truncate the long Lead name on the canvas and fit the member and computer counts in the header', viewport: { width: 760, height: 840 } },
    'v5-summary': { about: 'Partial team summary with the v5 comparison data' },
    'reopen-draft': { about: 'Close an unsent team and reopen it with the same members and initial instruction' },
    'first-rollback': { about: 'Edit a rolled-back first enable and reopen the planner in single mode' },
    'initial-tasks': { about: 'Compare team cards and the initial-task editor before and after inserting a suggested task', viewport: { width: 1440, height: 900 } },
  },
  async ready(page) {
    await page.locator('[data-ui-page-control], [data-testid="fixture-lead-composer"]').waitFor();
  },
  async check(page, ui) {
    if (ui.case === 'ssh-favorite') {
      await page.getByRole('radio', { name: await ui.t('orca.teamMode.team'), exact: true }).click();
      await page.getByRole('button', { name: '交付前检查', exact: true }).click();
      const members = page.getByRole('region', { name: await ui.t('orca.teamView.members') });
      const developer = members.getByRole('button', { name: await ui.t('orca.createWorker.templates.developer.name'), exact: true });
      const settings = page.getByRole('complementary', { name: await ui.t('orca.teamView.memberSettings') });
      const start = page.getByRole('button', { name: await ui.t('orca.teamView.start', { count: 2 }), exact: true });
      await developer.waitFor();
      await ui.capture('member-card');
      await developer.click();
      const clear = settings.getByRole('button', { name: await ui.t('orca.teamView.favorites.clearExecutionDevice') });
      await clear.waitFor();
      const model = settings.getByRole('button', { name: /Fixture Model/ });
      assert.equal(await model.count(), 0);
      assert.equal(await start.isDisabled(), true);
      await ui.capture('remote-agent');
      await clear.click();
      await model.waitFor();
      assert.equal(await clear.count(), 0);
      assert.equal(await start.isDisabled(), false);
      await ui.capture('ssh-host');
      return;
    }
    if (ui.case === 'worker-role-names') return checkWorkerRoleNames(page, ui, true);
    const viewTeamLabel = () => ui.t(ui.role === 'before' ? 'orca.teamChatCard.viewProgress' : 'orca.teamChatCard.viewTeam');
    const checkEmptyAppendAction = async (dialog) => {
      const name = ui.role === 'before'
        ? await ui.t('orca.teamView.appendMembers', { count: 0 })
        : await ui.t('orca.teamProgress.done');
      assert.equal(await dialog.getByRole('button', { name, exact: true }).isDisabled(), ui.role === 'before');
    };
    const composerPermission = ui.case === 'append-composer-permission';
    if (ui.case.startsWith('append-composer') && !composerPermission) {
      const hasSidebar = ui.case === 'append-composer-open';
      const archiving = ui.case === 'append-composer-archive';
      const atLimit = ui.case === 'append-composer-limit' || archiving;
      const button = page.getByRole('button', { name: await ui.t('orca.newTaskTeam.teamCount', { count: 2 }), exact: true });
      const sidebar = page.getByTestId('fixture-collaboration-sidebar');
      const dialog = page.getByRole('dialog', { name: await ui.t('orca.teamView.appendTitle'), exact: true });
      const roster = dialog.locator('[data-existing-team-member]');
      await button.waitFor();
      assert.equal(await sidebar.count(), hasSidebar ? 1 : 0);
      await ui.capture('lead-composer');
      await button.click();
      await roster.last().waitFor();
      assert.equal(await roster.count(), 2);
      assert.equal(await roster.getByRole('button').count(), ui.role === 'before' ? 2 : 4);
      await checkEmptyAppendAction(dialog);
      if (atLimit) {
        assert.equal(await dialog.getByRole('button', {
          name: await ui.t('orca.teamView.developmentReview'), exact: true,
        }).isDisabled(), true);
        assert.equal(await dialog.getByRole('radio', { name: await ui.t('orca.teamMode.single'), exact: true }).isDisabled(), true);
      }
      assert.deepEqual(await page.evaluate(() => window.collabStart.appendWrites()), []);
      await ui.capture('append-canvas');
      if (archiving) {
        const template = dialog.getByRole('button', { name: await ui.t('orca.teamView.developmentReview'), exact: true });
        const single = dialog.getByRole('radio', { name: await ui.t('orca.teamMode.single'), exact: true });
        const archive = async (name) => {
          const card = roster.filter({ hasText: name });
          await card.getByRole('button', { name: await ui.t('orca.rolePill.archiveWorkerAria', { name }), exact: true }).click();
          const confirmation = page.getByRole('alertdialog');
          await confirmation.waitFor();
          return confirmation;
        };
        const developer = await ui.t('orca.createWorker.templates.developer.name');
        const confirmText = await ui.t('newChat.collaboration.archiveWorkerConfirmConfirm');
        const remote = await archive('调研');
        const remoteDescriptionKey = ui.role === 'before'
          ? 'orca.rolePill.archiveRemoteWorkerConfirmDesc'
          : 'orca.rolePill.archiveRemoteOwnedWorktreeConfirmDesc';
        await remote.getByText(await ui.t(remoteDescriptionKey, { device: 'Mac Studio' }), { exact: true }).waitFor();
        await ui.capture('archive-confirmation');
        await remote.getByRole('button', { name: confirmText, exact: true }).click();
        await page.waitForFunction(() => document.querySelectorAll('[data-existing-team-member]').length === 1);
        await roster.filter({ hasText: '调研' }).waitFor({ state: 'detached' });
        assert.equal(await roster.count(), 1);
        assert.equal(await single.isEnabled(), true);
        assert.equal(await template.isDisabled(), true);
        await ui.capture('archive-updated-roster');
        const local = await archive(developer);
        await local.getByRole('button', { name: confirmText, exact: true }).click();
        await dialog.waitFor({ state: 'detached' });
        assert.deepEqual(await page.evaluate(() => window.collabStart.appendWrites()), []);
        return;
      }
      await dialog.getByRole('button', { name: await ui.t('orca.teamView.close'), exact: true }).click();
      await dialog.waitFor({ state: 'detached' });
      if (hasSidebar) {
        await sidebar.getByRole('button', { name: await ui.t('orca.rolePill.createWorker'), exact: true }).click();
        await page.getByRole('dialog', { name: await ui.t('orca.createWorker.title'), exact: true }).waitFor();
      }
      return;
    }
    if (ui.case.startsWith('append-')) {
      const partialAppend = ui.case.startsWith('append-partial');
      const retryPermission = ui.case === 'append-permission-retry';
      const checkPermission = ui.case === 'append-permission' || retryPermission || composerPermission;
      const singleTitle = await ui.t('orca.createWorker.title');
      const appendTitle = await ui.t('orca.teamView.appendTitle');
      const singleLabel = await ui.t('orca.teamMode.single');
      const teamLabel = await ui.t('orca.teamMode.team');
      const templateLabel = await ui.t('orca.teamView.developmentReview');
      const singleDialog = page.getByRole('dialog', { name: singleTitle, exact: true });
      if (composerPermission) {
        assert.equal(await page.getByTestId('fixture-collaboration-sidebar').count(), 0);
        await page.getByRole('button', { name: await ui.t('orca.newTaskTeam.teamCount', { count: 2 }), exact: true }).click();
      } else {
        await page.getByRole('button', { name: await ui.t('orca.rolePill.createWorker'), exact: true }).click();
        const initiallySingle = singleDialog.getByRole('radio', { name: singleLabel, exact: true });
        await initiallySingle.waitFor();
        assert.equal(await initiallySingle.getAttribute('aria-checked'), 'true');
        await singleDialog.getByRole('radio', { name: teamLabel, exact: true }).click();
      }
      const dialog = page.getByRole('dialog', { name: appendTitle, exact: true });
      const single = dialog.getByRole('radio', { name: singleLabel, exact: true });
      const team = dialog.getByRole('radio', { name: teamLabel, exact: true });
      const canvas = dialog.getByTestId('worker-team-canvas');
      const existing = canvas.locator('[data-existing-team-member]');
      const allCards = canvas.locator('[data-existing-team-member], button[data-team-action][aria-pressed]');
      const existingLabel = await ui.t('orca.teamView.alreadyOnTeam');
      const membershipIcons = existing.getByRole('img', { name: existingLabel, exact: true });
      const existingBadges = ui.role === 'before'
        ? membershipIcons.or(existing.getByText(existingLabel, { exact: true })) : membershipIcons;
      await existingBadges.first().waitFor();
      assert.equal(await existingBadges.count(), 2);
      assert.equal(await existing.count(), 2);
      assert.equal(await allCards.count(), 2);
      const existingNameNodes = existing.locator('span.text-13 span[title]');
      const existingNames = await existingNameNodes.allTextContents();
      assert.deepEqual(existingNames, ['开发', '调研']);
      assert.equal(await existing.getByRole('button').count(), ui.role === 'before' ? 2 : 4);
      assert.equal(await dialog.getByRole('dialog', { name: await ui.t('orca.teamView.addMember') }).count(), 0);
      assert.equal(await canvas.getByRole('button', { name: '开发 2', exact: true }).count(), 0);
      assert.equal(await dialog.getByRole('button', { name: templateLabel, exact: true }).getAttribute('aria-pressed'), 'false');
      await checkEmptyAppendAction(dialog);
      assert.equal(await canvas.locator('.worker-team-device span[aria-hidden][class*="bg-[var(--status-success)]"]').count(), 2);
      const folder = existing.getByText('design-system', { exact: true });
      assert.equal(await folder.getAttribute('title'), '/projects/design-system');
      if (ui.case === 'append-hard-limit') {
        const hint = await ui.t('orca.teamView.applyHardLimit', { count: 3 });
        for (const name of [templateLabel, '交付前检查']) {
          const option = dialog.getByRole('button', { name, exact: true });
          assert.equal(await option.isDisabled(), true);
          await option.locator('..').hover();
          await page.getByRole('tooltip', { name: hint, exact: true }).waitFor();
          if (name === templateLabel) await ui.capture('comparison');
          await dialog.getByRole('button', { name: await ui.t('orca.teamView.close'), exact: true }).hover();
          await page.getByRole('tooltip', { name: hint, exact: true }).waitFor({ state: 'hidden' });
        }
        assert.equal(await canvas.getByRole('button', { name: await ui.t('orca.teamView.addMember'), exact: true }).first().isEnabled(), true);
        assert.deepEqual(await page.evaluate(() => window.collabStart.appendWrites()), []);
        return;
      }
      if (ui.case === 'append-favorite') {
        const favorite = dialog.getByRole('button', { name: '交付前检查', exact: true });
        await favorite.click();
        assert.equal(await favorite.getAttribute('aria-pressed'), 'true');
      } else {
        await dialog.getByRole('button', { name: templateLabel, exact: true }).click();
      }
      const developer = canvas.getByRole('button', { name: `${await ui.t('orca.createWorker.templates.developer.name')} 2`, exact: true });
      if (ui.case === 'append-clear') {
        const reviewerName = await ui.t('orca.createWorker.templates.reviewer.name');
        const developerName = await ui.t('orca.createWorker.templates.developer.name');
        const reviewer = canvas.getByRole('button', { name: reviewerName, exact: true });
        const task = '核对交付清单。';
        await developer.click();
        await canvas.getByRole('button', { name: await ui.t('orca.teamView.removeMember', { name: `${developerName} 2` }), exact: true }).click();
        await reviewer.click();
        await dialog.getByRole('textbox', { name: await ui.t('orca.createWorker.initialTaskLabel'), exact: true }).fill(task);
        await dialog.getByRole('button', { name: await ui.t('orca.teamView.developmentTest'), exact: true }).click();
        const clearLabel = await ui.t(ui.role === 'before' ? 'orca.teamView.favorites.blank' : 'orca.teamView.existingEdit.clearPendingMembers');
        const clear = dialog.getByRole('button', { name: clearLabel, exact: true });
        await clear.click();
        assert.equal(await existing.count(), 2);
        await ui.capture('comparison');
        if (ui.role === 'before') return;
        assert.equal(await allCards.count(), 2);
        assert.equal(await clear.count(), 0);
        await checkEmptyAppendAction(dialog);
        await dialog.getByRole('button', { name: await ui.t('orca.teamView.favorites.restoreDraft'), exact: true }).click();
        assert.equal(await allCards.count(), 3);
        await reviewer.click();
        assert.equal(await dialog.getByRole('textbox', { name: await ui.t('orca.createWorker.initialTaskLabel'), exact: true }).inputValue(), task);
        assert.deepEqual(await page.evaluate(() => window.collabStart.appendWrites()), []);
        await ui.capture('restored');
        return;
      }
      await developer.click();
      await dialog.getByRole('textbox', { name: await ui.t('orca.createWorker.initialTaskLabel'), exact: true }).waitFor();
      assert.equal(await existing.count(), 2);
      assert.equal(await allCards.count(), 4);
      assert.deepEqual(await existingNameNodes.allTextContents(), existingNames);
      if (ui.case === 'append-plan' || ui.case === 'append-favorite') {
        for (const key of ['save', 'saveNew', 'saved', 'update']) {
          const name = await ui.t(`orca.teamView.favorites.${key}`);
          assert.equal(await dialog.getByRole('button', { name, exact: true, includeHidden: true }).count(), 0);
        }
        assert.equal(await dialog.getByText(await ui.t('orca.teamView.favorites.new'), { exact: true }).count(), 0);
        await ui.capture('comparison');
      }
      const add = dialog.getByRole('button', { name: await ui.t('orca.teamView.appendMembers', { count: 2 }), exact: true });
      const confirmation = page.getByRole('alertdialog', { name: await ui.t('newChat.chatInput.fullAccessConfirmation.title') });
      if (checkPermission) {
        const reviewer = await ui.t('orca.createWorker.templates.reviewer.name');
        await canvas.getByRole('button', { name: reviewer, exact: true }).click();
        await dialog.getByTestId('worker-permission-mode').getByRole('button', { expanded: false }).click();
        const fullAccess = await ui.t('newChat.permissionSelector.modes.codex.bypassPermissions.label');
        await page.getByRole('option', { name: fullAccess }).click();
        if (ui.case === 'append-permission') {
          const originalPrefs = await page.evaluate(() => localStorage.getItem('workerCreationPrefs'));
          await dialog.getByRole('button', { name: await ui.t('orca.teamView.close'), exact: true }).click();
          await dialog.waitFor({ state: 'hidden' });
          assert.deepEqual(await page.evaluate(() => window.collabStart.appendWrites()), []);
          assert.equal(await page.evaluate(() => localStorage.getItem('workerCreationPrefs')), originalPrefs);
          await page.getByRole('button', { name: await ui.t('orca.rolePill.createWorker'), exact: true }).click();
          await dialog.waitFor();
        }
        await add.click();
      } else {
        if (partialAppend) {
          await canvas.getByRole('button', { name: await ui.t('orca.createWorker.templates.reviewer.name'), exact: true }).click();
          await dialog.getByRole('textbox', { name: await ui.t('orca.createWorker.initialTaskLabel'), exact: true }).fill('Check the changes');
        }
        await add.click();
      }
      const progress = dialog.getByRole('complementary', { name: await ui.t('orca.teamProgress.title'), exact: true });
      const bar = progress.getByRole('progressbar');
      await bar.waitFor();
      if (checkPermission) assert.equal(await confirmation.count(), 0);
      assert.equal(await bar.getAttribute('aria-valuemax'), '2');
      assert.equal(await existing.count(), 2);
      if (ui.case === 'append-creating') {
        const heading = await ui.t('orca.teamProgress.headingCreating', { created: 0, total: 2 });
        await dialog.locator('header').getByText(`· ${heading}`, { exact: true }).waitFor();
        await progress.getByText(await ui.t('orca.teamProgress.status.creating'), { exact: true }).first().waitFor();
        assert.equal(await single.isDisabled(), true);
        assert.equal(await team.isDisabled(), true);
        await canvas.locator('.worker-team-device[data-creating="true"]').waitFor();
      } else if (!partialAppend && !retryPermission) {
        await progress.getByText(await ui.t('orca.teamProgress.status.created'), { exact: true }).last().waitFor();
        await dialog.getByRole('button', { name: await ui.t('orca.teamProgress.done'), exact: true }).waitFor();
        assert.equal(await bar.getAttribute('aria-valuenow'), '2');
        const writes = await page.evaluate(() => window.collabStart.appendWrites());
        if (checkPermission) assert.deepEqual(writes, [
          { label: 'developer-2', workerPermissionMode: 'auto', initialTask: undefined },
          { label: 'reviewer', workerPermissionMode: 'bypassPermissions', initialTask: undefined },
        ]);
        else assert.deepEqual(writes.map(({ label }) => label), ['developer-2', ui.case === 'append-favorite' ? 'tester' : 'reviewer']);
      } else {
        await progress.getByText(await ui.t('orca.teamProgress.status.not-created'), { exact: true }).waitFor();
        await progress.getByText(await ui.t('orca.teamProgress.configurationUnavailable'), { exact: true }).waitFor();
        await progress.getByRole('button', { name: await ui.t('orca.teamProgress.retry'), exact: true }).waitFor();
        assert.equal(await bar.getAttribute('aria-valuenow'), '1');
      }
      if (ui.case === 'append-creating' || partialAppend || checkPermission) await ui.capture('comparison');
      if (retryPermission) {
        const retry = progress.getByRole('button', { name: await ui.t('orca.teamProgress.retry'), exact: true });
        await retry.click();
        await progress.locator('[role="progressbar"][aria-valuenow="2"]').waitFor();
        assert.equal(await confirmation.count(), 0);
        const writes = await page.evaluate(() => window.collabStart.appendWrites());
        assert.deepEqual(writes.map(({ label }) => label), ['developer-2', 'reviewer', 'developer-2']);
        assert.deepEqual(writes[0], writes[2]);
        assert.equal(writes[0].workerPermissionMode, 'auto');
        assert.equal(writes[1].workerPermissionMode, 'bypassPermissions');
      }
      if (ui.case === 'append-partial') {
        await progress.getByRole('button', { name: await ui.t('orca.teamProgress.retry'), exact: true }).click();
        await progress.locator('[role="progressbar"][aria-valuenow="2"]').waitFor();
        const writes = await page.evaluate(() => window.collabStart.appendWrites());
        assert.deepEqual(writes.map(({ label }) => label), ['developer-2', 'reviewer', 'reviewer']);
        assert.deepEqual(writes[1], writes[2]);
        assert.equal(writes[2].initialTask, 'Check the changes');
      }
      if (ui.case === 'append-partial-reopen') {
        await dialog.getByRole('button', { name: await ui.t('orca.teamProgress.done'), exact: true }).click();
        await dialog.waitFor({ state: 'hidden' });
        await page.getByRole('button', { name: await ui.t('orca.rolePill.createWorker'), exact: true }).click();
        await dialog.waitFor();
        const reviewer = await ui.t('orca.createWorker.templates.reviewer.name');
        await canvas.getByRole('button', { name: reviewer, exact: true }).click();
        assert.equal(await existing.count(), 3);
        assert.equal(await allCards.count(), 4);
        assert.equal(await dialog.getByRole('textbox', { name: await ui.t('orca.createWorker.initialTaskLabel'), exact: true }).inputValue(), 'Check the changes');
        await dialog.getByRole('button', { name: await ui.t('orca.teamView.appendMembers', { count: 1 }), exact: true }).click();
        await progress.locator('[role="progressbar"][aria-valuemax="1"][aria-valuenow="1"]').waitFor();
        const writes = await page.evaluate(() => window.collabStart.appendWrites());
        assert.deepEqual(writes.map(({ label }) => label), ['developer-2', 'reviewer', 'reviewer']);
        assert.deepEqual(writes[1], writes[2]);
      }
      if (ui.case === 'append-plan') {
        await dialog.getByRole('button', { name: await ui.t('orca.teamProgress.done'), exact: true }).click();
        await dialog.waitFor({ state: 'hidden' });
        await page.getByRole('button', { name: await ui.t('orca.rolePill.createWorker'), exact: true }).click();
        await singleDialog.getByRole('radio', { name: teamLabel, exact: true }).click();
        await existing.nth(3).waitFor();
        assert.equal(await existing.count(), 4);
        assert.equal(await allCards.count(), 4);
        await checkEmptyAppendAction(dialog);
      }
      return;
    }

    const assertCreatingDevice = async (device) => {
      const status = await ui.t('orca.teamProgress.status.creating');
      const creationStatus = device.locator('span.sr-only').filter({ hasText: status });
      await creationStatus.waitFor({ state: 'attached' });
      assert.equal(await creationStatus.textContent(), status);
      const deviceStatus = creationStatus.locator('..');
      await deviceStatus.getByText(await ui.t('orca.createWorker.deviceOnline'), { exact: true }).waitFor();
      await deviceStatus.locator(':scope > .worker-team-creation-spinner').waitFor();
    };
    if (ui.case === 'single-progress') {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const canvas = page.getByTestId('worker-team-canvas');
      const device = canvas.locator('.worker-team-device-grid > .worker-team-device');
      const grid = device.locator('.worker-team-device-members');
      await grid.waitFor();
      assert.equal(await device.count(), 1);
      assert.equal(await device.getAttribute('data-creating'), 'true');
      await device.getByRole('heading', { name: 'MacBook Pro', exact: true }).waitFor();
      await assertCreatingDevice(device);
      const wire = canvas.locator('.worker-team-lead-line');
      assert.equal(await wire.count(), 1);
      assert.equal(await wire.evaluate(node => {
        const path = node.querySelector('path');
        const line = path.getBoundingClientRect();
        const target = node.closest('.worker-team-canvas').querySelector('.worker-team-members').getBoundingClientRect();
        const [animation] = node.getAnimations();
        animation.pause();
        const offset = time => {
          animation.currentTime = time;
          return parseFloat(getComputedStyle(path).strokeDashoffset);
        };
        const first = offset(0);
        const middle = offset(200);
        const next = offset(400);
        animation.play();
        return getComputedStyle(path).strokeDasharray === '5px, 5px'
          && first === 0 && middle === -5 && next === first
          && Math.abs(line.x - target.x - target.width / 2) < 1
          && Math.abs(line.bottom - target.top) < 1;
      }), true);
      assert.equal(await grid.getByRole('button').count(), 3);

      const panel = page.getByRole('complementary', { name: await ui.t('orca.teamProgress.title') });
      const bar = panel.getByRole('progressbar');
      assert.equal(await bar.getAttribute('aria-valuenow'), '1');
      assert.equal(await bar.getAttribute('aria-valuemax'), '3');
      assert.equal(await bar.evaluate(track => {
        const fill = track.firstElementChild;
        const matchesToken = (element, token) => getComputedStyle(element).backgroundColor === getComputedStyle(element).getPropertyValue(token).trim();
        return track.tagName === 'DIV' && track.classList.contains('bg-[var(--surface-chip)]')
          && fill.classList.contains('bg-[var(--status-info)]') && !matchesToken(fill, '--surface-chip');
      }), true);
      const entries = panel.getByRole('listitem');
      for (const [index, [name, state]] of [['开发', 'created'], ['测试', 'creating'], ['审查', 'pending']].entries()) {
        await entries.nth(index).getByText(name, { exact: true }).waitFor();
        await entries.nth(index).getByText(await ui.t('orca.teamProgress.status.' + state), { exact: true }).waitFor();
      }
      assert.equal(await entries.count(), 3);
      const background = page.getByRole('button', { name: await ui.t('orca.teamProgress.background'), exact: true });
      assert.equal(await background.evaluate(button => button.classList.contains('[--button-face-bg:var(--confirm-btn-primary-bg)]')
        && getComputedStyle(button, '::before').backgroundColor !== 'rgba(0, 0, 0, 0)'), true);
      await ui.capture('creating-team');
      return;
    }
    if (['progress-motion', 'progress-motion-reduced'].includes(ui.case)) {
      const reduced = ui.case === 'progress-motion-reduced';
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      if (reduced) await page.evaluate(() => { document.documentElement.dataset.cindyReducedMotion = 'true'; });
      await page.evaluate(() => {
        const getStyle = (element, property) => getComputedStyle(element)[property];
        window.creationMotionSteps = [];
        const observer = new MutationObserver(() => {
          const bar = document.querySelector('[role="progressbar"]');
          const wire = document.querySelector('.worker-team-lead-line');
          if (!bar || !wire) return;
          const count = Number(bar.getAttribute('aria-valuenow'));
          if (count === 4 && wire.hasAttribute('data-team-creating')) return;
          const devices = [...document.querySelectorAll('.worker-team-device')];
          const creating = devices.filter(device => device.dataset.creating === 'true');
          const statuses = [...document.querySelectorAll('.worker-team-member-status[data-just-created]')];
          window.creationMotionSteps[count] = {
            count,
            devices: devices.length,
            creating: creating.length,
            glow: devices.filter(device => getStyle(device, 'boxShadow') !== 'none').length,
            breath: creating.map(device => getStyle(device, 'animationDuration')),
            blueOutline: creating.every(device => getStyle(device, 'borderTopColor') === getStyle(wire, 'stroke')),
            animation: getStyle(wire, 'animationName'),
            wire: getStyle(wire, 'animationDuration'),
            dashed: getStyle(wire, 'strokeDasharray') !== 'none',
            spinners: [...document.querySelectorAll('.worker-team-creation-spinner')].map(spinner => getStyle(spinner, 'animationDuration')),
            ready: statuses.map(status => getStyle(status, 'animationName')),
            bar: getStyle(bar.firstElementChild, 'transitionDuration'),
          };
          if (count === 4) observer.disconnect();
        });
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-valuenow', 'data-creating', 'data-team-creating'] });
      });
      await page.locator('button[data-ui-page-control]').click();
      await page.waitForFunction(() => window.creationMotionSteps.at(-1)?.count === 4);
      const steps = await page.evaluate(() => window.creationMotionSteps);
      assert.deepEqual(steps.map(step => step?.count), [0, 1, 2, 3, 4]);
      for (const step of steps) {
        assert.equal(step.devices, 2);
        const moving = !reduced && step.count < 4;
        assert.equal(step.dashed, step.count < 4);
        assert.equal(step.animation, moving ? 'worker-team-connector-flow' : 'none');
        assert.equal(step.wire, moving ? '0.4s' : '0s');
        assert.equal(step.glow, reduced ? 0 : step.creating);
        assert.ok(step.blueOutline);
        assert.ok(step.breath.every(duration => duration === (reduced ? '0s' : '1.8s')));
        assert.ok(step.spinners.every(duration => duration === (reduced ? '0s' : '1s')));
        assert.equal(step.bar, reduced ? '0s' : '0.3s');
        if (step.count > 0) {
          assert.ok(step.ready.length >= 2);
          assert.ok(step.ready.every(name => name === (reduced ? 'none' : 'worker-team-member-ready')));
        }
      }
      assert.deepEqual(steps.map(step => step.creating), [1, 2, 1, 1, 0], JSON.stringify(steps));
      assert.ok(steps[1].spinners.length >= 9);
      assert.equal(steps[4].spinners.length, 0);
      await ui.capture('all-members-ready');
      return;
    }
    if (ui.case === 'progress-focus') {
      const title = await ui.t('orca.createWorker.enableCollabTitle');
      const dialog = page.getByRole('dialog', { name: title, exact: true });
      await page.getByRole('button', { name: 'Reopen', exact: true }).click();
      await page.getByRole('radio', { name: await ui.t('orca.teamMode.team'), exact: true }).click();
      await dialog.getByRole('button', { name: await ui.t('orca.teamView.developmentReview'), exact: true }).click();
      await dialog.getByRole('button', { name: await ui.t('orca.teamView.start', { count: 2 }), exact: true }).click();
      await dialog.getByRole('button', { name: await ui.t('orca.teamProgress.background'), exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: await viewTeamLabel(), exact: true }).click();
      const close = dialog.getByRole('button', { name: await ui.t('orca.teamView.close'), exact: true });
      await close.waitFor();
      const pointerFocus = await close.evaluate(async element => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const active = document.activeElement;
        return { visible: element.matches(':focus-visible'), active: active?.getAttribute('aria-label'), tag: active?.tagName };
      });
      assert.equal(pointerFocus.visible, false, JSON.stringify(pointerFocus));
      await assertCreatingDevice(dialog.locator('.worker-team-device[data-creating="true"]'));
      const group = dialog.getByRole('radiogroup', { name: await ui.t('orca.teamMode.label'), exact: true });
      const team = group.getByRole('radio', { name: await ui.t('orca.teamMode.team'), exact: true });
      const single = group.getByRole('radio', { name: await ui.t('orca.teamMode.single'), exact: true });
      await group.locator('.cindy-segmented-plate').waitFor();
      const segment = await group.evaluate(element => {
        const track = getComputedStyle(element);
        const plate = getComputedStyle(element.querySelector('.cindy-segmented-plate'));
        return { opacity: Number(track.opacity), track: track.backgroundColor, plate: plate.backgroundColor };
      });
      assert.ok(segment.opacity > 0 && segment.opacity < 1);
      assert.notEqual(segment.track, 'rgba(0, 0, 0, 0)');
      assert.notEqual(segment.track, segment.plate);
      assert.equal(await team.getAttribute('aria-checked'), 'true');
      assert.equal(await team.isDisabled(), true);
      assert.equal(await single.isDisabled(), true);
      await page.keyboard.press('Shift+Tab');
      assert.equal(await close.evaluate(element => element.matches(':focus-visible')), true);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      return;
    }
    if (['v5-progress', 'v5-new-progress', 'v5-new-progress-long-title'].includes(ui.case)) {
      const dispatcher = page.getByRole('complementary', { name: await ui.t('orca.teamProgress.title'), exact: true });
      await dispatcher.getByRole('progressbar').waitFor();
      const close = page.getByRole('button', { name: await ui.t('orca.teamView.close'), exact: true });
      const focus = await close.evaluate(element => ({ visible: element.matches(':focus-visible'), active: document.activeElement?.getAttribute('aria-label') }));
      assert.equal(focus.visible, false, JSON.stringify(focus));
      const single = page.getByRole('radio', { name: await ui.t('orca.teamMode.single'), exact: true });
      const team = page.getByRole('radio', { name: await ui.t('orca.teamMode.team'), exact: true });
      assert.equal(await single.isDisabled(), true);
      assert.equal(await team.isDisabled(), true);
      assert.equal(await team.getAttribute('aria-checked'), 'true');
      assert.equal(await dispatcher.getByRole('progressbar').getAttribute('aria-valuenow'), ui.case === 'v5-progress' ? '2' : '1');
      if (ui.case === 'v5-new-progress-long-title') {
        const header = page.getByRole('dialog').locator('header');
        const members = await ui.t('orca.teamView.memberCount', { count: 4 });
        const computers = await ui.t('orca.teamView.computerCount', { count: 3 });
        await header.getByText(`${members} · ${computers}`, { exact: true }).waitFor();
        assert.equal(await header.locator('p').count(), 1);
        assert.equal(await header.evaluate(node => node.getBoundingClientRect().height), 68);
        const lead = page.getByTestId('worker-team-canvas').locator('.worker-team-lead [title]').first();
        assert.equal(await lead.evaluate(node => node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === 'ellipsis'), true);
      }
      const canvas = page.getByTestId('worker-team-canvas');
      const device = canvas.locator('.worker-team-device[data-creating="true"]').first();
      const wire = canvas.locator('.worker-team-lead-line');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      assert.notEqual(await device.evaluate(element => getComputedStyle(element).boxShadow), 'none');
      await ui.capture('comparison');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      assert.equal(await device.evaluate(element => getComputedStyle(element).boxShadow), 'none');
      assert.equal(await wire.evaluate(element => getComputedStyle(element).animationName), 'none');
      assert.notEqual(await wire.evaluate(element => getComputedStyle(element).strokeDasharray), 'none');
      assert.equal(await device.locator('.worker-team-creation-spinner').first()
        .evaluate(element => getComputedStyle(element).animationName), 'none');
      assert.equal(await page.locator('.worker-team-progress-fill').evaluate(element => getComputedStyle(element).transitionDuration), '0s');
      return;
    }
    if (ui.case === 'v5-summary') {
      const card = page.getByRole('region', { name: await ui.t('orca.teamChatCard.partial'), exact: true });
      await card.getByText(await ui.t('orca.teamChatCard.count', { ready: 3, total: 4 }), { exact: true }).waitFor();
      await card.getByRole('button', { name: await ui.t('orca.teamChatCard.retryFailed'), exact: true }).waitFor();
      await ui.capture('comparison');
      await card.getByRole('button', { name: await viewTeamLabel(), exact: true }).click();
      const single = page.getByRole('radio', { name: await ui.t('orca.teamMode.single'), exact: true });
      const team = page.getByRole('radio', { name: await ui.t('orca.teamMode.team'), exact: true });
      await team.waitFor();
      assert.equal(await single.isEnabled(), true);
      assert.equal(await team.isEnabled(), true);
      assert.equal(await team.getAttribute('aria-checked'), 'true');
      return;
    }
    if (ui.case === 'new-task' || ui.case === 'new-task-cancel') {
      const title = await ui.t('orca.createWorker.enableCollabTitle');
      const open = page.getByRole('button', { name: title, exact: true });
      const team = page.getByRole('radio', { name: await ui.t('orca.teamMode.team'), exact: true });
      await open.click();
      await team.click();
      const planner = page.getByRole('dialog', { name: await ui.t('orca.newTaskTeam.plannerTitle'), exact: true });
      const canvas = page.getByTestId('worker-team-canvas');
      await planner.getByRole('button', { name: await ui.t('orca.teamView.developmentReview'), exact: true }).click();
      const developer = canvas.getByRole('button', { name: await ui.t('orca.createWorker.templates.developer.name'), exact: true });
      const reviewer = canvas.getByRole('button', { name: await ui.t('orca.createWorker.templates.reviewer.name'), exact: true });
      const instruction = page.getByRole('textbox', { name: await ui.t('orca.createWorker.initialTaskLabel'), exact: true });
      const task = '先核对交付清单，再向 Lead 回报。';
      const teamChip = page.getByRole('button', { name: await ui.t('orca.newTaskTeam.teamCount', { count: 2 }), exact: true });
      await developer.click();
      await instruction.fill(task);
      await ui.capture('new-task-planner');
      await planner.getByRole('button', { name: await ui.t('orca.teamView.close'), exact: true }).click();
      await planner.waitFor({ state: 'hidden' });
      assert.equal(await teamChip.count(), 0);
      await open.click();
      await reviewer.waitFor();
      assert.equal(await team.getAttribute('aria-checked'), 'true');
      assert.equal(await teamChip.count(), 0);
      await developer.click();
      assert.equal(await instruction.inputValue(), task);
      await ui.capture('new-task-restored-planner');
      await instruction.fill('');
      const device = canvas.locator('.worker-team-device-grid > .worker-team-device');
      assert.equal(await device.count(), 1);
      assert.equal(await device.locator('.worker-team-device-members button[aria-pressed]').count(), 2);
      await planner.getByRole('button', { name: await ui.t('orca.newTaskTeam.writeToLead'), exact: true }).click();
      await planner.waitFor({ state: 'hidden' });
      await teamChip.waitFor();
      await page.locator('[contenteditable="true"]').fill('请先列出交付前要核对的事项。');
      if (ui.case === 'new-task-cancel') {
        await teamChip.click();
        for (const [member, role] of [[developer, 'developer'], [reviewer, 'reviewer']]) {
          await member.click();
          const name = await ui.t(`orca.createWorker.templates.${role}.name`);
          await canvas.getByRole('button', { name: await ui.t('orca.teamView.removeMember', { name }), exact: true }).click();
        }
        assert.equal(await device.locator('.worker-team-device-members button[aria-pressed]').count(), 0);
        await ui.capture('comparison');
        if (ui.role === 'before') {
          await planner.getByRole('button', { name: await ui.t('orca.teamView.close'), exact: true }).click();
          await teamChip.waitFor();
        } else {
          await planner.getByRole('button', { name: await ui.t('orca.newTaskTeam.cancelTeam'), exact: true }).click();
          await teamChip.waitFor({ state: 'hidden' });
          assert.equal(await page.getByRole('button', { name: await ui.t('orca.newTaskTeam.sendAndEnable'), exact: true }).count(), 0);
        }
        assert.match(await page.locator('[contenteditable="true"]').innerText(), /请先列出交付前要核对的事项/);
        await ui.capture('composer');
        return;
      }
      await ui.capture('new-task-composer');
      await page.getByRole('button', { name: await ui.t('orca.newTaskTeam.sendAndEnable'), exact: true }).click();
      const progress = page.getByRole('complementary', { name: await ui.t('orca.teamProgress.title'), exact: true });
      await progress.getByText(await ui.t('orca.teamProgress.status.creating'), { exact: true }).waitFor();
      await canvas.locator('.worker-team-members[data-team-creating="true"]').waitFor();
      await progress.getByRole('progressbar').waitFor();
      const readOnlyFavorites = page.locator('nav[inert]');
      const saveNew = await ui.t('orca.teamView.favorites.saveNew');
      const saveFavorite = readOnlyFavorites.locator(`button[aria-label=${JSON.stringify(saveNew)}]`);
      await saveFavorite.waitFor();
      assert.equal(await saveFavorite.isDisabled(), true);
      assert.equal(await readOnlyFavorites.getByText(await ui.t('orca.teamView.favorites.unavailable'), { exact: true }).count(), 0);
      await ui.capture('new-task-progress');
      await page.evaluate(() => globalThis.collabStart.releaseTeamFirst());
      await progress.getByText(await ui.t('orca.teamProgress.summary', { created: 2, total: 2 }), { exact: true }).waitFor();
      return;
    }
    const open = page.getByRole('button', { name: 'Reopen', exact: true });
    const single = page.getByRole('radio', { name: await ui.t('orca.teamMode.single'), exact: true });
    const team = page.getByRole('radio', { name: await ui.t('orca.teamMode.team'), exact: true });
    await open.click();
    await team.hover();
    await page.getByTestId('orca-team-new-dot').waitFor();
    await ui.capture('entry');
    await team.click();
    await page.getByTestId('orca-team-new-dot').waitFor({ state: 'detached' });
    const templates = page.getByRole('combobox', { name: await ui.t('orca.teamView.templates'), exact: true });
    const compact = await templates.isVisible();
    if (compact) await templates.click();
    await page.getByRole(compact ? 'option' : 'button', { name: await ui.t('orca.teamView.developmentReview'), exact: true }).click();
    if (ui.case === 'first-rollback') {
      const start = page.getByRole('button', { name: await ui.t('orca.teamView.start', { count: 2 }), exact: true });
      const dialog = page.getByRole('dialog');
      const edit = dialog.getByRole('button', { name: await ui.t('orca.teamProgress.edit'), exact: true });
      const retry = dialog.getByRole('button', { name: await ui.t('orca.teamProgress.retry'), exact: true });
      await start.click();
      await edit.waitFor();
      assert.ok(await retry.isEnabled());
      await ui.capture('failed');
      await edit.click();
      await start.waitFor();
      await ui.capture('editable');
      await start.click();
      await edit.waitFor();
      await dialog.getByRole('button', { name: await ui.t('orca.teamProgress.done'), exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await open.click();
      await single.click();
      assert.equal(await single.getAttribute('aria-checked'), 'true');
      assert.deepEqual(await page.evaluate(() => globalThis.collabStart.teamMembers()), []);
      await ui.capture('single');
      return;
    }
    if (ui.case === 'initial-tasks') {
      const canvas = page.getByTestId('worker-team-canvas');
      const development = canvas.getByRole('button', { name: await ui.t('orca.createWorker.templates.developer.name'), exact: true });
      const review = canvas.getByRole('button', { name: await ui.t('orca.createWorker.templates.reviewer.name'), exact: true });
      const initialTask = page.getByRole('textbox', { name: await ui.t('orca.createWorker.initialTaskLabel'), exact: true });
      const task = await ui.t('orca.createWorker.templates.reviewer.task');
      const suggestion = page.getByRole('button', { name: await ui.t('orca.teamView.fillInitialTask', { task }), exact: true });
      await review.click();
      await suggestion.waitFor();
      assert.equal(await initialTask.inputValue(), '');
      await initialTask.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      assert.equal(await suggestion.evaluate(node => node === document.activeElement
        && node.matches(':focus-visible') && getComputedStyle(node).boxShadow !== 'none'), true);
      assert.equal(await review.getAttribute('title'), null);
      assert.equal(await development.getAttribute('title'), null);
      const before = await development.boundingBox();
      await ui.capture('card-without-task', { locator: development });
      await ui.capture('before-inserting-initial-task');
      await suggestion.click();
      assert.equal(await initialTask.inputValue(), task);
      await suggestion.waitFor({ state: 'hidden' });
      const preview = review.getByText(task, { exact: true });
      assert.equal(await review.getAttribute('title'), task);
      assert.equal(await preview.evaluate(node => {
        const style = getComputedStyle(node);
        return style.textOverflow === 'ellipsis' && style.whiteSpace === 'nowrap';
      }), true);
      assert.equal((await development.boundingBox()).height, before.height);
      assert.ok((await review.boundingBox()).height > before.height);
      await ui.capture('card-with-task', { locator: review });
      await ui.capture('after-inserting-initial-task');
      await initialTask.fill('先核对交付清单。');
      await suggestion.click();
      assert.equal(await initialTask.inputValue(), `先核对交付清单。\n${task}`);
      await suggestion.waitFor({ state: 'hidden' });
      return;
    }
    if (ui.case === 'reopen-draft') {
      const canvas = page.getByTestId('worker-team-canvas');
      const developer = canvas.getByRole('button', { name: await ui.t('orca.createWorker.templates.developer.name'), exact: true });
      const reviewer = canvas.getByRole('button', { name: await ui.t('orca.createWorker.templates.reviewer.name'), exact: true });
      await developer.click();
      const task = '确认交付清单，先不要开始修改。';
      const instruction = page.getByRole('textbox', { name: await ui.t('orca.createWorker.initialTaskLabel') });
      await instruction.fill(task);
      await ui.capture('draft-before-close');
      await page.getByRole('button', { name: await ui.t('orca.teamView.close'), exact: true }).click();
      await canvas.waitFor({ state: 'detached' });
      await open.click();
      await team.waitFor();
      assert.equal(await team.getAttribute('aria-checked'), 'true');
      await reviewer.waitFor();
      await developer.click();
      assert.equal(await instruction.inputValue(), task);
      await ui.capture('draft-after-reopen');
      return;
    }
    await single.click();
    await team.click();
    const singleMember = ui.case === 'chat-single' || ui.case === 'local-rollback';
    if (singleMember) {
      await page.getByRole('button', { name: await ui.t('orca.createWorker.templates.reviewer.name'), exact: true }).click();
      const settings = page.getByRole('complementary', { name: await ui.t('orca.teamView.memberSettings') });
      await settings.getByRole('button', {
        name: await ui.t('orca.teamView.removeMember', { name: await ui.t('orca.createWorker.templates.reviewer.name') }), exact: true,
      }).click();
    }
    const count = singleMember ? 1 : 2;
    await page.getByRole('button', { name: await ui.t('orca.createWorker.templates.developer.name'), exact: true }).click();
    await page.getByRole('textbox', { name: await ui.t('orca.createWorker.initialTaskLabel') }).waitFor();
    await ui.capture('planner');
    const canvas = page.getByTestId('worker-team-canvas');
    const plannerCanvas = await canvas.elementHandle();
    await page.getByRole('button', { name: await ui.t('orca.teamView.start', { count }), exact: true }).click();
    const progress = page.getByRole('dialog', { name: await ui.t('orca.createWorker.enableCollabTitle'), exact: true });
    const panel = progress.getByRole('complementary', { name: await ui.t('orca.teamProgress.title'), exact: true });
    await panel.getByText(await ui.t('orca.teamProgress.status.creating'), { exact: true }).waitFor();
    await canvas.locator('[data-creating="true"]').waitFor();
    assert.ok(await canvas.evaluate((current, previous) => current === previous, plannerCanvas));
    await ui.capture('creating');
    if (ui.case === 'local-rollback') {
      await page.evaluate(() => globalThis.collabStart.releaseTeamFirst());
      const edit = progress.getByRole('button', { name: await ui.t('orca.teamProgress.edit'), exact: true });
      const retry = progress.getByRole('button', { name: await ui.t('orca.teamProgress.retry'), exact: true });
      const reconcile = progress.getByRole('button', { name: await ui.t('orca.teamProgress.reconcile'), exact: true });
      const before = ui.role === 'before';
      await (before ? reconcile : edit).waitFor();
      assert.equal(await retry.count(), before ? 0 : 1);
      assert.equal(await reconcile.count(), before ? 1 : 0);
      await ui.capture('rollback');
      if (before) return;
      await edit.click();
      await page.getByRole('button', { name: await ui.t('orca.teamView.start', { count }), exact: true }).waitFor();
      await single.click();
      assert.equal(await single.getAttribute('aria-checked'), 'true');
      return;
    }
    await progress.getByRole('button', { name: await ui.t('orca.teamProgress.background'), exact: true }).click();
    await progress.waitFor({ state: 'hidden' });
    await page.getByRole('region', { name: await ui.t('orca.teamChatCard.creating'), exact: true }).waitFor();
    await ui.capture('chat-progress');
    await page.evaluate(() => globalThis.collabStart.releaseTeamFirst());
    const partial = page.getByRole('region', { name: await ui.t('orca.teamChatCard.partial'), exact: true });
    const finished = page.getByRole('region', { name: await ui.t('orca.teamChatCard.finished'), exact: true });
    const captureNarrowCard = async (card, name) => {
      for (const width of [360, 480]) {
        const layout = await card.evaluate((element, width) => {
          element.style.maxWidth = width + 'px';
          const header = element.querySelector('header');
          const [title, count] = header.querySelector('[aria-live]').children;
          const titleBox = title.getBoundingClientRect();
          const countBox = count.getBoundingClientRect();
          const buttons = [...header.querySelectorAll('button')];
          const group = buttons[0].parentElement.getBoundingClientRect();
          const headerBox = header.getBoundingClientRect();
          return {
            titleAligned: Math.abs(titleBox.y + titleBox.height / 2 - countBox.y - countBox.height / 2) < 1,
            countVisible: count.scrollWidth <= count.clientWidth && countBox.right <= headerBox.right + 1,
            groupAligned: Math.abs(group.right - headerBox.right) < 1,
            buttonsTogether: buttons.every(button => {
              const box = button.getBoundingClientRect();
              return Math.abs(box.top - group.top) < 1 && box.right <= group.right + 1
                && getComputedStyle(button).whiteSpace === 'nowrap';
            }),
          };
        }, width);
        await ui.capture(name + '-' + width, { locator: card });
        await card.evaluate(element => element.style.removeProperty('max-width'));
        assert.deepEqual(layout, { titleAligned: true, countVisible: true, groupAligned: true, buttonsTogether: true });
      }
    };
    if (ui.case === 'partial') {
      await partial.waitFor();
      await ui.capture('chat-partial', { locator: partial });
      if (ui.role !== 'before') await captureNarrowCard(partial, 'chat-partial');
      await partial.getByRole('button', { name: await viewTeamLabel(), exact: true }).click();
      await panel.getByText(await ui.t('orca.teamProgress.status.not-created'), { exact: true }).waitFor();
      await ui.capture('partial-creation');
      await progress.getByRole('button', { name: await ui.t('orca.teamView.close'), exact: true }).click();
      await partial.getByRole('button', { name: await ui.t('orca.teamChatCard.retryFailed'), exact: true }).click();
    }
    await finished.waitFor();
    assert.equal(await finished.getByRole('listitem').count(), count);
    await ui.capture('chat-summary', { locator: finished });
    if (singleMember && ui.role !== 'before') await captureNarrowCard(finished, 'chat-summary');
    await finished.getByRole('button', { name: await viewTeamLabel(), exact: true }).click();
    await progress.getByRole('button', { name: await ui.t('orca.teamProgress.done'), exact: true }).waitFor();
    await canvas.locator('[data-creating="true"]').waitFor({ state: 'detached' });
    assert.equal(await panel.getByRole('progressbar').getAttribute('aria-valuenow'), String(count));
    assert.deepEqual(await page.evaluate(() => globalThis.collabStart.teamMembers()), singleMember ? ['developer'] : ['developer', 'reviewer']);
    await ui.capture('finished');
  },
};
