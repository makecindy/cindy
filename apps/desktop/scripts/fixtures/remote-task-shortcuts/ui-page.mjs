import assert from 'node:assert/strict';

export default {
  name: 'remote-task-shortcuts',
  entry: './fixture.tsx',
  viewport: { width: 480, height: 166 },
  real: 'Desktop task header, shortcut query, remote game button, tooltip and multi-game menu beside the desktop control; the same button read from cards on this computer',
  notCovered: 'Device connection and game data are fixtures. No remote machine or preview server is opened.',
  stubs: {
    'src/renderer/features/device-link/useDeviceLinkDeviceList':
      "export const useDeviceLinkDeviceList = () => [{ deviceId: 'host', name: 'Studio', online: true, controlEnabled: true, remoteControlEnabled: true }];",
    'src/renderer/features/remote-desktop/useRemoteDesktopAvailability':
      "export const useRemoteDesktopAvailability = () => ({ available: true, checking: false, prepare: () => {} });",
    'src/renderer/features/right-sidebar/lib/openInSidebarBrowser':
      "export async function openPluginPreviewInSidebar() { throw new Error('Unexpected preview'); }",
  },
  cases: {
    default: { about: 'One game opens directly from the title bar' },
    local: { about: 'A task on this computer shows the game button without the remote desktop control' },
    multiple: { about: 'A single menu lists both games without crowding the title', viewport: { width: 360, height: 215 } },
    crowded: { about: 'The final shortcut is reachable by wheel in a short window', viewport: { width: 1280, height: 420 } },
  },
  async check(page, ui) {
    const game = page.locator('header button:has(svg[class*="gamepad"])');
    await game.waitFor();
    const desktop = page.locator('header button:has(svg.lucide-monitor)');
    if (ui.case === 'local') {
      assert.equal(await desktop.count(), 0);
      await game.hover();
      await page.getByRole('tooltip', { name: /Orbit/ }).waitFor();
      await ui.capture('shortcut');
      return;
    }
    const a = await game.boundingBox();
    const b = await desktop.boundingBox();
    assert.ok(a && b && a.x + a.width <= b.x);
    if (ui.case === 'crowded') {
      await game.click();
      const menu = page.getByRole('menu');
      const last = menu.getByRole('menuitem', { name: /Orbit 16$/ });
      await last.waitFor();
      assert.equal(await menu.getByRole('menuitem').count(), 16);
      await ui.capture('menu-open');
      assert.ok(await menu.evaluate(el => el.getBoundingClientRect().bottom <= window.innerHeight));
      if (await menu.evaluate(el => el.scrollHeight > el.clientHeight)) {
        await menu.hover();
        await page.mouse.wheel(0, 1000);
        await page.waitForFunction(() => {
          const el = document.querySelector('[role="menu"]');
          return el && el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
        });
      }
      assert.ok(await last.evaluate(el => {
        const box = el.closest('[role="menu"]').getBoundingClientRect();
        const item = el.getBoundingClientRect();
        return item.top >= box.top && item.bottom <= box.bottom;
      }));
      await last.click({ trial: true });
      await ui.capture('last-shortcut');
    } else if (ui.case === 'multiple') {
      await game.click();
      await page.getByRole('menuitem', { name: /Rally/ }).waitFor();
      assert.equal(await page.getByRole('menuitem').count(), 2);
      await ui.capture('games');
    } else {
      await game.hover();
      await page.getByRole('tooltip', { name: /Orbit/ }).waitFor();
      await ui.capture('shortcut');
    }
  },
};
