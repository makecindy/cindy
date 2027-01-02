import assert from 'node:assert/strict';

export default {
  name: 'orca-edit-existing-member-identity',
  entry: './fixture.tsx',
  viewport: { width: 1240, height: 720 },
  real: 'WorkerTeamView, existing member identity editor and WorkerListToolbar details',
  notCovered: 'Uses isolated example data without an account, network calls or real Host writes',
  cases: {
    'pending-route': { about: 'Existing member pending route names its next model in both the status and picker', viewport: { width: 480, height: 340 } },
    'pending-custom-route': { about: 'Existing member pending custom route names its route and target model', viewport: { width: 480, height: 340 } },
    'pending-source-toggle': { about: 'Disable and restore the only source of an existing member’s pending route', viewport: { width: 480, height: 340 } },
    'pending-effort': { about: 'Pending route shows the edited task effort before saving', viewport: { width: 480, height: 340 } },
    'pending-reset': { about: 'Clearing the task effort removes the previous pending override', viewport: { width: 480, height: 340 } },
    default: { about: 'Existing member selected, identity dirty, append action blocked' },
    'pending-model': { about: 'Reopening an existing worker shows the chosen model ahead of a stale runtime projection' },
    'pending-mixed-route': { about: 'Saving and reopening a mixed-model route shows its name until the next send' },
    'read-only': { about: 'Older execution host only shows member details' },
    pencil: { about: 'The detail pencil is keyboard accessible', viewport: { width: 520, height: 380 } },
  },
  async check(page, ui) {
    if (ui.case === 'pending-custom-route') {
      const runtime = page.locator('[data-existing-runtime]');
      const status = runtime.getByRole('status');
      const trigger = runtime.getByRole('button').first();
      await trigger.waitFor();
      await ui.capture('runtime');
      if (ui.role === 'after') {
        assert.match(await status.innerText(), /GPT-5\.4/i);
        assert.match(await trigger.innerText(), /QA Luna 低档路由/);
        const label = await trigger.getAttribute('aria-label');
        assert.ok(label.search(/gpt-4o/i) >= 0);
        assert.ok(label.search(/gpt-4o/i) < label.search('QA Luna 低档路由'));
      }
      return;
    }
    if (ui.case === 'pending-source-toggle') {
      const source = page.getByRole('checkbox', { name: 'Writing · Demo' });
      const runtime = page.locator('[data-existing-runtime]');
      const trigger = runtime.getByRole('button').first();
      for (const stage of ['enabled', 'disabled', 'restored']) {
        const enabled = stage !== 'disabled';
        await source.setChecked(enabled);
        const name = enabled ? 'GPT-5.4' : 'Writing';
        await runtime.getByRole('status').filter({ hasText: name }).waitFor();
        await ui.capture(stage);
        if (ui.role === 'after') {
          assert.ok((await trigger.innerText()).includes(name));
          for (const attribute of ['title', 'aria-label']) {
            const label = await trigger.getAttribute(attribute);
            assert.match(label, /gpt-4o/i);
            assert.ok(label.indexOf(name) > label.toLowerCase().indexOf('gpt-4o'));
            if (!enabled) assert.doesNotMatch(label, /GPT-5\.4/i);
          }
        }
      }
      return;
    }
    if (['pending-route', 'pending-effort', 'pending-reset'].includes(ui.case)) {
      const runtime = page.locator('[data-existing-runtime]');
      const status = runtime.getByRole('status');
      const trigger = runtime.getByRole('button').first();
      await trigger.waitFor();
      await ui.capture('runtime');
      if (ui.role === 'after') {
        assert.match(await status.innerText(), /GPT-5\.4/i);
        assert.match(await trigger.innerText(), /GPT-5\.4/i);
        const label = await trigger.getAttribute('aria-label');
        assert.match(label, /gpt-4o.*GPT-5\.4/is);
        const next = label.slice(label.search(/GPT-5\.4/i));
        assert.equal(next.includes(await ui.t('effortLevels.low')), ui.case === 'pending-route');
        assert.equal(next.includes(await ui.t('effortLevels.high')), ui.case === 'pending-effort');
      }
      return;
    }
    if (ui.case === 'pencil') {
      const pill = page.getByRole('button', { name: '开发 5', exact: true });
      await pill.hover();
      const details = page.getByRole('dialog', { name: '开发 5', exact: true });
      await details.waitFor();
      if (ui.role === 'after') {
        await details.getByRole('button', { name: await ui.t('orca.rolePill.editWorkerAria', { name: '开发 5' }) }).waitFor();
      }
      await ui.capture('comparison');
      if (ui.role === 'after') {
        await pill.focus();
        await page.keyboard.press('Tab');
        const edit = details.getByRole('button', { name: await ui.t('orca.rolePill.editWorkerAria', { name: '开发 5' }) });
        assert.ok(await edit.evaluate(el => el === document.activeElement));
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), await ui.t('orca.rolePill.copyIdentifier'));
        await page.keyboard.press('Shift+Tab');
        assert.ok(await edit.evaluate(el => el === document.activeElement));
        await page.keyboard.press('Enter');
        await page.getByRole('dialog', { name: await ui.t('orca.editWorker.title') }).waitFor();
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => document.activeElement?.hasAttribute('data-worker-tab'));
        assert.equal(await pill.getAttribute('aria-expanded'), 'false');

        await pill.hover();
        await edit.click();
        const dialog = page.getByRole('dialog', { name: await ui.t('orca.editWorker.title') });
        await dialog.getByRole('button', { name: await ui.t('orca.editWorker.closeAria') }).click();
        await page.locator('.modal-scrim').waitFor({ state: 'detached' });
        await page.waitForFunction(() => document.activeElement?.hasAttribute('data-worker-tab'));
        assert.equal(await dialog.count(), 0);
        assert.equal(await pill.getAttribute('aria-expanded'), 'false');
      }
      return;
    }

    const target = page.getByRole('group', { name: ui.case === 'read-only' ? '审查' : '开发 5', exact: true });
    await target.waitFor();
    if (ui.case === 'pending-mixed-route') {
      const runtime = page.locator('[data-existing-runtime]');
      const trigger = runtime.getByRole('button').first();
      const status = runtime.getByRole('status').filter({ hasText: ' · ' });
      await target.click();
      await trigger.click();
      await page.getByText('Writing', { exact: true }).click();
      await page.getByRole('button', { name: await ui.t('orca.teamView.existingEdit.saveChanges') }).click();
      for (const stage of ['saved', 'reopened']) {
        if (stage === 'reopened') {
          await page.locator('button[data-team-member-id="pending"]').click();
          await runtime.waitFor({ state: 'detached' });
          await target.click();
        }
        await status.waitFor();
        await trigger.filter({ hasText: 'Writing' }).waitFor();
        await ui.capture(stage);
        if (ui.role === 'after') {
          assert.match(await status.innerText(), / · Writing$/);
          assert.match(await trigger.getAttribute('aria-label'), /nova-3-pro.*Writing/is);
          assert.match(await target.innerText(), /nova-3-pro/i);
        }
      }
      return;
    }
    if (ui.case === 'pending-model') {
      const runtime = page.locator('[data-existing-runtime]');
      await target.click();
      await runtime.getByRole('status').waitFor();
      await page.locator('button[data-team-member-id="pending"]').click();
      await runtime.waitFor({ state: 'detached' });
      await target.click();
      await runtime.getByRole('status').waitFor();
      if (ui.role === 'after') {
        await runtime.getByRole('button').filter({ hasText: 'Nova 4' }).waitFor();
        assert.match(await runtime.getByRole('status').innerText(), /Nova 4/);
      }
      await ui.capture('comparison');
      return;
    }
    if (ui.role === 'after') {
      await target.getByRole('button', { name: ui.case === 'read-only' ? '审查' : '开发 5', exact: true }).click();
      const archive = await target.locator('.lucide-archive').boundingBox();
      const alreadyOnTeam = await target.locator('.lucide-user-check').boundingBox();
      assert.ok(Math.abs(archive.x + archive.width / 2 - alreadyOnTeam.x - alreadyOnTeam.width / 2) <= 0.5);
      if (ui.case === 'read-only') {
        await page.getByText(await ui.t('orca.teamView.existingEdit.leadReadOnly'), { exact: true }).waitFor();
        const done = page.getByRole('button', { name: await ui.t('orca.teamProgress.done'), exact: true });
        assert.ok(await done.isEnabled());
        assert.equal(await done.locator('xpath=ancestor::footer').getByText(await ui.t('orca.teamView.waitForLead'), { exact: true }).count(), 0);
      } else {
        await page.getByRole('textbox', { name: await ui.t('orca.editWorker.labelLabel') }).fill('developer-layout');
        assert.ok(await page.getByRole('button', { name: await ui.t('orca.teamView.appendMembers', { count: 1 }), exact: true }).isDisabled());
      }
    }
    await ui.capture('comparison');
  },
};
