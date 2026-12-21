import { build } from 'esbuild';
import { gzipSync, gunzipSync } from 'node:zlib';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUNDLED_CATALOG as catalog, PROVIDER_MODEL_CATALOG } from '@cindy/model-providers';

const here = dirname(fileURLToPath(import.meta.url));
const usage = resolve(here, '../../../desktop/src/renderer/components/settings/usage');
const renderer = resolve(usage, '../../..');
const dest = resolve(here, '../../assets/webview-runtimes/year-recap.cgz');
const localeDir = resolve(renderer, 'i18n/locales');
const copy = {};
for (const lang of readdirSync(localeDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .sort((a, b) => (a.name < b.name ? -1 : 1))) {
  const { usageHistory } = JSON.parse(readFileSync(resolve(localeDir, lang.name, 'common.json'), 'utf8'));
  if (usageHistory) {
    copy[lang.name] = Object.fromEntries(Object.entries(usageHistory.recap).filter(([key]) => key !== 'consent'));
  }
}
const entries = [
  ...catalog.modelRegistry.baseModels.map((base) => ({ id: base.id, name: base.defaults.name })),
  ...catalog.providers.flatMap((p) => Object.values(p.models).flat()),
  ...Object.values(PROVIDER_MODEL_CATALOG.providers).flat(),
]
  .filter(Boolean)
  .map(({ id, name }) => ({ id, name }));
const { outputFiles } = await build({
  absWorkingDir: here,
  entryPoints: [resolve(here, 'player.mjs')],
  bundle: true,
  minify: true,
  write: false,
  platform: 'browser',
  target: ['safari16', 'chrome110'],
  format: 'iife',
  alias: {
    '@': renderer,
    '@shared': resolve(renderer, '../shared'),
    '@usage': usage,
  },
  loader: { '.png': 'dataurl' },
  define: { RECAP_LABELS: JSON.stringify(copy), RECAP_MODELS: JSON.stringify(entries) },
});
const bytes = outputFiles[0].contents;
if (process.argv.includes('--check')) {
  if (!gunzipSync(readFileSync(dest)).equals(bytes))
    throw Error('Rebuild with pnpm exec tsx apps/mobile/scripts/recap/build.mjs');
} else writeFileSync(dest, gzipSync(bytes, { level: 9 }));

const { default: sharp } = await import('sharp');
const { createElement } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');
const {
  outputFiles: [art],
} = await build({
  entryPoints: [resolve(renderer, 'assets/RecapCat.tsx')],
  jsx: 'automatic',
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  define: { 'process.env.NODE_ENV': '"production"' },
});
const { RecapCat } = await import(
  'data:text/javascript;base64,' + Buffer.from(art.contents).toString('base64')
);
const svg = renderToStaticMarkup(createElement(RecapCat, { compact: false }));
const png = await sharp(Buffer.from(svg)).resize(318, 228).png().toBuffer();
const icon = resolve(here, '../../assets/recap-cat.png');
if (process.argv.includes('--check')) {
  if (!readFileSync(icon).equals(png)) throw new Error('Rebuild recap icon');
} else writeFileSync(icon, png);
