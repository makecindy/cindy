import { readFileSync } from 'node:fs';
const avatarData = 'data:image/png;base64,' + readFileSync(new URL('../../../src/renderer/assets/bot-presets/cindy.png', import.meta.url)).toString('base64');
const identifiers = {'cc-agent.sidebar.filter.taskInfo': JSON.stringify({version: 4, fields: ['time', 'harness', 'project', 'teammate']})};
const prIdentifiers = {'cc-agent.sidebar.filter.taskInfo': JSON.stringify({version: 4, fields: ['harness', 'pr']})};
const narrowIdentifiers = {'cc-agent.sidebar.filter.taskInfo': JSON.stringify({version: 4, fields: ['harness', 'project', 'projectName', 'pr', 'automation']})};
export default {
  name:'project-icon-list',entry:'./fixture.tsx',viewport:{width:360,height:420},
  real:'ProjectNode, SessionEntryList, SessionItem and ProjectSettingsDialog',
  notCovered:'Full application shell, persisted project settings and device link transport. Example project names and tasks.',
  stubs:{
    'src/renderer/contexts/PrRefsContext': {partial: `
      const refs = [{sessionId:'demo-3-0',owner:'example',repo:'desktop',prNumber:window.__uiPage.ctx.data.prNumber ?? 12345}];
      export const usePrRefsForSession = id => id === 'demo-3-0' ? refs : [];
      export const usePrStatus = () => ({ok:true,status:'open',unresolvedCount:0});
    `},
    'src/renderer/features/scheduler/lib/scheduleSessionBinding': {
      partial: `const schedules = [{id:'nightly',name:'Nightly build',status:'active',manual:true}];
        export const useSessionBoundSchedules = id => id === 'demo-3-0' ? schedules : [];`,
    },
    'src/renderer/features/bots/botFollowScopes': {partial: `export const useSessionFollowers = session => session.id === 'demo-0-0' ? [{id:'test', name:'Cindy', avatar:'cindy://avatar/preset/cindy', avatarColor:'blue'}] : [];`},
    'src/renderer/contexts/AuthContext':{partial:'export const useAuth = () => ({dataOwnerId: "fixture", isAuthenticated: false});'}},
  cases: {
    'minimum-grouped-compact-pr': {data:{avatarData,groupedCompact:true,prNumber:123456,prOnly:true},storage:prIdentifiers,viewport:{width:144,height:600},about:'Grouped compact rows keep the full PR visible with only harness and PR enabled'},
    'minimum-grouped-list-pr': {data:{avatarData,groupedList:true,prNumber:123456,prOnly:true},storage:prIdentifiers,viewport:{width:144,height:600},about:'Grouped task cards keep the full PR visible with only harness and PR enabled'},
    'minimum-grouped-list-long-pr': {data:{avatarData,groupedList:true,prNumber:123456,indent:0},storage:narrowIdentifiers,viewport:{width:144,height:600},about:'Grouped task cards fit the timer, project icon and six-digit PR at minimum width'},
    'minimum-grouped-compact': {data:{avatarData,groupedCompact:true,prNumber:123456,paddingLeft:1},storage:narrowIdentifiers,viewport:{width:144,height:600},about:'Grouped compact rows fit the timer, project icon and six-digit PR at minimum width'},
    'narrow-grouped-compact': {data:{avatarData,groupedCompact:true,prNumber:123456,paddingLeft:16},storage:narrowIdentifiers,viewport:{width:172,height:600},about:'Grouped compact rows reserve marker space before restoring indentation'},
    'narrow-grouped-compact-full': {data:{avatarData,groupedCompact:true,prNumber:123456,paddingLeft:28},storage:narrowIdentifiers,viewport:{width:200,height:600},about:'Grouped compact rows restore the full indent when all markers fit'},
    'minimum-grouped-list': {data:{avatarData,groupedList:true,indent:0},storage:narrowIdentifiers,viewport:{width:144,height:600},about:'Grouped task cards release their indent to fit the project icon and PR at minimum width'},
    'narrow-grouped-list': {data:{avatarData,groupedList:true,indent:9},storage:narrowIdentifiers,viewport:{width:172,height:600},about:'Grouped task cards progressively restore the indent as the sidebar grows'},
    'narrow-grouped-list-full': {data:{avatarData,groupedList:true,indent:16},storage:narrowIdentifiers,viewport:{width:180,height:600},about:'Grouped task cards keep the full indent when the project icon and PR fit'},
    'narrow-list': {data:{avatarData,flat:'list',narrow:true},storage:narrowIdentifiers,viewport:{width:172,height:420},about:'Project icon and pull request stay apart on narrow task cards'},
    'narrow-compact': {data:{avatarData,flat:'text',narrow:true},storage:narrowIdentifiers,viewport:{width:172,height:420},about:'Project icon and pull request stay apart on narrow compact task rows'},
    'minimum-list': {data:{avatarData,flat:'list'},storage:narrowIdentifiers,viewport:{width:144,height:420},about:'At minimum width the PR stays clear and the schedule action is reachable on task cards'},
    'minimum-compact': {data:{avatarData,flat:'text'},storage:narrowIdentifiers,viewport:{width:144,height:420},about:'At minimum width the PR stays clear and the schedule action is reachable on compact rows'},
    flat:{data:{avatarData,flat:'list'},storage:identifiers,about:'Project icons beside source labels on task cards'},
    compact:{data:{avatarData,flat:'text'},storage:identifiers,about:'Project icons beside source labels on compact task rows'},
    gradient:{data:{avatarData,gradient:true},about:'Sidebar row renders gradient strokes and soft initials'},
    default:{data:{avatarData},about:'Sidebar folders preserve expand/collapse semantics regardless of saved project icon'},
  },
  async ready(page){await page.locator('[data-project-source] img, [data-project-working-dir="local:/Projects/Cindy"] .lucide-folder-open').first().waitFor();},
  async check(page,ui){
    const minimumWidth = ui.case.startsWith('minimum-');
    if (minimumWidth || ui.case.startsWith('narrow-')) {
      const row = page.locator('[data-session-id="demo-3-0"]');
      const source = row.locator('[data-project-source]');
      const projectIcon = source.locator('[data-project-monogram]');
      const pr = row.getByText('#' + (ui.data.prNumber ?? 12345), {exact:true});
      if (ui.data.prOnly) {
        await pr.waitFor();
        await ui.capture('harness-and-pr');
        const [rowBox, prBox] = await Promise.all([row.boundingBox(), pr.boundingBox()]);
        if (await source.count() || !rowBox || !prBox || prBox.x + prBox.width > rowBox.x + rowBox.width) {
          throw new Error('Six-digit PR must fit without a project icon: ' + JSON.stringify({rowBox, prBox}));
        }
        return;
      }
      const schedule = row.getByRole('button', {name:await ui.t('ccAgent.sidebar.scheduleBinding.viewTask')});
      await projectIcon.waitFor();
      await pr.waitFor();
      await schedule.click({trial:true});
      await page.mouse.move(0, 0);
      await ui.capture('project-and-pr');
      const [sourceBox, iconBox, prBox, rowBox] = await Promise.all([
        source.boundingBox(),
        projectIcon.boundingBox(),
        pr.boundingBox(),
        row.boundingBox(),
      ]);
      const iconIsVisible = await projectIcon.evaluate((node) => {
        const {x, y, width, height} = node.getBoundingClientRect();
        return [x + 1, x + width - 1].every(point =>
          node.contains(document.elementFromPoint(point, y + height / 2)));
      });
      if (!sourceBox || !iconBox || !prBox || !rowBox || !iconIsVisible
          || prBox.x + prBox.width > rowBox.x + rowBox.width
          || iconBox.x + iconBox.width > prBox.x
          || iconBox.x + iconBox.width > sourceBox.x + sourceBox.width) {
        throw new Error('Project icon and PR must fit the row without overlapping: ' + JSON.stringify({sourceBox, iconBox, prBox, rowBox}));
      }
      if (ui.data.groupedCompact) {
        const paddingLeft = await row.evaluate(node => parseFloat(getComputedStyle(node).paddingLeft));
        if (paddingLeft !== ui.data.paddingLeft) {
          throw new Error('Unexpected left padding for grouped compact task with project icon and PR: ' + paddingLeft);
        }
      }
      if (ui.data.groupedList) {
        const indent = await row.locator('p').evaluate((preview) => parseFloat(getComputedStyle(preview.parentElement).marginLeft));
        if (indent !== ui.data.indent) {
          throw new Error('Unexpected indent for grouped task with project icon and PR: ' + indent);
        }
      }
      return;
    }
    if(ui.case === 'gradient') {
      await page.locator('[data-gradient-icon-row] svg defs stop').first().waitFor({ state: 'attached' });
      if (await page.locator('[data-gradient-icon-row] svg defs stop').count() !== 2)
        throw new Error('Gradient sidebar row did not render both stops');
      await ui.capture('gradient-row');
      return;
    }
    if(ui.case !== 'default' && ui.case !== 'gradient') {
      await page.locator('[data-project-source] img').first().waitFor();
      await page.locator('[data-project-source] [data-project-monogram]').first().waitFor();
      const row = page.locator('[data-session-id="demo-0-0"]');
      const title = row.locator('.sidebar-title-marquee__ellipsis');
      await row.getByTestId('bot-follow-mark').waitFor();
      await ui.capture('project-source-icons');
      const before = await title.boundingBox();
      await page.evaluate(() => {
        const key = 'cc-agent.sidebar.filter.taskInfo';
        const newValue = JSON.stringify({ version: 2, fields: ['time'] });
        localStorage.setItem(key, newValue);
        window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
      });
      await row.getByTestId('bot-follow-mark').waitFor({state: 'detached'});
      const after = await title.boundingBox();
      if (await row.locator('[data-project-source], [data-testid="bot-follow-mark"]').count()
          || after.x >= before.x || after.width <= before.width) {
        throw new Error('Hidden identifiers must release both sides of the title: ' + JSON.stringify({before, after}));
      }
      await ui.capture('title-without-identifiers');
      return;
    }

    const row=page.locator('[data-project-working-dir="local:/Projects/Cindy"]');
    await row.locator('[aria-expanded]').first().click();
    await ui.capture('collapsed');
    await row.locator('.lucide-folder').waitFor();
    if(await row.locator('img, [data-project-monogram]').count()) throw new Error('Sidebar must keep folder semantics');
    await row.locator('[aria-expanded]').first().click();
    await page.locator('[data-session-id="demo-0-0"]').waitFor();
    await row.locator('.lucide-folder-open').waitFor();
    const sessionTitleBox = () => row.locator('[data-session-id="demo-0-0"] .sidebar-title-marquee__ellipsis').boundingBox();
    const folderIcon = await row.locator('.lucide-folder-open').boundingBox();
    const plainTitle = await sessionTitleBox();
    if (!folderIcon || !plainTitle || Math.abs(folderIcon.x - plainTitle.x) > 1
        || await row.locator('[data-session-id="demo-0-0"] [data-project-monogram]').count()) {
      throw new Error('Without the project icon, grouped session titles must start at the row margin: ' + JSON.stringify({folderIcon, plainTitle}));
    }
    await page.evaluate(() => {
      const key = 'cc-agent.sidebar.filter.taskInfo';
      const newValue = JSON.stringify({ version: 4, fields: ['time', 'project'] });
      localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
    });
    await row.locator('[data-session-id="demo-0-0"] [data-project-monogram], [data-session-id="demo-0-0"] img').first().waitFor();
    const folderTitle = await row.getByText('Cindy', { exact: true }).boundingBox();
    const sessionTitle = await sessionTitleBox();
    if (!folderTitle || !sessionTitle || Math.abs(folderTitle.x - sessionTitle.x) > 1) {
      throw new Error('With the project icon, compact session titles must stay in the sidebar title column');
    }
    await ui.capture('project-icon-on');
    await page.locator('[data-project-working-dir="local:/Projects/工具库"] .lucide-folder').waitFor();
    await row.locator('[data-project-header]').click({button:'right'});
    await page.getByRole('menuitem', {name:await ui.t('projectSettings.title'),exact:true}).waitFor();
    if(await page.getByRole('menuitem', {name:await ui.t('ccAgent.sidebar.sessionMenu.rename'),exact:true}).count()) throw new Error('Project rename is part of settings');
    await ui.capture('project-menu');
    await page.keyboard.press('Escape');
    await row.locator('[data-project-header]').dblclick();
    await row.locator('input').waitFor();
    await ui.capture('double-click-rename');
    await row.locator('input').press('Escape');
    await page.mouse.move(350,410);
  }
};
