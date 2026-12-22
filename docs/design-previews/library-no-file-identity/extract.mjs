#!/usr/bin/env node
// extract.mjs — library-no-file-identity 真值提取器。stdout 输出 truth JSON，只由产品源码算出。
//   copy[lang]  插件详情页「作品库」区块文案 + 换盘报错新文案（13 种界面语言）
//   before      改前主进程写死的中文报错（本 PR 保留它作日志兜底，界面改走翻译）
//   color       页面用到的颜色 token（light / dark）
import { findRepoRoot, makeLeaf, extractByPattern, readJson } from './extract-helpers.mjs';
import { join } from 'node:path';

const repoRoot = findRepoRoot();
const localesDir = join(repoRoot, 'apps/desktop/src/renderer/i18n/locales');
const bindingFile = join(repoRoot, 'apps/desktop/src/main/cindy-brain/libraryBinding.ts');
const colorsFile = join(repoRoot, 'apps/desktop/src/renderer/themes/colors.ts');

const LANGS = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'de', 'fr', 'es', 'pt-BR', 'pt-PT', 'id', 'zh-Hans-x-lzh', 'zh-Hant-x-lzh'];
const LIBRARY_KEYS = [
  'title', 'changeLocation', 'locationLabel', 'locationDefault', 'usageLabel',
  'diskFreeLabel', 'filesUnit', 'refresh', 'revertDefault', 'deleteData', 'noFileIdentity',
];

const copy = {};
for (const lang of LANGS) {
  const file = join(localesDir, lang, 'common.json');
  const json = readJson(file);
  const lib = json.settings.ghosts.library;
  const entry = {};
  for (const key of LIBRARY_KEYS) {
    const keyPath = `settings.ghosts.library.${key}`;
    if (typeof lib[key] !== 'string') throw new Error(`${lang}/common.json 缺 ${keyPath}`);
    entry[key] = makeLeaf(lib[key], file, { locator: keyPath, keyPath });
  }
  const backKey = 'settings.ghosts.detail.backToList';
  entry.backToList = makeLeaf(json.settings.ghosts.detail.backToList, file, { locator: backKey, keyPath: backKey });
  copy[lang] = entry;
}

const before = {
  noFileIdentity: extractByPattern(bindingFile, "message: '(该磁盘不提供文件身份信息[^']*)'", {
    locator: 'libraryBinding.ts 写死的中文换盘报错（改前界面直接显示它）',
  }),
};

const TOKENS = [
  'surface', 'surface-elevated', 'surface-hover-soft', 'border-default',
  'text-primary', 'text-secondary', 'text-tertiary', 'error-fg', 'card-status-error',
];
const color = {};
for (const token of TOKENS) {
  color[token] = {
    light: extractByPattern(colorsFile, `\\n  "${token}": \\{\\s*"light": "(#[0-9a-fA-F]+)"`, {
      locator: `colors.ts GENERATED_DEFAULTS["${token}"].light`,
    }),
    dark: extractByPattern(colorsFile, `\\n  "${token}": \\{\\s*"light": "#[0-9a-fA-F]+",\\s*"dark": "(#[0-9a-fA-F]+)"`, {
      locator: `colors.ts GENERATED_DEFAULTS["${token}"].dark`,
    }),
  };
}

process.stdout.write(JSON.stringify({ copy, before, color }));
