import assert from 'node:assert/strict';
export default {
  name: 'task-move',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 720 },
  real: 'Continue-on-another-computer dialog, the source task banner states and the move dividers',
  notCovered: 'Actual device transport, packing and the target computer. Uses fixture devices and move states.',
  stubs: {
    'src/renderer/features/bots/useRemoteBots': 'export const useRemoteBots = () => [];',
    'src/renderer/features/bots/BotCollaborationCard': 'export const BotTaskCard = () => null; export const BotSessionTaskCard = () => null; export const BotSessionTaskMessageTrace = () => null;',
    'src/renderer/features/learn/LearnStatusCard': 'export const LearnStatusCard = () => null;',
  },
  cases: {
    default: { about: 'Dialog for a running task: one computer can take it, the others say why not, bindings listed' },
    idle: { about: 'Dialog for an idle task: no wait/stop choice', data: { running: false } },
    banners: { about: 'Waiting, moving with progress, moved with paused bindings, failed with size detail, and both dividers', data: { view: 'banners' } },
    narrow: { about: 'Banners and dividers at 320px', data: { view: 'banners' }, viewport: { width: 320, height: 900 } },
    'narrow-dialog': { about: 'Dialog at 320px', viewport: { width: 320, height: 720 } },
  },
  async ready(page) {
    // Banners settle on the failed one last; the dialog once a computer is chosen.
    await page.locator('[data-task-move-banner="failed"], [role="radio"][aria-checked="true"]').first().waitFor();
  },
  async check(page, ui) {
    if (ui.data.view === 'banners') {
      for (const kind of ['waiting', 'moving', 'moved', 'failed'])
        assert.equal(await page.locator(`[data-task-move-banner="${kind}"]`).count(), 1, kind);
      assert.equal(await page.getByRole('progressbar').getAttribute('aria-valuenow'), '42');
      assert.equal(await page.getByRole('separator').count(), 2);
      return;
    }
    const dialog = page.getByRole('dialog');
    const offline = await ui.t('taskMove.dialog.unavailable.offline');
    await dialog.getByText(offline, { exact: true }).waitFor();
    assert.equal(await dialog.getByRole('radio', { name: /iPhone/ }).count(), 0);
    const wait = await ui.t('taskMove.dialog.whenRunning.wait');
    assert.equal(await dialog.getByRole('radio', { name: wait }).count(), ui.data.running === false ? 0 : 1);
    await dialog.getByText(await ui.t('taskMove.bindings.scheduleNamed', { name: 'Nightly' }), { exact: true }).waitFor();
    const start = dialog.getByRole('button', { name: await ui.t('taskMove.dialog.start', { name: 'Studio' }) });
    assert.equal(await start.isEnabled(), true);
  },
};
