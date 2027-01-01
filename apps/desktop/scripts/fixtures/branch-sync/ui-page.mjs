import assert from 'node:assert/strict';

export default {
  name: 'branch-sync',
  entry: './branch-sync-fixture.tsx',
  viewport: { width: 520, height: 640 },
  real: 'BranchWorktreeChip single capsule, BranchWorkspaceSubpanes, useBranchSync, useWorkspaceClutter, grouped combobox, tooltip, themes and locale strings',
  notCovered:
    'Git processes, device-link transport and native task creation; covered by unit and Git integration tests',
  cases: {
    default: {
      about: 'Single capsule beside project pill, behind remote sync card, remote group and successful fetch',
    },
    worker: { about: 'Compact Worker branch-only capsule', viewport: { width: 420, height: 480 } },
    'on-demand': {
      about: 'Switch between on-demand, immediate and main workspace for a slow project',
    },
    unchecked: {
      about: 'Unchecked worktree switch inside popover with remote selection and sync',
    },
    ahead: { about: 'Checked worktree source retains unpushed commits after refresh' },
    conflict: { about: 'Blocked conflict status stays explained inside popover' },
    diverged: { about: 'Diverged branch with dirty edits explains why auto-sync paused' },
    'diverged-rebase': {
      about: 'Clean conflict-free diverged branch enables zero-token one-click rebase sync',
    },
    'diverged-conflict': {
      about: 'Conflicting diverged branch shows conflict files and one-click Agent handoff',
    },
    guide: {
      about: 'Inline 30-second visual guide for branches and worktrees',
    },
    'cleanup-branches': { about: '20 local branches and no linked worktrees, from the reminder to direct cleanup' },
    'cleanup-retry': { about: 'A refused scan can be retried without reopening the direct cleanup pane' },
    'cleanup-urgent': {
      about: 'L2 severe clutter red dot on capsule, AI cleanup confirmation pane, and 7-day snooze',
    },
    'cleanup-partial': { about: 'One progress label and a count badge for a partial worktree scan' },
    'cleanup-unmeasured': { about: 'A registry with no measured worktrees shows zero progress' },
    'existing-worktree': {
      about: 'Existing worktree capsule and popover active banner with return-to-main action',
    },
    'oneoff-worktree': {
      about: 'One-off dashed worktree capsule and popover cancel/promote actions',
    },
    'old-host': { about: 'Old controlled host hides sync header and remote group' },
  },
  async check(page, ui) {
    const trigger = page.getByRole('button', {
      name: await ui.t('newChat.branchChip.label'),
      exact: true,
    });
    await trigger.waitFor();
    await ui.capture('capsule');

    if (ui.case === 'on-demand') {
      await trigger.click();
      const lazy = page.getByTestId('worktree-on-demand');
      const eager = page.getByTestId('worktree-immediate');
      await lazy.waitFor();
      assert.equal(await lazy.getAttribute('aria-checked'), 'true');
      await ui.capture('on-demand');
      await eager.click();
      assert.equal(await eager.getAttribute('aria-checked'), 'true');
      await ui.capture('immediate');
      await page.getByTestId('create-agent-worktree-chip').click();
      await lazy.waitFor({ state: 'hidden' });
      await ui.capture('main');
      await page.getByTestId('create-agent-worktree-chip').click();
      await lazy.click();
      assert.equal(await lazy.getAttribute('aria-checked'), 'true');
      return;
    }

    if (ui.case === 'cleanup-retry') {
      await trigger.click();
      await page.getByTestId('workspace-cleanup-entry').click();
      const pane = page.getByTestId('workspace-cleanup-pane');
      await pane.getByText(await ui.t('ccAgent.worktreeStorage.shortUnavailable'), { exact: true }).waitFor();
      assert.equal(await pane.getByTestId('run-direct-cleanup-btn').count(), 0);
      await ui.capture('scan-unavailable');
      await pane.getByRole('button', { name: await ui.t('settings.worktreeStorage.rescan'), exact: true }).click();
      await pane.getByText(await ui.t('newChat.workspaceCleanup.noSafeItems'), { exact: true }).waitFor();
      assert.equal(await pane.getByTestId('run-direct-cleanup-btn').isDisabled(), true);
      await ui.capture('scan-empty');
      return;
    }

    if (ui.case === 'cleanup-branches') {
      await page.getByTestId('workspace-clutter-red-dot').waitFor();
      await trigger.click();
      const entry = page.getByTestId('workspace-cleanup-entry');
      await entry.waitFor();
      await ui.capture('branch-reminder');
      await entry.click();
      await page.getByText(await ui.t('newChat.workspaceCleanup.tabDirect'), { exact: true }).click();
      const action = page.getByTestId('run-direct-cleanup-btn');
      await action.waitFor();
      assert.equal(await action.isDisabled(), true);
      await ui.capture('direct-empty');
      return;
    }

    if (ui.case === 'cleanup-partial') {
      await trigger.click();
      const entry = page.getByTestId('workspace-cleanup-entry');
      await entry.waitFor();
      const progress = await ui.t('ccAgent.worktreeStorage.measurementProgress', { measured: 3, total: 4 });
      assert.equal((await entry.innerText()).split(progress).length, 2);
      await entry.getByText(await ui.t('newChat.workspaceCleanup.statCount', { count: 4 }), { exact: true }).waitFor();
      await ui.capture('cleanup-entry');
      return;
    }

    if (ui.case === 'cleanup-unmeasured') {
      await trigger.click();
      const entry = page.getByTestId('workspace-cleanup-entry');
      await entry.getByText(await ui.t('ccAgent.worktreeStorage.notChecked'), { exact: true }).waitFor();
      await entry.getByText('0/4', { exact: true }).waitFor();
      await ui.capture('cleanup-entry');
      return;
    }

    if (ui.case === 'cleanup-urgent') {
      await page.getByTestId('workspace-clutter-red-dot').waitFor();
      await trigger.click();
      await page.getByTestId('workspace-cleanup-entry').waitFor();
      await ui.capture('cleanup-entry');
      await page.getByTestId('workspace-cleanup-entry').click();
      await page.getByTestId('workspace-cleanup-pane').waitFor();
      await ui.capture('cleanup-pane');
      await page.getByTestId('snooze-cleanup-red-dot-btn').click();
      await page.getByTestId('workspace-clutter-red-dot').waitFor({ state: 'hidden' });
      await page.getByTestId('workspace-cleanup-entry').click();
      await page.getByTestId('start-ai-cleanup-btn').click();
      await page.getByTestId('cleanup-handoff').waitFor();
      return;
    }

    if (ui.case === 'existing-worktree') {
      assert.equal(await trigger.getAttribute('data-worktree-mode'), 'existing');
      assert.equal(await page.getByTestId('create-agent-worktree-exit').count(), 0);
      await trigger.click();
      await page.getByTestId('worktree-existing-active-banner').waitFor();
      await ui.capture('existing-popover');
      await page.getByTestId('worktree-return-to-main-btn').click();
      assert.equal(await trigger.getAttribute('data-worktree-mode'), 'main');
      await page.getByTestId('worktree-existing-active-banner').waitFor({ state: 'hidden' });
      await ui.capture('returned-main');
      return;
    }

    if (ui.case === 'oneoff-worktree') {
      assert.equal(await trigger.getAttribute('data-worktree-mode'), 'oneoff');
      assert.equal(await page.getByTestId('create-agent-worktree-exit').count(), 0);
      await trigger.click();
      await page.getByTestId('worktree-cancel-oneoff-btn').waitFor();
      await ui.capture('oneoff-popover');
      await page.getByTestId('worktree-cancel-oneoff-btn').click();
      assert.equal(await trigger.getAttribute('data-worktree-mode'), 'main');
      return;
    }

    if (ui.case === 'guide') {
      await trigger.click();
      await page.getByTestId('workspace-guide-footer-btn').click();
      await page.getByTestId('workspace-guide-pane').waitFor();
      await ui.capture('guide-pane');
      await page.keyboard.press('Escape');
      await page.getByTestId('workspace-guide-pane').waitFor({ state: 'hidden' });
      return;
    }

    await trigger.click();
    await page.getByRole('combobox').waitFor();

    if (ui.case === 'diverged-rebase') {
      const rebaseBtn = page.getByRole('button', {
        name: await ui.t('newChat.branchSync.rebaseNow'),
        exact: true,
      });
      await rebaseBtn.waitFor();
      assert.equal(await rebaseBtn.isDisabled(), false);
      await ui.capture('rebase-popover');
      await rebaseBtn.click();
      await page
        .getByTestId('workspace-sync-header-btn')
        .and(page.locator(`[aria-label="${await ui.t('newChat.branchSync.rebased', { count: 3 })}"]`))
        .waitFor();
      await ui.capture('rebased');
      return;
    }

    if (ui.case === 'diverged-conflict') {
      const resolveBtn = page.getByRole('button', {
        name: await ui.t('newChat.branchSync.askAgentResolve'),
        exact: true,
      });
      await resolveBtn.waitFor();
      await page
        .getByRole('button', { name: await ui.t('newChat.workspaceCapsule.filesAndDetails') })
        .click();
      await ui.capture('conflict-popover');
      await resolveBtn.click();
      await page.getByTestId('resolved-handoff').waitFor();
      return;
    }

    if (ui.case === 'conflict' || ui.case === 'diverged') {
      const headerSync = page.getByTestId('workspace-sync-header-btn');
      assert.equal(await headerSync.isDisabled(), true);
      await ui.capture('blocked-popover');
    }

    const remote = page.getByRole('group', {
      name: await ui.t('newChat.branchSync.remoteGroup'),
      exact: true,
    });
    assert.equal(await remote.count(), ui.case === 'old-host' ? 0 : 1);
    await ui.capture('branches');

    if (ui.case === 'unchecked') {
      const headerSync = page.getByTestId('workspace-sync-header-btn');
      await headerSync.waitFor();
      assert.equal(await headerSync.isDisabled(), false);
    }

    if (ui.case === 'ahead') {
      await page.getByTestId('workspace-sync-header-btn').click();
      await page
        .getByTestId('workspace-sync-header-btn')
        .and(page.locator(`[aria-label="${await ui.t('newChat.branchSync.keptAhead', { count: 1 })}"]`))
        .waitFor();
      await ui.capture('kept-ahead');
    }

    if (ui.case === 'default' || ui.case === 'worker') {
      await page.getByRole('combobox').fill('origin/main');
      assert.equal(await page.getByRole('option').count(), 2);
      await page.keyboard.press('Enter');
      assert.match(await page.getByTestId('create-agent-branch-name').innerText(), /origin\/main/);
      await trigger.click();
      await page.getByTestId('workspace-sync-header-btn').click();
      await page
        .getByTestId('workspace-sync-header-btn')
        .and(
          page.locator(
            `[aria-label="${await ui.t('newChat.branchSync.updated', {
              count: ui.case === 'worker' ? 1 : 3,
            })}"]`,
          ),
        )
        .waitFor();
      await ui.capture('updated');
    }
  },
};
