#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeDocEol, renderGlossaryDoc } from './shared/glossary-doc.mjs';
import { validateAgainstSchema } from './shared/json-schema-lite.mjs';
import {
  ELLIPSIS_LOCALES,
  FULL_WIDTH_PUNCT,
  countCaseMismatches,
  countHalfWidthPunct,
  countOccurrences,
  HALFWIDTH_PUNCT_LOCALES,
  caseStandardFor,
  findCaseMismatch,
  findEnglishCopyIssues,
  findHalfWidthPunct,
  makeEnglishCopyExemptChecker,
  textDigest,
  countStraightProseQuotes,
  hasAsciiEllipsis,
  normalizeForPunctuation,
  makeExemptChecker,
  makeSourceTermMatcher,
  occursIn,
  stripNonProse,
} from './shared/glossary-rules.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GLOSSARY_PATH = path.join(repoRoot, 'i18n', 'glossary.json');
const SCHEMA_PATH = path.join(repoRoot, 'i18n', 'glossary.schema.json');
const BASELINE_PATH = path.join(repoRoot, 'i18n', 'glossary-baseline.json');
const DOC_PATH = path.join(repoRoot, 'i18n', 'GLOSSARY.md');
const DESKTOP_LOCALES = path.join(repoRoot, 'apps', 'desktop', 'src', 'renderer', 'i18n', 'locales');
const MOBILE_LOCALES = path.join(repoRoot, 'apps', 'mobile', 'src', 'i18n', 'locales');

const SUPPORTED_SCHEMA_VERSION = 1;

const args = new Set(process.argv.slice(2));
const UPDATE_BASELINE = args.has('--update-baseline');
const REPORT_ONLY = args.has('--report');

function fail(message) {
  console.error(`[check-i18n-glossary] ${message}`);
  process.exit(1);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    fail(`读取 / 解析失败: ${path.relative(repoRoot, file)}\n  ${err.message}`);
  }
}

const glossary = readJson(GLOSSARY_PATH);
if (glossary.version !== SUPPORTED_SCHEMA_VERSION) {
  fail(
    `glossary.json version=${glossary.version},本脚本只支持 ${SUPPORTED_SCHEMA_VERSION}。` +
      `升级 schema 时必须同步更新本脚本,不要让版本静默漂移。`,
  );
}

const schemaErrors = validateAgainstSchema(glossary, readJson(SCHEMA_PATH));
if (schemaErrors.length > 0) {
  fail(
    `i18n/glossary.json 不符合 i18n/glossary.schema.json:\n` +
      schemaErrors.map((e) => `  - ${e}`).join('\n'),
  );
}

const LOCALE_KEYED_FIELDS = ['translations', 'forbidden', 'alsoAllowed', 'minorityByDesign'];
const declaredLocales = new Set(glossary.locales);
const localeKeyErrors = [];
for (const term of glossary.terms) {
  for (const field of LOCALE_KEYED_FIELDS) {
    for (const locale of Object.keys(term[field] ?? {})) {
      if (!declaredLocales.has(locale)) {
        localeKeyErrors.push(
          `术语 ${term.id} 的 ${field}.${locale}:"${locale}" 不在 locales [${glossary.locales.join(', ')}] 里`,
        );
      }
    }
  }
}
if (localeKeyErrors.length > 0) {
  fail(`术语表里有无法生效的语言键(拼错的语言键会让整条规则静默失效):\n${localeKeyErrors.map((e) => `  - ${e}`).join('\n')}`);
}

for (let i = 1; i < glossary.terms.length; i += 1) {
  const previous = glossary.terms[i - 1].id;
  const current = glossary.terms[i].id;
  if (previous > current) {
    fail(
      `i18n/glossary.json 的 terms 必须按 id 升序排列:"${current}" 排在了 "${previous}" 之后。\n` +
        `  把新术语插到按 id 排序的位置,不要加在数组开头或末尾(大家都往同一处加会让 PR 互相冲突)。`,
    );
  }
}

function flatten(obj, prefix, out) {
  for (const [key, value] of Object.entries(obj)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      flatten(value, keyPath, out);
    } else if (typeof value === 'string') {
      out.set(keyPath, value);
    }
  }
  return out;
}

function loadLocale(locale) {
  const out = new Map();

  const desktopDir = path.join(DESKTOP_LOCALES, locale);
  if (fs.existsSync(desktopDir)) {
    for (const file of fs.readdirSync(desktopDir).sort()) {
      if (!file.endsWith('.json')) continue;
      const ns = file.slice(0, -'.json'.length);
      const source = ns === 'common' ? 'desktop' : `desktop/${ns}`;
      for (const [k, v] of flatten(readJson(path.join(desktopDir, file)), '', new Map())) {
        out.set(`${source}:${k}`, v);
      }
    }
  }

  const mobileDir = path.join(MOBILE_LOCALES, locale);
  if (fs.existsSync(mobileDir)) {
    for (const file of fs.readdirSync(mobileDir).sort()) {
      if (!file.endsWith('.json')) continue;
      const ns = file.slice(0, -'.json'.length);
      for (const [k, v] of flatten(readJson(path.join(mobileDir, file)), '', new Map())) {
        out.set(`mobile/${ns}:${k}`, v);
      }
    }
  }

  return out;
}

const locales = glossary.locales;
const corpus = new Map(locales.map((l) => [l, loadLocale(l)]));
for (const [locale, entries] of corpus) {
  if (entries.size === 0) fail(`locale "${locale}" 未加载到任何文案,请检查 locales 目录布局`);
}

function truncate(text, max) {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function makeViolation({ locale, key, rule, detail, severity, hint, text }) {
  const digest = textDigest(text);
  return {
    locale,
    key,
    rule,
    detail,
    severity,
    hint,
    fingerprint: `${locale}\t${key}\t${rule}\t${detail}\t${digest}`,
  };
}

const violations = [];

for (const term of glossary.terms) {
  const isExempt = makeExemptChecker(term.exempt);
  if (term.status !== 'decided' && term.status !== 'proposed') {
    fail(`术语 ${term.id} 的 status "${term.status}" 非法,只能是 decided 或 proposed`);
  }
  const severity = term.status === 'decided' ? 'error' : 'warn';

  for (const locale of locales) {
    const entries = corpus.get(locale);

    for (const entry of term.forbidden?.[locale] ?? []) {
      const bad = typeof entry === 'string' ? entry : entry.text;
      const whenEn = typeof entry === 'string' ? null : entry.whenEn;
      const sourceRe = whenEn ? makeSourceTermMatcher(whenEn) : null;

      for (const [key, value] of entries) {
        if (isExempt(key)) continue;
        const badCount = countOccurrences(stripNonProse(value), bad);
        if (badCount === 0) continue;
        if (sourceRe) {
          const source = corpus.get(glossary.sourceLocale)?.get(key);
          if (!source || !sourceRe.test(stripNonProse(source))) continue;
        }
        const source = corpus.get(glossary.sourceLocale)?.get(key);
        violations.push(
          makeViolation({
            locale,
            key,
            rule: 'forbidden-term',
            detail: `${term.id}:${bad}\u00d7${badCount}`,
            severity,
            text: value,
            hint:
              `「${bad}」是 ${term.en} 条目下的禁用译法` +
              (whenEn ? `(该 key 的英文源含 ${whenEn})` : '') +
              (source ? `\n      英文源: ${truncate(source, 100)}` : '') +
              `\n      读英文源与该 key 的用途后再定译法;首选译法见 i18n/GLOSSARY.md 的 ${term.en} 条目`,
          }),
        );
      }
    }

    const standard = caseStandardFor(term, locale);
    if (!standard) continue;
    for (const [key, value] of entries) {
      if (isExempt(key)) continue;
      const prose = stripNonProse(value);
      const hit = findCaseMismatch(prose, standard);
      if (!hit) continue;
      const hitCount = countCaseMismatches(prose, standard);
      violations.push(
        makeViolation({
          locale,
          key,
          rule: 'term-case',
          detail: `${term.id}:${hit}\u00d7${hitCount}`,
          severity,
          text: value,
          hint: `「${hit}」大小写不统一,应为「${standard}」`,
        }),
      );
    }
  }
}

const isHalfWidthExempt = makeExemptChecker(glossary.punctuationExempt);

for (const locale of locales) {
  const checkHalfWidth = HALFWIDTH_PUNCT_LOCALES.has(locale);
  const checkEllipsis = ELLIPSIS_LOCALES.has(locale);
  if (!checkHalfWidth && !checkEllipsis) continue;

  for (const [key, value] of corpus.get(locale)) {
    const prose = normalizeForPunctuation(value);

    const mark = checkHalfWidth && !isHalfWidthExempt(key) ? findHalfWidthPunct(prose) : null;
    if (mark) {
      violations.push(
        makeViolation({
          locale,
          key,
          rule: 'punct-halfwidth',
          detail: `halfwidth\u00d7${countHalfWidthPunct(prose)}`,
          severity: 'error',
          text: value,
          hint: `中文字符后应使用全角「${FULL_WIDTH_PUNCT[mark] ?? mark}」,当前是半角「${mark}」`,
        }),
      );
    }

    if (checkEllipsis && hasAsciiEllipsis(prose)) {
      violations.push(
        makeViolation({
          locale,
          key,
          rule: 'punct-ellipsis',
          detail: `...×${(prose.match(/\.\.\./g) ?? []).length}`,
          severity: 'error',
          text: value,
          hint: '省略号应使用「…」而非三个半角点',
        }),
      );
    }
  }
}

const STRAIGHT_QUOTE_LOCALES = new Set(['es', 'fr', 'de', 'pt-PT', 'pt-BR']);
for (const locale of locales) {
  if (!STRAIGHT_QUOTE_LOCALES.has(locale)) continue;
  for (const [key, value] of corpus.get(locale)) {
    const pairs = countStraightProseQuotes(value);
    if (pairs === 0) continue;
    violations.push(
      makeViolation({
        locale,
        key,
        rule: 'punct-straight-quote',
        detail: `"×${pairs}`,
        severity: 'error',
        text: value,
        hint:
          '正文引用用本语言引号:es / pt-BR 用 “ ”,pt-PT 用 « » 或 “ ”,de 用 „ “,fr 用 « »(DESIGN.md §11.2)',
      }),
    );
  }
}
const EN_COPY_HINTS = {
  'en-please': '英文不写 "Please"(DESIGN.md §11.1),直接说明要做什么',
  'en-successfully': '结果文案说明改变了什么,不写 "successfully"(DESIGN.md §11.1)',
  'en-straight-quote': '英文正文用弯引号 “ ”,不用直引号 "(DESIGN.md §11.2)',
  'en-bare-action': '按钮要写清对什么做什么,不用无宾动词 Confirm / OK / Submit(DESIGN.md §11.1)',
};
const englishCopyExempt = glossary.englishCopyExempt ?? {};
const isEnglishCopyExempt = makeEnglishCopyExemptChecker(englishCopyExempt);
const englishCopyExemptUsed = new Set();
const sourceCorpus = corpus.get(glossary.sourceLocale) ?? new Map();
for (const [key, value] of sourceCorpus) {
  for (const issue of findEnglishCopyIssues(value)) {
    if (isEnglishCopyExempt(issue.rule, key)) {
      englishCopyExemptUsed.add(`${issue.rule}\t${key}`);
      continue;
    }
    violations.push(
      makeViolation({
        locale: glossary.sourceLocale,
        key,
        rule: issue.rule,
        detail: issue.detail,
        severity: 'error',
        text: value,
        hint: `${EN_COPY_HINTS[issue.rule]}\n      当前: ${truncate(value, 100)}`,
      }),
    );
  }
}

const englishCopyExemptStale = Object.entries(englishCopyExempt)
  .flatMap(([rule, keys]) => keys.map((key) => [rule, key]))
  .filter(([rule, key]) => sourceCorpus.has(key) && !englishCopyExemptUsed.has(`${rule}\t${key}`))
  .map(([rule, key]) => `${rule} / ${key}`)
  .sort();

violations.sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));

const blockingAll = violations.filter((v) => v.severity === 'error');

if (UPDATE_BASELINE) {
  const existing = fs.existsSync(BASELINE_PATH) ? new Set(readJson(BASELINE_PATH).entries ?? []) : new Set();
  const additions = blockingAll.filter((v) => !existing.has(v.fingerprint));
  if (additions.length > 0) {
    fail(
      `--update-baseline 只能删除已修好的条目,不能登记新违规(当前有 ${additions.length} 条不在 baseline 里):\n` +
        additions
          .slice(0, 10)
          .map((v) => `  - ${v.fingerprint.split('\t').slice(0, 3).join(' / ')}`)
          .join('\n') +
        (additions.length > 10 ? `\n  ...另有 ${additions.length - 10} 条` : '') +
        '\n请修掉这些违规;确需冻结时手动编辑 i18n/glossary-baseline.json,让新增条目出现在 diff 里。',
    );
  }
  const kept = blockingAll.map((v) => v.fingerprint).sort();
  const payload = {
    _comment:
      '存量违规冻结清单(仅 status=decided 的术语、标点规则与英文写法规则)。只减不增:修好一条就从这里' +
      '删一条,新增违规一律阻断 CI。剪枝(只删已修好的、拒绝登记新违规): node scripts/check-i18n-glossary.mjs' +
      ' --update-baseline —— 确需新冻结一批存量时必须手动编辑本文件,让新增条目出现在 diff 里被 review 看到。',
    _generatedFrom: `glossary.json version ${glossary.version}`,
    entries: kept,
  };
  fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(
    `[check-i18n-glossary] baseline 已剪枝: ${existing.size} → ${kept.length} 条 → ${path.relative(repoRoot, BASELINE_PATH)}`,
  );
  process.exit(0);
}

const baseline = fs.existsSync(BASELINE_PATH) ? readJson(BASELINE_PATH) : { entries: [] };
const baselineSet = new Set(baseline.entries ?? []);

const currentBlocking = new Set(blockingAll.map((v) => v.fingerprint));
const stale = [...baselineSet].filter((fp) => !currentBlocking.has(fp)).sort();
const isMasked = (v) => v.severity === 'error' && baselineSet.has(v.fingerprint);
const fresh = violations.filter((v) => !isMasked(v));

const blocking = fresh.filter((v) => v.severity === 'error');
const warnings = fresh.filter((v) => v.severity === 'warn');
const known = violations.filter(isMasked);

function print(list, label, log) {
  if (list.length === 0) return;
  log(`\n[check-i18n-glossary] ${label} ${list.length} 处:`);
  for (const v of list.slice(0, REPORT_ONLY ? Infinity : 40)) {
    log(`  ${v.locale}  ${v.key}`);
    log(`      ${v.hint}`);
  }
  if (!REPORT_ONLY && list.length > 40) {
    log(`  ...(其余 ${list.length - 40} 处省略,完整明细: node scripts/check-i18n-glossary.mjs --report)`);
  }
}

print(blocking, '❌ 新增术语/标点违规', console.error);

if (warnings.length > 0) {
  const byTerm = new Map();
  for (const v of warnings) {
    const termId = v.detail.split(':')[0];
    byTerm.set(termId, (byTerm.get(termId) ?? 0) + 1);
  }
  console.warn(`\n[check-i18n-glossary] ⚠️ 待裁决术语命中 ${warnings.length} 处(status=proposed,不阻断):`);
  for (const [termId, count] of [...byTerm].sort((a, b) => b[1] - a[1])) {
    const term = glossary.terms.find((t) => t.id === termId);
    console.warn(`  ${String(count).padStart(4)} 处  ${termId}（${term?.en ?? '?'}）`);
  }
  console.warn(
    '  裁决后把 i18n/glossary.json 里对应条目的 status 改为 decided,' +
      '并重新生成 baseline 冻结存量。明细: node scripts/check-i18n-glossary.mjs --report',
  );
}

if (REPORT_ONLY) {
  print(warnings, 'ℹ️ 待裁决术语明细', console.log);
  print(known, 'ℹ️ baseline 内已知存量', console.log);
}

if (stale.length > 0) {
  console.error(`\n[check-i18n-glossary] ❌ baseline 有 ${stale.length} 条已失效条目(问题已修复,但仍挂在账上):`);
  for (const fp of stale.slice(0, 40)) {
    const [locale, key, rule, detail] = fp.split('\t');
    console.error(`  ${locale}  ${key}  (${rule}: ${detail})`);
  }
  if (stale.length > 40) console.error(`  ...(其余 ${stale.length - 40} 条省略)`);
  console.error(
    '\nbaseline 只减不增。请删除上述条目,或跑剪枝命令自动摘掉已修好的:\n' +
      '  node scripts/check-i18n-glossary.mjs --update-baseline',
  );
}

if (englishCopyExemptStale.length > 0) {
  console.error(
    `\n[check-i18n-glossary] ❌ englishCopyExempt 有 ${englishCopyExemptStale.length} 条豁免已不再命中(文案已不含该写法):`,
  );
  for (const item of englishCopyExemptStale) console.error(`  ${item}`);
  console.error('\n请从 i18n/glossary.json 的 englishCopyExempt 删除上述 key,豁免只覆盖仍需原样展示的格式字面量。');
}

const docStale = fs.existsSync(DOC_PATH)
  ? normalizeDocEol(fs.readFileSync(DOC_PATH, 'utf8')) !== normalizeDocEol(renderGlossaryDoc(glossary))
  : true;
if (docStale) {
  console.error(
    '\n[check-i18n-glossary] ❌ i18n/GLOSSARY.md 与 i18n/glossary.json 不同步(或缺失)。\n' +
      '  运行 pnpm i18n:glossary-doc 重新生成。',
  );
}

if (REPORT_ONLY) {
  console.log(
    `\n[check-i18n-glossary] 报告模式:新增 ${blocking.length} / 待裁决 ${warnings.length} / ` +
      `baseline 存量 ${known.length} / baseline 失效 ${stale.length} / 文档${docStale ? '过期' : '同步'}`,
  );
  process.exit(0);
}

if (blocking.length > 0 || stale.length > 0 || englishCopyExemptStale.length > 0 || docStale) {
  console.error(
    `\n[check-i18n-glossary] 失败:新增违规 ${blocking.length} / baseline 失效 ${stale.length}` +
      `${englishCopyExemptStale.length > 0 ? ` / 豁免失效 ${englishCopyExemptStale.length}` : ''}` +
      `${docStale ? ' / 文档过期' : ''}。术语裁决见 i18n/glossary.json,人读版 i18n/GLOSSARY.md。`,
  );
  process.exit(1);
}

const decided = glossary.terms.filter((t) => t.status === 'decided').length;
const proposed = glossary.terms.length - decided;
console.log(
  `[check-i18n-glossary] ✅ 术语表 ${decided} 条已裁决 / ${proposed} 条待讨论,` +
    `${locales.join(' / ')} 无新增违规` +
    (known.length > 0 ? `(baseline 存量 ${known.length} 处待清理)` : '') +
    (warnings.length > 0 ? `(待裁决术语告警 ${warnings.length} 处)` : ''),
);
