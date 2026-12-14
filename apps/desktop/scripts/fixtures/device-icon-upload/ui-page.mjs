import assert from 'node:assert/strict';
import remoteConnection from '../remote-connection-v2/ui-page.mjs';

const iconKey = 'cindy.remoteDevices.icons.v1:local';
const savedIcons = JSON.stringify({ self: 'mac-mini' });

export default {
  name: 'device-icon-upload',
  entry: '../remote-connection-v2/fixture.tsx',
  stubs: remoteConnection.stubs,
  viewport: { width: 900, height: 600 },
  real: 'RemoteControlSection, local device icon editor, browser image decoding and icon storage',
  notCovered: 'Native file picker, Electron window chrome and remote hosts',
  cases: {
    default: {
      about: 'A failed image upload leaves Cancel at the same position and preserves the saved icon',
      storage: { [iconKey]: savedIcons },
    },
  },
  async check(page, ui) {
    const open = page.getByTestId('self-device-icon-edit-button');
    await open.click();
    const editor = page.getByRole('dialog', { name: await ui.t('remoteDevice.iconEditor.title') });
    const cancel = editor.getByRole('button', { name: await ui.t('remoteDevice.iconEditor.cancel'), exact: true });
    await cancel.scrollIntoViewIfNeeded();
    const point = await cancel.evaluate((button) => {
      const rect = button.getBoundingClientRect();
      return { x: Math.floor(rect.left + rect.width / 2), y: Math.floor(rect.top + rect.height / 2) };
    });
    await editor.locator('input[type=file]').setInputFiles({
      name: 'truncated.png', mimeType: 'image/png', buffer: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
    });
    const alert = editor.getByRole('alert');
    await alert.waitFor();
    assert.equal(await alert.innerText(), await ui.t('remoteDevice.iconEditor.imageError'));
    await page.mouse.move(point.x, point.y);
    await ui.capture('upload-error');
    await page.mouse.click(point.x, point.y);
    if (ui.role === 'before' && await editor.isVisible()) return;
    await editor.waitFor({ state: 'detached', timeout: 2500 });
    assert.equal(await page.evaluate((key) => localStorage.getItem(key), iconKey), savedIcons);
    await open.click();
    const original = editor.getByRole('radio', { name: await ui.t('remoteDevice.iconEditor.presets.mac-mini'), exact: true });
    assert.ok(await original.isChecked());
    await cancel.click();
  },
};
