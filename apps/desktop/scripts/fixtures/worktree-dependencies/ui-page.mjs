import assert from 'node:assert/strict';

const approval = {
  state: 'needs-approval', approval: 'first', fingerprint: 'a'.repeat(64), scriptCount: 2,
  scripts: ['package.json · postinstall: node scripts/setup.mjs', 'packages/web/package.json · prepare: node build-icons.mjs'],
};

export default {
  name: 'worktree-dependencies',
  entry: './worktree-dependencies-fixture.tsx',
  viewport: { width: 760, height: 320 },
  real: 'WorktreeDependenciesBanner states, actions, details and translations',
  notCovered: 'Lockfile detection, approval storage and the install process; covered by git integration tests',
  stubs: {
    'src/renderer/contexts/WorktreeContext':
      "const worktree={path:'/Users/demo/project/.cindy-worktrees/thoughtful-turing'};export const useWorktreeForSession=()=>worktree;",
  },
  cases: {
    default: { about: 'The first request shows the command, its limits and both answers', data: { status: approval } },
    narrow: { about: 'The request stays readable at 320px', viewport: { width: 320, height: 620 }, data: { status: approval } },
    approve: { about: 'Allowing starts setup and offers cancel', data: { status: approval } },
    changed: { about: 'Changed install input asks again', data: { status: { ...approval, approval: 'changed' } } },
    running: { about: 'A running install shows its command', viewport: { width: 760, height: 160 }, data: { status: { state: 'running' } } },
    cancel: { about: 'A canceled install can be retried', viewport: { width: 760, height: 160 }, data: { status: { state: 'running' } } },
    failed: {
      about: 'A failure keeps the session usable and offers retry', viewport: { width: 760, height: 320 },
      data: { status: { state: 'failed', failure: 'exit', output: 'ERR_PNPM_OUTDATED_LOCKFILE\nCannot install with "frozen-lockfile" because pnpm-lock.yaml is not up to date with package.json' } },
    },
    'missing-manager': {
      about: 'A missing package manager is named', viewport: { width: 760, height: 160 },
      data: { status: { state: 'failed', failure: 'missing-manager' } },
    },
  },
  async check(page, ui) {
    const slot = page.getByTestId('worktree-dependencies-slot');
    const t = (key, options) => ui.t(`chat.worktreeDependencies.${key}`, options);
    const button = async (key, options) => slot.getByRole('button', { name: await t(key, options), exact: true });
    if (ui.data.status.state === 'needs-approval') {
      await (await button('approve')).waitFor();
      const text = await slot.textContent();
      assert.ok(text.includes('pnpm install --frozen-lockfile'));
      assert.ok(text.includes(await t('checkLimit')));
      assert.ok(text.includes(await t(ui.case === 'changed' ? 'changedTitle' : 'approvalTitle')));
      await (await button('showScripts', { count: 2 })).click();
      assert.ok((await slot.textContent()).includes('node scripts/setup.mjs'));
      if (ui.case !== 'approve') return;
      await (await button('approve')).click();
      await (await button('cancel')).waitFor();
      return;
    }
    if (ui.data.status.state === 'running') {
      await (await button('cancel')).waitFor();
      assert.ok((await slot.textContent()).includes('pnpm install --frozen-lockfile'));
      if (ui.case !== 'cancel') return;
      await (await button('cancel')).click();
      await (await button('retry')).waitFor();
      assert.ok((await slot.textContent()).includes(await t('cancelled')));
      return;
    }
    await (await button('retry')).waitFor();
    const text = await slot.textContent();
    assert.ok(text.includes(await t('canContinue')));
    if (ui.case === 'failed') {
      await slot.locator('button[aria-expanded]').click();
      assert.ok((await slot.textContent()).includes('ERR_PNPM_OUTDATED_LOCKFILE'));
    }
  },
};
