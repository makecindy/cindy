import assert from 'node:assert/strict';

// 「开启协同」/「创建新 Worker」弹窗：预设、首条任务、收起的「更多设置」。
// 只模拟 preload 读接口；不登录、不联网、不启动 Agent，提交只记录表单。
export default {
  name: 'collab-start',
  entry: './fixture.tsx',
  viewport: { width: 640, height: 760 },
  real: 'CreateWorkerPopover, worker roles and their memory, ModelSelector trigger and saved-selection recovery, PermissionSelector, WorkerProjectField, execution device field, ConfirmDialog, Radix Dialog, translations and themes',
  notCovered:
    'Actual team start and Worker creation, main-side validation and mirroring, the real device-link transport, SSH Leads, remote model panel contents, native folder dialog and real worktree creation',
  cases: {
    default: { about: 'Start collaboration in an existing task: roles ordered by recent use, adding a role inline, per-role task and settings, hover-to-remove with confirmation' },
    draft: { about: 'New-task draft: no project or device section and no starter task' },
    'add-worker': { about: 'Add a Worker to a running team: same form without the introduction' },
    'missing-project': { about: 'A problem inside More Settings opens the section by itself' },
    remote: { about: 'Task on another computer: that computer’s roles and memory, changes sent to it, nothing kept here' },
    'saved-unavailable': { about: 'Saved source disconnected: explain the disabled form and recover through the real model picker without switching sources silently' },
    'permission-default-unavailable': { about: 'A rejected permission reset tells the user how to retry' },
    'permission-remote-window-unavailable': { about: 'A remote reset with no writable window tells the user where to open Cindy' },
    'permission-default': { about: 'Restore the task computer’s current Worker default, with Full access confirmation and a reopen check' },
  },
  async ready(page) {
    await page.getByRole('dialog').waitFor();
    await page.getByText('Fixture Model', { exact: true }).first().waitFor();
  },
  async check(page, ui) {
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
      // Dismissing and reopening the action must work, even without changing the saved route.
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
      // 那台电脑的清单：它加过的角色排在最前并带回记的内容，它移除过的「测试」不出现。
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
      // 不分角色的「上次选择」也交给那台电脑。
      assert.equal(typeof call.args[0].choice?.agent, 'string');
      // 这台电脑自己什么都不记：角色、上次用的 Agent / 模型 / 权限都没写。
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

    // 没有上次的选择时停在排第一的「审查」。
    assert.equal(await (await template('reviewer')).getAttribute('aria-checked'), 'true');

    // 任务框底栏提供与主输入框统一规范的 30px 圆形语音输入按钮。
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

    // 没改过的预设任务跟着预设换；用户写过的内容留着。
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

    // 权限菜单从任务框底部展开，必须浮在弹窗之上并且点得到。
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

    // 再次打开：自定义角色留在这一排并被选中，带回上次的文字和权限。
    await page.getByRole('button', { name: 'Reopen', exact: true }).click();
    await page.getByRole('dialog').waitFor();
    const saved = page.getByRole('radio', { name: 'researcher', exact: true });
    assert.equal(await saved.getAttribute('aria-checked'), 'true');
    assert.equal(await task.inputValue(), 'Check the login flow only');
    assert.equal(await role.count(), 0, 'a saved role needs no name input');
    await ui.capture('reopened-with-saved-role');

    // 内置预设没记过文字时仍是自带的一句话；切回自定义角色又带回它的文字。
    await (await template('reviewer')).click();
    assert.equal(await task.inputValue(), await ui.t('orca.createWorker.templates.reviewer.task'));
    await saved.click();
    assert.equal(await task.inputValue(), 'Check the login flow only');

    // 这一排按最近使用排序：刚用过的自定义角色在最前。
    const order = async () => page.getByRole('radio').allTextContents();
    const builtinName = async (id) => ui.t(`orca.createWorker.templates.${id}.name`);
    assert.deepEqual(await order(), [
      'researcher',
      await builtinName('reviewer'),
      await builtinName('developer'),
      await builtinName('tester'),
    ]);

    // 移除按钮平时不显示，鼠标移到角色上才出现；点了先确认，取消则不动。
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
    // 上一步刚点过这个角色，先把鼠标移开。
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
    // 确认弹窗关闭后表单才重新可操作；角色还在。
    await saved.waitFor();

    // 确认后移除；内置角色也一样能移除。确认弹窗完全关闭、表单重新可操作后再看结果。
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
