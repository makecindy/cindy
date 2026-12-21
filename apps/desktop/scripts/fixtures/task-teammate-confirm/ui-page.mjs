export default {
  name: 'task-teammate-confirm',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 360 },
  real: 'PermissionPrompt, task action confirmation text, themes and translations',
  notCovered: 'Host authorization and task ownership changes',
  cases: { default: { about: 'Task assignment confirmation and history access disclosure' } },
  async check(page, ui) {
    await page.getByText(await ui.t('taskActionConfirmation.teammateHistoryAccess'), { exact: false }).waitFor();
    await ui.capture('confirmation');
  },
};
