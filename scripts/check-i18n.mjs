#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isCrossLocaleStringsFresh } from './i18n-cross-locale.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const localeTsPath = path.join(repoRoot, 'apps', 'desktop', 'src', 'shared', 'locale.ts');
const localesDir = path.join(repoRoot, 'apps', 'desktop', 'src', 'renderer', 'i18n', 'locales');

function parseLocaleConfig() {
  const src = fs.readFileSync(localeTsPath, 'utf8');
  const match = src.match(/SUPPORTED_LOCALES\s*=\s*\[([^\]]*)\]/);
  if (!match) {
    console.error(`[check-i18n] 无法从 ${localeTsPath} 解析 SUPPORTED_LOCALES`);
    process.exit(1);
  }
  const locales = [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
  if (locales.length === 0) {
    console.error('[check-i18n] SUPPORTED_LOCALES 解析结果为空');
    process.exit(1);
  }
  const defaultMatch = src.match(/DEFAULT_LOCALE[^=]*=\s*['"]([^'"]+)['"]/);
  if (!defaultMatch || !locales.includes(defaultMatch[1])) {
    console.error(`[check-i18n] 无法从 ${localeTsPath} 解析 DEFAULT_LOCALE(或不在 SUPPORTED_LOCALES 内)`);
    process.exit(1);
  }
  return { locales, defaultLocale: defaultMatch[1] };
}

function flatten(obj, prefix, out) {
  for (const [key, value] of Object.entries(obj)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      flatten(value, keyPath, out);
    } else {
      out.set(keyPath, value);
    }
  }
  return out;
}

function checkDuplicateKeys(source) {
  const stack = [];
  const tokens = source.matchAll(/("(?:[^"\\]|\\[\s\S])*")([ \t\r\n]*:)?|["{}\[\],]/g);
  for (const [token, quoted, keySeparator] of tokens) {
    const parent = stack.at(-1);
    if (keySeparator && parent?.keys) {
      const key = JSON.parse(quoted);
      const segment = /^[A-Za-z_$][\w$-]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
      parent.childPath = parent.path + segment;
      if (parent.keys.has(key)) throw new Error(`同一对象中有重复键: ${parent.childPath}`);
      parent.keys.add(key);
    } else if (token === '{' || token === '[') {
      const path = parent?.keys ? parent.childPath : parent ? `${parent.path}[${parent.index}]` : '$';
      stack.push(token === '{' ? { path, keys: new Set(), childPath: path } : { path, index: 0 });
    } else if (token === '}' || token === ']') {
      stack.pop();
    } else if (token === ',' && parent?.index !== undefined) {
      parent.index++;
    } else if (token === '"') {
      return;
    }
  }
}

const { locales, defaultLocale } = parseLocaleConfig();
const flatByLocale = new Map();
let hasError = false;

const namespaceFiles = new Set(
  locales.flatMap((locale) => {
    const dir = path.join(localesDir, locale);
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((file) => file.endsWith('.json')) : [];
  }),
);

for (const locale of locales) {
  const flat = new Map();
  for (const namespaceFile of [...namespaceFiles].sort()) {
    const file = path.join(localesDir, locale, namespaceFile);
    if (!fs.existsSync(file)) {
      console.error(`[check-i18n] ${locale} 缺少 namespace: ${namespaceFile}`);
      hasError = true;
      continue;
    }
    try {
      const source = fs.readFileSync(file, 'utf8');
      checkDuplicateKeys(source);
      const parsed = JSON.parse(source);
      const namespace = path.basename(namespaceFile, '.json');
      flatten(parsed, namespace === 'common' ? '' : namespace, flat);
    } catch (err) {
      console.error(`[check-i18n] 读取 / 解析失败: ${file}\n  ${err.message}`);
      hasError = true;
    }
  }
  flatByLocale.set(locale, flat);
}

if (hasError) process.exit(1);

const PLURAL_SUFFIX_RE = /_(zero|one|two|few|many|other)$/;
const pluralBases = new Set();
for (const flat of flatByLocale.values()) {
  for (const key of flat.keys()) {
    const m = key.match(PLURAL_SUFFIX_RE);
    if (m) pluralBases.add(key.slice(0, -(m[1].length + 1)));
  }
}
const pluralCategories = new Map(
  locales.map((l) => [l, new Set(new Intl.PluralRules(l).resolvedOptions().pluralCategories)]),
);
for (const [locale, cats] of pluralCategories) {
  if (cats.size === 0 || !cats.has('other')) {
    console.error(
      `[check-i18n] Intl.PluralRules('${locale}') 复数类别异常(${JSON.stringify([...cats])})——` +
        `当前 Node 可能为 small-icu 构建,请使用带 full-icu 的 Node 运行本脚本`,
    );
    process.exit(1);
  }
}
function pluralBaseOf(key) {
  const m = key.match(PLURAL_SUFFIX_RE);
  if (!m) return null;
  const base = key.slice(0, -(m[1].length + 1));
  return pluralBases.has(base) ? base : null;
}

const allKeys = new Set();
for (const flat of flatByLocale.values()) {
  for (const key of flat.keys()) allKeys.add(pluralBaseOf(key) ?? key);
}

const rawKeyUnion = new Set();
for (const flat of flatByLocale.values()) {
  for (const key of flat.keys()) rawKeyUnion.add(key);
}
const typeConflicts = [];
for (const key of rawKeyUnion) {
  const prefix = `${key}.`;
  for (const [locale, flat] of flatByLocale) {
    if (!flat.has(key)) continue;
    for (const [other, otherFlat] of flatByLocale) {
      if (other === locale || otherFlat.has(key)) continue;
      for (const otherKey of otherFlat.keys()) {
        if (otherKey.startsWith(prefix)) {
          typeConflicts.push({ key, message: `${key}: ${locale} 为字符串叶子,${other} 为嵌套对象` });
          break;
        }
      }
    }
  }
}

const missingByLocale = new Map(locales.map((l) => [l, []]));
const conflictKeys = new Set(typeConflicts.map((c) => c.key));
for (const key of allKeys) {
  if (conflictKeys.has(key)) continue;
  const isPluralFamily = pluralBases.has(key);
  for (const [locale, flat] of flatByLocale) {
    if (isPluralFamily) {
      const lacking = [...pluralCategories.get(locale)].filter((cat) => !flat.has(`${key}_${cat}`));
      if (lacking.length > 0) {
        missingByLocale.get(locale).push(`${key}_{${lacking.join(',')}}(复数家族)`);
      }
    } else if (!flat.has(key)) {
      const owners = locales.filter((l) => flatByLocale.get(l)?.has(key));
      missingByLocale.get(locale).push(`${key}(存在于: ${owners.join(', ')})`);
    }
  }
}

const emptyValues = [];
const sameAsDefault = [];
const defaultFlat = flatByLocale.get(defaultLocale);
for (const [locale, flat] of flatByLocale) {
  for (const [key, value] of flat) {
    if (typeof value === 'string' && value.trim() === '') {
      emptyValues.push(`${locale}: ${key}`);
    }
    if (locale !== defaultLocale && defaultFlat && typeof value === 'string' && value !== '' && defaultFlat.get(key) === value) {
      sameAsDefault.push(`${locale}: ${key} = ${JSON.stringify(value)}`);
    }
  }
}

let missingTotal = 0;
for (const [locale, missing] of missingByLocale) {
  if (missing.length === 0) continue;
  missingTotal += missing.length;
  console.error(`\n[check-i18n] ❌ ${locale} 缺失 ${missing.length} 个 key:`);
  for (const item of missing.sort()) console.error(`  - ${item}`);
}
if (typeConflicts.length > 0) {
  console.error(`\n[check-i18n] ❌ 类型冲突 ${typeConflicts.length} 处:`);
  for (const item of typeConflicts.map((c) => c.message).sort()) console.error(`  - ${item}`);
}
if (emptyValues.length > 0) {
  console.warn(`\n[check-i18n] ⚠️ 空字符串值 ${emptyValues.length} 处(会触发英文回退):`);
  for (const item of emptyValues.sort()) console.warn(`  - ${item}`);
}
if (sameAsDefault.length > 0) {
  const CAP = 50;
  console.warn(
    `\n[check-i18n] ⚠️ 非 ${defaultLocale} 值与 ${defaultLocale} 完全相同 ${sameAsDefault.length} 处(疑似未翻译,人工甄别,不阻塞):`,
  );
  for (const item of sameAsDefault.sort().slice(0, CAP)) console.warn(`  - ${item}`);
  if (sameAsDefault.length > CAP) console.warn(`  ...(其余 ${sameAsDefault.length - CAP} 处省略,完整列表可临时调大脚本内 CAP)`);
}

if (missingTotal > 0 || typeConflicts.length > 0) {
  console.error(
    `\n[check-i18n] 失败:缺失 ${missingTotal} / 类型冲突 ${typeConflicts.length}。` +
      `${locales.length} 种语言的 common.json 必须 key 完全一致(CLAUDE.md 规则 17)。`,
  );
  process.exit(1);
}

if (!isCrossLocaleStringsFresh()) {
  console.error(
    '\n[check-i18n] 失败:crossLocaleStrings.generated.json 与 locale 文案不一致,' +
      '运行 node scripts/i18n-cross-locale.mjs 重新生成。',
  );
  process.exit(1);
}

console.log(
  `[check-i18n] ✅ ${locales.join(' / ')} 共 ${allKeys.size} 个 key 全部一致` +
    (emptyValues.length || sameAsDefault.length ? `(警告 ${emptyValues.length + sameAsDefault.length} 处,见上)` : ''),
);
