import assert from 'node:assert/strict';

export default {
  name: 'orca-team-view',
  entry: './fixture.tsx',
  authRegion: 'dev',
  orcaTeamMode: true,
  viewport: { width: 1320, height: 840 },
  real: 'Team canvas, role and Buddy pickers, per-member draft state, shared Worker fields, themes and translations',
  notCovered: 'Actual collaboration start, live devices and Buddy discovery, filesystem access and Worker creation',
  cases: {
    default: { about: 'Start from a role-only template, edit independent drafts, and submit their ordered values' },
    'member-permissions': { about: 'Effective permission icons, default tooltip, and room for long names and status beside removal' },
    'multiple-computers': { about: 'Open the role picker on another computer, dismiss it and remove the empty computer' },
    'local-only': { about: 'Local members stack inside one computer with its name and status' },
    'single-details': { about: 'Keep the header fixed and show one footer hint after editing a template', viewport: { width: 1440, height: 900 } },
    'single-empty': { about: 'Anchor the automatic picker to the add button in an empty computer', viewport: { width: 1440, height: 900 } },
    'single-three': { about: 'Show three local members without a redundant execution-device field', viewport: { width: 1440, height: 900 } },
    'single-seven': { about: 'Flow seven members into three, two or one column as the canvas shrinks', viewport: { width: 1440, height: 900 } },
    'single-append': { about: 'Count existing members first when flowing into a second column', viewport: { width: 1440, height: 900 } },
    'single-narrow': { about: 'Show templates and favorites on one line above the local computer', viewport: { width: 940, height: 900 } },
    many: { about: 'Device cards wrap to three per row and the recommended limit warns' },
    limit: { about: 'At the hard limit, adding is blocked and settings are offered while submission stays enabled' },
    'lead-dialogue': { about: 'Use shared project, model and computer controls in a multi-computer team' },
    'lead-dialogue-local': { about: 'Use shared project and model controls without a redundant computer field on one computer' },
    narrow: { about: 'The template sidebar becomes a dropdown', viewport: { width: 940, height: 760 } },
    'member-model-field': { about: 'Open the model list from the right-hand member editor' },
    selected: { about: 'Only the selected member editor mounts and exposes its settings directly' },
    'v5-add': { about: 'Entering Team opens the local computer add popover and restores focus on close' },
    'v5-canvas': { about: 'V5 canvas with a single team connector, both device protocols, and the member settings editor' },
    'add-member': { about: 'Add a Worker, a custom role, or a Buddy from the same picker' },
    'route-effort': { about: 'Show the selected route effort in the draft and the effective effort on an existing Worker' },
    'role-reselect': { about: 'Re-selecting the current role preserves manual settings' },
    'buddy-model': { about: 'A Buddy starts with its own model and accepts an explicit override' },
    'favorites-storage-unavailable': { about: 'A host storage failure does not look like an empty saved-team list' },
    'tall-canvas': { about: 'The second row of devices fits in a tall window and can be reached by scrolling in a short window', viewport: { width: 1360, height: 1080 } },
    'favorites-actions': { about: 'Show all three save states, offer Save as new and confirm removal' },
    'favorites-local': { about: 'Save and rename a local team, then reapply it after its folder changes projects' },
    'many-companions': { about: 'The last long-named Buddy is reachable in a short window', viewport: { width: 360, height: 600 } },
    keyboard: { about: 'Open by keyboard, keep the dialog during IME composition and restore focus on Escape', viewport: { width: 360, height: 600 } },
    invalid: { about: 'An invalid draft blocks submission even while its editor is unmounted' },
  },
  async ready(page) {
    await page.getByRole('button').first().waitFor();
  },
  async check(page, ui) {
    const label = await ui.t(ui.case === 'single-append' ? 'orca.teamView.appendTitle' : 'orca.createWorker.enableCollabTitle');
    const opener = page.getByTestId('open-team-planner');
    if (ui.case === 'keyboard') {
      await page.keyboard.press('Tab');
      await page.locator('[data-testid="open-team-planner"]:focus').waitFor();
      await page.keyboard.press('Enter');
    } else await opener.click();
    const dialog = page.getByRole('dialog', { name: label, exact: true });
    const settings = dialog.getByRole('complementary', { name: await ui.t('orca.teamView.memberSettings') });
    const group = dialog.getByRole('region', { name: await ui.t('orca.teamView.members'), exact: true });
    const localLabel = ui.case.startsWith('v5-') ? 'MacBook Pro' : await ui.t('orca.createWorker.thisComputer');
    const local = group.getByRole('region', { name: localLabel, exact: true });
    const devices = group.locator('.worker-team-device-grid > .worker-team-device');
    const localGrid = local.locator('.worker-team-device-members');
    const canvas = dialog.getByTestId('worker-team-canvas');
    const task = settings.locator('textarea');
    const project = settings.getByRole('button', { name: await ui.t('orca.workerProject.label'), exact: true });
    const worktree = settings.getByRole('checkbox', { name: await ui.t('orca.workerProject.newWorktree'), exact: true });
    const branchPicker = settings.getByRole('button', { name: await ui.t('newChat.branchChip.label'), exact: true });
    const executionDevice = settings.getByRole('combobox', { name: await ui.t('orca.createWorker.executionDeviceLabel'), exact: true });
    const start = async (count) => dialog.getByRole('button', { name: await ui.t('orca.teamView.start', { count }), exact: true });
    const role = (name) => ui.t('orca.createWorker.templates.' + name + '.name');
    const selectMember = async (name) => group.getByRole('button', { name: await role(name), exact: true }).click();
    const addLabel = await ui.t('orca.teamView.addMember');
    const add = local.getByRole('button', { name: addLabel, exact: true });
    const modelTrigger = settings.locator('#team-member-model');
    const pickModel = async (name) => {
      await modelTrigger.click();
      const models = page.getByRole('listbox', { name: await ui.t('newChat.modelSelector.modelListAria') });
      await models.getByText(name, { exact: true }).click();
      await models.waitFor({ state: 'hidden' });
    };
    const modelWithEffort = async (name, effort) => name + ' · ' + await ui.t('effortLevels.' + effort);
    const pickHighEffort = async () => {
      await modelTrigger.click();
      const models = page.getByRole('listbox', { name: await ui.t('newChat.modelSelector.modelListAria') });
      const selected = models.getByRole('option').filter({ has: page.getByText('Fixture Model', { exact: true }) });
      await selected.getByRole('button', { name: new RegExp(await ui.t('newChat.modelSelector.options')) }).click();
      await page.getByText(await ui.t('effortLevels.high'), { exact: true }).last().click();
      await page.keyboard.press('Escape');
    };
    const readSubmitted = async () => {
      await page.waitForFunction(() => window.orcaTeamView.submitted() !== null);
      return page.evaluate(() => window.orcaTeamView.submitted());
    };
    const assertLocalColumns = async (columnSizes) => {
      const cards = await localGrid.locator('[data-existing-team-member], button[data-team-action][aria-pressed]')
        .evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
      const [gridBox, addBox] = await Promise.all([localGrid.boundingBox(), add.boundingBox()]);
      assert.equal(cards.length, columnSizes.reduce((sum, count) => sum + count, 0));
      let index = 0;
      for (const size of columnSizes) {
        const first = cards[index];
        assert.equal(first.y, cards[0].y);
        if (index) assert.ok(first.x >= cards[index - 1].right);
        for (let row = 0; row < size; row++, index++) {
          assert.equal(cards[index].x, first.x);
          if (row) assert.ok(cards[index].y >= cards[index - 1].bottom);
        }
      }
      assert.ok(Math.abs(addBox.x - gridBox.x) < 1 && Math.abs(addBox.width - gridBox.width) < 1);
      assert.ok(addBox.y >= gridBox.y + gridBox.height - 1);
    };
    if (ui.case.startsWith('single-') || ui.case === 'local-only') {
      await local.getByRole('heading', { name: localLabel, exact: true }).waitFor();
      await local.getByText(await ui.t('orca.createWorker.deviceOnline'), { exact: true }).waitFor();
      assert.equal(await devices.count(), 1);
      const [leadBox, wireBox, groupBox, localBox, canvasBox] = await Promise.all([
        canvas.locator('.worker-team-lead').boundingBox(), canvas.locator('.worker-team-lead-line').boundingBox(),
        group.boundingBox(), local.boundingBox(), canvas.boundingBox(),
      ]);
      const center = box => box.x + box.width / 2;
      for (const box of [leadBox, groupBox, localBox]) assert.ok(Math.abs(center(box) - center(wireBox)) < 1);
      assert.ok(Math.abs(wireBox.y + wireBox.height - groupBox.y) < 1);
      if (ui.case === 'single-three' || ui.case === 'single-append') assert.ok(groupBox.width < canvasBox.width * 0.8);
      assert.equal(await group.getByRole('region', { name: await ui.t('orca.teamView.anotherComputer'), exact: true }).count(), 0);
    }
    if (ui.case.startsWith('single-')) {
      if (ui.case === 'single-details') {
        const header = dialog.locator('header');
        const footer = dialog.locator('footer');
        const template = dialog.getByRole('button', { name: await ui.t('orca.teamView.developmentReview'), exact: true });
        const modified = await ui.t('orca.teamView.modifiedTemplate');
        const hint = await ui.t('orca.newTaskTeam.createTogether');
        const countLabel = async (count) => (await ui.t('orca.teamView.memberCount', { count }))
          + ' · ' + await ui.t('orca.teamView.computerCount', { count: 1 });
        const top = (await canvas.boundingBox()).y;
        assert.equal(await header.locator('p').textContent(), await ui.t('orca.teamView.emptyTeam'));
        await ui.capture('empty-header');
        await template.click();
        await header.getByText(await countLabel(2), { exact: true }).waitFor();
        assert.equal((await canvas.boundingBox()).y, top);
        await footer.getByText(hint, { exact: true }).waitFor();
        assert.equal(await template.getByText(modified, { exact: true }).count(), 0);
        await selectMember('developer');
        await task.fill('检查发版前的变更。');
        await template.getByText(modified, { exact: true }).waitFor();
        assert.equal((await canvas.boundingBox()).y, top);
        assert.equal(await header.locator('p').count(), 1);
        await ui.capture('edited-template');
        await add.click();
        await page.getByRole('radio', { name: await role('tester'), exact: true }).click();
        await header.getByText(await countLabel(3), { exact: true }).waitFor();
        assert.equal((await canvas.boundingBox()).y, top);
        const memberCount = await ui.t('orca.teamView.memberCount', { count: 3 });
        const leadAssignsWork = await ui.t('orca.teamView.leadAssignsWork');
        const computerCount = await ui.t('orca.teamView.computerCount', { count: 1 });
        await group.getByText(`${computerCount} · ${memberCount} · ${leadAssignsWork}`, { exact: true }).waitFor();
        await footer.getByRole('status').getByText(await ui.t('orca.rolePill.softLimitHint', { count: 2 }), { exact: true }).waitFor();
        assert.equal(await footer.getByText(hint, { exact: true }).count(), 0);
        await ui.capture('single-footer-warning');
        return;
      }
      if (ui.case === 'single-empty') {
        const picker = page.getByRole('dialog', { name: addLabel, exact: true });
        await picker.waitFor();
        assert.equal(await local.locator('button[aria-pressed], [data-existing-team-member]').count(), 0);
        assert.equal(await add.isEnabled(), true);
        const [trigger, popup] = await Promise.all([add.boundingBox(), picker.boundingBox()]);
        assert.ok(Math.abs(trigger.x - popup.x) < 1 && Math.abs(popup.y - trigger.y - trigger.height - 10) < 1);
        await ui.capture('empty-team');
        return;
      }
      if (ui.case === 'single-seven') {
        await assertLocalColumns([3, 3, 1]);
        await ui.capture('seven-members');
        await page.setViewportSize({ width: 940, height: 900 });
        await assertLocalColumns([4, 3]);
        await page.setViewportSize({ width: 780, height: 700 });
        const [canvasBox, addBox] = await Promise.all([canvas.boundingBox(), add.boundingBox()]);
        assert.ok(addBox.y >= canvasBox.y && addBox.y + addBox.height <= canvasBox.y + canvasBox.height);
        const members = localGrid.locator('button[aria-pressed]');
        await members.first().focus();
        for (let index = 1; index < 7; index++) {
          await page.keyboard.press('Tab');
          const focused = members.nth(index);
          assert.ok(await focused.evaluate(node => node === document.activeElement));
          const [card, button] = await Promise.all([focused.boundingBox(), add.boundingBox()]);
          assert.ok(card.y >= canvasBox.y && card.y + card.height <= button.y);
        }
        await canvas.evaluate(node => { node.scrollTop = node.scrollHeight; });
        await assertLocalColumns([7]);
        await page.setViewportSize(ui.viewport);
        return;
      }
      await selectMember('developer');
      await task.waitFor();
      assert.equal(await settings.getByTestId('worker-execution-device').count(), 0);
      if (ui.case === 'single-append') {
        assert.equal(await localGrid.locator(':scope > [data-existing-team-member]').count(), 2);
        assert.equal(await localGrid.locator(':scope > :nth-child(-n+2)[data-existing-team-member]').count(), 2);
        assert.equal(await localGrid.locator('button[data-team-action][aria-pressed]').count(), 2);
        assert.equal(await dialog.getByRole('button', { name: await ui.t('orca.teamView.appendMembers', { count: 2 }), exact: true }).count(), 1);
        await assertLocalColumns([3, 1]);
        assert.equal(await dialog.getByRole('button', { name: await ui.t('orca.teamView.favorites.saveNew'), exact: true }).count(), 0);
        assert.equal(await dialog.getByRole('button', { name: await ui.t('orca.teamView.favorites.save'), exact: true }).count(), 0);
        await ui.capture('append-members');
        return;
      }
      await assertLocalColumns([3]);
      if (ui.case === 'single-narrow') {
        const templates = dialog.getByRole('combobox', { name: await ui.t('orca.teamView.templates'), exact: true });
        const favorites = dialog.getByRole('button', { name: await ui.t('orca.teamView.favorites.title'), exact: true });
        await favorites.waitFor();
        const [left, right] = await Promise.all([templates.boundingBox(), favorites.boundingBox()]);
        assert.ok(left.x + left.width <= right.x);
        assert.ok(Math.abs(left.y + left.height / 2 - right.y - right.height / 2) <= 1);
        await ui.capture('narrow-window');
        return;
      }
      await ui.capture('three-members');
      await task.fill('Retain this task across the device change.');
      await page.evaluate(() => window.orcaTeamView.setRemoteAvailable(true));
      await group.getByRole('region', { name: await ui.t('orca.teamView.anotherComputer'), exact: true }).waitFor();
      await assertLocalColumns([3]);
      assert.equal(await local.getByRole('button', { name: await role('developer'), pressed: true }).count(), 1);
      assert.equal(await task.inputValue(), 'Retain this task across the device change.');
      await executionDevice.waitFor();
      await task.fill('');
      await ui.capture('remote-comparison');
      return;
    }
    const emptyPrompt = settings.getByText(await ui.t('orca.teamView.selectMember'), { exact: true });
    await emptyPrompt.waitFor();
    assert.equal(await task.count(), 0);
    await ui.capture('opened');

    if (ui.case === 'default') {
      await dialog.getByRole('navigation', { name: await ui.t('orca.teamView.favorites.navigation') })
        .getByText(await ui.t('orca.teamView.favorites.unavailable'), { exact: true }).waitFor();
      const template = await ui.t('orca.teamView.developmentReview');
      await dialog.getByRole('button', { name: template, exact: true }).click();
      await selectMember('developer');
      await task.fill('Review the package changes.');
      await selectMember('reviewer');
      await task.waitFor();
      assert.equal(await task.count(), 1);
      assert.equal(await task.inputValue(), '');
      await group.getByRole('button', { name: await role('reviewer'), exact: true })
        .getByText(await modelWithEffort('Fixture Fast', 'low'), { exact: true }).waitFor();
      await selectMember('developer');
      assert.equal(await task.inputValue(), 'Review the package changes.');
      await canvas.click({ position: { x: 2, y: 2 } });
      await emptyPrompt.waitFor();
      assert.equal(await task.count(), 0);
      await (await start(2)).click();
      await page.waitForFunction(() => window.orcaTeamView.submitted() !== null);
      const members = await page.evaluate(() => window.orcaTeamView.submitted());
      assert.deepEqual(members.map(({ values }) => values.selectedRole), ['developer', 'reviewer']);
      assert.deepEqual(members.map(({ values }) => values.initialTask), ['Review the package changes.', '']);
      assert.equal(new Set(members.map(({ id }) => id)).size, 2);
      await ui.capture('template-two-members');
      return;
    }

    if (ui.case === 'favorites-storage-unavailable') {
      await dialog.getByRole('status').filter({ hasText: await ui.t('orca.teamView.favorites.unavailable') }).waitFor();
      const nav = dialog.getByRole('navigation', { name: await ui.t('orca.teamView.favorites.navigation') });
      assert.equal(await nav.getByText(await ui.t('orca.teamView.favorites.empty'), { exact: true }).count(), 0);
      await ui.capture('storage-unavailable');
      return;
    }

    if (ui.case === 'member-permissions') {
      const permission = async (mode, following = false) => {
        const label = await ui.t('newChat.permissionSelector.modes.codex.' + mode + '.label');
        return ui.t('orca.teamView.memberPermissionLabel', {
          mode: following ? await ui.t('orca.createWorker.permissionFollowingDefault', { mode: label }) : label,
        });
      };
      const full = await permission('bypassPermissions');
      const auto = await permission('auto');
      const follow = await permission('bypassPermissions', true);
      const developer = group.getByRole('button', { name: await role('developer'), exact: true });
      const tester = group.getByRole('button', { name: await role('tester'), exact: true });
      const longName = '审查与发布验收协作专员';
      const reviewer = group.getByRole('button', { name: longName, exact: true });
      const fullIcon = developer.getByRole('img', { name: full, exact: true });
      const autoIcon = tester.getByRole('img', { name: auto, exact: true });
      const followIcon = reviewer.getByRole('img', { name: follow, exact: true });
      assert.equal(await fullIcon.evaluate(node => node.classList.contains('lucide-lock-open')), true);
      assert.equal(await autoIcon.evaluate(node => node.classList.contains('lucide-sparkles')), true);
      assert.equal(await followIcon.evaluate(node => node.classList.contains('lucide-lock-open')), true);
      for (const [icon, label] of [[fullIcon, full], [autoIcon, auto], [followIcon, follow]]) {
        await icon.hover();
        await page.getByRole('tooltip', { name: label, exact: true }).waitFor();
      }
      const remove = group.getByRole('button', { name: await ui.t('orca.teamView.removeMember', { name: longName }), exact: true });
      assert.equal(await reviewer.getAttribute('aria-pressed'), 'false');
      assert.equal(await remove.evaluate(node => getComputedStyle(node).opacity), '1');
      await ui.capture('hover-remove');
      const beforeSelection = await followIcon.boundingBox();
      await page.mouse.move(0, 0);
      await page.getByRole('tooltip', { name: follow, exact: true }).waitFor({ state: 'hidden' });
      assert.equal(await remove.evaluate(node => getComputedStyle(node).opacity), '0');
      await reviewer.focus();
      await page.keyboard.press('Tab');
      assert.equal(await remove.evaluate(node => node === document.activeElement && getComputedStyle(node).opacity === '1'), true);
      await ui.capture('permissions');
      await reviewer.click();
      await task.waitFor();
      const status = reviewer.getByText(await ui.t('orca.teamProgress.status.created'), { exact: true });
      const name = reviewer.getByText(longName, { exact: true });
      const [nameBox, iconBox, statusBox, removeBox] = await Promise.all(
        [name, followIcon, status, remove].map(item => item.boundingBox()),
      );
      assert.ok(nameBox.width >= 40 && nameBox.x + nameBox.width <= iconBox.x);
      assert.ok(iconBox.x + iconBox.width <= statusBox.x);
      assert.ok(statusBox.x + statusBox.width <= removeBox.x);
      assert.ok(iconBox.height === 13 && iconBox.width === 13);
      assert.ok(Math.abs(beforeSelection.x - iconBox.x) < 1);
      assert.ok(Math.abs(beforeSelection.y - iconBox.y) < 1);
      assert.equal(await name.evaluate(node => node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === 'ellipsis'), true);
      assert.equal(await remove.evaluate(node => getComputedStyle(node).opacity !== '0'), true);
      await ui.capture('selected-permission');
      return;
    }

    if (ui.case === 'tall-canvas') {
      const height = await page.evaluate(() => window.innerHeight);
      const panel = await dialog.boundingBox();
      assert.ok(Math.abs(panel.height - Math.min(1000, height - 32)) <= 1);
      const secondRow = [
        group.getByRole('region', { name: 'MacBook Air', exact: true }),
        group.getByRole('region', { name: await ui.t('orca.teamView.anotherComputer'), exact: true }),
      ];
      const bounds = await canvas.boundingBox();
      const localBox = await local.boundingBox();
      for (const card of secondRow) {
        const box = await card.boundingBox();
        assert.ok(box.y >= localBox.y + localBox.height);
        if (height >= 1032) {
          assert.ok(box.y + box.height <= bounds.y + bounds.height, 'second-row device fits without scrolling');
        } else if (height <= 852) {
          assert.ok(box.y + box.height > bounds.y + bounds.height, 'short window clips the device row until scrolled');
        }
      }
      if (height < 1032) {
        await canvas.evaluate((node) => { node.scrollTop = node.scrollHeight; });
        const bottomCard = await secondRow[1].boundingBox();
        assert.ok(bottomCard.y + bottomCard.height <= bounds.y + bounds.height);
      }
      await ui.capture('second-device-row');
      return;
    }

    if (ui.case === 'favorites-actions') {
      const favorites = (key, args) => ui.t('orca.teamView.favorites.' + key, args);
      const footer = dialog.locator('footer');
      const sidebar = dialog.getByRole('navigation', { name: await favorites('navigation') });
      const save = footer.getByRole('button', { name: await favorites('save'), exact: true });
      await save.waitFor();
      await ui.capture('save');
      await save.click();
      const originalName = await role('reviewer');
      const saved = footer.getByRole('button', { name: await favorites('removeNamed', { name: originalName }), exact: true });
      assert.equal(await saved.textContent(), await favorites('saved'));
      await ui.capture('saved');

      const favoritesTrigger = dialog.getByRole('button', { name: await favorites('title'), exact: true });
      const narrow = await favoritesTrigger.isVisible();
      if (narrow) await favoritesTrigger.click();
      const list = narrow ? page.locator('[data-radix-popper-content-wrapper]').getByRole('dialog') : sidebar;
      const remove = list.getByRole('button', { name: await favorites('removeNamed', { name: originalName }), exact: true });
      const original = list.getByRole('button', { name: originalName, exact: true });
      await original.hover();
      await remove.click();
      const confirmation = page.getByRole('alertdialog', { name: await favorites('removeConfirmTitle') });
      await confirmation.getByText(await favorites('removeConfirmBody', { name: originalName }), { exact: true }).waitFor();
      await ui.capture('confirm-removal');
      await confirmation.getByRole('button', { name: await ui.t('commonUi.confirmDialog.cancel'), exact: true }).click();
      if (narrow) {
        if (!(await original.isVisible())) await favoritesTrigger.click();
        await original.hover();
        await remove.click();
        await confirmation.getByRole('button', { name: await favorites('removeConfirm'), exact: true }).click();
        await save.waitFor();
        return;
      }
      await original.click();
      await add.click();
      await page.getByRole('radio', { name: await role('developer'), exact: true }).click();
      const updateLabel = await favorites('updateNamed', { name: originalName });
      const update = footer.getByRole('button', { name: await favorites('update'), exact: true });
      assert.equal(await update.getAttribute('title'), updateLabel);
      const options = footer.getByRole('button', { name: await favorites('saveOptions'), exact: true });
      const split = await options.evaluate((node) => {
        const style = getComputedStyle(node);
        const frame = getComputedStyle(node.parentElement);
        return {
          height: frame.height,
          corner: frame.borderStartStartRadius,
          border: frame.borderInlineStartWidth,
          divider: style.borderInlineStartWidth,
          aligned: node.offsetTop === node.previousElementSibling.offsetTop && node.offsetHeight === node.previousElementSibling.offsetHeight,
        };
      });
      assert.equal(split.height, '28px');
      assert.ok(parseFloat(split.corner) >= 14);
      assert.equal(split.border, '1px');
      assert.equal(split.divider, '1px');
      assert.equal(split.aligned, true);
      await ui.capture('update');

      await options.click();
      const menu = page.getByRole('menu');
      const updateItem = menu.getByRole('menuitem', { name: await favorites('updateMenu', { name: originalName }), exact: true });
      assert.equal(await updateItem.isEnabled(), true);
      assert.equal(await updateItem.getAttribute('title'), originalName);
      const saveAs = menu.getByRole('menuitem', { name: await favorites('saveAsNew'), exact: true });
      await ui.capture('save-options');
      await saveAs.click();
      await footer.getByText(await favorites('saved'), { exact: true }).waitFor();
      await original.click();
      assert.equal(await (await start(1)).isEnabled(), true);
      const longName = '跨地区发版审查与自动化测试'.repeat(8);
      await original.hover();
      await list.getByRole('button', { name: await favorites('renameNamed', { name: originalName }), exact: true }).click();
      const nameInput = page.getByRole('textbox', { name: await favorites('name') });
      await nameInput.fill(longName);
      await nameInput.press('Enter');
      await nameInput.waitFor({ state: 'hidden' });
      await add.click();
      await page.getByRole('radio', { name: await role('tester'), exact: true }).click();
      await options.click();
      const longItem = menu.getByRole('menuitem', { name: await favorites('updateMenu', { name: longName }), exact: true });
      assert.equal(await longItem.getAttribute('title'), longName);
      assert.equal(await longItem.locator('span.truncate').evaluate((node) =>
        node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === 'ellipsis'), true);
      return;
    }

    if (ui.case === 'favorites-local') {
      const nav = dialog.getByRole('navigation', { name: await ui.t('orca.teamView.favorites.navigation') });
      await nav.getByText(await ui.t('orca.teamView.favorites.empty'), { exact: true }).waitFor();
      await selectMember('reviewer');
      await pickModel('Fixture Model');
      await task.fill('Only use this task once.');
      await project.click();
      await page.getByRole('button', { name: await ui.t('newChat.folderPicker.browseProjectFolder'), exact: true }).click();
      await project.getByText('design-system', { exact: true }).waitFor();
      await nav.getByRole('button', { name: await ui.t('orca.teamView.favorites.blank'), exact: true }).waitFor();
      await ui.capture('customized-team');

      const autoName = await role('reviewer');
      const savedName = 'Release review';
      const saveNew = nav.getByRole('button', { name: await ui.t('orca.teamView.favorites.saveNew'), exact: true });
      await page.mouse.move(0, 0);
      assert.equal(await saveNew.evaluate(button => getComputedStyle(button).borderTopStyle), 'dashed');
      assert.equal(await saveNew.evaluate(button => getComputedStyle(button, '::before').backgroundColor), 'rgba(0, 0, 0, 0)');
      assert.equal(await saveNew.locator('svg.lucide-star').count(), 1);
      assert.equal(await saveNew.locator('svg.lucide-plus').count(), 1);
      await saveNew.click();
      await nav.getByRole('button', { name: autoName, exact: true }).hover();
      await nav.getByRole('button', { name: await ui.t('orca.teamView.favorites.renameNamed', { name: autoName }), exact: true }).click();
      const nameInput = page.getByRole('textbox', { name: await ui.t('orca.teamView.favorites.name') });
      await nameInput.fill(savedName);
      await nameInput.press('Enter');
      await nameInput.waitFor({ state: 'hidden' });
      const favorite = nav.getByRole('button', { name: savedName, exact: true });
      await favorite.waitFor();
      await ui.capture('saved-and-renamed');

      await nav.getByRole('button', { name: await ui.t('orca.teamView.developmentReview'), exact: true }).click();
      await favorite.getByText(await ui.t('orca.teamView.favorites.modified'), { exact: true }).waitFor();
      await favorite.click();
      await emptyPrompt.waitFor();
      await (await start(1)).click();
      const [member] = await readSubmitted();
      assert.equal(member.values.model, 'fixture-model');
      assert.equal(member.values.initialTask, 'Only use this task once.');
      assert.equal(member.values.project.target.directory, '/projects/design-system/packages/ui');

      await page.evaluate(() => window.orcaTeamView.moveFavoriteProject());
      await favorite.click();
      await nav.getByRole('img', { name: await ui.t('orca.teamView.favorites.invalid'), exact: true }).waitFor();
      await selectMember('reviewer');
      await settings.getByText(await ui.t('orca.teamView.favorites.fix.project'), { exact: true }).waitFor();
      assert.equal(await (await start(1)).isDisabled(), true);
      await ui.capture('favorite-project-changed');
      return;
    }

    if (ui.case === 'multiple-computers') {
      const name = 'MacBook Air';
      const emptyComputer = group.getByRole('region', { name, exact: true });
      const pin = group.getByRole('button', { name: name + ' ' + await ui.t('orca.createWorker.deviceOnline'), exact: true });
      const picker = page.getByRole('dialog', { name: await ui.t('orca.teamView.addToComputer', { name }), exact: true });
      await group.getByText(await ui.t('orca.teamView.anotherComputerHint'), { exact: true }).waitFor();
      const order = await group.locator('.worker-team-device-grid > section').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));
      assert.deepEqual(order, [localLabel, 'Mac mini', 'Mac Studio', await ui.t('orca.teamView.anotherComputer')]);
      const pinAndDismissPicker = async () => {
        await pin.click();
        await emptyComputer.waitFor();
        await picker.getByRole('radio', { name: await role('tester'), exact: true }).waitFor();
        await picker.getByRole('button', { name: await ui.t('orca.teamView.closeAddMember'), exact: true }).click();
        await picker.waitFor({ state: 'hidden' });
      };
      await pinAndDismissPicker();
      await group.getByText(await ui.t('orca.teamView.computerCount', { count: 4 }), { exact: true }).waitFor();
      await group.getByText(await ui.t('orca.teamView.memberCount', { count: 3 }), { exact: true }).waitFor();
      await ui.capture('empty-computer');
      await emptyComputer.getByRole('button', { name: await ui.t('orca.teamView.removeComputer', { name }), exact: true }).click();
      await emptyComputer.waitFor({ state: 'hidden' });
      await pinAndDismissPicker();
      await (await start(3)).click();
      await page.waitForFunction(() => window.orcaTeamView.submitted() !== null);
      const members = await page.evaluate(() => window.orcaTeamView.submitted());
      assert.deepEqual(members.map(({ values }) => values.executionDeviceId), [null, 'mini', 'studio']);
      return;
    }

    if (ui.case === 'v5-add') {
      const picker = page.getByRole('dialog', { name: addLabel, exact: true });
      await picker.getByText('MacBook Pro', { exact: false }).waitFor();
      await settings.getByText(await ui.t('orca.teamView.selectMember'), { exact: true }).waitFor();
      const submit = dialog.getByRole('button', { name: await ui.t('orca.createWorker.enableCollabSubmit'), exact: true });
      assert.equal(await submit.isEnabled(), false);
      await ui.capture('v5-add-open');
      await picker.getByRole('button', { name: await ui.t('orca.teamView.closeAddMember'), exact: true }).click();
      await add.and(page.locator(':focus')).waitFor();
      return;
    }

    if (ui.case === 'v5-canvas') {
      await selectMember('developer');
      for (const [name, protocol] of [['Mac mini', 'agentNet'], ['Mac Studio', 'deviceLink']]) {
        const label = await ui.t(`settings.remoteControl.v2.protocol.${protocol}`);
        assert.equal(await canvas.getByText(label, { exact: false }).count(), 0);
        const status = group.getByRole('region', { name, exact: true })
          .getByText(await ui.t('orca.createWorker.deviceOnline'), { exact: true });
        await status.hover();
        const tooltip = page.getByRole('tooltip', { name: label, exact: true });
        await tooltip.waitFor();
        await canvas.getByRole('region', { name: await ui.t('orca.teamView.anotherComputer') }).hover();
        await tooltip.waitFor({ state: 'hidden' });
      }
      assert.equal(await group.locator('.worker-team-device').count(), 3);
      assert.equal(await group.getByRole('region', { name: await ui.t('orca.teamView.anotherComputer') }).count(), 1);
      assert.equal(await canvas.getByText(/\b\d+\s*ms\b/).count(), 0);
      await ui.capture('v5-member-settings');
      return;
    }

    if (ui.case === 'local-only') {
      const names = await Promise.all(['developer', 'tester', 'reviewer'].map(role));
      const labels = await localGrid.locator('button[aria-pressed]').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));
      assert.deepEqual(labels, names);
      await assertLocalColumns([3]);
      assert.equal(await (await start(3)).isEnabled(), true);
      return;
    }

    if (ui.case === 'many') {
      const rows = await group.locator('.worker-team-device').evaluateAll((cards) => cards.map((card) => card.getBoundingClientRect().top));
      assert.equal(rows.length, 7);
      assert.deepEqual(rows.map((row) => rows.indexOf(row)), [0, 0, 0, 3, 3, 3, 6]);
      await dialog.getByRole('status').getByText(await ui.t('orca.rolePill.softLimitHint', { count: 5 }), { exact: true }).waitFor();
      assert.equal(await (await start(7)).isEnabled(), true);
      return;
    }

    if (ui.case.startsWith('lead-dialogue')) {
      await selectMember('reviewer');
      const currentProject = await ui.t('orca.workerProject.current');
      const dialogue = await ui.t('newChat.folderPicker.dialogue');
      await project.getByText(currentProject, { exact: true }).waitFor();
      await settings.getByText(await ui.t('orca.workerProject.dialogue'), { exact: true }).waitFor();
      assert.equal(await executionDevice.count(), ui.case === 'lead-dialogue-local' ? 0 : 1);
      assert.equal(await settings.getByRole('combobox', { name: await ui.t('newChat.modelSelector.effortLabel') }).count(), 0);
      await modelTrigger.getByText('Fixture Fast', { exact: true }).waitFor();
      const reviewer = local.getByRole('button', { name: await role('reviewer'), exact: true });
      await reviewer.getByText(await modelWithEffort('Fixture Fast', 'low'), { exact: true }).waitFor();
      await modelTrigger.click();
      await page.getByRole('listbox', { name: await ui.t('newChat.modelSelector.modelListAria') }).waitFor();
      await ui.capture('combined-model-menu');
      await page.keyboard.press('Escape');
      await project.click();
      await page.getByRole('button', { name: dialogue, exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: currentProject, exact: true }).count(), 0);
      assert.equal(await page.getByText('631c3bed-a97a-4cdf-81bd-a519e06a1cda', { exact: false }).count(), 0);
      await ui.capture('current-project');
      await page.getByRole('button', { name: dialogue, exact: true }).click();
      await project.getByText(dialogue, { exact: true }).waitFor();
      await local.getByText(dialogue, { exact: true }).waitFor();
      await ui.capture('dialogue');
      await settings.getByRole('button', { name: await ui.t('orca.teamView.followLeadProject'), exact: true }).click();
      await project.getByText(currentProject, { exact: true }).waitFor();
      await local.getByText(await ui.t('orca.teamView.followLeadProject'), { exact: true }).waitFor();
      return;
    }

    if (ui.case === 'limit') {
      await dialog.getByRole('status').getByText(await ui.t('orca.teamView.reachesHardLimit', { count: 8 }), { exact: true }).waitFor();
      assert.equal(await add.isEnabled(), false);
      await assertLocalColumns([2]);
      assert.equal(await (await start(8)).isEnabled(), true);
      await dialog.getByRole('button', { name: await ui.t('orca.rolePill.settingsCollaboration') }).waitFor();
      await add.locator('..').hover();
      await page.getByRole('tooltip', { name: await ui.t('orca.teamView.reachesHardLimit', { count: 8 }) }).waitFor();
      await ui.capture('settings-at-limit');
      await page.mouse.move(0, 0);
      const memberRows = await local.locator('button[aria-pressed="false"]').evaluateAll((members) =>
        members.map((member) => member.getBoundingClientRect().toJSON()));
      assert.equal(memberRows.length, 2);
      assert.equal(memberRows[0].x, memberRows[1].x);
      assert.ok(memberRows[0].bottom < memberRows[1].top);
      const firstMember = local.getByRole('button', { pressed: false }).first();
      const firstMemberName = await firstMember.getAttribute('aria-label');
      await firstMember.hover();
      await local.getByRole('button', { name: await ui.t('orca.teamView.removeMember', { name: firstMemberName }), exact: true }).click();
      assert.equal(await add.isEnabled(), true);
      return;
    }

    if (ui.case === 'narrow') {
      const templates = await ui.t('orca.teamView.templates');
      assert.equal(await dialog.getByRole('navigation', { name: templates }).isVisible(), false);
      await dialog.getByRole('combobox', { name: templates, exact: true }).click();
      await page.getByRole('option', { name: await ui.t('orca.teamView.developmentTest'), exact: true }).click();
      assert.equal(await (await start(2)).isEnabled(), true);
      await ui.capture('template-dropdown');
      await selectMember('tester');
      assert.equal(await task.inputValue(), '', 'templates do not copy the role’s task');
      return;
    }

    if (ui.case === 'member-model-field') {
      await selectMember('reviewer');
      await modelTrigger.waitFor();
      if (ui.role !== 'before') {
        const modelLabel = await ui.t('orca.rolePill.modelLabel');
        await modelTrigger.locator('..').getByText(modelLabel, { exact: true }).waitFor();
        assert.equal(await modelTrigger.getAttribute('data-model-field'), '');
        assert.equal(await modelTrigger.locator('[data-composer-engine-mark="codex"]').count(), 1);
        const permissionTrigger = settings.getByTestId('worker-permission-mode').locator('button[aria-haspopup]');
        const shape = (node) => {
          const style = getComputedStyle(node);
          return [style.borderRadius, style.borderWidth, style.height, style.width];
        };
        assert.deepEqual(await modelTrigger.evaluate(shape), await permissionTrigger.evaluate(shape));
        await project.waitFor();
        const layout = button => {
          const [mark, label] = button.children;
          const icon = mark.querySelector('svg') ?? mark;
          const left = button.getBoundingClientRect().left;
          return [icon.getBoundingClientRect().left - left, mark.getBoundingClientRect().width,
            label.getBoundingClientRect().left - left].map(Math.round);
        };
        const modelLayout = await modelTrigger.evaluate(layout);
        assert.deepEqual(await permissionTrigger.evaluate(layout), modelLayout);
        assert.deepEqual(await project.evaluate(layout), modelLayout);
      }
      await ui.capture('model-field', { locator: settings });
      await modelTrigger.click();
      const models = page.getByRole('listbox', { name: await ui.t('newChat.modelSelector.modelListAria') });
      await models.getByRole('option').first().waitFor();
      return;
    }

    if (ui.case === 'selected') {
      await selectMember('tester');
      await task.waitFor();
      await executionDevice.waitFor();
      await ui.capture('remote-editor');
      await task.fill('Verify the release checklist.');
      await selectMember('developer');
      await task.waitFor();
      assert.equal(await task.count(), 1);
      assert.equal(await task.inputValue(), '');
      await project.waitFor();
      await settings.getByText(await ui.t('orca.workerProject.shared', { project: 'cindy', branch: 'main' }), { exact: true }).waitFor();
      assert.equal(await branchPicker.count(), 0);
      await ui.capture('shared-project');
      await worktree.check();
      await branchPicker.click();
      const longRef = 'feature/team-settings-with-a-long-worktree-source-and-no-word-breaks';
      const branchOption = page.getByRole('option', { name: longRef, exact: true });
      await branchOption.click();
      await branchOption.waitFor({ state: 'hidden' });
      const worktreeHint = settings.getByText(await ui.t('orca.workerProject.splitWarning', { branch: longRef }), { exact: true });
      await worktreeHint.waitFor();
      const branchText = branchPicker.getByText(longRef, { exact: true });
      assert.equal(await branchText.getAttribute('title'), longRef);
      await ui.capture('worktree-branch');
      const longModel = modelTrigger.getByText(/Fixture Model With An Unusually Long Name/);
      assert.match(await modelTrigger.getAttribute('title'), /Fixture Model With An Unusually Long Name For A Narrow Settings Panel/);
      for (const label of [branchText, longModel]) {
        assert.equal(await label.evaluate(element =>
          getComputedStyle(element).textOverflow === 'ellipsis' && element.scrollWidth > element.clientWidth), true);
      }
      assert.deepEqual(await settings.evaluate(panel => {
        const boundary = panel.getBoundingClientRect();
        return Array.from(panel.querySelectorAll('button[aria-haspopup], button[role="combobox"]')).flatMap(button => {
          const { left, right, width } = button.getBoundingClientRect();
          return width && (left < boundary.left - 1 || right > boundary.right + 1) ? [button.getAttribute('aria-label')] : [];
        });
      }), []);
      await worktree.uncheck();
      await branchPicker.waitFor({ state: 'hidden' });
      await worktreeHint.waitFor({ state: 'hidden' });
      await ui.capture('local-editor');
      await selectMember('tester');
      assert.equal(await task.inputValue(), 'Verify the release checklist.');
      return;
    }

    if (ui.case === 'add-member') {
      const picker = page.getByRole('dialog', { name: addLabel, exact: true });
      await add.click();
      await picker.waitFor();
      const pickTester = picker.getByRole('radio', { name: await role('tester'), exact: true });
      await pickTester.waitFor();
      await ui.capture('member-picker');
      await pickTester.click();
      await task.waitFor();
      assert.equal(await (await start(2)).isEnabled(), true);
      await add.click();
      await picker.getByRole('button', { name: await ui.t('orca.createWorker.addRole'), exact: true }).click();
      const custom = picker.getByRole('textbox', { name: await ui.t('orca.createWorker.roleLabel'), exact: true });
      await custom.fill('Build engineer');
      await ui.capture('custom-role-confirmation');
      await picker.getByRole('button', { name: await ui.t('orca.createWorker.useCustomRole'), exact: true }).click();
      await group.getByRole('button', { name: 'Build engineer', exact: true }).waitFor();
      await add.click();
      await picker.getByText('日程助手', { exact: true }).click();
      await picker.getByText('整理日程和会议安排。', { exact: true }).waitFor();
      assert.equal(await group.getByRole('button', { name: '日程助手', exact: true }).count(), 0);
      await ui.capture('buddy-description-before-adding');
      await picker.getByRole('button', { name: addLabel, exact: true }).click();
      await group.getByRole('button', { name: '日程助手', exact: true }).waitFor();
      await settings.getByRole('radio', { name: '日程助手', exact: true, checked: true }).waitFor();
      await ui.capture('buddy-identity-editor');
      await (await start(4)).click();
      await page.waitForFunction(() => window.orcaTeamView.submitted() !== null);
      const members = await page.evaluate(() => window.orcaTeamView.submitted());
      assert.equal(members[2].values.selectedRole, 'Build engineer');
      assert.equal(members[3].values.selectedBotKey, 'local:planner');
      await ui.capture('new-role-and-buddy');
      return;
    }

    if (ui.case === 'route-effort') {
      const low = await ui.t('effortLevels.low');
      const high = await ui.t('effortLevels.high');
      await local.getByRole('button', { name: await role('reviewer'), exact: true })
        .getByText(new RegExp(low + '$')).waitFor();
      await local.locator('[data-existing-team-member]').getByText(new RegExp(high + '$')).waitFor();
      await ui.capture('route-effort');
      return;
    }

    if (ui.case === 'role-reselect') {
      await selectMember('reviewer');
      await pickModel('Fixture Model');
      await pickHighEffort();
      await task.fill('Keep the manually edited draft.');
      const roleLabel = await ui.t('orca.createWorker.roleLabel');
      await settings.getByRole('button', {
        name: await ui.t('orca.teamView.changeRole', { name: await role('reviewer') }), exact: true,
      }).click();
      await page.getByRole('dialog', { name: roleLabel, exact: true })
        .getByRole('radio', { name: await role('reviewer'), exact: true }).click();
      await group.getByRole('button', { name: await role('reviewer'), exact: true })
        .getByText(await modelWithEffort('Fixture Model', 'high'), { exact: true }).waitFor();
      await (await start(1)).click();
      const [member] = await readSubmitted();
      assert.equal(member.values.model, 'fixture-model');
      assert.equal(member.values.effort, 'high');
      assert.equal(member.values.initialTask, 'Keep the manually edited draft.');
      return;
    }

    if (ui.case === 'buddy-model') {
      const buddy = '日程助手';
      await group.getByRole('button', { name: await role('reviewer'), exact: true })
        .getByText(await modelWithEffort('Fixture Fast', 'low'), { exact: true }).waitFor();
      await add.click();
      const picker = page.getByRole('dialog', { name: addLabel, exact: true });
      await picker.getByRole('radio', { name: buddy, exact: true }).click();
      await picker.getByRole('button', { name: addLabel, exact: true }).click();
      const buddyCard = group.getByRole('button', { name: buddy, exact: true });
      await buddyCard.getByText(await modelWithEffort('Fixture Buddy', 'low'), { exact: true }).waitFor();
      assert.match(await modelTrigger.getAttribute('aria-label'), /Fixture Buddy/);
      await ui.capture('buddy-own-model');
      await (await start(2)).click();
      const defaults = await page.evaluate(() => window.orcaTeamView.requests());
      assert.deepEqual(defaults.map(({ botId, model }) => [botId, model]), [[undefined, 'fixture-fast'], ['planner', 'fixture-buddy']]);
      await pickModel('Fixture Model');
      await pickHighEffort();
      await buddyCard.getByText(await modelWithEffort('Fixture Model', 'high'), { exact: true }).waitFor();
      await (await start(2)).click();
      const override = await page.evaluate(() => window.orcaTeamView.requests().find(({ botId }) => botId === 'planner'));
      assert.equal(override.model, 'fixture-model');
      assert.equal(override.effort, 'high');
      assert.equal(override.providerId, 'fixture-codex');
      await ui.capture('buddy-model-override');
      return;
    }

    if (ui.case === 'many-companions') {
      await add.click();
      const picker = page.getByRole('dialog', { name: addLabel, exact: true });
      const name = 'Abteilungsübergreifende Planungsassistenz 14';
      const last = picker.getByRole('radio', { name, exact: true });
      const scrollable = await picker.evaluate((node) => node.scrollHeight > node.clientHeight);
      assert.equal(scrollable, true);
      await last.scrollIntoViewIfNeeded();
      const bounds = await last.boundingBox();
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 600);
      const buddyName = last.getByText(name, { exact: true });
      assert.equal(await buddyName.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
      assert.equal(await buddyName.getAttribute('title'), name);
      await ui.capture('last-buddy-in-viewport');
      await last.click();
      await picker.getByRole('button', { name: addLabel, exact: true }).click();
      const buddyCard = group.getByRole('button', { name, exact: true });
      assert.equal(await buddyCard.getByText(name, { exact: true }).getAttribute('title'), name);
      await (await start(2)).click();
      const members = await readSubmitted();
      assert.equal(members[1].values.selectedBotKey, 'local:department-14');
      return;
    }

    if (ui.case === 'keyboard') {
      const reviewer = group.getByRole('button', { name: await role('reviewer'), exact: true });
      await reviewer.focus();
      await page.keyboard.press('Enter');
      await task.focus();
      const canvasGroup = await group.boundingBox();
      const editor = await settings.boundingBox();
      assert.ok(canvasGroup.y + canvasGroup.height <= editor.y, 'the canvas does not overlap the editor');
      await task.dispatchEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, isComposing: true });
      assert.equal(await task.isVisible(), true);
      await add.focus();
      await page.keyboard.press('Enter');
      const picker = page.getByRole('dialog', { name: addLabel, exact: true });
      await picker.getByRole('button', { name: await ui.t('orca.createWorker.addRole'), exact: true }).focus();
      await page.keyboard.press('Enter');
      const custom = picker.getByRole('textbox', { name: await ui.t('orca.createWorker.roleLabel'), exact: true });
      await custom.waitFor();
      await custom.fill('审');
      await custom.dispatchEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, isComposing: true });
      assert.equal(await custom.isVisible(), true);
      assert.equal(await custom.inputValue(), '审');
      await ui.capture('composition-dialog-open');
      await page.keyboard.press('Escape');
      await picker.waitFor({ state: 'hidden' });
      assert.equal(await dialog.isVisible(), true);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await page.locator('[data-testid="open-team-planner"]:focus').waitFor();
      return;
    }

    await selectMember('reviewer');
    await task.waitFor();
    assert.equal(await task.count(), 1);
    assert.equal(await (await start(2)).isDisabled(), true);
    assert.equal(await page.evaluate(() => window.orcaTeamView.submitted()), null);
    const message = await ui.t('orca.teamView.invalidMember');
    await dialog.getByRole('status').getByText(message, { exact: true }).waitFor();
    const developer = group.getByRole('button', { name: await role('developer'), exact: true });
    assert.equal(await developer.evaluate((node) => document.getElementById(node.getAttribute('aria-describedby'))?.textContent), message);
    await selectMember('developer');
    await pickModel('Fixture Model');
    await selectMember('reviewer');
    assert.equal(await developer.getAttribute('aria-describedby'), null);
    await (await start(2)).click();
    const members = await readSubmitted();
    assert.equal(members[1].values.model, 'fixture-model');
  },
};
