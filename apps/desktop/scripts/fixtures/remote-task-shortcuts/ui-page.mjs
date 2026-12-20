import assert from 'node:assert/strict';

export default {
  name: 'remote-task-shortcuts',
  entry: './fixture.tsx',
  viewport: { width: 480, height: 166 },
  real: 'Desktop task header, shortcut query, remote game button, tooltip and multi-game menu beside the desktop control',
  notCovered: 'Device connection and game data are fixtures. No remote machine or preview server is opened.',
  stubs: {
    'src/renderer/features/device-link/useDeviceLinkDeviceList':
      "export const useDeviceLinkDeviceList = () => [{ deviceId: 'host', name: 'Studio', online: true, controlEnabled: true, remoteControlEnabled: true }];",
    'src/renderer/features/remote-desktop/useRemoteDesktopAvailability':
      "export const useRemoteDesktopAvailability = () => ({ available: true, checking: false });",
    'src/renderer/features/right-sidebar/lib/openInSidebarBrowser':
      "export async function openPluginPreviewInSidebar() { throw new Error('Unexpected preview'); }",
  },
  cases: {
    default: { about: 'One game opens directly from the title bar' },
    multiple: { about: 'A single menu lists both games without crowding the title', viewport: { width: 360, height: 215 } },
  },
  async check(page, ui) {
    const game = page.locator('header button:has(svg[class*="gamepad"])');
    await game.waitFor();
    const desktop = page.locator('header button:has(svg.lucide-monitor)');
    const a = await game.boundingBox();
    const b = await desktop.boundingBox();
    assert.ok(a && b && a.x + a.width <= b.x);
    if (await page.evaluate(() => window.__uiPage.ctx.case === 'multiple')) {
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
