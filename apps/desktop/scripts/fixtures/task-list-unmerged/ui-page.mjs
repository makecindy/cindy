import assert from 'node:assert/strict';

const storage = (mode, fields) => ({
  'sidebar.mainListMode': mode,
  'cc-agent.sidebar.filter.groupBy': 'flat',
  'cc-agent.sidebar.filter.sortBy': 'created',
  'cc-agent.sidebar.filter.taskInfo': JSON.stringify({ version: 5, fields }),
});

export default {
  name: 'task-list-unmerged',
  entry: './fixture.tsx',
  viewport: { width: 340, height: 330 },
  real: 'ProjectsSection with SessionItem and SessionCard rows, the unmerged label, its tooltip and the visible-row request store',
  notCovered: 'Git inspection and IPC; covered by Git integration and Host route tests. Uses example tasks and PR snapshots.',
  stubs: {
    'src/renderer/features/device-link/useDeviceLinkDeviceList': {
      partial: 'export const useDeviceLinkDeviceList=()=>[];',
    },
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({dataOwnerId:"fixture", isAuthenticated:false});',
    },
    'src/renderer/features/device-link/useMachineSwitcher': {
      partial:
        "export const useEffectiveSelectedMachineId=()=> 'all'; export const useMachineSwitcher=()=>({devices:[],selectedDeviceId:'all'}); export const useRemoteSessionBootstrapLoading=()=>false;",
    },
    'src/renderer/features/cc-agent/hooks/useRemoteHostProjectOrders': {
      partial:
        "export const useLocalHostProjectOrder=()=>({snapshot:{manualProjectOrder:[],projectOrder:'activity'}}); export const useRemoteHostProjectOrders=()=>({orders:new Map()}); export const projectOrderWriteScopeForSelection=()=>({kind:'viewer'});",
    },
    'src/renderer/contexts/PrRefsContext': {
      partial: `const refs = {'with-pr':[{sessionId:'with-pr',owner:'example',repo:'demo-app',prNumber:128}]}; const none = []; export const usePrRefsForSession=id=>refs[id]??none; export const usePrStatus=()=>({ok:true,status:'open',unresolvedCount:0,checks:{total:2,passed:2,failed:0,pending:0,skipped:0}});`,
    },
  },
  cases: {
    default: { about: 'Text rows: only the two forgotten worktree tasks carry the label, hovering explains why', viewport: { width: 620, height: 330 }, storage: storage('text', ['pr', 'unmerged', 'time']) },
    list: { about: 'Two-line rows: the label sits beside the time', viewport: { width: 340, height: 440 }, storage: storage('list', ['pr', 'unmerged', 'time']) },
    narrow: { about: 'Narrow sidebar keeps the label whole and shortens the title', viewport: { width: 240, height: 330 }, storage: storage('text', ['pr', 'unmerged', 'time']) },
    setting: { about: 'Upgraded choices start with the label on; turning it off in task information removes it and stops the checks', viewport: { width: 1000, height: 560 }, storage: { ...storage('text', []), 'cc-agent.sidebar.filter.taskInfo': JSON.stringify({ version: 4, fields: ['pr', 'time'] }) } },
  },
  async check(page, ui) {
    const label = await ui.t('ccAgent.sidebar.unmergedChanges.label');
    const row = (id) => page.locator(`[data-session-id="${id}"]`);
    for (const id of ['uncommitted', 'unmerged']) await row(id).getByText(label, { exact: true }).waitFor();
    for (const id of ['with-pr', 'merged', 'running', 'plain'])
      assert.equal(await row(id).getByText(label, { exact: true }).count(), 0, id);
    assert.deepEqual(
      await page.evaluate(() => window.unmergedRequests.map((ids) => [...ids].sort())),
      [['merged', 'uncommitted', 'unmerged']],
    );
    if (ui.case === 'setting') {
      await page.getByTestId('display-settings').getByRole('button').click();
      await page.getByRole('menuitem').filter({ hasText: await ui.t('ccAgent.sidebar.taskInfoHeading') }).first().press('ArrowRight');
      const option = page.getByRole('menuitemcheckbox').filter({ hasText: label });
      assert.equal(await option.getAttribute('aria-checked'), 'true');
      await ui.capture('on');
      await option.click();
      assert.equal(await option.getAttribute('aria-checked'), 'false');
      await page.waitForFunction((text) => ![...document.querySelectorAll('[data-session-id]')].some((element) => element.textContent.includes(text)), label);
      assert.equal(await page.evaluate(() => window.unmergedRequests.length), 1);
      await ui.capture('off');
      return;
    }
    for (const id of ['uncommitted', 'unmerged']) {
      const box = await row(id).getByText(label, { exact: true }).evaluate((element) => {
        const text = element.getBoundingClientRect();
        const owner = element.closest('[data-session-id]').getBoundingClientRect();
        return { fits: text.left >= owner.left && text.right <= owner.right, height: text.height, clipped: element.scrollWidth > element.clientWidth + 1 };
      });
      assert.ok(box.fits && !box.clipped && box.height < 24, JSON.stringify(box));
    }
    await page.mouse.move(2, 2);
    await ui.capture('labels');
    for (const state of ['uncommitted', 'unmerged']) {
      await row(state).hover();
      await page.getByRole('tooltip').getByText(await ui.t(`ccAgent.sidebar.unmergedChanges.${state}`)).waitFor();
      if (state === 'uncommitted') await ui.capture('reason');
    }
  },
};
