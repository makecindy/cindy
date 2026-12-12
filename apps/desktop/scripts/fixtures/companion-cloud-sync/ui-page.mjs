export default {
  name: 'companion-cloud-sync', entry: './fixture.tsx', viewport: { width: 448, height: 360 },
  real: 'BotCloudSyncRow (cloud sync switch, its hint, the later clear action and the three confirm dialogs), standard Switch and ConfirmDialog',
  notCovered: 'Main-process sync, the cloud identity and clearing; covered by companion-cloud/__tests__/localOnly.test.ts and the isolated Desktop',
  cases: {
    default: { about: 'Sync on, under the main computer row' },
    'confirm-off': { about: 'Turning off asks first; clearing the cloud is unchecked by default' },
    'confirm-on': { about: 'Turning back on says only new conversation syncs' },
    off: { about: 'Kept on this computer only, with the later clear action' },
    clearing: { about: 'Clearing what the cloud kept is in progress; the switch waits' },
    cleared: { about: 'The cloud copy has been deleted' },
  },
  async check(page, ui) {
    if (ui.case === 'confirm-off' || ui.case === 'confirm-on') {
      await page.getByRole('switch').click();
      await page.getByRole('alertdialog').waitFor();
      await ui.capture('dialog');
    }
  },
};
