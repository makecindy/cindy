import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const avatar =
  'data:image/png;base64,' +
  readFileSync(
    new URL('../../../src/renderer/assets/bot-presets/cindy.png', import.meta.url),
  ).toString('base64');
const storage = {
  'sidebar.mainListMode': 'list',
  'cc-agent.sidebar.filter.groupBy': 'flat',
  'cc-agent.sidebar.filter.sortBy': 'created',
  'cc-agent.sidebar.filter.groupAutomation': 'true',
  'cc-agent.sidebar.filter.groupDialogue': 'true',
  'cc-agent.sidebar.dialogueGroupCollapsed': '["all","automations:all"]',
  'cc-agent.sidebar.filter.taskInfo':
    '{"version":2,"fields":["pr","harness","project","teammate"]}',
};
export default {
  name: 'task-list-identifiers',
  entry: './fixture.tsx',
  viewport: { width: 348, height: 486 },
  real: 'ProjectsSection, ProjectNode, display settings menu, RailNav, RailPanels, task rows, PR and activity indicators',
  notCovered: 'Synthetic task data, sidebar collapse state and selected task routing; no full client, real device, account or persistent profile.',
  stubs: {
    'src/renderer/features/device-link/useDeviceLinkDeviceList': {
      partial: 'export const useDeviceLinkDeviceList=()=>[];',
    },
    'src/renderer/features/scheduler/lib/scheduleSessionBinding': {
      partial:
        "export const useSessionBoundSchedules=id=>id==='example-1'?[{id:'schedule',name:'夜间构建',status:'active',manual:true}]:[];",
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
      partial: `const refs = Object.fromEntries([1,2,3,5].map(i => ['example-'+i,[{sessionId:'example-'+i, owner:'example',repo:'desktop',prNumber:1200+i}]])); export const usePrRefsForSession=id=>refs[id]??[]; export const usePrStatus=id=>id==='example-1'?{ok:true,status:'open',unresolvedCount:1,checks:{total:2,passed:2,failed:0,pending:0,skipped:0}}:id==='example-3'?{ok:true,status:'open',unresolvedCount:0,checks:{total:4,passed:2,failed:2,pending:0,skipped:0}}:{ok:true,status:'merged',unresolvedCount:0,checks:{total:2,passed:2,failed:0,pending:0,skipped:0}};`,
    },
    'src/renderer/features/bots/botFollowScopes': {
      partial:
        "export const useSessionFollowers=s=>s.id==='example-2'?[{id:'demo',name:'Cindy',avatar:'cindy://avatar/preset/cindy',avatarColor:'blue'}]:[];",
    },
  },
  cases: {
    'plugin-pr-text': {
      about: 'One-line tasks with a single review per row',
      data: { avatar },
      storage: { ...storage, 'sidebar.mainListMode': 'text', 'cc-agent.sidebar.filter.taskInfo': '{"version":2,"fields":["pr","time"]}' },
    },
    'plugin-pr': {
      about: 'Native reviews take priority over plugin reviews',
      data: { avatar },
      storage: { ...storage, 'cc-agent.sidebar.filter.taskInfo': '{"version":2,"fields":["pr","time"]}' },
    },
    'wecom-project': {
      about: 'Personal WeCom tasks with and without a project when IM grouping is on',
      data: { avatar },
      storage: {
        ...storage,
        'cc-agent.sidebar.filter.groupBy': 'project',
        'cc-agent.sidebar.filter.groupIm': 'true',
        'cc-agent.sidebar.dialogueGroupCollapsed': '[]',
      },
    },
    default: {
      about: 'Reclaim title space without losing message previews, PRs or activity',
      data: { avatar },
      storage,
    },
    visible: { about: 'List with the three identifiers enabled', data: { avatar }, storage },
    'project-tip': { about: 'Project icon checkbox explains pinned rows without crowding the menu', viewport: { width: 620, height: 486 }, data: { avatar }, storage },
    'project-session-limit': {
      about: 'Change the shared default count, retain exempt rows and verify the collapsed rail project',
      viewport: { width: 940, height: 640 },
      storage: {
        ...storage,
        'sidebar.mainListMode': 'text',
        'cc-agent.sidebar.filter.groupBy': 'project',
      },
    },
  },
  async check(page, ui) {
    if (ui.case === 'project-session-limit') {
      const atlas = page.locator('[data-project-working-dir="local:/Projects/Atlas"]');
      const beacon = page.locator('[data-project-working-dir="local:/Projects/Beacon"]');
      const rows = (group) => group.locator('[data-session-id]');
      const ids = (group) => rows(group).evaluateAll((elements) => elements.map((el) => el.dataset.sessionId));
      const compactAtlas = ['example-10', 'example-11', 'example-14'];
      const compactBeacon = ['example-16', 'example-17', 'example-21'];
      await rows(atlas).last().waitFor();
      assert.equal(await rows(atlas).count(), 5);
      assert.equal(await rows(beacon).count(), 6);

      await page.locator('button').filter({ has: page.locator('svg.lucide-sliders-horizontal') }).click({ force: true });
      for (const key of ['displayHeading', 'projectSessionLimitHeading']) {
        const label = page.getByText(await ui.t(`ccAgent.sidebar.${key}`), { exact: true });
        await page.getByRole('menuitem').filter({ has: label }).press('ArrowRight');
      }
      await page.getByRole('menuitemradio', { name: '5', checked: true }).waitFor();
      const countLabel = page.getByText(await ui.t('ccAgent.sidebar.projectSessionLimitHeading'), { exact: true });
      assert.ok(await countLabel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
      const two = page.getByRole('menuitemradio', { name: '2', exact: true });
      await two.click();
      assert.equal(await two.getAttribute('aria-checked'), 'true');
      await ui.capture('select-two');
      for (let i = 0; i < 3; i++) await page.keyboard.press('Escape');
      await page.getByRole('menu').first().waitFor({ state: 'hidden' });
      assert.deepEqual(await ids(atlas), compactAtlas);
      assert.deepEqual(await ids(beacon), compactBeacon);
      assert.equal(await beacon.locator('[data-session-id="example-21"] [data-sidebar-right-status="running"]').count(), 1);
      await page.mouse.move(935, 635);
      await ui.capture('both-projects-compact');

      const showAll = await ui.t('ccAgent.sidebar.showAllSessions', { count: 6 });
      await atlas.getByRole('button', { name: showAll }).click();
      assert.equal(await rows(atlas).count(), 6);
      assert.deepEqual(await ids(beacon), compactBeacon);
      await page.mouse.move(935, 635);
      await ui.capture('only-atlas-expanded');

      const railProject = page.locator('[data-rail-panel-level="2"]');
      const openAtlasInRail = async () => {
        await page.getByRole('button', { name: 'Collapse sidebar' }).click();
        await page.getByRole('button', { name: await ui.t('ccAgent.sidebar.railNav.projects'), exact: true }).press('Enter');
        await page.locator('[data-rail-panel-level="1"]').getByRole('menuitem', { name: /^Atlas/ }).press('Enter');
        await rows(railProject).first().waitFor();
      };
      await openAtlasInRail();
      assert.deepEqual(await ids(railProject), compactAtlas);
      await ui.capture('rail-compact');
      await page.getByRole('button', { name: 'Expand sidebar' }).click();
      await atlas.getByRole('button', { name: showAll }).click();
      await atlas.locator('[data-session-id="example-13"]').press('Enter');
      await openAtlasInRail();
      assert.deepEqual(await ids(railProject), ['example-10', 'example-11', 'example-12', 'example-13', 'example-14', 'example-15']);
      assert.equal(await railProject.getByRole('button', { name: showAll }).count(), 0);
      return;
    }
    const first = page.locator('[data-session-id="example-0"]');
    await first.waitFor();
    if (ui.case.startsWith('plugin-pr')) {
      await first.getByRole('button', { name: /Review #4201/ }).waitFor();
      const second = page.locator('[data-session-id="example-1"]');
      await second.getByText('#1201', { exact: true }).waitFor();
      assert.equal(await second.getByText('#4202', { exact: true }).count(), 0);
      await ui.capture('reviews');
      await first.getByRole('button', { name: /Review #4201/ }).click();
      assert.equal(await page.locator('body').getAttribute('data-review-url'), 'https://review.example.com/4201');
      await page.mouse.move(0, 0);
      return;
    }
    if (ui.case === 'wecom-project') {
      const im = page.getByText(await ui.t('ccAgent.sidebar.filterGroupBy.im'), { exact: true }).first();
      const dm = page.locator('[data-session-id="example-6"]');
      await dm.waitFor();
      await im.click();
      await dm.waitFor({ state: 'hidden' });
      assert.ok(await first.isVisible());
      await im.click();
      await dm.waitFor();
      return;
    }
    const checkContext = async () => {
      for (const text of [
        '#1201',
        '#1202',
        '#1203',
        '#1205',
        await ui.t('ccAgent.sidebar.dialogues'),
        await ui.t('ccAgent.layout.automations'),
      ])
        await page.getByText(text, { exact: true }).first().waitFor();
      assert.equal(await page.locator('[data-sidebar-right-status="running"]').count(), 2);
      assert.equal(await page.locator('[data-sidebar-right-status="done"]').count(), 2);
      for (const id of [0, 1, 2, 3, 4, 5])
        assert.ok(
          (await page.locator('[data-session-id="example-' + id + '"] p').innerText()).trim(),
        );
    };
    await checkContext();
    await ui.capture('before');
    if (ui.case === 'visible') return;
    await page
      .locator('button')
      .filter({ has: page.locator('svg.lucide-sliders-horizontal') })
      .click({ force: true });
    await page
      .getByRole('menuitem')
      .filter({ hasText: await ui.t('ccAgent.sidebar.taskInfoHeading') })
      .first()
      .press('ArrowRight');
    if (ui.case === 'project-tip') {
      await page.getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.sidebar.taskInfo.project'), exact: true }).hover();
      await page.getByRole('tooltip').getByText(await ui.t('ccAgent.sidebar.taskInfo.projectPinnedHint')).waitFor();
      await ui.capture('project-icon-tip');
    }
    for (const field of ['harness', 'project', 'teammate'])
      await page
        .getByRole('menuitemcheckbox')
        .filter({ has: page.getByText(await ui.t('ccAgent.sidebar.taskInfo.' + field), { exact: true }) })
        .click();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.mouse.click(2, 2);
    await page.mouse.move(0, 0);
    await page.getByRole('tooltip').waitFor({ state: 'hidden' });
    await first.locator('[data-project-source]').waitFor({ state: 'detached' });
    assert.equal(await page.getByTestId('bot-follow-mark').count(), 0);
    await checkContext();
    await ui.capture('after');
  },
};
