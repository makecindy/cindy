#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const i18nDir = path.join(repoRoot, 'apps', 'desktop', 'src', 'renderer', 'i18n');
const localesDir = path.join(i18nDir, 'locales');
export const CROSS_LOCALE_OUTPUT = path.join(i18nDir, 'crossLocaleStrings.generated.json');

export const CROSS_LOCALE_KEYS = [
  'cindyMake.merge.taskTitle',
  'cindyMake.history.mergeTaskTitle',
  'cindyMake.history.revertTaskTitle',
  'modelNames',
  'forwardedRequest',
  'scheduler.runNotification',
];

function collect(node, prefix, out) {
  if (typeof node === 'string') {
    out[prefix] = node;
    return;
  }
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) collect(value, `${prefix}.${key}`, out);
}

export function buildCrossLocaleStrings() {
  const result = {};
  const locales = fs
    .readdirSync(localesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const locale of locales) {
    const common = JSON.parse(fs.readFileSync(path.join(localesDir, locale, 'common.json'), 'utf8'));
    const strings = {};
    for (const key of CROSS_LOCALE_KEYS) {
      const node = key.split('.').reduce((value, part) => value?.[part], common);
      collect(node, key, strings);
    }
    result[locale] = Object.fromEntries(Object.entries(strings).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }
  return `${JSON.stringify(result, null, 2)}\n`;
}

export function isCrossLocaleStringsFresh() {
  const current = fs.existsSync(CROSS_LOCALE_OUTPUT) ? fs.readFileSync(CROSS_LOCALE_OUTPUT, 'utf8') : '';
  return current.replace(/\r\n/g, '\n') === buildCrossLocaleStrings();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    if (!isCrossLocaleStringsFresh()) {
      console.error('[i18n-cross-locale] ❌ crossLocaleStrings.generated.json 已过期，运行 node scripts/i18n-cross-locale.mjs 重新生成。');
      process.exit(1);
    }
    console.log('[i18n-cross-locale] ✅ crossLocaleStrings.generated.json 是最新的');
  } else {
    fs.writeFileSync(CROSS_LOCALE_OUTPUT, buildCrossLocaleStrings());
    console.log(`[i18n-cross-locale] 已生成 ${path.relative(repoRoot, CROSS_LOCALE_OUTPUT)}`);
  }
}
