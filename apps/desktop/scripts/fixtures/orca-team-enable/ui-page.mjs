import assert from 'node:assert/strict';

export default {
  name: 'orca-team-enable',
  entry: '../collab-start/fixture.tsx',
  authRegion: 'dev',
  orcaTeamMode: true,
  viewport: { width: 1320, height: 840 },
  real: 'Start Collaboration dialog, internal team switch, per-member editor, team queue, progress dialog, and local chat summary',
  notCovered: 'Actual Host writes, live devices, native folders, worktrees, and cross-computer creation',
  cases: {
    default: { about: 'Open the team planner, switch modes without losing the draft, then let progress continue in the background' },
    partial: { about: 'Show a partial result and retry only the failed member from the chat card' },
  },
  async ready(page) {
    await page.getByRole('button', { name: 'Reopen', exact: true }).waitFor();
  },
  async check(page, ui) {
    const open = page.getByRole('button', { name: 'Reopen', exact: true });
    const single = page.getByRole('radio', { name: await ui.t('orca.teamMode.single'), exact: true });
    const team = page.getByRole('radio', { name: await ui.t('orca.teamMode.team'), exact: true });
    await open.click();
    await team.hover();
    await page.getByTestId('orca-team-new-dot').waitFor();
    await ui.capture('entry');
    await team.click();
    await page.getByTestId('orca-team-new-dot').waitFor({ state: 'detached' });
    await page.getByRole('button', { name: await ui.t('orca.teamView.developmentReview'), exact: true }).click();
    await single.click();
    await team.click();
    await page.getByRole('button', { name: await ui.t('orca.createWorker.templates.developer.name'), exact: true }).click();
    await page.getByRole('textbox', { name: await ui.t('orca.createWorker.initialTaskLabel') }).waitFor();
    await ui.capture('planner');
    await page.getByRole('button', { name: await ui.t('orca.teamView.start', { count: 2 }), exact: true }).click();
    const progress = page.getByRole('dialog', { name: await ui.t('orca.teamProgress.title'), exact: true });
    await progress.getByText(await ui.t('orca.teamProgress.status.creating'), { exact: true }).waitFor();
    await ui.capture('creating');
    await progress.getByRole('button', { name: await ui.t('orca.teamProgress.background'), exact: true }).click();
    await progress.waitFor({ state: 'hidden' });
    await page.getByRole('region', { name: await ui.t('orca.teamChatCard.creating'), exact: true }).waitFor();
    await ui.capture('chat-progress');
    await page.evaluate(() => globalThis.collabStart.releaseTeamFirst());
    const partial = page.getByRole('region', { name: await ui.t('orca.teamChatCard.partial'), exact: true });
    const finished = page.getByRole('region', { name: await ui.t('orca.teamChatCard.finished'), exact: true });
    if (ui.case === 'partial') {
      await partial.waitFor();
      await ui.capture('chat-partial');
      await partial.getByRole('button', { name: await ui.t('orca.teamChatCard.retryFailed'), exact: true }).click();
    }
    await finished.waitFor();
    await ui.capture('chat-summary');
    await finished.getByRole('button', { name: await ui.t('orca.teamChatCard.viewProgress'), exact: true }).click();
    await progress.getByRole('button', { name: await ui.t('orca.teamProgress.done'), exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => globalThis.collabStart.teamMembers()), ['developer', 'reviewer']);
    await ui.capture('finished');
  },
};
