import assert from 'node:assert/strict';

export default {
  name: 'recent-outputs',
  entry: './fixture.tsx',
  viewport: { width: 960, height: 720 },
  real: 'RecentOutputsPage, file rows, file menu, search field, day groups and theme tokens',
  notCovered: 'Reading the task database and disk (recentOutputsCore.test.ts) and the jump inside a task',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({ dataOwnerId: "fixture-owner", isAuthenticated: true });',
    },
    'src/renderer/hooks/useSessionRunningStatus': {
      partial: 'const runningSessionIds = new Set(); export const useSessionRunningStatus = () => ({ runningSessionIds });',
    },
  },
  cases: {
    default: { about: 'Files from several tasks grouped by day, one of them moved or deleted' },
    menu: { about: 'The actions behind the button at the end of a row' },
    search: { about: 'A search that matches nothing' },
    empty: { about: 'No task has made a file yet' },
    failed: { about: 'The list could not be read' },
    'looking-back': { about: 'Newer files are usable while older history is still being read' },
    narrow: { about: 'Long names and task titles in a narrow window', viewport: { width: 420, height: 720 } },
  },
  async check(page, ui) {
    if (ui.case === 'failed') {
      await page.getByRole('alert').waitFor();
      assert.ok(await page.getByRole('button', { name: await ui.t('commonUi.retry') }).isVisible());
      return;
    }
    if (ui.case === 'empty') {
      await page.getByText(await ui.t('recentOutputs.emptyTitle')).waitFor();
      return;
    }
    const list = page.locator('main, body').getByRole('listitem');
    await list.first().waitFor();
    assert.equal(await list.count(), 7);
    assert.equal(await page.getByText(await ui.t('recentOutputs.missing'), { exact: true }).count(), 1);
    if (ui.case === 'search') {
      await page.getByRole('textbox').fill('zzz');
      await page.getByText(await ui.t('recentOutputs.noMatch', { query: 'zzz' })).waitFor();
      return;
    }
    if (ui.case === 'looking-back') {
      await page.getByText(await ui.t('recentOutputs.lookingBack')).waitFor();
      return;
    }
    if (ui.case === 'menu') {
      await list.first().getByRole('button').last().click();
      await page.getByRole('menuitem', { name: await ui.t('chat.markdownRenderer.revealFile') }).waitFor();
      return;
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(overflow, false);
    if (ui.case === 'default') {
      await list.first().getByRole('button').first().click();
      await page.waitForFunction(() => document.body.dataset.openedPath?.startsWith('/fixture/garden/'));
    }
  },
};
