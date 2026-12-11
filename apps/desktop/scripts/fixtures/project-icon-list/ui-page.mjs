import { readFileSync } from 'node:fs';
const avatarData = 'data:image/png;base64,' + readFileSync(new URL('../../../src/renderer/assets/bot-presets/cindy.png', import.meta.url)).toString('base64');
const identifiers = {'cc-agent.sidebar.filter.taskInfo': JSON.stringify({version: 4, fields: ['time', 'harness', 'project', 'teammate']})};
export default {
  name:'project-icon-list',entry:'./fixture.tsx',viewport:{width:360,height:420},
  real:'ProjectNode, SessionEntryList, SessionItem and ProjectSettingsDialog',
  notCovered:'Full application shell, persisted project settings and device link transport. Example project names and tasks.',
  stubs:{
    'src/renderer/features/bots/botFollowScopes': {partial: `export const useSessionFollowers = session => session.id === 'demo-0-0' ? [{id:'test', name:'Cindy', avatar:'cindy://avatar/preset/cindy', avatarColor:'blue'}] : [];`},
    'src/renderer/contexts/AuthContext':{partial:'export const useAuth = () => ({dataOwnerId: "fixture", isAuthenticated: false});'}},
  cases:{flat:{data:{avatarData,flat:'list'},storage:identifiers,about:'Project icons beside source labels on task cards'},compact:{data:{avatarData,flat:'text'},storage:identifiers,about:'Project icons beside source labels on compact task rows'},gradient:{data:{avatarData,gradient:true},about:'Sidebar row renders gradient strokes and soft initials'},default:{data:{avatarData},about:'Sidebar folders preserve expand/collapse semantics regardless of saved project icon'}},
  async ready(page){await page.locator('[data-project-source] img, [data-project-working-dir="local:/Projects/Cindy"] .lucide-folder-open').first().waitFor();},
  async check(page,ui){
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
