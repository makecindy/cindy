// The real Desktop controls consume the same read-only settings block shape as the Host fixture.
export default {
  name: 'companion-project-automations',
  entry: './companion-project-automations-fixture.tsx',
  viewport: { width: 720, height: 480 },
  real: 'BotHomeComputerSetting, ConfirmDialog, RemoteBotSettings, remote resource parser, themes and translations',
  notCovered: 'The device and plan responses are synthetic. Host import, execution, and hand-back are checked separately against SQLite and Device Link.',
  cases: {
    default: { about: 'Confirm moving the buddy to Cloud Cindy' },
    'no-plans': { about: 'Confirm moving a buddy without project automations' },
    plans: { about: 'Read project plans and an unsupported route on Cloud Cindy' },
  },
  async check(page, ui) {
    const notificationNote = await ui.t('bots.cloud.projectDesktopNotificationUnavailable');
    if (ui.case !== 'plans') {
      await page.getByTestId('bot-home-computer-row').click();
      await page.getByRole('menuitem', { name: await ui.t('bots.cloud.switchTo', { device: 'Cloud Cindy' }) }).click();
      const confirm = page.getByRole('alertdialog');
      await confirm.getByText(await ui.t('bots.cloud.switchDescription', { name: 'Mia', device: 'Cloud Cindy' })).waitFor();
      const note = confirm.getByText(notificationNote, { exact: true });
      if (ui.case === 'default' && ui.role !== 'before') await note.waitFor();
      if (ui.case === 'no-plans' && ui.role !== 'before') await note.waitFor({ state: 'hidden' });
      return;
    }
    await page.getByRole('button', { name: await ui.t('bots.cloud.projectSchedules.title') }).click();
    await page.getByRole('heading', { name: await ui.t('bots.cloud.projectSchedules.title') }).waitFor();
    await page.getByText(await ui.t('logic.errors.scheduleRemoteAgentLocationUnsupported'), { exact: false }).waitFor();
    await page.getByText(notificationNote, { exact: false }).waitFor();
  },
};
