import assert from 'node:assert/strict';

export async function checkWorkerRoleNames(page, ui, teamMode) {
  assert.equal(await page.locator('[data-fixture-team-mode]').getAttribute('data-fixture-team-mode'), String(teamMode));
  const sidebar = page.getByTestId('fixture-collaboration-sidebar');
  const developer = await ui.t('orca.createWorker.templates.developer.name');
  const displayName = ui.role === 'before' ? 'developer' : `${developer} 2`;
  const archiveName = ui.role === 'before' ? 'developer #developer-2' : displayName;
  await sidebar.getByRole('button', { name: '调研', exact: true }).waitFor();
  await sidebar.getByRole('button', { name: displayName, exact: true }).hover();
  const details = page.getByRole('dialog', { name: displayName, exact: true });
  await details.getByText('#developer-2', { exact: true }).waitFor();
  await ui.capture('worker-identifier');

  await sidebar.getByRole('button', {
    name: await ui.t('orca.rolePill.archiveWorkerAria', { name: archiveName }),
    exact: true,
  }).click();
  const confirmation = page.getByRole('alertdialog', {
    name: await ui.t('newChat.collaboration.archiveWorkerConfirmTitleName', { name: archiveName }),
    exact: true,
  });
  await confirmation.getByText(await ui.t('orca.rolePill.archiveRemoteWorkerConfirmDesc', { device: 'Mac Studio' })).waitFor();
  await ui.capture('archive-confirmation');
}
