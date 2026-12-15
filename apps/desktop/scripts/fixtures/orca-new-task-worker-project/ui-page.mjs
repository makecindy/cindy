import assert from 'node:assert/strict';

export default {
  name: 'orca-new-task-worker-project',
  entry: '../collab-start/fixture.tsx',
  authRegion: 'dev',
  orcaTeamMode: true,
  viewport: { width: 1320, height: 840 },
  real: 'New task team editor, local project and worktree selection, remote project picker and folder dialog',
  notCovered: 'Actual disk and device access; this fixture supplies directory and capability results',
  cases: { default: { about: 'Follow the Lead or choose a local worktree and a remote directory' } },

  async ready(page) {
    await page.getByRole('radio').first().waitFor();
  },
  async check(page, ui) {
    const button = (name) => page.getByRole('button', { name, exact: true });
    await page.getByRole('radio', { name: await ui.t('orca.teamMode.team'), exact: true }).click();
    await button(await ui.t('orca.teamView.developmentReview')).click();
    await page.getByRole('button', { name: await ui.t('orca.createWorker.templates.developer.name'), exact: true }).click();
    const project = button(await ui.t('orca.workerProject.label'));
    const worktree = page.getByRole('checkbox', { name: await ui.t('orca.workerProject.newWorktree'), exact: true });
    const branchPicker = button(await ui.t('newChat.branchChip.label'));
    await project.getByText(await ui.t('orca.workerProject.current'), { exact: true }).waitFor();
    const sharedProject = await ui.t('orca.workerProject.shared', { project: 'cindy (lead)', branch: 'lead-preview' });
    assert.equal(await page.getByText(sharedProject, { exact: true }).getAttribute('title'), '/projects/cindy/.cindy-worktrees/lead');
    await worktree.waitFor();
    await ui.capture('follow-lead');
    await project.click();
    await page.getByRole('button', { name: /design-system/ }).click();
    await project.getByText('design-system', { exact: true }).waitFor();
    assert.equal(await branchPicker.count(), 0);
    await worktree.check();
    await branchPicker.click();
    await page.getByRole('option', { name: 'feature-worker', exact: true }).click();
    const card = page.getByTestId('worker-team-canvas').getByRole('button', { name: await ui.t('orca.createWorker.templates.developer.name'), exact: true });
    await card.getByText('design-system', { exact: true }).waitFor();
    await card.getByText('· feature-worker', { exact: true }).waitFor();
    await ui.capture('local-project-worktree');
    await page.getByRole('button', { name: await ui.t('orca.createWorker.templates.reviewer.name'), exact: true }).click();
    await page.getByRole('combobox', { name: await ui.t('orca.createWorker.executionDeviceLabel'), exact: true }).click();
    await page.getByRole('option', { name: /Mac Studio/ }).click();
    const remoteProject = page.getByTestId('worker-execution-device');
    await remoteProject.getByRole('button', { name: await ui.t('orca.workerProject.label'), exact: true }).click();
    await button(await ui.t('newChat.folderPicker.browseProjectFolder')).click();
    const remoteDialog = page.getByRole('dialog').last();
    await remoteDialog.getByRole('button', { name: /graphics/ }).click();
    await remoteDialog.getByRole('button', { name: await ui.t('newChat.folderPicker.selectFolder'), exact: true }).click();
    await remoteProject.getByText('graphics', { exact: true }).waitFor();
    await ui.capture('remote-directory');
    await button(await ui.t('orca.newTaskTeam.writeToLead')).click();
    const forms = await page.evaluate(() => globalThis.collabStart.submittedTeam().map(member => member.form));
    assert.equal(forms[0].workingDir, '/projects/design-system');
    assert.equal(forms[0].worktree.sourceBranch, 'feature-worker');
    assert.equal(forms[1].executionDeviceId, 'studio');
    assert.equal(forms[1].workingDir, '/srv/projects/graphics');
  },
};
