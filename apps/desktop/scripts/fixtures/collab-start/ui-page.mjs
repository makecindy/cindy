import assert from 'node:assert/strict';
import { checkWorkerRoleNames } from './worker-role-names.mjs';

export default {
  name: 'collab-start',
  entry: './fixture.tsx',
  authRegion: 'global',
  orcaTeamMode: false,
  viewport: { width: 640, height: 760 },
  real: 'CreateWorkerPopover, worker roles and their memory, ModelSelector trigger and saved-selection recovery, PermissionSelector, WorkerProjectField, execution device field, ConfirmDialog, Radix Dialog, translations and themes',
  notCovered:
    'Actual team start and Worker creation, main-side validation and mirroring, the real device-link transport, SSH Leads, remote model panel contents, native folder dialog and real worktree creation',
  cases: {
    'worker-role-names': { about: 'Worker display names with team mode off', viewport: { width: 1320, height: 840 } },
    default: { about: 'Start collaboration in an existing task: roles ordered by recent use, adding a role inline, per-role task and settings, hover-to-remove with confirmation' },
    draft: { about: 'New-task draft: no project or device section and no starter task' },
    'add-worker': { about: 'Add a Worker to a running team: same form without the introduction' },
    'missing-project': { about: 'A problem inside More Settings opens the section by itself' },
    remote: { about: 'Task on another computer: that computer’s roles and memory, changes sent to it, nothing kept here' },
    'saved-unavailable': { about: 'Saved source disconnected: explain the disabled form and recover through the real model picker without switching sources silently' },
    'permission-default-unavailable': { about: 'A rejected permission reset tells the user how to retry' },
    'permission-remote-window-unavailable': { about: 'A remote reset with no writable window tells the user where to open Cindy' },
    'permission-default': { about: 'Restore the task computer’s current Worker default, with Full access confirmation and a reopen check' },
    buddies: { about: 'Buddies available: the plain Worker option with its bot mark comes first and keeps roles; picking a buddy hides roles' },
  },
  async ready(page) {
    const workerNames = page.locator('[data-fixture-team-mode]');
    await page.getByRole('dialog').or(workerNames).first().waitFor();
    if (await workerNames.count()) return;
    await page.getByText('Fixture Model', { exact: true }).first().waitFor();
  },
  async check(page, ui) {
    if (ui.case === 'worker-role-names') return checkWorkerRoleNames(page, ui, false);
    assert.equal(await page.getByRole('radio', { name: await ui.t('orca.teamMode.team'), exact: true }).count(), 0,
      'builds with team mode disabled do not show the team switch');
    const task = page.getByRole('textbox', { name: await ui.t('orca.createWorker.initialTaskLabel') });
    const template = async (id) =>
      page.getByRole('radio', { name: await ui.t(`orca.createWorker.templates.${id}.name`), exact: true });
    const more = page.getByRole('button', { name: await ui.t('orca.createWorker.moreSettings') });
    const submit = page.getByRole('button', {
      name: await ui.t(
        ui.case === 'add-worker' ? 'orca.createWorker.submit' : 'orca.createWorker.enableCollabSubmit',
      ),
      exact: true,
    });

    if (ui.case === 'buddies') {
      const members = page.getByRole('radiogroup', { name: await ui.t('orca.createWorker.memberLabel') });
      await members.waitFor();
      const worker = members.getByRole('radio').first();
      assert.equal(await worker.getAttribute('aria-checked'), 'true');
      await (await template('developer')).waitFor();
      await ui.capture('worker-selected');

      await members.getByRole('radio', { name: '日程助手', exact: true }).click();
      await (await template('developer')).waitFor({ state: 'detached' });
      assert.equal(await worker.getAttribute('aria-checked'), 'false');
      await ui.capture('buddy-selected');

      assert.deepEqual(await members.getByRole('radio').allTextContents(), [
        await ui.t('orca.createWorker.plainWorker'),
        '日程助手',
        '写作伙伴',
      ]);
      assert.equal(await worker.locator('svg').count(), 1, 'the plain Worker option carries the bot mark');
      return;
    }

    if (ui.case === 'permission-remote-window-unavailable') {
      const permission = page.getByTestId('worker-permission-mode').getByRole('button');
      const mode = await ui.t('newChat.permissionSelector.modes.codex.auto.label');
      await permission.click();
      await page.getByRole('button', { name: await ui.t('orca.createWorker.permissionRestoreDefault', { mode }) }).click();
      await page.getByText(await ui.t('orca.createWorker.permissionRestoreWindowUnavailable')).waitFor();
      await ui.capture('remote-window-unavailable');
      return;
    }
    if (ui.case === 'permission-default' || ui.case === 'permission-default-unavailable') {
      const permission = page.getByTestId('worker-permission-mode').getByRole('button');
      const mode = await ui.t('newChat.permissionSelector.modes.codex.bypassPermissions.label');
      const restore = await ui.t('orca.createWorker.permissionRestoreDefault', { mode });
      const following = await ui.t('orca.createWorker.permissionFollowingDefault', { mode });
      await permission.click();
      await page.getByRole('button', { name: restore }).waitFor();
      await ui.capture('restore-default');
      await page.getByRole('button', { name: restore }).click();
      await page.getByText(await ui.t('newChat.chatInput.fullAccessConfirmation.title'), { exact: true }).waitFor();
      await ui.capture('confirm-full-access');
      await page.getByRole('button', { name: await ui.t('newChat.chatInput.fullAccessConfirmation.confirm') }).click();
      if (ui.case === 'permission-default-unavailable') {
        await page.getByText(await ui.t('orca.createWorker.permissionRestoreFailed')).waitFor();
        await ui.capture('restore-rejected');
        return;
      }
      if (!await page.getByText(following).isVisible()) await permission.click();
      await page.getByText(following).waitFor();
      await ui.capture('following-default');
      await page.keyboard.press('Escape');
      await submit.click();
      const form = await page.evaluate(() => globalThis.collabStart.submitted());
      assert.equal(form.followsWorkerPermissionDefault, true);
      assert.equal(form.workerPermissionMode, undefined);
      await page.getByRole('button', { name: 'Reopen', exact: true }).click();
      await permission.click();
      await page.getByText(following).waitFor();
      return;
    }

    if (ui.case === 'saved-unavailable') {
      const notice = page.getByRole('status');
      await notice.getByText(await ui.t('orca.createWorker.savedModelUnavailable')).waitFor();
      assert.equal(await submit.isDisabled(), true);
      await ui.capture('saved-source-unavailable');
      const choose = page.getByRole('button', { name: await ui.t('orca.createWorker.reselectModel'), exact: true });
      await choose.click();
      const panel = page.getByRole('listbox', { name: await ui.t('newChat.modelSelector.modelListAria') });
      await panel.waitFor();
      await ui.capture('choose-available-model');
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'hidden' });
      await choose.click();
      await panel.getByText('Fixture Model', { exact: true }).click();
      await notice.waitFor({ state: 'hidden' });
      assert.equal(await submit.isDisabled(), false);
      await ui.capture('model-reselected');
      await submit.click();
      await page.waitForFunction(() => globalThis.collabStart.submitted() !== null);
      const form = await page.evaluate(() => globalThis.collabStart.submitted());
      assert.equal(form.model, 'fixture-model');
      assert.equal(form.providerId, 'fixture-codex');
      const dialog = page.getByRole('dialog', { name: await ui.t('orca.createWorker.enableCollabTitle'), exact: true });
      await dialog.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'Reopen', exact: true }).click();
      await dialog.waitFor();
      const modelTrigger = dialog.getByRole('button', { name: /Fixture Model/ });
      assert.equal(await modelTrigger.getAttribute('aria-expanded'), 'false', 'a consumed request must not reopen the picker with the whole dialog');
      assert.equal(await notice.count(), 0, 'the explicitly selected usable source stays valid');
      assert.equal(await submit.isDisabled(), false);
      await ui.capture('reopened-after-recovery');
      return;
    }

    if (ui.case === 'remote') {
      const saved = page.getByRole('radio', { name: 'researcher', exact: true });
      await saved.waitFor();
      assert.equal(await saved.getAttribute('aria-checked'), 'true');
      assert.equal(await task.inputValue(), 'Read the changelog');
      assert.equal(await (await template('tester')).count(), 0);
      await ui.capture('remote-roles');
      await submit.click();
      await page.waitForFunction(() => globalThis.collabStart.remoteRoleCalls().length === 1);
      const [call] = await page.evaluate(() => globalThis.collabStart.remoteRoleCalls());
      assert.equal(call.args[0].kind, 'remember');
      assert.equal(call.args[0].role, 'researcher');
      assert.equal(call.args[0].task, 'Read the changelog');
      assert.equal(typeof call.args[0].choice?.agent, 'string');
      const local = await page.evaluate(() => globalThis.localStorage.getItem('workerCreationPrefs'));
      assert.equal(local, null);
      return;
    }

    if (ui.case === 'missing-project') {
      await page.getByRole('status').getByText(await ui.t('orca.workerProject.missingDirectory')).waitFor();
      assert.equal(await more.getAttribute('aria-expanded'), 'true');
      assert.equal(await submit.isDisabled(), true);
      return;
    }

    assert.equal(await (await template('reviewer')).getAttribute('aria-checked'), 'true');

    const voiceButton = page.getByTestId('collab-task-voice');
    await voiceButton.waitFor();
    const voiceFrame = await voiceButton.evaluate((node) => ({
      width: node.getBoundingClientRect().width,
      height: node.getBoundingClientRect().height,
      radius: parseFloat(getComputedStyle(node).borderTopLeftRadius),
    }));
    assert.equal(voiceFrame.width, 30, 'Collaboration voice input button follows unified 30px width');
    assert.equal(voiceFrame.height, 30, 'Collaboration voice input button follows unified 30px height');
    assert.ok(voiceFrame.radius >= 15, 'Collaboration voice input button stays pill-shaped');

    if (ui.case === 'draft') {
      assert.equal(await more.count(), 0);
      assert.equal(await task.inputValue(), '', 'a draft has no Lead work to review yet');
      return;
    }

    assert.equal(await more.getAttribute('aria-expanded'), 'false');
    assert.equal(await task.inputValue(), await ui.t('orca.createWorker.templates.reviewer.task'));
    await (await template('developer')).click();
    assert.equal(await task.inputValue(), '');
    await ui.capture('developer-empty-task');

    await (await template('tester')).click();
    assert.equal(await task.inputValue(), await ui.t('orca.createWorker.templates.tester.task'));
    await task.fill('Check the login flow only');
    await (await template('developer')).click();
    assert.equal(await task.inputValue(), 'Check the login flow only');

    await page.getByRole('button', { name: await ui.t('orca.createWorker.addRole'), exact: true }).click();
    const role = page.getByRole('textbox', { name: await ui.t('orca.createWorker.roleLabel') });
    await role.waitFor();
    assert.equal(await submit.isDisabled(), true, 'a custom Worker needs a role name');
    await role.fill('researcher');
    await ui.capture('custom-role');

    const permission = page.getByTestId('worker-permission-mode').getByRole('button');
    await permission.click();
    await ui.capture('permission-menu');
    const fullAccess = await ui.t('newChat.permissionSelector.modes.claude-code.bypassPermissions.label');
    await page.getByRole('option', { name: fullAccess, exact: true }).click();
    await page.getByRole('listbox').waitFor({ state: 'hidden' });
    assert.equal(await page.getByRole('dialog').count(), 1, 'switching to Full access opens no extra dialog');
    assert.ok((await permission.getAttribute('aria-label')).endsWith(fullAccess));
    await ui.capture('full-access-collapsed');

    await more.click();
    await page.getByRole('combobox', { name: await ui.t('orca.createWorker.executionDeviceLabel') }).waitFor();
    await page.getByRole('button', { name: await ui.t('orca.workerProject.current'), exact: true }).waitFor();
    await ui.capture('more-settings');

    await submit.click();
    await page.waitForFunction(() => globalThis.collabStart.submitted() !== null);
    const form = await page.evaluate(() => globalThis.collabStart.submitted());
    assert.equal(form.role, 'researcher');
    assert.equal(form.initialTask, 'Check the login flow only');
    assert.equal(form.workerPermissionMode, 'bypassPermissions');

    await page.getByRole('button', { name: 'Reopen', exact: true }).click();
    await page.getByRole('dialog').waitFor();
    const saved = page.getByRole('radio', { name: 'researcher', exact: true });
    assert.equal(await saved.getAttribute('aria-checked'), 'true');
    assert.equal(await task.inputValue(), 'Check the login flow only');
    assert.equal(await role.count(), 0, 'a saved role needs no name input');
    await ui.capture('reopened-with-saved-role');

    await (await template('reviewer')).click();
    assert.equal(await task.inputValue(), await ui.t('orca.createWorker.templates.reviewer.task'));
    await saved.click();
    assert.equal(await task.inputValue(), 'Check the login flow only');

    const order = async () => page.getByRole('radio').allTextContents();
    const builtinName = async (id) => ui.t(`orca.createWorker.templates.${id}.name`);
    assert.deepEqual(await order(), [
      'researcher',
      await builtinName('reviewer'),
      await builtinName('developer'),
      await builtinName('tester'),
    ]);

    const removeButton = async (name) =>
      page.getByRole('button', { name: await ui.t('orca.createWorker.removePreset', { role: name }), exact: true });
    const confirmRemoval = page.getByRole('button', {
      name: await ui.t('orca.createWorker.removePresetConfirm.confirm'),
      exact: true,
    });
    const researcherRemove = await removeButton('researcher');
    const opacityIs = async (value) =>
      page.waitForFunction(
        ([node, expected]) => globalThis.getComputedStyle(node).opacity === expected,
        [await researcherRemove.elementHandle(), value],
      );
    await page.mouse.move(2, 2);
    await opacityIs('0');
    await ui.capture('roles-at-rest');
    await saved.hover();
    await opacityIs('1');
    await ui.capture('remove-on-hover');
    await researcherRemove.click();
    await confirmRemoval.waitFor();
    await ui.capture('remove-confirmation');
    await page
      .getByRole('button', { name: await ui.t('orca.createWorker.removePresetConfirm.cancel'), exact: true })
      .click();
    await saved.waitFor();

    const confirmAndSettle = async () => {
      await confirmRemoval.click();
      await confirmRemoval.waitFor({ state: 'detached' });
      await (await template('reviewer')).waitFor();
    };
    await saved.hover();
    await researcherRemove.click();
    await confirmAndSettle();
    assert.equal(await saved.count(), 0);
    assert.equal(await (await template('reviewer')).getAttribute('aria-checked'), 'true');
    await (await template('tester')).hover();
    await (await removeButton(await builtinName('tester'))).click();
    await confirmAndSettle();
    assert.deepEqual(await order(), [await builtinName('reviewer'), await builtinName('developer')]);
    await ui.capture('roles-removed');
  },
};
