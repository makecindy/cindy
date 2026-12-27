import assert from 'node:assert/strict';

export default {
  name: 'sidebar-plugin-resize', entry: './fixture.tsx',
  viewport: { width: 900, height: 760 },
  real: 'Sidebar flex layout and PluginUiSidebarSections handle and measured proportional sizing',
  notCovered: 'McpAppCard controller/sandbox rendering and native material; covered by unit tests',
  stubs: {
    'src/renderer/cindy-brain/PluginUiView': `
      import { useEffect, useState } from 'react';
      export function PluginUiView({ sidebarHeight, sidebarViewportRef, composerPlacement, viewId }) {
        const fixtureCase = window.__uiPage.ctx.case;
        const details = composerPlacement === JSON.stringify(['details']);
        const tall = fixtureCase === 'clipped' || fixtureCase === 'reset-manual' || (details && ['multiple', 'collapse-restored', 'collapsed-sibling', 'drag-return', 'drag-commit'].includes(fixtureCase))
          || (composerPlacement === JSON.stringify(['tall']) && ['stacked-overflow', 'drag-clamped'].includes(fixtureCase));
        const [approvalPending, setApprovalPending] = useState(fixtureCase === 'approval');
        const [shrunk, setShrunk] = useState(false);
        useEffect(() => {
          const requestApproval = () => setApprovalPending(true);
          const shrink = () => setShrunk(true);
          window.addEventListener('fixture-request-approval', requestApproval);
          window.addEventListener('fixture-shrink-details', shrink);
          return () => {
            window.removeEventListener('fixture-request-approval', requestApproval);
            window.removeEventListener('fixture-shrink-details', shrink);
          };
        }, []);
        const autoShrink = fixtureCase === 'auto-shrink' && details;
        const autoHeight = autoShrink ? (shrunk ? 80 : 420) : tall ? 420 : viewId === 'alternate' ? 250 : 132;
        return <div>
          {approvalPending && <button type="button" style={{ display: 'block', height: 96 }} onClick={() => setApprovalPending(false)}>Approve tool</button>}
          <div ref={sidebarViewportRef} data-plugin-view={viewId} data-plugin-page={details ? 'details' : composerPlacement === JSON.stringify(['tall']) ? 'tall' : 'summary'} style={{ height: sidebarHeight ?? autoHeight, overflowY: 'auto', padding: 12 }}>
            <div style={{ height: 600 }}>Fixture plugin content</div>
          </div>
        </div>;
      }
    `,
    'src/renderer/cindy-brain/pluginUiControls': 'export const usePluginUiControl = () => undefined; export const usePluginUiControlStates = () => new Map();',
    'src/renderer/components/sidebar/SidebarTopNav': 'export const SidebarTopNav = () => null;',
    'src/renderer/components/sidebar/UpdateBanner': 'export const UpdateBanner = () => null;',
    'src/renderer/components/sidebar/DatabaseSizeWarningBanner': 'export const DatabaseSizeWarningBanner = () => null;',
    'src/renderer/components/sidebar/NativeBuildBanner': 'export const NativeBuildBanner = () => null;',
    'src/renderer/components/sidebar/UserInfoSection': 'export const UserInfoSection = () => null;',
    'src/renderer/features/cc-agent/sidebar/conversationSearchContext': 'export const ConversationSearchProvider = ({ children }) => children;',
  },
  cases: {
    default: { about: 'Drag and keyboard resize of an expanded plugin sidebar section' },
    clipped: { about: 'First resize starts at the visible height of a clipped auto-sized section', viewport: { width: 900, height: 600 } },
    approval: { about: 'A pending approval occupies space without contributing to the saved plugin height', viewport: { width: 900, height: 600 } },
    multiple: { about: 'Resizing one automatic section does not release extra space to its sibling', viewport: { width: 900, height: 600 } },
    restored: { about: 'Remounting preserves both automatic and saved manual sections within the list limit', viewport: { width: 900, height: 900 } },
    'collapse-restored': { about: 'Collapsing a restored section leaves enough room for its resized sibling', viewport: { width: 900, height: 900 } },
    'collapsed-sibling': { about: 'An in-flow collapsed header fits between two resized sections after the window grows', viewport: { width: 900, height: 900 } },
    'headers-overflow': { about: 'Collapsed headers preserve existing scrolling on first resize', viewport: { width: 900, height: 600 } },
    'stacked-overflow': { about: 'Sequential shrinks of siblings each return their space to the task list', viewport: { width: 900, height: 900 } },
    'collapse-auto': { about: 'Collapsing an automatic sibling releases its old clipping', viewport: { width: 900, height: 900 } },
    'reset-manual': { about: 'Returning the last manual section to automatic starts a fresh clipping baseline', viewport: { width: 900, height: 900 } },
    'auto-shrink': { about: 'An automatic sibling reporting a smaller height releases its old clipping', viewport: { width: 900, height: 600 } },
    'drag-return': { about: 'Dragging a section back to its origin restores the original list height', viewport: { width: 900, height: 900 } },
    'drag-commit': { about: 'A committed drag keeps the shared height budget in sync for the next resize', viewport: { width: 900, height: 900 } },
    'drag-clamped': { about: 'Cancelling a preview clamped at the limit does not skip the next resize sync', viewport: { width: 900, height: 900 } },
  },
  async check(page, ui) {
    const separator = page.getByRole('separator', { name: 'Weekly plan' });
    await separator.waitFor();
    const pageEl = page.locator('[data-plugin-page="summary"]');
    await pageEl.waitFor();
    if (ui.case === 'reset-manual') {
      const list = () => separator.evaluate(el => el.closest('[data-sidebar-plugin-sections]').clientHeight);
      const initial = await list();
      await separator.press('ArrowDown');
      assert.equal(await list(), initial - 8);
      await separator.press('Enter');
      assert.equal(await list(), initial);
      await separator.press('ArrowDown');
      assert.equal(await list(), initial - 8);
      return;
    }
    if (ui.case === 'collapse-auto') {
      const details = page.locator('[data-plugin-page="details"]');
      await details.waitFor();
      const geometry = () => separator.evaluate(el => {
        const list = el.closest('[data-sidebar-plugin-sections]');
        return { height: list.clientHeight, content: list.scrollHeight };
      });
      await separator.press('ArrowDown');
      assert.equal(Math.round((await pageEl.boundingBox()).height), 124);
      await page.getByRole('button', { name: 'Plan details · Planner' }).click();
      await details.evaluate(el => el.closest('aside').getAnimations({ subtree: true }).forEach(animation => animation.finish()));
      await page.waitForFunction(() => {
        const list = document.querySelector('[data-sidebar-plugin-sections]');
        return list && list.clientHeight === list.scrollHeight;
      });
      const collapsed = await geometry();
      assert.equal(collapsed.height, collapsed.content);
      assert.ok(collapsed.height > 124);
      assert.equal(Math.round((await pageEl.boundingBox()).height), 124);
      return;
    }
    if (ui.case === 'auto-shrink') {
      const list = () => separator.evaluate(el => {
        const viewport = el.closest('[data-sidebar-plugin-sections]');
        return { height: viewport.clientHeight, content: viewport.scrollHeight };
      });
      await page.locator('[data-plugin-page="details"]').waitFor();
      const automatic = await list();
      await separator.press('ArrowDown');
      assert.equal(Math.round((await pageEl.boundingBox()).height), 124);
      const shrunkList = await list();
      assert.equal(shrunkList.height, automatic.height - 8);
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-shrink-details')));
      await page.waitForFunction(() => Math.round(document.querySelector('[data-plugin-page="details"]').getBoundingClientRect().height) === 80);
      await page.waitForFunction(previous => document.querySelector('[data-sidebar-plugin-sections]').clientHeight >= previous, shrunkList.height);
      const after = await list();
      assert.equal(after.height, shrunkList.height);
      assert.equal(Math.round((await pageEl.boundingBox()).height), 124);
      return;
    }
    if (ui.case === 'drag-return') {
      const details = page.getByRole('separator', { name: 'Plan details' });
      await details.waitFor();
      const listHeight = () => separator.evaluate(el => el.closest('[data-sidebar-plugin-sections]').clientHeight);
      await separator.press('ArrowDown');
      const shrunk = await listHeight();
      const box = await details.boundingBox();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + 8);
      await page.waitForFunction(previous => document.querySelector('[data-sidebar-plugin-sections]').clientHeight < previous, shrunk);
      await page.mouse.move(x, y);
      await page.waitForFunction(expected => document.querySelector('[data-sidebar-plugin-sections]').clientHeight === expected, shrunk);
      await page.mouse.up();
      assert.equal(await listHeight(), shrunk);
      return;
    }
    if (ui.case === 'drag-commit') {
      await page.locator('[data-plugin-page="details"]').waitFor();
      const listHeight = () => separator.evaluate(el => el.closest('[data-sidebar-plugin-sections]').clientHeight);
      const initial = await listHeight();
      const box = await separator.boundingBox();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + 8);
      await page.mouse.up();
      assert.equal(Math.round((await pageEl.boundingBox()).height), 124);
      assert.equal(await listHeight(), initial - 8);
      await separator.press('ArrowDown');
      assert.equal(Math.round((await pageEl.boundingBox()).height), 116);
      await page.waitForFunction(expected => document.querySelector('[data-sidebar-plugin-sections]').clientHeight === expected, initial - 16);
      return;
    }
    if (ui.case === 'drag-clamped') {
      const details = page.getByRole('separator', { name: 'Plan details' });
      await details.waitFor();
      const listHeight = () => separator.evaluate(el => el.closest('[data-sidebar-plugin-sections]').clientHeight);
      await separator.press('Home');
      assert.equal(Math.round((await pageEl.boundingBox()).height), 80);
      const shrunk = await listHeight();
      const box = await separator.boundingBox();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + 8);
      await page.keyboard.press('Escape');
      await page.mouse.up();
      assert.equal(await listHeight(), shrunk);
      await details.press('ArrowDown');
      await page.waitForFunction(expected => document.querySelector('[data-sidebar-plugin-sections]').clientHeight === expected, shrunk - 8);
      assert.equal(Math.round((await page.locator('[data-plugin-page="details"]').boundingBox()).height), 124);
      return;
    }
    if (ui.case === 'stacked-overflow') {
      const detailsSeparator = page.getByRole('separator', { name: 'Plan details' });
      const tallSeparator = page.getByRole('separator', { name: 'Plan totals' });
      await tallSeparator.waitFor();
      const list = () => separator.evaluate(el => {
        const viewport = el.closest('[data-sidebar-plugin-sections]');
        return { height: viewport.clientHeight, content: viewport.scrollHeight };
      });
      const initial = await list();
      await separator.press('ArrowDown');
      assert.deepEqual(await list(), { height: initial.height - 8, content: initial.content - 8 });
      await detailsSeparator.press('Home');
      assert.deepEqual(await list(), { height: initial.height - 60, content: initial.content - 60 });
      await detailsSeparator.press('ArrowUp');
      assert.deepEqual(await list(), { height: initial.height - 52, content: initial.content - 52 });
      const box = await detailsSeparator.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 8, { steps: 4 });
      assert.deepEqual(await list(), { height: initial.height - 60, content: initial.content - 60 });
      await page.mouse.up();
      await separator.press('Home');
      assert.deepEqual(await list(), { height: initial.height - 104, content: initial.content - 104 });
      await tallSeparator.press('End');
      const limit = await separator.evaluate(el => {
        const viewport = el.closest('[data-sidebar-plugin-sections]');
        const upper = viewport.previousElementSibling;
        return Math.floor(Math.round(viewport.getBoundingClientRect().height + upper.getBoundingClientRect().height) * 0.8);
      });
      const capped = await list();
      assert.equal(capped.height, limit);
      assert.ok(capped.content > capped.height);
      return;
    }
    if (ui.case === 'headers-overflow') {
      const geometry = () => separator.evaluate(el => {
        const list = el.closest('[data-sidebar-plugin-sections]');
        return { height: list.clientHeight, content: list.scrollHeight };
      });
      const initial = await geometry();
      assert.ok(initial.content > initial.height);
      const shrunk = { height: initial.height - 8, content: initial.content - 8 };
      await separator.press('ArrowDown');
      assert.deepEqual(await geometry(), shrunk);
      await separator.press('Enter');
      const { x, y, width, height } = await separator.boundingBox();
      await page.mouse.move(x + width / 2, y + height / 2);
      await page.mouse.down();
      await page.mouse.move(x + width / 2, y + height / 2 + 8);
      assert.deepEqual(await geometry(), shrunk);
      await page.mouse.up();
      assert.deepEqual(await geometry(), shrunk);
      await page.setViewportSize({ width: 900, height: 900 });
      await page.waitForFunction(() => document.querySelector('[data-plugin-page="summary"]').getBoundingClientRect().height > 124);
      const grown = await geometry();
      assert.equal(grown.height, grown.content);
      return;
    }
    if (ui.case === 'collapsed-sibling') {
      const details = page.getByRole('separator', { name: 'Plan details' });
      const notes = page.getByRole('button', { name: 'Plan notes · Planner' });
      await details.waitFor();
      assert.equal(await notes.getAttribute('aria-expanded'), 'false');
      await separator.press('ArrowDown');
      await details.press('ArrowDown');
      const height = await pageEl.evaluate(el => el.getBoundingClientRect().height);
      await page.setViewportSize({ width: 900, height: 1100 });
      await page.waitForFunction(previous => document.querySelector('[data-plugin-page="summary"]').getBoundingClientRect().height > previous, height);
      const geometry = await separator.evaluate(el => {
        const viewport = el.closest('[data-sidebar-plugin-sections]');
        return { height: viewport.clientHeight, content: viewport.scrollHeight };
      });
      assert.equal(geometry.height, geometry.content);
      return;
    }
    if (ui.case === 'collapse-restored') {
      const details = page.getByRole('separator', { name: 'Plan details' });
      await separator.press('Home');
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-remount-sidebar')));
      await page.locator('[data-sidebar-mount="1"]').waitFor();
      await details.waitFor();
      assert.equal(Math.round((await pageEl.boundingBox()).height), 80);
      await details.press('ArrowUp');
      const toggle = page.getByRole('button', { name: 'Weekly plan · Planner' });
      await toggle.click();
      await details.evaluate(el => el.closest('aside').getAnimations({ subtree: true }).forEach(animation => animation.finish()));
      const geometry = () => details.evaluate(el => {
        const list = el.closest('[data-sidebar-plugin-sections]');
        const body = list.querySelector('[data-plugin-page="details"]');
        return { height: list.clientHeight, content: list.scrollHeight, body: Math.round(body.getBoundingClientRect().height) };
      });
      assert.deepEqual(await geometry(), { height: 512, content: 512, body: 428 });
      await ui.capture('collapsed-restored-section');
      await toggle.click();
      await separator.press('Enter');
      await details.evaluate(el => el.closest('aside').getAnimations({ subtree: true }).forEach(animation => animation.finish()));
      assert.deepEqual(await geometry(), { height: 656, content: 656, body: 428 });
      return;
    }
    if (ui.case === 'restored') {
      const detailsSeparator = page.getByRole('separator', { name: 'Plan details' });
      const details = page.locator('[data-plugin-page="details"]');
      await detailsSeparator.waitFor();
      const geometry = () => separator.evaluate(el => {
        const list = el.closest('[data-sidebar-plugin-sections]');
        return { height: list.clientHeight, content: list.scrollHeight };
      });
      const grow = async handle => {
        const { x, y, width, height } = await handle.boundingBox();
        await page.mouse.move(x + width / 2, y + height / 2);
        await page.mouse.down();
        await page.mouse.move(x + width / 2, y + height / 2 - 108);
        await page.mouse.up();
      };
      const remount = async generation => {
        await page.evaluate(() => window.dispatchEvent(new Event('fixture-remount-sidebar')));
        await page.locator(`[data-sidebar-mount="${generation}"]`).waitFor();
        await detailsSeparator.waitFor();
      };

      await grow(separator);
      const mixed = await geometry();
      assert.equal(mixed.height, mixed.content);
      await remount(1);
      assert.equal(Math.round((await pageEl.boundingBox()).height), 240);
      assert.equal(Math.round((await details.boundingBox()).height), 132);
      assert.deepEqual(await geometry(), mixed);

      await grow(detailsSeparator);
      const before = await geometry();
      assert.equal(before.height, before.content);
      assert.equal(Math.round((await pageEl.boundingBox()).height), 240);
      assert.equal(Math.round((await details.boundingBox()).height), 240);

      await remount(2);
      assert.equal(Math.round((await pageEl.boundingBox()).height), 240);
      assert.equal(Math.round((await details.boundingBox()).height), 240);
      assert.deepEqual(await geometry(), before);
      await detailsSeparator.press('ArrowDown');
      assert.deepEqual(await geometry(), { height: before.height - 8, content: before.height - 8 });
      await detailsSeparator.press('Enter');
      assert.equal(Math.round((await details.boundingBox()).height), 132);
      assert.equal(Math.round((await pageEl.boundingBox()).height), 240);
      assert.deepEqual(await geometry(), mixed);
      await ui.capture('restored-sections');

      await separator.press('End');
      await detailsSeparator.press('End');
      await remount(3);
      const limit = await separator.evaluate(el => {
        const list = el.closest('[data-sidebar-plugin-sections]');
        const upper = list.previousElementSibling;
        return Math.floor(Math.round(list.getBoundingClientRect().height + upper.getBoundingClientRect().height) * 0.8);
      });
      const capped = await geometry();
      assert.equal(capped.height, limit);
      assert.ok(capped.content > capped.height);
      return;
    }
    if (ui.case === 'multiple') {
      const details = page.locator('[data-plugin-page="details"]');
      await details.waitFor();
      const list = () => separator.evaluate(el => el.closest('[data-sidebar-plugin-sections]').getBoundingClientRect().height);
      const expectHeight = height => page.waitForFunction(expected =>
        Math.abs(document.querySelector('[data-plugin-page="summary"]').getBoundingClientRect().height - expected) < 1, height);
      const automatic = await list();
      assert.ok(automatic < 400);
      await separator.press('ArrowDown');
      await expectHeight(124);
      assert.equal(Math.round(await list()), Math.round(automatic - 8));
      assert.equal(Math.round((await details.boundingBox()).height), 420);
      const detailsHandle = page.getByRole('separator', { name: 'Plan details' });
      const idle = await detailsHandle.boundingBox();
      await page.mouse.move(idle.x + idle.width / 2, idle.y + idle.height / 2);
      await page.mouse.down();
      assert.equal(Math.round(await list()), Math.round(automatic - 8));
      await page.mouse.up();
      assert.equal(Math.round(await list()), Math.round(automatic - 8));
      await separator.press('Enter');
      await expectHeight(132);
      assert.equal(await list(), automatic);

      const handle = await separator.boundingBox();
      const x = handle.x + handle.width / 2;
      const y = handle.y + handle.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + 8);
      await expectHeight(124);
      assert.equal(Math.round(await list()), Math.round(automatic - 8));
      await page.mouse.move(x, y);
      await expectHeight(132);
      assert.equal(await list(), automatic);
      await page.mouse.move(x, y + 8);
      await expectHeight(124);
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await expectHeight(132);
      assert.equal(await list(), automatic);
      await separator.press('ArrowUp');
      await expectHeight(140);
      assert.equal(Math.round(await list()), Math.round(automatic + 8));
      await ui.capture('multiple-sections');

      await separator.press('Enter');
      await page.setViewportSize({ width: 900, height: 900 });
      await page.waitForFunction(() => document.querySelector('[role="separator"][aria-label="Weekly plan"]')?.getAttribute('aria-valuemax') === '74');
      await separator.press('ArrowDown');
      await page.getByRole('separator', { name: 'Plan details' }).press('ArrowDown');
      const heightOf = async element => Math.round((await element.boundingBox()).height);
      const first = await heightOf(pageEl);
      const second = await heightOf(details);
      assert.equal(first, 124);
      assert.equal(second, 169);
      await page.setViewportSize({ width: 900, height: 1100 });
      await page.waitForFunction(() => document.querySelector('[data-plugin-page="summary"]').getBoundingClientRect().height > 124);
      assert.ok(await heightOf(details) > second);
      const listGeometry = await separator.evaluate(el => {
        const viewport = el.closest('[data-sidebar-plugin-sections]');
        return { height: viewport.clientHeight, content: viewport.scrollHeight };
      });
      assert.equal(listGeometry.height, listGeometry.content);
      return;
    }
    if (ui.case === 'clipped' || ui.case === 'approval') {
      const automaticHeight = ui.case === 'clipped' ? 420 : 132;
      const approval = page.getByRole('button', { name: 'Approve tool' });
      if (ui.case === 'approval') assert.equal((await approval.boundingBox()).height, 96);
      const handle = await separator.boundingBox();
      const box = await pageEl.boundingBox();
      assert.equal(Math.round(box.height), automaticHeight);
      const viewportBottom = await separator.evaluate(el => {
        const viewport = el.closest('[data-sidebar-plugin-sections]');
        return viewport.getBoundingClientRect().bottom - parseFloat(getComputedStyle(viewport).paddingBottom);
      });
      const visible = Math.round(viewportBottom - box.y);
      assert.ok(visible < box.height && visible > 88);
      const x = handle.x + handle.width / 2;
      const y = handle.y + handle.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + 8);
      await page.mouse.up();
      const shrunk = visible - 8;
      const expectHeight = (height) => page.waitForFunction(expected =>
        Math.abs(document.querySelector('[data-plugin-page]').getBoundingClientRect().height - expected) < 1, height);
      await expectHeight(shrunk);
      assert.ok(Math.abs((await separator.boundingBox()).y - handle.y - 8) < 2);
      await separator.focus();
      await page.keyboard.press('Enter');
      await expectHeight(automaticHeight);
      await page.keyboard.press('ArrowDown');
      await expectHeight(shrunk);
      await ui.capture('clipped-resize');
      const savedHeight = () => page.evaluate(() => Object.entries(localStorage).find(([key]) => key.startsWith('height.'))?.[1]);
      const beforeApproval = await savedHeight();
      assert.ok(Number(beforeApproval) > 0);
      if (ui.case === 'clipped') {
        const before = await separator.evaluate(el => el.closest('[data-sidebar-plugin-sections]').clientHeight);
        const waitForListHeight = height => page.waitForFunction(expected =>
          document.querySelector('[data-sidebar-plugin-sections]')?.clientHeight === expected, height);
        await page.evaluate(() => window.dispatchEvent(new Event('fixture-request-approval')));
        await approval.waitFor();
        await waitForListHeight(before + 96);
        await approval.click();
        await approval.waitFor({ state: 'detached' });
        await waitForListHeight(before);
      } else {
        await approval.click();
        await approval.waitFor({ state: 'detached' });
      }
      await expectHeight(shrunk);
      assert.equal(await savedHeight(), beforeApproval);
      await separator.press('Enter');
      await expectHeight(automaticHeight);
      return;
    }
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
    const switchView = async view => {
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-switch-sidebar-view')));
      await page.locator(`[data-plugin-view="${view}"]`).waitFor();
    };
    await separator.press('ArrowUp');
    await switchView('alternate');
    assert.equal(Math.round((await pageEl.boundingBox()).height), 250);
    await separator.press('ArrowUp');
    await switchView('view');
    assert.equal(Math.round((await pageEl.boundingBox()).height), 140);
    await page.evaluate(() => window.dispatchEvent(new Event('fixture-remount-sidebar')));
    await page.locator('[data-sidebar-mount="1"]').waitFor();
    await separator.waitFor();
    assert.equal(Math.round((await pageEl.boundingBox()).height), 140);
    await switchView('alternate');
    assert.equal(Math.round((await pageEl.boundingBox()).height), 258);
  },
};
