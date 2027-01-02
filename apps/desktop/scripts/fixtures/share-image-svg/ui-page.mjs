import assert from 'node:assert/strict';
import sharp from 'sharp';

export default {
  name: 'share-image-svg',
  entry: './fixture.tsx',
  viewport: { width: 880, height: 1500 },
  real: 'Production message row, rich chart and SVG, buildShareImageBlob and html-to-image in Chromium',
  notCovered: 'Share selection bar, save dialog and OS clipboard',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({ user: { id: "share-image-svg" } }); export const useOptionalAuthDeviceId = () => undefined;',
    },
    'src/renderer/features/cc-agent/workdir-browse/DrawioPreview': 'export const DrawioPreview = () => null;',
    'src/renderer/features/cc-agent/workdir-browse/PdfPreview': 'export const PdfPreview = () => null;',
  },
  cases: { default: { about: 'Exported conversation image keeps chart text, grid lines and SVG colors' } },
  async check(page, ui) {
    await page.waitForFunction(() => document.querySelectorAll('[data-chat-mermaid] > svg').length === 2);
    await ui.capture('onscreen');
    await page.getByRole('button', { name: 'Export' }).click();
    const image = page.getByTestId('exported');
    await image.waitFor();
    await image.evaluate((node) => node.decode());
    await ui.capture('exported');
    const png = Buffer.from((await image.getAttribute('src')).split(',')[1], 'base64');
    if (ui.theme !== 'dark') return;
    const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    let black = 0;
    for (let i = 0; i < data.length; i += info.channels) {
      if (data[i] < 10 && data[i + 1] < 10 && data[i + 2] < 10) black += 1;
    }
    assert.equal(black, 0, 'dark exports must not fall back to black SVG text');
  },
};
