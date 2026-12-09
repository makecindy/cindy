import assert from 'node:assert/strict';

export default {
  name: 'plugin-navigation-svg', entry: './fixture.tsx',
  cases: {
    default: { about: 'Expanded and collapsed entries, selected backgrounds, More and Customize' },
    custom: { about: 'Selected background opposite to the sidebar theme, with reversed system appearance' },
    tabs: { about: 'Add Tab menu with a plugin navigation image' },
  },
  viewport: { width: 420, height: 420 },
  real: 'SidebarTopNav, GhostMainViewNavEntries, SidebarNavigationCustomize and AddTabDropdown',
  notCovered: 'Fixture plugin catalog and menu entries. Installation is covered in GhostManager tests.',
  stubs: {
    'src/renderer/cindy-brain/mainViewVisibilityStore': 'export const readMainViewSidebarVisible=()=>true;export const useMainViewVisibilityRevision=()=>0;',
    'src/renderer/components/sidebar/sidebarNavigationPrefs': { partial: "const prefs={order:['plugins','automations','search'],visible:['plugins','automations'],appsAtTop:['app:workspace0']};export const useSidebarNavigationPrefs=()=>prefs;" },
    'src/renderer/contexts/AuthContext': 'export const useAuth=()=>({dataOwnerId:null});',
    'src/renderer/contexts/PluginReviewUpdatesContext': 'export const usePluginReviewUpdates=()=>({updates:[]});',
    'src/renderer/features/cc-agent/sidebar/conversationSearchContext': "export const useConversationSearchContext=()=>({search:{query:''},allKnownProjects:[],openSignal:0});",
    'src/renderer/features/cc-agent/sidebar/SidebarInlineSearch': 'export const SidebarInlineSearch=()=>null;',
    'src/renderer/features/plugin/GhostPluginRoute': 'export const preloadPluginPage=()=>{};',
    'src/renderer/cindy-brain/PluginUiContributions': 'export const readPluginUiEntries=()=>[];export const PluginUiSlotControls=()=>null;',
    'src/renderer/cindy-brain/ghostUnreadStore': 'export const useAnyGhostUnread=()=>false;',
    'src/renderer/features/right-sidebar/pluginPlacement': 'export const openPluginInWindow=()=>{};export const openPluginInSidebar=()=>{};export const resetPluginPlacementAndReturn=()=>{};export const resolvePluginOpenTarget=()=>"page";export const focusExistingPluginTab=()=>false;',
  },
  async check(page, ui) {
    const image = page.locator('img[src^="data:image/svg+xml"]');
    await image.first().waitFor();
    await page.emulateMedia({ colorScheme: ui.theme === 'dark' ? 'light' : 'dark' });
    if (ui.case === 'custom') {
      const selected = page.locator('[aria-current="page"] img');
      const expected = ui.theme === 'dark' ? 'light' : 'dark';
      assert.deepEqual(await selected.evaluateAll(images => images.map(img => getComputedStyle(img).colorScheme)), [expected, expected]);
      await ui.capture('custom-selected');
      await selected.first().dispatchEvent('error');
      await page.locator('[aria-current="page"] svg.lucide-globe').first().waitFor();
      return;
    }
    if (ui.case === 'tabs') {
      await page.getByRole('menuitem', { name: '工作台' }).locator('img').waitFor();
      await ui.capture('tab-menu');
      return;
    }
    assert.ok(await page.locator('[aria-current="page"] img').count() >= 2);
    await ui.capture('row-rail-selected');
    await page.getByRole('button', { name: await ui.t('sidebar.navigation.more'), exact: false }).click();
    await page.getByRole('menuitem', { name: /素材库/ }).locator('img').waitFor();
    await ui.capture('more');
    await page.getByRole('menuitem', { name: await ui.t('sidebar.navigation.customize.title') }).click();
    await page.getByRole('dialog').locator('img').first().waitFor();
    await ui.capture('customize');
  },
};
