import assert from 'node:assert/strict';

export default {
  name: 'session-origin-sidebar',
  entry: './fixture.tsx',
  viewport: { width: 780, height: 520 },
  real: 'SessionItem, SessionCard (list), SessionOriginMark, SessionOriginChip, OrcaRemoteLeadBadge, SidebarFilterPopover and filterSidebarTasks with real themes and translations',
  notCovered: 'Host SQLite persistence, remote device transport and navigation targets; uses representative fixture sessions.',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({ dataOwnerId: "fixture", isAuthenticated: false });',
    },
    'src/renderer/contexts/PrRefsContext': {
      partial: 'export const usePrRefsForSession = () => []; export const usePrActions = () => ({ registerPrConsumer: () => () => {} });',
    },
    'src/renderer/features/device-link/useDeviceLinkDeviceList': {
      partial: 'export const useDeviceLinkDeviceList = () => [];',
    },
    'src/renderer/features/device-link/useMachineSwitcher': {
      partial: "export const useEffectiveSelectedMachineId = () => 'all'; export const useMachineSwitcher = () => ({ devices: [], select() {} });",
    },
    'src/renderer/features/cc-agent/hooks/useRemoteHostProjectOrders': {
      partial: "export const useLocalHostProjectOrder = () => ({ snapshot: undefined }); export const useRemoteHostProjectOrders = () => ({ orders: new Map() }); export const projectOrderWriteScopeForSelection = () => ({ kind: 'viewer' }); export const controllerManualOrderForDevice = () => [];",
    },
    'src/renderer/features/scheduler/lib/scheduleSessionBinding': {
      partial: 'export const useSessionBoundSchedules = () => [];',
    },
    'src/renderer/features/bots/botFollowScopes': {
      partial: 'export const useSessionFollowers = () => []; export const useSessionDelegatingBot = () => null; export const matchesTaskCreators = () => true;',
    },
  },
  cases: {
    tags: {
      about: 'Task tag union, same preset on two computers, untagged inbox and independent reset with the keyboard',
      viewport: { width: 1160, height: 510 },
    },
    default: {
      about: 'Sidebar provenance icons for createdBySession and orcaRemoteLead, header chips, and unified automation + task-origin filters',
    },
  },
  async check(page, ui) {
    const textRows = page.locator('[data-testid="text-rows"] [data-session-id]');
    await textRows.first().waitFor();
    if (ui.case === 'tags') {
      const expectRows = async (...expected) => {
        await page.waitForFunction(n => document.querySelectorAll('[data-testid="text-rows"] [data-session-id]').length === n, expected.length);
        assert.deepEqual(await textRows.evaluateAll(rows => rows.map(row => row.dataset.sessionId)), expected);
      };
      const open = async (key, depth) => {
        const label = await ui.t(key);
        const row = page.getByRole('menuitem').filter({ hasText: label }).first();
        await row.press('ArrowRight');
        await page.waitForFunction(n => {
          const box = document.querySelectorAll('[role="menu"]')[n - 1]?.getBoundingClientRect();
          return box?.width && box.left >= 0 && box.right <= window.innerWidth && box.top >= 0;
        }, depth);
      };
      const openTags = async () => {
        await open('ccAgent.sidebar.filterHeading', 2);
        await open('taskTags.title', 3);
      };
      const check = (name) => page.getByRole('menuitemcheckbox', { name, exact: true });
      const work = await ui.t('taskTags.presetWork');
      const local = await ui.t('ccAgent.sidebar.deviceGroup.local');
      await page.evaluate(() => localStorage.setItem('featureIntro.taskInbox.seen', '1'));
      await page.locator('button').filter({ has: page.locator('svg.lucide-sliders-horizontal') }).click();
      await openTags();
      await check(`${work} ${local}`).press('Enter');
      await expectRows('both', 'work');
      await check(`${await ui.t('taskTags.presetFollowUp')} ${local}`).press('Space');
      await expectRows('both', 'work', 'follow');
      assert.equal(await check(`${work} Studio`).getAttribute('aria-checked'), 'false');
      await ui.capture('two-tags');
      await check(`${work} Studio`).click();
      await expectRows('both', 'work', 'follow', 'laptop');
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      await page.getByRole('radio', { name: await ui.t('ccAgent.sidebar.taskListMode.inbox'), exact: true }).click();
      await expectRows('both', 'work', 'follow', 'laptop', 'untagged');
      await openTags();
      const untagged = check(await ui.t('ccAgent.sidebar.filterUntagged'));
      await untagged.press('Space');
      await expectRows('untagged');
      assert.equal(await untagged.getAttribute('aria-checked'), 'true');
      await ui.capture('untagged-inbox');
      await page.keyboard.press('ArrowLeft');
      await page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.filterReset'), exact: true }).press('Enter');
      await expectRows('both', 'work', 'follow', 'laptop', 'untagged');
      await page.getByRole('radio', { name: await ui.t('ccAgent.sidebar.taskListMode.tasks'), exact: true }).click();
      await expectRows('both', 'work', 'follow', 'laptop');
      await openTags();
      assert.equal(await check(`${work} ${local}`).getAttribute('aria-checked'), 'true');
      assert.equal(await check(`${work} Studio`).getAttribute('aria-checked'), 'true');
      await check(`${work} Studio`).press('Space');
      await expectRows('both', 'work', 'follow');
      assert.equal(await check(`${work} ${local}`).getAttribute('aria-checked'), 'true');
      assert.equal(await check(`${work} Studio`).getAttribute('aria-checked'), 'false');
      return;
    }
    assert.equal(await textRows.count(), 5);
    assert.equal(await page.locator('[data-testid="text-rows"] [data-testid="session-origin-task-task-created"]').count(), 1);
    assert.equal(await page.locator('[data-testid="text-rows"] [data-testid="session-origin-orca-remote-orca-remote"]').count(), 1);
    assert.equal(await page.locator('[data-testid="text-rows"] [data-session-id="user-task"] [data-testid^="session-origin-"]').count(), 0);
    assert.equal(await page.getByTestId('session-header-origin-task-created').count(), 1);
    await ui.capture('before');

    await page
      .locator('button')
      .filter({ has: page.locator('svg.lucide-sliders-horizontal') })
      .click({ force: true });
    await page
      .getByRole('menuitem')
      .filter({ hasText: await ui.t('ccAgent.sidebar.hideHeading') })
      .first()
      .press('ArrowRight');
    await page
      .getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.sidebar.hideOptions.automations'), exact: true })
      .click();
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="text-rows"] [data-session-id]').length === 3,
    );
    await page
      .getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.sidebar.hideOptions.taskCreated'), exact: true })
      .click();
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="text-rows"] [data-session-id]').length === 2,
    );
    await ui.capture('filtered');
  },
};
