import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { JSDOM } from 'jsdom';
import { it, expect, vi } from 'vitest';
import { build } from 'vite';

it('preloads the floating cat stylesheet when the production renderer selects catMini', async () => {
  const input = fileURLToPath(new URL('../src/renderer/index.tsx', import.meta.url));
  const { output } = await build({
    configFile: false,
    logLevel: 'silent',
    build: { write: false, rollupOptions: { input } },
    plugins: [{
      name: 'isolate-renderer-dispatch',
      enforce: 'pre',
      load(id) {
        if (id.endsWith('/renderer/i18n/index.ts')) return 'export const i18nReady = Promise.resolve()';
        if (!id.endsWith('-entry.tsx')) return;
        const css = id.endsWith('/cat-mini-entry.tsx') ? "import './cat-mini.css';" : '';
        return css + 'export const loaded = true';
      },
    }],
  });
  const entry = output.find(chunk => chunk.type === 'chunk' && chunk.isEntry);
  const sheet = output.find(asset => asset.fileName.endsWith('.css') && asset.source.includes('.hit-zone'));
  expect(sheet).toBeDefined();
  const dom = new JSDOM('', { url: 'https://desktop.invalid/?catMini=1', runScripts: 'outside-only' });
  try {
    new Script(entry.code).runInContext(dom.getInternalVMContext());
    await vi.waitFor(() => {
      const hrefs = [...dom.window.document.querySelectorAll('link[rel=stylesheet]')].map(link => link.href);
      expect(hrefs).toContain(new URL(sheet.fileName, dom.window.location.href).href);
    });
  } finally {
    dom.window.close();
  }
});
