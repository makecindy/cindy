import assert from 'node:assert/strict';

export default {
  name: 'sidebar-plugin-resize', entry: './fixture.tsx',
  viewport: { width: 900, height: 760 },
  real: 'Sidebar flex layout and PluginUiSidebarSections handle and measured proportional sizing',
  notCovered: 'McpAppCard controller/sandbox rendering and native material; covered by unit tests',
  stubs: {
    'src/renderer/cindy-brain/PluginUiView': `export const PluginUiView = ({ sidebarHeight }) => <div data-plugin-page style={{ height: sidebarHeight ?? 132, overflowY: 'auto', padding: 12 }}><div style={{ height: 600 }}>Fixture plugin content</div></div>;`,
    'src/renderer/cindy-brain/pluginUiControls': 'export const usePluginUiControl = () => undefined; export const usePluginUiControlStates = () => new Map();',
    'src/renderer/components/sidebar/SidebarTopNav': 'export const SidebarTopNav = () => null;',
    'src/renderer/components/sidebar/UpdateBanner': 'export const UpdateBanner = () => null;',
    'src/renderer/components/sidebar/DatabaseSizeWarningBanner': 'export const DatabaseSizeWarningBanner = () => null;',
    'src/renderer/components/sidebar/NativeBuildBanner': 'export const NativeBuildBanner = () => null;',
    'src/renderer/components/sidebar/UserInfoSection': 'export const UserInfoSection = () => null;',
    'src/renderer/features/cc-agent/sidebar/conversationSearchContext': 'export const ConversationSearchProvider = ({ children }) => children;',
  },
  cases: { default: { about: 'Drag and keyboard resize of an expanded plugin sidebar section' } },
  async check(page, ui) {
    const separator = page.getByRole('separator', { name: 'Weekly plan' });
    await separator.waitFor();
    const pageEl = page.locator('[data-plugin-page]');
    const box = await pageEl.boundingBox();
    assert.equal(Math.round(box.height), 132);
    const handle = await separator.boundingBox();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    const dragBy = 100;
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2 - dragBy, { steps: 5 });
    assert.equal(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('height.')).length), 0, 'storage is unchanged until release');
    await page.mouse.up();
    assert.equal(Math.round((await pageEl.boundingBox()).height), 132 + dragBy);
    const saved = await page.evaluate(() => Object.entries(localStorage).find(([key]) => key.startsWith('height.'))?.[1]);
    assert.ok(Number(saved) > 0.2 && Number(saved) < 0.4);
    await page.setViewportSize({ width: 900, height: 960 });
    await page.waitForFunction(() => Math.round(document.querySelector('[data-plugin-page]').getBoundingClientRect().height) > 280);
    await page.setViewportSize({ width: 900, height: 760 });
    await page.waitForFunction(expected => Math.abs(document.querySelector('[data-plugin-page]').getBoundingClientRect().height - expected) < 1, 132 + dragBy);
    await separator.focus();
    await page.keyboard.press('ArrowUp');
    await page.waitForFunction(expected => Math.abs(document.querySelector('[data-plugin-page]').getBoundingClientRect().height - expected) < 1, 132 + dragBy + 8);
    assert.ok(await separator.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).boxShadow !== 'none'), 'keyboard focus has a visible ring');
    await ui.capture('resized');
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => Object.entries(localStorage).some(([key]) => key.startsWith('height.'))), false);
    await page.waitForFunction(() => Math.abs(document.querySelector('[data-plugin-page]').getBoundingClientRect().height - 132) < 1);
  },
};
