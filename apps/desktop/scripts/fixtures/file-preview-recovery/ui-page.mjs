import assert from 'node:assert/strict';

const sunrise = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300" viewBox="0 0 480 300">
  <defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="#6386ae"/><stop offset=".75" stop-color="#ffcf9e"/></linearGradient></defs>
  <rect width="480" height="300" fill="url(#sky)"/>
  <circle cx="310" cy="148" r="54" fill="#fff2ce"/>
  <path fill="#657999" d="M0 185 120 79 300 208 410 130 480 161V300H0Z"/>
  <path fill="#29445f" d="M0 130 149 218 224 177 311 230 480 157V300H0Z"/>
</svg>`;

export default {
  name: 'file-preview-recovery',
  entry: './fixture.tsx',
  viewport: { width: 580, height: 420 },
  real: 'useFileContent, file tree event subscription, FileBodyView and ImagePreview',
  notCovered: 'Synthetic file reads, stat and image URL. No disk access or native watcher.',
  cases: {
    default: { about: 'Show the initial image read failure' },
    'image-recovery': { about: 'Recover the current image after a failed read and a file change' },
  },
  stubs: {
    'src/renderer/lib/localPathResolver': {
      partial: `export function toLocalFileUrl() { return "data:image/svg+xml,${encodeURIComponent(sunrise)}"; }`,
    },
    'src/renderer/features/cc-agent/workdir-browse/PdfPreview':
      'export function PdfPreview() { throw new Error("Unexpected PDF"); }',
    'src/renderer/features/cc-agent/workdir-browse/DrawioPreview':
      'export function DrawioPreview() { throw new Error("Unexpected diagram"); }',
  },
  async check(page, ui) {
    const error = page.getByTitle('图片暂时不可读');
    await error.waitFor({ state: 'visible' });
    if (ui.case === 'default') return;
    assert.ok(await ui.emit('file-tree', { workdir: '/fixture', relPath: 'gallery/sunrise.png', type: 'change' }));
    const image = page.getByRole('img', { name: 'sunrise.png' });
    await image.waitFor({ state: 'visible', timeout: 2000 });
    await image.evaluate(node => node.decode());
    assert.equal(await error.count(), 0);
  },
};
