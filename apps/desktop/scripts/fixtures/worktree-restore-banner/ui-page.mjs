import assert from 'node:assert/strict';

export default {
  name: 'worktree-restore-banner',
  entry: './worktree-restore-banner-fixture.tsx',
  viewport: { width: 720, height: 220 },
  real: 'Worktree restore and read-only recovery notices, actions, failure copy and translations',
  notCovered: 'Main-side send-time rebuild, git operations, device-link transport and attention dots; covered by targeted unit and git integration tests',
  stubs: {
    'src/renderer/contexts/WorktreeContext': `export const useRefreshWorktreeForSession=()=>async()=>{};
      export const useWorktreeForSession=()=>({pendingCommit:'a'.repeat(40),name:'demo',branch:'cindy/demo',
        generation:'example',recoveryKey:'recovered-project-example'});`,
    'src/renderer/hooks/usePendingAlertAttention': 'export const refreshPendingAlerts=async()=>{};',
  },
  cases: {
    default: { about: 'A failed automatic rebuild explains why and offers retry', data: { autoRestoreFailed: true } },
    recovered: { about: 'Keep reading or create the isolated worktree now', data: { recovered: true } },
    'recovered-narrow': { about: 'Recovery actions wrap at 320px', viewport: { width: 320, height: 220 }, data: { recovered: true } },
    'checkout-failed': { about: 'A failed checkout stays read-only and can be retried', data: { recovered: true, fail: true } },
    narrow: { about: 'Failure copy and retry stay legible at 320px', viewport: { width: 320, height: 260 }, data: { autoRestoreFailed: true } },
    'reference-check': { about: 'A manual retry explains the reference check and keeps the restore action available',
      data: { manualFailure: 'references-unverified' } },
    'auto-reference-check': { about: 'A send-time reference check explains why recovery paused',
      data: { autoRestoreFailed: true, autoRestoreFailureReason: 'references-unverified' } },
    'auto-in-use': { about: 'A send-time restore refused because another session uses the worktree says so',
      data: { autoRestoreFailed: true, autoRestoreFailureReason: 'in-use' } },
    'auto-state-changed': { about: 'A send-time restore refused because the folder changed says it was left untouched',
      data: { autoRestoreFailed: true, autoRestoreFailureReason: 'state-changed' } },
    rebuildable: { about: 'A recycled worktree that sending can rebuild shows nothing', data: { autoRestoreFailed: false } },
    'older-host': { about: 'A host without the field keeps the original recycled prompt', data: {} },
  },
  async check(page, ui) {
    const slot = page.getByTestId('worktree-restore-banner-slot');
    if (ui.data.recovered) {
      const create = slot.getByRole('button', { name: await ui.t('chat.recoveredWorktree.create'), exact: true });
      await create.waitFor();
      assert.ok(await slot.getByRole('button', { name: await ui.t('chat.recoveredWorktree.dismiss'), exact: true }).isVisible());
      if (ui.data.fail) await create.click();
      await slot.getByText(await ui.t(ui.data.fail ? 'chat.recoveredWorktree.failed' : 'chat.recoveredWorktree.notice')).waitFor();
      assert.ok(await create.isEnabled());
      return;
    }
    const restore = await ui.t('chat.worktreeRestoreBanner.restoreAction');
    if (ui.case === 'rebuildable') {
      await page.waitForTimeout(200);
      assert.equal((await slot.textContent()).trim(), '');
      return;
    }
    await slot.getByRole('button', { name: restore, exact: true }).waitFor();
    if (ui.data.manualFailure) {
      await slot.getByRole('button', { name: restore, exact: true }).click();
      const alert = page.locator('[data-toast-id]');
      await alert.waitFor();
      assert.ok((await alert.innerText()).includes(await ui.t('chat.worktreeRestoreBanner.failures.referencesUnverified')));
      assert.ok(await slot.getByRole('button', { name: restore, exact: true }).isEnabled());
      return;
    }
    const text = await slot.textContent();
    if (ui.data.autoRestoreFailed) {
      const failureKeys = {
        'references-unverified': 'referencesUnverified', 'in-use': 'inUse', 'state-changed': 'stateChanged',
      };
      const failure = failureKeys[ui.data.autoRestoreFailureReason] ?? 'gitError';
      assert.ok(text.includes(await ui.t(`chat.worktreeRestoreBanner.failures.${failure}`)));
    } else {
      assert.ok(text.includes(await ui.t('chat.worktreeRestoreBanner.text', { name: 'thoughtful-turing' })));
    }
  },
};
