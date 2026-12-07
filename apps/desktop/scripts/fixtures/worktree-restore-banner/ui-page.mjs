import assert from 'node:assert/strict';

export default {
  name: 'worktree-restore-banner',
  entry: './worktree-restore-banner-fixture.tsx',
  viewport: { width: 720, height: 220 },
  real: 'WorktreeRestoreBanner status handling, failure copy, restore action and translations',
  notCovered: 'Main-side send-time rebuild, git operations, device-link transport and attention dots; covered by targeted unit and git integration tests',
  stubs: {
    'src/renderer/contexts/WorktreeContext': 'export const useRefreshWorktreeForSession=()=>async()=>{};',
    'src/renderer/hooks/usePendingAlertAttention': 'export const refreshPendingAlerts=async()=>{};',
  },
  cases: {
    default: { about: 'A failed automatic rebuild explains why and offers retry', data: { autoRestoreFailed: true } },
    narrow: { about: 'Failure copy and retry stay legible at 320px', viewport: { width: 320, height: 260 }, data: { autoRestoreFailed: true } },
    rebuildable: { about: 'A recycled worktree that sending can rebuild shows nothing', data: { autoRestoreFailed: false } },
    'older-host': { about: 'A host without the field keeps the original recycled prompt', data: {} },
  },
  async check(page, ui) {
    const slot = page.getByTestId('worktree-restore-banner-slot');
    const restore = await ui.t('chat.worktreeRestoreBanner.restoreAction');
    if (ui.case === 'rebuildable') {
      await page.waitForTimeout(200);
      assert.equal((await slot.textContent()).trim(), '');
      return;
    }
    await slot.getByRole('button', { name: restore, exact: true }).waitFor();
    const text = await slot.textContent();
    if (ui.data.autoRestoreFailed) {
      assert.ok(text.includes(await ui.t('chat.worktreeRestoreBanner.failures.gitError')));
    } else {
      assert.ok(text.includes(await ui.t('chat.worktreeRestoreBanner.text', { name: 'thoughtful-turing' })));
    }
  },
};
