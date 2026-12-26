import assert from 'node:assert/strict';

export default {
  name: 'plugin-navigation-svg', entry: './fixture.tsx',
  cases: {
    default: { about: 'Expanded and collapsed entries, selected backgrounds, More and Customize' },
    unread: { about: 'Unread attention in expanded, collapsed and More navigation' },
    custom: { about: 'Selected background opposite to the sidebar theme, with reversed system appearance' },
    tabs: { about: 'Add Tab menu with a plugin navigation image' },
    motion: { about: 'Static by default, single hover playback, replay, and reduced motion' },
    'motion-menu': { about: 'A plugin image plays when a More menu item receives keyboard focus' },
    'pinned-scroll': { about: 'A fixed plugin stays put and navigates while ordinary entries scroll' },
    'motion-static': { about: 'Ordinary navigation images stay static when hovered' },
  },
  viewport: { width: 420, height: 420 },
  real: 'SidebarTopNav, GhostMainViewNavEntries, SidebarNavigationCustomize and AddTabDropdown',
  notCovered: 'Fixture plugin catalog, menu entries and injected pin preferences (not persistence). Installation is covered in GhostManager tests.',
  stubs: {
    'src/renderer/cindy-brain/mainViewVisibilityStore': 'export const readMainViewSidebarVisible=()=>true;export const useMainViewVisibilityRevision=()=>0;',
    'src/renderer/components/sidebar/sidebarNavigationPrefs': { partial: "const prefs={order:['plugins','automations','search'],visible:['plugins','automations'],appsAtTop:['app:workspace0']};const pinnedPrefs={...prefs,appsAtTop:['app:workspace0','app:workspace1'],pinnedApps:['app:workspace1']};export const useSidebarNavigationPrefs=()=>window.__uiPage.ctx.case==='pinned-scroll'?pinnedPrefs:prefs;" },
    'src/renderer/contexts/AuthContext': 'export const useAuth=()=>({dataOwnerId:null});',
    'src/renderer/contexts/PluginReviewUpdatesContext': 'export const usePluginReviewUpdates=()=>({updates:[]});',
    'src/renderer/features/cc-agent/sidebar/conversationSearchContext': "export const useConversationSearchContext=()=>({search:{query:''},allKnownProjects:[],openSignal:0});",
    'src/renderer/features/cc-agent/sidebar/SidebarInlineSearch': 'export const SidebarInlineSearch=()=>null;',
    'src/renderer/features/plugin/GhostPluginRoute': 'export const preloadPluginPage=()=>{};',
    'src/renderer/cindy-brain/PluginUiContributions': 'export const readPluginUiEntries=()=>[];export const PluginUiSlotControls=()=>null;',
    'src/renderer/features/right-sidebar/pluginPlacement': 'export const openPluginInWindow=()=>{};export const openPluginInSidebar=()=>{};export const resetPluginPlacementAndReturn=()=>{};export const resolvePluginOpenTarget=()=>"page";export const focusExistingPluginTab=()=>false;',
  },
  async check(page, ui) {
    if (ui.case === 'pinned-scroll') {
      const fixed = page.getByTestId('fixed-navigation');
      const scroller = page.getByTestId('scrolling-navigation');
      const pinned = fixed.getByRole('button', { name: '素材库', exact: true });
      const ordinary = scroller.getByRole('button', { name: '工作台', exact: true });
      const allPinned = page.getByRole('button', { name: '素材库', exact: true });
      const top = (entry) => entry.evaluate((element) => element.getBoundingClientRect().top);

      await pinned.waitFor();
      assert.equal(await allPinned.count(), 1);
      assert.equal(await ordinary.getAttribute('aria-current'), 'page');
      const fixedTop = await top(pinned);
      const ordinaryTop = await top(ordinary);
      await scroller.hover();
      await page.mouse.wheel(0, 160);
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="scrolling-navigation"]').scrollTop >= 100,
      );
      assert.ok(Math.abs((await top(pinned)) - fixedTop) <= 1);
      assert.ok(ordinaryTop - (await top(ordinary)) >= 100);
      assert.equal(await allPinned.count(), 1);
      await pinned.click();
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="fixed-navigation"] [aria-current="page"]') !== null,
      );
      assert.equal(await pinned.getAttribute('aria-current'), 'page');
      assert.ok((await scroller.evaluate((element) => element.scrollTop)) >= 100);
      await ui.capture('pinned-after-scroll');
      return;
    }
    const image = page.locator('img[src^="data:image/svg+xml"]');
    if (ui.case === 'motion-menu') {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const more = page.getByRole('button', { name: await ui.t('sidebar.navigation.more'), exact: false });
      await more.focus();
      await page.keyboard.press('Enter');
      const item = page.getByRole('menuitem', { name: 'Motion 0', exact: false });
      await item.waitFor();
      await page.getByRole('menuitem').first().focus();
      await page.keyboard.press('ArrowDown');
      await item.locator('img[src^="data:image/svg+xml,"]').waitFor({ state: 'attached', timeout: 2500 });
      assert.ok(await item.evaluate(el => el === document.activeElement));
      await ui.capture('motion-keyboard');
      await page.keyboard.press('ArrowDown');
      await item.locator('img[src^="data:image/svg+xml;base64,"]').waitFor({ state: 'attached' });
      return;
    }
    await image.first().waitFor();
    if (ui.case.startsWith('motion')) {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      assert.equal(await image.count(), 5);
      const first = image.first();
      const row = page.getByRole('button', { name: 'Motion 0', exact: true });
      const src = await first.getAttribute('src');
      assert.ok(src.startsWith('data:image/svg+xml;base64,'));
      await ui.capture('navigation');
      if (ui.case === 'motion') {
        await row.hover();
        const playback = await first.getAttribute('src');
        assert.ok(playback.startsWith('data:image/svg+xml,'));
        assert.match(decodeURIComponent(playback), /linear 1}/);
        await ui.capture('motion-hover');
        await page.mouse.move(400, 400);
        assert.equal(await first.getAttribute('src'), src);
        await row.hover();
        const replay = await first.getAttribute('src');
        assert.ok(replay.startsWith('data:image/svg+xml,'));
        assert.notEqual(replay, playback);
        await page.waitForFunction(expected => document.querySelector('img').getAttribute('src') === expected, src);
        await page.mouse.move(400, 400);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await row.hover();
        assert.equal(await first.getAttribute('src'), src);
        await ui.capture('motion-reduced');
      } else {
        await row.hover();
        assert.equal(await first.getAttribute('src'), src);
      }
      return;
    }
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
      const option = page.getByRole('menuitem', { name: '工作台' });
      const builtInStatic = option.locator('img');
      await builtInStatic.waitFor();
      await option.hover();
      assert.ok((await builtInStatic.getAttribute('src')).startsWith('data:image/svg+xml;base64,'));
      await ui.capture('tab-menu');
      return;
    }
    assert.ok(await page.locator('[aria-current="page"] img').count() >= 2);
    const checkUnread = ui.case === 'unread' && ui.role === 'after';
    const dot = '[class*="--card-status-done"]';
    if (checkUnread) {
      const unreadLabel = await ui.t('bots.avatarStatus.unread');
      const entries = page.getByRole('button', { name: '工作台', exact: true });
      assert.equal(await entries.locator(dot).count(), 2);
      assert.deepEqual(await entries.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-description'))), [
        unreadLabel, unreadLabel,
      ]);
    }
    await ui.capture('row-rail-selected');
    await page.getByRole('button', { name: await ui.t('sidebar.navigation.more'), exact: false }).click();
    const assetLibrary = page.getByRole('menuitem', { name: /素材库/ });
    await assetLibrary.locator('img').waitFor();
    if (checkUnread) assert.equal(await assetLibrary.locator(dot).count(), 1);
    await ui.capture('more');
    await page.getByRole('menuitem', { name: await ui.t('sidebar.navigation.customize.title') }).click();
    await page.getByRole('dialog').locator('img').first().waitFor();
    await ui.capture('customize');
  },
};
