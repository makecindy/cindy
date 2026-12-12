#!/usr/bin/env node
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const repoRoot = path.resolve(import.meta.dirname, '..');
const LOCALES = ['zh-TW', 'ja', 'ko', 'es', 'fr', 'de', 'pt-PT', 'pt-BR', 'id'];
const SOURCE = 'zh-CN';
const REFERENCE = 'en';
const PLURAL_KEY = /^(.*)_(zero|one|two|few|many|other)$/;
const SOURCE_PLURALS = new Intl.PluralRules(SOURCE).resolvedOptions().pluralCategories;
const REFERENCE_PLURALS = new Intl.PluralRules(REFERENCE).resolvedOptions().pluralCategories;
const DESKTOP = path.join(repoRoot, 'apps/desktop/src/renderer/i18n/locales');
const MOBILE = path.join(repoRoot, 'apps/mobile/src/i18n/locales');
const MOBILE_NS = ['mcpApps', 'plugins', 'taskTags', 'apiErrors', 'remoteDesktop', 'chat', 'composer', 'deviceLink', 'devices', 'files', 'giftCard', 'groupChat', 'home', 'interaction', 'message', 'models', 'providerShare', 'relay', 'session', 'sharedTask', 'settings', 'shared', 'startup', 'update'];
const STRICT = process.argv.includes('--strict');

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function mergeCloudStrings(common, cloud) {
  const merged = { ...common };
  for (const [key, value] of Object.entries(cloud)) {
    const existing = merged[key];
    if (existing === undefined) merged[key] = value;
    else if (isObject(existing) && isObject(value)) merged[key] = mergeCloudStrings(existing, value);
  }
  return merged;
}

function flatten(value, prefix = '', out = new Map()) {
  for (const [key, child] of Object.entries(value)) {
    const next = prefix ? prefix + '.' + key : key;
    if (isObject(child)) flatten(child, next, out);
    else if (typeof child === 'string') out.set(next, child);
  }
  return out;
}

function loadCatalog() {
  const catalog = new Map();
  const add = (namespace, locale, bundle) => {
    if (!catalog.has(namespace)) catalog.set(namespace, new Map());
    catalog.get(namespace).set(locale, flatten(bundle));
  };
  for (const locale of [SOURCE, REFERENCE, ...LOCALES]) {
    const desktopCommon = path.join(DESKTOP, locale, 'common.json');
    const desktopCloud = path.join(DESKTOP, locale, 'cloud.json');
    const hasCloud = existsSync(desktopCloud);
    if (hasCloud || existsSync(desktopCommon)) {
      const common = readJson(desktopCommon);
      add('desktop', locale, hasCloud ? mergeCloudStrings(common, readJson(desktopCloud)) : common);
    }
    for (const namespace of MOBILE_NS) {
      const file = path.join(MOBILE, locale, namespace + '.json');
      if (existsSync(file)) add('mobile/' + namespace, locale, readJson(file));
    }
  }
  return catalog;
}

function collect(catalog) {
  const groups = new Map();
  for (const [namespace, byLocale] of catalog) {
    const source = byLocale.get(SOURCE);
    const reference = byLocale.get(REFERENCE);
    if (!source || !reference) continue;
    for (const locale of LOCALES) {
      const target = byLocale.get(locale);
      if (!target) continue;
      for (const [key, value] of target) {
        const [, base, category] = PLURAL_KEY.exec(key) ?? [];
        const otherKey = category ? base + '_other' : undefined;
        const isPlural = otherKey !== undefined
          && target.has(otherKey) && source.has(otherKey) && reference.has(otherKey);
        const zh = source.get(key) ?? (isPlural && !SOURCE_PLURALS.includes(category) ? source.get(otherKey) : undefined);
        const en = reference.get(key) ?? (isPlural && !REFERENCE_PLURALS.includes(category) ? reference.get(otherKey) : undefined);
        if (zh === undefined || en === undefined) continue;
        const id = JSON.stringify([locale, zh, en, isPlural ? category : null]);
        if (!groups.has(id)) groups.set(id, new Map());
        const variants = groups.get(id);
        if (!variants.has(value)) variants.set(value, []);
        variants.get(value).push(namespace + ':' + key);
      }
    }
  }
  return [...groups].filter(([, variants]) => variants.size > 1);
}

const groups = collect(loadCatalog());
const byLocale = new Map();
for (const [id] of groups) {
  const [locale] = JSON.parse(id);
  byLocale.set(locale, (byLocale.get(locale) ?? 0) + 1);
}

console.log('[check-same-source] 同一（中文源, 英文源）出现多种译文的组数：' + groups.length);
for (const [locale, count] of [...byLocale].sort((a, b) => b[1] - a[1])) {
  console.log('  ' + locale + ': ' + count);
}

for (const [id, variants] of groups.slice(0, 10)) {
  const [locale, zh, en] = JSON.parse(id);
  console.log('\n- ' + locale + ' | zh: ' + zh.slice(0, 60) + ' | en: ' + en.slice(0, 60));
  for (const [value, keys] of [...variants].slice(0, 4)) {
    console.log('    ' + JSON.stringify(value).slice(0, 80) + '  @ ' + keys[0] + (keys.length > 1 ? ' (+' + (keys.length - 1) + ')' : ''));
  }
}

if (groups.length > 0 && STRICT) {
  console.error('\n[check-same-source] --strict：存在同源多译，失败。');
  process.exit(1);
}
