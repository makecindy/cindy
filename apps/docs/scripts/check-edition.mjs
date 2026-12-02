import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveMarket } from '../src/lib/market.mjs';

const [dist, id] = process.argv.slice(2);
const market = resolveMarket(id);
const read = file => fs.readFileSync(path.join(dist, file), 'utf8');
const search = JSON.parse(read('pagefind/pagefind-entry.json'));
assert.deepEqual(Object.keys(search.languages).sort(), [...market.locales].sort());
assert.ok(read('pagefind/pagefind.js'));
assert.ok(read('index.html').includes(market.site + '/docs/' + market.defaultLocale + '/'));
const index = read('llms.txt');
const full = read('llms-full.txt');
for (const locale of market.locales) {
  const folder = path.join(dist, locale);
  const pages = fs.readdirSync(folder, { recursive: true }).filter(file => path.basename(file) === 'index.html');
  assert.ok(pages.includes(path.join('models', 'overview', 'index.html')));
  assert.ok(pages.includes(path.join('devices', 'mobile', 'index.html')));
  assert.equal(search.languages[locale].page_count, pages.length);
  for (const file of pages) {
    const markdown = path.join(locale, path.dirname(file), 'index.md').split(path.sep).join('/');
    const title = read(markdown).split('\n')[0];
    assert.ok(title.startsWith('# ') && full.includes(title), markdown);
    assert.ok(index.includes(market.site + '/docs/' + markdown), markdown);
  }
  for (const file of ['index.html', 'index.md']) {
    const install = read(locale + '/start/install/' + file);
    assert.ok(install.includes(market.site + '/download'), 'Missing regional download');
    assert.ok(!install.includes((id === 'cn' ? 'https://cindy.app' : 'https://cindy.cn') + '/download'), 'Wrong download region');
  }
}
if (id === 'cn') {
  assert.ok(!fs.existsSync(path.join(dist, 'en')));
  assert.ok(!index.includes('/docs/en/'));
}
console.log(id + ' verified: ' + Object.entries(search.languages).map(([lang, meta]) => lang + ' ' + meta.page_count).join(', '));
