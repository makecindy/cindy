#!/usr/bin/env node
/**
 * 新增语种的接线清点：把「加一个语言要在哪些地方同时出现」变成可执行检查。
 *
 * 加 id / it 时的真实痛点不是翻译量，而是散落在代码与资源里的字面量清单：有的靠
 * tsc 报错，有的只有跑测试才露，原生资源更要到打包才炸。本脚本把已知接线面列出来，
 * 逐面比对 SUPPORTED_LOCALES，缺一处报一处。
 *
 * 用法：
 *   node scripts/check-locale-wiring.mjs             # 人读清单，有缺口 exit 1
 *   node scripts/check-locale-wiring.mjs --json      # 机器可读
 *   node scripts/check-locale-wiring.mjs --locale it # 只看某个语种
 *
 * 新增接线面：在 main() 里加一段；确属有意缺席的，写进
 * scripts/locale-wiring-baseline.json（surface + locales + reason）。
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const readJson = (p) => JSON.parse(read(p));
const has = (p) => existsSync(join(ROOT, p));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function parseLocales(path) {
  const m = read(path).match(/SUPPORTED_LOCALES[^=]*=\s*\[([^\]]*)\]/);
  if (!m) throw new Error(`无法解析 ${path} 的 SUPPORTED_LOCALES`);
  return [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]);
}

/** 各平台原生语言代号；新增语种时在这里补一行。 */
const NATIVE = {
  'zh-CN': { nsis: 'zh_CN', android: 'zh-rCN', apple: 'zh-Hans' },
  'zh-TW': { nsis: 'zh_TW', android: 'zh-rTW', apple: 'zh-Hant' },
  en: { nsis: 'en', android: null, apple: 'en' },
  ja: { nsis: 'ja', android: 'ja', apple: 'ja' },
  ko: { nsis: 'ko', android: 'ko', apple: 'ko' },
  es: { nsis: 'es', android: 'es', apple: 'es' },
  fr: { nsis: 'fr', android: 'fr', apple: 'fr' },
  de: { nsis: 'de', android: 'de', apple: 'de' },
  'pt-PT': { nsis: 'pt_PT', android: 'pt-rPT', apple: 'pt-PT' },
  'pt-BR': { nsis: 'pt_BR', android: 'pt-rBR', apple: 'pt-BR' },
  id: { nsis: 'id', android: 'in', apple: 'id' },
  it: { nsis: 'it', android: 'it', apple: 'it' },
};

/** 按顶层逗号切参数（跳过字符串与括号嵌套）。 */
function splitTopLevelArgs(src) {
  const out = [];
  let depth = 0;
  let cur = '';
  let quote = null;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      cur += ch;
      if (ch === quote && src[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      cur += ch;
      continue;
    }
    if ('([{'.includes(ch)) depth += 1;
    if (')]}'.includes(ch)) depth -= 1;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/**
 * `text(en, cn, tw, ja, ko, {额外的…})` 形式的调用：前五个语种走位置参数，
 * 其余语种必须出现在第六个参数的字面量里。helper 自身的 translations 块不是语种表，
 * 只看每个调用点。
 */
function positionalCallCoverage(path, all) {
  if (!has(path)) return [{ surface: path, missing: all, note: '文件不存在' }];
  const src = read(path);
  const required = all.filter((l) => !['en', 'zh-CN', 'zh-TW', 'ja', 'ko'].includes(l));
  const gaps = [];
  for (const m of src.matchAll(/(?<![.\w])text\(/g)) {
    const start = m.index + m[0].length - 1;
    let depth = 0;
    let i = start;
    let quote = null;
    for (; i < src.length; i += 1) {
      const c = src[i];
      if (quote) {
        if (c === quote && src[i - 1] !== '\\') quote = null;
        continue;
      }
      if (c === '"' || c === "'" || c === '`') {
        quote = c;
        continue;
      }
      if ('([{'.includes(c)) depth += 1;
      else if (')]}'.includes(c)) {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    const args = splitTopLevelArgs(src.slice(start + 1, i));
    const six = (args[5] ?? '').trim();
    const line = src.slice(0, start).split('\n').length;
    if (!six.startsWith('{')) {
      gaps.push({ surface: path, missing: required, note: `第 ${line} 行的 text() 第六参数不是字面量表，无法校验` });
      continue;
    }
    const missing = required.filter((l) => !new RegExp(`["']?${esc(l)}["']?\\s*:`).test(six));
    if (missing.length) gaps.push({ surface: path, missing, note: `第 ${line} 行的 text() 缺翻译` });
  }
  return gaps;
}

/** `translations: {…}` 块里应有的语种；用 text(fallback, cn, tw, ja, ko, extra) 的文件靠位置参数给前四个。 */
function catalogCoverage(path, all, positional = new Set(['en'])) {
  if (!has(path)) return [{ surface: path, missing: all, note: '文件不存在' }];
  const src = read(path);
  const required = all.filter((l) => !positional.has(l));
  const blocks = [...src.matchAll(/translations:\s*\{/g)];
  if (!blocks.length) return [];
  const gaps = [];
  blocks.forEach((m, idx) => {
    const start = m.index + m[0].length - 1;
    let depth = 0;
    let i = start;
    while (i < src.length) {
      const c = src[i];
      if (c === '"' || c === "'") {
        const q = c;
        i += 1;
        while (i < src.length && src[i] !== q) {
          if (src[i] === '\\') i += 1;
          i += 1;
        }
      } else if (c === '{') depth += 1;
      else if (c === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
      i += 1;
    }
    const block = src.slice(start, i + 1);
    // text(fallback, cn, tw, ja, ko, {额外的…}) 是助手本体，靠位置参数，不是语种表。
    if (block.includes('...additionalTranslations')) return;
    const missing = required.filter((l) => !new RegExp(`['"]?${esc(l)}['"]?\\s*:`).test(block));
    if (missing.length) gaps.push({ surface: `${path}#${idx + 1}`, missing });
  });
  return gaps;
}

/** 以语种为键的 Record 表：键可能带引号也可能不带。 */
function recordCoverage(path, all) {
  if (!has(path)) return [{ surface: path, missing: all, note: '文件不存在' }];
  const src = read(path);
  const missing = all.filter((l) => !new RegExp(`(?:^|\\n)\\s*['"]?${esc(l)}['"]?\\s*:\\s*[({]`).test(src));
  return missing.length ? [{ surface: path, missing, note: '语种键缺失' }] : [];
}

/** 以 `=== 'xx'` / `case 'xx'` 分支写的表（英文是 fallback，不需要分支）。 */
function branchCoverage(path, all) {
  if (!has(path)) return [{ surface: path, missing: all, note: '文件不存在' }];
  const src = read(path);
  const missing = all.filter((l) => l !== 'en' && !new RegExp(`['"]${esc(l)}['"]`).test(src));
  return missing.length ? [{ surface: path, missing, note: '分支缺失' }] : [];
}

function dirCoverage(dir, all, suffixes, map = (l) => l) {
  const gaps = [];
  for (const locale of all) {
    const missing = suffixes.filter((s) => !has(`${dir}/${map(locale)}${s}`));
    if (missing.length) gaps.push({ surface: `${dir}/<locale>`, missing: [locale] });
  }
  return gaps;
}

function jsonCoverage(path, all, label = path, map = (l) => l) {
  if (!has(path)) return [{ surface: label, missing: all, note: '文件不存在' }];
  const keys = Object.keys(readJson(path));
  const missing = all.filter((l) => !keys.includes(map(l)));
  return missing.length ? [{ surface: label, missing }] : [];
}

function main() {
  const args = process.argv.slice(2);
  const jsonOut = args.includes('--json');
  const only = args.includes('--locale') ? args[args.indexOf('--locale') + 1] : null;
  const all = parseLocales('apps/desktop/src/shared/locale.ts');
  const mobileAll = parseLocales('apps/mobile/src/i18n/locale.ts');
  const modern = all.filter((l) => !l.includes('-x-'));
  const apple = (l) => NATIVE[l]?.apple ?? l;

  const gaps = [];
  if (all.join() !== mobileAll.join()) {
    gaps.push({ surface: 'desktop/mobile SUPPORTED_LOCALES', missing: ['列表不一致'] });
  }

  // 1. locale 资源目录
  gaps.push(...dirCoverage('apps/desktop/src/renderer/i18n/locales', all, ['/common.json', '/cloud.json', '/aiRename.json']));
  gaps.push(...dirCoverage('apps/desktop/src/renderer/i18n/locales', all.filter((l) => l !== 'en'), ['/common.d.json.ts']));
  const mobileJson = readdirSync(join(ROOT, 'apps/mobile/src/i18n/locales/en')).filter((f) => f.endsWith('.json'));
  gaps.push(...dirCoverage('apps/mobile/src/i18n/locales', all, ['/index.ts', ...mobileJson.map((f) => `/${f}`)]));

  // 2. 懒加载与目录清单（按语种为键）
  gaps.push(...recordCoverage('apps/desktop/src/renderer/i18n/index.ts', all.filter((l) => l !== 'en')));
  gaps.push(...recordCoverage('apps/desktop/src/renderer/i18n/cloudStrings.ts', all.filter((l) => l !== 'en')));
  gaps.push(...recordCoverage('apps/mobile/src/i18n/index.ts', all.filter((l) => l !== 'en')));

  // 3. 语言选择器里的显示名（文言走 classical 入口，不单列）
  for (const locale of modern) {
    const desktopCopyPath = `apps/desktop/src/renderer/i18n/locales/${locale}/common.json`;
    const d = has(desktopCopyPath) ? readJson(desktopCopyPath)?.settings?.language?.options ?? {} : {};
    if (!(locale in d)) gaps.push({ surface: 'desktop settings.language.options', missing: [locale] });
    const mp = `apps/mobile/src/i18n/locales/${locale}/settings.json`;
    const m = has(mp) ? readJson(mp)?.language?.options ?? {} : {};
    if (!(locale in m)) gaps.push({ surface: 'mobile language.options', missing: [locale] });
  }

  // 4. 手写多语表
  const recordTables = [
    'apps/desktop/src/main/applicationMenuLabels.ts',
    'apps/desktop/src/main/editableContextMenuLabels.ts',
    'apps/desktop/src/main/endpointManifestDialogCopy.ts',
    'apps/desktop/src/main/rsbBrowserWebAuthnLabels.ts',
  ];
  for (const file of recordTables) gaps.push(...recordCoverage(file, all));

  const catalogTables = [
    'apps/desktop/src/main/localDb/ipc/botRemoteAutomations.ts',
    'apps/desktop/src/main/localDb/ipc/botRemoteMemory.ts',
    'apps/desktop/src/main/localDb/ipc/botRemoteSettingsResource.ts',
    'apps/desktop/src/main/localDb/ipc/botRemoteResourceProjection.ts',
    'apps/desktop/src/main/localDb/ipc/botRemoteResourceProvider.ts',
    'apps/desktop/src/main/localDb/ipc/botRemoteManagement.ts',
    'apps/desktop/src/main/cindy-brain/pluginResourceProjection.ts',
  ];
  for (const file of catalogTables) gaps.push(...catalogCoverage(file, all, new Set(['en'])));

  // text(fallback, cn, tw, ja, ko, {额外的…})：前五个语种走位置参数，其余看每次调用的第六参数
  const positionalTables = [
    'apps/desktop/src/main/localDb/ipc/botRemoteMemory.ts',
    'apps/desktop/src/main/localDb/ipc/botRemoteSettingsResource.ts',
    'apps/desktop/src/main/localDb/ipc/botRemoteEditors.ts',
  ];
  for (const file of positionalTables) gaps.push(...positionalCallCoverage(file, all));

  // 5. 分支式清单
  gaps.push(...branchCoverage('apps/desktop/src/main/selection-context-menu.ts', all));

  // 6. 原生资源
  gaps.push(...jsonCoverage('apps/desktop/resources/mac-permission-locales.json', all, 'mac-permission-locales.json', apple));
  gaps.push(...jsonCoverage('apps/mobile/plugins/incoming-share-strings.json', all, 'incoming-share-strings.json', apple));
  gaps.push(...jsonCoverage('apps/mobile/modules/cindy-usage-widgets/android/src/main/assets/usage-widgets/text.json', all, 'usage-widgets text.json', apple));
  gaps.push(...dirCoverage('apps/mobile/locales', all, ['.json'], apple));
  gaps.push(...dirCoverage('apps/mobile/plugins/usage-widgets', all, ['.lproj'], apple));
  const nsis = read('apps/desktop/resources/installer-directory-messages.nsh');
  const nsisMissing = all.filter((l) => !nsis.includes(`_${NATIVE[l]?.nsis} `));
  if (nsisMissing.length) gaps.push({ surface: 'installer-directory-messages.nsh', missing: nsisMissing });
  const updater = read('apps/desktop/cindy-updater/ui/copy.js');
  const updaterMissing = all.filter((l) => !new RegExp(`['"]?${esc(l)}['"]?\\s*:\\s*\\[`).test(updater));
  if (updaterMissing.length) gaps.push({ surface: 'cindy-updater copy.js', missing: updaterMissing });
  gaps.push(...recordCoverage('apps/desktop/native/desktop-widgets/build.mjs', []));
  const widgets = read('apps/desktop/native/desktop-widgets/build.mjs');
  const widgetsMissing = all.filter((l) => !new RegExp(`['"]${esc(apple(l))}['"]`).test(widgets));
  if (widgetsMissing.length) gaps.push({ surface: 'desktop-widgets LOCALIZATIONS', missing: widgetsMissing });
  const usagePlugin = read('apps/mobile/plugins/with-usage-widgets.js');
  const usageMissing = all.filter((l) => !usagePlugin.includes(`'${apple(l)}.lproj'`));
  if (usageMissing.length) gaps.push({ surface: 'usage-widgets iOS LOCALIZATIONS', missing: usageMissing });
  const androidRes = readdirSync(join(ROOT, 'apps/mobile/modules/cindy-usage-widgets/android/src/main/res'));
  const androidMissing = all.filter((l) => {
    const code = NATIVE[l]?.android;
    return code ? !androidRes.includes(`values-${code}`) : false;
  });
  if (androidMissing.length) gaps.push({ surface: 'android values-*', missing: androidMissing });
  // iOS 快捷指令（App Intents / Siri 短语）与 Android 快捷方式的语种资源
  const shortcutsPlugin = read('apps/mobile/plugins/with-shortcuts.js');
  const shortcutsMissing = all.filter((l) => !new RegExp(`['\"]${esc(apple(l))}['\"]`).test(
    shortcutsPlugin.match(/const LOCALIZATIONS = \[([\s\S]*?)\]/)?.[1] ?? ''));
  if (shortcutsMissing.length) gaps.push({ surface: 'with-shortcuts LOCALIZATIONS', missing: shortcutsMissing });
  const shortcutLproj = readdirSync(join(ROOT, 'apps/mobile/plugins/shortcuts'));
  const lprojMissing = all.filter((l) => !shortcutLproj.includes(`${apple(l)}.lproj`));
  if (lprojMissing.length) gaps.push({ surface: 'shortcuts/*.lproj', missing: lprojMissing });
  const shortcutRes = readdirSync(join(ROOT, 'apps/mobile/modules/cindy-shortcuts/android/src/main/res'));
  const shortcutAndroidMissing = all.filter((l) => {
    const code = NATIVE[l]?.android;
    return code ? !shortcutRes.includes(`values-${code}`) : false;
  });
  if (shortcutAndroidMissing.length) gaps.push({ surface: 'cindy-shortcuts android values-*', missing: shortcutAndroidMissing });
  const appJsonLocales = readJson('apps/mobile/app.json')?.expo?.locales ?? {};
  const appMissing = all.filter((l) => !(apple(l) in appJsonLocales));
  if (appMissing.length) gaps.push({ surface: 'app.json locales', missing: appMissing });

  // 7. 门禁名单与术语表
  const rules = read('scripts/shared/glossary-rules.mjs');
  const ellipsisBlock = rules.match(/ELLIPSIS_LOCALES[^=]*=\s*new Set\(\[[^\]]*\]\)/)?.[0] ?? '';
  const ellipsisMissing = all.filter((l) => !ellipsisBlock.includes(`'${l}'`));
  if (ellipsisMissing.length) gaps.push({ surface: 'glossary ELLIPSIS_LOCALES', missing: ellipsisMissing });
  const glossary = readJson('i18n/glossary.json');
  const glossaryMissing = all.filter((l) => !glossary.locales.includes(l));
  if (glossaryMissing.length) gaps.push({ surface: 'i18n/glossary.json locales', missing: glossaryMissing });

  // baseline：确属有意缺席的
  const baseline = has('scripts/locale-wiring-baseline.json')
    ? readJson('scripts/locale-wiring-baseline.json').exempt ?? []
    : [];
  const isExempt = (gap, locale) => baseline.some((b) =>
    (b.surface === gap.surface || gap.surface.startsWith(b.surface)) && (b.locales ?? []).includes(locale));

  const finalGaps = gaps
    .map((gap) => ({ ...gap, missing: gap.missing.filter((m) => !isExempt(gap, m)) }))
    .filter((gap) => gap.missing.length)
    .map((gap) => ({ ...gap, missing: only ? gap.missing.filter((m) => m === only) : gap.missing }))
    .filter((gap) => gap.missing.length);

  if (jsonOut) {
    console.log(JSON.stringify({ locales: all, gaps: finalGaps }, null, 2));
  } else if (!finalGaps.length) {
    console.log(`[locale-wiring] ✅ ${all.length} 个语种接线齐全：${all.join(' / ')}`);
  } else {
    console.log(`[locale-wiring] ❌ ${finalGaps.length} 处接线缺口：`);
    for (const gap of finalGaps) {
      console.log(`  - ${gap.surface}${gap.note ? `（${gap.note}）` : ''}: 缺 ${gap.missing.join(', ')}`);
    }
  }
  process.exit(finalGaps.length ? 1 : 0);
}

main();
