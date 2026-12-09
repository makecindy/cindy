import assert from 'node:assert/strict';

export default {
  name: 'orca-team-view',
  entry: './fixture.tsx',
  authRegion: 'dev',
  viewport: { width: 1320, height: 840 },
  real: 'Team canvas, role and Buddy pickers, per-member draft state, shared Worker fields, themes and translations',
  notCovered: 'Actual collaboration start, live devices and Buddy discovery, filesystem access and Worker creation',
  cases: {
    default: { about: 'Start from a role-only template, edit independent drafts, and submit their ordered values' },
    'multiple-computers': { about: 'Pin and remove an empty device without incrementing the count or submitting it' },
    'local-only': { about: 'Local members appear directly in the group without an online label' },
    many: { about: 'Device cards wrap to three per row and the recommended limit warns' },
    limit: { about: 'Reaching the hard limit disables adding another member' },
    narrow: { about: 'The template sidebar becomes a dropdown', viewport: { width: 940, height: 760 } },
    selected: { about: 'Only the selected member editor mounts, with More Settings initially open' },
    'add-member': { about: 'Add a Worker, a custom role, or a Buddy from the same picker' },
    invalid: { about: 'An invalid draft blocks submission even while its editor is unmounted' },
  },
  async ready(page) {
    await page.getByRole('button').first().waitFor();
  },
  async check(page, ui) {
    const label = await ui.t('orca.createWorker.enableCollabTitle');
    await page.getByRole('button', { name: label, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: label, exact: true });
    const settings = dialog.getByRole('complementary', { name: await ui.t('orca.teamView.memberSettings') });
    const group = dialog.getByRole('region', { name: await ui.t('orca.teamView.members'), exact: true });
    const localLabel = await ui.t('orca.createWorker.thisComputer');
    const local = group.getByRole('region', { name: localLabel, exact: true });
    const canvas = dialog.getByTestId('worker-team-canvas');
    const task = settings.locator('textarea');
    const more = settings.getByRole('button', { name: await ui.t('orca.createWorker.moreSettings'), exact: true });
    const start = async (count) => dialog.getByRole('button', { name: await ui.t('orca.teamView.start', { count }), exact: true });
    const role = (name) => ui.t('orca.createWorker.templates.' + name + '.name');
    const selectMember = async (name) => group.getByRole('button', { name: await role(name), exact: true }).click();
    const addLabel = await ui.t('orca.teamView.addMember');
    const add = local.getByRole('button', { name: addLabel, exact: true });
    const emptyPrompt = settings.getByText(await ui.t('orca.teamView.selectMember'), { exact: true });
    await emptyPrompt.waitFor();
    assert.equal(await task.count(), 0);
    await ui.capture('opened');

    if (ui.case === 'default') {
      const template = await ui.t('orca.teamView.developmentReview');
      await dialog.getByRole('button', { name: template, exact: true }).click();
      await selectMember('developer');
      await task.fill('Review the package changes.');
      await selectMember('reviewer');
      await task.waitFor();
      assert.equal(await task.count(), 1);
      assert.equal(await task.inputValue(), '');
      await group.getByRole('button', { name: await role('reviewer'), exact: true })
        .getByText('Fixture Fast', { exact: true }).waitFor();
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

    if (ui.case === 'multiple-computers') {
      const name = 'MacBook Air';
      const emptyComputer = group.getByRole('region', { name, exact: true });
      const pin = group.getByRole('button', { name: name + ' ' + await ui.t('orca.createWorker.deviceOnline'), exact: true });
      await pin.click();
      await emptyComputer.waitFor();
      await group.getByText(await ui.t('orca.teamView.computerCount', { count: 3 }), { exact: true }).waitFor();
      await ui.capture('empty-computer');
      await emptyComputer.getByRole('button', { name: await ui.t('orca.teamView.removeComputer', { name }), exact: true }).click();
      await emptyComputer.waitFor({ state: 'hidden' });
      await pin.click();
      await (await start(3)).click();
      await page.waitForFunction(() => window.orcaTeamView.submitted() !== null);
      const members = await page.evaluate(() => window.orcaTeamView.submitted());
      assert.deepEqual(members.map(({ values }) => values.executionDeviceId), [null, 'mini', 'studio']);
      return;
    }

    if (ui.case === 'local-only') {
      const members = [
        group.getByRole('button', { name: await role('developer'), exact: true }),
        group.getByRole('button', { name: await role('tester'), exact: true }),
        group.getByRole('button', { name: await role('reviewer'), exact: true }),
      ];
      const bounds = await Promise.all(members.map((member) => member.boundingBox()));
      assert.equal(new Set(bounds.map(({ y }) => y)).size, 1);
      assert.equal(new Set(bounds.map(({ x }) => x)).size, 3);
      assert.equal(await local.count(), 0);
      assert.equal(await group.getByText(await ui.t('orca.createWorker.deviceOnline'), { exact: true }).count(), 0);
      assert.equal(await group.getByText(await ui.t('orca.teamView.anotherComputer'), { exact: true }).count(), 0);
      assert.equal(await (await start(3)).isEnabled(), true);
      return;
    }

    if (ui.case === 'many') {
      const rows = await group.getByRole('region').evaluateAll((cards) => cards.map((card) => card.getBoundingClientRect().top));
      assert.equal(rows.length, 7);
      assert.deepEqual(rows.map((row) => rows.indexOf(row)), [0, 0, 0, 3, 3, 3, 6]);
      await dialog.getByRole('status').getByText(await ui.t('orca.rolePill.softLimitHint', { count: 5 }), { exact: true }).waitFor();
      assert.equal(await (await start(7)).isEnabled(), true);
      return;
    }

    if (ui.case === 'limit') {
      await dialog.getByRole('status').getByText(await ui.t('orca.teamView.hardLimit', { count: 8 }), { exact: true }).waitFor();
      assert.equal(await dialog.getByRole('button', { name: addLabel, exact: true }).count(), 0);
      assert.equal(await (await start(8)).isEnabled(), true);
      const memberRows = await local.locator('button[aria-pressed="false"]').evaluateAll((members) =>
        members.map((member) => member.getBoundingClientRect().toJSON()));
      assert.equal(memberRows.length, 2);
      assert.equal(memberRows[0].x, memberRows[1].x);
      assert.ok(memberRows[0].bottom < memberRows[1].top);
      await group.getByRole('button', { name: await ui.t('orca.teamView.removeMember', { name: (await role('developer')) + ' 1' }), exact: true }).click();
      await add.waitFor();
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

    if (ui.case === 'selected') {
      await selectMember('tester');
      await task.waitFor();
      assert.equal(await more.getAttribute('aria-expanded'), 'true');
      await ui.capture('remote-editor');
      await task.fill('Verify the release checklist.');
      await selectMember('developer');
      await task.waitFor();
      assert.equal(await task.count(), 1);
      assert.equal(await task.inputValue(), '');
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
      await custom.press('Enter');
      await group.getByRole('button', { name: 'Build engineer', exact: true }).waitFor();
      await add.click();
      await picker.getByText('日程助手', { exact: true }).click();
      await group.getByRole('button', { name: '日程助手', exact: true }).waitFor();
      await (await start(4)).click();
      await page.waitForFunction(() => window.orcaTeamView.submitted() !== null);
      const members = await page.evaluate(() => window.orcaTeamView.submitted());
      assert.equal(members[2].values.selectedRole, 'Build engineer');
      assert.equal(members[3].values.selectedBotKey, 'local:planner');
      await ui.capture('new-role-and-buddy');
      return;
    }

    await selectMember('reviewer');
    await task.waitFor();
    assert.equal(await task.count(), 1);
    assert.equal(await (await start(2)).isDisabled(), true);
    assert.equal(await page.evaluate(() => window.orcaTeamView.submitted()), null);
  },
};
